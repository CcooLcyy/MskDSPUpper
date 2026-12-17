//! 仅单响应查询进入这里。读超时撤销本次等待，绝不重放通道里的字节。
use super::{ReadSession, ReadTarget, Receipt};
use crate::remote_access::is_transport_failure;
use anyhow::{anyhow, Result};
use std::{future::Future, sync::atomic::Ordering, time::Duration};
use tokio::time::{timeout_at, Instant};
use tonic::{transport::Channel, Code, Status};

const READ_BUDGET: Duration = Duration::from_secs(30);
const REUSED_WAIT: Duration = Duration::from_secs(8);
// 包含首次 OpenTunnel 的 15 秒预算。
const OPEN_WAIT: Duration = Duration::from_secs(18);

/// 慢链路上的点表和路由可能持续分帧。已经收到正文时按进展延长等待，
/// 不用短的首帧时限打断大响应。增量轮询另有覆盖整轮的原始总时限。
async fn receive<T>(
    response: impl Future<Output = Result<T, Status>>,
    deadline: Instant,
    receipt: Option<&Receipt>,
    started: Instant,
) -> std::result::Result<Result<T, Status>, tokio::time::error::Elapsed> {
    tokio::pin!(response);
    let mut deadline = deadline;
    let mut received = 0;
    let limit = started + Duration::from_secs(120);
    loop {
        match timeout_at(deadline, &mut response).await {
            Ok(result) => return Ok(result),
            Err(elapsed) => {
                let now = Instant::now();
                let bytes = receipt.map_or(0, |stats| stats.bytes.load(Ordering::Relaxed));
                if bytes <= received || now >= limit {
                    return Err(elapsed);
                }
                received = bytes;
                deadline = limit.min(now + OPEN_WAIT);
            }
        }
    }
}

impl ReadSession<'_> {
    pub(super) async fn invoke<Q: Clone, T, F>(
        &self,
        method: &'static str,
        request: Q,
        receipt: Option<&Receipt>,
        call: impl Fn(Channel, Q) -> F,
    ) -> Result<T>
    where
        F: Future<Output = Result<T, Status>>,
    {
        self.ensure_current()?;
        let target = self.channel.lock().clone();
        let mut remote = match target {
            ReadTarget::Direct(channel) => {
                let result = call(channel, request).await;
                self.ensure_current()?;
                return Ok(result?);
            }
            ReadTarget::Remote(channel) => channel,
        };

        let started = Instant::now();
        let deadline = started + READ_BUDGET;
        let module = self.module;
        let generation = self.generation;
        let mut retried = false;
        loop {
            self.ensure_current()?;
            let until = if retried {
                deadline
            } else if remote.has_response.load(Ordering::Relaxed) {
                started + REUSED_WAIT
            } else {
                started + OPEN_WAIT
            };
            let result = receive(
                call(remote.channel.clone(), request.clone()), until, receipt, started,
            ).await;
            self.ensure_current()?;
            let error = match result {
                Ok(Ok(response)) => {
                    remote.has_response.store(true, Ordering::Relaxed);
                    if retried {
                        tracing::info!(module, method, generation, "平台远程读取已恢复");
                    }
                    return Ok(response);
                }
                Ok(Err(status)) => {
                    let code = status.code();
                    let error = anyhow::Error::new(status);
                    if let Some(reason) = remote.rejection() {
                        return Err(anyhow!("{reason}"));
                    }
                    // 模块自身返回的业务状态（包括 UNIMPLEMENTED）继续交给原调用方。
                    let interrupted = remote.closed() && matches!(
                        code, Code::Unavailable | Code::Unknown | Code::Internal | Code::Cancelled
                    );
                    if !interrupted && !is_transport_failure(&error) {
                        return Err(error);
                    }
                    error
                }
                Err(_) => anyhow!("平台远程读取 {module} {method} 超时"),
            };
            self.manager.discard_remote_service(generation, module, &remote).await;
            self.ensure_current()?;
            if retried || Instant::now() >= deadline {
                tracing::warn!(module, method, generation, %error, "平台远程读取未完成");
                let detail = format!("平台远程读取 {module} 失败，请重新读取：{error}");
                return Err(error.context(detail));
            }
            tracing::warn!(module, method, generation, %error, "远程模块读取中断，在原设备上重建通道并重读一次");
            remote = self.manager.remote_service(generation, module).await?;
            self.ensure_current()?;
            // 多步读取（如模板预检、旧设备回退）继续用本次恢复后的通道。
            *self.channel.lock() = ReadTarget::Remote(remote.clone());
            retried = true;
        }
    }
}
