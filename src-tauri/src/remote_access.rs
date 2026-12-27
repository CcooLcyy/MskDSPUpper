//! 远程模块使用有界内存通道，SSH 等使用环回适配器。平台只接收逻辑服务名。
use crate::platform_auth::PlatformAuthManager;
use anyhow::{anyhow, bail, Result};
use serde::Serialize;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, watch, Mutex, Semaphore},
    task::JoinSet,
    time::{interval, timeout},
};
use tokio_stream::wrappers::ReceiverStream;
use tonic::{
    transport::{Channel, Endpoint},
    Request,
};

pub mod protocol {
    tonic::include_proto!("mskdsp.platform.remote.v1");
}
use protocol::{remote_access_service_client::RemoteAccessServiceClient, tunnel_frame::Payload, *};

#[path = "remote_access_nss3000.rs"]
mod nss3000;
pub(crate) use nss3000::Nss3000ForwardStatus;
#[path = "remote_module_channel.rs"]
mod module_channel;
pub(crate) use module_channel::RemoteChannel;

pub const FRAME_LIMIT: usize = 65536;
pub(crate) const UPDATE_TUNNEL_INTERRUPTED: &str = "LOWER_UPDATE_TUNNEL_INTERRUPTED:";

pub(crate) struct VerticalSecurityTunnel(tokio::task::JoinHandle<Result<bool>>);

impl VerticalSecurityTunnel {
    pub(crate) async fn drain(mut self) -> bool {
        matches!(
            timeout(Duration::from_secs(3), &mut self.0).await,
            Ok(Ok(Ok(true)))
        )
    }
}

impl Drop for VerticalSecurityTunnel {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// 每条更新 SSH 会话独有的终止信号；释放时只取消这条隧道。
pub(crate) struct UpdateTunnelGuard {
    closed: watch::Receiver<Option<String>>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for UpdateTunnelGuard {
    fn drop(&mut self) { self.task.abort(); }
}
impl UpdateTunnelGuard {
    pub(crate) async fn run<T>(
        &mut self,
        operation: impl std::future::Future<Output = std::result::Result<T, String>>,
        permanent: impl Fn() -> Option<String>,
    ) -> std::result::Result<T, String> {
        let mut closed = self.closed.clone();
        let ended = async move {
            loop {
                if let Some(reason) = closed.borrow().clone() { return reason; }
                if closed.changed().await.is_err() { return "更新 SSH 隧道观察已结束".into(); }
            }
        };
        tokio::pin!(operation, ended);
        let outcome = tokio::select! {
            biased;
            result = &mut operation => {
                match result {
                    Ok(value) => return Ok(value),
                    Err(error) => {
                        if let Some(reason) = permanent() { return Err(reason); }
                        // SSH 可能先观察到 EOF，稍后桥接任务才发布关闭原因。
                        let current = self.closed.borrow().clone();
                        let reason = match current {
                            Some(reason) => Some(reason),
                            None => timeout(Duration::from_millis(100), &mut ended).await.ok(),
                        };
                        return Err(permanent().or(reason).unwrap_or(error));
                    }
                }
            },
            reason = &mut ended => reason,
        };
        // 给已进入本地 socket 的完整终态或认证拒绝一个短暂排空窗口，不能被断线覆盖。
        match timeout(Duration::from_millis(100), &mut operation).await {
            Ok(Ok(value)) => Ok(value),
            _ => Err(permanent().unwrap_or(outcome)),
        }
    }
}

pub(crate) fn update_tunnel_end(result: Result<()>) -> String {
    match result {
        Ok(()) => format!("{UPDATE_TUNNEL_INTERRUPTED} 平台 SSH 隧道已关闭，等待连接恢复"),
        Err(error) => {
            let status = error.chain().find_map(|cause| cause.downcast_ref::<tonic::Status>());
            let transient = if let Some(status) = status {
                matches!(status.code(), tonic::Code::Cancelled | tonic::Code::Unavailable)
            } else { error.chain().any(|cause| {
                cause.downcast_ref::<std::io::Error>().is_some_and(|error| {
                    matches!(error.kind(), std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::BrokenPipe | std::io::ErrorKind::ConnectionRefused)
                })
            }) };
            if transient { format!("{UPDATE_TUNNEL_INTERRUPTED} 平台 SSH 隧道暂时中断，等待连接恢复") }
            else { format!("平台 SSH 隧道失败: {error}") }
        }
    }
}
const BLOCK_TIMEOUT: Duration = Duration::from_secs(30);
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);

pub(crate) async fn wait_canceled(mut canceled: watch::Receiver<bool>) {
    loop {
        if *canceled.borrow() {
            return;
        }
        if canceled.changed().await.is_err() {
            return;
        }
    }
}

#[derive(Clone, Serialize)]
pub struct RemoteDevice {
    pub device_id: String,
    pub device_sn: String,
    pub display_name: String,
    pub online: bool,
    pub via_relay: bool,
    pub allow_grpc: bool,
    pub allow_ssh: bool,
    pub services: Vec<String>,
    pub agent_version: String,
}

impl RemoteDevice {
    pub(crate) fn validate_vertical_security(&self) -> Result<(), &'static str> {
        if !self.online {
            return Err("所选DSP当前离线");
        }
        if !self.allow_ssh {
            return Err("所选DSP未授权SSH维护访问");
        }
        if !self
            .services
            .iter()
            .any(|service| service == "vertical-security")
        {
            return Err("所选DSP未提供纵密管理服务，请检查下位机版本和平台维护能力配置");
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "remote_access_tests.rs"]
pub(crate) mod tests;
impl From<Device> for RemoteDevice {
    fn from(d: Device) -> Self {
        Self {
            device_id: d.device_id,
            device_sn: d.device_sn,
            display_name: d.display_name,
            online: d.online,
            via_relay: d.online && d.via_relay,
            allow_grpc: d.allow_grpc,
            allow_ssh: d.allow_ssh,
            services: d.services,
            agent_version: d.agent_version,
        }
    }
}

fn validate_remote_endpoint(endpoint: &str) -> Result<()> {
    crate::platform_software::validate_endpoint(endpoint).map_err(|error| anyhow!(error))?;
    Ok(())
}

// 仅固定现场平台的 HTTPS 人员入口与原 DSP 入口等价，其他地址仍逐字匹配。
pub(crate) const FIELD_TLS_ORIGIN: &str = "https://60.208.15.90";

pub(crate) fn same_device_platform(endpoint: &str, target: &str) -> bool {
    let origin = endpoint.trim_end_matches('/');
    !target.is_empty() && (origin == format!("http://{target}")
        || (target == "60.208.15.90:50000"
            && matches!(origin, FIELD_TLS_ORIGIN | "https://60.208.15.90:443")))
}

pub(crate) async fn client(endpoint: &str) -> Result<RemoteAccessServiceClient<Channel>> {
    Ok(RemoteAccessServiceClient::new(platform_channel(endpoint).await?))
}

pub(crate) async fn platform_channel(endpoint: &str) -> Result<Channel> {
    validate_remote_endpoint(endpoint)?;
    // 在上位机到平台这一段发 HTTP/2 PING。业务隧道本身不注入探测字节。
    let mut endpoint_builder = Endpoint::from_shared(endpoint.to_string())?
        .connect_timeout(Duration::from_secs(10))
        .http2_keep_alive_interval(Duration::from_secs(30))
        .keep_alive_timeout(Duration::from_secs(10))
        .keep_alive_while_idle(true);
    if endpoint.starts_with("https://") {
        endpoint_builder = endpoint_builder.tls_config(
            tonic::transport::ClientTlsConfig::new().with_native_roots(),
        )?;
    }
    Ok(endpoint_builder.connect().await?)
}
pub(crate) fn authorized<T>(body: T, token: &str) -> Result<Request<T>> {
    let mut request = Request::new(body);
    request
        .metadata_mut()
        .insert("authorization", format!("Bearer {token}").parse()?);
    Ok(request)
}

/// 只识别传输故障。业务层的 UNKNOWN、未实现、权限和参数错误都原样返回。
pub(crate) fn is_transport_failure(error: &anyhow::Error) -> bool {
    if let Some(status) = error.downcast_ref::<tonic::Status>() {
        if !matches!(status.code(), tonic::Code::Unknown | tonic::Code::Unavailable
            | tonic::Code::Internal | tonic::Code::Cancelled)
        {
            return false;
        }
        let message = status.message();
        if message == "transport error" || message.starts_with("h2 protocol error:")
            || message.starts_with("connection error:")
        {
            return true;
        }
    }
    error.chain().any(|cause| {
        cause.is::<tonic::transport::Error>() || cause.downcast_ref::<std::io::Error>()
            .is_some_and(|err| matches!(err.kind(),
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
                | std::io::ErrorKind::ConnectionAborted | std::io::ErrorKind::ConnectionRefused
                | std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::TimedOut))
    })
}

#[derive(Serialize)]
pub struct RemoteDevicePage {
    items: Vec<RemoteDevice>,
    total: u32,
    revision: String,
}

fn directory_page(mut result: ListDevicesResponse, query: &ListDevicesRequest) -> Result<RemoteDevicePage> {
    let total = if let Some(total) = result.total {
        let expected = total.saturating_sub(query.offset).min(query.limit) as usize;
        if result.devices.len() != expected
            || (!query.device_id.is_empty() && (total > 1
                || result.devices.iter().any(|row| row.device_id != query.device_id)))
        {
            bail!("平台返回的设备列表与查询条件不符，请重新读取");
        }
        total
    } else {
        // 旧平台忽略新增字段并返回完整授权列表。先筛选再切片，目录不出 Rust。
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut version = DefaultHasher::new();
        let search = query.search.to_lowercase();
        result.devices.retain(|row| {
            if !query.device_id.is_empty() {
                return row.device_id == query.device_id;
            }
            (&row.device_id, &row.display_name, &row.device_sn, row.allow_grpc, row.allow_ssh)
                .hash(&mut version);
            search.is_empty() || [&row.display_name, &row.device_sn, &row.device_id]
                .iter().any(|value| value.to_lowercase().contains(&search))
        });
        result.revision = format!("legacy-{:x}", version.finish());
        let total = result.devices.len() as u32;
        result.devices = result.devices.into_iter()
            .skip(query.offset as usize).take(query.limit as usize).collect();
        total
    };
    Ok(RemoteDevicePage {
        items: result.devices.into_iter().map(Into::into).collect(),
        total,
        revision: result.revision,
    })
}

pub async fn device_page(
    auth: &PlatformAuthManager,
    offset: u32,
    limit: u32,
    search: &str,
) -> Result<RemoteDevicePage> {
    let search = search.trim();
    if !(1..=256).contains(&limit) || search.len() > 256 {
        bail!("设备列表每批应为 1～256 项，搜索词不能超过 256 字节");
    }
    let query = ListDevicesRequest { offset, limit, search: search.into(), ..Default::default() };
    directory_page(request_directory(auth, &query).await?, &query)
}

/// 授权核对始终直查完整 ID，不依赖选择器的窗口、搜索词和上一次在线状态。
pub async fn devices_by_id(auth: &PlatformAuthManager, id: &str) -> Result<Vec<RemoteDevice>> {
    if id.trim().is_empty() {
        bail!("设备 ID 不能为空");
    }
    let query = ListDevicesRequest { device_id: id.into(), limit: 1, ..Default::default() };
    Ok(directory_page(request_directory(auth, &query).await?, &query)?.items)
}

pub async fn list_devices(auth: &PlatformAuthManager) -> Result<Vec<RemoteDevice>> {
    let response = request_directory(auth, &ListDevicesRequest::default()).await?;
    Ok(response.devices.into_iter().map(Into::into).collect())
}

async fn request_directory(
    auth: &PlatformAuthManager,
    query: &ListDevicesRequest,
) -> Result<ListDevicesResponse> {
    let (endpoint, token, generation) = auth.remote_credentials().map_err(|e| anyhow!(e))?;
    // 设备目录不经过模块缓存，重读时用同一账号重新拨号，总计仍不超过十秒。
    let start = tokio::time::Instant::now();
    let mut retried = false;
    loop {
        if !auth.remote_generation_valid(generation) {
            bail!("平台登录已切换，请重新刷新设备");
        }
        let deadline = start + Duration::from_secs(if retried { 10 } else { 6 });
        let response = tokio::time::timeout_at(deadline, async {
            client(&endpoint)
                .await?
                .list_devices(authorized(query.clone(), &token)?)
                .await
                .map_err(anyhow::Error::from)
        }).await;
        if !auth.remote_generation_valid(generation) {
            bail!("平台登录已切换，请重新刷新设备");
        }
        match response {
            Ok(Ok(value)) => {
                let reply = value.into_inner();
                tracing::debug!(rows = reply.devices.len(), paged = reply.total.is_some(), "已读取授权设备目录");
                return Ok(reply);
            }
            Ok(Err(error)) if retried || !is_transport_failure(&error) => return Err(error),
            Err(_) if retried => bail!("读取平台设备列表超时，请重新读取"),
            _ => tracing::warn!(generation, "读取平台设备列表中断，重新连接后再读一次"),
        }
        retried = true;
    }
}

pub struct RemoteConnection {
    pub device: RemoteDevice,
    pub endpoint: String,
    auth: Arc<PlatformAuthManager>,
    generation: u64,
    cancel: watch::Sender<bool>,
    adapters: Mutex<HashMap<String, String>>,
    slots: Arc<Semaphore>,
    nss3000_status: watch::Sender<Nss3000ForwardStatus>,
}
impl Drop for RemoteConnection {
    fn drop(&mut self) {
        let _ = self.cancel.send(true);
    }
}
impl RemoteConnection {
    /// 更新命令专用连接，不经过共享 adapter，避免旧会话关闭影响新查询。
    pub(crate) async fn update_ssh_socket(&self) -> Result<(TcpStream, UpdateTunnelGuard)> {
        if !self.active() { bail!("平台远程连接已失效，请恢复原平台登录后查询原任务"); }
        let (_, token, generation) = self.auth.remote_credentials().map_err(|error| anyhow!(error))?;
        if generation != self.generation { bail!("平台登录已切换"); }
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let socket = TcpStream::connect(listener.local_addr()?).await?;
        let (peer, _) = listener.accept().await?;
        let endpoint = self.endpoint.clone();
        let device_id = self.device.device_id.clone();
        let canceled = self.subscribe();
        let (closed_tx, closed) = watch::channel(None);
        let task = tokio::spawn(async move {
            let reason = tokio::select! {
                biased;
                _ = wait_canceled(canceled) => "平台登录或远程连接已失效，请核验原设备身份".into(),
                result = tunnel(peer, &endpoint, &token, &device_id, "ssh") => update_tunnel_end(result),
            };
            tracing::info!(device_id, reason, "更新 SSH 会话隧道结束");
            let _ = closed_tx.send(Some(reason));
        });
        Ok((socket, UpdateTunnelGuard { closed, task }))
    }
    pub fn new(device: RemoteDevice, auth: Arc<PlatformAuthManager>) -> Result<Arc<Self>> {
        let (endpoint, _, generation) = auth.remote_credentials().map_err(|e| anyhow!(e))?;
        validate_remote_endpoint(&endpoint)?;
        let (cancel, mut canceled) = watch::channel(false);
        let monitor_auth = auth.clone();
        let monitor_cancel = cancel.clone();
        tokio::spawn(async move {
            let mut ticks = interval(Duration::from_secs(1));
            loop {
                tokio::select! {
                    _ = canceled.changed() => break,
                    _ = ticks.tick() => if !monitor_auth.remote_generation_valid(generation) {
                        let _ = monitor_cancel.send(true); break;
                    }
                }
            }
        });
        Ok(Arc::new(Self {
            device,
            endpoint,
            auth,
            generation,
            cancel,
            adapters: Mutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(16)),
            nss3000_status: watch::Sender::new(Nss3000ForwardStatus::pending()),
        }))
    }
    pub fn cancel(&self) {
        self.cancel.send_replace(true);
    }
    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.cancel.subscribe()
    }
    pub fn active(&self) -> bool {
        !*self.cancel.borrow() && self.auth.remote_generation_valid(self.generation)
    }

    fn validate_service(&self, service: &str) -> Result<()> {
        if !self.active() {
            bail!("远程连接已失效，请重新选择设备");
        }
        // 服务和权限会随加载/撤销改变，由平台在每次 OpenTunnel 时实时校验。
        if service.is_empty()
            || service.len() > 128
            || !service
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            bail!("服务名称无效");
        }
        Ok(())
    }

    pub async fn adapter(&self, service: &str) -> Result<String> {
        self.validate_service(service)?;
        let mut adapters = self.adapters.lock().await;
        if let Some(addr) = adapters.get(service) {
            return Ok(addr.clone());
        }
        if adapters.len() >= 32 {
            bail!("远程服务适配器数量已达到上限");
        }
        let (_, token, generation) = self.auth.remote_credentials().map_err(|e| anyhow!(e))?;
        if generation != self.generation {
            bail!("平台登录已切换");
        }
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?.to_string();
        let endpoint = self.endpoint.clone();
        let device_id = self.device.device_id.clone();
        let service = service.to_string();
        let adapter_key = service.clone();
        let canceled = self.subscribe();
        let slots = self.slots.clone();
        tokio::spawn(async move {
            let mut sessions = JoinSet::new();
            loop {
                tokio::select! {
                    biased;
                    _ = wait_canceled(canceled.clone()) => break,
                    _ = sessions.join_next(), if !sessions.is_empty() => {},
                    accepted = listener.accept(), if sessions.len() < 16 => {
                        let Ok((socket, _)) = accepted else { break; };
                        let Ok(slot) = slots.clone().try_acquire_owned() else { drop(socket); continue; };
                        let endpoint = endpoint.clone(); let token = token.clone();
                        let device_id = device_id.clone(); let service = service.clone();
                        let cancel_session = canceled.clone();
                        sessions.spawn(async move {
                            let _slot = slot;
                            tokio::select! {
                                _ = wait_canceled(cancel_session) => {},
                                result = tunnel(socket, &endpoint, &token, &device_id, &service) => {
                                    if let Err(error) = result { tracing::warn!(device_id, service, %error, "远程隧道已关闭"); }
                                }
                            }
                        });
                    }
                }
            }
            sessions.abort_all();
        });
        adapters.insert(adapter_key, address.clone());
        Ok(address)
    }

    /// 等待固定目标 TCP 就绪后交付内部流，调用方持有隧道直到探测或管理会话结束。
    pub(crate) async fn vertical_security_socket(
        &self,
    ) -> Result<(TcpStream, VerticalSecurityTunnel)> {
        if !self.active() {
            bail!("平台远程连接已失效");
        }
        let (_, token, generation) = self.auth.remote_credentials().map_err(|e| anyhow!(e))?;
        if generation != self.generation {
            bail!("平台登录已切换");
        }
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let socket = TcpStream::connect(listener.local_addr()?).await?;
        let (peer, _) = listener.accept().await?;
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let endpoint = self.endpoint.clone();
        let device_id = self.device.device_id.clone();
        let canceled = self.subscribe();
        let task = tokio::spawn(async move {
            let outcome = tokio::select! { biased;
                _ = wait_canceled(canceled) => Ok(false),
                result = tunnel_with_ready(peer, &endpoint, &token, &device_id, "vertical-security", Some(ready_tx)) => result,
            };
            if let Err(error) = &outcome {
                tracing::warn!(device_id, %error, "纵密远程管理通道关闭");
            }
            outcome
        });
        let tunnel = VerticalSecurityTunnel(task);
        // 等待就绪期间被取消时，同样关闭桥接任务。
        match timeout(OPEN_TIMEOUT, ready_rx).await {
            Ok(Ok(())) if self.active() => Ok((socket, tunnel)),
            _ => {
                bail!("远程通道未就绪；请检查平台授权、DSP在线状态及DSP到纵密管理端口的连接");
            }
        }
    }
}

fn frame(payload: Payload) -> TunnelFrame {
    TunnelFrame {
        payload: Some(payload),
    }
}
async fn send(tx: &mpsc::Sender<TunnelFrame>, payload: Payload) -> Result<()> {
    timeout(BLOCK_TIMEOUT, tx.send(frame(payload)))
        .await
        .map_err(|_| anyhow!("隧道发送阻塞超时"))?
        .map_err(|_| anyhow!("隧道发送端已关闭"))
}

pub(crate) async fn tunnel(
    socket: TcpStream,
    endpoint: &str,
    token: &str,
    device_id: &str,
    service: &str,
) -> Result<()> {
    tunnel_with_ready(socket, endpoint, token, device_id, service, None)
        .await
        .map(|_| ())
}

async fn tunnel_with_ready(
    socket: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
    endpoint: &str,
    token: &str,
    device_id: &str,
    service: &str,
    ready: Option<tokio::sync::oneshot::Sender<()>>,
) -> Result<bool> {
    let (tx, rx) = mpsc::channel(8);
    send(
        &tx,
        Payload::Open(TunnelOpen {
            device_id: device_id.into(),
            service: service.into(),
        }),
    )
    .await?;
    let mut inbound = timeout(OPEN_TIMEOUT, async {
        let mut response = client(endpoint)
            .await?
            .open_tunnel(authorized(ReceiverStream::new(rx), token)?)
            .await?
            .into_inner();
        if !matches!(
            response.message().await?.and_then(|f| f.payload),
            Some(Payload::Ready(_))
        ) {
            bail!("平台未确认隧道就绪");
        }
        Ok::<_, anyhow::Error>(response)
    })
    .await
    .map_err(|_| anyhow!("等待远程服务超时"))??;
    if let Some(ready) = ready {
        let _ = ready.send(());
    }
    let (mut read, mut write) = tokio::io::split(socket);
    let (half_tx, mut half_rx) = tokio::sync::oneshot::channel();
    let sender = async {
        let mut buffer = vec![0; FRAME_LIMIT];
        loop {
            let count = read.read(&mut buffer).await?;
            if count == 0 {
                send(&tx, Payload::HalfClose(TunnelHalfClose {})).await?;
                break;
            }
            send(&tx, Payload::Data(buffer[..count].to_vec())).await?;
        }
        Ok::<_, anyhow::Error>(())
    };
    let receiver = async {
        let mut half_closed = false;
        let mut half_tx = Some(half_tx);
        loop {
            let message = inbound.message().await?;
            if message
                .as_ref()
                .is_some_and(|frame| frame.payload.is_none())
            {
                bail!("隧道帧缺少内容");
            }
            match message.and_then(|f| f.payload) {
                Some(Payload::Data(data))
                    if !half_closed && !data.is_empty() && data.len() <= FRAME_LIMIT =>
                {
                    timeout(BLOCK_TIMEOUT, write.write_all(&data))
                        .await
                        .map_err(|_| anyhow!("本地服务写入超时"))??;
                }
                Some(Payload::HalfClose(_)) if !half_closed => {
                    write.shutdown().await?;
                    half_closed = true;
                    if let Some(tx) = half_tx.take() {
                        let _ = tx.send(());
                    }
                }
                Some(Payload::Close(_)) | None => {
                    write.shutdown().await?;
                    return Ok::<_, anyhow::Error>(half_closed);
                }
                _ => bail!("隧道帧顺序或大小无效"),
            }
        }
    };
    tokio::pin!(sender, receiver);
    let mut sent_half = false;
    let mut received_half = false;
    loop {
        tokio::select! {
            result = &mut sender, if !sent_half => { result?; sent_half = true; }
            result = &mut receiver => { received_half |= result?; break; }
            result = &mut half_rx, if !received_half => { result?; received_half = true; }
        }
        if sent_half && received_half {
            break;
        }
    }
    Ok(sent_half && received_half)
}
