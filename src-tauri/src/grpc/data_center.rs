use anyhow::{ensure, Result};
use prost::Message;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tonic::{codec::CompressionEncoding, GrpcMethod};

use super::read::ReadSession;
use crate::grpc::connection::ConnectionManager;
use crate::proto::data_center_proto::{
    data_center_service_client::DataCenterServiceClient, ConnTags, ConnectionInfo, ConnectionKey,
    DeleteConnectionRequest, Empty, GetConnTagsRequest, GetLatestRequest, GetLatestResponse,
    GetOrCreateConnectionRequest, GetSourceLatestRequest, GetSourceLatestResponse,
    ListConnectionsResponse, ListRoutesRequest, PointUpdate, QueryPageRequest, QueryPageResponse, ReadVisiblePointsRequest,
    ReadVisiblePointsResponse, SourcePointUpdate, SubscribeRequest, ThroughputSnapshot,
    UpsertConnTagsRequest,
};

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct StableRouteEndpoint {
    #[prost(uint32, tag = "1")]
    pub conn_id: u32,
    #[prost(string, tag = "2")]
    pub tag: String,
    #[prost(string, tag = "3")]
    pub module_name: String,
    #[prost(string, tag = "4")]
    pub conn_name: String,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct StableRoute {
    #[prost(message, optional, tag = "1")]
    pub src: Option<StableRouteEndpoint>,
    #[prost(message, optional, tag = "2")]
    pub dst: Option<StableRouteEndpoint>,
}

#[derive(Clone, PartialEq, ::prost::Message)]
struct StableUpsertRoutesRequest {
    #[prost(message, repeated, tag = "1")]
    routes: Vec<StableRoute>,
    #[prost(bool, tag = "2")]
    replace: bool,
}

#[derive(Clone, PartialEq, ::prost::Message)]
struct StableDeleteRoutesRequest {
    #[prost(message, repeated, tag = "1")]
    routes: Vec<StableRoute>,
}

#[derive(Clone, PartialEq, ::prost::Message)]
pub struct StableListRoutesResponse {
    #[prost(message, repeated, tag = "1")]
    pub routes: Vec<StableRoute>,
    #[prost(bool, tag = "2")]
    pub not_modified: bool,
}

impl StableListRoutesResponse {
    fn predicted(mut routes: Vec<StableRoute>) -> Self {
        // 与 DataCenterCore::ListRoutes 保持一致，按六个 UTF-8 字段排序，不能用界面自然排序。
        fn key(ep: &StableRouteEndpoint) -> (&str, &str, &str) {
            (&ep.module_name, &ep.conn_name, &ep.tag)
        }
        routes.sort_unstable_by(|a, b| {
            (a.src.as_ref().map(key), a.dst.as_ref().map(key))
                .cmp(&(b.src.as_ref().map(key), b.dst.as_ref().map(key)))
        });
        Self {
            routes,
            not_modified: false,
        }
    }

    fn resolve(self, predicted: Option<Self>) -> Result<Self> {
        // 全量空表可能由另一客户端清空，不能根据 routes 为空来判定摘要命中。
        if !self.not_modified {
            return Ok(self);
        }
        ensure!(
            self.routes.is_empty(),
            "下位机同时返回路由列表和摘要命中标记"
        );
        let confirmed = predicted.ok_or_else(|| anyhow::anyhow!("下位机确认了本次未发送的路由摘要"))?;
        tracing::info!(route_count = confirmed.routes.len(), "下位机已确认本次路由摘要");
        Ok(confirmed)
    }

    fn needs_connection_lookup(&self) -> bool {
        self.routes
            .iter()
            .flat_map(|r| [r.src.as_ref(), r.dst.as_ref()])
            .flatten()
            .any(|e| e.conn_id != 0 && (e.module_name.is_empty() || e.conn_name.is_empty()))
    }
}

const DATA_CENTER_SERVICE: &str = "DataCenterProto.DataCenterService";
const MAX_VISIBLE_TAGS: usize = 512;

pub struct DataCenterClient<'a> {
    conn: &'a ConnectionManager,
}

#[derive(Debug, Default)]
pub(crate) struct VisiblePoints {
    pub cursor: String,
    pub full: bool,
    pub updates: Vec<SourcePointUpdate>,
    pub removed: Vec<String>,
    pub times: Vec<(String, i64)>,
}

impl VisiblePoints {
    fn decode(
        response: ReadVisiblePointsResponse,
        conn_id: u32,
        tags: Vec<String>,
        full: bool,
    ) -> Result<Self> {
        let mut result = Self {
            cursor: response.cursor,
            full,
            ..Default::default()
        };
        // 标签只可消费一次，避免有冲突的删除、更新或时间变化覆盖同一个点。
        let mut tags = tags.into_iter().map(Some).collect::<Vec<_>>();
        let mut take_tag = |index: u32| {
            tags.get_mut(index as usize)
                .and_then(Option::take)
                .ok_or_else(|| anyhow::anyhow!("下位机返回的可见点位索引越界或重复"))
        };
        for change in response.changes {
            let tag = take_tag(change.index)?;
            if change.removed {
                result.removed.push(tag);
            } else {
                result.updates.push(SourcePointUpdate {
                    conn_id,
                    tag,
                    value: change.value,
                    ts_ms: change.ts_ms,
                    quality: change.quality,
                    quality_flags: change.quality_flags,
                    sequence: change.sequence,
                });
            }
        }
        for time in response.times {
            result.times.push((take_tag(time.index)?, time.ts_ms));
        }
        Ok(result)
    }
}

impl<'a> DataCenterClient<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    pub async fn list_connections(&self) -> Result<ListConnectionsResponse> {
        let read = ReadSession::open(self.conn, "DataCenter").await?;
        Self::read_connections(&read).await
    }

    // 只在当前设备明确不支持分页时通知界面使用旧读取路径。网络故障和数据错误原样上报。
    pub(crate) async fn query_page(&self, request: QueryPageRequest) -> Result<Option<QueryPageResponse>> {
        ReadSession::poll(self.conn, "DataCenter", "查询数据总线窗口", |read| async move {
            let page = read.unary("QueryPage", request, |channel, request| async move {
                DataCenterServiceClient::new(channel)
                    .accept_compressed(CompressionEncoding::Gzip)
                    .query_page(request)
                    .await
            });
            read.incremental("QueryPage", page).await
        })
        .await
    }

    async fn read_connections(read: &ReadSession<'_>) -> Result<ListConnectionsResponse> {
        read.unary("ListConnections", Empty {}, |channel, request| async move {
            DataCenterServiceClient::new(channel)
                .accept_compressed(CompressionEncoding::Gzip)
                .list_connections(request)
                .await
        })
        .await
    }

    pub async fn get_conn_tags(&self, conn_id: u32) -> Result<ConnTags> {
        let read = ReadSession::open(self.conn, "DataCenter").await?;
        let request = GetConnTagsRequest { conn_id };
        read.unary("GetConnTags", request, |channel, request| async move {
            DataCenterServiceClient::new(channel)
                .accept_compressed(CompressionEncoding::Gzip)
                .get_conn_tags(request)
                .await
        })
        .await
    }

    pub async fn get_or_create_connection(
        &self,
        module_name: String,
        conn_name: String,
    ) -> Result<ConnectionInfo> {
        let channel = self.conn.module_channel("DataCenter").await?;
        let mut client = DataCenterServiceClient::new(channel);
        let resp = client
            .get_or_create_connection(GetOrCreateConnectionRequest {
                key: Some(ConnectionKey {
                    module_name,
                    conn_name,
                }),
            })
            .await?;
        Ok(resp.into_inner())
    }

    pub async fn delete_connection(&self, key: ConnectionKey) -> Result<()> {
        let channel = self.conn.module_channel("DataCenter").await?;
        let mut client = DataCenterServiceClient::new(channel);
        client
            .delete_connection(DeleteConnectionRequest { key: Some(key) })
            .await?;
        Ok(())
    }

    async fn route_unary<Req, Resp>(
        &self,
        path: &'static str,
        method: &'static str,
        request: Req,
    ) -> Result<Resp>
    where
        Req: prost::Message + Default + Send + 'static,
        Resp: prost::Message + Default + Send + 'static,
    {
        let channel = self.conn.module_channel("DataCenter").await?;
        let mut client = tonic::client::Grpc::new(channel);
        client
            .ready()
            .await
            .map_err(|e| anyhow::anyhow!("Service was not ready: {e}"))?;

        let codec = tonic::codec::ProstCodec::default();
        let path = tonic::codegen::http::uri::PathAndQuery::from_static(path);
        let mut req = tonic::Request::new(request);
        req.extensions_mut()
            .insert(GrpcMethod::new(DATA_CENTER_SERVICE, method));

        let resp = client.unary(req, path, codec).await?;
        Ok(resp.into_inner())
    }

    pub async fn list_routes(
        &self,
        mut request: ListRoutesRequest,
        expected_routes: Option<Vec<StableRoute>>,
    ) -> Result<(Vec<StableRoute>, Vec<ConnectionInfo>)> {
        let read = ReadSession::open(self.conn, "DataCenter").await?;
        // 仅本次无过滤查询可携带预测快照的摘要，旧设备忽略新字段后仍返回完整结果。
        let predicted = expected_routes
            .filter(|_| {
                request.src_conn_id == 0
                    && request.dst_conn_id == 0
                    && request.src_tag.is_empty()
                    && request.dst_tag.is_empty()
            })
            .map(StableListRoutesResponse::predicted);
        request.known_routes_sha256 = predicted
            .as_ref()
            .map(|snapshot| Sha256::digest(snapshot.encode_to_vec()).to_vec())
            .unwrap_or_default();
        let response: StableListRoutesResponse = read
            .unary("ListRoutes", request, |channel, mut request| async move {
                let mut client = tonic::client::Grpc::new(channel)
                    .accept_compressed(CompressionEncoding::Gzip);
                client.ready().await.map_err(|error| {
                    tonic::Status::unavailable(format!("路由查询服务未就绪: {error}"))
                })?;
                let path = tonic::codegen::http::uri::PathAndQuery::from_static(
                    "/DataCenterProto.DataCenterService/ListRoutes",
                );
                request
                    .extensions_mut()
                    .insert(GrpcMethod::new(DATA_CENTER_SERVICE, "ListRoutes"));
                client
                    .unary(request, path, tonic::codec::ProstCodec::default())
                    .await
            })
            .await?;
        let snapshot = response.resolve(predicted)?;
        // 旧设备可能只提供 conn_id。仅在需要补全名称时沿用本次通道读取连接列表。
        let connections = if snapshot.needs_connection_lookup() {
            Self::read_connections(&read).await?.conns
        } else {
            Vec::new()
        };
        Ok((snapshot.routes, connections))
    }

    pub async fn upsert_routes(&self, routes: Vec<StableRoute>, replace: bool) -> Result<()> {
        self.route_unary::<_, Empty>(
            "/DataCenterProto.DataCenterService/UpsertRoutes",
            "UpsertRoutes",
            StableUpsertRoutesRequest { routes, replace },
        )
        .await?;
        Ok(())
    }

    pub async fn delete_routes(&self, routes: Vec<StableRoute>) -> Result<()> {
        self.route_unary::<_, Empty>(
            "/DataCenterProto.DataCenterService/DeleteRoutes",
            "DeleteRoutes",
            StableDeleteRoutesRequest { routes },
        )
        .await?;
        Ok(())
    }

    pub async fn upsert_conn_tags(
        &self,
        conn_id: u32,
        tags: Vec<String>,
        replace: bool,
    ) -> Result<()> {
        let channel = self.conn.module_channel("DataCenter").await?;
        let mut client = DataCenterServiceClient::new(channel);
        client
            .upsert_conn_tags(UpsertConnTagsRequest {
                conn_id,
                tags,
                replace,
            })
            .await?;
        Ok(())
    }

    pub async fn get_latest(&self, request: GetLatestRequest) -> Result<GetLatestResponse> {
        let read = ReadSession::open(self.conn, "DataCenter").await?;
        Self::read_latest(&read, request).await
    }

    async fn read_latest(
        read: &ReadSession<'_>,
        request: GetLatestRequest,
    ) -> Result<GetLatestResponse> {
        read.unary("GetLatest", request, |channel, request| async move {
            DataCenterServiceClient::new(channel)
                .accept_compressed(CompressionEncoding::Gzip)
                .get_latest(request)
                .await
        })
        .await
    }

    pub async fn get_source_latest(
        &self,
        request: GetSourceLatestRequest,
    ) -> Result<GetSourceLatestResponse> {
        let read = ReadSession::open(self.conn, "DataCenter").await?;
        Self::read_source_latest(&read, request).await
    }

    async fn read_source_latest(
        read: &ReadSession<'_>,
        request: GetSourceLatestRequest,
    ) -> Result<GetSourceLatestResponse> {
        read.unary("GetSourceLatest", request, |channel, request| async move {
            DataCenterServiceClient::new(channel)
                .accept_compressed(CompressionEncoding::Gzip)
                .get_source_latest(request)
                .await
        })
        .await
    }

    pub(crate) async fn read_visible_points(
        &self,
        conn_id: u32,
        tags: Vec<String>,
        destination: bool,
        cursor: String,
    ) -> Result<VisiblePoints> {
        if tags.is_empty() {
            return Ok(VisiblePoints { full: true, ..Default::default() });
        }
        {
            let mut unique = HashSet::with_capacity(tags.len());
            anyhow::ensure!(
                tags.iter().all(|tag| !tag.is_empty() && unique.insert(tag)),
                "可见点名不能为空或重复"
            );
        }
        ReadSession::poll(self.conn, "DataCenter", "读取可见点位", |read| {
            Self::read_visible_points_inner(read, conn_id, tags, destination, cursor)
        })
        .await
    }

    async fn read_visible_points_inner(
        read: ReadSession<'_>,
        conn_id: u32,
        tags: Vec<String>,
        destination: bool,
        mut cursor: String,
    ) -> Result<VisiblePoints> {
        if tags.len() <= MAX_VISIBLE_TAGS {
            for attempt in 0..2 {
                let full = cursor.is_empty();
                // 已知旧设备不会执行此 future，避免为回退路径克隆一遍标签。
                let changes = async {
                    let request = ReadVisiblePointsRequest {
                        conn_id,
                        destination,
                        tags: if full { tags.clone() } else { Vec::new() },
                        cursor: std::mem::take(&mut cursor),
                    };
                    read.unary("ReadVisiblePoints", request, |channel, request| async move {
                        DataCenterServiceClient::new(channel)
                            .accept_compressed(CompressionEncoding::Gzip)
                            .read_visible_points(request)
                            .await
                    })
                    .await
                };
                let Some(response) = read.incremental("ReadVisiblePoints", changes).await? else {
                    break;
                };
                if !response.reset_required {
                    return VisiblePoints::decode(response, conn_id, tags, full);
                }
                anyhow::ensure!(attempt == 0, "下位机重复要求重置可见点位游标");
                tracing::debug!(conn_id, destination, "可见点位游标已失效，重新读取当前视图");
            }
        }
        let updates = if destination {
            Self::read_latest(&read, GetLatestRequest { conn_id, tags })
                .await?
                .updates
                .into_iter()
                .map(|update| SourcePointUpdate {
                    conn_id: update.dst_conn_id,
                    tag: update.dst_tag,
                    value: update.value,
                    ts_ms: update.ts_ms,
                    quality: update.quality,
                    quality_flags: update.quality_flags,
                    sequence: 0,
                })
                .collect()
        } else {
            Self::read_source_latest(&read, GetSourceLatestRequest { conn_id, tags })
                .await?
                .updates
        };
        Ok(VisiblePoints {
            full: true,
            updates,
            ..Default::default()
        })
    }

    pub async fn get_throughput_snapshot(&self) -> Result<ThroughputSnapshot> {
        super::read::read_rpc!(
            self.conn, "DataCenter", DataCenterServiceClient, get_throughput_snapshot,
            Empty {},
        )
    }

    pub async fn subscribe(
        &self,
        request: SubscribeRequest,
    ) -> Result<tonic::Streaming<PointUpdate>> {
        let channel = self.conn.module_channel("DataCenter").await?;
        let mut client = DataCenterServiceClient::new(channel);
        let resp = client.subscribe(request).await?;
        Ok(resp.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use prost::Message;

    use super::{
        StableListRoutesResponse, StableRoute, StableRouteEndpoint, StableUpsertRoutesRequest,
    };

    #[test]
    fn stable_route_wire_format_remains_legacy_endpoint_compatible() {
        let request = StableUpsertRoutesRequest {
            routes: vec![StableRoute {
                src: Some(StableRouteEndpoint {
                    conn_id: 11,
                    tag: "P_CMD_SRC".to_string(),
                    module_name: "IEC104".to_string(),
                    conn_name: "line-1".to_string(),
                }),
                dst: Some(StableRouteEndpoint {
                    conn_id: 22,
                    tag: "P_CMD".to_string(),
                    module_name: "AGC".to_string(),
                    conn_name: "g-1".to_string(),
                }),
            }],
            replace: true,
        };

        let mut bytes = Vec::new();
        request.encode(&mut bytes).unwrap();

        let legacy =
            crate::proto::data_center_proto::UpsertRoutesRequest::decode(bytes.as_slice()).unwrap();
        let legacy_route = legacy.routes.first().unwrap();
        let legacy_src = legacy_route.src.as_ref().unwrap();
        let legacy_dst = legacy_route.dst.as_ref().unwrap();
        assert_eq!(legacy_src.conn_id, 11);
        assert_eq!(legacy_src.tag, "P_CMD_SRC");
        assert_eq!(legacy_dst.conn_id, 22);
        assert_eq!(legacy_dst.tag, "P_CMD");

        let stable = StableUpsertRoutesRequest::decode(bytes.as_slice()).unwrap();
        let stable_route = stable.routes.first().unwrap();
        assert_eq!(stable_route.src.as_ref().unwrap().module_name, "IEC104");
        assert_eq!(stable_route.src.as_ref().unwrap().conn_name, "line-1");
        assert_eq!(stable_route.dst.as_ref().unwrap().module_name, "AGC");
        assert_eq!(stable_route.dst.as_ref().unwrap().conn_name, "g-1");
    }

    #[test]
    fn stable_list_routes_response_decodes_returned_connection_keys() {
        let response = StableListRoutesResponse {
            routes: vec![StableRoute {
                src: Some(StableRouteEndpoint {
                    conn_id: 11,
                    tag: "P_CMD_SRC".to_string(),
                    module_name: "IEC104".to_string(),
                    conn_name: "line-1".to_string(),
                }),
                dst: Some(StableRouteEndpoint {
                    conn_id: 22,
                    tag: "P_CMD".to_string(),
                    module_name: "AGC".to_string(),
                    conn_name: "g-1".to_string(),
                }),
            }],
            not_modified: false,
        };

        let mut bytes = Vec::new();
        response.encode(&mut bytes).unwrap();

        let legacy =
            crate::proto::data_center_proto::ListRoutesResponse::decode(bytes.as_slice()).unwrap();
        assert_eq!(legacy.encode_to_vec(), bytes);
        assert_eq!(legacy.routes[0].src.as_ref().unwrap().conn_id, 11);
        assert_eq!(legacy.routes[0].dst.as_ref().unwrap().tag, "P_CMD");

        let stable = StableListRoutesResponse::decode(bytes.as_slice()).unwrap();
        assert_eq!(stable.routes[0].src.as_ref().unwrap().module_name, "IEC104");
        assert_eq!(stable.routes[0].src.as_ref().unwrap().conn_name, "line-1");
        assert_eq!(stable.routes[0].dst.as_ref().unwrap().module_name, "AGC");
        assert_eq!(stable.routes[0].dst.as_ref().unwrap().conn_name, "g-1");
    }

    // 对齐下位机的稳定主键顺序，连接编号参与摘要但不影响排序。
    #[test]
    fn predicted_routes_match_device_order_and_include_runtime_ids() {
        let route = |id, source: &str, target: &str| StableRoute {
            src: Some(StableRouteEndpoint {
                conn_id: id,
                tag: source.into(),
                module_name: "AGC".into(),
                conn_name: "控制组".into(),
            }),
            dst: Some(StableRouteEndpoint {
                conn_id: 2,
                tag: target.into(),
                module_name: "IEC104".into(),
                conn_name: "线路".into(),
            }),
        };
        let sorted = vec![route(7, "10", "A"), route(7, "10", "B"), route(3, "2", "A")];
        let mut shuffled = sorted.clone();
        shuffled.reverse();
        let predicted = StableListRoutesResponse::predicted(shuffled);
        assert_eq!(predicted.routes, sorted);
        assert!(!predicted.not_modified);
        let mut changed = predicted.clone();
        changed.routes[0].src.as_mut().unwrap().conn_id = 8;
        assert_ne!(changed.encode_to_vec(), predicted.encode_to_vec());
    }

    // 显式确认才采用预测结果。旧设备的全量空表必须清空本地数据，矛盾的响应应报错。
    #[test]
    fn empty_snapshot_and_digest_confirmation_are_distinct() {
        let predicted = StableListRoutesResponse::predicted(vec![StableRoute::default()]);
        let empty = StableListRoutesResponse::default();
        assert!(empty.resolve(Some(predicted.clone())).unwrap().routes.is_empty());
        let mut hit = StableListRoutesResponse {
            not_modified: true,
            ..Default::default()
        };
        assert!(hit.clone().resolve(None).is_err());
        hit.routes.push(StableRoute::default());
        assert!(hit.resolve(Some(predicted)).is_err());
    }
}
