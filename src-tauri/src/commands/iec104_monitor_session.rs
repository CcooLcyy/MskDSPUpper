use crate::{grpc::connection::ConnectionManager, remote_access::RemoteDevice, state::AppState};
use tauri::State;

/// 只用平台心跳提前发现可用服务，后续以当前下位机返回的运行模块列表为准。
pub(super) fn advertises_iec104(device: &RemoteDevice) -> bool {
    device.online && device.allow_grpc && device.services.iter().any(|service| service == "IEC104")
}

/// 运行模块列表已经发布到连接管理器。切换设备或重连期间的旧结果不覆盖当前状态。
pub(super) fn runtime_availability(manager: &ConnectionManager, generation: u64) -> Option<bool> {
    let target = manager.connection_target();
    if target.generation != generation
        || target.remote.as_ref().is_some_and(|remote| !remote.active())
    {
        return None;
    }
    let available = manager.get_module_addr("IEC104").is_some()
        && target.remote.as_ref().is_none_or(|remote| remote.device.allow_grpc);
    (manager.runtime_generation() == generation && matches!(target.changes.has_changed(), Ok(false)))
        .then_some(available)
}

pub(super) fn runtime_ready(state: &AppState, generation: u64) {
    if let Some(available) = runtime_availability(&state.conn_manager, generation) {
        state.iec104_frames.ready(generation, available);
    }
}

/// 切回在线工作台时可能已经有可用的业务连接，无需用户再打开运维页面。
#[tauri::command]
pub fn set_iec104_frame_monitor_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    let login = if enabled {
        let (_, _, generation) = state.platform_auth.remote_credentials()?;
        Some(generation)
    } else {
        None
    };
    state.iec104_frames.enable(login);
    if enabled {
        runtime_ready(&state, state.conn_manager.runtime_generation());
    }
    tracing::info!(enabled, "IEC104 后台报文监看会话开关已更新");
    Ok(())
}
