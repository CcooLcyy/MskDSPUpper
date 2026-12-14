//! 只读 RPC 的响应压缩、流量计量与旧设备兼容。所有重读固定在同一设备通道。
use super::connection::ConnectionManager;
use anyhow::{ensure, Result};
use http_body_util::BodyExt;
use parking_lot::Mutex;
use prost::Message;
use std::{
    collections::HashMap,
    future::Future,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tonic::{
    body::Body,
    codegen::{http, BoxFuture, Service},
    transport::Channel,
    Request, Response, Status,
};

#[cfg(test)]
#[path = "read_tests.rs"]
mod tests;

#[derive(Clone, Copy, Default)]
struct Totals {
    calls: u64,
    request_bytes: u64,
    response_bytes: u64,
    received_bytes: u64,
    compressed: u64,
    elapsed_us: u64,
}

#[derive(Default)]
struct Entry {
    generation: u64,
    direct_addr: Option<String>,
    unsupported: bool,
    totals: Totals,
    last_log: Option<Instant>,
}

// 键来自编译期固定的模块名与方法名，切换设备时替换旧代次，避免随轮询次数增长。
#[derive(Default)]
pub(super) struct ReadState {
    entries: Mutex<HashMap<(&'static str, &'static str), Entry>>,
}

#[derive(Default)]
struct Receipt {
    bytes: AtomicU64,
    compressed: AtomicBool,
}

// 在 tonic 解压前统计单响应的 gRPC 数据帧，包括消息前缀，不复制正文。
pub(super) struct ReadChannel {
    inner: Channel,
    receipt: Arc<Receipt>,
}

impl Service<http::Request<Body>> for ReadChannel {
    type Response = http::Response<Body>;
    type Error = tonic::transport::Error;
    type Future = BoxFuture<Self::Response, Self::Error>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, request: http::Request<Body>) -> Self::Future {
        let receipt = self.receipt.clone();
        let response = self.inner.call(request);
        Box::pin(async move {
            Ok(response.await?.map(|body| {
                Body::new(body.map_frame(move |frame| {
                    if let Some(data) = frame.data_ref() {
                        let before = receipt.bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
                        if before == 0 && data.first() == Some(&1) {
                            receipt.compressed.store(true, Ordering::Relaxed);
                        }
                    }
                    frame
                }))
            }))
        })
    }
}

pub(super) struct ReadSession<'a> {
    manager: &'a ConnectionManager,
    module: &'static str,
    generation: u64,
    direct_addr: Option<String>,
    channel: Channel,
}

fn poll_budget(remote: bool) -> Duration {
    // 平台打开隧道本身最多等待 15 秒，预留剩余时间供实际读取。
    Duration::from_secs(if remote { 30 } else { 5 })
}

impl<'a> ReadSession<'a> {
    // 仅限两类轮询入口。建连、游标重置和旧接口回退都计入同一轮的总时限。
    pub(super) async fn poll<T, F>(
        manager: &'a ConnectionManager,
        module: &'static str,
        operation: &'static str,
        invoke: impl FnOnce(Self) -> F,
    ) -> Result<T>
    where
        F: Future<Output = Result<T>>,
    {
        let remote = manager.is_remote();
        let budget = poll_budget(remote);
        tokio::time::timeout(budget, async {
            let read = Self::open(manager, module).await?;
            invoke(read).await
        })
        .await
        .map_err(|_| {
            let timeout_seconds = budget.as_secs();
            let transport = if remote { "平台远程" } else { "直连" };
            tracing::warn!(module, operation, remote, timeout_seconds, "增量读取超时");
            anyhow::anyhow!("{transport}{module} {operation}超时（{timeout_seconds} 秒）")
        })?
    }

    pub(super) async fn open(manager: &'a ConnectionManager, module: &'static str) -> Result<Self> {
        let generation = manager.runtime_generation();
        let direct_addr = if manager.is_remote() { None } else { manager.get_module_addr(module) };
        let channel = manager.module_channel(module).await?;
        let session = Self {
            manager,
            module,
            generation,
            direct_addr,
            channel,
        };
        session.ensure_current()?;
        Ok(session)
    }

    fn ensure_current(&self) -> Result<()> {
        ensure!(
            self.generation == self.manager.runtime_generation()
                && self.direct_addr.as_ref().is_none_or(|addr| {
                    self.manager.get_module_addr(self.module).as_ref() == Some(addr)
                }),
            "设备连接已切换，请重新读取"
        );
        Ok(())
    }

    // 模板保存校验与后续写入沿用同一个通道，写入本身不带读取元数据。
    pub(super) fn checked_channel(&self) -> Result<Channel> {
        self.ensure_current()?;
        Ok(self.channel.clone())
    }

    fn entry<T>(&self, method: &'static str, f: impl FnOnce(&mut Entry) -> T) -> Result<T> {
        let mut entries = self.manager.read_state.entries.lock();
        self.ensure_current()?;
        let entry = entries.entry((self.module, method)).or_default();
        if entry.generation != self.generation || entry.direct_addr != self.direct_addr {
            *entry = Entry {
                generation: self.generation,
                direct_addr: self.direct_addr.clone(),
                ..Default::default()
            };
        }
        Ok(f(entry))
    }

    // 仅增量接口走此分支，其他 gRPC 错误不得触发隐式重试。
    pub(super) async fn incremental<T>(
        &self,
        method: &'static str,
        read: impl Future<Output = Result<T>>,
    ) -> Result<Option<T>> {
        if self.entry(method, |entry| entry.unsupported)? {
            return Ok(None);
        }
        match read.await {
            Ok(response) => Ok(Some(response)),
            Err(error) if error.downcast_ref::<Status>()
                .is_some_and(|s| s.code() == tonic::Code::Unimplemented) =>
            {
                if !self.entry(method, |entry| std::mem::replace(&mut entry.unsupported, true))? {
                    tracing::info!(
                        module = self.module, method, generation = self.generation,
                        "下位机不支持增量读取，本次连接改用快照"
                    );
                }
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub(super) async fn unary<Q: Message, R: Message, F>(
        &self,
        method: &'static str,
        message: Q,
        invoke: impl FnOnce(ReadChannel, Request<Q>) -> F,
    ) -> Result<R>
    where
        F: Future<Output = Result<Response<R>, Status>>,
    {
        self.ensure_current()?;
        let request_bytes = message.encoded_len() as u64;
        let mut request = Request::new(message);
        request.metadata_mut().insert("x-msk-accept-gzip", "1".parse()?);
        let receipt = Arc::new(Receipt::default());
        let channel = ReadChannel {
            inner: self.channel.clone(),
            receipt: receipt.clone(),
        };
        let start = Instant::now();
        let response = invoke(channel, request).await?.into_inner();
        let elapsed_us = start.elapsed().as_micros() as u64;
        let response_bytes = response.encoded_len() as u64;
        let summary = self.entry(method, |entry| {
            let totals = &mut entry.totals;
            totals.calls += 1;
            totals.request_bytes += request_bytes;
            totals.response_bytes += response_bytes;
            totals.received_bytes += receipt.bytes.load(Ordering::Relaxed);
            totals.compressed += receipt.compressed.load(Ordering::Relaxed) as u64;
            totals.elapsed_us += elapsed_us;
            if entry.last_log.is_some_and(|t| t.elapsed() < Duration::from_secs(30)) {
                return None;
            }
            entry.last_log = Some(Instant::now());
            Some(*totals)
        })?;
        if let Some(totals) = summary {
            tracing::info!(
                module = self.module, method, generation = self.generation,
                remote = self.manager.is_remote(), calls = totals.calls,
                request_proto_bytes = totals.request_bytes, response_proto_bytes = totals.response_bytes,
                received_grpc_bytes = totals.received_bytes, compressed_responses = totals.compressed,
                rpc_elapsed_us = totals.elapsed_us, "模块读取累计传输统计"
            );
        }
        Ok(response)
    }
}

#[derive(serde::Serialize)]
pub struct LinkChanges<T> {
    pub cursor: String,
    pub full: bool,
    pub links: Vec<T>,
    pub removed_conn_ids: Vec<u32>,
}

impl<T> LinkChanges<T> {
    pub(crate) fn into_dto<U: From<T>>(self) -> LinkChanges<U> {
        LinkChanges {
            cursor: self.cursor,
            full: self.full,
            links: self.links.into_iter().map(U::from).collect(),
            removed_conn_ids: self.removed_conn_ids,
        }
    }
}

// 四个服务各有独立的 protobuf 类型，统一只读协商与降级行为，保留原点表大小限制。
macro_rules! protocol_reads {
    ($module:literal, $proto:ident, $client:ident, $table_limit:expr) => {
        pub async fn list_links(&self) -> anyhow::Result<Vec<LinkInfo>> {
            let read = $crate::grpc::read::ReadSession::open(self.conn, $module).await?;
            Self::read_links(&read).await
        }

        async fn read_links(
            read: &$crate::grpc::read::ReadSession<'_>,
        ) -> anyhow::Result<Vec<LinkInfo>> {
            let response = read.unary("ListLinks", Empty {}, |channel, request| async move {
                $client::new(channel)
                    .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                    .list_links(request)
                    .await
            })
            .await?;
            Ok(response.links)
        }

        pub(crate) async fn list_link_changes(
            &self,
            cursor: String,
        ) -> anyhow::Result<$crate::grpc::read::LinkChanges<LinkInfo>> {
            use $crate::grpc::read::{LinkChanges, ReadSession};
            use $crate::proto::$proto::ListLinkChangesRequest;
            ReadSession::poll(self.conn, $module, "读取连接列表", |read| async move {
                let request = ListLinkChangesRequest { cursor };
                let changes = read.unary("ListLinkChanges", request, |channel, request| async move {
                    $client::new(channel)
                        .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                        .list_link_changes(request)
                        .await
                });
                Ok(match read.incremental("ListLinkChanges", changes).await? {
                    Some(response) => LinkChanges {
                        cursor: response.cursor,
                        full: response.full,
                        links: response.links,
                        removed_conn_ids: response.removed_conn_ids,
                    },
                    None => LinkChanges {
                        cursor: String::new(),
                        full: true,
                        links: Self::read_links(&read).await?,
                        removed_conn_ids: Vec::new(),
                    },
                })
            })
            .await
        }

        pub async fn get_point_table(&self, conn_name: String) -> anyhow::Result<PointTable> {
            let read = $crate::grpc::read::ReadSession::open(self.conn, $module).await?;
            Self::read_point_table(&read, conn_name).await
        }

        async fn read_point_table(
            read: &$crate::grpc::read::ReadSession<'_>,
            conn_name: String,
        ) -> anyhow::Result<PointTable> {
            let request = GetPointTableRequest { conn_name };
            read.unary("GetPointTable", request, |channel, request| async move {
                $client::new(channel)
                    .max_decoding_message_size($table_limit)
                    .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                    .get_point_table(request)
                    .await
            })
            .await
        }
    };
}

pub(super) use protocol_reads;
