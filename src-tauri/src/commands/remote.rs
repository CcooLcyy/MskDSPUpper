use super::lower_update::module_ops_maintenance::{
    resolve_ssh_login, ModuleOpsMaintenanceTarget,
};
use crate::{
    platform_auth::PlatformAuthManager,
    remote_access::{self, Nss3000ForwardStatus, RemoteConnection, RemoteDevice},
    state::AppState,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};
use tauri::{ipc::Channel, State};
use tokio::{
    net::TcpStream,
    sync::{mpsc, oneshot, Semaphore},
    task::JoinHandle,
    time::{interval, timeout},
};

#[path = "remote_ssh_files.rs"]
mod ssh_files;
pub use ssh_files::{DeleteKind, DirectoryListing, DirectoryWindow, DownloadProgress, TextPreview};
use ssh_files::FileRequest;

#[path = "remote_ssh_log_follow.rs"]
mod ssh_log_follow;
pub use ssh_log_follow::LogFollowEvent;

pub(super) const REMOTE_HOST_UNTRUSTED: &str =
    "远程设备 SSH 主机身份尚未信任，请先在「模块运维」连接该平台设备，再到「远程运维」建立 SSH 连接";

#[derive(Serialize)]
pub struct ConnectionStatus {
    remote: bool,
    runtime_generation: String,
    device_id: Option<String>,
    endpoint: Option<String>,
    active: bool,
    manager_addr: String,
    nss3000_forward: Option<Nss3000ForwardStatus>,
}
#[derive(Deserialize)]
pub struct DeviceWindow {
    offset: u32,
    limit: u32,
    search: String,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum DeviceDirectory {
    Page(remote_access::RemoteDevicePage),
    Rows(Vec<RemoteDevice>),
}

#[tauri::command]
pub async fn remote_list_devices(
    state: State<'_, AppState>,
    window: Option<DeviceWindow>,
    device_id: Option<String>,
) -> Result<DeviceDirectory, String> {
    let auth = &state.platform_auth;
    match (window, device_id) {
        (Some(_), Some(_)) => return Err("设备列表和单台核对不能同时请求".into()),
        (Some(page), None) => remote_access::device_page(auth, page.offset, page.limit, &page.search)
            .await.map(DeviceDirectory::Page),
        (None, Some(id)) => remote_access::devices_by_id(auth, &id).await.map(DeviceDirectory::Rows),
        (None, None) => remote_access::list_devices(auth).await.map(DeviceDirectory::Rows),
    }.map_err(|e| e.to_string())
}
#[tauri::command]
pub fn remote_connection_status(state: State<'_, AppState>) -> ConnectionStatus {
    // 同一设备快照内取得身份与代次，便于在线写入前核对当前页面的读取对象。
    let target = state.conn_manager.connection_target();
    let remote = target.remote;
    ConnectionStatus {
        remote: remote.is_some(),
        runtime_generation: target.generation.to_string(),
        device_id: remote.as_ref().map(|r| r.device.device_id.clone()),
        endpoint: remote.as_ref().map(|r| r.endpoint.clone()),
        active: remote.as_ref().is_some_and(|r| r.active()),
        manager_addr: target.manager_addr,
        nss3000_forward: remote.as_ref().map(|r| r.nss3000_forward_status()),
    }
}
#[tauri::command]
pub async fn remote_select_device(
    state: State<'_, AppState>,
    device_id: String,
) -> Result<(), String> {
    let generation = state.conn_manager.runtime_generation();
    let device = remote_access::devices_by_id(&state.platform_auth, &device_id)
        .await
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|d| d.device_id == device_id)
        .ok_or("设备无访问权限")?;
    if !device.online {
        return Err("设备当前离线".into());
    }
    let iec104_available = super::iec104_monitor_session::advertises_iec104(&device);
    let remote =
        RemoteConnection::new(device, state.platform_auth.clone()).map_err(|e| e.to_string())?;
    state
        .conn_manager
        .select_remote_if_current(generation, remote)
        .await
        .map_err(|e| e.to_string())?;
    let selected = generation.wrapping_add(1);
    if iec104_available && state.conn_manager.runtime_generation() == selected {
        state.iec104_frames.ready(selected, true);
    }
    tracing::info!(device_id, "已选择平台远程设备，旧连接已取消");
    Ok(())
}
#[tauri::command]
pub async fn remote_use_direct(state: State<'_, AppState>, address: String) -> Result<(), String> {
    // 先校验，再切模式，避免错误输入中断当前远程任务。
    let address = super::module_ops::validate_manager_addr(&address)?;
    state.conn_manager.select_direct(address).await;
    tracing::info!("已切换至直连，旧连接已取消");
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SshEvent {
    Connected,
    Data {
        bytes: Vec<u8>,
    },
    Closed {
        message: String,
    },
}
enum SshInput {
    Data(Vec<u8>),
    Resize(u32, u32),
}

struct SshSession {
    input: mpsc::Sender<SshInput>,
    files: mpsc::Sender<FileRequest>,
    log_follows: ssh_log_follow::Session,
    task: JoinHandle<()>,
    output_budget: Arc<Semaphore>,
}

struct SshChannels {
    input: mpsc::Receiver<SshInput>,
    files: mpsc::Receiver<FileRequest>,
    log_connection: ssh_log_follow::ConnectionPublisher,
    events: Channel<SshEvent>,
    output_budget: Arc<Semaphore>,
}
pub struct RemoteSshManager {
    sessions: Mutex<HashMap<String, SshSession>>,
    next_id: AtomicU64,
    pins: tokio::sync::Mutex<()>,
    pins_path: PathBuf,
}
impl RemoteSshManager {
    /// 更新复用远程运维中的平台设备信任记录。
    pub(crate) async fn verify_update_host_key(
        &self,
        endpoint: &str,
        device_id: &str,
        key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<(), String> {
        let _guard = self.pins.lock().await;
        let bytes = tokio::fs::read(&self.pins_path)
            .await
            .map_err(|_| REMOTE_HOST_UNTRUSTED.to_string())?;
        let pins: HashMap<String, String> = serde_json::from_slice(&bytes)
            .map_err(|_| "远程设备 SSH 信任记录损坏，已拒绝更新".to_string())?;
        let actual = key
            .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
            .to_string();
        match pins.get(&host_identity(endpoint, device_id)) {
            Some(expected) if expected == &actual => Ok(()),
            Some(_) => Err("设备 SSH 主机密钥已变化，已拒绝更新；请先核实设备身份".into()),
            None => Err(REMOTE_HOST_UNTRUSTED.into()),
        }
    }

    fn record_first_host_key(
        &self,
        identity: String,
        fingerprint: String,
    ) -> Result<(), SshHandshakeError> {
        // 让读取和首次写入在同一把锁内完成，即使调用方取消连接。
        let _guard = self.pins.blocking_lock();
        let mut pins: HashMap<String, String> = match std::fs::read(&self.pins_path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| {
                SshHandshakeError::HostTrust("SSH 主机信任记录损坏，已拒绝连接")
            })?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(_) => return Err(SshHandshakeError::HostTrust("无法读取 SSH 主机信任记录")),
        };
        // 远程运维接受服务端密钥，保留已记录的指纹供更新流程核验。
        if pins.contains_key(&identity) {
            return Ok(());
        }

        const SAVE_FAILED: SshHandshakeError =
            SshHandshakeError::HostTrust("无法保存 SSH 主机信任记录");
        let parent = self.pins_path.parent().ok_or(SAVE_FAILED)?;
        std::fs::create_dir_all(parent).map_err(|_| SAVE_FAILED)?;
        pins.insert(identity, fingerprint);
        let bytes = serde_json::to_vec_pretty(&pins).map_err(|_| SAVE_FAILED)?;
        let temporary = self.pins_path.with_extension(format!("tmp.{}", std::process::id()));
        std::fs::write(&temporary, bytes).map_err(|_| SAVE_FAILED)?;
        std::fs::rename(temporary, &self.pins_path).map_err(|_| SAVE_FAILED)
    }

    pub fn new(path: PathBuf) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            pins: tokio::sync::Mutex::new(()),
            pins_path: path,
        }
    }
    pub fn close_all(&self) {
        for (session_id, session) in self.sessions.lock().drain() {
            session.task.abort();
            tracing::info!(session_id, "SSH 会话已主动关闭");
        }
    }
    fn close(&self, id: &str) {
        if let Some(session) = self.sessions.lock().remove(id) {
            session.task.abort();
            tracing::info!(session_id = id, "SSH 会话已主动关闭");
        }
    }
}
impl Drop for RemoteSshManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

fn host_identity(endpoint: &str, device_id: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("{endpoint}\0{device_id}").as_bytes())
    )
}

fn direct_host_identity(address: &str) -> String {
    format!("direct:{:x}", Sha256::digest(address.as_bytes()))
}

fn direct_ssh_address(host: &str, port: u16) -> Result<String, String> {
    if port == 0 {
        return Err("SSH 端口范围为 1-65535".into());
    }
    let host = host.trim();
    let ip = host.strip_prefix('[').and_then(|host| host.strip_suffix(']')).unwrap_or(host);
    if let Ok(ip) = ip.parse::<IpAddr>() {
        return Ok(SocketAddr::new(ip, port).to_string());
    }
    let validation_host = host.strip_suffix('.').unwrap_or(host);
    super::module_ops::validate_manager_addr(&format!("{validation_host}:{port}"))
        .map_err(|_| "请输入合法的 SSH IP 地址或主机名".to_string())?;
    Ok(format!("{}:{port}", host.to_ascii_lowercase()))
}

async fn wait_ssh_target_canceled(
    auth: Arc<PlatformAuthManager>,
    generation: u64,
    remote: Option<Arc<RemoteConnection>>,
) {
    if let Some(remote) = remote {
        remote_access::wait_canceled(remote.subscribe()).await;
    } else {
        let mut tick = interval(Duration::from_secs(1));
        loop {
            tick.tick().await;
            if !auth.remote_generation_valid(generation) {
                return;
            }
        }
    }
}
struct HostVerifier {
    manager: Arc<RemoteSshManager>,
    identity: String,
}

#[derive(Debug)]
enum SshHandshakeError {
    Transport,
    HostTrust(&'static str),
}

impl From<russh::Error> for SshHandshakeError {
    fn from(_: russh::Error) -> Self {
        Self::Transport
    }
}

impl russh::client::Handler for HostVerifier {
    type Error = SshHandshakeError;
    async fn check_server_key(
        &mut self,
        key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let fingerprint = key
            .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
            .to_string();
        let manager = Arc::clone(&self.manager);
        let identity = self.identity.clone();
        // russh 在验证初次密钥交换签名后调用此处，密码认证尚未开始。
        tokio::task::spawn_blocking(move || manager.record_first_host_key(identity, fingerprint))
            .await
            .map_err(|_| SshHandshakeError::HostTrust("无法校验 SSH 主机信任记录"))??;
        Ok(true)
    }
}

#[tauri::command]
pub async fn remote_ssh_open(
    state: State<'_, AppState>,
    target: ModuleOpsMaintenanceTarget,
    cols: u32,
    rows: u32,
    events: Channel<SshEvent>,
) -> Result<String, String> {
    let auth = state.platform_auth.clone();
    let (_, _, generation) = auth.remote_credentials()?;
    let selection = state.conn_manager.connection_target();
    let (username, host, port, password) = resolve_ssh_login(&state, target).await?;
    if username.len() > 128 {
        return Err("设备维护凭据中的 SSH 用户名过长".into());
    }

    let mut target_changes = selection.changes;
    let remote = selection.remote;
    let (address, identity, device_id) = if let Some(connection) = &remote {
        let address = connection.adapter("ssh").await.map_err(|error| error.to_string())?;
        let device_id = connection.device.device_id.clone();
        (address, host_identity(&connection.endpoint, &device_id), device_id)
    } else {
        let address = direct_ssh_address(&host, port)?;
        (address.clone(), direct_host_identity(&address), address)
    };
    let manager = state.remote_ssh.clone();
    let handler = HostVerifier {
        manager: manager.clone(),
        identity,
    };
    let (input, receiver) = mpsc::channel(8);
    let (files, file_requests) = mpsc::channel(4);
    let (log_follows, log_connection) = ssh_log_follow::Session::new();
    let output_budget = Arc::new(Semaphore::new(8));
    let channels = SshChannels {
        input: receiver,
        files: file_requests,
        log_connection,
        events: events.clone(),
        output_budget: output_budget.clone(),
    };
    let id = format!("ssh-{}", manager.next_id.fetch_add(1, Ordering::SeqCst));
    tracing::info!(
        device_id,
        session_id = id,
        "正在打开 SSH 终端"
    );
    let mut sessions = manager.sessions.lock();
    if !matches!(target_changes.has_changed(), Ok(false)) {
        return Err("模块运维的设备连接已变化，请重新连接".into());
    }
    if !auth.remote_generation_valid(generation) {
        return Err("平台登录已切换，请重新连接".into());
    }
    let worker_manager = manager.clone();
    let worker_id = id.clone();
    let task = tokio::spawn(async move {
        let result = tokio::select! {
            biased;
            _ = target_changes.changed() => Err("模块运维的设备连接已变化".into()),
            _ = wait_ssh_target_canceled(auth, generation, remote) => Err("平台登录或 SSH 连接已失效".to_string()),
            result = ssh_session(address, username, password, cols, rows, handler, channels) => result,
        };
        tracing::info!(
            device_id,
            session_id = worker_id,
            success = result.is_ok(),
            "SSH 会话已结束"
        );
        let _ = events.send(SshEvent::Closed {
            message: result.err().unwrap_or_else(|| "SSH 会话已结束".into()),
        });
        worker_manager.sessions.lock().remove(&worker_id);
    });
    sessions.insert(
        id.clone(),
        SshSession {
            input,
            files,
            log_follows,
            task,
            output_budget,
        },
    );
    Ok(id)
}

async fn ssh_session(
    address: String,
    username: String,
    password: String,
    cols: u32,
    rows: u32,
    handler: HostVerifier,
    channels: SshChannels,
) -> Result<(), String> {
    let config = Arc::new(russh::client::Config {
        // 交互式会话允许持续空闲，保活探测没有次数上限。
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(30)),
        keepalive_max: 0,
        ..Default::default()
    });
    let stream = timeout(Duration::from_secs(15), TcpStream::connect(&address))
        .await
        .map_err(|_| "SSH 网络连接超时")?
        .map_err(|_| "无法连接 SSH 目标，请检查地址、端口与网络")?;
    let mut session = timeout(
        Duration::from_secs(150),
        russh::client::connect_stream(config, stream, handler),
    )
    .await
    .map_err(|_| "SSH 握手超时")?
    .map_err(|error| match error {
        SshHandshakeError::Transport => "SSH 握手失败",
        SshHandshakeError::HostTrust(message) => message,
    })?;
    let authenticated = timeout(
        Duration::from_secs(15),
        session.authenticate_password(username, password),
    )
    .await
    .map_err(|_| "SSH 认证超时")?
    .map_err(|_| "SSH 认证失败")?;
    if !authenticated.success() {
        return Err("SSH 账号或密码错误".into());
    }
    let channel = session
        .channel_open_session()
        .await
        .map_err(|_| "无法打开 SSH 会话")?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            cols.clamp(1, 1000),
            rows.clamp(1, 1000),
            0,
            0,
            &[],
        )
        .await
        .map_err(|_| "无法申请 SSH 终端")?;
    channel
        .request_shell(true)
        .await
        .map_err(|_| "无法启动 SSH Shell")?;
    let SshChannels { input, files, log_connection, events, output_budget } = channels;
    let session = Arc::new(session);
    log_connection.send_replace(Some(Arc::downgrade(&session)));
    events
        .send(SshEvent::Connected)
        .map_err(|_| "终端窗口已关闭")?;
    let result = tokio::select! {
        result = serve_terminal(channel, input, events, output_budget) => result,
        () = ssh_files::serve(&session, files) => Err("SSH 文件请求通道已关闭".into()),
    };
    drop(log_connection);
    let _ = timeout(
        Duration::from_secs(3),
        session.disconnect(russh::Disconnect::ByApplication, "", "en"),
    )
    .await;
    result
}

async fn serve_terminal(
    mut channel: russh::Channel<russh::client::Msg>,
    mut input: mpsc::Receiver<SshInput>,
    events: Channel<SshEvent>,
    output_budget: Arc<Semaphore>,
) -> Result<(), String> {
    loop {
        tokio::select! {
            command = input.recv() => match command {
                Some(SshInput::Data(bytes)) => timeout(Duration::from_secs(30), channel.data(bytes.as_slice())).await.map_err(|_| "SSH 输入阻塞超时")?.map_err(|_| "SSH 输入失败")?,
                Some(SshInput::Resize(cols, rows)) => channel.window_change(cols, rows, 0, 0).await.map_err(|_| "SSH 窗口调整失败")?,
                None => break,
            },
            response = channel.wait() => match response {
                Some(russh::ChannelMsg::Data { data }) | Some(russh::ChannelMsg::ExtendedData { data, .. }) => {
                    let credit = timeout(Duration::from_secs(30), output_budget.acquire()).await.map_err(|_| "终端输出消费超时")?.map_err(|_| "终端窗口已关闭")?;
                    credit.forget();
                    events.send(SshEvent::Data { bytes: data.to_vec() }).map_err(|_| "终端窗口已关闭")?;
                },
                Some(russh::ChannelMsg::Close) | None => break,
                Some(russh::ChannelMsg::Failure) => return Err("设备拒绝终端请求".into()),
                _ => {},
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn remote_ssh_input(
    state: State<'_, AppState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    if data.len() > remote_access::FRAME_LIMIT {
        return Err("单次终端输入过大".into());
    }
    let input = state
        .remote_ssh
        .sessions
        .lock()
        .get(&session_id)
        .map(|s| s.input.clone())
        .ok_or("SSH 会话不存在")?;
    timeout(
        Duration::from_secs(30),
        input.send(SshInput::Data(data.into_bytes())),
    )
    .await
    .map_err(|_| "终端输入队列超时")?
    .map_err(|_| "终端已关闭".into())
}
#[tauri::command]
pub async fn remote_ssh_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let input = state
        .remote_ssh
        .sessions
        .lock()
        .get(&session_id)
        .map(|s| s.input.clone())
        .ok_or("SSH 会话不存在")?;
    timeout(
        Duration::from_secs(30),
        input.send(SshInput::Resize(cols.clamp(1, 1000), rows.clamp(1, 1000))),
    )
    .await
    .map_err(|_| "终端调整队列超时")?
    .map_err(|_| "终端已关闭".into())
}
#[tauri::command]
pub fn remote_ssh_close(state: State<'_, AppState>, session_id: String) {
    state.remote_ssh.close(&session_id);
}

/// xterm 消费一个输出块后返还额度，避免 IPC 将高速终端输出无限积压。
#[tauri::command]
pub fn remote_ssh_ack(state: State<'_, AppState>, session_id: String) {
    if let Some(session) = state.remote_ssh.sessions.lock().get(&session_id) {
        if session.output_budget.available_permits() < 8 {
            session.output_budget.add_permits(1);
        }
    }
}

async fn request_file<T>(
    state: &AppState,
    session_id: &str,
    request: FileRequest,
    response: oneshot::Receiver<Result<T, String>>,
    limit: Option<Duration>,
) -> Result<T, String> {
    state.platform_auth.require_authenticated()?;
    let files = state
        .remote_ssh
        .sessions
        .lock()
        .get(session_id)
        .map(|session| session.files.clone())
        .ok_or("SSH 会话不存在")?;
    files.try_send(request).map_err(|error| match error {
        mpsc::error::TrySendError::Full(_) => "SFTP 请求队列已满，请稍后重试",
        mpsc::error::TrySendError::Closed(_) => "SSH 会话已关闭",
    })?;
    let result = match limit {
        Some(limit) => timeout(limit, response).await.map_err(|_| "SFTP 请求超时")?,
        None => response.await,
    };
    result.map_err(|_| "SSH 会话已关闭")?
}

#[tauri::command]
pub async fn remote_ssh_read_dir(
    state: State<'_, AppState>,
    session_id: String,
    path: Option<String>,
    window: Option<DirectoryWindow>,
) -> Result<DirectoryListing, String> {
    if let Some(path) = &path {
        ssh_files::validate_path(path)?;
    }
    let (reply, response) = oneshot::channel();
    request_file(
        &state,
        &session_id,
        FileRequest::ReadDir { path, window, reply },
        response,
        Some(Duration::from_secs(50)),
    )
    .await
}

#[tauri::command]
pub async fn remote_ssh_read_text(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<TextPreview, String> {
    ssh_files::validate_path(&path)?;
    let (reply, response) = oneshot::channel();
    request_file(
        &state,
        &session_id,
        FileRequest::ReadText { path, reply },
        response,
        Some(Duration::from_secs(50)),
    )
    .await
}

#[tauri::command]
pub async fn remote_ssh_follow_log(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    follow_id: String,
    events: Channel<LogFollowEvent>,
) -> Result<(), String> {
    state.platform_auth.require_authenticated()?;
    ssh_log_follow::validate_path(&path)?;
    ssh_log_follow::validate_id(&follow_id)?;
    let manager = Arc::clone(&state.remote_ssh);
    let request = manager
        .sessions
        .lock()
        .get_mut(&session_id)
        .ok_or("SSH 会话不存在")?
        .log_follows
        .start(&follow_id)?;
    let Some(request) = request else {
        return Ok(());
    };

    let (reply, response) = oneshot::channel();
    tokio::spawn(async move {
        let mut reply = reply;
        let result = request.run(path, events, &mut reply).await;
        if let Some(session) = manager.sessions.lock().get_mut(&session_id) {
            session.log_follows.finish(&follow_id);
        }
        let _ = reply.send(result);
    });
    response.await.map_err(|_| "日志跟随任务已结束")?
}

#[tauri::command]
pub fn remote_ssh_stop_follow_log(
    state: State<'_, AppState>,
    session_id: String,
    follow_id: String,
) -> Result<(), String> {
    ssh_log_follow::validate_id(&follow_id)?;
    if let Some(session) = state.remote_ssh.sessions.lock().get_mut(&session_id) {
        session.log_follows.stop(follow_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn remote_ssh_download(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    progress: Channel<DownloadProgress>,
) -> Result<String, String> {
    ssh_files::validate_path(&path)?;
    let downloads = dirs::download_dir().ok_or("无法找到系统下载目录")?;
    let (reply, response) = oneshot::channel();
    let saved_path = request_file(
        &state,
        &session_id,
        FileRequest::Download {
            path,
            downloads,
            progress,
            reply,
        },
        response,
        None,
    )
    .await?;
    let display_path = saved_path.to_string_lossy().into_owned();
    drop(tokio::task::spawn_blocking(move || {
        if let Err(error) = tauri_plugin_opener::reveal_item_in_dir(&saved_path) {
            tracing::warn!(%error, "下载完成后打开保存目录失败");
        }
    }));
    Ok(display_path)
}

#[tauri::command]
pub async fn remote_ssh_upload(
    state: State<'_, AppState>,
    session_id: String,
    directory: String,
    paths: Vec<PathBuf>,
) -> Result<usize, String> {
    ssh_files::validate_path(&directory)?;
    if paths.is_empty() || paths.len() > 256 || paths.iter().any(|path| !path.is_absolute()) {
        return Err("请选择一至 256 个本地文件或文件夹".into());
    }
    let (reply, response) = oneshot::channel();
    request_file(
        &state,
        &session_id,
        FileRequest::Upload { directory, paths, reply },
        response,
        None,
    )
    .await
}

#[tauri::command]
pub async fn remote_ssh_delete(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    kind: DeleteKind,
) -> Result<(), String> {
    ssh_files::validate_path(&path)?;
    let (reply, response) = oneshot::channel();
    request_file(
        &state,
        &session_id,
        FileRequest::Delete { path, kind, reply },
        response,
        None,
    )
    .await
}

#[cfg(test)]
#[path = "remote_tests.rs"]
mod tests;
