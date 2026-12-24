use crate::proto::iec104_proto::{FrameEvent, FrameEventKind, SubscribeAllFramesRequest};
use anyhow::{ensure, Result};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};

const HISTORY_LIMIT: usize = 100_000;
const PAGE_SIZE: usize = 1000;

// 链路的本机行号独立于全设备采集序号，跨链路交错时仍能直接定位下标。
#[derive(Clone, Serialize)]
pub(super) struct FrameRecord {
    pub id: u64,
    pub timestamp_ms: i64,
    pub kind: i32,
    pub apdu: Vec<u8>,
    pub detail: String,
    pub dropped_count: u64,
}

#[derive(Serialize)]
pub struct FramePage {
    pub(super) epoch: u64,
    pub(super) status: &'static str,
    pub(super) message: String,
    pub(super) records: Vec<FrameRecord>,
    pub(super) oldest_id: u64,
    pub(super) latest_id: u64,
    pub(super) total: usize,
    pub(super) dropped: u64,
    pub(super) stream_dropped: u64,
    pub(super) stream_gap: String,
    pub(super) stream_gap_ms: i64,
    pub(super) interrupted: bool,
}

#[derive(Default)]
struct LinkHistory {
    rows: VecDeque<FrameRecord>,
    dropped: u64,
}

impl LinkHistory {
    fn push(&mut self, event: FrameEvent) {
        let id = self.rows.back().map_or(1, |last| last.id + 1);
        if self.rows.len() == HISTORY_LIMIT {
            self.rows.pop_front();
        }
        self.dropped = self.dropped.saturating_add(event.dropped_count);
        self.rows.push_back(FrameRecord {
            id,
            timestamp_ms: event.timestamp_ms,
            kind: event.kind,
            apdu: event.apdu,
            detail: event.detail,
            dropped_count: event.dropped_count,
        });
    }
}

#[derive(Hash, PartialEq, Eq)]
enum Link {
    Id(u32),
    Name(String),
}

impl Link {
    fn key(id: u32, name: &str) -> Self {
        if id == 0 { Self::Name(name.to_owned()) } else { Self::Id(id) }
    }
}

pub(super) struct History {
    pub cursor: SubscribeAllFramesRequest,
    links: HashMap<Link, LinkHistory>,
    status: &'static str,
    message: String,
    stream_dropped: u64,
    stream_gap: String,
    stream_gap_ms: i64,
    interrupted: bool,
}

impl Default for History {
    fn default() -> Self {
        Self {
            cursor: SubscribeAllFramesRequest::default(),
            links: HashMap::new(),
            status: "waiting",
            message: "等待设备上的 IEC104 模块就绪".into(),
            stream_dropped: 0,
            stream_gap: String::new(),
            stream_gap_ms: 0,
            interrupted: false,
        }
    }
}

impl History {
    pub fn set_status(&mut self, status: &'static str, message: impl Into<String>) {
        self.status = status;
        self.message = message.into();
    }

    pub fn begin(&mut self, ready: FrameEvent) -> Result<()> {
        ensure!(ready.kind() == FrameEventKind::Ready && !ready.capture_id.is_empty(),
            "下位机未返回有效的监看就绪标识");
        if ready.capture_id == self.cursor.capture_id {
            ensure!(ready.sequence == self.cursor.after_sequence, "下位机返回的续传位置不一致");
        } else if !self.cursor.capture_id.is_empty() {
            // 原实例可能已销毁，无法推知缺失数量。保留本次联机中已经收到的记录。
            self.interrupted = true;
            tracing::warn!("IEC104 监看采集实例已变化，历史报文可能不连续");
        }
        self.cursor.capture_id = ready.capture_id;
        self.cursor.after_sequence = ready.sequence;
        self.set_status("ready", "");
        Ok(())
    }

    pub fn accept(&mut self, event: FrameEvent) -> Result<()> {
        ensure!(!self.cursor.capture_id.is_empty()
            && (event.capture_id.is_empty() || event.capture_id == self.cursor.capture_id),
            "IEC104 报文的采集实例不匹配");
        if event.kind() == FrameEventKind::Heartbeat {
            ensure!(event.sequence == 0, "监看保活事件不应占用采集序号");
            return Ok(());
        }
        ensure!(event.sequence != 0 && event.kind() != FrameEventKind::Ready,
            "IEC104 报文的采集序号或事件类型无效");
        let sequence = event.sequence;
        if sequence <= self.cursor.after_sequence {
            return Ok(());
        }
        let advance = sequence - self.cursor.after_sequence;
        let gap = event.kind() == FrameEventKind::Dropped;
        // 未声明的跳号优先请求重放。只有明确的缺口事件才能跳过尚未保存的序号。
        let expected = if gap { event.dropped_count } else { 1 };
        ensure!(advance == expected, "IEC104 报文序号不连续，正在请求补传");
        if gap && event.conn_name.is_empty() && event.conn_id == 0 {
            self.stream_dropped = self.stream_dropped.saturating_add(event.dropped_count);
            let first = self.cursor.after_sequence + 1;
            self.stream_gap = format!("{}，采集序号 {first}–{sequence}", event.detail);
            self.stream_gap_ms = event.timestamp_ms;
            tracing::warn!(first, sequence, count = event.dropped_count, "IEC104 全连接监看出现缺口");
        } else {
            ensure!(!event.conn_name.is_empty(), "IEC104 报文缺少所属连接");
            self.append(event);
        }
        self.cursor.after_sequence = sequence;
        Ok(())
    }

    pub fn append(&mut self, event: FrameEvent) {
        let link = Link::key(event.conn_id, &event.conn_name);
        self.links.entry(link).or_default().push(event);
    }

    pub fn page(&self, id: u32, name: &str, after: Option<u64>, before: Option<u64>) -> FramePage {
        let link = self.links.get(&Link::key(id, name));
        let mut page = FramePage {
            epoch: 0,
            status: self.status,
            message: self.message.clone(),
            records: Vec::new(),
            oldest_id: 0,
            latest_id: 0,
            total: 0,
            dropped: 0,
            stream_dropped: self.stream_dropped,
            stream_gap: self.stream_gap.clone(),
            stream_gap_ms: self.stream_gap_ms,
            interrupted: self.interrupted,
        };
        let Some(link) = link else { return page };
        let rows = &link.rows;
        let Some(oldest) = rows.front() else { return page };
        page.total = rows.len();
        page.oldest_id = oldest.id;
        page.latest_id = oldest.id + rows.len() as u64 - 1;
        page.dropped = link.dropped;
        let range = if let Some(end) = before {
            let end = end.saturating_sub(oldest.id).min(rows.len() as u64) as usize;
            end.saturating_sub(PAGE_SIZE)..end
        } else if let Some(last) = after.filter(|v| (oldest.id - 1..=page.latest_id).contains(v)) {
            let start = (last - (oldest.id - 1)) as usize;
            start..rows.len().min(start + PAGE_SIZE)
        } else {
            // 首次打开、切换设备或页面游标已被循环覆盖，重新定位到最新一页。
            rows.len().saturating_sub(PAGE_SIZE)..rows.len()
        };
        page.records = rows.range(range).cloned().collect();
        page
    }
}
