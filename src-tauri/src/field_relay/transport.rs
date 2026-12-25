//! DSP 和平台各自验证密文，现场电脑仅转发本轮握手和流量，不保存或重放任何业务帧。
use super::{
    valid_id, Notice, Outcome, Phase, DSP_UNAVAILABLE, MISMATCH, PLATFORM_UNAVAILABLE, UNAUTHORIZED,
};
use crate::remote_access::{
    authorized, platform_channel,
    protocol::{field_relay_service_client::FieldRelayServiceClient, RelayPacket},
};
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::{
    sync::{mpsc, OnceCell},
    task::JoinSet,
    time::{timeout, timeout_at, Instant},
};
use tokio_stream::wrappers::ReceiverStream;
use tonic::{transport::Channel, Code, Request, Streaming};

const PACKET_LIMIT: usize = 128 * 1024;
const MAX_TUNNELS: usize = 64;
const HANDSHAKE: Duration = Duration::from_secs(10);
const TICKET_LIFETIME: Duration = Duration::from_secs(15);
const IDLE: Duration = Duration::from_secs(20);
const BLOCKED: Duration = Duration::from_secs(30);
const INVALID: Notice = (Phase::Unavailable, "现场中继响应格式不符，已停止该连接");
const CLOSED: Notice = (Phase::Unavailable, "现场中继连接中断，正在自动重试");
const TIMEOUT: Notice = (Phase::Unavailable, "现场中继响应超时，正在自动重试");

// 仅传递固定的阶段及原因，不拼接来自 DSP 或平台的原始状态文字。
pub(super) fn rpc_error(platform: bool, code: Code) -> Notice {
    match code {
        Code::Unimplemented if platform => {
            (Phase::Unsupported, "当前平台不支持现场中继，请升级平台")
        }
        Code::Unimplemented => (Phase::Unsupported, "当前 DSP 不支持现场中继，请升级下位机"),
        Code::PermissionDenied if platform => UNAUTHORIZED,
        Code::Unauthenticated if platform => {
            (Phase::Unauthorized, "现场登录已失效，请重新登录平台")
        }
        Code::PermissionDenied | Code::Unauthenticated => MISMATCH,
        Code::FailedPrecondition => (Phase::Disabled, "请核对平台设备及 DSP 接入启用状态"),
        Code::NotFound if platform => (Phase::Unregistered, "设备未备案，请先在平台备案"),
        Code::AlreadyExists => (Phase::Checking, "已有其他连接，正在核对远程通路"),
        Code::DeadlineExceeded => TIMEOUT,
        _ if platform => PLATFORM_UNAVAILABLE,
        _ => DSP_UNAVAILABLE,
    }
}

fn encrypted(packet: &RelayPacket) -> bool {
    packet.device_id.is_empty()
        && packet.nonce.is_empty()
        && packet.tunnel_id.is_empty()
        && packet.sealed.len() > 16
}

fn local_hint(packet: &RelayPacket) -> bool {
    packet.device_id.is_empty()
        && packet.nonce.is_empty()
        && packet.sealed.is_empty()
        && valid_id(&packet.tunnel_id)
}

type Sender = mpsc::Sender<RelayPacket>;

async fn send(to: &Sender, packet: RelayPacket) -> Outcome<()> {
    timeout(BLOCKED, to.send(packet))
        .await
        .map_err(|_| TIMEOUT)?
        .map_err(|_| CLOSED)
}

struct Stream {
    input: Streaming<RelayPacket>,
    output: Sender,
    platform: bool,
}

impl Stream {
    async fn open(
        channel: Channel,
        token: Option<&str>,
        first: RelayPacket,
    ) -> Outcome<(Self, RelayPacket)> {
        timeout(HANDSHAKE, async {
            let data = !first.tunnel_id.is_empty();
            let platform = token.is_some();
            let (output, receiver) = mpsc::channel(8);
            send(&output, first).await?;
            let body = ReceiverStream::new(receiver);
            let request = match token {
                Some(token) => authorized(body, token).map_err(|_| UNAUTHORIZED)?,
                None => Request::new(body),
            };
            let mut client = FieldRelayServiceClient::new(channel)
                .max_decoding_message_size(PACKET_LIMIT)
                .max_encoding_message_size(PACKET_LIMIT);
            let response = if data {
                client.attach_relay(request).await
            } else {
                client.connect_relay(request).await
            }
            .map_err(|status| rpc_error(platform, status.code()))?;
            let mut stream = Self {
                input: response.into_inner(),
                output,
                platform,
            };
            let first = stream.read().await?.ok_or(CLOSED)?;
            Ok((stream, first))
        })
        .await
        .map_err(|_| TIMEOUT)?
    }

    async fn read(&mut self) -> Outcome<Option<RelayPacket>> {
        self.input
            .message()
            .await
            .map_err(|status| rpc_error(self.platform, status.code()))
    }

    async fn exchange(&mut self, packet: RelayPacket) -> Outcome<RelayPacket> {
        timeout(HANDSHAKE, async {
            send(&self.output, packet).await?;
            let reply = self.read().await?.ok_or(CLOSED)?;
            if !encrypted(&reply) {
                return Err(INVALID);
            }
            Ok(reply)
        })
        .await
        .map_err(|_| TIMEOUT)?
    }
}

struct Endpoints {
    dsp: Channel,
    platform: OnceCell<Channel>,
    endpoint: String,
    device_id: String,
    nonce: Vec<u8>,
    token: String,
}

pub(super) struct Session {
    endpoints: Arc<Endpoints>,
    dsp: Stream,
    platform: Stream,
}

impl Session {
    pub(super) async fn open(
        local: Channel,
        remote: Channel,
        manager_address: &str,
        endpoint: String,
        id: &str,
        token: String,
    ) -> Outcome<Self> {
        // 数据流独占另一组 HTTP/2 连接。慢隧道占满连接窗口时不能阻塞控制心跳或现场管理。
        let data_channel = Channel::from_shared(format!("http://{manager_address}"))
            .map_err(|_| DSP_UNAVAILABLE)?
            .connect_lazy();
        let first = RelayPacket {
            device_id: id.to_owned(),
            ..Default::default()
        };
        let (mut dsp, challenge) = Stream::open(local, None, first).await?;
        if challenge.device_id != id
            || challenge.nonce.len() != 32
            || !challenge.tunnel_id.is_empty()
            || !challenge.sealed.is_empty()
        {
            return Err(INVALID);
        }
        let (mut platform, welcome) = Stream::open(remote, Some(&token), challenge).await?;
        if welcome.device_id != id
            || welcome.nonce.len() != 32
            || !welcome.tunnel_id.is_empty()
            || welcome.sealed.len() <= 16
        {
            return Err(INVALID);
        }
        let nonce = welcome.nonce.clone();
        let hello = dsp.exchange(welcome).await?;
        let acknowledgment = platform.exchange(hello).await?;
        send(&dsp.output, acknowledgment).await?;
        let endpoints = Arc::new(Endpoints {
            dsp: data_channel,
            platform: OnceCell::new(),
            endpoint,
            device_id: id.to_owned(),
            nonce,
            token,
        });
        Ok(Self {
            endpoints,
            dsp,
            platform,
        })
    }

    pub(super) async fn run(self) -> Outcome<()> {
        let Session {
            endpoints,
            dsp,
            platform,
        } = self;
        let Stream {
            input: mut local,
            output: to_dsp,
            ..
        } = dsp;
        let Stream {
            input: mut remote,
            output: to_platform,
            ..
        } = platform;
        let downstream = async {
            let mut deadline = Instant::now() + IDLE;
            loop {
                let Some(packet) = timeout_at(deadline, remote.message())
                    .await
                    .map_err(|_| TIMEOUT)?
                    .map_err(|status| match status.code() {
                        // 原模块抢占也会中断已登记的控制流，必须重新查询才能判断当前通路。
                        Code::Unavailable | Code::Cancelled => {
                            (Phase::Checking, "正在重新核对远程连接")
                        }
                        code => rpc_error(true, code),
                    })?
                else {
                    return Ok(());
                };
                if !encrypted(&packet) {
                    return Err(INVALID);
                }
                deadline = Instant::now() + IDLE;
                timeout_at(deadline, send(&to_dsp, packet))
                    .await
                    .map_err(|_| TIMEOUT)??;
            }
        };
        let upstream = async {
            // 控制流结束时丢弃 JoinSet，任务和双方数据流一并取消，不把原票据带入新连接。
            let mut tunnels = JoinSet::<String>::new();
            let mut active = HashSet::new();
            let mut deadline = Instant::now() + IDLE;
            loop {
                if Instant::now() >= deadline {
                    return Err(TIMEOUT);
                }
                let packet = tokio::select! {
                    biased;
                    finished = tunnels.join_next(), if !tunnels.is_empty() => {
                        let id = finished.and_then(Result::ok).ok_or(CLOSED)?;
                        active.remove(&id);
                        continue;
                    }
                    packet = timeout_at(deadline, local.message()) => {
                        packet.map_err(|_| TIMEOUT)?.map_err(|status| rpc_error(false, status.code()))?
                    }
                };
                let Some(packet) = packet else { return Ok(()) };
                if encrypted(&packet) {
                    deadline = Instant::now() + IDLE;
                    timeout_at(deadline, send(&to_platform, packet))
                        .await
                        .map_err(|_| TIMEOUT)??;
                } else if local_hint(&packet) {
                    // 本地通知不转发给平台，也不能用它将过期的控制心跳续期。
                    let id = packet.tunnel_id;
                    if active.len() >= MAX_TUNNELS || !active.insert(id.clone()) {
                        tracing::warn!("现场中继忽略重复或超过并发上限的隧道请求");
                        continue;
                    }
                    let destination = endpoints.clone();
                    tunnels.spawn(async move {
                        if let Err((_, reason)) = destination.attach(&id).await {
                            tracing::warn!(reason, "现场中继业务隧道已结束");
                        }
                        id
                    });
                } else {
                    return Err(INVALID);
                }
            }
        };
        tokio::select! {
            result = downstream => result,
            result = upstream => result,
        }
    }
}

impl Endpoints {
    async fn pair(&self, id: &str) -> Outcome<(Stream, Stream)> {
        let first = RelayPacket {
            device_id: self.device_id.clone(),
            nonce: self.nonce.clone(),
            tunnel_id: id.to_owned(),
            sealed: Vec::new(),
        };
        let (dsp, ticket) = Stream::open(self.dsp.clone(), None, first).await?;
        if ticket.device_id != self.device_id
            || ticket.nonce != self.nonce
            || ticket.tunnel_id != id
            || ticket.sealed.len() <= 16
        {
            return Err(INVALID);
        }
        let channel = self
            .platform
            .get_or_try_init(|| platform_channel(&self.endpoint))
            .await
            .map_err(|_| PLATFORM_UNAVAILABLE)?;
        let (platform, ready) = Stream::open(channel.clone(), Some(&self.token), ticket).await?;
        if !encrypted(&ready) {
            return Err(INVALID);
        }
        send(&dsp.output, ready).await?;
        Ok((dsp, platform))
    }

    async fn attach(&self, id: &str) -> Outcome<()> {
        let (dsp, platform) = timeout(TICKET_LIFETIME, self.pair(id))
            .await
            .map_err(|_| TIMEOUT)??;
        // 两方向不共用等待点。半关闭封装在密文内，遇到外层正常 EOF 时给尾部留出排空时间。
        let up = transfer(dsp.input, platform.output, false);
        let down = transfer(platform.input, dsp.output, true);
        tokio::pin!(up, down);
        tokio::select! {
            result = &mut up => {
                result?;
                timeout(BLOCKED, down).await.map_err(|_| TIMEOUT)?
            }
            result = &mut down => {
                result?;
                timeout(BLOCKED, up).await.map_err(|_| TIMEOUT)?
            }
        }
    }
}

async fn transfer(
    mut input: Streaming<RelayPacket>,
    output: Sender,
    platform: bool,
) -> Outcome<()> {
    while let Some(packet) = input
        .message()
        .await
        .map_err(|status| rpc_error(platform, status.code()))?
    {
        if !encrypted(&packet) {
            return Err(INVALID);
        }
        send(&output, packet).await?;
    }
    Ok(())
}
