//! 只在同一个已核验的 SSH 会话中应答 sudo 与采集程序各自的提示。
use super::{
    collection::host_key_options, connect_password_ssh_with_socket, is_sha256, normalize_image_id,
    shell_quote, validate_sudo_password, LowerUpdateSshAuthDto, LowerUpdateUploadTarget,
    UpdateSshObserver,
};
use crate::commands::security_login::collection::managed_input;
use std::{process::Stdio, sync::Arc};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    process::Command,
};
use zeroize::Zeroizing;

#[cfg(test)]
#[path = "lower_update_collection_transport_tests.rs"]
mod tests;

const GUARD: &str = include_str!("lower_update_collection_guard.py");
// 与安装包和独立更新助手的脚本头上限一致，完整安装包不要求有增量索引。
pub(super) const HEADER_LIMIT: usize = 1024 * 1024;
const MARKER: &[u8] = b"# MSKDSP_COLLECTOR_V1=";
const SUDO: &str = "MSKDSP_SUDO_V1\n";
const READY: &[u8] = b"MSKDSP_COLLECTOR_READY_V1\n";
const ERROR: &str = "下位机只读采集程序未确认准备结果";

pub(super) fn collector_digest(prefix: &[u8]) -> Option<&str> {
    if !prefix.starts_with(b"#!/usr/bin/env bash\n") {
        return None;
    }
    let mut found = None;
    let header = &prefix[..prefix.len().min(HEADER_LIMIT)];
    for line in header.split_inclusive(|b| *b == b'\n') {
        if line == b"__ARCHIVE_BELOW__\n" {
            return found;
        }
        if let Some(raw) = line.strip_prefix(MARKER) {
            let digest = std::str::from_utf8(raw.strip_suffix(b"\n")?).ok()?;
            if found.is_some() || !is_sha256(digest) || digest.bytes().any(|b| b.is_ascii_uppercase()) {
                return None;
            }
            found = Some(digest);
        }
    }
    None
}

fn guarded_command(hash: &str, raw_image: &str) -> Result<String, String> {
    if !is_sha256(hash) || normalize_image_id(raw_image).as_deref() != Some(raw_image) {
        return Err(ERROR.into());
    }
    // 只合并远端 sudo 的提示。上位机 SSH 自身的诊断不能成为输入请求。
    Ok(format!(
        "exec /usr/bin/sudo -k -S -p {} -- /usr/bin/python3 -I -B -c {} {} {} 2>&1",
        shell_quote(SUDO), shell_quote(GUARD), shell_quote(hash), shell_quote(raw_image),
    ))
}

#[derive(Default)]
struct Dialogue {
    line: Vec<u8>,
    sudo_sent: bool,
    profile_sent: bool,
    finished: Option<bool>,
}

impl Dialogue {
    fn receive(
        &mut self,
        bytes: &[u8],
        sudo_password: &str,
        active: impl Fn() -> bool,
        input: impl FnOnce() -> Result<Zeroizing<Vec<u8>>, String>,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        // 两个提示都在等待回答，连续两行、尾随正文和超长输出不可能是正常回执。
        if self.finished.is_some() || bytes.len() > 64 - self.line.len() {
            return Err(ERROR.into());
        }
        self.line.extend_from_slice(bytes);
        let Some(end) = self.line.iter().position(|c| *c == b'\n') else {
            return Ok(None);
        };
        if end + 1 != self.line.len() {
            return Err(ERROR.into());
        }
        let line = std::mem::take(&mut self.line);
        if line == SUDO.as_bytes() && !self.sudo_sent && !self.profile_sent && active() {
            self.sudo_sent = true;
            let mut data = Zeroizing::new(Vec::with_capacity(sudo_password.len() + 1));
            data.extend_from_slice(sudo_password.as_bytes());
            data.push(b'\n');
            return Ok(Some(data));
        }
        if line == READY && !self.profile_sent && active() {
            let data = input()?;
            if !active() {
                return Err(ERROR.into());
            }
            self.profile_sent = true;
            return Ok(Some(data));
        }
        self.finished = Some(match line.as_slice() {
            b"prepared\n" if self.profile_sent => true,
            b"existing\n" => true,
            b"paused\n" => false,
            _ => return Err(ERROR.into()),
        });
        Ok(None)
    }

    fn finish(&self, code: Option<u32>) -> Result<bool, String> {
        self.finished.filter(|_| code == Some(0)).ok_or_else(|| ERROR.into())
    }
}

async fn exchange(
    mut reader: impl AsyncRead + Unpin,
    mut writer: impl AsyncWrite + Unpin,
    sudo_password: &str,
    active: impl Fn() -> bool,
    input: impl Fn() -> Result<Zeroizing<Vec<u8>>, String>,
) -> Result<bool, String> {
    let mut dialogue = Dialogue::default();
    let mut buffer = [0u8; 1];
    while reader.read(&mut buffer).await.map_err(|_| ERROR)? != 0 {
        if let Some(data) = dialogue.receive(&buffer, sudo_password, &active, &input)? {
            writer.write_all(&data).await.map_err(|_| ERROR)?;
            writer.flush().await.map_err(|_| ERROR)?;
        }
    }
    // OpenSSH 子进程由调用者另行等待退出，读到终态后仍必须确认没有额外输出。
    dialogue.finished.ok_or_else(|| ERROR.into())
}

async fn password_session(
    target: &LowerUpdateUploadTarget,
    password: &str,
    sudo_password: &str,
    command: &str,
    active: impl Fn() -> bool,
) -> Result<bool, String> {
    let observer = UpdateSshObserver::new("", "纵密只读采集准备", "原更新设备", &[]);
    let rejection = Arc::new(parking_lot::Mutex::new(None));
    let (socket, mut guard) = if let Some(remote) = &target.remote {
        let (stream, guard) = remote.connection.update_ssh_socket().await.map_err(|_| ERROR)?;
        (Some(stream), Some(guard))
    } else {
        (None, None)
    };
    let operation = async {
        let session = connect_password_ssh_with_socket(
            target, password, &observer, socket, rejection.clone(),
        ).await.map_err(|_| ERROR)?;
        let mut channel = session.channel_open_session().await.map_err(|_| ERROR)?;
        channel.exec(true, command).await.map_err(|_| ERROR)?;
        let mut dialogue = Dialogue::default();
        let mut exit = None;
        while let Some(message) = channel.wait().await {
            match message {
                russh::ChannelMsg::Data { data } if exit.is_none() => {
                    if let Some(reply) = dialogue.receive(&data, sudo_password, &active, managed_input)? {
                        channel.data_bytes(reply.to_vec()).await.map_err(|_| ERROR)?;
                    }
                }
                russh::ChannelMsg::ExitStatus { exit_status } if exit.is_none() => {
                    exit = Some(exit_status);
                }
                russh::ChannelMsg::Close => break,
                russh::ChannelMsg::Data { .. } | russh::ChannelMsg::ExtendedData { .. }
                | russh::ChannelMsg::ExitSignal { .. } | russh::ChannelMsg::ExitStatus { .. } => {
                    return Err(ERROR.to_string());
                }
                _ => {}
            }
        }
        let _ = session.disconnect(russh::Disconnect::ByApplication, "", "English").await;
        dialogue.finish(exit)
    };
    if let Some(tunnel) = guard.as_mut() {
        tunnel.run(operation, || rejection.lock().clone()).await.map_err(|_| ERROR.to_string())
    } else {
        operation.await
    }
}

async fn certificate_session(
    target: &LowerUpdateUploadTarget,
    sudo_password: &str,
    command: &str,
    active: impl Fn() -> bool,
) -> Result<bool, String> {
    if target.remote.is_some() {
        return Err(ERROR.into());
    }
    let mut child = Command::new("ssh")
        .args(["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"])
        .args(host_key_options(true))
        .arg("-p")
        .arg(target.port.to_string())
        .arg(format!("{}@{}", target.user, target.host))
        .arg(command)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ERROR)?;
    let reader = child.stdout.take().ok_or(ERROR)?;
    let writer = child.stdin.take().ok_or(ERROR)?;
    let ready = exchange(reader, writer, sudo_password, active, managed_input).await?;
    if !child.wait().await.map_err(|_| ERROR)?.success() {
        return Err(ERROR.into());
    }
    Ok(ready)
}

pub(super) async fn prepare(
    target: &LowerUpdateUploadTarget,
    auth: &LowerUpdateSshAuthDto,
    sudo_password: &str,
    raw_image: &str,
    digest: &str,
    active: impl Fn() -> bool + Send + Sync,
) -> Result<bool, String> {
    if !target.strict_known_host || target.recovery_trust.is_some() {
        return Ok(false);
    }
    validate_sudo_password(sudo_password)?;
    let command = guarded_command(digest, raw_image)?;
    if !active() {
        return Ok(false);
    }
    let result = match auth {
        LowerUpdateSshAuthDto::Password { password } => {
            password_session(target, password, sudo_password, &command, active).await
        }
        LowerUpdateSshAuthDto::Certificate => {
            certificate_session(target, sudo_password, &command, active).await
        }
    };
    tracing::info!(ready = matches!(result, Ok(true)), "下位机只读采集准备步骤结束");
    result
}
