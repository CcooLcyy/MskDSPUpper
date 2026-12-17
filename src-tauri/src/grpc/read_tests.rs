use super::*;
use crate::grpc::{data_center::DataCenterClient, modbus_rtu::ModbusRtuClient};
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{codec::CompressionEncoding, Code};

#[allow(dead_code)]
mod dc {
    tonic::include_proto!("data_center_proto");
}
#[allow(dead_code)]
mod rtu {
    tonic::include_proto!("modbus_rtu_proto");
}
use dc::data_center_service_server::{DataCenterService, DataCenterServiceServer};
use rtu::modbus_rtu_service_server::{ModbusRtuService, ModbusRtuServiceServer};

#[derive(Clone, Default)]
struct Device {
    points: Arc<Mutex<Vec<dc::ReadVisiblePointsRequest>>>,
    links: Arc<Mutex<Vec<String>>>,
    writes: Arc<AtomicU64>,
    route_requests: Arc<Mutex<Vec<dc::ListRoutesRequest>>>,
    connection_reads: Arc<AtomicU64>,
}

fn check_metadata<T>(request: &Request<T>) {
    assert_eq!(request.metadata().get("x-msk-accept-gzip").unwrap(), "1");
    assert!(request.metadata().get("grpc-encoding").is_none());
}

#[tonic::async_trait]
impl DataCenterService for Device {
    async fn list_connections(
        &self,
        request: Request<dc::Empty>,
    ) -> Result<Response<dc::ListConnectionsResponse>, Status> {
        check_metadata(&request);
        self.connection_reads.fetch_add(1, Ordering::Relaxed);
        Ok(Response::new(dc::ListConnectionsResponse {
            conns: vec![dc::ConnectionInfo {
                conn_id: 1,
                module_name: "A".into(),
                conn_name: "a".into(),
                tag_count: Some(614),
            }],
        }))
    }

    async fn get_conn_tags(
        &self,
        request: Request<dc::GetConnTagsRequest>,
    ) -> Result<Response<dc::ConnTags>, Status> {
        check_metadata(&request);
        Ok(Response::new(dc::ConnTags {
            conn_id: request.into_inner().conn_id,
            tags: (0..614).map(|i| format!("目标点位{i}")).collect(),
            ..Default::default()
        }))
    }

    async fn list_routes(
        &self,
        request: Request<dc::ListRoutesRequest>,
    ) -> Result<Response<dc::ListRoutesResponse>, Status> {
        use sha2::{Digest, Sha256};

        check_metadata(&request);
        let request = request.into_inner();
        self.route_requests.lock().push(request.clone());
        // 与下位机共用固定线格式样例，源 (1, A/a, x) 到目标 (2, B/b, y)。
        let bytes = b"\x0a\x1a\x0a\x0b\x08\x01\x12\x01x\x1a\x01A\x22\x01a\x12\x0b\x08\x02\x12\x01y\x1a\x01B\x22\x01b";
        let mut response = dc::ListRoutesResponse::decode(bytes.as_slice()).unwrap();
        if request.src_conn_id == 1 {
            // 旧端点仅含编号和标签，模拟按需补查连接注册表。
            let source = response.routes[0].src.as_mut().unwrap();
            source.module_name.clear();
            source.conn_name.clear();
        } else if request.known_routes_sha256 == Sha256::digest(bytes).to_vec() {
            response.routes.clear();
            response.not_modified = true;
        }
        Ok(Response::new(response))
    }

    async fn read_visible_points(
        &self,
        request: Request<dc::ReadVisiblePointsRequest>,
    ) -> Result<Response<dc::ReadVisiblePointsResponse>, Status> {
        check_metadata(&request);
        let request = request.into_inner();
        self.points.lock().push(request.clone());
        match request.conn_id {
            2 => return Err(Status::unimplemented("旧设备")),
            3 => return Err(Status::unavailable("连接中断")),
            6 if request.cursor == "失效" => tokio::time::sleep(Duration::from_secs(2)).await,
            6 => std::future::pending::<()>().await,
            _ => {}
        }
        let mut response = dc::ReadVisiblePointsResponse::default();
        if request.cursor == "失效" || request.conn_id == 4 {
            response.reset_required = true;
        } else {
            response.cursor = "下一页".into();
            response.changes.push(dc::VisiblePointChange {
                index: 1,
                ts_ms: 10,
                quality_flags: Some(0),
                sequence: if request.destination { 0 } else { 7 },
                value: Some(dc::PointValue {
                    kind: Some(dc::point_value::Kind::StringValue("测量".repeat(2000))),
                }),
                ..Default::default()
            });
            if !request.cursor.is_empty() {
                response.changes.push(dc::VisiblePointChange {
                    index: 0,
                    removed: true,
                    ..Default::default()
                });
                response.times.push(dc::VisibleTimeChange {
                    index: if request.conn_id == 5 { 1 } else { 2 },
                    ts_ms: 12,
                });
            }
        }
        Ok(Response::new(response))
    }

    async fn get_source_latest(
        &self,
        request: Request<dc::GetSourceLatestRequest>,
    ) -> Result<Response<dc::GetSourceLatestResponse>, Status> {
        check_metadata(&request);
        let request = request.into_inner();
        Ok(Response::new(dc::GetSourceLatestResponse {
            updates: vec![dc::SourcePointUpdate {
                conn_id: request.conn_id,
                tag: request.tags[0].clone(),
                sequence: 42,
                ..Default::default()
            }],
        }))
    }

    async fn get_latest(
        &self,
        request: Request<dc::GetLatestRequest>,
    ) -> Result<Response<dc::GetLatestResponse>, Status> {
        check_metadata(&request);
        let request = request.into_inner();
        Ok(Response::new(dc::GetLatestResponse {
            updates: vec![dc::PointUpdate {
                src_tag: "源".into(),
                dst_conn_id: request.conn_id,
                dst_tag: request.tags[0].clone(),
                quality_flags: Some(256),
                ..Default::default()
            }],
        }))
    }
}

#[tonic::async_trait]
impl ModbusRtuService for Device {
    async fn get_point_table(
        &self,
        request: Request<rtu::GetPointTableRequest>,
    ) -> Result<Response<rtu::PointTable>, Status> {
        check_metadata(&request);
        Ok(Response::new(rtu::PointTable {
            conn_name: request.into_inner().conn_name,
            revision: 9,
            ..Default::default()
        }))
    }

    async fn upsert_point_table(
        &self,
        request: Request<rtu::UpsertPointTableRequest>,
    ) -> Result<Response<rtu::Empty>, Status> {
        self.writes.fetch_add(1, Ordering::Relaxed);
        assert!(request.metadata().get("x-msk-accept-gzip").is_none());
        assert!(request.metadata().get("grpc-encoding").is_none());
        Err(Status::unimplemented("不支持写入"))
    }

    async fn list_link_changes(
        &self,
        request: Request<rtu::ListLinkChangesRequest>,
    ) -> Result<Response<rtu::ListLinkChangesResponse>, Status> {
        check_metadata(&request);
        let cursor = request.into_inner().cursor;
        self.links.lock().push(cursor.clone());
        if cursor == "慢旧设备" {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        if cursor == "旧" || cursor == "慢旧设备" {
            return Err(Status::unimplemented("旧设备"));
        }
        Ok(Response::new(rtu::ListLinkChangesResponse {
            cursor: "状态".into(),
            full: false,
            links: vec![rtu::LinkInfo { conn_id: 8, state: 2, ..Default::default() }],
            removed_conn_ids: vec![6],
        }))
    }

    async fn list_links(
        &self,
        request: Request<rtu::Empty>,
    ) -> Result<Response<rtu::ListLinksResponse>, Status> {
        check_metadata(&request);
        let stall = self.links.lock().last().is_some_and(|cursor| cursor == "慢旧设备");
        if stall {
            self.links.lock().push("已回退".into());
            std::future::pending::<()>().await;
        }
        Ok(Response::new(rtu::ListLinksResponse {
            links: vec![rtu::LinkInfo { conn_id: 8, ..Default::default() }],
        }))
    }
}

// 沿用模块管理器测试的随机环回端口，保留真实 tonic 元数据、压缩与解码行为。
async fn device(gzip: bool) -> (ConnectionManager, Device) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let manager = ConnectionManager::new(address.clone());
    manager.update_module_addr("DataCenter", &address);
    manager.update_module_addr("ModbusRTU", &address);
    let device = Device::default();
    let mut dc = DataCenterServiceServer::new(device.clone());
    if gzip {
        dc = dc.send_compressed(CompressionEncoding::Gzip);
    }
    tokio::spawn(tonic::transport::Server::builder()
        .add_service(dc)
        .add_service(ModbusRtuServiceServer::new(device.clone()))
        .serve_with_incoming(TcpListenerStream::new(listener)));
    (manager, device)
}

fn tags() -> Vec<String> {
    ["投运", "功率", "电压"].map(str::to_owned).into()
}

// 验证路由摘要跨端一致，完整端点不重复查连接，旧格式只补查一次，三种只读请求均可计量。
#[tokio::test]
async fn route_reads_confirm_predictions_and_resolve_only_legacy_connections() {
    let (manager, device) = device(true).await;
    let client = DataCenterClient::new(&manager);
    let (routes, lookup) = client.list_routes(Default::default(), None).await.unwrap();
    assert!(lookup.is_empty());
    assert_eq!(routes[0].src.as_ref().unwrap().module_name, "A");
    let (confirmed, _) = client.list_routes(Default::default(), Some(routes.clone())).await.unwrap();
    assert_eq!(confirmed, routes);
    let (actual, _) = client.list_routes(Default::default(), Some(Vec::new())).await.unwrap();
    assert_eq!(actual, routes);
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 0);

    let filter = crate::proto::data_center_proto::ListRoutesRequest {
        src_conn_id: 1,
        ..Default::default()
    };
    let (_, lookup) = client.list_routes(filter, Some(routes)).await.unwrap();
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 1);
    assert_eq!(lookup[0].tag_count, Some(614));
    assert_eq!(client.get_conn_tags(1).await.unwrap().tags.len(), 614);
    let requests = device.route_requests.lock();
    assert_eq!(requests.len(), 4);
    assert!(requests[0].known_routes_sha256.is_empty());
    assert_eq!(requests[1].known_routes_sha256.len(), 32);
    assert_eq!(requests[2].known_routes_sha256.len(), 32);
    assert!(requests[3].known_routes_sha256.is_empty());
    let stats = manager.read_state.entries.lock();
    let totals = &stats[&("DataCenter", "ListRoutes")].totals;
    // 两次完整响应 28 字节、摘要命中 2 字节、一次旧端点响应 22 字节。
    assert_eq!(totals.response_bytes, 28 * 2 + 2 + 22);
    assert_eq!(stats[&("DataCenter", "ListConnections")].totals.calls, 1);
    let tags = &stats[&("DataCenter", "GetConnTags")].totals;
    assert_eq!(tags.compressed, 1);
    assert!(tags.received_bytes < tags.response_bytes);
}

// 首次带标签，后续只传游标。对照普通响应与 gzip 响应的真实消息体大小。
#[tokio::test]
async fn points_keep_order_and_measure_received_bytes() {
    for compressed in [false, true] {
        let (manager, device) = device(compressed).await;
        let client = DataCenterClient::new(&manager);
        let first = client.read_visible_points(1, tags(), true, String::new()).await.unwrap();
        assert!(first.full);
        assert_eq!(first.updates[0].tag, "功率");
        assert_eq!(first.updates[0].quality_flags, Some(0));
        assert_eq!(first.updates[0].sequence, 0);
        let next = client.read_visible_points(1, tags(), true, first.cursor).await.unwrap();
        assert!(!next.full);
        assert_eq!(next.removed, ["投运"]);
        assert_eq!(next.times, vec![("电压".to_owned(), 12)]);
        let requests = device.points.lock();
        assert_eq!(requests[0].tags, tags());
        assert!(requests[1].destination && requests[1].tags.is_empty());
        assert_eq!(requests[1].cursor, "下一页");
        let stats = manager.read_state.entries.lock();
        let totals = &stats[&("DataCenter", "ReadVisiblePoints")].totals;
        assert_eq!(totals.calls, 2);
        if compressed {
            assert_eq!(totals.compressed, 2);
            assert!(totals.received_bytes < totals.response_bytes);
        } else {
            assert_eq!(totals.compressed, 0);
            assert_eq!(totals.received_bytes, totals.response_bytes + 10);
        }
    }
}

// 只有明确不支持时切回带标签的原请求。缓存按模块隔离，重连后重新探测。
#[tokio::test]
async fn fallback_is_scoped_to_method_and_generation() {
    let (manager, device) = device(false).await;
    let dc = DataCenterClient::new(&manager);
    let error = dc.read_visible_points(3, tags(), false, String::new()).await.unwrap_err();
    assert_eq!(error.downcast_ref::<Status>().unwrap().code(), Code::Unavailable);
    let src = dc.read_visible_points(2, tags(), false, "原游标".into()).await.unwrap();
    assert!(src.full && src.cursor.is_empty());
    assert_eq!(src.updates[0].sequence, 42);
    let dst = dc.read_visible_points(2, tags(), true, String::new()).await.unwrap();
    assert_eq!(dst.updates[0].tag, "投运");
    assert_eq!(dst.updates[0].conn_id, 2);
    assert_eq!(dst.updates[0].sequence, 0);
    assert_eq!(dst.updates[0].quality_flags, Some(256));
    assert_eq!(device.points.lock().len(), 2);
    let rtu = ModbusRtuClient::new(&manager);
    let links = rtu.list_link_changes("原游标".into()).await.unwrap();
    assert_eq!(links.removed_conn_ids, [6]);
    assert!(links.links[0].config.is_none());
    assert!(!links.full);
    let dto = links.into_dto::<crate::commands::modbus_rtu::ModbusLinkInfoDto>();
    let json = serde_json::to_value(dto).unwrap();
    assert_eq!(json["links"][0]["config"], serde_json::Value::Null);
    assert_eq!(json["links"][0]["state"], 2);
    assert_eq!(json["removed_conn_ids"][0], 6);
    for _ in 0..2 {
        let full = rtu.list_link_changes("旧".into()).await.unwrap();
        assert!(full.full && full.cursor.is_empty());
        assert_eq!(full.links[0].conn_id, 8);
    }
    assert_eq!(device.links.lock().len(), 2);
    manager.clear_runtime_cache();
    manager.update_module_addr("DataCenter", &manager.manager_addr());
    assert!(!dc.read_visible_points(1, tags(), false, String::new()).await.unwrap().cursor.is_empty());
    assert_eq!(device.points.lock().len(), 3);
}

// 常规模块发现可在设备代次不变时更新地址，不能沿用旧地址的降级结论或迟到响应。
#[tokio::test]
async fn direct_module_address_change_reprobes_capabilities() {
    let (manager, old) = device(false).await;
    let (replacement, new) = device(false).await;
    let dc = DataCenterClient::new(&manager);
    let first = dc.read_visible_points(2, tags(), false, String::new()).await.unwrap();
    assert!(first.cursor.is_empty());
    let previous = ReadSession::open(&manager, "DataCenter").await.unwrap();
    manager.update_module_addr("DataCenter", &replacement.manager_addr());
    assert!(previous.ensure_current().is_err());
    let second = dc.read_visible_points(1, tags(), false, String::new()).await.unwrap();
    assert!(!second.cursor.is_empty());
    assert_eq!(old.points.lock().len(), 1);
    assert_eq!(new.points.lock().len(), 1);
}

// 游标失效时仅补拉一次。越界、重复索引不能把值配给错误的点。
#[tokio::test]
async fn reset_is_bounded_and_invalid_indices_are_rejected() {
    let (manager, device) = device(false).await;
    let client = DataCenterClient::new(&manager);
    let full = client.read_visible_points(1, tags(), false, "失效".into()).await.unwrap();
    assert!(full.full);
    assert_eq!(full.updates[0].sequence, 7);
    assert_eq!(device.points.lock()[1].tags, tags());
    assert!(client.read_visible_points(4, tags(), false, "失效".into()).await.is_err());
    assert_eq!(device.points.lock().len(), 4);
    assert!(client.read_visible_points(1, vec!["点".into()], false, String::new()).await.is_err());
    assert!(client.read_visible_points(5, tags(), false, "重复".into()).await.is_err());
}

// 平台打开隧道已有 15 秒时限，不能套用直连的短时限。
#[test]
fn polling_budget_depends_on_transport() {
    assert_eq!(poll_budget(false), Duration::from_secs(5));
    assert_eq!(poll_budget(true), Duration::from_secs(30));
}

// 两秒后需要重拉或回退，下一次 RPC 不应再获得完整的五秒预算。
#[tokio::test]
async fn reset_and_fallback_share_the_original_poll_budget() {
    let (manager, device) = device(false).await;
    let dc = DataCenterClient::new(&manager);
    let rtu = ModbusRtuClient::new(&manager);
    let (points, links) = tokio::time::timeout(Duration::from_secs(6), async {
        tokio::join!(
            dc.read_visible_points(6, tags(), false, "失效".into()),
            rtu.list_link_changes("慢旧设备".into()),
        )
    })
    .await
    .expect("点位重拉或连接列表回退未在总时限内退出");
    for error in [points.unwrap_err(), links.err().expect("回退应超时")] {
        let message = error.to_string();
        assert!(message.contains("直连") && message.contains("超时"));
    }
    assert_eq!(device.points.lock()[1].tags, tags());
    assert_eq!(*device.links.lock(), ["慢旧设备", "已回退"]);
    // 只有明确的 UNIMPLEMENTED 会被记住，超时不会禁用点位增量。
    let next = dc.read_visible_points(1, tags(), false, String::new()).await.unwrap();
    assert!(!next.cursor.is_empty());
    assert!(rtu.list_link_changes(String::new()).await.unwrap().full);
    assert_eq!(device.links.lock().len(), 2);
}

// 空集不能向旧下位机发全点读取，大集合走过滤快照，不把设备标记为不支持增量。
#[tokio::test]
async fn visible_tag_bounds_guard_full_snapshot_semantics() {
    let (manager, device) = device(false).await;
    let client = DataCenterClient::new(&manager);
    let empty = client.read_visible_points(1, vec![], false, String::new()).await.unwrap();
    assert!(empty.full && empty.updates.is_empty());
    for invalid in [vec![String::new()], vec!["点".into(), "点".into()]] {
        assert!(client.read_visible_points(1, invalid, false, String::new()).await.is_err());
    }
    let mut many: Vec<_> = (0..513).map(|n| n.to_string()).collect();
    let full = client.read_visible_points(1, many.clone(), false, String::new()).await.unwrap();
    assert!(full.full && full.cursor.is_empty());
    assert_eq!(full.updates[0].tag, "0");
    assert!(device.points.lock().is_empty());
    many.pop();
    client.read_visible_points(1, many, false, String::new()).await.unwrap();
    assert_eq!(device.points.lock()[0].tags.len(), 512);
}

// 原请求迟到的 UNIMPLEMENTED 不得使新设备失去增量能力。
#[tokio::test]
async fn stale_unsupported_reply_does_not_disable_new_device() {
    let (manager, _) = device(false).await;
    let old = ReadSession::open(&manager, "DataCenter").await.unwrap();
    let result = old.incremental::<()>("ReadVisiblePoints", async {
        manager.clear_runtime_cache();
        Err(Status::unimplemented("旧设备").into())
    }).await;
    assert!(result.is_err());
    manager.update_module_addr("DataCenter", &manager.manager_addr());
    let current = DataCenterClient::new(&manager)
        .read_visible_points(1, tags(), false, String::new()).await.unwrap();
    assert!(!current.cursor.is_empty());
}

// 模板预检继续比较版本。预检通过后，写入不带读取元数据，不自动降级或重试。
#[tokio::test]
async fn template_check_and_write_have_separate_compression_policies() {
    let (manager, device) = device(false).await;
    let rtu = ModbusRtuClient::new(&manager);
    for (revision, expected_writes) in [(8, 0), (9, 1)] {
        let error = rtu
            .upsert_point_table("总线".into(), vec![], true, Some(revision), Some("{}".into()))
            .await
            .unwrap_err();
        if revision == 9 {
            assert_eq!(error.downcast_ref::<Status>().unwrap().code(), Code::Unimplemented);
        } else {
            assert!(error.to_string().contains("已变化"));
        }
        assert_eq!(device.writes.load(Ordering::Relaxed), expected_writes);
    }
}
