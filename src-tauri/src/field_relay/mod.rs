//! 现场直连就绪后自动核对平台接入方式。中继与远端设备选择独立，不改现场配置。
use crate::{
    commands::platform_access::REQUEST_TIMEOUT,
    grpc::connection::{ConnectionManager, ConnectionTarget},
    platform_auth::PlatformAuthManager,
    proto::module_manager_proto::{
        module_manage_client::ModuleManageClient, Empty, PlatformAccessStatus,
    },
    remote_access::{list_devices, platform_channel, RemoteDevice},
    state::AppState,
};
use parking_lot::Mutex;
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use tauri::State;
use tokio::{
    sync::watch,
    time::{sleep, timeout},
};
use tonic::transport::Channel;

#[cfg(test)]
mod tests;
mod transport;

const RECHECK: Duration = Duration::from_secs(5);
const AUTH_CHANGED: Notice = (Phase::Unavailable, "平台登录已变化，等待重新核对");
const PLATFORM_UNAVAILABLE: Notice = (Phase::Unavailable, "暂时无法核实平台连接，正在自动重试");
const DSP_UNAVAILABLE: Notice = (
    Phase::Unavailable,
    "无法读取现场 DSP 接入状态，正在自动重试",
);
const UNAUTHORIZED: Notice = (
    Phase::Unauthorized,
    "请核对平台备案、设备启用状态和账号授权",
);
const MISMATCH: Notice = (
    Phase::Mismatch,
    "设备接入身份不符，请核对设备 ID 和已保存的令牌",
);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Idle,
    Checking,
    Direct,
    OtherRelay,
    Connecting,
    Relaying,
    Disabled,
    Unregistered,
    Unauthorized,
    Mismatch,
    Unsupported,
    Unavailable,
}
type Notice = (Phase, &'static str);
type Outcome<T> = Result<T, Notice>;

#[derive(Clone, Serialize)]
pub struct FieldRelayStatus {
    state: Phase,
    message: &'static str,
    device_id: String,
    manager_address: String,
    connection_generation: String,
    config_revision: String,
}

impl FieldRelayStatus {
    fn idle() -> Self {
        Self {
            state: Phase::Idle,
            message: "等待在线工作台直连 DSP",
            device_id: String::new(),
            manager_address: String::new(),
            connection_generation: String::new(),
            config_revision: String::new(),
        }
    }
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
struct Gate {
    login: Option<u64>,
    runtime: Option<u64>,
    // 快速退出再进入在线工作台时，即使账号和地址相同也不能显示上一次的在线状态。
    revision: u64,
}

pub(crate) struct FieldRelayMonitor {
    gate: watch::Sender<Gate>,
    status: Mutex<Option<(Gate, FieldRelayStatus)>>,
}
impl Default for FieldRelayMonitor {
    fn default() -> Self {
        Self {
            gate: watch::Sender::new(Gate::default()),
            status: Mutex::new(None),
        }
    }
}

impl FieldRelayMonitor {
    pub(crate) fn enable(&self, login: Option<u64>) {
        self.gate.send_if_modified(|gate| {
            if gate.login == login {
                return false;
            }
            gate.login = login;
            gate.revision = gate.revision.wrapping_add(1);
            true
        });
    }

    // 旧请求晚到时不覆盖新连接的就绪通知。普通刷新不改变代次，也不会中断流。
    pub(crate) fn ready(&self, manager: &ConnectionManager, generation: u64) {
        self.gate.send_if_modified(|gate| {
            if gate.runtime == Some(generation)
                || manager.runtime_generation() != generation
                || manager.is_remote()
            {
                return false;
            }
            gate.runtime = Some(generation);
            true
        });
    }

    pub(crate) fn invalidate_old_runtime(&self, manager: &ConnectionManager) {
        self.gate.send_if_modified(|gate| {
            if gate
                .runtime
                .is_some_and(|value| value != manager.runtime_generation())
            {
                gate.runtime = None;
                return true;
            }
            false
        });
    }

    fn status(&self, manager: &ConnectionManager, auth: &PlatformAuthManager) -> FieldRelayStatus {
        let gate = *self.gate.borrow();
        if !gate
            .login
            .is_some_and(|login| auth.remote_generation_valid(login))
            || gate.runtime != Some(manager.runtime_generation())
            || manager.is_remote()
        {
            return FieldRelayStatus::idle();
        }
        self.status
            .lock()
            .as_ref()
            .filter(|(key, _)| *key == gate)
            .map(|(_, value)| value.clone())
            .unwrap_or_else(FieldRelayStatus::idle)
    }
}

#[tauri::command]
pub fn set_field_relay_monitor(state: State<'_, AppState>, enabled: bool) -> Result<(), String> {
    let login = if enabled {
        Some(state.platform_auth.remote_credentials()?.2)
    } else {
        None
    };
    state.field_relay.enable(login);
    Ok(())
}

#[tauri::command]
pub fn get_field_relay_status(state: State<'_, AppState>) -> FieldRelayStatus {
    state
        .field_relay
        .status(&state.conn_manager, &state.platform_auth)
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b"._-".contains(&v))
}

fn check_config(status: &PlatformAccessStatus, endpoint: &str) -> Outcome<()> {
    if status.device_id.is_empty() || !status.token_configured {
        return Err((
            Phase::Unregistered,
            "请先在平台备案并在 DSP 保存设备 ID 和令牌",
        ));
    }
    if !valid_id(&status.device_id) {
        return Err(MISMATCH);
    }
    if !status.enabled {
        return Err((Phase::Disabled, "DSP 已停用平台接入"));
    }
    if status.platform_target.is_empty()
        || endpoint.trim_end_matches('/') != format!("http://{}", status.platform_target)
    {
        return Err((Phase::Mismatch, "登录平台与 DSP 接入平台不同"));
    }
    Ok(())
}

fn check_directory(devices: &[RemoteDevice], id: &str) -> Outcome<()> {
    let Some(device) = devices.iter().find(|d| d.device_id == id) else {
        // 授权目录可能隐藏未备案或已停用的设备，不能猜测其真实状态或继续发起握手。
        return Err(UNAUTHORIZED);
    };
    if !device.allow_grpc {
        return Err((Phase::Unauthorized, "现场账号没有该设备的模块访问权限"));
    }
    if device.online {
        return Err(if device.via_relay {
            (Phase::OtherRelay, "其他现场电脑正在中继，本机等待")
        } else {
            (Phase::Direct, "原远程模块在线，本机等待")
        });
    }
    Ok(())
}

// 同一连接可以临时停用接入或更换令牌。状态随本次回读的设备身份和配置修订一起发布。
#[derive(Default)]
struct ObservedIdentity {
    id: String,
    revision: String,
}

struct Context<'a> {
    monitor: &'a FieldRelayMonitor,
    manager: &'a ConnectionManager,
    auth: &'a PlatformAuthManager,
    gate: Gate,
    target: ConnectionTarget,
    login: u64,
}

impl Context<'_> {
    fn current(&self) -> bool {
        *self.monitor.gate.borrow() == self.gate
            && self.manager.runtime_generation() == self.target.generation
            && matches!(self.target.changes.has_changed(), Ok(false))
            && self.auth.remote_generation_valid(self.login)
    }

    fn report(&self, observed: &ObservedIdentity, (state, message): Notice) {
        if !self.current() {
            return;
        }
        let mut current = self.monitor.status.lock();
        if current.as_ref().is_some_and(|(key, status)| {
            *key == self.gate
                && status.state == state
                && status.device_id == observed.id
                && status.config_revision == observed.revision
                && status.message == message
        }) {
            return;
        }
        tracing::info!(device_id = %observed.id, ?state, "现场上位机中继状态变化");
        *current = Some((
            self.gate,
            FieldRelayStatus {
                state,
                message,
                device_id: observed.id.clone(),
                config_revision: observed.revision.clone(),
                manager_address: self.target.manager_addr.clone(),
                connection_generation: self.target.generation.to_string(),
            },
        ));
    }

    async fn read_config(&self) -> Outcome<(Channel, PlatformAccessStatus)> {
        // 使用快照里的直连地址。等待期间即使用户选择了远程设备也不经远程管理隧道重试。
        // 下位机读取可能需要先等待 6 秒核验原出口，不能用 5 秒轮询间隔截断它。
        timeout(REQUEST_TIMEOUT, async {
            let channel = self
                .manager
                .get_channel(&self.target.manager_addr)
                .await
                .map_err(|_| DSP_UNAVAILABLE)?;
            let status = ModuleManageClient::new(channel.clone())
                .get_platform_access_config(Empty {})
                .await
                .map_err(|error| transport::rpc_error(false, error.code()))?
                .into_inner();
            Ok((channel, status))
        })
        .await
        .map_err(|_| DSP_UNAVAILABLE)?
    }

    async fn attempt(&self, observed: &mut ObservedIdentity) -> Outcome<()> {
        let (local, status) = self.read_config().await?;
        observed.revision = status.revision.to_string();
        if valid_id(&status.device_id) {
            observed.id.clone_from(&status.device_id);
        }
        let (endpoint, token, login) = self.auth.remote_credentials().map_err(|_| AUTH_CHANGED)?;
        if login != self.login || !self.current() {
            return Err(AUTH_CHANGED);
        }
        check_config(&status, &endpoint)?;
        let devices = list_devices(self.auth).await.map_err(|error| {
            error
                .downcast_ref::<tonic::Status>()
                .map_or(PLATFORM_UNAVAILABLE, |status| {
                    transport::rpc_error(true, status.code())
                })
        })?;
        check_directory(&devices, &observed.id)?;
        if !self.current() {
            return Err(AUTH_CHANGED);
        }
        self.report(observed, (Phase::Connecting, "正在建立现场中继"));
        let platform = platform_channel(&endpoint)
            .await
            .map_err(|_| PLATFORM_UNAVAILABLE)?;
        if !self.current() {
            return Err(AUTH_CHANGED);
        }
        let session = transport::Session::open(
            local,
            platform,
            &self.target.manager_addr,
            endpoint,
            &observed.id,
            token,
        )
        .await?;
        if !self.current() {
            return Err(AUTH_CHANGED);
        }
        self.report(observed, (Phase::Relaying, "本机正在中继"));
        session.run().await
    }

    async fn poll(&self, interval: Duration) {
        self.report(
            &ObservedIdentity::default(),
            (Phase::Checking, "正在核对设备身份和远程连接"),
        );
        while self.current() {
            let mut observed = ObservedIdentity::default();
            let result = self.attempt(&mut observed).await;
            let notice = result
                .err()
                .unwrap_or((Phase::Checking, "中继已结束，正在核对远程连接"));
            self.report(&observed, notice);
            // 原模块抢占或流正常结束后尽快重查。异常期间有界轮询，绝不重发旧隧道载荷。
            sleep(if notice.0 == Phase::Checking {
                interval.min(Duration::from_millis(500))
            } else {
                interval
            })
            .await;
        }
    }
}

pub(crate) async fn run_monitor(
    monitor: Arc<FieldRelayMonitor>,
    manager: Arc<ConnectionManager>,
    auth: Arc<PlatformAuthManager>,
) {
    run_with_interval(monitor, manager, auth, RECHECK).await;
}

async fn run_with_interval(
    monitor: Arc<FieldRelayMonitor>,
    manager: Arc<ConnectionManager>,
    auth: Arc<PlatformAuthManager>,
    interval: Duration,
) {
    let mut updates = monitor.gate.subscribe();
    loop {
        let gate = *updates.borrow_and_update();
        let target = manager.connection_target();
        let Some(login) = gate.login.filter(|&login| {
            target.remote.is_none()
                && gate.runtime == Some(target.generation)
                && auth.remote_generation_valid(login)
        }) else {
            // 等待新的直连或登录通知时，不持有已经切走的远程设备会话。
            drop(target);
            if updates.changed().await.is_err() {
                return;
            }
            continue;
        };
        let mut changes = target.changes.clone();
        let context = Context {
            monitor: &monitor,
            manager: &manager,
            auth: &auth,
            gate,
            target,
            login,
        };
        let invalidated = async {
            // 凭据过期及同址缓存失效不一定产生目标地址变更通知，静默期间也要检查。
            while context.current() {
                sleep(Duration::from_millis(250)).await;
            }
        };
        tokio::select! {
            biased;
            _ = updates.changed() => {},
            _ = changes.changed() => {},
            _ = invalidated => {},
            _ = context.poll(interval) => {},
        }
    }
}
