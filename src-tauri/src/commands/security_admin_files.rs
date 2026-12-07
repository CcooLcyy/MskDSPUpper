//! 纵密公开证书本地文件与当前 DSP 的 SIM 地址辅助操作。
use crate::state::AppState;
use serde::Serialize;
use std::path::Path;

#[path = "security_admin_file_io.rs"]
mod file_io;
pub(super) use file_io::matches_sim_target;

#[derive(Serialize)]
pub struct CertificateFile {
    name: String,
    data: Vec<u8>,
}

#[tauri::command]
pub fn read_vertical_security_certificate_file(path: String) -> Result<CertificateFile, String> {
    let result = file_io::read_certificate(Path::new(&path));
    tracing::info!(success = result.is_ok(), "纵密公开证书本地读取完成");
    result.map(|(name, data)| CertificateFile { name, data })
}

#[tauri::command]
pub fn save_vertical_security_file(path: String, data: Vec<u8>) -> Result<String, String> {
    let result = file_io::save_file(Path::new(&path), &data);
    tracing::info!(
        success = result.is_ok(),
        bytes = data.len(),
        "纵密证书或申请文件本地保存完成"
    );
    result.map(|_| path)
}

#[tauri::command]
pub async fn get_vertical_security_sim_ip(
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let manager = state.conn_manager.as_ref();
    let target = manager.connection_target();
    if target.remote.is_some() {
        return Ok(None);
    }

    let address = super::cellular_dialer::read_direct_status(manager, &target)
        .await
        .ok()
        .filter(|status| status.interface_name == "ppp0")
        .and_then(|status| file_io::parse_ppp_ipv4(&status.ipv4));
    if address.is_some() && matches!(target.changes.has_changed(), Ok(false)) {
        tracing::info!("已从当前 DSP 的拨号状态读取 ppp0 IPv4");
        return Ok(address);
    }

    // 旧设备及由外部拨号程序管理的 ppp0 仍通过同一台 DSP 的 SSH 读取。
    let text = super::lower_update::query_saved_ppp_address(&state, &target).await?;
    let address = text.as_deref().and_then(file_io::parse_ppp_interface_ipv4);
    tracing::info!(
        available = address.is_some(),
        "当前 DSP 的 SSH SIM 卡地址查询完成"
    );
    Ok(address)
}
