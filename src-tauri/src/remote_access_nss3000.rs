//! 为已选择的 DSP 提供原版 NSS3000 所需的本机 TCP 入口。
use super::{devices_by_id, tunnel, wait_canceled, PlatformAuthManager, RemoteConnection};
use serde::Serialize;
use std::{
    io::ErrorKind,
    net::{Ipv4Addr, SocketAddrV4},
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{watch, Semaphore},
    task::JoinSet,
    time::{interval, MissedTickBehavior},
};

const LOCAL_ADDR: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 8888);
const REFRESH_INTERVAL: Duration = Duration::from_secs(5);
const MAX_SESSIONS: usize = 4;
const SERVICE: &str = "vertical-security";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum ForwardState {
    Pending,
    Listening,
    Unavailable,
    PortInUse,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Nss3000ForwardStatus {
    state: ForwardState,
    local_addr: String,
    message: Option<&'static str>,
}

impl Nss3000ForwardStatus {
    pub(super) fn pending() -> Self {
        Self {
            state: ForwardState::Pending,
            local_addr: LOCAL_ADDR.to_string(),
            message: None,
        }
    }
}

impl RemoteConnection {
    pub(crate) fn nss3000_forward_status(&self) -> Nss3000ForwardStatus {
        let mut status = self.nss3000_status.borrow().clone();
        if !self.active() {
            status.state = ForwardState::Unavailable;
            status.message = Some("平台远程连接已失效");
        }
        status
    }

    pub(crate) fn start_nss3000_forward(&self, owner: Arc<Semaphore>) {
        self.start_nss3000_forward_on(owner, LOCAL_ADDR);
    }

    pub(super) fn start_nss3000_forward_on(&self, owner: Arc<Semaphore>, address: SocketAddrV4) {
        let forward = Nss3000Forward {
            auth: self.auth.clone(),
            generation: self.generation,
            device_id: self.device.device_id.clone(),
            canceled: self.subscribe(),
            status: self.nss3000_status.clone(),
        };
        tokio::spawn(forward.run(owner, address));
    }
}

struct Nss3000Forward {
    auth: Arc<PlatformAuthManager>,
    generation: u64,
    device_id: String,
    canceled: watch::Receiver<bool>,
    status: watch::Sender<Nss3000ForwardStatus>,
}

impl Nss3000Forward {
    fn report(&self, state: ForwardState, address: String, message: Option<&'static str>) {
        let next = Nss3000ForwardStatus {
            state,
            local_addr: address,
            message,
        };
        self.status.send_if_modified(|status| {
            if *status == next {
                return false;
            }
            tracing::info!(device_id = %self.device_id, local_addr = %next.local_addr, ?state, ?message, "NSS3000 本地转发状态变化");
            *status = next;
            true
        });
    }

    async fn check_device(&self) -> Result<(), &'static str> {
        devices_by_id(&self.auth, &self.device_id)
            .await
            .map_err(|_| "无法读取平台设备状态")?
            .into_iter()
            .find(|device| device.device_id == self.device_id)
            .ok_or("平台未授权访问所选 DSP")?
            .validate_vertical_security()
    }

    async fn run(self, owner: Arc<Semaphore>, address: SocketAddrV4) {
        // 切换 DSP 时等待旧监听和旧字节流释放，避免固定端口争用及错连。
        let _listener_owner = tokio::select! {
            biased;
            _ = wait_canceled(self.canceled.clone()) => return,
            permit = owner.acquire_owned() => match permit {
                Ok(permit) => permit,
                Err(_) => return,
            },
        };
        let mut listener: Option<TcpListener> = None;
        let mut sessions = JoinSet::new();
        let mut refresh = interval(REFRESH_INTERVAL);
        refresh.set_missed_tick_behavior(MissedTickBehavior::Delay);

        loop {
            tokio::select! {
                biased;
                _ = wait_canceled(self.canceled.clone()) => break,
                _ = refresh.tick() => {
                    let available = tokio::select! {
                        biased;
                        _ = wait_canceled(self.canceled.clone()) => break,
                        available = self.check_device() => available,
                    };
                    if !self.auth.remote_generation_valid(self.generation) {
                        break;
                    }
                    if let Err(message) = available {
                        listener = None;
                        sessions.shutdown().await;
                        self.report(ForwardState::Unavailable, address.to_string(), Some(message));
                    } else if listener.is_none() {
                        match TcpListener::bind(address).await {
                            Ok(bound) => {
                                let local_addr = bound.local_addr().unwrap_or(address.into());
                                listener = Some(bound);
                                self.report(ForwardState::Listening, local_addr.to_string(), None);
                            }
                            Err(error) if error.kind() == ErrorKind::AddrInUse => {
                                self.report(ForwardState::PortInUse, address.to_string(), Some("本机 8888 端口已被占用"));
                            }
                            Err(error) => {
                                tracing::warn!(device_id = %self.device_id, %error, "无法监听 NSS3000 本地端口");
                                self.report(ForwardState::Unavailable, address.to_string(), Some("无法监听 NSS3000 本地端口"));
                            }
                        }
                    }
                }
                _ = sessions.join_next(), if !sessions.is_empty() => {},
                accepted = async {
                    match &listener {
                        Some(listener) => listener.accept().await,
                        None => std::future::pending().await,
                    }
                }, if sessions.len() < MAX_SESSIONS => {
                    let Ok((socket, _)) = accepted else {
                        listener = None;
                        self.report(ForwardState::Unavailable, address.to_string(), Some("NSS3000 本地监听已中断"));
                        continue;
                    };
                    let Ok((endpoint, token, generation)) = self.auth.remote_credentials() else {
                        break;
                    };
                    if generation != self.generation {
                        break;
                    }
                    let device_id = self.device_id.clone();
                    sessions.spawn(async move {
                        if let Err(error) = tunnel(socket, &endpoint, &token, &device_id, SERVICE).await {
                            tracing::warn!(%device_id, %error, "NSS3000 转发连接已关闭");
                        }
                    });
                }
            }
        }
        drop(listener);
        sessions.shutdown().await;
        self.report(ForwardState::Unavailable, address.to_string(), Some("平台远程连接已失效"));
    }
}
