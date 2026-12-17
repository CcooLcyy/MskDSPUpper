use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::grpc::data_center::{
    DataCenterClient, StableRoute as Route, StableRouteEndpoint as Endpoint,
};
use crate::proto::data_center_proto::{
    point_value, ConnectionInfo, GetLatestRequest, GetSourceLatestRequest, ListRoutesRequest,
    PointUpdate, SourcePointUpdate, ThroughputSnapshot,
};
use crate::state::AppState;

// ── DTOs ──

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ConnectionInfoDto {
    pub conn_id: u32,
    pub module_name: String,
    pub conn_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_count: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ConnTagsDto {
    pub conn_id: u32,
    pub tags: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct EndpointDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conn_id: Option<u32>,
    #[serde(default)]
    pub module_name: String,
    #[serde(default)]
    pub conn_name: String,
    pub tag: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RouteDto {
    pub src: EndpointDto,
    pub dst: EndpointDto,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PointUpdateDto {
    pub src_conn_id: u32,
    pub src_tag: String,
    pub dst_conn_id: u32,
    pub dst_tag: String,
    pub value: Option<PointValueDto>,
    pub ts_ms: i64,
    pub quality: i32,
    #[serde(default)]
    pub quality_flags: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SourcePointUpdateDto {
    pub conn_id: u32,
    pub tag: String,
    pub value: Option<PointValueDto>,
    pub ts_ms: i64,
    pub quality: i32,
    #[serde(default)]
    pub quality_flags: Option<u32>,
    pub sequence: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ThroughputSampleDto {
    pub timestamp_ms: i64,
    pub routed_points_per_second: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ThroughputSnapshotDto {
    pub process_start_time_ms: i64,
    pub samples: Vec<ThroughputSampleDto>,
    pub current_points_per_second: u64,
    pub peak_points_per_second: u64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "type", content = "value")]
pub enum PointValueDto {
    Bool(bool),
    Int(i64),
    Double(f64),
    Decimal(String),
    String(String),
    Bytes(Vec<u8>),
}

// ── From Proto ──

impl From<ConnectionInfo> for ConnectionInfoDto {
    fn from(info: ConnectionInfo) -> Self {
        Self {
            conn_id: info.conn_id,
            module_name: info.module_name,
            conn_name: info.conn_name,
            tag_count: info.tag_count,
        }
    }
}

impl From<crate::proto::data_center_proto::ConnTags> for ConnTagsDto {
    fn from(ct: crate::proto::data_center_proto::ConnTags) -> Self {
        Self {
            conn_id: ct.conn_id,
            tags: ct.tags,
        }
    }
}

fn endpoint_from_proto(
    ep: Option<Endpoint>,
    connection_lookup: &HashMap<u32, (String, String)>,
) -> EndpointDto {
    match ep {
        Some(e) => {
            let (fallback_module_name, fallback_conn_name) = connection_lookup
                .get(&e.conn_id)
                .cloned()
                .unwrap_or_else(|| (String::new(), String::new()));
            let module_name = if e.module_name.is_empty() {
                fallback_module_name
            } else {
                e.module_name
            };
            let conn_name = if e.conn_name.is_empty() {
                fallback_conn_name
            } else {
                e.conn_name
            };

            EndpointDto {
                conn_id: (e.conn_id != 0).then_some(e.conn_id),
                module_name,
                conn_name,
                tag: e.tag,
            }
        }
        None => EndpointDto {
            conn_id: None,
            module_name: String::new(),
            conn_name: String::new(),
            tag: String::new(),
        },
    }
}

fn point_value_from_proto(
    pv: Option<crate::proto::data_center_proto::PointValue>,
) -> Option<PointValueDto> {
    pv.and_then(|v| {
        v.kind.map(|k| match k {
            point_value::Kind::BoolValue(b) => PointValueDto::Bool(b),
            point_value::Kind::IntValue(i) => PointValueDto::Int(i),
            point_value::Kind::DoubleValue(d) => PointValueDto::Double(d),
            point_value::Kind::DecimalValue(d) => PointValueDto::Decimal(d),
            point_value::Kind::StringValue(s) => PointValueDto::String(s),
            point_value::Kind::BytesValue(b) => PointValueDto::Bytes(b),
        })
    })
}

impl RouteDto {
    fn from_proto(r: Route, connection_lookup: &HashMap<u32, (String, String)>) -> Self {
        Self {
            src: endpoint_from_proto(r.src, connection_lookup),
            dst: endpoint_from_proto(r.dst, connection_lookup),
        }
    }
}

impl From<PointUpdate> for PointUpdateDto {
    fn from(pu: PointUpdate) -> Self {
        Self {
            src_conn_id: pu.src_conn_id,
            src_tag: pu.src_tag,
            dst_conn_id: pu.dst_conn_id,
            dst_tag: pu.dst_tag,
            value: point_value_from_proto(pu.value),
            ts_ms: pu.ts_ms,
            quality: pu.quality,
            quality_flags: pu.quality_flags,
        }
    }
}

impl From<SourcePointUpdate> for SourcePointUpdateDto {
    fn from(update: SourcePointUpdate) -> Self {
        Self {
            conn_id: update.conn_id,
            tag: update.tag,
            value: point_value_from_proto(update.value),
            ts_ms: update.ts_ms,
            quality: update.quality,
            quality_flags: update.quality_flags,
            sequence: update.sequence,
        }
    }
}

impl From<ThroughputSnapshot> for ThroughputSnapshotDto {
    fn from(snapshot: ThroughputSnapshot) -> Self {
        Self {
            process_start_time_ms: snapshot.process_start_time_ms,
            samples: snapshot
                .samples
                .into_iter()
                .map(|sample| ThroughputSampleDto {
                    timestamp_ms: sample.timestamp_ms,
                    routed_points_per_second: sample.routed_points_per_second,
                })
                .collect(),
            current_points_per_second: snapshot.current_points_per_second,
            peak_points_per_second: snapshot.peak_points_per_second,
            updated_at_ms: snapshot.updated_at_ms,
        }
    }
}

// ── To Proto ──

impl EndpointDto {
    fn into_proto(self) -> Endpoint {
        Endpoint {
            conn_id: self.conn_id.unwrap_or_default(),
            module_name: self.module_name,
            conn_name: self.conn_name,
            tag: self.tag,
        }
    }
}

impl RouteDto {
    fn into_proto(self) -> Route {
        Route {
            src: Some(self.src.into_proto()),
            dst: Some(self.dst.into_proto()),
        }
    }
}

// ── Tauri Commands ──

#[tauri::command]
pub async fn dc_list_connections(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionInfoDto>, String> {
    let client = DataCenterClient::new(&state.conn_manager);
    let resp = client.list_connections().await.map_err(|error| {
        tracing::error!(error = %error, "获取 DataCenter 连接列表失败");
        error.to_string()
    })?;
    let connections = resp.conns.into_iter().map(|c| c.into()).collect::<Vec<_>>();
    tracing::info!(
        connection_count = connections.len(),
        "获取 DataCenter 连接列表完成"
    );
    Ok(connections)
}

#[tauri::command]
pub async fn dc_get_conn_tags(
    state: State<'_, AppState>,
    conn_id: u32,
) -> Result<ConnTagsDto, String> {
    let client = DataCenterClient::new(&state.conn_manager);
    let ct = client.get_conn_tags(conn_id).await.map_err(|error| {
        tracing::error!(conn_id, error = %error, "获取 DataCenter 连接标签失败");
        error.to_string()
    })?;
    Ok(ct.into())
}

#[tauri::command]
pub async fn dc_get_or_create_connection(
    state: State<'_, AppState>,
    module_name: String,
    conn_name: String,
) -> Result<ConnectionInfoDto, String> {
    let client = DataCenterClient::new(&state.conn_manager);
    client
        .get_or_create_connection(module_name, conn_name)
        .await
        .map(Into::into)
        .map_err(|error| {
            tracing::error!(error = %error, "注册 DataCenter 连接失败");
            error.to_string()
        })
}

#[tauri::command]
pub async fn dc_upsert_conn_tags(
    state: State<'_, AppState>,
    conn_id: u32,
    tags: Vec<String>,
    replace: bool,
) -> Result<(), String> {
    let client = DataCenterClient::new(&state.conn_manager);
    client
        .upsert_conn_tags(conn_id, tags, replace)
        .await
        .map_err(|error| {
            tracing::error!(conn_id, error = %error, "保存 DataCenter 连接标签失败");
            error.to_string()
        })
}

#[tauri::command]
pub async fn dc_list_routes(
    state: State<'_, AppState>,
    src_conn_id: u32,
    src_tag: String,
    dst_conn_id: u32,
    dst_tag: String,
    expected_routes: Option<Vec<RouteDto>>,
) -> Result<Vec<RouteDto>, String> {
    let client = DataCenterClient::new(&state.conn_manager);
    let request = ListRoutesRequest {
        src_conn_id,
        src_tag,
        dst_conn_id,
        dst_tag,
        ..Default::default()
    };
    let expected = expected_routes.map(|routes| routes.into_iter().map(RouteDto::into_proto).collect());
    let (routes, connections) = client
        .list_routes(request, expected)
        .await
        .map_err(|error| {
            tracing::error!(src_conn_id, dst_conn_id, error = %error, "获取 DataCenter 路由失败");
            error.to_string()
        })?;
    let connection_lookup = connections
        .into_iter()
        .map(|conn| (conn.conn_id, (conn.module_name, conn.conn_name)))
        .collect();
    let routes = routes
        .into_iter()
        .map(|r| RouteDto::from_proto(r, &connection_lookup))
        .collect::<Vec<_>>();
    tracing::info!(route_count = routes.len(), "获取 DataCenter 路由完成");
    Ok(routes)
}

#[tauri::command]
pub async fn dc_upsert_routes(
    state: State<'_, AppState>,
    routes: Vec<RouteDto>,
    replace: bool,
) -> Result<(), String> {
    tracing::info!(
        route_count = routes.len(),
        replace,
        "开始保存 DataCenter 路由"
    );
    let client = DataCenterClient::new(&state.conn_manager);
    client
        .upsert_routes(routes.into_iter().map(RouteDto::into_proto).collect(), replace)
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "保存 DataCenter 路由失败");
            error.to_string()
        })?;
    tracing::info!("保存 DataCenter 路由完成");
    Ok(())
}

#[tauri::command]
pub async fn dc_delete_routes(
    state: State<'_, AppState>,
    routes: Vec<RouteDto>,
) -> Result<(), String> {
    tracing::info!(route_count = routes.len(), "开始删除 DataCenter 路由");
    let client = DataCenterClient::new(&state.conn_manager);
    client
        .delete_routes(routes.into_iter().map(RouteDto::into_proto).collect())
        .await
        .map_err(|error| {
            tracing::error!(error = %error, "删除 DataCenter 路由失败");
            error.to_string()
        })?;
    tracing::info!("删除 DataCenter 路由完成");
    Ok(())
}

#[tauri::command]
pub async fn dc_get_latest(
    state: State<'_, AppState>,
    conn_id: u32,
    tags: Vec<String>,
) -> Result<Vec<PointUpdateDto>, String> {
    let client = DataCenterClient::new(&state.conn_manager);
    let resp = client
        .get_latest(GetLatestRequest { conn_id, tags })
        .await
        .map_err(|error| {
            tracing::error!(conn_id, error = %error, "获取 DataCenter 最新点值失败");
            error.to_string()
        })?;
    Ok(resp.updates.into_iter().map(|u| u.into()).collect())
}

#[tauri::command]
pub async fn dc_get_source_latest(
    state: State<'_, AppState>,
    conn_id: u32,
    tags: Vec<String>,
) -> Result<Vec<SourcePointUpdateDto>, String> {
    let client = DataCenterClient::new(&state.conn_manager);
    let resp = client
        .get_source_latest(GetSourceLatestRequest { conn_id, tags })
        .await
        .map_err(|error| {
            tracing::error!(conn_id, error = %error, "获取 DataCenter 源端最新点值失败");
            error.to_string()
        })?;
    tracing::debug!(
        conn_id,
        update_count = resp.updates.len(),
        "获取 DataCenter 源端最新点值完成"
    );
    Ok(resp
        .updates
        .into_iter()
        .map(SourcePointUpdateDto::from)
        .collect())
}

#[tauri::command]
pub async fn dc_read_visible_points(
    state: State<'_, AppState>,
    conn_id: u32,
    tags: Vec<String>,
    destination: bool,
    cursor: String,
) -> Result<VisiblePointsDto, String> {
    let changes = DataCenterClient::new(&state.conn_manager)
        .read_visible_points(conn_id, tags, destination, cursor)
        .await
        .map_err(|error| error.to_string())?;
    Ok(VisiblePointsDto {
        cursor: changes.cursor,
        full: changes.full,
        updates: changes.updates.into_iter().map(Into::into).collect(),
        removed: changes.removed,
        times: changes
            .times
            .into_iter()
            .map(|(tag, ts_ms)| VisibleTimeDto { tag, ts_ms })
            .collect(),
    })
}

#[derive(Serialize)]
pub struct VisiblePointsDto {
    cursor: String,
    full: bool,
    updates: Vec<SourcePointUpdateDto>,
    removed: Vec<String>,
    times: Vec<VisibleTimeDto>,
}

#[derive(Serialize)]
struct VisibleTimeDto {
    tag: String,
    ts_ms: i64,
}

#[tauri::command]
pub async fn dc_get_throughput_snapshot(
    state: State<'_, AppState>,
) -> Result<ThroughputSnapshotDto, String> {
    let client = DataCenterClient::new(&state.conn_manager);
    let snapshot = client.get_throughput_snapshot().await.map_err(|error| {
        tracing::error!(error = %error, "获取 DataCenter 吞吐量快照失败");
        error.to_string()
    })?;
    tracing::debug!(
        samples = snapshot.samples.len(),
        current_points_per_second = snapshot.current_points_per_second,
        peak_points_per_second = snapshot.peak_points_per_second,
        "获取 DataCenter 吞吐量快照完成"
    );
    Ok(snapshot.into())
}

#[cfg(test)]
mod connection_tests {
    use super::*;

    // 标签数量未知时省略字段，显式零仍可与旧设备的未知数区分。
    #[test]
    fn preserves_optional_tag_count() {
        for count in [None, Some(0), Some(614)] {
            let dto = ConnectionInfoDto::from(ConnectionInfo {
                tag_count: count,
                ..Default::default()
            });
            let json = serde_json::to_value(dto).unwrap();
            assert_eq!(json.get("tag_count").map(|v| v.as_u64().unwrap()), count.map(u64::from));
        }
    }
}

#[cfg(test)]
mod communication_quality_tests {
    use super::*;

    // 验证：路由输入和源端状态均保留品质位的缺席、显式零及未知位。
    #[test]
    fn preserves_communication_quality_flags() {
        for flags in [None, Some(0), Some(128), Some(256)] {
            let routed = PointUpdateDto::from(PointUpdate {
                quality: 1,
                quality_flags: flags,
                ..Default::default()
            });
            let source = SourcePointUpdateDto::from(SourcePointUpdate {
                quality: 1,
                quality_flags: flags,
                ..Default::default()
            });
            assert_eq!(routed.quality_flags, flags);
            assert_eq!(source.quality_flags, flags);
        }
    }

    // 验证：旧的界面点值 JSON 缺少新字段时仍可读取。
    #[test]
    fn accepts_legacy_point_without_quality_flags() {
        let json = r#"{"src_conn_id":1,"src_tag":"state","dst_conn_id":2,"dst_tag":"online","value":null,"ts_ms":1,"quality":1}"#;
        let update: PointUpdateDto = serde_json::from_str(json).unwrap();
        assert_eq!(update.quality_flags, None);
    }
}
