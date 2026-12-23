use super::stream::{read_header, remaining};
use super::*;
use crate::remote_access::protocol::{
    backup_relay_service_server::{BackupRelayService, BackupRelayServiceServer},
    backup_service_server::{BackupService, BackupServiceServer},
    BackupList, RestorePermit, RestorePreview,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{Request, Response, Status, Streaming};

fn status() -> BackupStatus {
    BackupStatus {
        device_id: "field".into(),
        sha256: "a".repeat(64),
        byte_count: 3,
        schema_version: 1,
        section_count: 2,
        ..Default::default()
    }
}

fn header() -> BackupHeader {
    let current = status();
    BackupHeader {
        purpose: "upload".into(),
        nonce: vec![4; 12],
        device_id: current.device_id,
        sha256: current.sha256,
        byte_count: current.byte_count,
        section_count: current.section_count,
        schema_version: 1,
        ..Default::default()
    }
}

fn frames(header: BackupHeader) -> Vec<BackupFrame> {
    vec![
        BackupFrame {
            header: header.encode_to_vec(),
            data: vec![],
        },
        BackupFrame {
            header: vec![],
            data: vec![5; 19],
        },
    ]
}

#[test]
fn reject_tampered_headers_and_frame_boundaries_before_relaying() {
    let current = status();
    let valid = frames(header());
    for bad in [
        BackupHeader {
            purpose: "restore".into(),
            ..header()
        },
        BackupHeader {
            device_id: "other".into(),
            ..header()
        },
        BackupHeader {
            nonce: vec![0; 11],
            ..header()
        },
        BackupHeader {
            base_id: "later".into(),
            ..header()
        },
        BackupHeader {
            sha256: "b".repeat(64),
            ..header()
        },
        BackupHeader {
            section_count: 3,
            ..header()
        },
        BackupHeader {
            restore: Some(Default::default()),
            ..header()
        },
    ] {
        assert!(read_header(&frames(bad)[0], &Transfer::Upload(&current, "")).is_err());
    }
    for bad in [
        BackupFrame::default(),
        BackupFrame {
            header: vec![0; 4097],
            data: vec![],
        },
        BackupFrame {
            data: vec![1],
            ..valid[0].clone()
        },
    ] {
        assert!(read_header(&bad, &Transfer::Upload(&current, "")).is_err());
    }
    assert!(remaining(&valid[0], 19).is_err());
    assert!(remaining(&BackupFrame::default(), 19).is_err());
    assert!(remaining(&valid[1], 18).is_err());
    assert!(remaining(
        &BackupFrame {
            data: vec![1; 262145],
            ..Default::default()
        },
        400000
    )
    .is_err());
    assert_eq!(remaining(&valid[1], 19).unwrap(), 0);
    for size in [0, 67108865] {
        assert!(!valid_content(&current.sha256, size, 1));
    }
    assert!(valid_content(&current.sha256, 67108864, 1));
    assert!(!valid_content(&"A".repeat(64), 1, 1));
}

#[derive(Default, Clone)]
struct Fixture {
    status: Arc<Mutex<BackupStatus>>,
    latest: Arc<Mutex<Option<BackupRecord>>>,
    uploads: Arc<AtomicUsize>,
    writes: Arc<AtomicUsize>,
    stall_probe: Arc<AtomicBool>,
    probe_started: Arc<tokio::sync::Notify>,
    denied: Arc<Mutex<bool>>,
    corrupt: Arc<Mutex<bool>>,
    reject_apply: Arc<Mutex<bool>>,
}

impl Fixture {
    async fn wait_for_upload(&self) {
        timeout(Duration::from_secs(3), async {
            while self.uploads.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("直连就绪后应自动同步");
    }
}

fn record() -> BackupRecord {
    BackupRecord {
        device_id: "field".into(),
        snapshot_id: "snapshot-1".into(),
        sha256: status().sha256,
        byte_count: 3,
        section_count: 2,
        schema_version: 1,
        via: "relay".into(),
        created_at_ms: 1234,
        ..Default::default()
    }
}

fn bearer<T>(request: &Request<T>) {
    assert_eq!(
        request.metadata().get("authorization").unwrap(),
        "Bearer test-session"
    );
    assert!(request.metadata().get("x-mskdsp-backup-mode").is_none());
}

type Frames = tokio_stream::Iter<std::vec::IntoIter<Result<BackupFrame, Status>>>;
fn stream(header: BackupHeader) -> Frames {
    tokio_stream::iter(frames(header).into_iter().map(Ok).collect::<Vec<_>>())
}

#[tonic::async_trait]
impl BackupService for Fixture {
    async fn get_backup_head(
        &self,
        request: Request<BackupTarget>,
    ) -> Result<Response<BackupHead>, Status> {
        bearer(&request);
        if *self.denied.lock() {
            return Err(Status::permission_denied("hidden-credentials"));
        }
        assert_eq!(request.into_inner().device_id, "field");
        Ok(Response::new(BackupHead {
            latest: self.latest.lock().clone(),
        }))
    }
    async fn list_backups(
        &self,
        request: Request<BackupQuery>,
    ) -> Result<Response<BackupList>, Status> {
        bearer(&request);
        assert_eq!(request.into_inner().search, "001");
        Ok(Response::new(BackupList {
            records: vec![record()],
            has_more: true,
        }))
    }
    async fn upload_backup(
        &self,
        request: Request<Streaming<BackupFrame>>,
    ) -> Result<Response<BackupRecord>, Status> {
        bearer(&request);
        let mut input = request.into_inner();
        for frame in frames(header()) {
            assert_eq!(input.message().await?, Some(frame));
        }
        assert_eq!(input.message().await?, None);
        self.uploads.fetch_add(1, Ordering::SeqCst);
        *self.latest.lock() = Some(record());
        Ok(Response::new(record()))
    }
    type PrepareRestoreStream = Frames;
    async fn prepare_restore(
        &self,
        request: Request<RestoreSelection>,
    ) -> Result<Response<Frames>, Status> {
        bearer(&request);
        Ok(Response::new(stream(BackupHeader {
            purpose: "restore".into(),
            restore: Some(request.into_inner()),
            source_sn: "001".into(),
            target_sn: "002".into(),
            ..header()
        })))
    }
    async fn authorize_restore(
        &self,
        request: Request<RestoreConfirmation>,
    ) -> Result<Response<RestorePermit>, Status> {
        bearer(&request);
        assert_eq!(self.latest.lock().as_ref().unwrap().sha256, status().sha256);
        let mut confirmation = request.into_inner();
        assert!(confirmation.confirmed && confirmation.confirm_replacement);
        if *self.corrupt.lock() {
            confirmation.include_network = !confirmation.include_network;
        }
        Ok(Response::new(RestorePermit {
            confirmation: confirmation.encode_to_vec(),
            mac: vec![1; 32],
        }))
    }
}

#[tonic::async_trait]
impl BackupRelayService for Fixture {
    async fn get_backup_status(
        &self,
        request: Request<BackupProbe>,
    ) -> Result<Response<BackupStatus>, Status> {
        assert!(request.metadata().get("authorization").is_none());
        if self.stall_probe.swap(false, Ordering::SeqCst) {
            self.probe_started.notify_one();
            std::future::pending::<()>().await;
        }
        let mut current = self.status.lock().clone();
        if request.into_inner().prepare_restore {
            current.request_id = "f".repeat(32);
        }
        Ok(Response::new(current))
    }
    type ExportBackupStream = Frames;
    async fn export_backup(
        &self,
        request: Request<BackupExport>,
    ) -> Result<Response<Frames>, Status> {
        let request = request.into_inner();
        assert_eq!(request.device_id, "field");
        assert_eq!(request.base_id, "");
        assert_eq!(request.expected_sha256, status().sha256);
        Ok(Response::new(stream(header())))
    }
    async fn preview_restore(
        &self,
        request: Request<Streaming<BackupFrame>>,
    ) -> Result<Response<RestorePreview>, Status> {
        let mut input = request.into_inner();
        let first = input.message().await?.unwrap();
        let restore = BackupHeader::decode(first.header.as_slice()).unwrap();
        assert_eq!(input.message().await?.unwrap().data.len(), 19);
        assert_eq!(input.message().await?, None);
        Ok(Response::new(RestorePreview {
            selection: restore.restore,
            source_sn: restore.source_sn,
            target_sn: restore.target_sn,
            changes: vec!["控制组".into()],
            network_changed: true,
        }))
    }
    async fn apply_restore(
        &self,
        _: Request<RestorePermit>,
    ) -> Result<Response<RestoreResult>, Status> {
        self.writes.fetch_add(1, Ordering::SeqCst);
        if *self.reject_apply.lock() {
            return Err(Status::aborted("hidden-credentials"));
        }
        Err(Status::unavailable("hidden-credentials"))
    }
    async fn get_restore_result(
        &self,
        request: Request<RestoreLookup>,
    ) -> Result<Response<RestoreResult>, Status> {
        let request = request.into_inner();
        assert_eq!(request.request_id, "f".repeat(32));
        Ok(Response::new(RestoreResult {
            device_id: request.device_id,
            request_id: request.request_id,
            state: "applied".into(),
            message: "hidden-credentials".into(),
        }))
    }
}

async fn fixture() -> (
    AppState,
    Fixture,
    tokio::task::JoinHandle<Result<(), tonic::transport::Error>>,
    tempfile::TempDir,
) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let service = Fixture::default();
    *service.status.lock() = BackupStatus {
        platform_target: address.clone(),
        ..status()
    };
    let mut state = AppState::new(
        address.clone(),
        crate::runtime_paths::RuntimePaths::discover().unwrap(),
    );
    let temporary = tempfile::tempdir().unwrap();
    state.backups = Arc::new(BackupTasks::new(temporary.path().to_path_buf()));
    state.platform_auth = Arc::new(PlatformAuthManager::test_session(format!(
        "http://{address}"
    )));
    let server = tokio::spawn(
        tonic::transport::Server::builder()
            .add_service(crate::remote_access::tests::module_relay(address))
            .add_service(BackupServiceServer::new(service.clone()))
            .add_service(BackupRelayServiceServer::new(service.clone()))
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    (state, service, server, temporary)
}

#[tokio::test]
async fn global_monitor_needs_live_direct_runtime_and_foreground_session_but_no_page_or_serial() {
    let (state, service, server, _temporary) = fixture().await;
    let monitor = tokio::spawn(run_monitor(
        state.backups.clone(),
        state.conn_manager.clone(),
        state.platform_auth.clone(),
    ));
    let generation = state.conn_manager.runtime_generation();
    state.backups.ready(generation);
    tokio::task::yield_now().await;
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    state
        .backups
        .enable(Some(state.platform_auth.remote_credentials().unwrap().2));
    service.wait_for_upload().await;
    let context = Context::capture(&state.conn_manager, &state.platform_auth).unwrap();
    let mut job = context.job().await.unwrap();
    let current = job.probe("", false).await.unwrap();
    job.sync(&current).await.unwrap();
    assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
    *service.denied.lock() = true;
    let err = job.sync(&current).await.err().unwrap();
    assert!(!err.contains("hidden-credentials"));
    *service.denied.lock() = false;
    service.status.lock().platform_target = "other:50000".into();
    assert!(job.probe("", false).await.is_err());
    monitor.abort();
    server.abort();
}

// 旧机不响应时，同址普通刷新不打断请求，切设备必须立即让出传输锁。
#[tokio::test]
async fn switching_target_cancels_stalled_direct_backup_and_new_direct_connection_resumes() {
    for switch_to_remote in [false, true] {
        let (state, service, server, _temporary) = fixture().await;
        let manager = &state.conn_manager;
        let address = manager.manager_addr();
        service.stall_probe.store(true, Ordering::SeqCst);
        let monitor = tokio::spawn(run_monitor(
            state.backups.clone(),
            manager.clone(),
            state.platform_auth.clone(),
        ));
        state.backups.ready(manager.runtime_generation());
        state
            .backups
            .enable(Some(state.platform_auth.remote_credentials().unwrap().2));
        timeout(Duration::from_secs(3), service.probe_started.notified())
            .await
            .expect("旧直连应已进入等待状态");

        let existing = manager.connection_target();
        let ready = state.backups.monitor.subscribe();
        assert!(!manager.set_manager_addr(address.clone()));
        state.backups.ready(manager.runtime_generation());
        assert!(!existing.changes.has_changed().unwrap());
        assert!(!ready.has_changed().unwrap());
        assert!(state.backups.transfer.try_lock().is_err());

        if switch_to_remote {
            let remote = crate::remote_access::RemoteConnection::new(
                crate::remote_access::tests::device(),
                state.platform_auth.clone(),
            )
            .unwrap();
            manager.select_remote(Some(remote)).await;
        } else {
            assert!(manager.set_manager_addr("127.0.0.1:1".into()));
            manager.clear_runtime_cache();
        }
        // 新设备尚未 ready，不能依靠新一轮备份的通知解开旧请求。
        let released = timeout(Duration::from_secs(3), state.backups.transfer.lock())
            .await
            .expect("切换目标后旧请求应立即让出传输锁");
        assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
        drop(released);

        manager.select_direct(address).await;
        state.backups.ready(manager.runtime_generation());
        service.wait_for_upload().await;
        assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
        monitor.abort();
        server.abort();
    }
}

fn confirmation() -> Confirm {
    Confirm {
        request_id: "f".repeat(32),
        confirmed: true,
        confirm_replacement: true,
        include_network: false,
    }
}

async fn preview(state: &AppState) {
    let target = inspect(state).await.unwrap();
    let preview = prepare(
        state,
        Selection {
            source_device_id: "retired".into(),
            snapshot_id: "snapshot-1".into(),
            target: target.key,
        },
    )
    .await
    .unwrap();
    assert_eq!(preview.target_sn, "002");
    assert!(!serde_json::to_string(&preview).unwrap().contains("sha256"));
}

#[tokio::test]
async fn same_digest_with_inconsistent_metadata_cannot_satisfy_the_safety_backup() {
    let (state, service, server, _temporary) = fixture().await;
    for damaged in [
        BackupRecord {
            byte_count: 4,
            ..record()
        },
        BackupRecord {
            section_count: 3,
            ..record()
        },
    ] {
        *service.latest.lock() = Some(damaged);
        assert!(matches!(inspect(&state).await, Err(INVALID)));
        let context = Context::capture(&state.conn_manager, &state.platform_auth).unwrap();
        let mut job = context.job().await.unwrap();
        assert_eq!(job.sync(&status()).await, Err(INVALID));
    }
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn refused_apply_reports_rejection_and_requires_a_new_preview() {
    let (state, service, server, _temporary) = fixture().await;
    preview(&state).await;
    *service.reject_apply.lock() = true;
    let error = apply(&state, confirmation()).await.err().unwrap();
    assert!(error.contains("重新预演"));
    assert!(!error.contains("hidden-credentials"));
    assert!(apply(&state, confirmation()).await.is_err());
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn lost_apply_ack_cannot_be_replayed_and_result_survives_reconnection() {
    let (mut state, service, server, temporary) = fixture().await;
    assert!(!inspect(&state).await.unwrap().has_backup);
    preview(&state).await;
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    let result = apply(&state, confirmation()).await.unwrap();
    assert_eq!(result.state, "uncertain");
    assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
    assert!(apply(&state, confirmation()).await.is_err());
    let files: Vec<_> = std::fs::read_dir(temporary.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(files.len(), 1);
    assert_eq!(
        std::fs::read_to_string(&files[0]).unwrap(),
        confirmation().request_id
    );
    assert!(!files[0]
        .file_name()
        .unwrap()
        .to_string_lossy()
        .contains("field"));
    // 新进程的新会话只能从本地恢复最近一次 ID，不能重建任何可下发的许可。
    state.backups = Arc::new(BackupTasks::new(temporary.path().to_path_buf()));
    state.platform_auth = Arc::new(PlatformAuthManager::test_session(format!(
        "http://{}",
        state.conn_manager.manager_addr()
    )));
    assert!(apply(&state, confirmation()).await.is_err());
    state.conn_manager.clear_runtime_cache();
    let target = inspect(&state).await.unwrap();
    assert!(target.has_backup);
    assert_eq!(
        target.last_request_id.as_deref(),
        Some("ffffffffffffffffffffffffffffffff")
    );
    let result = lookup(&state, target.key, confirmation().request_id)
        .await
        .unwrap();
    assert_eq!(result.state, "applied");
    assert!(!serde_json::to_string(&result)
        .unwrap()
        .contains("hidden-credentials"));
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn replacement_requires_confirmation_current_identity_generation_digest_and_exact_permit() {
    let (state, service, server, temporary) = fixture().await;
    preview(&state).await;
    assert!(apply(
        &state,
        Confirm {
            confirm_replacement: false,
            ..confirmation()
        }
    )
    .await
    .is_err());
    preview(&state).await;
    state.conn_manager.clear_runtime_cache();
    assert!(apply(&state, confirmation()).await.is_err());
    preview(&state).await;
    service.status.lock().device_id = "other".into();
    assert!(apply(&state, confirmation()).await.is_err());
    service.status.lock().device_id = "field".into();
    preview(&state).await;
    service.status.lock().sha256 = "b".repeat(64);
    assert!(apply(&state, confirmation()).await.is_err());
    service.status.lock().sha256 = status().sha256;
    preview(&state).await;
    *service.corrupt.lock() = true;
    assert!(apply(&state, confirmation()).await.is_err());
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    assert_eq!(std::fs::read_dir(temporary.path()).unwrap().count(), 0);
    server.abort();
}

#[tokio::test]
async fn history_checks_login_and_returns_only_display_fields() {
    let (state, _, server, _temporary) = fixture().await;
    let query = || Query {
        device_id: String::new(),
        search: " 001 ".into(),
        offset: 0,
    };
    let history_page = history(&state.platform_auth, query()).await.unwrap();
    let encoded = serde_json::to_value(history_page).unwrap();
    assert_eq!(encoded["has_more"], true);
    assert_eq!(encoded["records"][0]["snapshot_id"], "snapshot-1");
    assert!(encoded["records"][0].get("sha256").is_none());
    preview(&state).await;
    state.platform_auth.logout().await.unwrap();
    assert!(history(&state.platform_auth, query()).await.is_err());
    assert!(apply(&state, confirmation()).await.is_err());
    server.abort();
}

#[tokio::test]
async fn remote_replacement_uses_the_selected_tunnel_and_forbids_network_even_with_forged_ui() {
    let (state, service, server, _temporary) = fixture().await;
    let remote = crate::remote_access::RemoteConnection::new(
        crate::remote_access::tests::device(),
        state.platform_auth.clone(),
    )
    .unwrap();
    // 当前直连地址不可用，预演和同步只能走已选远程设备的 ModuleManager 隧道。
    state.conn_manager.select_direct("127.0.0.1:1".into()).await;
    state.conn_manager.select_remote(Some(remote)).await;
    preview(&state).await;
    assert!(apply(
        &state,
        Confirm {
            include_network: true,
            ..confirmation()
        }
    )
    .await
    .is_err());
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    preview(&state).await;
    let result = apply(&state, confirmation()).await.unwrap();
    assert_eq!(result.state, "uncertain");
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
    assert!(state.conn_manager.is_remote());
    server.abort();
}

#[test]
fn restore_receipt_is_isolated_by_platform_account_and_device_and_replaced_atomically() {
    let temporary = tempfile::tempdir().unwrap();
    let tasks = BackupTasks::new(temporary.path().to_path_buf());
    let original = tasks.receipt("http://a", "user", "field");
    restore::remember(&original, &"a".repeat(32)).unwrap();
    for path in [
        tasks.receipt("http://b", "user", "field"),
        tasks.receipt("http://a", "other", "field"),
        tasks.receipt("http://a", "user", "next"),
    ] {
        assert!(restore::recall(&path).is_none());
    }
    restore::remember(&original, &"b".repeat(32)).unwrap();
    assert_eq!(restore::recall(&original), Some("b".repeat(32)));
    assert!(restore::remember(&original, "invalid").is_err());
    assert_eq!(restore::recall(&original), Some("b".repeat(32)));
    std::fs::write(&original, "a".repeat(33)).unwrap();
    assert!(restore::recall(&original).is_none());
}

#[tokio::test]
async fn cannot_apply_if_the_original_request_id_cannot_be_saved() {
    let (mut state, service, server, temporary) = fixture().await;
    let blocked = temporary.path().join("not-a-directory");
    std::fs::write(&blocked, []).unwrap();
    state.backups = Arc::new(BackupTasks::new(blocked));
    preview(&state).await;
    assert!(apply(&state, confirmation())
        .await
        .err()
        .unwrap()
        .contains("未下发"));
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    server.abort();
}
