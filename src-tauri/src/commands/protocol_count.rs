use crate::grpc::{
    dlt645::Dlt645Client, iec104::Iec104Client, modbus_rtu::ModbusRtuClient, modbus_tcp::ModbusTcpClient,
};
use crate::state::AppState;
use tauri::State;

// 总览只需要每个协议的连接数量，不让整份配置穿过 Tauri 传给界面。
#[tauri::command]
pub async fn get_protocol_link_count(
    state: State<'_, AppState>,
    protocol: String,
) -> Result<u32, String> {
    let manager = &state.conn_manager;
    let count = match protocol.as_str() {
        "IEC104" => Iec104Client::new(manager).link_count().await,
        "ModbusRTU" => ModbusRtuClient::new(manager).link_count().await,
        "ModbusTCP" => ModbusTcpClient::new(manager).link_count().await,
        "DLT645" => Dlt645Client::new(manager).link_count().await,
        _ => return Err("不支持的连接计数协议".into()),
    }
    .map_err(|error| {
        tracing::warn!(%protocol, %error, "获取协议连接数失败");
        error.to_string()
    })?;
    tracing::debug!(%protocol, count, "获取协议连接数完成");
    Ok(count)
}
