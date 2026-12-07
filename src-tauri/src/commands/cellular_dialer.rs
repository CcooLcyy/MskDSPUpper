use std::{future::Future, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::State;
use tonic::{transport::Channel, Code, Status};

use crate::{
    grpc::{
        connection::{ConnectionManager, ConnectionTarget},
        module_manager::resolve_outer_address,
    },
    proto::{
        cellular_dialer_proto::{
            cellular_dialer_service_client::CellularDialerServiceClient, DialerConfig, DialerStatus,
            Empty, SetConfigRequest,
        },
        module_manager_proto::{module_manage_client::ModuleManageClient, Empty as ManagerEmpty},
    },
    state::AppState,
};

#[cfg(test)]
#[path = "cellular_dialer_tests.rs"]
mod tests;

const MODULE_NAME: &str = "CellularDialer";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Serialize)]
pub struct CellularError {
    code: &'static str,
    message: String,
}

impl CellularError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn target_changed() -> Self {
        Self::new("target_changed", "模块运维连接已切换，请重新读取当前设备")
    }

    fn rpc(operation: &str, status: Status) -> Self {
        match status.code() {
            Code::Unimplemented => {
                Self::new("unsupported", "当前下位机版本未提供 SIM 卡管理接口")
            }
            Code::Aborted => {
                Self::new("conflict", "下位机配置已被修改，请重新读取配置并核对草稿")
            }
            Code::DeadlineExceeded => Self::new("timeout", format!("{operation}超时")),
            _ if status.message().is_empty() => {
                Self::new("rpc_error", format!("{operation}失败（{}）", status.code()))
            }
            _ => Self::new("rpc_error", format!("{operation}失败：{}", status.message())),
        }
    }
}

type CommandResult<T> = Result<T, CellularError>;

#[derive(Deserialize, PartialEq, Serialize)]
pub struct DirectTarget {
    manager_addr: String,
    revision: String,
}

impl From<&ConnectionTarget> for DirectTarget {
    fn from(target: &ConnectionTarget) -> Self {
        Self {
            manager_addr: target.manager_addr.clone(),
            revision: target.revision.to_string(),
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum CellularTarget {
    Direct { target: DirectTarget },
    Remote,
}

#[derive(Deserialize, Serialize)]
struct ConfigValues {
    enabled: bool,
    apn: String,
    probe_address: String,
    probe_port: u32,
}

#[derive(Serialize)]
pub struct CellularConfig {
    #[serde(flatten)]
    values: ConfigValues,
    revision: String,
}

impl From<DialerConfig> for CellularConfig {
    fn from(config: DialerConfig) -> Self {
        Self {
            revision: config.revision.to_string(),
            values: ConfigValues {
                enabled: config.enabled,
                apn: config.apn,
                probe_address: config.probe_address,
                probe_port: config.probe_port,
            },
        }
    }
}

#[derive(Deserialize)]
pub struct CellularSaveRequest {
    config: ConfigValues,
    expected_revision: String,
}

#[derive(Serialize)]
struct CellularStatus {
    phase: i32,
    requested_mode: i32,
    serving_mode: i32,
    operator_name: String,
    modem_present: bool,
    sim_ready: bool,
    registered: bool,
    interface_name: String,
    ipv4: String,
    effective_apn: String,
    attempt: u32,
    detail: String,
    last_error: String,
    last_error_code: String,
    last_error_phase: i32,
    last_error_unix_ms: i64,
    peer_status: i32,
    config_revision: String,
    rssi_dbm: Option<i32>,
    fallback_reason: String,
}

impl From<DialerStatus> for CellularStatus {
    fn from(status: DialerStatus) -> Self {
        Self {
            phase: status.phase,
            requested_mode: status.requested_mode,
            serving_mode: status.serving_mode,
            operator_name: status.operator_name,
            modem_present: status.modem_present,
            sim_ready: status.sim_ready,
            registered: status.registered,
            interface_name: status.interface_name,
            ipv4: status.ipv4,
            effective_apn: status.effective_apn,
            attempt: status.attempt,
            detail: status.detail,
            last_error: status.last_error,
            last_error_code: status.last_error_code,
            last_error_phase: status.last_error_phase,
            last_error_unix_ms: status.last_error_unix_ms,
            peer_status: status.peer_status,
            config_revision: status.config_revision.to_string(),
            rssi_dbm: status.rssi_dbm,
            fallback_reason: status.fallback_reason,
        }
    }
}

#[derive(Serialize)]
pub struct CellularRead {
    config: CommandResult<CellularConfig>,
    status: CommandResult<CellularStatus>,
}

// 后续发现与调用始终只使用该次快照的直连地址。
async fn on_target<T, F>(
    manager: &ConnectionManager,
    expected: DirectTarget,
    work: impl FnOnce(String) -> F,
) -> CommandResult<T>
where
    F: Future<Output = CommandResult<T>>,
{
    let target = manager.connection_target();
    if target.remote.is_some() || DirectTarget::from(&target) != expected {
        return Err(CellularError::target_changed());
    }

    let mut changes = target.changes;
    let result = tokio::select! {
        biased;
        _ = changes.changed() => Err(CellularError::target_changed()),
        result = tokio::time::timeout(REQUEST_TIMEOUT, work(target.manager_addr)) => {
            result.unwrap_or_else(|_| Err(CellularError::new("timeout", "直连下位机超时，请检查设备与网络连接")))
        }
    };
    if !matches!(changes.has_changed(), Ok(false)) {
        return Err(CellularError::target_changed());
    }
    result
}

async fn dialer_client(
    manager: &ConnectionManager,
    address: &str,
) -> CommandResult<CellularDialerServiceClient<Channel>> {
    let channel = manager.get_channel(address).await.map_err(|error| {
        CellularError::new("manager_unavailable", format!("无法连接下位机 {address}：{error}"))
    })?;
    let mut client = ModuleManageClient::new(channel);
    let running = client
        .get_running_module_info(ManagerEmpty {})
        .await
        .map_err(|error| CellularError::rpc("读取运行模块", error))?
        .into_inner();
    let Some(module) = running
        .module_running_info
        .into_iter()
        .find(|info| info.module_name == MODULE_NAME)
    else {
        let installed = client
            .get_module_info(ManagerEmpty {})
            .await
            .map_err(|error| CellularError::rpc("读取可用模块", error))?
            .into_inner();
        let module = installed.module_info.iter().find(|info| info.module_name == MODULE_NAME);
        return Err(match module {
            Some(info) if !info.manifest_error.is_empty() => CellularError::new(
                "module_unavailable",
                format!("SIM 卡管理模块不可用：{}", info.manifest_error),
            ),
            Some(_) => CellularError::new(
                "not_running",
                "SIM 卡管理模块未运行，请在模块运维启动 CellularDialer",
            ),
            None => CellularError::new(
                "unsupported",
                "当前下位机未提供 SIM 卡管理模块，请核对下位机版本",
            ),
        });
    };
    if module.outer_grpc_server.is_empty() {
        return Err(CellularError::new(
            "no_endpoint",
            "SIM 卡管理模块未提供直连 gRPC 地址",
        ));
    }
    let host = address.rsplit_once(':').map_or(address, |(host, _)| host);
    let endpoint = resolve_outer_address(&module.outer_grpc_server, host);
    let channel = manager.get_channel(&endpoint).await.map_err(|error| {
        CellularError::new("module_unavailable", format!("无法连接 SIM 卡管理模块：{error}"))
    })?;
    Ok(CellularDialerServiceClient::new(channel))
}

pub(super) async fn read_direct_status(
    manager: &ConnectionManager,
    target: &ConnectionTarget,
) -> CommandResult<DialerStatus> {
    on_target(manager, DirectTarget::from(target), |address| async move {
        let mut client = dialer_client(manager, &address).await?;
        client
            .get_status(Empty {})
            .await
            .map(|response| response.into_inner())
            .map_err(|error| CellularError::rpc("读取拨号状态", error))
    })
    .await
}

#[tauri::command]
pub fn get_cellular_target(state: State<'_, AppState>) -> CellularTarget {
    let target = state.conn_manager.connection_target();
    if target.remote.is_some() {
        CellularTarget::Remote
    } else {
        CellularTarget::Direct {
            target: DirectTarget::from(&target),
        }
    }
}

#[tauri::command]
pub async fn read_cellular_dialer(
    state: State<'_, AppState>,
    target: DirectTarget,
) -> CommandResult<CellularRead> {
    let manager = state.conn_manager.as_ref();
    on_target(manager, target, |address| async move {
        let mut config_client = dialer_client(manager, &address).await?;
        let mut status_client = config_client.clone();
        let (config, status) = tokio::join!(
            config_client.get_config(Empty {}),
            status_client.get_status(Empty {}),
        );
        Ok(CellularRead {
            config: config
                .map(|response| response.into_inner().into())
                .map_err(|error| CellularError::rpc("读取拨号配置", error)),
            status: status
                .map(|response| response.into_inner().into())
                .map_err(|error| CellularError::rpc("读取拨号状态", error)),
        })
    })
    .await
}

#[tauri::command]
pub async fn save_cellular_dialer(
    state: State<'_, AppState>,
    target: DirectTarget,
    request: CellularSaveRequest,
) -> CommandResult<CellularConfig> {
    let revision = request
        .expected_revision
        .parse::<u64>()
        .map_err(|_| CellularError::new("invalid_revision", "拨号配置版本无效，请重新读取配置"))?;
    let config = request.config;
    let manager = state.conn_manager.as_ref();
    on_target(manager, target, |address| async move {
        let mut client = dialer_client(manager, &address).await?;
        let saved = client
            .set_config(SetConfigRequest {
                expected_revision: Some(revision),
                config: Some(DialerConfig {
                    revision: 0,
                    apn: config.apn,
                    enabled: config.enabled,
                    probe_address: config.probe_address,
                    probe_port: config.probe_port,
                }),
            })
            .await
            .map_err(|error| CellularError::rpc("保存拨号配置", error))?
            .into_inner();
        tracing::info!(manager_addr = %address, revision = saved.revision, "下位机已保存拨号配置");
        Ok(saved.into())
    })
    .await
}
