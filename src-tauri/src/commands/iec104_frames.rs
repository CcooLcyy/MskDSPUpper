use anyhow::{anyhow, Result};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{hash_map::Entry, HashMap};
use std::time::Duration;
use tauri::{ipc::Channel, State};
use tokio::sync::watch;
use tokio::time::{interval, timeout, MissedTickBehavior};

use crate::grpc::{connection::ConnectionManager, iec104::Iec104Client};
use crate::platform_auth::PlatformAuthManager;
use crate::proto::iec104_proto::FrameEvent;
use crate::state::AppState;

const START_TIMEOUT: Duration = Duration::from_secs(5);
const BATCH_INTERVAL: Duration = Duration::from_millis(100);
const MAX_BATCH: usize = 128;
const MAX_MONITORS: usize = 8;

#[derive(Default)]
pub(crate) struct FrameMonitors(Mutex<HashMap<String, watch::Sender<()>>>);

#[derive(Serialize)]
pub struct FrameRecord {
    conn_name: String,
    timestamp_ms: i64,
    kind: i32,
    apdu: Vec<u8>,
    detail: String,
    dropped_count: u64,
}

impl From<FrameEvent> for FrameRecord {
    fn from(event: FrameEvent) -> Self {
        Self {
            conn_name: event.conn_name,
            timestamp_ms: event.timestamp_ms,
            kind: event.kind,
            apdu: event.apdu,
            detail: event.detail,
            dropped_count: event.dropped_count,
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FrameUpdate {
    Batch { records: Vec<FrameRecord> },
    Ended,
    TargetChanged,
    Unsupported,
    Error { message: String },
}

#[tauri::command]
pub async fn iec104_start_frame_monitor(
    state: State<'_, AppState>,
    monitor_id: String,
    conn_name: String,
    events: Channel<FrameUpdate>,
) -> Result<(), String> {
    if conn_name.trim().is_empty() || monitor_id.is_empty() || monitor_id.len() > 64 {
        return Err("报文监看缺少连接名或有效订阅标识".into());
    }

    let manager = state.conn_manager.clone();
    let mut target_changes = manager.connection_target().changes;
    let snapshot = manager
        .runtime_operation_snapshot()
        .map_err(|_| "设备连接已切换，请重试报文监看".to_string())?;
    let auth = state.platform_auth.clone();
    let monitors = state.iec104_frames.clone();
    let (cancel, mut cancelled) = watch::channel(());

    {
        let mut active = monitors.0.lock();
        if active.len() >= MAX_MONITORS {
            return Err("上位机报文监看已达到订阅上限".into());
        }
        match active.entry(monitor_id.clone()) {
            Entry::Vacant(slot) => {
                slot.insert(cancel);
            }
            Entry::Occupied(_) => return Err("报文监看已存在".into()),
        }
    }

    tauri::async_runtime::spawn(async move {
        let terminal = tokio::select! {
            biased;
            _ = cancelled.changed() => None,
            _ = target_changes.changed() => Some(FrameUpdate::TargetChanged),
            result = forward_frames(&snapshot.connection, &auth, conn_name, &events) => Some(match result {
                Ok(()) => FrameUpdate::Ended,
                Err(error) if error.downcast_ref::<tonic::Status>()
                    .is_some_and(|status| status.code() == tonic::Code::Unimplemented) => FrameUpdate::Unsupported,
                Err(error) => FrameUpdate::Error { message: error.to_string() },
            }),
        };
        if let Some(terminal) = terminal {
            let _ = events.send(terminal);
        }
        monitors.0.lock().remove(&monitor_id);
    });
    Ok(())
}

#[tauri::command]
pub async fn iec104_stop_frame_monitor(
    state: State<'_, AppState>,
    monitor_id: String,
) -> Result<(), String> {
    if let Some(cancel) = state.iec104_frames.0.lock().get(&monitor_id) {
        let _ = cancel.send(());
    }
    Ok(())
}

async fn forward_frames(
    manager: &ConnectionManager,
    auth: &PlatformAuthManager,
    conn_name: String,
    events: &Channel<FrameUpdate>,
) -> Result<()> {
    let (mut stream, first) = timeout(START_TIMEOUT, async {
        let client = Iec104Client::new(manager);
        let mut stream = client.subscribe_frames(conn_name).await?;
        let first = stream.message().await?;
        Ok::<_, anyhow::Error>((stream, first))
    })
    .await
    .map_err(|_| anyhow!("建立 IEC104 报文订阅超时"))??;
    let Some(first) = first else {
        return Ok(());
    };

    let mut records = Vec::with_capacity(MAX_BATCH);
    records.push(first.into());
    let mut flush = interval(BATCH_INTERVAL);
    flush.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut check_auth = interval(Duration::from_secs(1));
    check_auth.set_missed_tick_behavior(MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            biased;
            _ = check_auth.tick() => {
                auth.require_authenticated().map_err(|message| anyhow!(message))?;
            }
            _ = flush.tick() => send_batch(events, &mut records)?,
            // 每个转发周期最多读一批，等待期间由 gRPC 向下位机提供流量反馈。
            frame = stream.message(), if records.len() < MAX_BATCH => match frame {
                Ok(Some(frame)) => records.push(frame.into()),
                result => {
                    send_batch(events, &mut records)?;
                    result?;
                    return Ok(());
                }
            },
        }
    }
}

fn send_batch(events: &Channel<FrameUpdate>, records: &mut Vec<FrameRecord>) -> Result<()> {
    if !records.is_empty() {
        let records = std::mem::replace(records, Vec::with_capacity(MAX_BATCH));
        events
            .send(FrameUpdate::Batch { records })
            .map_err(|error| anyhow!(error.to_string()))?;
    }
    Ok(())
}
