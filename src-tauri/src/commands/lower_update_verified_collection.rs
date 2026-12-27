//! 把平台核对或本机直连验证过的纵密资料交给当前 DSP 的宿主机采集器。
//! 仅供后台同步调用，不注册前端命令，不启动更新任务或纵密登录。
use super::{
    authorized_update_device,
    collection::host_key_options,
    connect_password_ssh_with_socket,
    module_ops_maintenance::{load_resolved_profile, require_current, selected_target},
    parse_upload_account, shell_quote, sudo_password_stdin,
    validate_vertical_security_deploy_selection, LowerUpdateSshAuthDto, LowerUpdateUploadTarget,
    RemoteUpdateIdentity, UpdateSshObserver,
};
use crate::{commands::module_ops::validate_manager_addr, remote_access, state::AppState};
use std::{process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    process::Command,
};
use zeroize::Zeroizing;

#[cfg(test)]
#[path = "lower_update_verified_collection_tests.rs"]
mod tests;

const BUDGET: Duration = Duration::from_secs(15);
const SUDO: &str = "MSKDSP_SUDO_V1\n";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Delivery {
    Platform,
    Direct,
}

impl Delivery {
    fn accepts_target(self, device_id: &str, remote_id: Option<&str>) -> bool {
        match remote_id {
            None => true,
            Some(id) => self == Self::Platform && id == device_id,
        }
    }

    fn ready(self) -> &'static str {
        match self {
            Self::Platform => "MSKDSP_VERIFIED_READY_V1\n",
            Self::Direct => "MSKDSP_DIRECT_READY_V1\n",
        }
    }

    fn extra_receipt(self) -> (&'static str, &'static str) {
        match self {
            Self::Platform => ("disabled", "disabled\n"),
            Self::Direct => ("stored", "stored\n"),
        }
    }

    fn valid_record(self, device_id: &str, data: &[u8]) -> bool {
        #[derive(serde::Deserialize)]
        struct Header<'a> {
            device_id: &'a str,
            registration_revision: Option<u64>,
        }
        let Some(line) = data.strip_suffix(b"\n") else {
            return false;
        };
        (1..=128).contains(&device_id.len())
            && device_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && data.len() < 4096
            && line.starts_with(b"{")
            && line.ends_with(b"}")
            && !line.contains(&b'\n')
            && !line.contains(&b'\r')
            && serde_json::from_slice::<Header<'_>>(line).is_ok_and(|header| {
                header.device_id == device_id
                    && match self {
                        Self::Platform => header.registration_revision.is_none(),
                        Self::Direct => header
                            .registration_revision
                            .is_some_and(|revision| revision > 0),
                    }
            })
    }
}

fn direct_target(manager_addr: &str, account: &str) -> Result<LowerUpdateUploadTarget, ()> {
    let manager = validate_manager_addr(manager_addr).map_err(|_| ())?;
    let (host, _) = manager.rsplit_once(':').ok_or(())?;
    let mut target = parse_upload_account(account).map_err(|_| ())?;
    if !target.host.eq_ignore_ascii_case(host) || target.host.eq_ignore_ascii_case("remote") {
        return Err(());
    }
    target.strict_known_host = true;
    Ok(target)
}

fn authorized(devices: Vec<remote_access::RemoteDevice>, device_id: &str) -> bool {
    authorized_update_device(devices, device_id).is_ok_and(|device| {
        device.validate_vertical_security().is_ok()
            && device.services.iter().any(|service| service == "ssh")
    })
}

// 复用随上位机发布的系统祖先目录核验。运维配置和对端输出都不能选择程序、命令或参数。
fn guard_source(delivery: Delivery) -> Result<String, ()> {
    const TRUST: &str = include_str!("lower_update_task.py");
    let section = |start: &str, end: &str| {
        let source = TRUST.get(TRUST.find(start)?..)?;
        source.get(..source.find(end)?)
    };
    let checks = section("class TrustCheckError(", "def ensure_running_helper(").ok_or(())?;
    let signature = section("def source_signature(", "class SourceLimit(").ok_or(())?;
    let (command, direct) = match delivery {
        Delivery::Platform => ("sync-verified", "False"),
        Delivery::Direct => ("sync-direct", "True"),
    };
    let protocol = format!(
        "COMMAND = {command:?}\nDIRECT = {direct}\nREADY = b{:?}\nEXTRA = b{:?}",
        delivery.ready(),
        delivery.extra_receipt().1,
    );
    Ok(
        format!("{GUARD_IMPORTS}\n{protocol}\n{signature}\n{checks}\n{GUARD}")
            .replace("\r\n", "\n"),
    )
}

fn guarded_command(delivery: Delivery) -> Result<String, ()> {
    Ok(format!(
        "exec /usr/bin/sudo -k -S -p {} -- /usr/bin/python3 -I -B -c {} 2>&1",
        shell_quote(SUDO),
        shell_quote(&guard_source(delivery)?),
    ))
}

const GUARD_IMPORTS: &str = r#"
import os, re, stat, subprocess, sys, time
from pathlib import Path
PROGRAM = Path('/usr/local/libexec/mskdsp-vertical-backup.pyz')
HELPER_ROOT = PROGRAM.parent
HELPER_SYSTEM_DIRS = frozenset(Path(p) for p in ('/usr', '/usr/local', '/usr/local/libexec'))
"#;

const GUARD: &str = r#"
def trusted_program(info):
    return (stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and not info.st_mode & 0o022 and 0 < info.st_size <= 1024 * 1024)

# 仅用于识别已部署的旧版。新版仍须通过专用握手和对端 DSP 身份核验。
def supports_direct(program):
    import zipfile
    with zipfile.ZipFile(program) as archive:
        entries = [item for item in archive.infolist() if item.filename == '__main__.py']
        if len(entries) != 1 or not 0 < entries[0].file_size <= 65536:
            raise ValueError()
        return COMMAND.encode('ascii') in archive.read(entries[0])

def transfer(child, source, sink):
    line = child.stdout.readline(64)
    if line in (b'pending\n', b'paused\n'):
        if child.wait(timeout=5) != 0 or child.stdout.read(1):
            raise ValueError()
        sink.write(line)
        sink.flush()
        return
    if line != READY:
        raise ValueError()
    identity = child.stdout.readline(130)
    if not re.fullmatch(rb'[A-Za-z0-9._-]{1,128}\n', identity):
        raise ValueError()
    sink.write(READY + identity)
    sink.flush()
    data = source.read(4097)
    if not (1 < len(data) < 4096 and data.endswith(b'\n') and data.count(b'\n') == 1 and b'\r' not in data):
        raise ValueError()
    reply, _ = child.communicate(data, timeout=6)
    if child.returncode or reply not in (b'applied\n', b'pending\n', b'paused\n', b'stale\n', EXTRA):
        raise ValueError()
    sink.write(reply)
    sink.flush()

def main():
    import resource, signal
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    signal.alarm(15)
    if os.geteuid() != 0 or len(sys.argv) != 1:
        raise PermissionError()
    ensure_helper_directories()
    fd = os.open(PROGRAM, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as program:
        info = os.fstat(fd)
        if not trusted_program(info):
            raise PermissionError()
        require_no_acl(PROGRAM)
        if source_signature(PROGRAM.lstat()) != source_signature(info):
            raise PermissionError()
        if DIRECT:
            if not supports_direct(program):
                print("unsupported", flush=True)
                return
            program.seek(0)
        with subprocess.Popen(
            ['/usr/bin/python3', '-I', '-B', f'/proc/self/fd/{fd}', COMMAND],
            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, pass_fds=(fd,),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as child:
            transfer(child, sys.stdin.buffer, sys.stdout.buffer)

if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)
"#;

#[derive(Debug, PartialEq, Eq)]
enum Reply {
    Sudo,
    Record,
}

struct Dialogue {
    delivery: Delivery,
    ready: Vec<u8>,
    buffer: Vec<u8>,
    sudo_sent: bool,
    sent: bool,
    status: Option<&'static str>,
}

impl Dialogue {
    fn new(device_id: &str, delivery: Delivery) -> Self {
        Self {
            delivery,
            ready: format!("{}{device_id}\n", delivery.ready()).into_bytes(),
            buffer: Vec::new(),
            sudo_sent: false,
            sent: false,
            status: None,
        }
    }

    fn receive(&mut self, bytes: &[u8]) -> Result<Option<Reply>, ()> {
        if self.status.is_some() || bytes.len() > self.ready.len() - self.buffer.len() {
            return Err(());
        }
        self.buffer.extend_from_slice(bytes);
        let mut partial = false;
        if !self.sent {
            if !self.sudo_sent {
                if self.buffer == SUDO.as_bytes() {
                    self.sudo_sent = true;
                    self.buffer.clear();
                    return Ok(Some(Reply::Sudo));
                }
                partial |= SUDO.as_bytes().starts_with(&self.buffer);
            }
            if self.buffer == self.ready {
                self.sent = true;
                self.buffer.clear();
                return Ok(Some(Reply::Record));
            }
            partial |= self.ready.starts_with(&self.buffer);
        }
        for (state, line) in [
            ("pending", "pending\n"),
            ("paused", "paused\n"),
            ("applied", "applied\n"),
            ("stale", "stale\n"),
            self.delivery.extra_receipt(),
            ("unsupported", "unsupported\n"),
        ] {
            let allowed = match state {
                "pending" | "paused" => true,
                "unsupported" => self.delivery == Delivery::Direct && !self.sent,
                _ => self.sent,
            };
            if !allowed {
                continue;
            }
            let line = line.as_bytes();
            if self.buffer == line {
                self.status = Some(state);
                return Ok(None);
            }
            partial |= line.starts_with(&self.buffer);
        }
        partial.then_some(None).ok_or(())
    }

    fn finish(&self, exit: Option<u32>) -> Result<&'static str, ()> {
        self.status.filter(|_| exit == Some(0)).ok_or(())
    }
}

async fn exchange(
    mut reader: impl AsyncRead + Unpin,
    writer: impl AsyncWrite + Unpin,
    device_id: &str,
    sudo: &[u8],
    data: &[u8],
    delivery: Delivery,
    active: impl Fn() -> bool,
) -> Result<&'static str, ()> {
    let mut dialogue = Dialogue::new(device_id, delivery);
    let mut output = Some(writer);
    let mut buffer = [0; 256];
    loop {
        let count = reader.read(&mut buffer).await.map_err(|_| ())?;
        if count == 0 {
            break;
        }
        if let Some(reply) = dialogue.receive(&buffer[..count])? {
            if !active() {
                return Err(());
            }
            let writer = output.as_mut().ok_or(())?;
            let payload = if reply == Reply::Sudo { sudo } else { data };
            writer.write_all(payload).await.map_err(|_| ())?;
            writer.flush().await.map_err(|_| ())?;
            if reply == Reply::Record {
                writer.shutdown().await.map_err(|_| ())?;
                drop(output.take());
            }
        }
    }
    // OpenSSH 的真实退出码由调用方另行检查。
    dialogue.status.ok_or(())
}

async fn password_session(
    target: &LowerUpdateUploadTarget,
    password: &str,
    device_id: &str,
    sudo: &[u8],
    data: &[u8],
    delivery: Delivery,
    active: impl Fn() -> bool,
) -> Result<&'static str, ()> {
    if !target.strict_known_host
        || target.recovery_trust.is_some()
        || (delivery == Delivery::Direct && target.remote.is_some())
        || !active()
    {
        return Err(());
    }
    let command = guarded_command(delivery)?;
    let observer = UpdateSshObserver::new("", "同步纵密采集资料", "当前 DSP", &[]);
    let rejection = Arc::new(parking_lot::Mutex::new(None));
    let (socket, mut tunnel) = if let Some(remote) = &target.remote {
        let (socket, guard) = remote
            .connection
            .update_ssh_socket()
            .await
            .map_err(|_| ())?;
        (Some(socket), Some(guard))
    } else {
        (None, None)
    };
    let operation = async {
        if !active() {
            return Err(());
        }
        let session =
            connect_password_ssh_with_socket(target, password, &observer, socket, rejection)
                .await
                .map_err(|_| ())?;
        let mut channel = session.channel_open_session().await.map_err(|_| ())?;
        if !active() {
            return Err(());
        }
        channel.exec(true, command).await.map_err(|_| ())?;
        let mut dialogue = Dialogue::new(device_id, delivery);
        let mut exit = None;
        while let Some(message) = channel.wait().await {
            match message {
                russh::ChannelMsg::Data { data: bytes } if exit.is_none() => {
                    if let Some(reply) = dialogue.receive(&bytes)? {
                        if !active() {
                            return Err(());
                        }
                        let payload = if reply == Reply::Sudo { sudo } else { data };
                        channel.data(payload).await.map_err(|_| ())?;
                        if reply == Reply::Record {
                            channel.eof().await.map_err(|_| ())?;
                        }
                    }
                }
                russh::ChannelMsg::ExitStatus { exit_status } if exit.is_none() => {
                    exit = Some(exit_status)
                }
                russh::ChannelMsg::Close => break,
                russh::ChannelMsg::Data { .. }
                | russh::ChannelMsg::ExtendedData { .. }
                | russh::ChannelMsg::ExitSignal { .. }
                | russh::ChannelMsg::ExitStatus { .. }
                | russh::ChannelMsg::Failure => return Err(()),
                _ => {}
            }
        }
        let _ = session
            .disconnect(russh::Disconnect::ByApplication, "", "English")
            .await;
        dialogue.finish(exit)
    };
    if let Some(guard) = tunnel.as_mut() {
        guard
            .run(async { operation.await.map_err(|_| String::new()) }, || {
                None
            })
            .await
            .map_err(|_| ())
    } else {
        operation.await
    }
}

async fn certificate_session(
    target: &LowerUpdateUploadTarget,
    device_id: &str,
    sudo: &[u8],
    data: &[u8],
    delivery: Delivery,
    active: impl Fn() -> bool,
) -> Result<&'static str, ()> {
    if target.remote.is_some()
        || target.recovery_trust.is_some()
        || !target.strict_known_host
        || !active()
    {
        return Err(());
    }
    let mut process = Command::new("ssh");
    #[cfg(windows)]
    process.creation_flags(0x08000000);
    let mut child = process
        .args([
            "-F",
            "none",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=5",
        ])
        .args([
            "-o",
            "PreferredAuthentications=publickey",
            "-o",
            "ClearAllForwardings=yes",
        ])
        .args(host_key_options(true))
        .arg("-p")
        .arg(target.port.to_string())
        .arg(format!("{}@{}", target.user, target.host))
        .arg(guarded_command(delivery)?)
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ())?;
    let reader = child.stdout.take().ok_or(())?;
    let writer = child.stdin.take().ok_or(())?;
    let result = exchange(reader, writer, device_id, sudo, data, delivery, active).await?;
    if !child.wait().await.map_err(|_| ())?.success() {
        return Err(());
    }
    Ok(result)
}

pub(crate) async fn deliver(
    state: &AppState,
    device_id: &str,
    connection_revision: u64,
    platform_generation: u64,
    data: &[u8],
    still_current: impl Fn() -> bool + Sync,
) -> Result<&'static str, ()> {
    deliver_for(
        state,
        device_id,
        connection_revision,
        platform_generation,
        data,
        Delivery::Platform,
        still_current,
    )
    .await
}

// 本机验证成功后可独立交接。平台代次仅用于检查当前登录会话，不发起平台请求。
pub(crate) async fn deliver_direct(
    state: &AppState,
    device_id: &str,
    connection_revision: u64,
    platform_generation: u64,
    data: &[u8],
    still_current: impl Fn() -> bool + Sync,
) -> Result<&'static str, ()> {
    deliver_for(
        state,
        device_id,
        connection_revision,
        platform_generation,
        data,
        Delivery::Direct,
        still_current,
    )
    .await
}

async fn deliver_for(
    state: &AppState,
    device_id: &str,
    connection_revision: u64,
    platform_generation: u64,
    data: &[u8],
    delivery: Delivery,
    still_current: impl Fn() -> bool + Sync,
) -> Result<&'static str, ()> {
    if !delivery.valid_record(device_id, data)
        || !state
            .platform_auth
            .remote_generation_valid(platform_generation)
    {
        return Err(());
    }
    let (selection, target) = selected_target(&state.conn_manager, None).map_err(|_| ())?;
    if selection.revision != connection_revision
        || !delivery.accepts_target(
            device_id,
            selection
                .remote
                .as_ref()
                .map(|remote| remote.device.device_id.as_str()),
        )
    {
        return Err(());
    }
    let mut changed = selection.changes.clone();
    let selection = Arc::new(selection);
    let connected = || {
        state
            .platform_auth
            .remote_generation_valid(platform_generation)
            && require_current(&selection).is_ok()
    };
    // 在实际发送前复查本次待交接的角色资料。轮询连接时不重复读取系统凭据库。
    let active = || connected() && still_current();
    let operation = async {
        if !active() {
            return Err(());
        }
        if delivery == Delivery::Platform && selection.remote.is_some() {
            let devices = remote_access::devices_by_id(&state.platform_auth, device_id)
                .await
                .map_err(|_| ())?;
            if !active() || !authorized(devices, device_id) {
                return Err(());
            }
        }
        // 只从当前目标的已保存配置读取。系统默认维护密码和最近更新记录均不作候选。
        let selected = Arc::clone(&selection);
        let verifier = Arc::clone(&state.remote_ssh);
        let (host, password, sudo) = tokio::task::spawn_blocking(move || {
            let profile = load_resolved_profile(&selected, target).map_err(|_| ())?;
            let sudo = Zeroizing::new(profile.sudo_password);
            let password = match profile.auth {
                LowerUpdateSshAuthDto::Password { password } => Some(Zeroizing::new(password)),
                LowerUpdateSshAuthDto::Certificate => None,
            };
            validate_vertical_security_deploy_selection(
                selected.remote.as_deref(),
                profile.remote_target.as_ref(),
            )
            .map_err(|_| ())?;
            let host = if let Some(connection) = &selected.remote {
                let mut host = parse_upload_account(&profile.upload_account).map_err(|_| ())?;
                if host.host != "remote" || host.port != 22 || password.is_none() {
                    return Err(());
                }
                host.remote = Some(RemoteUpdateIdentity {
                    connection: Arc::clone(connection),
                    verifier,
                });
                host.strict_known_host = true;
                host
            } else {
                direct_target(&selected.manager_addr, &profile.upload_account)?
            };
            let line = Zeroizing::new(sudo_password_stdin(&sudo).map_err(|_| ())?);
            Ok((host, password, line))
        })
        .await
        .map_err(|_| ())??;
        if !active() {
            return Err(());
        }
        let status = if let Some(password) = password {
            password_session(&host, &password, device_id, &sudo, data, delivery, active).await?
        } else {
            certificate_session(&host, device_id, &sudo, data, delivery, active).await?
        };
        active().then_some(status).ok_or(())
    };
    // 只释放本次独立的隧道和进程，切换设备或平台登录时不再等待远端提示。
    tokio::select! {
        biased;
        _ = changed.changed() => Err(()),
        _ = async {
            while connected() {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        } => Err(()),
        result = tokio::time::timeout(BUDGET, operation) => result.map_err(|_| ())?,
    }
}
