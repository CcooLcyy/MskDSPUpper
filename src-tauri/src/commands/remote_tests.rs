use super::*;
use russh::client::Handler as _;
use russh::keys::ssh_key::{private::Ed25519Keypair, PrivateKey};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Status, StatusCode,
};
use std::collections::VecDeque;
use std::sync::atomic::AtomicU32;
use tokio::net::TcpListener;

fn key(seed: u8) -> PrivateKey {
    PrivateKey::from(Ed25519Keypair::from_seed(&[seed; 32]))
}
fn fixture() -> (
    Arc<RemoteSshManager>,
    Channel<SshEvent>,
    mpsc::Receiver<SshEvent>,
) {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let path = std::env::temp_dir().join(format!(
        "upper-ssh-test-{}-{}-{}.json",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let manager = Arc::new(RemoteSshManager::new(path));
    let (tx, rx) = mpsc::channel(32);
    let events = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            let _ = tx.try_send(serde_json::from_str(&json).unwrap());
        }
        Ok(())
    });
    (manager, events, rx)
}
fn verifier(manager: Arc<RemoteSshManager>) -> HostVerifier {
    HostVerifier {
        manager,
        identity: host_identity("https://platform", "field"),
    }
}

#[test]
fn host_identity_is_device_and_platform_scoped() {
    assert_ne!(
        host_identity("https://platform", "field"),
        host_identity("https://platform", "other")
    );
    assert_ne!(
        host_identity("https://platform", "field"),
        host_identity("https://other", "field")
    );
}

#[test]
fn direct_ssh_addresses_have_a_separate_trust_namespace() {
    let address = direct_ssh_address(" GateWay.local ", 22).unwrap();
    assert_eq!(address, "gateway.local:22");
    assert_eq!(direct_ssh_address("[::1]", 22).unwrap(), "[::1]:22");
    assert_eq!(direct_ssh_address("::1", 22).unwrap(), "[::1]:22");
    assert!(direct_ssh_address("gateway.local", 0).is_err());
    assert!(direct_ssh_address("ssh://gateway.local", 22).is_err());
    assert_ne!(direct_host_identity(&address), host_identity("https://platform", &address));
    assert_ne!(direct_host_identity(&address), direct_host_identity("gateway.local:2222"));
}

#[tokio::test]
async fn update_requires_terminal_trust_and_rejects_changed_or_other_device_keys() {
    let (manager, _, _) = fixture();
    let first_key = key(1);
    let untrusted = manager
        .verify_update_host_key("https://platform", "field", first_key.public_key())
        .await;
    assert_eq!(untrusted.unwrap_err(), REMOTE_HOST_UNTRUSTED);
    let mut pins = HashMap::new();
    pins.insert(
        host_identity("https://platform", "field"),
        first_key
            .public_key()
            .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
            .to_string(),
    );
    tokio::fs::write(&manager.pins_path, serde_json::to_vec(&pins).unwrap())
        .await
        .unwrap();
    assert!(manager
        .verify_update_host_key("https://platform", "field", first_key.public_key())
        .await
        .is_ok());
    assert!(manager
        .verify_update_host_key("https://platform", "other", first_key.public_key())
        .await
        .is_err());
    assert!(manager
        .verify_update_host_key("https://other", "field", first_key.public_key())
        .await
        .is_err());
    assert!(manager
        .verify_update_host_key("https://platform", "field", key(2).public_key())
        .await
        .unwrap_err()
        .contains("已变化"));
    let _ = tokio::fs::remove_file(&manager.pins_path).await;
}

#[tokio::test]
async fn ssh_accepts_changed_key_and_preserves_the_recorded_pin() {
    let (manager, _, _) = fixture();
    let mut handler = verifier(manager.clone());
    let first_key = key(1);
    assert!(!manager.pins_path.exists());
    assert!(handler.check_server_key(first_key.public_key()).await.unwrap());
    let original = tokio::fs::read(&manager.pins_path).await.unwrap();
    assert!(manager
        .verify_update_host_key("https://platform", "field", first_key.public_key())
        .await
        .is_ok());
    assert_eq!(
        manager
            .verify_update_host_key("https://platform", "other", first_key.public_key())
            .await
            .unwrap_err(),
        REMOTE_HOST_UNTRUSTED
    );

    let mut handler = verifier(manager.clone());
    assert!(handler.check_server_key(first_key.public_key()).await.unwrap());
    let changed_key = key(2);
    assert!(handler.check_server_key(changed_key.public_key()).await.unwrap());
    assert_eq!(tokio::fs::read(&manager.pins_path).await.unwrap(), original);
    assert!(manager
        .verify_update_host_key("https://platform", "field", changed_key.public_key())
        .await
        .is_err());

    let mut direct = HostVerifier {
        manager: manager.clone(),
        identity: direct_host_identity("gateway.local:10022"),
    };
    assert!(direct.check_server_key(changed_key.public_key()).await.unwrap());
    let pins: HashMap<String, String> = serde_json::from_slice(
        &tokio::fs::read(&manager.pins_path).await.unwrap(),
    )
    .unwrap();
    assert_eq!(pins.len(), 2);
    assert!(manager
        .verify_update_host_key("https://platform", "field", first_key.public_key())
        .await
        .is_ok());

    tokio::fs::write(&manager.pins_path, b"invalid json").await.unwrap();
    assert!(matches!(
        handler.check_server_key(first_key.public_key()).await.unwrap_err(),
        SshHandshakeError::HostTrust(message) if message.contains("信任记录损坏")
    ));
    assert_eq!(tokio::fs::read(&manager.pins_path).await.unwrap().as_slice(), b"invalid json");
    let _ = tokio::fs::remove_file(&manager.pins_path).await;
}

struct Echo {
    pins_path: PathBuf,
    width: Arc<AtomicU32>,
    pending: HashMap<russh::ChannelId, russh::Channel<russh::server::Msg>>,
    shell: Option<russh::ChannelId>,
    sftp_rejected: bool,
    log_replies: VecDeque<LogReply>,
    log_channels: HashMap<russh::ChannelId, LogReply>,
    follow_channel: Option<russh::ChannelId>,
    follow_stopped: Option<oneshot::Sender<()>>,
}
impl russh::server::Handler for Echo {
    type Error = russh::Error;
    async fn auth_password(
        &mut self,
        user: &str,
        password: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        assert!(self.pins_path.is_file(), "发送密码前应持久化主机指纹");
        Ok(if user == "test" && password == "test-password" {
            russh::server::Auth::Accept
        } else {
            russh::server::Auth::reject()
        })
    }
    async fn channel_open_session(
        &mut self,
        channel: russh::Channel<russh::server::Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        self.pending.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }
    async fn pty_request(
        &mut self,
        channel: russh::ChannelId,
        _term: &str,
        cols: u32,
        _rows: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        self.width.store(cols, Ordering::SeqCst);
        session.channel_success(channel)?;
        Ok(())
    }
    async fn shell_request(
        &mut self,
        channel: russh::ChannelId,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        self.pending.remove(&channel);
        self.shell = Some(channel);
        session.channel_success(channel)?;
        Ok(())
    }
    async fn subsystem_request(
        &mut self,
        id: russh::ChannelId,
        name: &str,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        let channel = self.pending.remove(&id).unwrap();
        assert_eq!(name, "sftp");
        if !self.sftp_rejected {
            self.sftp_rejected = true;
            session.channel_failure(id)?;
        } else {
            session.channel_success(id)?;
            tokio::spawn(russh_sftp::server::run(channel.into_stream(), TestDirectory::default()));
        }
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: russh::ChannelId,
        command: &[u8],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        let command = std::str::from_utf8(command).unwrap();
        if command.ends_with(r#" mskdsp-log-follow '/data/test ;'\''日志.LOG' 131072"#) {
            assert!(self.pending.remove(&channel).is_some());
            self.follow_channel = Some(channel);
            session.channel_success(channel)?;
            session.data(channel, b"mskdsp-log:trun".to_vec())?;
            session.data(channel, b"cated\npartial".to_vec())?;
            let mut data = b" line\n".to_vec();
            data.push("初".as_bytes()[0]);
            session.data(channel, data)?;
            session.data(channel, "初始日志\n".as_bytes()[1..].to_vec())?;
            return Ok(());
        }
        if command.ends_with(" mskdsp-log-follow '/data/tail-unsupported.log' 131072") {
            assert!(self.pending.remove(&channel).is_some());
            session.channel_success(channel)?;
            session.data(channel, b"mskdsp-log:full\n".to_vec())?;
            session.extended_data(channel, 1, b"tail: unrecognized option '-F'\n".to_vec())?;
            session.eof(channel)?;
            session.exit_status_request(channel, 1)?;
            session.close(channel)?;
            return Ok(());
        }
        let arguments = format!(" mskdsp-log-snapshot '{ACTIVE_LOG}'");
        assert!(command.ends_with(arguments.as_str()), "unexpected log download arguments");
        assert!(self.pending.remove(&channel).is_some());
        let reply = self.log_replies.pop_front().expect("unexpected log download request");
        assert!(self.log_channels.insert(channel, reply).is_none());
        session.channel_success(channel)?;
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: russh::ChannelId,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        if self.follow_channel == Some(channel) {
            self.follow_channel = None;
            self.follow_stopped.take().unwrap().send(()).unwrap();
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)?;
        }
        if let Some(reply) = self.log_channels.remove(&channel) {
            // 客户端关闭命令的输入后，仍可从输出接收拆包的长度行和日志字节。
            let size = format!("{}\n", reply.size);
            let (header_start, header_end) = size.as_bytes().split_at(1);
            let (payload_start, payload_end) = LOG_BYTES.split_at(2);
            session.data(channel, header_start.to_vec())?;
            let mut data = header_end.to_vec();
            data.extend_from_slice(payload_start);
            session.data(channel, data)?;
            session.data(channel, payload_end.to_vec())?;
            session.exit_status_request(channel, reply.exit_status)?;
            session.eof(channel)?;
            session.close(channel)?;
        }
        Ok(())
    }
    async fn window_change_request(
        &mut self,
        _channel: russh::ChannelId,
        cols: u32,
        _rows: u32,
        _pix_width: u32,
        _pix_height: u32,
        _session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        self.width.store(cols, Ordering::SeqCst);
        Ok(())
    }
    async fn data(
        &mut self,
        channel: russh::ChannelId,
        data: &[u8],
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        if self.shell != Some(channel) {
            return Ok(());
        }
        if data == b"log-append" {
            if let Some(follow_channel) = self.follow_channel {
                session.extended_data(follow_channel, 1, b"log replaced\n".to_vec())?;
                session.data(follow_channel, "新增日志\n".as_bytes().to_vec())?;
            }
        }
        if data == b"exit" {
            session.exit_status_request(channel, 0)?;
            session.data(channel, b"last".to_vec())?;
            session.eof(channel)?;
            session.close(channel)?;
        } else {
            session.data(channel, data.to_vec())?;
        }
        Ok(())
    }
}

const DOWNLOAD_BYTES: &[u8] = &[0, 1, 127, 128, 255];
const DELETE_DIR: &str = "/delete tree;*";
const DELETE_FILE: &str = "/delete tree;*/日志 ;*.bin";
const DELETE_LINK: &str = "/delete tree;*/外部链接";
const ACTIVE_LOG: &str = "/data/mskdsp/log/ModbusRTU/ModbusRTU.log";
const LOG_BYTES: &[u8] = b"\x00\x01\x7f\x80\xff\nlog\r\n!";

#[derive(Clone, Copy)]
struct LogReply {
    size: usize,
    exit_status: u32,
}

#[derive(Default)]
struct TestDirectory {
    read: bool,
    directory_reads: usize,
    delete_read: bool,
    delete_read_finished: bool,
    deleted: Vec<String>,
}

impl russh_sftp::server::Handler for TestDirectory {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        if path == "/paged" {
            return Ok(Name { id, files: vec![File::dummy("/paged")] });
        }
        assert_eq!(path, ".");
        Ok(Name { id, files: vec![File::dummy("/home/test")] })
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
        let handle = match path.as_str() {
            "/home/test" => "dir",
            "/paged" => {
                self.directory_reads = 0;
                "paged"
            }
            DELETE_DIR => "delete-dir",
            _ => panic!("unexpected directory: {path}"),
        };
        Ok(Handle { id, handle: handle.into() })
    }

    async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, Self::Error> {
        if handle == "paged" {
            let names = match self.directory_reads {
                0 => vec![".", "..", "a", "b", "c"],
                1 => vec!["d", "e"],
                _ => return Err(StatusCode::Eof),
            };
            self.directory_reads += 1;
            return Ok(Name { id, files: names.into_iter().map(File::dummy).collect() });
        }
        if handle == "delete-dir" {
            if std::mem::replace(&mut self.delete_read, true) {
                self.delete_read_finished = true;
                return Err(StatusCode::Eof);
            }
            let files = [(DELETE_FILE, 0o100644), (DELETE_LINK, 0o120777)]
                .into_iter()
                .map(|(path, permissions)| File {
                    attrs: FileAttributes { permissions: Some(permissions), ..FileAttributes::empty() },
                    ..File::dummy(path.rsplit('/').next().unwrap())
                })
                .collect();
            return Ok(Name { id, files });
        }
        assert_eq!(handle, "dir");
        if std::mem::replace(&mut self.read, true) {
            return Err(StatusCode::Eof);
        }
        let attrs = FileAttributes {
            permissions: Some(0o100644),
            size: Some(123),
            atime: Some(1),
            mtime: Some(2),
            ..FileAttributes::empty()
        };
        let file = File { attrs, ..File::dummy("日志.log") };
        Ok(Name { id, files: vec![File::dummy("."), file] })
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        if self.deleted.contains(&path) {
            return Err(StatusCode::NoSuchFile);
        }
        let permissions = match path.as_str() {
            "/fixture.bin" => return self.fstat(id, "fixture-file".into()).await,
            "/data" | "/data/mskdsp" | "/data/mskdsp/log" | "/data/mskdsp/log/ModbusRTU" => 0o40755,
            ACTIVE_LOG => 0o100644,
            DELETE_DIR => 0o40755,
            DELETE_FILE | "/linked-parent/fixture.bin" => 0o100644,
            DELETE_LINK | "/linked-parent" => 0o120777,
            _ => return Err(StatusCode::NoSuchFile),
        };
        Ok(Attrs {
            id,
            attrs: FileAttributes { permissions: Some(permissions), ..FileAttributes::empty() },
        })
    }

    async fn remove(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
        match path.as_str() {
            DELETE_FILE | DELETE_LINK => assert!(self.delete_read_finished),
            "/fixture.bin" => {}
            _ => panic!("unexpected deletion: {path}"),
        }
        self.deleted.push(path);
        Ok(ok_sftp(id))
    }

    async fn rmdir(&mut self, id: u32, path: String) -> Result<Status, Self::Error> {
        assert_eq!(path, DELETE_DIR);
        assert_eq!(self.deleted.len(), 2);
        assert!(self.deleted.iter().any(|path| path == DELETE_FILE));
        assert!(self.deleted.iter().any(|path| path == DELETE_LINK));
        self.deleted.push(path);
        Ok(ok_sftp(id))
    }

    async fn fstat(&mut self, id: u32, handle: String) -> Result<Attrs, Self::Error> {
        assert_eq!(handle, "fixture-file");
        Ok(Attrs {
            id,
            attrs: FileAttributes {
                permissions: Some(0o100644),
                size: Some(DOWNLOAD_BYTES.len() as u64),
                atime: Some(1),
                mtime: Some(2),
                ..FileAttributes::empty()
            },
        })
    }

    async fn open(
        &mut self,
        id: u32,
        path: String,
        flags: OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        assert_eq!(flags.bits(), OpenFlags::READ.bits());
        assert_eq!(path, "/fixture.bin");
        Ok(Handle { id, handle: "fixture-file".into() })
    }

    async fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        assert_eq!(handle, "fixture-file");
        let start = usize::try_from(offset).map_err(|_| StatusCode::Eof)?;
        if start >= DOWNLOAD_BYTES.len() {
            return Err(StatusCode::Eof);
        }
        if start == 0 {
            // 让首个数据块跨过进度节流间隔，验证传输中的快照。
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let end = start.saturating_add(len as usize).min(DOWNLOAD_BYTES.len());
        Ok(Data { id, data: DOWNLOAD_BYTES[start..end].to_vec() })
    }

    async fn close(&mut self, id: u32, handle: String) -> Result<Status, Self::Error> {
        assert!(matches!(handle.as_str(), "dir" | "fixture-file" | "delete-dir" | "paged"));
        Ok(ok_sftp(id))
    }
}

fn ok_sftp(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: String::new(),
        language_tag: String::new(),
    }
}

#[tokio::test]
async fn real_localhost_ssh_supports_terminal_and_retryable_sftp_on_one_login() {
    let (manager, events, mut output) = fixture();
    let private_key = key(3);
    let pins_path = manager.pins_path.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let width = Arc::new(AtomicU32::new(0));
    let server_width = width.clone();
    let log_cases = [
        (LogReply { size: LOG_BYTES.len(), exit_status: 0 }, None),
        (
            LogReply { size: LOG_BYTES.len() + 1, exit_status: 0 },
            Some("设备返回的日志长度与初始长度不一致"),
        ),
        (
            LogReply { size: LOG_BYTES.len(), exit_status: 1 },
            Some("设备读取日志失败"),
        ),
    ];
    let log_replies = log_cases.iter().map(|(reply, _)| *reply).collect();
    let (follow_stopped, follow_eof) = oneshot::channel();
    let config = Arc::new(russh::server::Config {
        keys: vec![private_key],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let server = tokio::spawn(async move {
        let socket = listener.accept().await.unwrap().0;
        let _ = russh::server::run_stream(
            config,
            socket,
            Echo {
                pins_path,
                width: server_width,
                pending: HashMap::new(),
                shell: None,
                sftp_rejected: false,
                log_replies,
                log_channels: HashMap::new(),
                follow_channel: None,
                follow_stopped: Some(follow_stopped),
            },
        )
        .await
        .unwrap()
        .await;
    });
    let (input, rx) = mpsc::channel(8);
    let (files, file_requests) = mpsc::channel(4);
    let (mut log_follows, log_connection) = ssh_log_follow::Session::new();
    let handler = verifier(manager.clone());
    let output_budget = Arc::new(Semaphore::new(8));
    let client = tokio::spawn(ssh_session(
        address,
        "test".into(),
        "test-password".into(),
        80,
        24,
        handler,
        SshChannels {
            input: rx,
            files: file_requests,
            log_connection,
            events,
            output_budget: output_budget.clone(),
        },
    ));
    assert!(matches!(
        timeout(Duration::from_secs(5), output.recv())
            .await
            .unwrap(),
        Some(SshEvent::Connected)
    ));
    let (reply, response) = oneshot::channel();
    files.send(FileRequest::ReadDir { path: None, window: None, reply }).await.unwrap();
    let rejected = timeout(Duration::from_secs(3), response).await.unwrap().unwrap();
    assert!(matches!(rejected, Err(error) if error.contains("拒绝了 SFTP 服务")));

    let request = log_follows.start("first").unwrap().unwrap();
    let (log_events, mut log_output) = mpsc::channel(8);
    let events = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            log_events.try_send(serde_json::from_str::<serde_json::Value>(&json).unwrap()).unwrap();
        }
        Ok(())
    });
    let (mut reply, keep_open) = oneshot::channel();
    let follow = tokio::spawn(async move {
        request.run("/data/test ;'日志.LOG".into(), events, &mut reply).await
    });
    assert_eq!(
        timeout(Duration::from_secs(3), log_output.recv()).await.unwrap().unwrap(),
        serde_json::json!({"type": "started"})
    );
    let mut initial = String::new();
    timeout(Duration::from_secs(3), async {
        while !initial.ends_with('\n') {
            let event = log_output.recv().await.unwrap();
            assert_eq!(event["type"], "data");
            initial.push_str(event["text"].as_str().unwrap());
        }
    }).await.unwrap();
    assert_eq!(initial, "初始日志\n");

    let (reply, response) = oneshot::channel();
    files.send(FileRequest::ReadDir { path: None, window: None, reply }).await.unwrap();
    input.send(SshInput::Resize(132, 40)).await.unwrap();
    input
        .send(SshInput::Data(vec![0, 1, 127, 255]))
        .await
        .unwrap();
    assert!(
        matches!(timeout(Duration::from_secs(3), output.recv()).await.unwrap(), Some(SshEvent::Data { bytes }) if bytes == [0, 1, 127, 255])
    );
    let directory = timeout(Duration::from_secs(3), response).await.unwrap().unwrap().unwrap();
    assert_eq!(serde_json::to_value(directory).unwrap(), serde_json::json!({
        "path": "/home/test",
        "entries": [{"name": "日志.log", "kind": "file", "size": 123, "modified_at": 2}]
    }));

    // 首次只取窗口，向前补读和向后命中都沿用同一 SFTP 句柄，刷新后拒绝旧版本。
    let page = |offset, limit, revision: Option<String>| {
        let files = files.clone();
        async move {
            let (reply, response) = oneshot::channel();
            files.send(FileRequest::ReadDir {
                path: Some("/paged".into()),
                window: Some(DirectoryWindow { offset, limit, revision }),
                reply,
            }).await.unwrap();
            timeout(Duration::from_secs(3), response).await.unwrap().unwrap()
                .map(|listing| serde_json::to_value(listing).unwrap())
        }
    };
    let first = page(0, 2, None).await.unwrap();
    assert_eq!(first["entries"].as_array().unwrap().len(), 2);
    assert_eq!(first["entries"][0]["name"], "a");
    assert_eq!(first["has_more"], true);
    let revision = Some(first["revision"].as_str().unwrap().to_owned());
    let last = page(2, 6, revision.clone()).await.unwrap();
    assert_eq!(last["total"], 5);
    assert_eq!(last["has_more"], false);
    assert_eq!(last["entries"][0]["name"], "c");
    assert_eq!(last["entries"][2]["name"], "e");
    assert_eq!(page(1, 1, revision.clone()).await.unwrap()["entries"][0]["name"], "b");
    assert_ne!(page(0, 1, None).await.unwrap()["revision"], first["revision"]);
    assert!(page(0, 1, revision).await.is_err());

    input.send(SshInput::Data(b"log-append".to_vec())).await.unwrap();
    assert!(matches!(
        timeout(Duration::from_secs(3), output.recv()).await.unwrap(),
        Some(SshEvent::Data { bytes }) if bytes == b"log-append"
    ));
    output_budget.add_permits(1);
    let mut appended = String::new();
    let mut status = None;
    timeout(Duration::from_secs(3), async {
        while !appended.ends_with('\n') || status.is_none() {
            let event = log_output.recv().await.unwrap();
            match event["type"].as_str().unwrap() {
                "data" => appended.push_str(event["text"].as_str().unwrap()),
                "status" => status = event["message"].as_str().map(str::to_owned),
                other => panic!("unexpected follow event: {other}"),
            }
        }
    }).await.unwrap();
    assert_eq!(appended, "新增日志\n");
    assert_eq!(status.as_deref(), Some("log replaced"));
    assert!(!follow.is_finished());
    log_follows.stop("first".into());
    timeout(Duration::from_secs(3), follow_eof).await.unwrap().unwrap();
    timeout(Duration::from_secs(3), follow).await.unwrap().unwrap().unwrap();
    drop(keep_open);

    let request = log_follows.start("unsupported").unwrap().unwrap();
    let (mut reply, _keep_open) = oneshot::channel();
    let error = timeout(
        Duration::from_secs(3),
        request.run("/data/tail-unsupported.log".into(), Channel::new(|_| Ok(())), &mut reply),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert!(error.contains("tail: unrecognized option '-F'"));

    // 下载沿用认证后的 SFTP 通道，原样写入二进制并保留已有同名文件。
    let downloads = manager.pins_path.with_extension("downloads");
    tokio::fs::create_dir(&downloads).await.unwrap();
    let existing = downloads.join("fixture.bin");
    tokio::fs::write(&existing, b"keep existing").await.unwrap();
    let download_events = Arc::new(Mutex::new(Vec::new()));
    let received_events = Arc::clone(&download_events);
    let progress = Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(json) = body {
            let event: serde_json::Value = serde_json::from_str(&json).unwrap();
            let saving = event["saving"].as_bool() == Some(true);
            received_events.lock().push(event);
            if saving {
                // 界面在保存前离开时，通知失败也应继续保存。
                return Err(tauri::Error::WebviewNotFound);
            }
        }
        Ok(())
    });
    let (reply, response) = oneshot::channel();
    files
        .send(FileRequest::Download {
            path: "/fixture.bin".into(),
            downloads: downloads.clone(),
            progress,
            reply,
        })
        .await
        .unwrap();
    let downloaded = timeout(Duration::from_secs(10), response)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    {
        let events = download_events.lock();
        assert_eq!(events.first().unwrap(), &serde_json::json!({
            "downloaded_bytes": 0,
            "completed_files": 0,
            "current_file": null,
            "saving": false,
        }));
        assert!(events.contains(&serde_json::json!({
            "downloaded_bytes": DOWNLOAD_BYTES.len(),
            "completed_files": 0,
            "current_file": {
                "path": "/fixture.bin",
                "downloaded_bytes": DOWNLOAD_BYTES.len(),
                "total_bytes": DOWNLOAD_BYTES.len(),
            },
            "saving": false,
        })));
        assert_eq!(events.last().unwrap(), &serde_json::json!({
            "downloaded_bytes": DOWNLOAD_BYTES.len(),
            "completed_files": 1,
            "current_file": null,
            "saving": true,
        }));
        assert_eq!(
            events.iter().filter(|event| event["saving"].as_bool() == Some(true)).count(),
            1
        );
    }
    assert_eq!(tokio::fs::read(&existing).await.unwrap().as_slice(), b"keep existing");
    assert_eq!(tokio::fs::read(&downloaded).await.unwrap(), DOWNLOAD_BYTES);
    assert_eq!(
        tokio::fs::canonicalize(downloaded.parent().unwrap()).await.unwrap(),
        tokio::fs::canonicalize(&downloads).await.unwrap()
    );
    tokio::fs::remove_file(&downloaded).await.unwrap();
    tokio::fs::remove_file(&existing).await.unwrap();

    // 活动日志使用同一登录下的命令通道，长度不符或退出失败时清理本地暂存。
    for (_, expected_error) in log_cases {
        let (reply, response) = oneshot::channel();
        files
            .send(FileRequest::Download {
                path: ACTIVE_LOG.into(),
                downloads: downloads.clone(),
                progress: Channel::new(|_| Ok(())),
                reply,
            })
            .await
            .unwrap();
        let result = timeout(Duration::from_secs(10), response).await.unwrap().unwrap();
        let expected = downloads.join("ModbusRTU.log");
        if let Some(expected_error) = expected_error {
            assert!(matches!(result, Err(error) if error.contains(expected_error)));
            let mut entries = tokio::fs::read_dir(&downloads).await.unwrap();
            assert!(entries.next_entry().await.unwrap().is_none());
        } else {
            assert_eq!(result.unwrap(), expected);
            assert_eq!(tokio::fs::read(&expected).await.unwrap(), LOG_BYTES);
            tokio::fs::remove_file(&expected).await.unwrap();
        }
    }
    tokio::fs::remove_dir(&downloads).await.unwrap();

    // Reject root, traversal, stale entry types and linked ancestors before removing anything.
    for (path, kind, message) in [
        ("/", DeleteKind::Directory, "根目录"),
        ("/other/../fixture.bin", DeleteKind::File, "绝对路径"),
        ("/fixture.bin", DeleteKind::Directory, "类型已变化"),
        ("/linked-parent/fixture.bin", DeleteKind::File, "包含链接"),
    ] {
        let (reply, response) = oneshot::channel();
        files.send(FileRequest::Delete { path: path.into(), kind, reply }).await.unwrap();
        let result = timeout(Duration::from_secs(3), response).await.unwrap().unwrap();
        assert!(matches!(result, Err(error) if error.contains(message)));
    }
    // Preserve literal paths and remove nested links as entries before removing the directory.
    for (path, kind) in [(DELETE_DIR, DeleteKind::Directory), ("/fixture.bin", DeleteKind::File)] {
        let (reply, response) = oneshot::channel();
        files.send(FileRequest::Delete { path: path.into(), kind, reply }).await.unwrap();
        timeout(Duration::from_secs(3), response).await.unwrap().unwrap().unwrap();
    }

    assert_eq!(width.load(Ordering::SeqCst), 132);
    output_budget.add_permits(1);
    for byte in b'a'..=b'j' {
        input.send(SshInput::Data(vec![byte])).await.unwrap();
    }
    for byte in b'a'..=b'h' {
        assert!(
            matches!(timeout(Duration::from_secs(3), output.recv()).await.unwrap(), Some(SshEvent::Data { bytes }) if bytes == [byte])
        );
    }
    assert!(
        timeout(Duration::from_millis(100), output.recv())
            .await
            .is_err(),
        "未消费输出最多积压八块"
    );
    output_budget.add_permits(2);
    for byte in b'i'..=b'j' {
        assert!(
            matches!(timeout(Duration::from_secs(3), output.recv()).await.unwrap(), Some(SshEvent::Data { bytes }) if bytes == [byte])
        );
    }
    output_budget.add_permits(8);
    input.send(SshInput::Data(b"exit".to_vec())).await.unwrap();
    assert!(
        matches!(timeout(Duration::from_secs(3), output.recv()).await.unwrap(), Some(SshEvent::Data { bytes }) if bytes == b"last")
    );
    timeout(Duration::from_secs(3), client)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    server.abort();
    let _ = std::fs::remove_file(&manager.pins_path);
}

#[tokio::test]
async fn explicit_close_aborts_pending_ssh_session() {
    let (manager, _, _) = fixture();
    let (tx, _) = mpsc::channel(8);
    let (files, _) = mpsc::channel(4);
    let (log_follows, _) = ssh_log_follow::Session::new();
    let task = tokio::spawn(std::future::pending::<()>());
    let handle = task.abort_handle();
    manager.sessions.lock().insert(
        "one".into(),
        SshSession {
            input: tx,
            files,
            log_follows,
            task,
            output_budget: Arc::new(Semaphore::new(8)),
        },
    );
    manager.close("one");
    tokio::task::yield_now().await;
    assert!(handle.is_finished());
    assert!(manager.sessions.lock().is_empty());
}
