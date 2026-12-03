use super::{local_error, DownloadReporter, FileError, HostVerifier};
use crate::commands::lower_update::shell_quote;
use russh::{
    client::{Handle, Msg},
    Channel, ChannelMsg,
};
use std::time::Duration;
use tokio::{fs::File, io::AsyncWriteExt, time::timeout};

const CHANNEL_TIMEOUT: Duration = Duration::from_secs(10);
const STREAM_TIMEOUT: Duration = Duration::from_secs(30);
const SIZE_HEADER_LIMIT: usize = 20;

// 从同一个文件句柄取大小并读取固定字节数，日志轮转时也只读取原句柄。
// 首行是长度，随后原样发送日志内容，远端无需写入副本。
const SNAPSHOT_SCRIPT: &str = r#"
set -e
source=$1
test ! -L "$source" && test -f "$source" || exit 1
exec 3< "$source"
test -f /proc/self/fd/3 || exit 1
size=$(stat -Lc %s /proc/self/fd/3)
printf '%s\n' "$size"
exec head -c "$size" <&3
"#;

pub(super) fn is_active_module_log(path: &str) -> bool {
    let mut parts = path.rsplit('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(file), Some(module), Some("log"))
            if !module.is_empty() && file.strip_suffix(".log") == Some(module)
    )
}

pub(super) async fn download(
    ssh: &Handle<HostVerifier>,
    remote: &str,
    file: &mut File,
    reporter: &mut DownloadReporter,
) -> Result<(), FileError> {
    let command = format!(
        "sh -c {} mskdsp-log-snapshot {}",
        shell_quote(SNAPSHOT_SCRIPT),
        shell_quote(remote),
    );
    let mut channel = timeout(CHANNEL_TIMEOUT, ssh.channel_open_session())
        .await
        .map_err(|_| "打开日志下载通道超时")?
        .map_err(|_| "设备无法打开日志下载通道")?;
    let result = async {
        timeout(CHANNEL_TIMEOUT, async {
            channel.exec(true, command).await?;
            channel.eof().await
        })
        .await
        .map_err(|_| "发送日志下载请求超时")?
        .map_err(|_| "无法发送日志下载请求")?;
        receive_log(&mut channel, remote, file, reporter).await
    }
    .await;
    let _ = timeout(CHANNEL_TIMEOUT, channel.close()).await;
    result
}

async fn receive_log(
    channel: &mut Channel<Msg>,
    remote: &str,
    file: &mut File,
    reporter: &mut DownloadReporter,
) -> Result<(), FileError> {
    let mut size_header = Vec::with_capacity(SIZE_HEADER_LIMIT);
    let mut total = None;
    let mut downloaded = 0_u64;
    let mut exited_successfully = false;
    let mut output_ended = false;
    while let Some(message) = timeout(STREAM_TIMEOUT, channel.wait())
        .await
        .map_err(|_| "等待设备返回日志数据超时")?
    {
        match message {
            ChannelMsg::Data { data } => {
                let mut bytes = &data[..];
                let size = match total {
                    Some(size) => size,
                    None => {
                        let newline = bytes.iter().position(|byte| *byte == b'\n');
                        let header = &bytes[..newline.unwrap_or(bytes.len())];
                        if size_header.len() + header.len() > SIZE_HEADER_LIMIT
                            || !header.iter().all(u8::is_ascii_digit)
                        {
                            return Err("设备返回了无效的日志长度".into());
                        }
                        size_header.extend_from_slice(header);
                        let Some(newline) = newline else { continue };
                        let size = std::str::from_utf8(&size_header)
                            .ok()
                            .and_then(|header| header.parse::<u64>().ok())
                            .ok_or("设备返回了无效的日志长度")?;
                        total = Some(size);
                        reporter.start_file(remote, total);
                        bytes = &bytes[newline + 1..];
                        size
                    }
                };
                let len = bytes.len() as u64;
                if len > size - downloaded {
                    return Err("设备返回的日志超过初始长度".into());
                }
                file.write_all(bytes)
                    .await
                    .map_err(|error| local_error("写入本地日志失败", error))?;
                downloaded += len;
                reporter.record_write(len, downloaded);
            }
            ChannelMsg::Failure => return Err("设备拒绝执行日志下载命令".into()),
            ChannelMsg::Eof => output_ended = true,
            ChannelMsg::ExitStatus { exit_status: 0 } => exited_successfully = true,
            ChannelMsg::ExitStatus { .. } | ChannelMsg::ExitSignal { .. } => {
                return Err("设备读取日志失败".into());
            }
            ChannelMsg::Close => break,
            _ => {}
        }
        if exited_successfully && output_ended {
            break;
        }
    }
    if !exited_successfully {
        return Err("SSH 日志下载通道提前关闭".into());
    }
    if total != Some(downloaded) {
        return Err("设备返回的日志长度与初始长度不一致".into());
    }
    Ok(())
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
