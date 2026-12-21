use std::{future::Future, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::State;
use tonic::{transport::Channel, Code, Status};

use crate::{
    grpc::{
        connection::{ConnectionManager, ConnectionTarget},
        module_manager::resolve_outer_address,
        read::ReadSession,
    },
    proto::{
        cellular_dialer_proto::{
            cellular_dialer_service_client::CellularDialerServiceClient, DialerConfig, DialerStatus,
            Empty, SetConfigRequest,
        },
        module_manager_proto::{module_manage_client::ModuleManageClient, Empty as ManagerEmpty},
    },
    remote_access::is_transport_failure,
    state::AppState,
};

#[cfg(test)]
#[path = "cellular_dialer_tests.rs"]
mod tests;

const MODULE_NAME: &str = "CellularDialer";
const DIRECT_TIMEOUT: Duration = Duration::from_secs(5);
// 平台建立隧道最多等待 15 秒，另留出下位机持久化和应答的时间。
const REMOTE_SAVE_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Debug, Serialize)]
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

    fn remote(error: anyhow::Error) -> Self {
        let reason = error.to_string();
        // 平台与下位机均可能在隧道建立前报告服务未开放。其余错误保留平台原始原因。
        if reason.contains("未开放指定服务") || reason.contains("服务未开放或模块当前未运行") {
            return Self::new(
                "service_unavailable",
                "设备未开放远程 SIM 卡管理服务，请检查下位机版本及 CellularDialer 模块运行状态",
            );
        }
        Self::new("remote_unavailable", format!("无法访问远程 SIM 卡管理服务：{reason}"))
    }

    fn remote_read(operation: &str, error: anyhow::Error) -> Self {
        match error.downcast::<Status>() {
            Ok(status) => Self::rpc(operation, status),
            Err(error) => Self::remote(error),
        }
    }

    fn save_uncertain(reason: &str) -> Self {
        Self::new("save_uncertain", format!("{reason}，保存结果未确认，请先核对设备返回的配置"))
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
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum CellularTarget {
    Direct {
        manager_addr: String,
        revision: String,
    },
    Remote {
        endpoint: String,
        device_id: String,
        display_name: String,
        revision: String,
    },
}

impl From<&ConnectionTarget> for CellularTarget {
    fn from(target: &ConnectionTarget) -> Self {
        let revision = target.revision.to_string();
        match &target.remote {
            Some(remote) => Self::Remote {
                endpoint: remote.endpoint.clone(),
                device_id: remote.device.device_id.clone(),
                display_name: remote.device.display_name.clone(),
                revision,
            },
            None => Self::Direct {
                manager_addr: target.manager_addr.clone(),
                revision,
            },
        }
    }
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

// 目标来自模块运维。远程请求用同一快照的运行时代次取通道，不能在等待期间改投另一台设备。
async fn on_target<T, F>(
    manager: &ConnectionManager,
    expected: &CellularTarget,
    work: impl FnOnce(ConnectionTarget) -> F,
) -> CommandResult<T>
where
    F: Future<Output = CommandResult<T>>,
{
    let target = manager.connection_target();
    if CellularTarget::from(&target) != *expected {
        return Err(CellularError::target_changed());
    }

    let remote = target.remote.clone();
    let check_active = || {
        if remote.as_ref().is_some_and(|connection| !connection.active()) {
            return Err(CellularError::new("remote_unavailable", "远程连接已失效，请在模块运维重新连接设备"));
        }
        Ok(())
    };
    check_active()?;
    let mut changes = target.changes.clone();
    let result = tokio::select! {
        biased;
        _ = changes.changed() => Err(CellularError::target_changed()),
        result = work(target) => result,
        _ = tokio::time::sleep(DIRECT_TIMEOUT), if remote.is_none() =>
            Err(CellularError::new("timeout", "直连下位机超时，请检查设备与网络连接")),
    };
    if !matches!(changes.has_changed(), Ok(false)) {
        return Err(CellularError::target_changed());
    }
    check_active()?;
    result
}

async fn direct_client(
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
    if target.remote.is_some() {
        return Err(CellularError::target_changed());
    }
    on_target(manager, &CellularTarget::from(target), |verified| async move {
        let mut client = direct_client(manager, &verified.manager_addr).await?;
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
    CellularTarget::from(&state.conn_manager.connection_target())
}

#[tauri::command]
pub async fn read_cellular_dialer(
    state: State<'_, AppState>,
    target: CellularTarget,
) -> CommandResult<CellularRead> {
    read_dialer(&state.conn_manager, &target).await
}

async fn read_dialer(
    manager: &ConnectionManager,
    target: &CellularTarget,
) -> CommandResult<CellularRead> {
    on_target(manager, target, |verified| async move {
        if verified.remote.is_some() {
            // 平台在开隧道时核对最新授权和服务，选择设备时的列表可能早于模块上线。
            let read = ReadSession::open_remote(manager, MODULE_NAME, verified.generation)
                .await
                .map_err(CellularError::remote)?;
            let (config, status) = tokio::join!(
                read.read_only("GetConfig", Empty {}, |channel, request| async move {
                    CellularDialerServiceClient::new(channel).get_config(request).await
                }),
                read.read_only("GetStatus", Empty {}, |channel, request| async move {
                    CellularDialerServiceClient::new(channel).get_status(request).await
                }),
            );
            return Ok(CellularRead {
                config: config.map(Into::into)
                    .map_err(|error| CellularError::remote_read("读取拨号配置", error)),
                status: status.map(Into::into)
                    .map_err(|error| CellularError::remote_read("读取拨号状态", error)),
            });
        }
        let mut config_client = direct_client(manager, &verified.manager_addr).await?;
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
    target: CellularTarget,
    request: CellularSaveRequest,
) -> CommandResult<CellularConfig> {
    save_dialer(&state.conn_manager, &target, request).await
}

async fn save_dialer(
    manager: &ConnectionManager,
    target: &CellularTarget,
    request: CellularSaveRequest,
) -> CommandResult<CellularConfig> {
    let revision = request
        .expected_revision
        .parse::<u64>()
        .map_err(|_| CellularError::new("invalid_revision", "拨号配置版本无效，请重新读取配置"))?;
    let config = request.config;
    let request = SetConfigRequest {
        expected_revision: Some(revision),
        config: Some(DialerConfig {
            revision: 0,
            apn: config.apn,
            enabled: config.enabled,
            probe_address: config.probe_address,
            probe_port: config.probe_port,
        }),
    };
    on_target(manager, target, |verified| async move {
        let saved = if let Some(remote) = verified.remote {
            let device_id = &remote.device.device_id;
            let saved = save_remote(manager, verified.generation, request)
                .await
                .inspect_err(|error| {
                    tracing::warn!(%device_id, code = error.code, "远程拨号配置保存异常");
                })?;
            tracing::info!(%device_id, revision = saved.revision, "远程下位机已保存拨号配置");
            saved
        } else {
            let saved = direct_client(manager, &verified.manager_addr)
                .await?
                .set_config(request)
                .await
                .map_err(|error| CellularError::rpc("保存拨号配置", error))?
                .into_inner();
            tracing::info!(manager_addr = %verified.manager_addr, revision = saved.revision, "下位机已保存拨号配置");
            saved
        };
        Ok(saved.into())
    })
    .await
}

// SetConfig 可能中止原拨号会话。丢失回执后只允许回读，绝不自动重发写入。
async fn save_remote(
    manager: &ConnectionManager,
    generation: u64,
    request: SetConfigRequest,
) -> CommandResult<DialerConfig> {
    let remote = manager.remote_service(generation, MODULE_NAME)
        .await
        .map_err(CellularError::remote)?;
    let mut client = CellularDialerServiceClient::new(remote.channel.clone());
    let response = tokio::time::timeout(REMOTE_SAVE_TIMEOUT, client.set_config(request))
        .await
        .map_err(|_| CellularError::save_uncertain("等待远程保存应答超时"))?;
    response.map(|reply| reply.into_inner()).map_err(|status| {
        // 下位机持久化失败也会返回 INTERNAL，保留明确的业务错误。
        let interrupted = remote.closed() && matches!(
            status.code(), Code::Unavailable | Code::Unknown | Code::Internal | Code::Cancelled
        );
        if status.code() == Code::DeadlineExceeded || interrupted || is_transport_failure(&status.clone().into()) {
            CellularError::save_uncertain(remote.rejection().unwrap_or("远程保存超时或连接中断"))
        } else {
            CellularError::rpc("保存拨号配置", status)
        }
    })
}
