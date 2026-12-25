//! 现场直连先要求本机 DSP 暂停纵密采集。保护跟随真实管理流，远程由隧道端负责。
use super::ManagementError;
use std::{
    future::{poll_fn, Future},
    io,
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    sync::watch,
    task::JoinHandle,
    time::{sleep_until, timeout_at, Instant},
};
use tonic::{transport::Channel, Code};

mod rpc {
    tonic::include_proto!("mskdsp.maintenance.v1");
}

const ENDPOINT: &str = "http://11.22.33.1:17000";
const HOLD: u32 = 30;
const TIMING: Timing = Timing {
    rpc_timeout: Duration::from_secs(11),
    renew: Duration::from_secs(5),
    retry: Duration::from_secs(1),
    // 从发起请求算起，保守扣除传输延迟，另留三秒供本机断开连接。
    window: Duration::from_secs(HOLD as u64 - 3),
};

#[derive(Clone, Copy)]
struct Timing {
    rpc_timeout: Duration,
    renew: Duration,
    retry: Duration,
    window: Duration,
}

fn status_code(status: tonic::Status) -> Code {
    // tonic 0.13 在本地把 HTTP 404、未知压缩格式也映射为 Unimplemented。
    // 这些都不是旧版 DSP 对该 RPC 的明确答复。
    if status.message().starts_with("grpc-status header missing")
        || status.message().starts_with("Content is compressed with ")
    {
        Code::Unknown
    } else {
        status.code()
    }
}

async fn protect(channel: Channel) -> Result<u32, Code> {
    let mut client = rpc::vertical_maintenance_client::VerticalMaintenanceClient::new(channel);
    let mut request = tonic::Request::new(rpc::ProtectRequest {});
    request.set_timeout(TIMING.rpc_timeout);
    client.protect(request).await
        .map(|reply| reply.into_inner().hold_seconds)
        .map_err(status_code)
}

async fn bounded(
    deadline: Instant,
    request: impl Future<Output = Result<u32, Code>>,
) -> Result<u32, Code> {
    // 调度暂停后，请求和超时可能同时就绪；迟到的确认或旧版响应均不能放行。
    match timeout_at(deadline, request).await {
        Ok(response) if Instant::now() < deadline => response,
        _ => Err(Code::DeadlineExceeded),
    }
}

fn failure(code: &'static str, message: &'static str) -> ManagementError {
    tracing::warn!(code, "未能持续确认 DSP 后台采集让行，停止纵密直连");
    ManagementError { tcp_connected: false, step_index: 0, code, message: message.into() }
}

pub(super) async fn before_connect<T>(
    remote: bool,
    handshake: impl Future<Output = T>,
) -> Result<(T, Protection), ManagementError> {
    let mut channel = None;
    before_connect_with(remote, move || {
        let local = channel.get_or_insert_with(|| {
            Channel::from_static(ENDPOINT)
                .connect_timeout(Duration::from_secs(2))
                .connect_lazy()
        });
        protect(local.clone())
    }, TIMING, handshake).await
}

// 只在确认后首次轮询握手，取消等待会直接释放未完成的申请。
async fn before_connect_with<T, R, F>(
    remote: bool,
    mut request: R,
    timing: Timing,
    handshake: impl Future<Output = T>,
) -> Result<(T, Protection), ManagementError>
where
    R: FnMut() -> F + Send + 'static,
    F: Future<Output = Result<u32, Code>> + Send + 'static,
{
    if remote {
        return Ok((handshake.await, Protection(None)));
    }
    let start = Instant::now();
    match bounded(start + timing.rpc_timeout.min(timing.window), request()).await {
        Ok(HOLD) => {}
        Err(Code::Unimplemented) => {
            tracing::warn!("旧版 DSP 不支持采集让行，按原方式直连纵密，无主动维护保护");
            return Ok((handshake.await, Protection(None)));
        }
        Ok(_) => return Err(failure("maintenance_invalid",
            "DSP 返回的采集让行时间无效，请检查下位机版本后重试")),
        Err(Code::ResourceExhausted | Code::FailedPrecondition | Code::Aborted) =>
            return Err(failure("maintenance_busy", "DSP 仍在处理纵密采集，请稍后重试")),
        Err(Code::PermissionDenied | Code::Unauthenticated) =>
            return Err(failure("maintenance_rejected", "DSP 拒绝采集让行，请确认电脑接入 101 口并检查本机网段")),
        _ => return Err(failure("maintenance_unavailable",
            "无法确认纵密采集已让行，请稍后重试。若仍失败，请检查 101 口直连和 DSP 管理服务 11.22.33.1:17000")),
    }
    tracing::info!("DSP 已确认纵密采集让行，开始维护保护");
    let mut until = start + timing.window;
    let (updates, deadline) = watch::channel(until);
    let renewal = tokio::spawn(async move {
        let mut delay = timing.renew;
        loop {
            sleep_until(until.min(Instant::now() + delay)).await;
            let sent = Instant::now();
            if sent >= until || updates.is_closed() {
                break;
            }
            // 已有保护时不需要再次等待后台退出，最多用一个续期间隔，给重试留出时间。
            let reply = bounded(until.min(sent + timing.renew), request()).await;
            if Instant::now() >= until {
                break;
            }
            if reply == Ok(HOLD) {
                until = sent + timing.window;
                if updates.send(until).is_err() {
                    return;
                }
                delay = timing.renew;
            } else {
                if delay == timing.renew {
                    tracing::warn!("纵密采集让行续期未确认，将在原保护有效期内重试");
                }
                delay = timing.retry;
            }
        }
    });
    let mut guard = Protection(Some(Lease { deadline, renewal }));
    let output = tokio::select! {
        biased;
        _ = poll_fn(|cx| guard.poll_expired(cx)) => {
            return Err(failure("maintenance_expired", "DSP 采集让行已失效，请检查 101 口连接后重新登录纵密"));
        }
        result = handshake => result,
    };
    Ok((output, guard))
}

struct Lease {
    deadline: watch::Receiver<Instant>,
    renewal: JoinHandle<()>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.renewal.abort();
        tracing::info!("已停止纵密维护续期，由 DSP 在最后一次保护到期后自动恢复采集");
    }
}

pub(super) struct Protection(Option<Lease>);

impl Protection {
    fn poll_expired(&mut self, cx: &mut Context<'_>) -> Poll<()> {
        let Some(lease) = &mut self.0 else { return Poll::Pending };
        // 空闲工作台一直在等待读取。续期任务结束会主动唤醒该读取；
        // 即使任务因调度延迟尚未退出，过期后也不能再发出任何请求。
        if Instant::now() >= *lease.deadline.borrow() || lease.renewal.is_finished() {
            return Poll::Ready(());
        }
        Pin::new(&mut lease.renewal).poll(cx).map(|_| ())
    }

    pub(super) fn attach<S>(self, stream: S) -> ProtectedStream<S> {
        ProtectedStream { stream: Some(stream), guard: self }
    }
}

pub(super) struct ProtectedStream<S> {
    stream: Option<S>,
    guard: Protection,
}

impl<S: Unpin> ProtectedStream<S> {
    fn checked(&mut self, cx: &mut Context<'_>) -> io::Result<Pin<&mut S>> {
        if self.guard.poll_expired(cx).is_ready() && self.stream.take().is_some() {
            tracing::warn!("纵密维护保护续期中断，已关闭原直连，请重新登录");
        }
        self.stream.as_mut().map(Pin::new).ok_or_else(|| {
            io::Error::new(io::ErrorKind::ConnectionAborted, "纵密维护保护已失效，请重新登录")
        })
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for ProtectedStream<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        self.get_mut().checked(cx)?.poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for ProtectedStream<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        self.get_mut().checked(cx)?.poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.get_mut().checked(cx)?.poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.get_mut().checked(cx)?.poll_shutdown(cx)
    }
}

#[cfg(test)]
#[path = "security_login_maintenance_tests.rs"]
mod tests;
