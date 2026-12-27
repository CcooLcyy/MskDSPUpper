use serde::{Deserialize, Serialize};
use tauri::State;

use crate::grpc::modbus_rtu::ModbusRtuClient;
use crate::grpc::read::{PointPageInfo, PointPageQuery};
use crate::proto::modbus_rtu_proto::{
    GetConfigResponse, LinkConfig, LinkInfo, MqttConfig as ProtoMqttConfig, Point, PointTable,
    ReadBlock, ReadPlan, SerialConfig, UpdateConfigResponse,
};
use crate::state::AppState;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusSerialConfigDto {
    pub device: String,
    pub baud_rate: u32,
    pub data_bits: u32,
    pub parity: i32,
    pub stop_bits: i32,
    pub read_timeout_ms: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusMqttConfigDto {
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
pub struct ModbusReadBlockDto {
    pub function: i32,
    pub start: u32,
    pub quantity: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusReadPlanDto {
    pub mode: i32,
    pub blocks: Vec<ModbusReadBlockDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusLinkConfigDto {
    pub conn_name: String,
    pub serial: Option<ModbusSerialConfigDto>,
    pub device_id: u32,
    pub poll_interval_ms: u32,
    pub address_base: i32,
    pub read_plan: Option<ModbusReadPlanDto>,
    pub transport_type: i32,
    pub serial_port: String,
    pub request_timeout_ms: u32,
    pub serial_byte_timeout_ms: u32,
    pub serial_frame_timeout_ms: u32,
    pub serial_est_size: u32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusLinkInfoDto {
    pub config: Option<ModbusLinkConfigDto>,
    pub conn_id: u32,
    pub state: i32,
    pub last_error: String,
    pub communication_state: i32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusPointDto {
    pub tag: String,
    pub function: i32,
    pub address: u32,
    pub data_type: i32,
    pub scale: f64,
    pub offset: f64,
    pub deadband: f64,
    #[serde(default)]
    pub scale_decimal: String,
    #[serde(default)]
    pub offset_decimal: String,
    #[serde(default)]
    pub deadband_decimal: String,
    pub reg_count: u32,
    pub word_order: i32,
    pub byte_order: i32,
    pub bit_index: Option<u32>,
    #[serde(default)]
    pub enum_value: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusPointTableDto {
    pub conn_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<PointPageInfo>,
    pub points: Vec<ModbusPointDto>,
    pub revision: String,
    pub template_bindings_json: String,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct ModbusTemplateSaveOptionsDto {
    pub expected_revision: String,
    pub template_bindings_json: String,
}

impl ModbusTemplateSaveOptionsDto {
    pub(crate) fn to_fields(&self, replace: bool) -> Result<(Option<u64>, Option<String>), String> {
        if !replace {
            return Err("模板更新必须完整保存点表及来源记录".into());
        }
        let revision = crate::platform_templates::validate_revision(&self.expected_revision)
            .map_err(|_| "下位机点表版本无效，请升级下位机并重新读取点表".to_string())?;
        if self.template_bindings_json.len() > 32 * 1024 * 1024 {
            return Err("点表来源记录不能超过 32 MiB".into());
        }
        let value: serde_json::Value = serde_json::from_str(&self.template_bindings_json)
            .map_err(|_| "点表来源记录不是合法 JSON".to_string())?;
        if value
            .get("schema_version")
            .and_then(serde_json::Value::as_u64)
            != Some(1)
            || value
                .get("applications")
                .and_then(serde_json::Value::as_array)
                .is_none()
        {
            return Err("点表来源记录结构不合法".into());
        }
        Ok((Some(revision), Some(self.template_bindings_json.clone())))
    }
}

// 普通编辑只检查版本，不传来源，设备保留已有绑定。模板保存的两处版本必须一致。
pub(crate) fn save_fields(
    options: Option<&ModbusTemplateSaveOptionsDto>,
    expected_revision: Option<&str>,
    replace: bool,
) -> Result<(Option<u64>, Option<String>), String> {
    let expected = expected_revision
        .map(crate::platform_templates::validate_revision)
        .transpose()
        .map_err(|_| "点表版本无效，请重新读取".to_string())?;
    let Some(options) = options else {
        return Ok((expected, None));
    };
    let fields = options.to_fields(replace)?;
    if expected.is_some() && expected != fields.0 {
        return Err("编辑基线与模板来源版本不一致，请重新读取点表".into());
    }
    Ok(fields)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusUpdateConfigResponseDto {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ModbusMqttConfigStatusDto {
    pub configured: bool,
    pub mqtt: Option<ModbusMqttConfigDto>,
    pub message: String,
}

impl From<SerialConfig> for ModbusSerialConfigDto {
    fn from(config: SerialConfig) -> Self {
        Self {
            device: config.device,
            baud_rate: config.baud_rate,
            data_bits: config.data_bits,
            parity: config.parity,
            stop_bits: config.stop_bits,
            read_timeout_ms: config.read_timeout_ms,
        }
    }
}

impl From<ProtoMqttConfig> for ModbusMqttConfigDto {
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

impl From<ReadBlock> for ModbusReadBlockDto {
    fn from(block: ReadBlock) -> Self {
        Self {
            function: block.function,
            start: block.start,
            quantity: block.quantity,
        }
    }
}

impl From<ReadPlan> for ModbusReadPlanDto {
    fn from(plan: ReadPlan) -> Self {
        Self {
            mode: plan.mode,
            blocks: plan.blocks.into_iter().map(|block| block.into()).collect(),
        }
    }
}

impl From<LinkConfig> for ModbusLinkConfigDto {
    fn from(config: LinkConfig) -> Self {
        Self {
            conn_name: config.conn_name,
            serial: config.serial.map(|serial| serial.into()),
            device_id: config.device_id,
            poll_interval_ms: config.poll_interval_ms,
            address_base: config.address_base,
            read_plan: config.read_plan.map(|plan| plan.into()),
            transport_type: config.transport_type,
            serial_port: config.serial_port,
            request_timeout_ms: config.request_timeout_ms,
            serial_byte_timeout_ms: config.serial_byte_timeout_ms,
            serial_frame_timeout_ms: config.serial_frame_timeout_ms,
            serial_est_size: config.serial_est_size,
        }
    }
}

impl From<LinkInfo> for ModbusLinkInfoDto {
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

impl From<Point> for ModbusPointDto {
    fn from(point: Point) -> Self {
        Self {
            tag: point.tag,
            function: point.function,
            address: point.address,
            data_type: point.r#type,
            scale: point.scale,
            offset: point.offset,
            deadband: point.deadband,
            scale_decimal: point.scale_decimal,
            offset_decimal: point.offset_decimal,
            deadband_decimal: point.deadband_decimal,
            reg_count: point.reg_count,
            word_order: point.word_order,
            byte_order: point.byte_order,
            bit_index: point.bit_index,
            enum_value: point.enum_value,
        }
    }
}

impl From<PointTable> for ModbusPointTableDto {
    fn from(table: PointTable) -> Self {
        Self {
            conn_name: table.conn_name,
            page: table.page.map(Into::into),
            points: table.points.into_iter().map(|point| point.into()).collect(),
            revision: table.revision.to_string(),
            template_bindings_json: table.template_bindings_json,
        }
    }
}

impl From<UpdateConfigResponse> for ModbusUpdateConfigResponseDto {
    fn from(resp: UpdateConfigResponse) -> Self {
        Self {
            ok: resp.ok,
            message: resp.message,
        }
    }
}

impl From<GetConfigResponse> for ModbusMqttConfigStatusDto {
    fn from(resp: GetConfigResponse) -> Self {
        Self {
            configured: resp.configured,
            mqtt: resp.mqtt.map(Into::into),
            message: resp.message,
        }
    }
}

impl ModbusSerialConfigDto {
    pub(crate) fn to_proto(&self) -> SerialConfig {
        SerialConfig {
            device: self.device.clone(),
            baud_rate: self.baud_rate,
            data_bits: self.data_bits,
            parity: self.parity,
            stop_bits: self.stop_bits,
            read_timeout_ms: self.read_timeout_ms,
        }
    }
}

impl ModbusMqttConfigDto {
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

impl ModbusReadBlockDto {
    pub(crate) fn to_proto(&self) -> ReadBlock {
        ReadBlock {
            function: self.function,
            start: self.start,
            quantity: self.quantity,
        }
    }
}

impl ModbusReadPlanDto {
    pub(crate) fn to_proto(&self) -> ReadPlan {
        ReadPlan {
            mode: self.mode,
            blocks: self.blocks.iter().map(|block| block.to_proto()).collect(),
        }
    }
}

impl ModbusLinkConfigDto {
    pub(crate) fn to_proto(&self) -> LinkConfig {
        LinkConfig {
            conn_name: self.conn_name.clone(),
            serial: self.serial.as_ref().map(|serial| serial.to_proto()),
            device_id: self.device_id,
            poll_interval_ms: self.poll_interval_ms,
            address_base: self.address_base,
            read_plan: self.read_plan.as_ref().map(|plan| plan.to_proto()),
            transport_type: self.transport_type,
            serial_port: self.serial_port.clone(),
            request_timeout_ms: self.request_timeout_ms,
            serial_byte_timeout_ms: self.serial_byte_timeout_ms,
            serial_frame_timeout_ms: self.serial_frame_timeout_ms,
            serial_est_size: self.serial_est_size,
        }
    }
}

impl ModbusPointDto {
    pub(crate) fn to_proto(&self) -> Point {
        Point {
            tag: self.tag.clone(),
            function: self.function,
            address: self.address,
            r#type: self.data_type,
            scale: self.scale,
            offset: self.offset,
            deadband: self.deadband,
            scale_decimal: self.scale_decimal.clone(),
            offset_decimal: self.offset_decimal.clone(),
            deadband_decimal: self.deadband_decimal.clone(),
            reg_count: self.reg_count,
            word_order: self.word_order,
            byte_order: self.byte_order,
            bit_index: self.bit_index,
            enum_value: self.enum_value,
        }
    }
}

#[tauri::command]
pub async fn modbus_rtu_update_config(
    state: State<'_, AppState>,
    mqtt: ModbusMqttConfigDto,
) -> Result<ModbusUpdateConfigResponseDto, String> {
    tracing::info!(protocol = "ModbusRTU", "开始更新 MQTT 配置");
    let client = ModbusRtuClient::new(&state.conn_manager);
    let resp = client
        .update_config(mqtt.to_proto())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", error = %error, "更新 MQTT 配置失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", "更新 MQTT 配置完成");
    Ok(resp.into())
}

#[tauri::command]
pub async fn modbus_rtu_get_config(
    state: State<'_, AppState>,
) -> Result<ModbusMqttConfigStatusDto, String> {
    tracing::info!(protocol = "ModbusRTU", "开始查询 MQTT 配置");
    let client = ModbusRtuClient::new(&state.conn_manager);
    let resp = client.get_config().await.map_err(|error| {
        tracing::error!(protocol = "ModbusRTU", error = %error, "查询 MQTT 配置失败");
        error.to_string()
    })?;
    tracing::info!(
        protocol = "ModbusRTU",
        configured = resp.configured,
        "查询 MQTT 配置完成"
    );
    Ok(resp.into())
}

#[tauri::command]
pub async fn modbus_rtu_upsert_link(
    state: State<'_, AppState>,
    config: ModbusLinkConfigDto,
    create_only: bool,
) -> Result<ModbusLinkInfoDto, String> {
    let conn_name = config.conn_name.clone();
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, create_only, "开始保存协议连接配置");
    let client = ModbusRtuClient::new(&state.conn_manager);
    let link = client
        .upsert_link(config.to_proto(), create_only)
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", conn_name = %conn_name, error = %error, "保存协议连接配置失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "保存协议连接配置完成");
    Ok(link.into())
}

#[tauri::command]
pub async fn modbus_rtu_rename_link(
    state: State<'_, AppState>,
    old_conn_name: String,
    new_conn_name: String,
) -> Result<ModbusLinkInfoDto, String> {
    tracing::info!(protocol = "ModbusRTU", old_conn_name = %old_conn_name, new_conn_name = %new_conn_name, "开始重命名协议连接");
    let client = ModbusRtuClient::new(&state.conn_manager);
    let link = client
        .rename_link(old_conn_name.clone(), new_conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", old_conn_name = %old_conn_name, new_conn_name = %new_conn_name, error = %error, "重命名协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", old_conn_name = %old_conn_name, new_conn_name = %new_conn_name, "重命名协议连接完成");
    Ok(link.into())
}

#[tauri::command]
pub async fn modbus_rtu_get_link(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<ModbusLinkInfoDto, String> {
    let client = ModbusRtuClient::new(&state.conn_manager);
    let link = client
        .get_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", conn_name = %conn_name, error = %error, "获取协议连接失败");
            error.to_string()
        })?;
    Ok(link.into())
}

#[tauri::command]
pub async fn modbus_rtu_list_links(
    state: State<'_, AppState>,
) -> Result<Vec<ModbusLinkInfoDto>, String> {
    let client = ModbusRtuClient::new(&state.conn_manager);
    let links = client.list_links().await.map_err(|error| {
        tracing::error!(protocol = "ModbusRTU", error = %error, "获取协议连接列表失败");
        error.to_string()
    })?;
    tracing::info!(
        protocol = "ModbusRTU",
        link_count = links.len(),
        "获取协议连接列表完成"
    );
    Ok(links.into_iter().map(|link| link.into()).collect())
}

#[tauri::command]
pub async fn modbus_rtu_list_link_changes(
    state: State<'_, AppState>,
    cursor: String,
) -> Result<crate::grpc::read::LinkChanges<ModbusLinkInfoDto>, String> {
    let changes = ModbusRtuClient::new(&state.conn_manager)
        .list_link_changes(cursor)
        .await
        .map_err(|error| error.to_string())?;
    if let Some(progress) = &changes.restore_progress {
        tracing::info!(
            processed = progress.processed,
            total = progress.total,
            "Modbus RTU 正在恢复连接"
        );
    }
    Ok(changes.into_dto())
}

#[tauri::command]
pub async fn modbus_rtu_delete_link(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<(), String> {
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "开始删除协议连接");
    let client = ModbusRtuClient::new(&state.conn_manager);
    client
        .delete_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", conn_name = %conn_name, error = %error, "删除协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "删除协议连接完成");
    Ok(())
}

#[tauri::command]
pub async fn modbus_rtu_start_link(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<(), String> {
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "开始启动协议连接");
    let client = ModbusRtuClient::new(&state.conn_manager);
    client
        .start_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", conn_name = %conn_name, error = %error, "启动协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "启动协议连接请求完成");
    Ok(())
}

#[tauri::command]
pub async fn modbus_rtu_stop_link(
    state: State<'_, AppState>,
    conn_name: String,
) -> Result<(), String> {
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "开始停止协议连接");
    let client = ModbusRtuClient::new(&state.conn_manager);
    client
        .stop_link(conn_name.clone())
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", conn_name = %conn_name, error = %error, "停止协议连接失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "停止协议连接请求完成");
    Ok(())
}

#[tauri::command]
pub async fn modbus_rtu_upsert_point_table(
    state: State<'_, AppState>,
    conn_name: String,
    points: Vec<ModbusPointDto>,
    replace: bool,
    options: Option<ModbusTemplateSaveOptionsDto>,
    expected_revision: Option<String>,
) -> Result<Option<String>, String> {
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, point_count = points.len(), replace, "开始保存协议点表");
    let client = ModbusRtuClient::new(&state.conn_manager);
    let (expected_revision, template_bindings_json) =
        save_fields(options.as_ref(), expected_revision.as_deref(), replace)?;
    let revision = client
        .upsert_point_table(
            conn_name.clone(),
            points.into_iter().map(|point| point.to_proto()).collect(),
            replace,
            expected_revision,
            template_bindings_json,
        )
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", conn_name = %conn_name, error = %error, "保存协议点表失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, "保存协议点表完成");
    Ok(revision)
}

#[tauri::command]
pub async fn modbus_rtu_get_point_table(
    state: State<'_, AppState>,
    conn_name: String,
    page: Option<PointPageQuery>,
) -> Result<ModbusPointTableDto, String> {
    let client = ModbusRtuClient::new(&state.conn_manager);
    let table = client
        .get_point_table_page(conn_name.clone(), page)
        .await
        .map_err(|error| {
            tracing::error!(protocol = "ModbusRTU", conn_name = %conn_name, error = %error, "获取协议点表失败");
            error.to_string()
        })?;
    tracing::info!(protocol = "ModbusRTU", conn_name = %conn_name, point_count = table.points.len(), "获取协议点表完成");
    Ok(table.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    // 点表版本超过 JavaScript 安全整数时仍以精确字符串返回，来源 JSON 同时保留。
    #[test]
    fn point_table_provenance_survives_dto_conversion() {
        let value = ModbusPointTableDto::from(PointTable {
            revision: 9_007_199_254_740_993,
            template_bindings_json: "{\"schema_version\":1,\"applications\":[]}".into(),
            ..Default::default()
        });
        assert_eq!(value.revision, "9007199254740993");
        assert!(value.template_bindings_json.contains("applications"));
    }

    // 模板保存必须带规范正版本和合法来源对象，拒绝非覆盖模式及不完整请求。
    #[test]
    fn template_save_options_require_atomic_revision_and_metadata() {
        let valid = ModbusTemplateSaveOptionsDto {
            expected_revision: "9007199254740993".into(),
            template_bindings_json: "{\"schema_version\":1,\"applications\":[]}".into(),
        };
        assert_eq!(
            valid.to_fields(true).unwrap().0,
            Some(9_007_199_254_740_993)
        );
        assert!(valid.to_fields(false).is_err());
        for invalid in ["0", "01", "18446744073709551616"] {
            let value = ModbusTemplateSaveOptionsDto {
                expected_revision: invalid.into(),
                ..valid.clone()
            };
            assert!(value.to_fields(true).is_err());
        }
        let malformed = ModbusTemplateSaveOptionsDto {
            template_bindings_json: "{}".into(),
            ..valid
        };
        assert!(malformed.to_fields(true).is_err());
    }

    // 普通编辑可以只传基线版本，模板操作不能携带两份冲突版本。
    #[test]
    fn edits_keep_template_source_and_require_consistent_revisions() {
        assert_eq!(save_fields(None, Some("9"), true).unwrap(), (Some(9), None));
        assert!(save_fields(None, Some("0"), true).is_err());
        let template = ModbusTemplateSaveOptionsDto {
            expected_revision: "10".into(),
            template_bindings_json: r#"{"schema_version":1,"applications":[]}"#.into(),
        };
        assert!(save_fields(Some(&template), Some("9"), true).is_err());
        assert_eq!(save_fields(Some(&template), Some("10"), true).unwrap(),
                   template.to_fields(true).unwrap());
    }

    // 旧JSON缺省等值字段仍能读取；枚举0通过桌面DTO与protobuf往返不丢存在性。
    #[test]
    fn enum_zero_roundtrips_and_old_json_remains_compatible() {
        let point = Point {
            tag: "工作状态1-运行".into(),
            function: 3,
            address: 5038,
            r#type: 1,
            reg_count: 1,
            enum_value: Some(0),
            ..Default::default()
        };
        let dto: ModbusPointDto = point.into();
        assert_eq!(dto.enum_value, Some(0));
        assert_eq!(dto.to_proto().enum_value, Some(0));
        assert_eq!(dto.to_proto().bit_index, None);
        let mut json = serde_json::to_value(dto).unwrap();
        json.as_object_mut().unwrap().remove("enum_value");
        let old: ModbusPointDto = serde_json::from_value(json).unwrap();
        assert_eq!(old.enum_value, None);
        assert_eq!(old.to_proto().enum_value, None);
    }
}
