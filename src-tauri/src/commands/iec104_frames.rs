//! IEC104 报文随桌面登录和设备连接采集。页面只读取本机内存，关闭页面不会取消订阅。
use crate::{
    grpc::{connection::{ConnectionManager, RuntimeRefreshSnapshot}, iec104},
    platform_auth::PlatformAuthManager,
    proto::iec104_proto::{FrameEvent, FrameEventKind},
    remote_access::RemoteChannel,
    state::AppState,
};
use anyhow::{anyhow, ensure};
use parking_lot::Mutex;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;
use tauri::State;
use tokio::{sync::watch, time::timeout};
use tonic::Code;

mod history;
pub use history::FramePage;
use history::History;
#[cfg(test)]
mod tests;

const START_TIMEOUT: Duration = Duration::from_secs(8);
// 平台 OpenTunnel 自身最多等待 15 秒，另留时间获取名额和接收首条 READY。
const REMOTE_START_TIMEOUT: Duration = Duration::from_secs(18);
const IDLE_TIMEOUT: Duration = Duration::from_secs(9);
const LEGACY_MESSAGE: &str = "旧版下位机仅支持监看选中的连接，无法补传切换期间的报文";

#[derive(Clone, Copy, Default)]
struct Gate {
    login: Option<u64>,
    runtime: Option<u64>,
    available: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct Selection {
    id: u32,
    name: String,
}

// 同一登录和设备的短时重连复用已收历史，切换目标或退出后原任务只能访问旧对象。
struct Session {
    login: u64,
    revision: u64,
    epoch: u64,
    history: Mutex<History>,
    legacy_selection: watch::Sender<Option<Selection>>,
}

impl Session {
    fn new(login: u64, revision: u64) -> Self {
        static NEXT_EPOCH: AtomicU64 = AtomicU64::new(1);
        Self {
            login,
            revision,
            epoch: NEXT_EPOCH.fetch_add(1, Ordering::Relaxed),
            history: Mutex::default(),
            legacy_selection: watch::Sender::new(None),
        }
    }

    fn status(&self, status: &'static str, message: impl Into<String>) {
        self.history.lock().set_status(status, message);
    }
}

pub(crate) struct FrameMonitors {
    gate: watch::Sender<Gate>,
    session: Mutex<Option<Arc<Session>>>,
}

impl Default for FrameMonitors {
    fn default() -> Self {
        Self {
            gate: watch::Sender::new(Gate::default()),
            session: Mutex::default(),
        }
    }
}

impl FrameMonitors {
    pub(super) fn enable(&self, login: Option<u64>) {
        self.gate.send_if_modified(|gate| {
            let changed = gate.login != login;
            gate.login = login;
            if login.is_none() {
                *gate = Gate::default();
            }
            changed
        });
        let mut current = self.session.lock();
        if current.as_ref().is_some_and(|s| Some(s.login) != login) {
            current.take();
        }
    }

    #[cfg(test)]
    pub(super) fn enabled_login(&self) -> Option<u64> {
        self.gate.borrow().login
    }

    pub(super) fn ready(&self, generation: u64, available: bool) {
        self.gate.send_if_modified(|gate| {
            if gate.runtime.is_some_and(|previous| previous > generation) {
                return false;
            }
            let changed = gate.runtime != Some(generation) || gate.available != available;
            gate.runtime = Some(generation);
            gate.available = available;
            changed
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn read(
        &self,
        manager: &ConnectionManager,
        auth: &PlatformAuthManager,
        id: u32,
        name: &str,
        epoch: Option<u64>,
        after: Option<u64>,
        before: Option<u64>,
    ) -> Result<FramePage, String> {
        if name.trim().is_empty() || (after.is_some() && before.is_some()) {
            return Err("报文历史的连接名或分页参数无效".into());
        }
        auth.require_authenticated()?;
        let target = manager.connection_target();
        let current = self.session.lock().clone();
        let Some(session) = current.filter(|session| {
            session.revision == target.revision
                && self.gate.borrow().login == Some(session.login)
                && auth.remote_generation_valid(session.login)
        }) else {
            return Ok(History::default().page(id, name, None, None));
        };
        // 仅旧版设备需要知道当前查看哪条连接。相同选择不会反复建立流。
        session.legacy_selection.send_if_modified(|choice| {
            if choice.as_ref().is_some_and(|c| c.id == id && c.name == name) {
                return false;
            }
            *choice = Some(Selection { id, name: name.to_owned() });
            true
        });
        let mut page = if epoch == Some(session.epoch) {
            session.history.lock().page(id, name, after, before)
        } else {
            session.history.lock().page(id, name, None, None)
        };
        page.epoch = session.epoch;
        if !matches!(target.changes.has_changed(), Ok(false))
            || !self.session.lock().as_ref().is_some_and(|s| Arc::ptr_eq(s, &session))
            || !auth.remote_generation_valid(session.login)
        {
            return Ok(History::default().page(id, name, None, None));
        }
        Ok(page)
    }
}

#[tauri::command]
pub async fn iec104_read_frame_history(
    state: State<'_, AppState>,
    conn_id: u32,
    conn_name: String,
    epoch: Option<u64>,
    after: Option<u64>,
    before: Option<u64>,
) -> Result<FramePage, String> {
    state.iec104_frames.read(
        &state.conn_manager, &state.platform_auth, conn_id, &conn_name, epoch, after, before,
    )
}

pub(crate) async fn run_monitor(
    tasks: Arc<FrameMonitors>,
    manager: Arc<ConnectionManager>,
    auth: Arc<PlatformAuthManager>,
) {
    let mut updates = tasks.gate.subscribe();
    loop {
        let gate = *updates.borrow_and_update();
        let mut target = manager.connection_target();
        let Some(login) = gate.login.filter(|&value| auth.remote_generation_valid(value)) else {
            tasks.session.lock().take();
            if updates.changed().await.is_err() {
                return;
            }
            continue;
        };
        let session = {
            let mut current = tasks.session.lock();
            if tasks.gate.borrow().login != Some(login) {
                continue;
            }
            if current.as_ref().is_some_and(|s| s.login != login || s.revision != target.revision) {
                current.take();
            }
            current.get_or_insert_with(|| Arc::new(Session::new(login, target.revision))).clone()
        };
        let active = gate.available && gate.runtime == Some(target.generation)
            && target.remote.as_ref().is_none_or(|remote| remote.active() && remote.device.allow_grpc);
        if !active {
            session.status("waiting", "等待设备上的 IEC104 模块就绪");
        }
        // 同址重连只改变运行代次。空闲链路也要及时取消旧流，不能等待下一帧。
        let invalidated = async {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if !auth.remote_generation_valid(login)
                    || manager.runtime_generation() != target.generation
                    || (active && target.remote.as_ref().is_some_and(|remote| !remote.active()))
                {
                    return;
                }
            }
        };
        tokio::select! {
            biased;
            _ = updates.changed() => {}
            _ = target.changes.changed() => {}
            _ = invalidated => {}
            _ = receive(&session, &manager, target.generation), if active => {}
        }
    }
}

fn grpc_code(error: &anyhow::Error) -> Option<Code> {
    error.downcast_ref::<tonic::Status>().map(tonic::Status::code)
}

async fn receive(session: &Session, manager: &ConnectionManager, generation: u64) {
    let mut selection = session.legacy_selection.subscribe();
    let mut legacy = false;
    let mut delay = 1;
    loop {
        let choice = if legacy {
            session.status("legacy", LEGACY_MESSAGE);
            let current = selection.borrow_and_update().clone();
            if current.is_none() {
                let _ = selection.changed().await;
                continue;
            }
            current
        } else {
            let mut history = session.history.lock();
            if history.cursor.capture_id.is_empty() {
                history.set_status("connecting", "正在连接报文订阅");
            }
            None
        };
        let result = tokio::select! {
            biased;
            _ = selection.changed(), if legacy => continue,
            result = read_stream(session, manager, generation, choice.as_ref(), &mut delay) => result,
        };
        let Err(error) = result else { return };
        let code = grpc_code(&error);
        if !legacy && code == Some(Code::Unimplemented) {
            legacy = true;
            tracing::info!("下位机未支持全连接监看，改为兼容单连接订阅");
            continue;
        }
        if code == Some(Code::Unimplemented) {
            session.status("unsupported", "当前下位机版本不支持实时报文订阅");
            std::future::pending::<()>().await;
        }
        let reason = error.downcast_ref::<tonic::Status>()
            .map_or_else(|| error.to_string(), |status| status.message().to_owned());
        if matches!(code, Some(Code::PermissionDenied | Code::Unauthenticated)) {
            session.status("error", format!("无权订阅报文，请检查当前登录和设备权限。{reason}"));
            std::future::pending::<()>().await;
        }
        let message = format!("报文订阅中断，{delay} 秒后重试。{reason}");
        tracing::warn!(generation, %reason, delay, "IEC104 报文订阅中断");
        session.status("reconnecting", message);
        tokio::select! {
            _ = selection.changed(), if legacy => continue,
            _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
        }
        delay = (delay * 2).min(8);
    }
}

async fn read_stream(
    session: &Session,
    manager: &ConnectionManager,
    generation: u64,
    legacy: Option<&Selection>,
    delay: &mut u64,
) -> anyhow::Result<()> {
    // 只固定目标与地址。新建独立的通道缓存，避免在静默断流后再次拿到旧通道。
    let snapshot = manager.runtime_refresh_snapshot();
    let remote = snapshot.connection.remote_connection();
    if remote.is_none() {
        if let Some(addr) = manager.get_module_addr("IEC104") {
            snapshot.connection.update_module_addr("IEC104", &addr);
        }
    }
    if snapshot.generation() != generation || !manager.runtime_refresh_is_current(&snapshot) {
        return Ok(());
    }
    let tunnel = remote.map(|device| device.module_channel("IEC104")).transpose()?;
    consume(session, manager, &snapshot, tunnel.as_deref(), legacy, delay)
        .await
        .map_err(|error| {
            // 平台在关闭本地 IO 前写入外层原因。只有设备自身的 UNIMPLEMENTED 才能触发降级。
            let Some(channel) = tunnel.as_ref() else { return error };
            let Some(reason) = channel.rejection() else { return error };
            match channel.rejection_code() {
                Some(code @ (Code::PermissionDenied | Code::Unauthenticated)) => {
                    tonic::Status::new(code, reason).into()
                }
                _ => anyhow!("{reason}"),
            }
        })
}

async fn consume(
    session: &Session,
    manager: &ConnectionManager,
    snapshot: &RuntimeRefreshSnapshot,
    tunnel: Option<&RemoteChannel>,
    legacy: Option<&Selection>,
    delay: &mut u64,
) -> anyhow::Result<()> {
    let generation = snapshot.generation();
    let start = if tunnel.is_some() { REMOTE_START_TIMEOUT } else { START_TIMEOUT };
    let (mut stream, first) = timeout(start, async {
        let channel = match tunnel {
            Some(remote) => remote.channel.clone(),
            None => snapshot.connection.module_channel("IEC104").await?,
        };
        let mut stream = if let Some(link) = legacy {
            iec104::subscribe_frames(channel, link.name.clone()).await?
        } else {
            let request = session.history.lock().cursor.clone();
            iec104::subscribe_all_frames(channel, request).await?
        };
        let first = next_event(&mut stream).await?;
        Ok::<_, anyhow::Error>((stream, first))
    })
    .await
    .map_err(|_| anyhow!("建立 IEC104 报文订阅超时"))??;
    if !manager.runtime_refresh_is_current(snapshot) {
        return Ok(());
    }
    if legacy.is_some() {
        ensure!(first.kind() == FrameEventKind::Ready, "单连接监看缺少就绪事件");
        session.status("legacy", LEGACY_MESSAGE);
    } else {
        session.history.lock().begin(first)?;
    }
    tracing::info!(generation, legacy = legacy.is_some(), "IEC104 报文订阅就绪");
    let mut received = 0u8;
    loop {
        // 旧版流不发送空闲保活，不能把正常的业务静默当成断线。
        let mut event = if legacy.is_some() {
            next_event(&mut stream).await?
        } else {
            timeout(IDLE_TIMEOUT, next_event(&mut stream)).await
                .map_err(|_| anyhow!("监看流连续 9 秒没有收到报文或保活信号"))??
        };
        if manager.runtime_generation() != generation {
            return Ok(());
        }
        if let Some(link) = legacy {
            ensure!(event.conn_name == link.name, "报文监看连接名不匹配");
            event.conn_id = link.id;
            session.history.lock().append(event);
        } else {
            session.history.lock().accept(event)?;
        }
        *delay = 1;
        received = received.wrapping_add(1);
        if received == 0 {
            // 大批补传时也让外层轮询设备切换、退出等通知。
            tokio::task::yield_now().await;
        }
    }
}

async fn next_event(stream: &mut tonic::Streaming<FrameEvent>) -> anyhow::Result<FrameEvent> {
    stream.message().await?.ok_or_else(|| anyhow!("下位机已结束报文订阅"))
}
