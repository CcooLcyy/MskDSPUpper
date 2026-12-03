use super::*;
use russh::client::Handler as _;
use russh::keys::ssh_key::{private::Ed25519Keypair, PrivateKey};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Status, StatusCode,
};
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
    snapshot: Arc<Mutex<SnapshotFixture>>,
    snapshot_channel: Option<russh::ChannelId>,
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
            let directory = TestDirectory { snapshot: self.snapshot.clone(), ..Default::default() };
            tokio::spawn(russh_sftp::server::run(channel.into_stream(), directory));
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
        let arguments = format!(" mskdsp-log-snapshot '{ACTIVE_LOG}' '");
        let (_, directory) = command
            .rsplit_once(arguments.as_str())
            .expect("expected log snapshot command");
        let directory = directory.strip_suffix('\'').unwrap();
        let suffix = directory.strip_prefix("/tmp/.mskdsp-log-snapshot-").unwrap();
        assert_eq!(suffix.len(), 32);
        assert!(suffix.bytes().all(|byte| byte.is_ascii_hexdigit()));
        {
            let mut snapshot = self.snapshot.lock();
            assert!(snapshot.path.replace(format!("{directory}/snapshot")).is_none());
            snapshot.handle_closed = false;
        }
        assert!(self.snapshot_channel.replace(channel).is_none());
        self.pending.remove(&channel);
        session.channel_success(channel)?;
        session.data(channel, b"ready\n".to_vec())?;
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: russh::ChannelId,
        session: &mut russh::server::Session,
    ) -> Result<(), Self::Error> {
        if self.snapshot_channel == Some(channel) {
            self.snapshot_channel = None;
            {
                let mut snapshot = self.snapshot.lock();
                assert!(snapshot.handle_closed, "snapshot cleanup must follow SFTP close");
                assert!(snapshot.path.take().is_some());
                snapshot.cleaned += 1;
            }
            session.exit_status_request(channel, 0)?;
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
const SNAPSHOT_HANDLE: &str = "log-snapshot";

#[derive(Default)]
struct SnapshotFixture {
    path: Option<String>,
    handle_closed: bool,
    cleaned: usize,
    fail_read: bool,
}

#[derive(Default)]
struct TestDirectory {
    read: bool,
    delete_read: bool,
    delete_read_finished: bool,
    deleted: Vec<String>,
    snapshot: Arc<Mutex<SnapshotFixture>>,
}

impl russh_sftp::server::Handler for TestDirectory {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        assert_eq!(path, ".");
        Ok(Name { id, files: vec![File::dummy("/home/test")] })
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
        let handle = match path.as_str() {
            "/home/test" => "dir",
            DELETE_DIR => "delete-dir",
            _ => panic!("unexpected directory: {path}"),
        };
        Ok(Handle { id, handle: handle.into() })
    }

    async fn readdir(&mut self, id: u32, handle: String) -> Result<Name, Self::Error> {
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
        assert!(matches!(handle.as_str(), "fixture-file" | SNAPSHOT_HANDLE));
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
        let handle = if path == "/fixture.bin" {
            "fixture-file"
        } else {
            assert_eq!(Some(path.as_str()), self.snapshot.lock().path.as_deref());
            SNAPSHOT_HANDLE
        };
        Ok(Handle { id, handle: handle.into() })
    }

    async fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        assert!(matches!(handle.as_str(), "fixture-file" | SNAPSHOT_HANDLE));
        if handle == SNAPSHOT_HANDLE && self.snapshot.lock().fail_read {
            return Err(StatusCode::PermissionDenied);
        }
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
        if handle == SNAPSHOT_HANDLE {
            let mut snapshot = self.snapshot.lock();
            assert!(snapshot.path.is_some());
            snapshot.handle_closed = true;
        } else {
            assert!(matches!(handle.as_str(), "dir" | "fixture-file" | "delete-dir"));
        }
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
    let snapshot = Arc::new(Mutex::new(SnapshotFixture::default()));
    let server_snapshot = snapshot.clone();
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
                snapshot: server_snapshot,
                snapshot_channel: None,
            },
        )
        .await
        .unwrap()
        .await;
    });
    let (input, rx) = mpsc::channel(8);
    let (files, file_requests) = mpsc::channel(4);
    let handler = verifier(manager.clone());
    let output_budget = Arc::new(Semaphore::new(8));
    let client = tokio::spawn(ssh_session(
        address,
        "test".into(),
        "test-password".into(),
        80,
        24,
        handler,
        SshChannels { input: rx, files: file_requests, events, output_budget: output_budget.clone() },
    ));
    assert!(matches!(
        timeout(Duration::from_secs(5), output.recv())
            .await
            .unwrap(),
        Some(SshEvent::Connected)
    ));
    let (reply, response) = oneshot::channel();
    files.send(FileRequest::ReadDir { path: None, reply }).await.unwrap();
    let rejected = timeout(Duration::from_secs(3), response).await.unwrap().unwrap();
    assert!(matches!(rejected, Err(error) if error.contains("拒绝了 SFTP 服务")));

    let (reply, response) = oneshot::channel();
    files.send(FileRequest::ReadDir { path: None, reply }).await.unwrap();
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

    for (index, fail_read) in [false, true].into_iter().enumerate() {
        snapshot.lock().fail_read = fail_read;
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
        if fail_read {
            assert!(matches!(result, Err(error) if error.contains("读取远程文件失败")));
            let mut entries = tokio::fs::read_dir(&downloads).await.unwrap();
            assert!(entries.next_entry().await.unwrap().is_none());
        } else {
            assert_eq!(result.unwrap(), expected);
            assert_eq!(tokio::fs::read(&expected).await.unwrap(), DOWNLOAD_BYTES);
            tokio::fs::remove_file(&expected).await.unwrap();
        }
        let state = snapshot.lock();
        assert_eq!(state.cleaned, index + 1);
        assert!(state.path.is_none());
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
    let task = tokio::spawn(std::future::pending::<()>());
    let handle = task.abort_handle();
    manager.sessions.lock().insert(
        "one".into(),
        SshSession {
            input: tx,
            files,
            task,
            output_budget: Arc::new(Semaphore::new(8)),
        },
    );
    manager.close("one");
    tokio::task::yield_now().await;
    assert!(handle.is_finished());
    assert!(manager.sessions.lock().is_empty());
}
