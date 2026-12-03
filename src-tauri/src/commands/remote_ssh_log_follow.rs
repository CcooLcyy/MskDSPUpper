use super::{ssh_files, HostVerifier};
use crate::commands::lower_update::shell_quote;
use russh::{
    client::{Handle, Msg},
    ChannelMsg,
};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    str,
    sync::Weak,
    time::Duration,
};
use tauri::ipc::Channel;
use tokio::{
    sync::{oneshot, watch},
    time::{interval, sleep, timeout, Instant, MissedTickBehavior},
};

const INITIAL_BYTES: usize = 128 * 1024;
const BATCH_BYTES: usize = 128 * 1024;
const BATCH_INTERVAL: Duration = Duration::from_millis(100);
const CHANNEL_TIMEOUT: Duration = Duration::from_secs(10);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
const DIAGNOSTIC_BYTES: usize = 1024;
const MAX_ACTIVE: usize = 4;
const RECENT_STOPS: usize = 64;
const FULL_HEADER: &[u8] = b"mskdsp-log:full";
const TRUNCATED_HEADER: &[u8] = b"mskdsp-log:truncated";

// 保持 SSH 输入打开，让监视进程在收到 EOF（包括断线）时结束 tail。
// 多读的一个字节用于判断预览起点是否恰好落在行首，不会显示给用户。
const FOLLOW_SCRIPT: &str = r#"
set -e
source=$1
limit=$2
if ! test -f "$source" || test -L "$source" || ! test -r "$source"; then
    printf '%s\n' '日志路径不存在、不可读取或不是普通文件' >&2
    exit 1
fi
if ! command -v tail >/dev/null; then
    printf '%s\n' '设备缺少 tail 命令' >&2
    exit 1
fi
size=$(stat -Lc %s -- "$source")
if [ "$size" -gt "$limit" ]; then
    limit=$((limit + 1))
    printf 'mskdsp-log:truncated\n'
else
    printf 'mskdsp-log:full\n'
fi

tail_pid=
watch_pid=
trap 'if [ -n "$watch_pid" ]; then kill "$watch_pid" 2>/dev/null || :; fi
      if [ -n "$tail_pid" ]; then kill "$tail_pid" 2>/dev/null || :; fi
      wait || :' EXIT
trap 'exit 1' HUP INT TERM
exec 3<&0
LC_ALL=C tail -c "$limit" -F -- "$source" &
tail_pid=$!
(
    IFS= read -r ignored <&3 || :
    kill "$tail_pid" 2>/dev/null || :
) &
watch_pid=$!
exec 3<&-
status=0
wait "$tail_pid" || status=$?
tail_pid=
exit "$status"
"#;

type SshConnection = Option<Weak<Handle<HostVerifier>>>;
pub(super) type ConnectionPublisher = watch::Sender<SshConnection>;
type SshChannel = russh::Channel<Msg>;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LogFollowEvent {
    Started,
    Data { text: String },
    Status { message: String },
}

pub(super) fn validate_path(path: &str) -> Result<(), String> {
    ssh_files::validate_remote_path(path).map_err(|error| error.message)?;
    if !path.to_ascii_lowercase().ends_with(".log") {
        return Err("只有 .log 文件支持实时跟随".into());
    }
    Ok(())
}

pub(super) fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 128 {
        return Err("日志跟随请求编号无效".into());
    }
    Ok(())
}

pub(super) struct Session {
    connection: watch::Receiver<SshConnection>,
    active: HashMap<String, oneshot::Sender<()>>,
    stopped: VecDeque<String>,
}

impl Session {
    pub(super) fn new() -> (Self, ConnectionPublisher) {
        let (publisher, connection) = watch::channel(None);
        let session = Self { connection, active: HashMap::new(), stopped: VecDeque::new() };
        (session, publisher)
    }

    pub(super) fn start(&mut self, id: &str) -> Result<Option<Request>, String> {
        if self.stopped.iter().any(|stopped| stopped == id) {
            return Ok(None);
        }
        if self.active.contains_key(id) {
            return Err("日志跟随请求已启动".into());
        }
        if self.active.len() >= MAX_ACTIVE {
            return Err("同时跟随的日志过多，请关闭其他预览后重试".into());
        }
        let (cancel, canceled) = oneshot::channel();
        self.active.insert(id.into(), cancel);
        Ok(Some(Request { connection: self.connection.clone(), canceled }))
    }

    pub(super) fn stop(&mut self, id: String) {
        self.active.remove(&id);
        // 两个 IPC 请求可能以任意顺序到达，按编号保留最近的取消请求。
        if !self.stopped.contains(&id) {
            if self.stopped.len() == RECENT_STOPS {
                self.stopped.pop_front();
            }
            self.stopped.push_back(id);
        }
    }

    pub(super) fn finish(&mut self, id: &str) {
        self.active.remove(id);
    }
}

pub(super) struct Request {
    connection: watch::Receiver<SshConnection>,
    canceled: oneshot::Receiver<()>,
}

impl Request {
    pub(super) async fn run(
        mut self,
        path: String,
        events: Channel<LogFollowEvent>,
        reply: &mut oneshot::Sender<Result<(), String>>,
    ) -> Result<(), String> {
        let ssh = tokio::select! {
            biased;
            _ = &mut self.canceled => return Ok(()),
            _ = reply.closed() => return Ok(()),
            result = self.connection.wait_for(Option::is_some) => result
                .ok().and_then(|connection| connection.as_ref().and_then(Weak::upgrade))
                .ok_or("SSH 会话已关闭")?,
        };
        // 打开通道期间也可能关闭预览。等待通道打开后再关闭它，避免遗留 SSH 通道。
        let mut channel = timeout(CHANNEL_TIMEOUT, ssh.channel_open_session())
            .await
            .map_err(|_| "打开日志跟随通道超时")?
            .map_err(|_| "设备无法打开日志跟随通道")?;
        drop(ssh);

        let result = tokio::select! {
            biased;
            _ = &mut self.canceled => Ok(()),
            _ = reply.closed() => Ok(()),
            _ = self.connection.changed() => Err("SSH 会话已关闭".into()),
            result = stream_log(&mut channel, &path, events) => result,
        };
        // 通过 EOF 触发远端退出，在服务端关闭前继续消费已发出的数据。
        let _ = timeout(CLOSE_TIMEOUT, async {
            channel.eof().await?;
            while !matches!(channel.wait().await, Some(ChannelMsg::Close) | None) {}
            Ok::<(), russh::Error>(())
        })
        .await;
        let _ = timeout(Duration::from_secs(1), channel.close()).await;
        result
    }
}

async fn stream_log(
    channel: &mut SshChannel,
    path: &str,
    events: Channel<LogFollowEvent>,
) -> Result<(), String> {
    let command = format!(
        "sh -c {} mskdsp-log-follow {} {INITIAL_BYTES}",
        shell_quote(FOLLOW_SCRIPT),
        shell_quote(path),
    );
    timeout(CHANNEL_TIMEOUT, channel.exec(true, command))
        .await
        .map_err(|_| "发送日志跟随请求超时")?
        .map_err(|_| "无法发送日志跟随请求")?;

    let startup_deadline = sleep(CHANNEL_TIMEOUT);
    let close_deadline = sleep(CLOSE_TIMEOUT);
    tokio::pin!(startup_deadline, close_deadline);
    let mut batch = interval(BATCH_INTERVAL);
    batch.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut header = Vec::new();
    let mut decoder = None;
    let mut text = String::new();
    let mut diagnostic = Vec::new();
    let mut diagnostic_pending = false;
    let mut exit_status = None;
    let mut signaled = false;
    let mut eof = false;
    loop {
        let message = tokio::select! {
            biased;
            _ = &mut close_deadline, if eof => break,
            _ = &mut startup_deadline, if decoder.is_none() => return Err("等待设备启动日志跟随超时".into()),
            _ = batch.tick() => {
                send_text(&events, &mut text)?;
                if decoder.is_some() && diagnostic_pending {
                    if let Some(message) = diagnostic_text(&diagnostic) {
                        send_event(&events, LogFollowEvent::Status { message })?;
                    }
                    diagnostic_pending = false;
                }
                continue;
            }
            // 悬挂已填满的批次，等下一个发送周期再继续读取。
            message = channel.wait(), if text.len() < BATCH_BYTES => message,
        };
        match message {
            Some(ChannelMsg::Data { data }) => {
                let mut bytes = &data[..];
                if decoder.is_none() {
                    let Some(truncated) = read_header(&mut header, &mut bytes)? else {
                        continue;
                    };
                    decoder = Some(LogDecoder::new(truncated));
                    send_event(&events, LogFollowEvent::Started)?;
                }
                if let Some(decoder) = &mut decoder {
                    decoder.push(bytes, &mut text)?;
                }
            }
            Some(ChannelMsg::ExtendedData { data, .. }) => {
                if !diagnostic_pending {
                    diagnostic.clear();
                }
                let length = data.len().min(DIAGNOSTIC_BYTES - diagnostic.len());
                diagnostic.extend_from_slice(&data[..length]);
                diagnostic_pending = true;
            }
            Some(ChannelMsg::Failure) => return Err("设备拒绝启动日志跟随".into()),
            Some(ChannelMsg::ExitStatus { exit_status: status }) => exit_status = Some(status),
            Some(ChannelMsg::ExitSignal { .. }) => signaled = true,
            Some(ChannelMsg::Eof) => {
                eof = true;
                close_deadline.as_mut().reset(Instant::now() + CLOSE_TIMEOUT);
            }
            Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }

    send_text(&events, &mut text)?;
    if signaled || exit_status.is_some_and(|status| status != 0) || decoder.is_none() || diagnostic_pending {
        if let Some(message) = diagnostic_text(&diagnostic) {
            return Err(format!("设备日志跟随失败：{message}"));
        }
    }
    Err(if decoder.is_some() { "设备日志跟随已结束" } else { "设备未能启动日志跟随" }.into())
}

fn diagnostic_text(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn send_event(events: &Channel<LogFollowEvent>, event: LogFollowEvent) -> Result<(), String> {
    events.send(event).map_err(|_| "日志预览已关闭".into())
}

fn send_text(events: &Channel<LogFollowEvent>, text: &mut String) -> Result<(), String> {
    if !text.is_empty() {
        send_event(events, LogFollowEvent::Data { text: std::mem::take(text) })?;
    }
    Ok(())
}

fn read_header(header: &mut Vec<u8>, bytes: &mut &[u8]) -> Result<Option<bool>, String> {
    let data = *bytes;
    let newline = data.iter().position(|byte| *byte == b'\n');
    let length = newline.unwrap_or(data.len());
    if header.len() + length > TRUNCATED_HEADER.len() {
        return Err("设备返回了无效的日志跟随标记".into());
    }
    header.extend_from_slice(&data[..length]);
    let Some(newline) = newline else {
        return Ok(None);
    };
    *bytes = &data[newline + 1..];
    match header.as_slice() {
        FULL_HEADER => Ok(Some(false)),
        TRUNCATED_HEADER => Ok(Some(true)),
        _ => Err("设备返回了无效的日志跟随标记".into()),
    }
}

enum LogPrefix {
    BeforeBoundary,
    PartialLine,
    Complete,
}

struct LogDecoder {
    prefix: LogPrefix,
    partial_utf8: Vec<u8>,
}

impl LogDecoder {
    fn new(truncated: bool) -> Self {
        let prefix = if truncated { LogPrefix::BeforeBoundary } else { LogPrefix::Complete };
        Self { prefix, partial_utf8: Vec::new() }
    }

    fn push(&mut self, mut bytes: &[u8], text: &mut String) -> Result<(), String> {
        if matches!(self.prefix, LogPrefix::BeforeBoundary) {
            let Some((boundary, rest)) = bytes.split_first() else {
                return Ok(());
            };
            bytes = rest;
            self.prefix = if *boundary == b'\n' { LogPrefix::Complete } else { LogPrefix::PartialLine };
        }
        if matches!(self.prefix, LogPrefix::PartialLine) {
            let Some(newline) = bytes.iter().position(|byte| *byte == b'\n') else {
                return Ok(());
            };
            bytes = &bytes[newline + 1..];
            self.prefix = LogPrefix::Complete;
        }

        let mut combined = std::mem::take(&mut self.partial_utf8);
        let bytes = if combined.is_empty() {
            bytes
        } else {
            combined.extend_from_slice(bytes);
            &combined
        };
        let decoded = match str::from_utf8(bytes) {
            Ok(decoded) => decoded,
            Err(error) if error.error_len().is_none() => {
                let boundary = error.valid_up_to();
                self.partial_utf8.extend_from_slice(&bytes[boundary..]);
                str::from_utf8(&bytes[..boundary]).map_err(|_| "无法预览非 UTF-8 文本文件")?
            }
            Err(_) => return Err("无法预览非 UTF-8 文本文件".into()),
        };
        ssh_files::validate_preview_text(decoded)?;
        text.push_str(decoded);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn early_and_repeated_stop_stay_scoped_to_the_session_and_follow_id() {
        let (mut session, _publisher) = Session::new();
        let (mut other_session, _other_publisher) = Session::new();
        session.stop("old".into());
        assert!(session.start("old").unwrap().is_none());
        let mut other = other_session.start("old").unwrap().unwrap();
        let mut current = session.start("current").unwrap().unwrap();
        session.stop("old".into());
        assert!(matches!(other.canceled.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        assert!(matches!(current.canceled.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        session.stop("current".into());
        assert!(matches!(current.canceled.try_recv(), Err(oneshot::error::TryRecvError::Closed)));
    }

    #[test]
    fn truncated_input_preserves_the_first_complete_line() {
        let mut decoder = LogDecoder::new(true);
        let mut output = String::new();
        decoder.push(b"\nfirst line\n", &mut output).unwrap();
        assert_eq!(output, "first line\n");
    }

    #[test]
    fn follow_requires_a_resolved_log_path() {
        assert!(validate_path("/data/日志 'now'.LOG").is_ok());
        assert!(validate_path("/data/../now.log").is_err());
        assert!(validate_path("now.log").is_err());
        assert!(validate_path("/data/now.log.gz").is_err());
    }
}
