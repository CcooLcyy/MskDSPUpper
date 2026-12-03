use super::{temporary_name, FileError, HostVerifier};
use crate::commands::lower_update::shell_quote;
use russh::{
    client::{Handle, Msg},
    Channel, ChannelMsg,
};
use std::time::Duration;
use tokio::time::timeout;

const CHANNEL_TIMEOUT: Duration = Duration::from_secs(10);
const PREPARE_TIMEOUT: Duration = Duration::from_secs(30);
const READY: &[u8] = b"ready\n";

// 保持命令的标准输入打开，SFTP 读完后用 EOF 通知设备清理。SSH 断开时标准输入也会关闭。
// 从同一个文件句柄取大小并读取，日志轮转不会把另一个文件的内容混进副本。
const SNAPSHOT_SCRIPT: &str = r#"
set -e
umask 077
source=$1
dir=$2
file=$dir/snapshot
test ! -L "$source" && test -f "$source" || exit 1
exec 3< "$source"
test -f /proc/self/fd/3 || exit 1
size=$(stat -Lc %s /proc/self/fd/3)
mkdir -m 700 -- "$dir"
trap 'status=$?; rm -f -- "$file" && rmdir -- "$dir" || exit 2; exit "$status"' EXIT
trap 'exit 1' HUP INT TERM
head -c "$size" <&3 > "$file"
exec 3<&-
test "$(stat -c %s -- "$file")" = "$size" || exit 1
printf 'ready\n'
IFS= read -r _ || :
"#;

pub(super) fn is_active_module_log(path: &str) -> bool {
    let mut parts = path.rsplit('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(file), Some(module), Some("log"))
            if !module.is_empty() && file.strip_suffix(".log") == Some(module)
    )
}

pub(super) struct LogSnapshot {
    channel: Channel<Msg>,
    path: String,
}

impl LogSnapshot {
    pub(super) async fn open(ssh: &Handle<HostVerifier>, remote: &str) -> Result<Self, FileError> {
        let directory = format!("/tmp/{}", temporary_name(".mskdsp-log-snapshot-")?);
        let command = format!(
            "sh -c {} mskdsp-log-snapshot {} {}",
            shell_quote(SNAPSHOT_SCRIPT),
            shell_quote(remote),
            shell_quote(&directory),
        );
        let mut channel = timeout(CHANNEL_TIMEOUT, ssh.channel_open_session())
            .await
            .map_err(|_| "打开日志快照通道超时")?
            .map_err(|_| "设备无法打开日志快照通道")?;
        let ready = timeout(PREPARE_TIMEOUT, prepare(&mut channel, command))
            .await
            .unwrap_or(Err("创建远程日志快照超时"));
        if let Err(error) = ready {
            let _ = timeout(CHANNEL_TIMEOUT, channel.eof()).await;
            let _ = timeout(CHANNEL_TIMEOUT, channel.close()).await;
            return Err(error.into());
        }
        Ok(Self { channel, path: format!("{directory}/snapshot") })
    }

    pub(super) fn path(&self) -> &str {
        &self.path
    }

    pub(super) async fn finish(mut self, downloaded: Result<(), FileError>) -> Result<(), FileError> {
        let cleaned = timeout(CHANNEL_TIMEOUT, wait_for_cleanup(&mut self.channel))
            .await
            .unwrap_or(Err("确认删除远程日志快照超时"));
        let _ = timeout(CHANNEL_TIMEOUT, self.channel.close()).await;
        match (downloaded, cleaned) {
            (Err(mut error), Err(cleanup_error)) => {
                error.message.push_str("。");
                error.message.push_str(cleanup_error);
                Err(error)
            }
            (result, Ok(())) => result,
            (Ok(()), Err(error)) => Err(error.into()),
        }
    }
}

async fn prepare(channel: &mut Channel<Msg>, command: String) -> Result<(), &'static str> {
    channel.exec(true, command).await.map_err(|_| "无法请求设备创建日志快照")?;
    let mut remaining = READY;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Data { data } => {
                remaining = remaining
                    .strip_prefix(&data[..])
                    .ok_or("设备返回了无效的日志快照响应")?;
                if remaining.is_empty() {
                    return Ok(());
                }
            }
            ChannelMsg::Failure => return Err("设备拒绝执行日志快照命令"),
            ChannelMsg::ExitStatus { exit_status: 2 } => {
                return Err("创建日志快照失败，设备未能删除临时副本");
            }
            ChannelMsg::Close | ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. } => {
                break;
            }
            _ => {}
        }
    }
    Err("创建远程日志快照失败")
}

async fn wait_for_cleanup(channel: &mut Channel<Msg>) -> Result<(), &'static str> {
    channel.eof().await.map_err(|_| "无法通知设备删除远程日志快照")?;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::ExitStatus { exit_status: 0 } => return Ok(()),
            ChannelMsg::ExitStatus { exit_status: 2 } => return Err("设备未能删除远程日志快照"),
            ChannelMsg::Close | ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. } => {
                break;
            }
            _ => {}
        }
    }
    Err("设备未确认删除远程日志快照")
}

#[cfg(test)]
mod tests {
    use super::is_active_module_log;

    #[test]
    fn only_current_module_log_paths_use_snapshots() {
        assert!(is_active_module_log("/data/mskdsp/log/ModbusRTU/ModbusRTU.log"));
        assert!(is_active_module_log("/opt/mskdsp/log/moduleManager/moduleManager.log"));
        assert!(!is_active_module_log(
            "/data/mskdsp/log/ModbusRTU/ModbusRTU_2026-12-01_15-18-35_3.log.gz"
        ));
        assert!(!is_active_module_log("/data/mskdsp/log/ModbusRTU/custom.log"));
        assert!(!is_active_module_log("/tmp/ModbusRTU/ModbusRTU.log"));
    }
}
