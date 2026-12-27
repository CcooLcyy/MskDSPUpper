//! 只读 RPC 的远程恢复、响应压缩、流量计量与旧设备兼容。重读固定在同一设备。
use super::connection::ConnectionManager;
use crate::remote_access::RemoteChannel;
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

#[path = "remote_read.rs"]
mod recovery;

#[path = "point_page.rs"]
mod point_page;
pub(crate) use point_page::{PointPageInfo, PointPageQuery};
pub(super) use point_page::{check_revision, saved_revision};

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

pub(crate) struct ReadSession<'a> {
    manager: &'a ConnectionManager,
    module: &'static str,
    generation: u64,
    direct_addr: Option<String>,
    channel: Arc<Mutex<ReadTarget>>,
}

#[derive(Clone)]
enum ReadTarget {
    Direct(Channel),
    Remote(Arc<RemoteChannel>),
}

fn direct_address(manager: &ConnectionManager, module: &str) -> Option<String> {
    if module == "ModuleManager" {
        Some(manager.manager_addr())
    } else {
        manager.get_module_addr(module)
    }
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
        let mut polling = None;
        let outcome = tokio::time::timeout(budget, async {
            let read = Self::open(manager, module).await?;
            polling = Some((read.generation, read.channel.clone()));
            invoke(read).await
        })
        .await;
        if let Ok(result) = outcome {
            return result;
        }
        // 外层总预算可能先于单次 RPC 到期，淘汰最后等待的实例，避免下一轮继续命中它。
        if let Some((generation, channel)) = polling {
            let current = channel.lock().clone();
            if let ReadTarget::Remote(remote) = current {
                manager.discard_remote_service(generation, module, &remote).await;
            }
        }
        let timeout_seconds = budget.as_secs();
        let transport = if remote { "平台远程" } else { "直连" };
        tracing::warn!(module, operation, remote, timeout_seconds, "增量读取超时");
        anyhow::bail!("{transport}{module} {operation}超时（{timeout_seconds} 秒）")
    }

    pub(super) async fn open(manager: &'a ConnectionManager, module: &'static str) -> Result<Self> {
        let generation = manager.runtime_generation();
        if manager.is_remote() {
            return Self::open_remote(manager, module, generation).await;
        }
        let addr = direct_address(manager, module).ok_or_else(|| {
            anyhow::anyhow!("模块 {module} 地址未知，请先刷新运行信息")
        })?;
        let channel = manager.get_channel(&addr).await?;
        let session = Self {
            manager,
            module,
            generation,
            direct_addr: Some(addr),
            channel: Arc::new(Mutex::new(ReadTarget::Direct(channel))),
        };
        session.ensure_current()?;
        Ok(session)
    }

    /// 只接受已核对设备的远程代次，切换到其他设备或直连时禁止重新选路。
    pub(crate) async fn open_remote(
        manager: &'a ConnectionManager,
        module: &'static str,
        generation: u64,
    ) -> Result<Self> {
        let remote = manager.remote_service(generation, module).await?;
        let session = Self {
            manager,
            module,
            generation,
            direct_addr: None,
            channel: Arc::new(Mutex::new(ReadTarget::Remote(remote))),
        };
        session.ensure_current()?;
        Ok(session)
    }

    fn ensure_current(&self) -> Result<()> {
        ensure!(
            self.manager.read_target_is_current(self.generation, self.module, self.direct_addr.as_deref()),
            "设备连接已切换，请重新读取"
        );
        Ok(())
    }

    // 模板保存校验与后续写入沿用同一个通道，写入本身不带读取元数据。
    pub(super) fn checked_channel(&self) -> Result<Channel> {
        self.ensure_current()?;
        match &*self.channel.lock() {
            ReadTarget::Direct(channel) => Ok(channel.clone()),
            ReadTarget::Remote(remote) => {
                ensure!(!remote.closed(), "远程连接已中断，请重新读取");
                Ok(remote.channel.clone())
            }
        }
    }

    /// 仅用于无副作用的单响应查询，允许同一会话的并发查询复用远程通道。
    pub(crate) async fn read_only<Q: Clone, R, F>(
        &self,
        method: &'static str,
        request: Q,
        call: impl Fn(Channel, Q) -> F,
    ) -> Result<R>
    where
        F: Future<Output = Result<Response<R>, Status>>,
    {
        Ok(self.invoke(method, request, None, call).await?.into_inner())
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

    pub(super) async fn unary<Q: Message + Clone, R: Message, F>(
        &self,
        method: &'static str,
        message: Q,
        invoke: impl Fn(ReadChannel, Request<Q>) -> F,
    ) -> Result<R>
    where
        F: Future<Output = Result<Response<R>, Status>>,
    {
        self.ensure_current()?;
        let request_bytes = message.encoded_len() as u64;
        let start = Instant::now();
        let receipt = Arc::new(Receipt::default());
        let response = self.invoke(method, message, Some(&receipt), |inner, message| {
            let mut request = Request::new(message);
            request.metadata_mut().insert("x-msk-accept-gzip", tonic::metadata::MetadataValue::from_static("1"));
            receipt.bytes.store(0, Ordering::Relaxed);
            receipt.compressed.store(false, Ordering::Relaxed);
            invoke(ReadChannel { inner, receipt: receipt.clone() }, request)
        }).await?.into_inner();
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

/// 仅供主动声明为无副作用的单响应 RPC 使用。不能按方法名前缀自动判断可否重发。
pub(crate) async fn read_only<Q: Clone, R, F>(
    manager: &ConnectionManager,
    module: &'static str,
    method: &'static str,
    request: Q,
    call: impl Fn(Channel, Q) -> F,
) -> Result<R>
where
    F: Future<Output = Result<Response<R>, Status>>,
{
    let session = ReadSession::open(manager, module).await?;
    session.read_only(method, request, call).await
}

macro_rules! read_rpc {
    ($conn:expr, $module:literal, $client:ident, $method:ident, $request:expr $(,)?) => {
        $crate::grpc::read::read_only(
            $conn, $module, stringify!($method), $request,
            |channel, request| async move { $client::new(channel).$method(request).await },
        ).await
    };
}

pub(super) use read_rpc;

#[derive(serde::Serialize)]
pub struct LinkRestoreProgress {
    pub processed: u32,
    pub total: u32,
}

#[derive(serde::Serialize)]
pub struct LinkChanges<T> {
    pub cursor: String,
    pub full: bool,
    pub links: Vec<T>,
    pub removed_conn_ids: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restore_progress: Option<LinkRestoreProgress>,
}

impl<T> LinkChanges<T> {
    pub(crate) fn into_dto<U: From<T>>(self) -> LinkChanges<U> {
        LinkChanges {
            cursor: self.cursor,
            full: self.full,
            links: self.links.into_iter().map(U::from).collect(),
            removed_conn_ids: self.removed_conn_ids,
            restore_progress: self.restore_progress,
        }
    }
}

// 四个服务各有独立的 protobuf 类型，统一只读协商、分页参数和降级行为。
macro_rules! protocol_reads {
    // 仅 RTU 有恢复进度。即使增量没有连接行，也要按本次响应替换进度。
    (@progress modbus_rtu_proto, $response:ident) => {
        $response.restore_progress.map(|progress| $crate::grpc::read::LinkRestoreProgress {
            processed: progress.processed,
            total: progress.total,
        })
    };
    (@progress $proto:ident, $response:ident) => { None };
    ($module:literal, $proto:ident, $client:ident, $table_limit:expr) => {
        pub async fn link_count(&self) -> anyhow::Result<u32> {
            let read = $crate::grpc::read::ReadSession::open(self.conn, $module).await?;
            let response = read.unary("ListLinks", Empty {}, |channel, mut request| async move {
                request.metadata_mut().insert("x-msk-link-count-only", tonic::metadata::MetadataValue::from_static("1"));
                $client::new(channel)
                    .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                    .list_links(request)
                    .await
            }).await?;
            // 旧设备忽略元数据并返回完整列表。恢复中的连接不计入最终统计。
            let progress: Option<$crate::grpc::read::LinkRestoreProgress> =
                $crate::grpc::read::protocol_reads!(@progress $proto, response);
            anyhow::ensure!(progress.is_none(), "{} 正在恢复连接，请稍后重试", $module);
            Ok(response.total_links.unwrap_or(response.links.len() as u32))
        }

        pub async fn list_links(&self) -> anyhow::Result<Vec<LinkInfo>> {
            let read = $crate::grpc::read::ReadSession::open(self.conn, $module).await?;
            let snapshot = Self::read_links(&read).await?;
            // 总览和配置导出只接受完整列表，不能将恢复中的空快照当成零条。
            anyhow::ensure!(snapshot.restore_progress.is_none(), "{} 正在恢复连接，请稍后重试", $module);
            Ok(snapshot.links)
        }

        async fn read_links(
            read: &$crate::grpc::read::ReadSession<'_>,
        ) -> anyhow::Result<$crate::grpc::read::LinkChanges<LinkInfo>> {
            let response = read.unary("ListLinks", Empty {}, |channel, request| async move {
                $client::new(channel)
                    .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                    .list_links(request)
                    .await
            })
            .await?;
            Ok($crate::grpc::read::LinkChanges {
                cursor: String::new(),
                full: true,
                links: response.links,
                removed_conn_ids: Vec::new(),
                restore_progress: $crate::grpc::read::protocol_reads!(@progress $proto, response),
            })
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
                        restore_progress: $crate::grpc::read::protocol_reads!(@progress $proto, response),
                    },
                    None => Self::read_links(&read).await?,
                })
            })
            .await
        }

        pub async fn get_point_table(&self, conn_name: String) -> anyhow::Result<PointTable> {
            self.get_point_table_page(conn_name, None).await
        }

        pub(crate) async fn get_point_table_page(
            &self,
            conn_name: String,
            page: Option<$crate::grpc::read::PointPageQuery>,
        ) -> anyhow::Result<PointTable> {
            let read = $crate::grpc::read::ReadSession::open(self.conn, $module).await?;
            Self::read_point_table(&read, conn_name, page).await
        }

        async fn read_point_table(
            read: &$crate::grpc::read::ReadSession<'_>,
            conn_name: String,
            page: Option<$crate::grpc::read::PointPageQuery>,
        ) -> anyhow::Result<PointTable> {
            let paged = page.is_some();
            if let Some(query) = &page {
                query.validate()?;
            }
            let request = GetPointTableRequest { conn_name, page: page.map(Into::into) };
            let table = read.unary("GetPointTable", request, |channel, request| async move {
                $client::new(channel)
                    .max_decoding_message_size($table_limit)
                    .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                    .get_point_table(request)
                    .await
            })
            .await?;
            if paged && table.page.is_none() {
                tracing::info!(protocol = $module, "旧设备按完整点表返回，保留原始内容供本地筛选");
            }
            Ok(table)
        }
    };
}

pub(super) use protocol_reads;
