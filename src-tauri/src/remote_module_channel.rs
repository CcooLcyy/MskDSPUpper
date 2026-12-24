//! 每个模块通道只对应一条 OpenTunnel。连接结束原因先于本地 EOF 发布，
//! 避免把平台拒绝授权误判为可重试的通用 transport error。
use super::{tunnel_with_ready, wait_canceled, RemoteConnection, FRAME_LIMIT};
use anyhow::{anyhow, ensure, Result};
use hyper_util::rt::TokioIo;
use std::{
    future::{ready, Ready},
    io,
    pin::Pin,
    sync::{atomic::AtomicBool, Arc, OnceLock},
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, DuplexStream, ReadBuf},
    sync::oneshot,
};
use tonic::{
    codegen::{http::Uri, Service},
    transport::{Channel, Endpoint},
    Code,
};

/// 订阅可比初始化它的 Channel 活得更久。仅在 HTTP/2 真正释放 IO 时收回并发名额。
struct ModuleStream {
    stream: DuplexStream,
    _lifetime: oneshot::Sender<()>,
}

impl AsyncRead for ModuleStream {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl AsyncWrite for ModuleStream {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}

/// 仅交付一次内存流。新隧道必须由连接管理器按原目标重新获取，
/// 不允许 tonic 在旧句柄上自行更换会话。
struct ModuleConnector {
    stream: Option<ModuleStream>,
}

impl Service<Uri> for ModuleConnector {
    type Response = TokioIo<ModuleStream>;
    type Error = io::Error;
    type Future = Ready<io::Result<Self::Response>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, _: Uri) -> Self::Future {
        ready(self.stream.take().map(TokioIo::new).ok_or_else(|| {
            io::Error::new(io::ErrorKind::ConnectionReset, "原平台模块隧道已结束")
        }))
    }
}

struct Rejection {
    code: Option<Code>,
    reason: String,
}

pub(crate) struct RemoteChannel {
    pub channel: Channel,
    pub has_response: AtomicBool,
    // 未写入表示转发中，None 表示普通断流。长订阅需要区分撤权和暂时离线。
    end: Arc<OnceLock<Option<Rejection>>>,
}

impl RemoteChannel {
    pub(crate) fn closed(&self) -> bool {
        self.end.get().is_some()
    }

    pub(crate) fn rejection(&self) -> Option<&str> {
        self.end.get()?.as_ref().map(|r| r.reason.as_str())
    }

    pub(crate) fn rejection_code(&self) -> Option<Code> {
        self.end.get()?.as_ref()?.code
    }

    #[cfg(test)]
    pub(crate) fn test_channel(channel: Channel) -> Arc<Self> {
        Arc::new(Self { channel, has_response: AtomicBool::new(false), end: Default::default() })
    }
}

impl RemoteConnection {
    /// 建立通道时不在共享缓存锁内等待网络。所有克隆共同使用一次转发和一个并发名额。
    pub(crate) fn module_channel(&self, service: &str) -> Result<Arc<RemoteChannel>> {
        self.validate_service(service)?;
        let (_, token, generation) = self.auth.remote_credentials().map_err(|e| anyhow!(e))?;
        ensure!(generation == self.generation, "平台登录已切换");
        let slots = self.slots.clone();
        let (stream, mut peer) = tokio::io::duplex(FRAME_LIMIT * 2);
        let (lifetime, released) = oneshot::channel();
        let channel = Endpoint::from_static("http://localhost")
            .connect_with_connector_lazy(ModuleConnector {
                stream: Some(ModuleStream { stream, _lifetime: lifetime }),
            });
        let end = Arc::new(OnceLock::new());
        let result = Arc::new(RemoteChannel {
            channel,
            has_response: AtomicBool::new(false),
            end: end.clone(),
        });
        let endpoint = self.endpoint.clone();
        let device_id = self.device.device_id.clone();
        let service = service.to_string();
        let canceled = self.subscribe();
        tokio::spawn(async move {
            let (ready_tx, mut ready_rx) = oneshot::channel();
            let forward = async {
                // 等待旧通道的 IO 释放名额，不在缓存锁里等待，也不抢占并发写入和订阅。
                let _permit = tokio::time::timeout(Duration::from_secs(2), slots.acquire_owned())
                    .await
                    .map_err(|_| anyhow!("远程隧道已达并发上限，请稍后重新读取"))??;
                tunnel_with_ready(&mut peer, &endpoint, &token, &device_id, &service, Some(ready_tx)).await
            };
            let outcome = tokio::select! {
                biased;
                _ = wait_canceled(canceled) => {
                    let _ = end.set(Some(Rejection {
                        code: None,
                        reason: "远程设备或平台登录已切换".into(),
                    }));
                    return;
                }
                _ = released => {
                    let _ = end.set(None);
                    return;
                }
                outcome = forward => outcome,
            };
            let rejection = match outcome {
                Ok(_) => None,
                Err(error) => {
                    tracing::warn!(device_id, service, %error, "远程隧道已关闭");
                    let status = error.downcast_ref::<tonic::Status>();
                    // 就绪前的设备离线、服务未开放等由平台明确返回，不能当成已建立的隧道断流。
                    let interrupted = ready_rx.try_recv().is_ok() && status.is_some_and(|s| {
                        matches!(s.code(), Code::Cancelled | Code::Unavailable | Code::DeadlineExceeded)
                    });
                    if interrupted
                        || super::is_transport_failure(&error)
                        || error.to_string() == "等待远程服务超时"
                    {
                        None
                    } else {
                        Some(Rejection {
                            code: status.map(tonic::Status::code),
                            reason: match status {
                                Some(s) => format!("平台远程隧道失败：{}", s.message()),
                                None => format!("平台远程隧道失败：{error}"),
                            },
                        })
                    }
                }
            };
            let _ = end.set(rejection);
            drop(peer);
        });
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn one_tunnel_per_connector_survives_until_its_io_is_released() {
        let (stream, _peer) = tokio::io::duplex(16);
        let (lifetime, mut released) = oneshot::channel();
        let mut connector = ModuleConnector {
            stream: Some(ModuleStream { stream, _lifetime: lifetime }),
        };
        let io = connector.call(Uri::default()).await.unwrap();
        assert!(connector.call(Uri::default()).await.is_err());
        drop(connector);
        assert!(matches!(released.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        drop(io);
        assert!(released.await.is_err());
    }
}
