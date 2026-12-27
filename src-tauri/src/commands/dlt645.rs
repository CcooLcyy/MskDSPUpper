use serde::{Deserialize, Serialize};
use tauri::State;

use crate::grpc::dlt645::Dlt645Client;
use crate::grpc::read::{PointPageInfo, PointPageQuery};
use crate::proto::dlt645_proto::{
    AppendPointTableRequest, Block, BlockItem, GetConfigResponse, LinkConfig, LinkInfo, MqttConfig as ProtoMqttConfig,
    Point, PointTable, UpdateConfigResponse,
};
use crate::state::AppState;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645MqttConfigDto {
    pub host: String,
    pub port: u32,
    pub client_id: String,
    pub username: String,
    pub password: String,
    pub keepalive_sec: u32,
    pub clean_session: bool,
    pub connect_timeout_ms: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645LinkConfigDto {
    pub conn_name: String,
    pub protocol_variant: i32,
    pub meter_addr: String,
    pub device_no: String,
    pub transport_type: i32,
    pub comm_mode: i32,
    pub poll_interval_ms: u32,
    pub poll_item_interval_ms: u32,
    pub request_timeout_ms: u32,
    pub serial_port: String,
    pub serial_baud_rate: u32,
    pub serial_data_bits: u32,
    pub serial_parity: i32,
    pub serial_stop_bits: i32,
    pub serial_byte_timeout_ms: u32,
    pub serial_frame_timeout_ms: u32,
    pub serial_est_size: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645LinkInfoDto {
    pub config: Option<Dlt645LinkConfigDto>,
    pub conn_id: u32,
    pub state: i32,
    pub last_error: String,
    pub communication_state: i32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645PointDto {
    pub tag: String,
    pub di: String,
    pub data_len: u32,
    pub data_type: i32,
    pub access: i32,
    pub scale: f64,
    pub offset: f64,
    pub deadband: f64,
    #[serde(default)]
    pub scale_decimal: String,
    #[serde(default)]
    pub offset_decimal: String,
    #[serde(default)]
    pub deadband_decimal: String,
    pub byte_index: Option<u32>,
    pub bit_index: Option<u32>,
    pub enum_mask: Option<u32>,
    pub enum_value: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645BlockItemDto {
    pub tag: String,
    pub data_len: u32,
    pub data_type: i32,
    pub access: i32,
    pub scale: f64,
    pub offset: f64,
    pub deadband: f64,
    #[serde(default)]
    pub scale_decimal: String,
    #[serde(default)]
    pub offset_decimal: String,
    #[serde(default)]
    pub deadband_decimal: String,
    pub trim_right_space: Option<bool>,
    pub byte_index: Option<u32>,
    pub bit_index: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645BlockDto {
    pub block_di: String,
    pub block_data_len: u32,
    pub items: Vec<Dlt645BlockItemDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645PointTableDto {
    pub conn_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<PointPageInfo>,
    pub points: Vec<Dlt645PointDto>,
    pub blocks: Vec<Dlt645BlockDto>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PcdTemplateContext {
    link: Dlt645LinkInfoDto,
    table: Dlt645PointTableDto,
    runtime_generation: String,
    auth_generation: String,
}

#[derive(Debug, Serialize)]
pub struct PcdTemplateApplyResult {
    restart_error: Option<String>,
    target_changed: bool,
}

#[derive(Debug, Deserialize)]
pub struct PcdTemplateSelection {
    points: Vec<Dlt645PointDto>,
    blocks: Vec<Dlt645BlockDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645UpdateConfigResponseDto {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Dlt645MqttConfigStatusDto {
    pub configured: bool,
    pub mqtt: Option<Dlt645MqttConfigDto>,
    pub message: String,
}

impl From<ProtoMqttConfig> for Dlt645MqttConfigDto {
    fn from(config: ProtoMqttConfig) -> Self {
        Self {
            host: config.host,
            port: config.port,
            client_id: config.client_id,
            username: config.username,
            password: config.password,
            keepalive_sec: config.keepalive_sec,
            clean_session: config.clean_session,
            connect_timeout_ms: config.connect_timeout_ms,
        }
    }
}

impl From<GetConfigResponse> for Dlt645MqttConfigStatusDto {
    fn from(resp: GetConfigResponse) -> Self {
        Self {
            configured: resp.configured,
            mqtt: resp.mqtt.map(Into::into),
            message: resp.message,
        }
    }
}

impl From<LinkConfig> for Dlt645LinkConfigDto {
    fn from(config: LinkConfig) -> Self {
        Self {
            conn_name: config.conn_name,
            protocol_variant: config.protocol_variant,
            meter_addr: config.meter_addr,
            device_no: config.device_no,
            transport_type: config.transport_type,
            comm_mode: config.comm_mode,
            poll_interval_ms: config.poll_interval_ms,
            poll_item_interval_ms: config.poll_item_interval_ms,
            request_timeout_ms: config.request_timeout_ms,
            serial_port: config.serial_port,
            serial_baud_rate: config.serial_baud_rate,
            serial_data_bits: config.serial_data_bits,
            serial_parity: config.serial_parity,
            serial_stop_bits: config.serial_stop_bits,
            serial_byte_timeout_ms: config.serial_byte_timeout_ms,
            serial_frame_timeout_ms: config.serial_frame_timeout_ms,
            serial_est_size: config.serial_est_size,
        }
    }
}

impl From<LinkInfo> for Dlt645LinkInfoDto {
    fn from(link: LinkInfo) -> Self {
        Self {
            config: link.config.map(|config| config.into()),
            conn_id: link.conn_id,
            state: link.state,
            last_error: link.last_error,
            communication_state: link.communication_state,
        }
    }
}

impl From<Point> for Dlt645PointDto {
    fn from(point: Point) -> Self {
        Self {
            tag: point.tag,
            di: point.di,
            data_len: point.data_len,
            data_type: point.r#type,
            access: point.access,
            scale: point.scale,
            offset: point.offset,
            deadband: point.deadband,
            scale_decimal: point.scale_decimal,
            offset_decimal: point.offset_decimal,
            deadband_decimal: point.deadband_decimal,
            byte_index: point.byte_index,
            bit_index: point.bit_index,
            enum_mask: point.enum_mask,
            enum_value: point.enum_value,
        }
    }
}

impl From<BlockItem> for Dlt645BlockItemDto {
    fn from(item: BlockItem) -> Self {
        Self {
            tag: item.tag,
            data_len: item.data_len,
            data_type: item.r#type,
            access: item.access,
            scale: item.scale,
            offset: item.offset,
            deadband: item.deadband,
            scale_decimal: item.scale_decimal,
            offset_decimal: item.offset_decimal,
            deadband_decimal: item.deadband_decimal,
            trim_right_space: item.trim_right_space,
            byte_index: item.byte_index,
            bit_index: item.bit_index,
        }
    }
}

impl From<Block> for Dlt645BlockDto {
    fn from(block: Block) -> Self {
        Self {
            block_di: block.block_di,
            block_data_len: block.block_data_len,
            items: block.items.into_iter().map(|item| item.into()).collect(),
        }
    }
}

impl From<PointTable> for Dlt645PointTableDto {
    fn from(table: PointTable) -> Self {
        Self {
            conn_name: table.conn_name,
            page: table.page.map(Into::into),
            points: table.points.into_iter().map(|point| point.into()).collect(),
            blocks: table.blocks.into_iter().map(|block| block.into()).collect(),
        }
    }
}

impl From<UpdateConfigResponse> for Dlt645UpdateConfigResponseDto {
    fn from(resp: UpdateConfigResponse) -> Self {
        Self {
            ok: resp.ok,
            message: resp.message,
        }
    }
}

impl Dlt645MqttConfigDto {
    pub(crate) fn to_proto(&self) -> ProtoMqttConfig {
        ProtoMqttConfig {
            host: self.host.clone(),
            port: self.port,
            client_id: self.client_id.clone(),
            username: self.username.clone(),
            password: self.password.clone(),
            keepalive_sec: self.keepalive_sec,
            clean_session: self.clean_session,
            connect_timeout_ms: self.connect_timeout_ms,
        }
    }
}

impl Dlt645LinkConfigDto {
    pub(crate) fn to_proto(&self) -> LinkConfig {
        LinkConfig {
            conn_name: self.conn_name.clone(),
            protocol_variant: self.protocol_variant,
            meter_addr: self.meter_addr.clone(),
            device_no: self.device_no.clone(),
            transport_type: self.transport_type,
            comm_mode: self.comm_mode,
            poll_interval_ms: self.poll_interval_ms,
            request_timeout_ms: self.request_timeout_ms,
            serial_port: self.serial_port.clone(),
            serial_baud_rate: self.serial_baud_rate,
            serial_data_bits: self.serial_data_bits,
            serial_parity: self.serial_parity,
            serial_stop_bits: self.serial_stop_bits,
            serial_byte_timeout_ms: self.serial_byte_timeout_ms,
            serial_frame_timeout_ms: self.serial_frame_timeout_ms,
            serial_est_size: self.serial_est_size,
            poll_item_interval_ms: self.poll_item_interval_ms,
        }
    }
}

impl Dlt645PointDto {
    pub(crate) fn to_proto(&self) -> Point {
        Point {
            tag: self.tag.clone(),
            di: self.di.clone(),
            data_len: self.data_len,
            r#type: self.data_type,
            access: self.access,
            scale: self.scale,
            offset: self.offset,
            deadband: self.deadband,
            scale_decimal: self.scale_decimal.clone(),
            offset_decimal: self.offset_decimal.clone(),
            deadband_decimal: self.deadband_decimal.clone(),
            byte_index: self.byte_index,
            bit_index: self.bit_index,
            enum_mask: self.enum_mask,
            enum_value: self.enum_value,
        }
    }
}

impl Dlt645BlockItemDto {
    pub(crate) fn to_proto(&self) -> BlockItem {
        BlockItem {
            tag: self.tag.clone(),
            data_len: self.data_len,
            r#type: self.data_type,
            access: self.access,
            scale: self.scale,
            offset: self.offset,
            deadband: self.deadband,
            scale_decimal: self.scale_decimal.clone(),
            offset_decimal: self.offset_decimal.clone(),
            deadband_decimal: self.deadband_decimal.clone(),
            trim_right_space: self.trim_right_space,
            byte_index: self.byte_index,
            bit_index: self.bit_index,
        }
    }
}

impl Dlt645BlockDto {
    pub(crate) fn to_proto(&self) -> Block {
        Block {
            block_di: self.block_di.clone(),
            block_data_len: self.block_data_len,
            items: self.items.iter().map(|item| item.to_proto()).collect(),
        }
    }
}

#[tauri::command]
pub async fn dlt645_update_config(
    state: State<'_, AppState>,
    mqtt: Dlt645MqttConfigDto,
) -> Result<Dlt645UpdateConfigResponseDto, String> {
    tracing::info!(protocol = "DLT645", "开始更新 MQTT 配置");
    let client = Dlt645Client::new(&state.conn_manager);
    let resp = client
        .update_config(mqtt.to_proto())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", error = %error, "更新 MQTT 配置失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "DLT645", "更新 MQTT 配置完成");
    Ok(resp.into())
}

#[tauri::command]
pub async fn dlt645_get_config(
    state: State<'_, AppState>,
) -> Result<Dlt645MqttConfigStatusDto, String> {
    tracing::info!(protocol = "DLT645", "开始查询 MQTT 配置");
    let client = Dlt645Client::new(&state.conn_manager);
    let resp = client.get_config().await.map_err(|error| {
        tracing::error!(protocol = "DLT645", error = %error, "查询 MQTT 配置失败");
        error.to_string()
    })?;
    tracing::info!(protocol = "DLT645", configured = resp.configured, "查询 MQTT 配置完成");
    Ok(resp.into())
}

#[tauri::command]
pub async fn dlt645_upsert_link(
    state: State<'_, AppState>,
    config: Dlt645LinkConfigDto,
    create_only: bool,
) -> Result<Dlt645LinkInfoDto, String> {
    let conn_name = config.conn_name.clone();
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, create_only, "开始保存协议连接配置");
    let client = Dlt645Client::new(&state.conn_manager);
    let link = client
        .upsert_link(config.to_proto(), create_only)
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", conn_name = %conn_name, error = %error, "保存协议连接配置失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "保存协议连接配置完成");
    Ok(link.into())
}

#[tauri::command]
pub async fn dlt645_rename_link(
    state: State<'_, AppState>,
    old_conn_name: String,
    new_conn_name: String,
) -> Result<Dlt645LinkInfoDto, String> {
    tracing::info!(protocol = "DLT645", old_conn_name = %old_conn_name, new_conn_name = %new_conn_name, "开始重命名协议连接");
    let client = Dlt645Client::new(&state.conn_manager);
    let link = client
        .rename_link(old_conn_name.clone(), new_conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", old_conn_name = %old_conn_name, new_conn_name = %new_conn_name, error = %error, "重命名协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "DLT645", old_conn_name = %old_conn_name, new_conn_name = %new_conn_name, "重命名协议连接完成");
    Ok(link.into())
}

#[tauri::command]
pub async fn dlt645_get_link(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<Dlt645LinkInfoDto, String> {
    let client = Dlt645Client::new(&state.conn_manager);
    let link = client
        .get_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", conn_name = %conn_name, error = %error, "获取协议连接失败");
            error.to_string()
        })?;
    Ok(link.into())
}

#[tauri::command]
pub async fn dlt645_list_links(
    state: State<'_, AppState>,
) -> Result<Vec<Dlt645LinkInfoDto>, String> {
    let client = Dlt645Client::new(&state.conn_manager);
    let links = client.list_links().await.map_err(|error| {
        tracing::error!(protocol = "DLT645", error = %error, "获取协议连接列表失败");
        error.to_string()
    })?;
    tracing::info!(
        protocol = "DLT645",
        link_count = links.len(),
        "获取协议连接列表完成"
    );
    Ok(links.into_iter().map(|link| link.into()).collect())
}

#[tauri::command]
pub async fn dlt645_list_link_changes(
    state: State<'_, AppState>,
    cursor: String,
) -> Result<crate::grpc::read::LinkChanges<Dlt645LinkInfoDto>, String> {
    Dlt645Client::new(&state.conn_manager)
        .list_link_changes(cursor)
        .await
        .map(|changes| changes.into_dto())
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn dlt645_delete_link(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<(), String> {
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "开始删除协议连接");
    let client = Dlt645Client::new(&state.conn_manager);
    client
        .delete_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", conn_name = %conn_name, error = %error, "删除协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "删除协议连接完成");
    Ok(())
}

#[tauri::command]
pub async fn dlt645_start_link(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<(), String> {
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "开始启动协议连接");
    let client = Dlt645Client::new(&state.conn_manager);
    client
        .start_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", conn_name = %conn_name, error = %error, "启动协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "启动协议连接请求完成");
    Ok(())
}

#[tauri::command]
pub async fn dlt645_stop_link(state: State<'_, AppState>, conn_name: String) -> Result<(), String> {
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "开始停止协议连接");
    let client = Dlt645Client::new(&state.conn_manager);
    client
        .stop_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", conn_name = %conn_name, error = %error, "停止协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "停止协议连接请求完成");
    Ok(())
}

#[tauri::command]
pub async fn dlt645_upsert_point_table(
    state: State<'_, AppState>,
    conn_name: String,
    points: Vec<Dlt645PointDto>,
    blocks: Vec<Dlt645BlockDto>,
    replace: bool,
    expected_revision: Option<String>,
) -> Result<Option<String>, String> {
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, point_count = points.len(), block_count = blocks.len(), replace, "开始保存协议点表");
    let client = Dlt645Client::new(&state.conn_manager);
    let revision = client
        .upsert_point_table(
            conn_name.clone(),
            points.into_iter().map(|point| point.to_proto()).collect(),
            replace,
            blocks.into_iter().map(|block| block.to_proto()).collect(),
            expected_revision,
        )
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", conn_name = %conn_name, error = %error, "保存协议点表失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "DLT645", conn_name = %conn_name, "保存协议点表完成");
    Ok(revision)
}

#[tauri::command]
pub async fn dlt645_get_point_table(
    state: State<'_, AppState>,
    conn_name: String,
    page: Option<PointPageQuery>,
) -> Result<Dlt645PointTableDto, String> {
    let client = Dlt645Client::new(&state.conn_manager);
    let table = client
        .get_point_table_page(conn_name.clone(), page)
        .await
        .map_err(|error| {
            tracing::error!(protocol = "DLT645", conn_name = %conn_name, error = %error, "获取协议点表失败");
            error.to_string()
        })?;
    tracing::info!(
        protocol = "DLT645",
        conn_name = %conn_name,
        point_count = table.points.len(),
        block_count = table.blocks.len(),
        "获取协议点表完成"
    );
    Ok(table.into())
}

#[tauri::command]
pub async fn dlt645_pcd_template_context(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<PcdTemplateContext, String> {
    let (_, _, auth_generation) = state.platform_auth.remote_credentials()?;
    let manager = &state.conn_manager;
    let snapshot = manager.runtime_operation_snapshot()?;
    let client = Dlt645Client::new(&snapshot.connection);
    let (link, table) = tokio::try_join!(
        client.get_link(conn_name.clone()),
        client.get_point_table(conn_name),
    )
    .map_err(|error| error.to_string())?;
    if !manager.runtime_refresh_is_current(&snapshot)
        || !state.platform_auth.remote_generation_valid(auth_generation)
    {
        return Err("设备连接或平台登录已变化，请重新打开模板".into());
    }
    if link.config.as_ref().map(|config| config.protocol_variant) != Some(2)
        || !matches!(link.state, 1 | 2)
        || link.conn_id == 0
    {
        return Err("请选择可配置的 DLT645 PCD 连接".into());
    }
    Ok(PcdTemplateContext {
        link: link.into(),
        table: table.into(),
        runtime_generation: snapshot.generation().to_string(),
        auth_generation: auth_generation.to_string(),
    })
}

#[tauri::command]
pub async fn dlt645_apply_pcd_template(
    state: State<'_, AppState>,
    expected: PcdTemplateContext,
    selection: PcdTemplateSelection,
) -> Result<PcdTemplateApplyResult, String> {
    let (_, _, auth_generation) = state.platform_auth.remote_credentials()?;
    let manager = &state.conn_manager;
    let snapshot = manager.runtime_operation_snapshot()?;
    let check_current = || {
        if expected.runtime_generation != snapshot.generation().to_string()
            || expected.auth_generation != auth_generation.to_string()
            || !manager.runtime_refresh_is_current(&snapshot)
            || !state.platform_auth.remote_generation_valid(auth_generation)
        {
            return Err("设备连接或平台登录已变化，请重新打开模板".to_string());
        }
        Ok(())
    };
    check_current()?;
    if selection.points.is_empty() && selection.blocks.is_empty() {
        return Err("请选择需要添加的单点或数据块".into());
    }
    let config = expected.link.config.as_ref().ok_or("连接配置不存在")?.to_proto();
    let conn_name = &config.conn_name;
    let conn_id = expected.link.conn_id;
    if config.protocol_variant != 2 || conn_id == 0 || expected.table.conn_name != *conn_name {
        return Err("应用目标与预览中的 PCD 连接不一致".into());
    }

    let client = Dlt645Client::new(&snapshot.connection);
    let expected_table = PointTable {
        conn_name: conn_name.clone(),
        points: expected.table.points.iter().map(Dlt645PointDto::to_proto).collect(),
        blocks: expected.table.blocks.iter().map(Dlt645BlockDto::to_proto).collect(),
        page: None,
    };
    let verify_link = |link: &LinkInfo| {
        if link.conn_id != conn_id || link.config.as_ref() != Some(&config) {
            return Err("PCD 连接配置已变化，请重新预览".to_string());
        }
        Ok(())
    };
    let (initial, mut table) = tokio::try_join!(
        client.get_link(conn_name.clone()),
        client.get_point_table(conn_name.clone()),
    )
    .map_err(|error| error.to_string())?;
    check_current()?;
    verify_link(&initial)?;
    if table.page.take().map(PointPageInfo::from) != expected.table.page
        || table != expected_table || initial.state != expected.link.state
    {
        return Err("设备点表或连接状态已变化，请重新预览".into());
    }
    if !matches!(initial.state, 1 | 2) {
        return Err("当前连接状态不能应用模板".into());
    }

    let was_running = initial.state == 2;
    let operation: Result<(), String> = async {
        if was_running {
            client.stop_link(conn_name.clone()).await.map_err(|error| {
                format!("停止抄读失败：{error}")
            })?;
        }
        check_current()?;
        client
            .append_point_table(AppendPointTableRequest {
                conn_name: conn_name.clone(),
                expected_conn_id: conn_id,
                expected_link_config: Some(config.clone()),
                expected_revision: expected.table.page.as_ref().map(|page| page.revision.clone()),
                points: selection.points.iter().map(Dlt645PointDto::to_proto).collect(),
                blocks: selection.blocks.iter().map(Dlt645BlockDto::to_proto).collect(),
            })
            .await
            .map_err(|error| {
                match error.downcast_ref::<tonic::Status>().map(tonic::Status::code) {
                    Some(tonic::Code::Unimplemented) => "当前下位机不支持 PCD 点表严格追加，请更新下位机".into(),
                    _ => format!("追加点表失败，请重新读取点表：{error}"),
                }
            })
    }
    .await;
    let restart_error = if was_running {
        let recovery: Result<(), String> = async {
            let link = client.get_link(conn_name.clone()).await.map_err(|error| error.to_string())?;
            verify_link(&link)?;
            match link.state {
                1 => client.start_link(conn_name.clone()).await.map_err(|error| error.to_string()),
                2 => Ok(()),
                _ => Err("原 PCD 连接的当前状态无法恢复抄读".into()),
            }
        }
        .await;
        recovery.err().map(|error| format!("恢复抄读失败：{error}"))
    } else {
        None
    };
    if let Err(error) = operation {
        return Err(match restart_error {
            Some(restart_error) => format!("{error}。{restart_error}"),
            None => error,
        });
    }
    Ok(PcdTemplateApplyResult {
        restart_error,
        target_changed: !manager.runtime_refresh_is_current(&snapshot),
    })
}

#[cfg(test)]
mod tests {
    use super::{Dlt645PointDto, Point};

    // 验证枚举值 0 在点表读写和配置导出后仍然存在，旧配置缺省字段时仍可读取。
    #[test]
    fn masked_enum_roundtrips_and_old_json_remains_compatible() {
        let point = Point {
            tag: "正常发电".into(),
            di: "02F10005".into(),
            data_len: 2,
            r#type: 1,
            access: 1,
            enum_mask: Some(15),
            enum_value: Some(0),
            ..Default::default()
        };
        let mut json = serde_json::to_value(Dlt645PointDto::from(point.clone())).unwrap();
        let saved: Dlt645PointDto = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(saved.to_proto(), point);
        let fields = json.as_object_mut().unwrap();
        fields.remove("enum_mask");
        fields.remove("enum_value");
        fields.insert("data_type".into(), serde_json::json!(2));
        let old: Dlt645PointDto = serde_json::from_value(json).unwrap();
        assert_eq!(old.to_proto().enum_mask, None);
        assert_eq!(old.to_proto().enum_value, None);
    }
}
