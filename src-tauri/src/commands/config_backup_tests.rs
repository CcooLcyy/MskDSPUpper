use super::stream::{read_header, remaining};
use super::*;
use crate::remote_access::protocol::{
    backup_relay_service_server::{BackupRelayService, BackupRelayServiceServer},
    backup_service_server::{BackupService, BackupServiceServer},
    BackupDevice, BackupList, RestorePermit, RestorePreview, RestoreSupplementRequest,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{Request, Response, Status, Streaming};

// 固定协议取值，避免与实现共用位运算导致错误相互抵消。
const ALL_BUSINESS: u32 = 4088;
const RTU: u32 = 16;
const AGC: u32 = 128;
const ROUTES: u32 = 2048;
const STARTUP: u32 = 4096;
const RELATED: u32 = 8192;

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
    let mut output = vec![BackupFrame {
        header: header.encode_to_vec(),
        data: vec![],
    }];
    let mut left = header.byte_count as usize + 16;
    while left > 0 {
        let size = left.min(262_144);
        output.push(BackupFrame {
            header: vec![],
            data: vec![5; size],
        });
        left -= size;
    }
    output
}

#[test]
fn rpc_errors_identify_the_failing_peer_without_exposing_the_response() {
    for step in [
        Step::Head,
        Step::History,
        Step::Prepare,
        Step::Upload,
        Step::Authorize,
    ] {
        let reason = step.error(Status::unavailable("hidden-credentials"));
        assert!(reason.contains("平台"));
        assert!(!reason.contains("hidden-credentials"));
    }
    for step in [Step::Probe, Step::Preview, Step::Export, Step::Lookup] {
        let reason = step.error(Status::unavailable("hidden-credentials"));
        assert!(reason.contains("下位机"));
        assert!(!reason.contains("hidden-credentials"));
    }
    let mut wrong_code = Status::unavailable("hidden-credentials");
    wrong_code
        .metadata_mut()
        .insert("x-mskdsp-backup-reason", "busy".parse().unwrap());
    assert!(!busy_before_write(&wrong_code));
    let restart = Step::Probe.error(Status::already_exists("hidden-credentials"));
    assert!(restart.contains("重启"));
    let unsupported = Step::Preview.error(Status::data_loss("hidden-credentials"));
    assert!(unsupported.contains("分项恢复") && !unsupported.contains("hidden-credentials"));
    for step in [Step::Prepare, Step::Preview] {
        let reason = step.error(Status::invalid_argument("hidden-credentials"));
        assert!(reason.contains("升级") && !reason.contains("hidden-credentials"));
    }
}

fn conflict_status(code: Code, detail: &[u8]) -> Status {
    let mut status = Status::new(code, "hidden-credentials");
    status.metadata_mut().insert_bin(
        "x-mskdsp-restore-conflict-bin",
        tonic::metadata::BinaryMetadataValue::from_bytes(detail),
    );
    status
}

#[test]
fn only_a_single_bounded_preview_conflict_can_reach_the_ui() {
    let detail = "恢复冲突：Modbus RTU 连接 01 缺少有功反馈点";
    let mut status = conflict_status(Code::FailedPrecondition, detail.as_bytes());
    assert_eq!(error::preview_conflict(&status).as_deref(), Some(detail));
    assert!(!Step::Lookup.error(status.clone()).contains(detail));
    status.metadata_mut().append_bin(
        "x-mskdsp-restore-conflict-bin",
        tonic::metadata::BinaryMetadataValue::from_bytes(detail.as_bytes()),
    );
    assert!(error::preview_conflict(&status).is_none());
    assert!(error::preview_conflict(&conflict_status(Code::Aborted, detail.as_bytes())).is_none());
    let oversized = detail.repeat(30);
    for invalid in [
        "内部异常".as_bytes(),
        "恢复冲突：".as_bytes(),
        "恢复冲突：断行\n".as_bytes(),
        b"\xff",
        oversized.as_bytes(),
    ] {
        let status = conflict_status(Code::FailedPrecondition, invalid);
        assert!(error::preview_conflict(&status).is_none());
    }
}

#[test]
fn supplements_require_fresh_data_for_each_selected_scope() {
    use super::supplement::require_ready;
    assert!(require_ready(1, "", "", true, false).is_err());
    assert!(require_ready(2, "missing", "unavailable", true, false).is_ok());
    assert!(require_ready(2, "error", "ready", false, true).is_ok());
    assert!(require_ready(2, "ready", "stale", true, true).is_err());
    assert!(require_ready(2, "ready", "ready", true, true).is_ok());
}

fn seal_supplement(request: &RestoreSupplementRequest, mut message: Vec<u8>) -> Vec<u8> {
    use ring::{aead, hmac};
    use sha2::{Digest, Sha256};
    let id = &request.selection.as_ref().unwrap().request_id;
    let key = hmac::Key::new(
        hmac::HMAC_SHA256,
        format!("{:x}", Sha256::digest(b"test-session")).as_bytes(),
    );
    let secret = hmac::sign(
        &key,
        format!("mskdsp/config-backup/v1/supplement/{id}").as_bytes(),
    );
    let cipher =
        aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, secret.as_ref()).unwrap());
    cipher
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key([1; 12]),
            aead::Aad::from(request.encode_to_vec()),
            &mut message,
        )
        .unwrap();
    message
}

#[test]
fn supplement_authentication_covers_user_session_selection_and_flags() {
    let mut request = RestoreSupplementRequest {
        selection: Some(RestoreSelection {
            request_id: "a".repeat(32),
            scope_mask: Some(3 | RTU),
            ..Default::default()
        }),
        include_dispatch: true,
        include_vertical: false,
    };
    let message = seal_supplement(&request, b"fixture".to_vec());
    let open = |r: &RestoreSupplementRequest, token: &str| {
        let mut bytes = message.clone();
        supplement::unseal(token, r, [1; 12], &mut bytes).map(|_| bytes)
    };
    assert_eq!(open(&request, "test-session").unwrap(), b"fixture");
    assert!(open(&request, "other").is_err());
    request.selection.as_mut().unwrap().scope_mask = Some(2);
    assert!(open(&request, "test-session").is_err());
    request.selection.as_mut().unwrap().scope_mask = Some(3 | RTU | STARTUP);
    assert!(open(&request, "test-session").is_err());
    request.selection.as_mut().unwrap().scope_mask = Some(3 | RTU);
    request.include_vertical = true;
    assert!(open(&request, "test-session").is_err());
}

#[test]
fn relay_requires_v2_states_to_match_the_dsp_and_upload_receipt() {
    let mut current = status();
    current.schema_version = 2;
    current.address_state = "ready".into();
    current.device_state = "unavailable".into();
    let mut upload = header();
    upload.schema_version = 2;
    upload.address_state = current.address_state.clone();
    upload.device_state = current.device_state.clone();
    let mut saved = record();
    saved.schema_version = 2;
    saved.address_state = current.address_state.clone();
    saved.device_state = current.device_state.clone();
    assert!(read_header(&frames(upload.clone())[0], &Transfer::Upload(&current, "")).is_ok());
    assert_eq!(synchronized(Some(&saved), &current), Ok(true));
    upload.device_state = "ready".into();
    saved.address_state = "missing".into();
    assert!(read_header(&frames(upload)[0], &Transfer::Upload(&current, "")).is_err());
    assert!(synchronized(Some(&saved), &current).is_err());
    assert!(!stream::valid_states(2, "ready", ""));
    assert!(!stream::valid_states(1, "ready", "ready"));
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

#[derive(Clone, Copy, Default)]
enum ApplyReply {
    #[default]
    Lost,
    Rejected,
    Busy,
    UnmarkedLimit,
    Pending,
}

#[derive(Default, Clone)]
struct Fixture {
    status: Arc<Mutex<BackupStatus>>,
    reasons: Arc<Mutex<Vec<&'static str>>>,
    latest: Arc<Mutex<Option<BackupRecord>>>,
    device_query: Arc<Mutex<Option<BackupDeviceQuery>>>,
    device_reply: Arc<Mutex<Option<BackupDeviceList>>>,
    uploads: Arc<AtomicUsize>,
    writes: Arc<AtomicUsize>,
    stall_probe: Arc<AtomicBool>,
    probe_started: Arc<tokio::sync::Notify>,
    denied: Arc<Mutex<bool>>,
    corrupt: Arc<Mutex<bool>>,
    apply_reply: Arc<Mutex<ApplyReply>>,
    missing_head: Arc<AtomicBool>,
    missing_result: Arc<AtomicBool>,
    large_restore: Arc<AtomicBool>,
    same_device: Arc<AtomicBool>,
    dispatch_missing: Arc<AtomicBool>,
    accepted_scope: Arc<Mutex<Option<u32>>>,
    conflict: Arc<AtomicBool>,
    result_scope: Arc<Mutex<u32>>,
    lookup_state: Arc<Mutex<Option<&'static str>>>,
    supplements: Arc<AtomicUsize>,
    lookups: Arc<AtomicUsize>,
}

impl Fixture {
    fn restore_source(&self) -> (&'static str, &'static str) {
        if self.same_device.load(Ordering::SeqCst) {
            ("field", "002")
        } else {
            ("retired", "001")
        }
    }

    fn enable_dispatch_missing(&self) {
        self.dispatch_missing.store(true, Ordering::SeqCst);
        let mut current = self.status.lock();
        current.schema_version = 2;
        current.address_state = "ready".into();
        current.device_state = "unavailable".into();
    }

    fn upload_header(&self) -> BackupHeader {
        let mut value = header();
        if self.dispatch_missing.load(Ordering::SeqCst) {
            value.schema_version = 2;
            value.address_state = "ready".into();
            value.device_state = "unavailable".into();
        }
        value
    }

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
    type GetRestoreSupplementStream = Frames;
    async fn get_restore_supplement(
        &self,
        request: Request<RestoreSupplementRequest>,
    ) -> Result<Response<Frames>, Status> {
        assert!(
            self.dispatch_missing.load(Ordering::SeqCst),
            "未勾选的普通业务恢复不得请求纵密材料"
        );
        bearer(&request);
        let request = request.into_inner();
        assert!(request.include_dispatch && !request.include_vertical);
        let selected = request.selection.as_ref().unwrap();
        assert_eq!(selected.scope_mask, Some(*self.result_scope.lock()));
        let (source_id, _) = self.restore_source();
        assert_eq!(selected.source_device_id, source_id);
        assert_eq!(selected.target_device_id, "field");
        assert_eq!(selected.snapshot_id, "snapshot-1");
        assert_eq!(selected.request_id, confirmation().request_id);
        assert_eq!(selected.current_sha256, status().sha256);
        assert_eq!(self.uploads.load(Ordering::SeqCst), 1, "先完成目标安全副本");
        assert_eq!(self.supplements.fetch_add(1, Ordering::SeqCst), 0);
        let pair = serde_json::json!({
            "alignment":"unknown",
            "source": {
                "version":1, "address_state":"missing", "addresses":[],
                "device_state":"unavailable", "tables":{}, "certificates":[]
            },
            "target": {
                "version":1, "address_state":"ready",
                "addresses":["10.1.1.1","10.1.1.2","10.1.1.3","10.2.1.1","10.2.1.2","10.2.1.3"],
                "device_state":"unavailable", "tables":{}, "certificates":[]
            }
        });
        let bytes = seal_supplement(&request, serde_json::to_vec(&pair).unwrap());
        let mut response = vec![Ok(BackupFrame {
            header: vec![1; 12],
            data: vec![],
        })];
        response.extend(bytes.chunks(127).map(|chunk| {
            Ok(BackupFrame {
                header: vec![],
                data: chunk.to_vec(),
            })
        }));
        Ok(Response::new(tokio_stream::iter(response)))
    }

    async fn get_backup_head(
        &self,
        request: Request<BackupTarget>,
    ) -> Result<Response<BackupHead>, Status> {
        bearer(&request);
        if *self.denied.lock() {
            return Err(Status::permission_denied("hidden-credentials"));
        }
        if self.missing_head.load(Ordering::SeqCst) {
            return Err(Status::not_found("hidden-credentials"));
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
    async fn list_backup_devices(
        &self,
        request: Request<BackupDeviceQuery>,
    ) -> Result<Response<BackupDeviceList>, Status> {
        bearer(&request);
        *self.device_query.lock() = Some(request.into_inner());
        if *self.denied.lock() {
            return Err(Status::permission_denied("hidden-credentials"));
        }
        self.device_reply
            .lock()
            .clone()
            .map(Response::new)
            .ok_or_else(|| Status::unimplemented("hidden-credentials"))
    }
    async fn upload_backup(
        &self,
        request: Request<Streaming<BackupFrame>>,
    ) -> Result<Response<BackupRecord>, Status> {
        bearer(&request);
        let mut input = request.into_inner();
        let uploaded = self.upload_header();
        for frame in frames(uploaded.clone()) {
            assert_eq!(input.message().await?, Some(frame));
        }
        assert_eq!(input.message().await?, None);
        self.uploads.fetch_add(1, Ordering::SeqCst);
        let saved = BackupRecord {
            schema_version: uploaded.schema_version,
            address_state: uploaded.address_state,
            device_state: uploaded.device_state,
            ..record()
        };
        *self.latest.lock() = Some(saved.clone());
        Ok(Response::new(saved))
    }
    type PrepareRestoreStream = Frames;
    async fn prepare_restore(
        &self,
        request: Request<RestoreSelection>,
    ) -> Result<Response<Frames>, Status> {
        bearer(&request);
        let mut source = self.upload_header();
        if self.dispatch_missing.load(Ordering::SeqCst) {
            source.address_state = "missing".into();
        }
        let (_, source_sn) = self.restore_source();
        let mask = request.get_ref().scope_mask.unwrap();
        assert!(progress::valid_selection(mask));
        *self.result_scope.lock() = mask;
        Ok(Response::new(stream(BackupHeader {
            purpose: "restore-scoped".into(),
            byte_count: if self.large_restore.load(Ordering::SeqCst) {
                4_053_875
            } else {
                status().byte_count
            },
            restore: Some(request.into_inner()),
            source_sn: source_sn.into(),
            target_sn: "002".into(),
            ..source
        })))
    }
    async fn authorize_restore(
        &self,
        request: Request<RestoreConfirmation>,
    ) -> Result<Response<RestorePermit>, Status> {
        bearer(&request);
        assert_eq!(self.latest.lock().as_ref().unwrap().sha256, status().sha256);
        let mut confirmation = request.into_inner();
        assert!(confirmation.confirmed);
        let mask = confirmation.selection.as_ref().unwrap().scope_mask.unwrap();
        assert_eq!(mask, *self.result_scope.lock());
        assert_eq!(confirmation.include_dispatch, mask & 2 != 0);
        assert_eq!(confirmation.include_vertical, mask & 4 != 0);
        assert_eq!(
            confirmation.confirm_replacement,
            !self.same_device.load(Ordering::SeqCst)
        );
        if self.dispatch_missing.load(Ordering::SeqCst) {
            assert!(confirmation.include_dispatch);
            assert!(!confirmation.include_vertical && !confirmation.include_network);
            assert_eq!(self.supplements.load(Ordering::SeqCst), 1);
        }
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
        let mut reply = Response::new(current);
        for value in self.reasons.lock().iter() {
            reply.metadata_mut().append("x-mskdsp-vertical-reason", value.parse().unwrap());
        }
        Ok(reply)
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
        Ok(Response::new(stream(self.upload_header())))
    }
    async fn preview_restore(
        &self,
        request: Request<Streaming<BackupFrame>>,
    ) -> Result<Response<RestorePreview>, Status> {
        let mut input = request.into_inner();
        let first = input.message().await?.unwrap();
        let restore = BackupHeader::decode(first.header.as_slice()).unwrap();
        let expected = frames(restore.clone());
        if self.large_restore.load(Ordering::SeqCst) {
            assert_eq!(expected.len(), 17);
        }
        for frame in expected.into_iter().skip(1) {
            assert_eq!(input.message().await?, Some(frame));
        }
        assert_eq!(input.message().await?, None);
        let mask = restore.restore.as_ref().unwrap().scope_mask.unwrap();
        if self.conflict.load(Ordering::SeqCst) {
            return Err(conflict_status(
                Code::FailedPrecondition,
                "恢复冲突：逆变器 01 缺少有功反馈点".as_bytes(),
            ));
        }
        Ok(Response::new(RestorePreview {
            selection: restore.restore,
            source_sn: restore.source_sn,
            target_sn: restore.target_sn,
            accepted_scope_mask: self.accepted_scope.lock().unwrap_or(mask),
            changes: if mask & 1 != 0 { vec!["控制组".into()] } else { vec![] },
            network_changed: mask & 2 != 0,
            dispatch_changes: if mask & 2 != 0 { vec!["调度拨号".into()] } else { vec![] },
            address_state: restore.address_state,
            device_state: restore.device_state,
        }))
    }
    async fn apply_restore(
        &self,
        request: Request<RestorePermit>,
    ) -> Result<Response<RestoreResult>, Status> {
        self.writes.fetch_add(1, Ordering::SeqCst);
        match *self.apply_reply.lock() {
            ApplyReply::Lost => Err(Status::unavailable("hidden-credentials")),
            ApplyReply::Rejected => Err(Status::aborted("hidden-credentials")),
            ApplyReply::Busy => {
                let mut error = Status::resource_exhausted("hidden-credentials");
                error
                    .metadata_mut()
                    .insert("x-mskdsp-backup-reason", "busy".parse().unwrap());
                Err(error)
            }
            ApplyReply::UnmarkedLimit => Err(Status::resource_exhausted("hidden-credentials")),
            ApplyReply::Pending => {
                let permit = request.into_inner();
                let selection = RestoreConfirmation::decode(permit.confirmation.as_slice())
                    .unwrap()
                    .selection
                    .unwrap();
                Ok(Response::new(RestoreResult {
                    device_id: selection.target_device_id,
                    request_id: selection.request_id,
                    state: "pending".into(),
                    scope_mask: selection.scope_mask.unwrap(),
                    message: "hidden-credentials".into(),
                }))
            }
        }
    }
    async fn get_restore_result(
        &self,
        request: Request<RestoreLookup>,
    ) -> Result<Response<RestoreResult>, Status> {
        let request = request.into_inner();
        assert_eq!(request.request_id, "f".repeat(32));
        self.lookups.fetch_add(1, Ordering::SeqCst);
        if self.missing_result.load(Ordering::SeqCst) {
            return Err(Status::not_found("hidden-credentials"));
        }
        Ok(Response::new(RestoreResult {
            device_id: request.device_id,
            request_id: request.request_id,
            state: self.lookup_state.lock().unwrap_or("applied").into(),
            scope_mask: *self.result_scope.lock(),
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

#[tokio::test]
async fn opening_the_drawer_at_connect_does_not_delay_first_upload_by_a_full_interval() {
    let (state, service, server, _temporary) = fixture().await;
    let reading = state.backups.transfer.lock().await;
    state.backups.ready(state.conn_manager.runtime_generation());
    state
        .backups
        .enable(Some(state.platform_auth.remote_credentials().unwrap().2));
    let monitor = run_monitor(
        state.backups.clone(),
        state.conn_manager.clone(),
        state.platform_auth.clone(),
    );
    tokio::pin!(monitor);
    tokio::select! {
        biased;
        _ = &mut monitor => panic!("监控应保持运行"),
        _ = tokio::task::yield_now() => {}
    }
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    drop(reading);
    tokio::select! {
        _ = monitor => panic!("监控应继续自动同步"),
        _ = service.wait_for_upload() => {}
    }
    assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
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
        include_business: true,
        business_mask: ALL_BUSINESS,
        include_dispatch: false,
        include_vertical: false,
    }
}

// Windows 版主线程预留 1 MiB 栈。Tauri 分发时会多次按值传递任务，入口限制在 4 KiB 内。
// 仅测量返回类型，避免回归时在测试线程上构造超大任务。
#[test]
fn restore_confirmation_keeps_the_tauri_command_future_small() {
    fn command_size<F: std::future::Future>(
        _: impl FnOnce(State<'static, AppState>, Confirm) -> F,
    ) -> usize {
        std::mem::size_of::<F>()
    }

    let bytes = command_size(apply_config_restore);
    assert!(
        bytes <= 4 * 1024,
        "恢复确认入口的异步任务过大，实际 {bytes} 字节"
    );
}

async fn preview(state: &AppState) {
    preview_business(state, ALL_BUSINESS).await;
}

async fn preview_business(state: &AppState, business_mask: u32) {
    let target = inspect(state).await.unwrap();
    let preview = prepare(
        state,
        Selection {
            source_device_id: "retired".into(),
            snapshot_id: "snapshot-1".into(),
            target: target.key,
            include_business: true,
            business_mask,
            include_dispatch: false,
            include_vertical: false,
        },
    )
    .await
    .unwrap();
    assert_eq!(preview.target_sn, "002");
    let view = serde_json::to_value(&preview).unwrap();
    assert_eq!(view["business_mask"], business_mask);
    assert!(!serde_json::to_string(&preview).unwrap().contains("sha256"));
}

// 只启动 fixture() 的回环 gRPC 服务。来源未配置地址时只恢复拨号，
// 无需读取维护凭据、部署地址脚本或触发 SSH 重新采集。
async fn preview_dispatch_missing(
    state: &AppState,
    service: &Fixture,
    source: &str,
    include_business: bool,
) -> TargetKey {
    service.enable_dispatch_missing();
    let initial = inspect(state).await.unwrap();
    assert!(!initial.has_backup && initial.last_request_id.is_none());
    let target = initial.key;
    let same_device = source == target.device_id.as_str();
    let business_mask = if include_business { ALL_BUSINESS } else { 0 };
    service.same_device.store(same_device, Ordering::SeqCst);
    let preview = prepare(
        state,
        Selection {
            target: target.clone(),
            source_device_id: source.into(),
            snapshot_id: "snapshot-1".into(),
            include_business,
            business_mask,
            include_dispatch: true,
            include_vertical: false,
        },
    )
    .await
    .unwrap();
    let view = serde_json::to_value(preview).unwrap();
    assert_eq!(view["request_id"], confirmation().request_id);
    assert_eq!(view["source_sn"], if same_device { "002" } else { "001" });
    assert_eq!(view["target_sn"], "002");
    assert_eq!(view["include_business"], include_business);
    assert_eq!(view["business_mask"], business_mask);
    assert_eq!(view["include_dispatch"], true);
    assert_eq!(view["include_vertical"], false);
    assert_eq!(view["address_state"], "missing");
    if include_business {
        assert_eq!(view["changes"], serde_json::json!(["控制组"]));
    } else {
        assert_eq!(view["changes"], serde_json::json!([]));
    }
    assert_eq!(view["dispatch_changes"], serde_json::json!(["调度拨号"]));
    assert_eq!(view["vertical_changes"], serde_json::json!([]));
    assert_eq!(view["warnings"].as_array().unwrap().len(), 1);
    assert!(!view.to_string().contains("10.1.1.1"));
    assert_eq!(service.supplements.load(Ordering::SeqCst), 1);
    assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    target
}

#[test]
fn dispatch_alignment_notices_require_a_known_classification() {
    use supplement::alignment_warnings;
    assert!(alignment_warnings("match").unwrap().is_empty());
    assert!(alignment_warnings("mismatch").unwrap()[0].contains("不一致"));
    assert!(alignment_warnings("unknown").unwrap()[0].contains("人工确认"));
    assert!(alignment_warnings("unrecognized").is_err());
}

#[test]
fn restore_masks_require_explicit_selection_and_scoped_transfer() {
    for low in 0..=7u32 {
        let detail = if low & 1 != 0 { ALL_BUSINESS } else { 0 };
        let choice = progress::mask(low & 1 != 0, low & 2 != 0, low & 4 != 0, detail);
        if low == 0 {
            assert!(choice.is_err());
            continue;
        }
        let mask = low | detail;
        assert_eq!(choice, Ok(mask));
        let selection = RestoreSelection {
            target_device_id: "field".into(),
            scope_mask: Some(mask),
            ..Default::default()
        };
        for purpose in ["restore", "restore-scoped"] {
            let mut source = BackupHeader {
                purpose: purpose.into(),
                restore: Some(selection.clone()),
                source_sn: "001".into(),
                target_sn: "002".into(),
                schema_version: 2,
                address_state: "ready".into(),
                device_state: "ready".into(),
                ..header()
            };
            let read = |h| read_header(&frames(h)[0], &Transfer::Restore(&selection));
            assert_eq!(read(source.clone()).is_ok(), purpose == "restore-scoped");
            let legacy_source = BackupHeader {
                schema_version: 1,
                address_state: String::new(),
                device_state: String::new(),
                ..source.clone()
            };
            assert_eq!(
                read(legacy_source).is_ok(),
                purpose == "restore-scoped" && low == 1,
                "旧快照仅能用于业务恢复"
            );
            if detail != 0 {
                source.restore.as_mut().unwrap().scope_mask = Some(low);
                assert!(read(source.clone()).is_err(), "不能退回整组业务恢复");
            }
            source.restore.as_mut().unwrap().scope_mask = None;
            assert!(read(source).is_err());
        }
    }
}

#[test]
fn granular_scope_rejects_missing_modules_mixed_flags_and_unknown_bits() {
    for detail in [
        0,
        STARTUP,
        RELATED,
        ROUTES | RELATED,
        AGC | RELATED,
        RTU | 1,
        RTU | 2,
        RTU | 4,
        RTU | 16384,
        u32::MAX,
    ] {
        assert!(progress::mask(true, false, false, detail).is_err());
    }
    assert!(progress::mask(false, true, false, RTU).is_err());
    assert!(progress::mask(false, false, true, STARTUP).is_err());
    for detail in [
        RTU,
        ROUTES | STARTUP,
        RTU | AGC | ROUTES | RELATED,
        ALL_BUSINESS,
        ALL_BUSINESS | STARTUP | RELATED,
    ] {
        assert_eq!(progress::mask(true, true, true, detail), Ok(detail | 7));
        assert!(progress::valid_receipt_mask(detail | 7));
    }
    for old in 1..=7 {
        assert!(progress::valid_receipt_mask(old));
        assert_eq!(progress::valid_selection(old), old & 1 == 0);
    }
    // 旧前端即使提供了业务总开关，也不能隐式继承整组恢复。
    let mut body = serde_json::json!({
        "request_id": confirmation().request_id,
        "confirmed": true,
        "confirm_replacement": false,
        "include_business": true,
        "include_dispatch": false,
        "include_vertical": false
    });
    assert!(serde_json::from_value::<Confirm>(body.clone()).is_err());
    body["business_mask"] = serde_json::json!(RTU);
    assert!(serde_json::from_value::<Confirm>(body).is_ok());
}

#[tokio::test]
async fn empty_selection_and_unacknowledged_scope_never_authorize() {
    let (state, service, server, _temporary) = fixture().await;
    let target = inspect(&state).await.unwrap().key;
    let select = |include_business| Selection {
        target: target.clone(),
        source_device_id: "retired".into(),
        snapshot_id: "snapshot-1".into(),
        include_business,
        business_mask: if include_business { ALL_BUSINESS } else { 0 },
        include_dispatch: false,
        include_vertical: false,
    };
    assert!(prepare(&state, select(false)).await.is_err());
    let mut empty = select(true);
    empty.business_mask = 0;
    assert!(prepare(&state, empty).await.is_err());
    assert_eq!(*service.result_scope.lock(), 0);
    for invalid in [0, 1, 2, 7, 8, 1 | RTU, 1 | ALL_BUSINESS | STARTUP] {
        *service.accepted_scope.lock() = Some(invalid);
        assert!(prepare(&state, select(true)).await.is_err());
        assert!(apply(&state, confirmation()).await.is_err());
    }
    service.conflict.store(true, Ordering::SeqCst);
    let detail = prepare(&state, select(true)).await.err().unwrap();
    assert_eq!(detail, "恢复冲突：逆变器 01 缺少有功反馈点");
    assert!(apply(&state, confirmation()).await.is_err());
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    server.abort();
}

// 第一版历史快照也允许按业务恢复。改变任意业务、路由策略或自启位均须重新预演。
#[tokio::test]
async fn business_selection_binds_confirmation_and_saved_receipt_without_extensions() {
    let (state, service, server, _temporary) = fixture().await;
    let target = inspect(&state).await.unwrap().key;
    let detail = RTU | AGC | ROUTES | RELATED;
    for business_mask in [RTU, detail ^ RELATED, detail | STARTUP, 0] {
        preview_business(&state, detail).await;
        let changed = Confirm {
            business_mask,
            ..confirmation()
        };
        assert!(apply(&state, changed).await.is_err());
    }
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    preview_business(&state, RTU).await;
    assert_eq!(*service.result_scope.lock(), 1 | RTU);
    *service.apply_reply.lock() = ApplyReply::Pending;
    let request = Confirm {
        business_mask: RTU,
        ..confirmation()
    };
    let pending = serde_json::to_value(apply(&state, request).await.unwrap()).unwrap();
    assert_eq!(pending["scope_mask"], 1 | RTU);
    assert_eq!(pending["sections"]["business"]["state"], "running");
    let query = || lookup(&state, target.clone(), confirmation().request_id);
    *service.result_scope.lock() = 1;
    assert!(query().await.is_err(), "旧范围回执不能确认细分恢复");
    *service.result_scope.lock() = 1 | RTU | STARTUP;
    assert!(query().await.is_err(), "自启范围不同不能确认");
    *service.result_scope.lock() = 1 | RTU;
    let applied = serde_json::to_value(query().await.unwrap()).unwrap();
    assert_eq!(applied["scope_mask"], 1 | RTU);
    assert_eq!(applied["sections"]["business"]["state"], "completed");
    assert!(applied["extension"].is_null());
    let session = Session::capture(&state.platform_auth).unwrap();
    let receipt = state
        .backups
        .receipt(&session.endpoint, &session.account_id, "field");
    let path = receipt.with_extension(format!("{}.scope", confirmation().request_id));
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    saved["scope"]["mask"] = serde_json::json!(16384 | RTU | 1);
    std::fs::write(path, saved.to_string()).unwrap();
    assert!(query().await.is_err(), "本机范围损坏时不能按旧回执确认");
    assert_eq!(service.supplements.load(Ordering::SeqCst), 0);
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn dispatch_alone_preserves_business_and_rejects_adding_it_at_confirmation() {
    for add_business in [false, true] {
        let (state, service, server, _temporary) = fixture().await;
        *service.apply_reply.lock() = ApplyReply::Pending;
        let target = preview_dispatch_missing(&state, &service, "retired", false).await;
        let request = Confirm {
            include_dispatch: true,
            include_business: add_business,
            business_mask: if add_business { ALL_BUSINESS } else { 0 },
            ..confirmation()
        };
        let result = apply(&state, request).await;
        if add_business {
            assert!(result.is_err());
            assert_eq!(service.writes.load(Ordering::SeqCst), 0);
        } else {
            let view = serde_json::to_value(result.unwrap()).unwrap();
            assert_eq!(view["scope_mask"], 2);
            assert_eq!(view["pending_seen"], true);
            assert_eq!(view["sections"]["dispatch"]["state"], "completed");
            assert!(view["sections"].get("business").is_none());
            assert!(view["sections"].get("vertical").is_none());
            let query = || lookup(&state, target.clone(), confirmation().request_id);
            assert_eq!(serde_json::to_value(query().await.unwrap()).unwrap(), view);
            *service.result_scope.lock() = 3;
            assert!(query().await.is_err(), "不得把另一范围回执拼到本机结果上");
            service.missing_result.store(true, Ordering::SeqCst);
            let missing = serde_json::to_value(query().await.unwrap()).unwrap();
            assert_eq!(missing["state"], "not_found");
            assert_eq!(missing["pending_seen"], true);
            assert_eq!(missing["scope_mask"], 2);
            assert_eq!(service.writes.load(Ordering::SeqCst), 1);
        }
        server.abort();
    }
}

#[tokio::test]
async fn vertical_authorization_and_scoped_progress_do_not_imply_device_completion() {
    use progress::{Live, Record, Stage};
    let (state, _service, server, _temporary) = fixture().await;
    let target = inspect(&state).await.unwrap().key;
    let id = confirmation().request_id;
    let checked = |scope_mask, name: &str| {
        restore::checked_result(
            RestoreResult {
                device_id: target.device_id.clone(),
                request_id: id.clone(),
                state: name.into(),
                scope_mask,
                ..Default::default()
            },
            &target,
            &id,
        )
    };
    assert!(checked(4, "authorized").is_ok());
    assert!(checked(4, "applied").is_err());
    assert!(checked(4, "pending").is_err());
    assert!(checked(5, "authorized").is_err());
    assert!(checked(8, "applied").is_err());
    assert!(checked(STARTUP | 1, "applied").is_err());
    assert!(checked(1 | ROUTES | RELATED, "applied").is_err());
    assert!(checked(1 | ALL_BUSINESS | STARTUP, "applied").is_ok());
    assert!(checked(0, "applied").is_ok(), "仍能读取旧回执");
    let mut record = Record::new(2);
    record.pending_seen = true;
    let mut current = checked(2, "pending").unwrap();
    let missing = ResultDto::new(id.clone(), "not_found".into(), 0, false);
    assert!(current.accept_poll(missing, record));
    assert!(!current.accept_poll(checked(3, "applied").unwrap(), record));
    let uncertain = serde_json::to_value(current).unwrap();
    assert_eq!(uncertain["state"], "uncertain");
    assert_eq!(uncertain["scope_mask"], 2);
    assert_eq!(uncertain["pending_seen"], true);
    assert!(uncertain["sections"].get("business").is_none());
    let view = |record: Record, dsp| serde_json::to_value(record.sections(dsp, false)).unwrap();
    let authorized = view(Record::new(4), "authorized");
    assert_eq!(authorized["vertical"]["state"], "uncertain");
    let dispatch = view(Record::new(2), "applied");
    assert_eq!(dispatch["dispatch"]["state"], "uncertain");
    assert!(authorized.get("business").is_none() && authorized.get("dispatch").is_none());
    let rollback = view(Record::new(7), "rolled_back");
    assert_eq!(rollback["business"]["state"], "rolled_back");
    assert_eq!(rollback["dispatch"]["state"], "rolled_back");
    assert_eq!(rollback["vertical"]["state"], "skipped");
    let current = |key: &TargetKey, request: &str| {
        serde_json::to_value(state.backups.progress_for(key, request)).unwrap()
    };
    let mut live = Live::start(&state.backups, &target, &id, 7);
    live.step(2, Stage::Running);
    assert_eq!(current(&target, &id)["dispatch"]["state"], "running");
    assert!(current(&target, &"0".repeat(32)).is_null());
    let mut other = target.clone();
    other.session = "another-session".into();
    assert!(current(&other, &id).is_null());
    live.step(2, Stage::Changed);
    live.step(4, Stage::Running);
    let parts = current(&target, &id);
    assert_eq!(parts["business"]["state"], "completed");
    assert_eq!(parts["dispatch"]["state"], "completed");
    assert_eq!(parts["vertical"]["state"], "running");
    live.record.interrupt();
    let partial = view(live.record, "applied");
    assert_eq!(partial["dispatch"]["state"], "completed");
    assert_eq!(partial["vertical"]["state"], "incomplete");
    drop(live);
    assert!(current(&target, &id).is_null());
    server.abort();
}

// 模拟换电脑、分项执行被中断和旧版回执。历史查询没有执行计划，不能补写装置。
#[tokio::test]
async fn scoped_lookup_needs_local_evidence_and_keeps_completed_dispatch_after_interruption() {
    use progress::{Live, Stage};
    let (state, service, server, _temporary) = fixture().await;
    let key = inspect(&state).await.unwrap().key;
    let id = confirmation().request_id;
    let query = || lookup(&state, key.clone(), id.clone());
    *service.result_scope.lock() = 4;
    *service.lookup_state.lock() = Some("authorized");
    let external = serde_json::to_value(query().await.unwrap()).unwrap();
    assert_eq!(external["sections"]["vertical"]["state"], "uncertain");
    assert!(external["extension"].is_null());
    *service.result_scope.lock() = 0;
    *service.lookup_state.lock() = Some("applied");
    let legacy = serde_json::to_value(query().await.unwrap()).unwrap();
    assert!(legacy["sections"].is_null());
    *service.result_scope.lock() = 6;
    let session = Session::capture(&state.platform_auth).unwrap();
    let receipt = state.backups.receipt(&session.endpoint, &session.account_id, "field");
    let mut live = Live::start(&state.backups, &key, &id, 6);
    live.record.pending_seen = true;
    live.step(2, Stage::Changed);
    live.step(4, Stage::Running);
    live.record.interrupt();
    let progress = supplement::Progress {
        scope: Some(live.record),
        vertical_started: true,
        dispatch_write_pending: true,
        done: vec!["专网脚本已部署"],
    };
    drop(live);
    progress.finish(&receipt, &id, Some("内部错误详情".into()), async {
        panic!("装置维护后不应触发即时刷新")
    }).await;
    let partial = serde_json::to_value(query().await.unwrap()).unwrap();
    assert_eq!(partial["scope_mask"], 6);
    assert!(partial["sections"].get("business").is_none());
    assert_eq!(partial["sections"]["dispatch"]["state"], "completed");
    assert_eq!(partial["sections"]["vertical"]["state"], "incomplete");
    assert!(partial["notes"].to_string().contains("定时采集"));
    assert!(!partial.to_string().contains("内部错误详情"));
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    assert_eq!(service.supplements.load(Ordering::SeqCst), 0);
    server.abort();
}

// 通过真实命令包装器分发直连原机确认。异步接收回执，让回环服务可在同一测试线程继续运行。
#[tokio::test]
async fn direct_original_dispatch_confirmation_reaches_the_device_once_through_tauri() {
    let (state, service, server, _temporary) = fixture().await;
    *service.apply_reply.lock() = ApplyReply::Pending;
    let target = preview_dispatch_missing(&state, &service, "field", true).await;
    assert!(!target.remote);
    let app = tauri::test::mock_builder()
        .manage(state)
        .invoke_handler(tauri::generate_handler![super::apply_config_restore])
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let id = confirmation().request_id;
    let (send, receive) = tokio::sync::oneshot::channel();
    window.on_message(
        tauri::webview::InvokeRequest {
            cmd: "apply_config_restore".into(),
            callback: tauri::ipc::CallbackFn(0),
            error: tauri::ipc::CallbackFn(1),
            url: "http://tauri.localhost".parse().unwrap(),
            body: tauri::ipc::InvokeBody::Json(serde_json::json!({
                "confirmation": {
                    "request_id": id, "confirmed": true, "confirm_replacement": false,
                    "include_business": true, "include_dispatch": true,
                    "business_mask": ALL_BUSINESS,
                    "include_vertical": false, "include_network": false
                }
            })),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.into(),
        },
        Box::new(move |_, _, response, _, _| {
            let _ = send.send(response);
        }),
    );
    let response = timeout(Duration::from_secs(15), receive)
        .await
        .expect("直连确认应经 Tauri 返回恢复结果")
        .expect("恢复确认未回传结果");
    let tauri::ipc::InvokeResponse::Ok(body) = response else {
        panic!("原机恢复确认失败：{response:?}");
    };
    let result = body.deserialize::<serde_json::Value>().unwrap();
    assert_eq!(result["request_id"], id);
    assert_eq!(result["state"], "applied");
    assert_eq!(result["scope_mask"], 3 | ALL_BUSINESS);
    assert_eq!(result["sections"]["business"]["state"], "completed");
    assert_eq!(result["sections"]["dispatch"]["state"], "completed");
    assert!(result["sections"].get("vertical").is_none());
    assert_eq!(result["extension"]["state"], "completed");
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    assert_eq!(service.lookups.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn selected_dispatch_preserves_addresses_and_recalls_completed_scope_without_replay() {
    let (mut state, service, server, temporary) = fixture().await;
    state.backups = Arc::new(BackupTasks::new(temporary.path().join("first-restore")));
    *service.apply_reply.lock() = ApplyReply::Pending;
    let target = preview_dispatch_missing(&state, &service, "retired", true).await;
    let confirm = || Confirm {
        include_dispatch: true,
        ..confirmation()
    };
    let result = timeout(Duration::from_secs(15), apply(&state, confirm()))
        .await
        .expect("DSP pending 后应按原请求读取 applied，不能等待真实维护服务")
        .unwrap();
    let result = serde_json::to_value(result).unwrap();
    assert_eq!(result["state"], "applied");
    assert_eq!(result["extension"]["state"], "completed");
    assert_eq!(
        result["extension"]["message"],
        "调度拨号已核对，未改写地址脚本"
    );
    assert_eq!(service.lookups.load(Ordering::SeqCst), 1);
    assert!(
        apply(&state, confirm()).await.is_err(),
        "确认计划仅能消费一次"
    );
    state.conn_manager.clear_runtime_cache();
    let id = confirmation().request_id;
    assert_eq!(
        inspect(&state).await.unwrap().last_request_id,
        Some(id.clone())
    );
    let recalled = serde_json::to_value(lookup(&state, target, id).await.unwrap()).unwrap();
    assert_eq!(recalled, result);
    assert_eq!(service.lookups.load(Ordering::SeqCst), 2);
    assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
    assert_eq!(service.supplements.load(Ordering::SeqCst), 1);
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn dropping_dispatch_after_preview_requires_new_confirmation_before_any_write() {
    let (state, service, server, temporary) = fixture().await;
    preview_dispatch_missing(&state, &service, "retired", true).await;
    assert!(apply(&state, confirmation()).await.is_err());
    assert!(apply(
        &state,
        Confirm {
            include_dispatch: true,
            ..confirmation()
        }
    )
    .await
    .is_err());
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    assert_eq!(service.lookups.load(Ordering::SeqCst), 0);
    assert_eq!(std::fs::read_dir(temporary.path()).unwrap().count(), 0);
    server.abort();
}

#[tokio::test]
async fn only_inspection_exposes_one_recognized_reason_and_does_not_change_sync() {
    let (state, service, server, _temporary) = fixture().await;
    {
        let mut current = service.status.lock();
        current.schema_version = 2;
        current.address_state = "ready".into();
        current.device_state = "unauthorized".into();
    }
    *service.latest.lock() = Some(BackupRecord {
        schema_version: 2,
        address_state: "ready".into(),
        device_state: "unauthorized".into(),
        ..record()
    });
    for (values, expected) in [
        (vec![], None),
        (vec!["license_required"], Some("license_required")),
        (vec!["password_expired"], Some("password_expired")),
        (vec!["credentials_rejected"], Some("credentials_rejected")),
        (vec!["account_locked"], Some("account_locked")),
        (vec!["tls_certificate_failed"], Some("tls_certificate_failed")),
        (vec!["tls_handshake_failed"], Some("tls_handshake_failed")),
        (vec!["authentication_uncertain"], Some("authentication_uncertain")),
        (vec!["hidden-credentials"], None),
        (vec!["license_required", "license_required"], None),
    ] {
        *service.reasons.lock() = values;
        let target = serde_json::to_value(inspect(&state).await.unwrap()).unwrap();
        assert_eq!(target["device_reason"].as_str(), expected);
        assert_eq!(target["synchronized"], true);
        assert!(!target.to_string().contains("hidden-credentials"));
    }
    *service.latest.lock() = None;
    *service.reasons.lock() = vec!["license_required"];
    service.status.lock().device_state = "busy".into();
    let target = serde_json::to_value(inspect(&state).await.unwrap()).unwrap();
    assert!(target["device_reason"].is_null());
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    server.abort();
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
    *service.apply_reply.lock() = ApplyReply::Rejected;
    let error = apply(&state, confirmation()).await.err().unwrap();
    assert!(error.contains("重新预演"));
    assert!(!error.contains("hidden-credentials"));
    assert!(inspect(&state).await.unwrap().last_request_id.is_none());
    assert!(apply(&state, confirmation()).await.is_err());
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn direct_replacement_waits_for_transfer_and_needs_only_upper_platform_access() {
    // 直连夹具只有目标管理服务和平台账号，没有下位机的平台长连接或远程隧道。
    let (state, service, server, _temporary) = fixture().await;
    service.large_restore.store(true, Ordering::SeqCst);
    *service.apply_reply.lock() = ApplyReply::Pending;
    let original = inspect(&state).await.unwrap();
    assert!(!original.has_backup);
    assert_eq!(original.last_backup_at_ms, None);
    assert_eq!(original.last_via, None);
    preview(&state).await;
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);

    let background = state.backups.transfer.lock().await;
    let submission = apply(&state, confirmation());
    tokio::pin!(submission);
    tokio::select! {
        biased;
        _ = &mut submission => panic!("等待代传时不能立即拒绝或写入"),
        _ = tokio::task::yield_now() => {}
    }
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    drop(background);
    let pending = submission.await.unwrap();
    assert_eq!(pending.state, "pending");
    assert_eq!(service.uploads.load(Ordering::SeqCst), 1);
    assert!(apply(&state, confirmation()).await.is_err());
    state.conn_manager.clear_runtime_cache();
    // 自动查询可跨越同一连接的缓存重建，但不能跟随账号、地址或物理设备变化。
    let query = |key| lookup(&state, key, confirmation().request_id);
    assert_eq!(query(original.key.clone()).await.unwrap().state, "applied");
    for changed in [
        TargetKey {
            revision: "other".into(),
            ..original.key.clone()
        },
        TargetKey {
            session: "other".into(),
            ..original.key.clone()
        },
        TargetKey {
            remote: true,
            ..original.key.clone()
        },
    ] {
        assert!(matches!(query(changed).await, Err(CHANGED)));
    }
    service.status.lock().device_id = "other".into();
    assert!(matches!(query(original.key).await, Err(CHANGED)));
    service.status.lock().device_id = "field".into();
    let target = inspect(&state).await.unwrap();
    assert_eq!(target.last_backup_at_ms, Some(1234));
    assert_eq!(target.last_via.as_deref(), Some("relay"));
    let id = target.last_request_id.unwrap();
    assert_eq!(id, confirmation().request_id);
    assert_eq!(
        lookup(&state, target.key, id).await.unwrap().state,
        "applied"
    );
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);
    server.abort();
}

#[tokio::test]
async fn changing_generation_while_queued_cancels_confirmation_before_the_first_write() {
    let (state, service, server, _temporary) = fixture().await;
    preview(&state).await;
    let background = state.backups.transfer.lock().await;
    let submission = apply(&state, confirmation());
    tokio::pin!(submission);
    tokio::select! {
        biased;
        _ = &mut submission => panic!("确认应先等待后台操作结束"),
        _ = tokio::task::yield_now() => {}
    }
    state.conn_manager.clear_runtime_cache();
    drop(background);
    assert!(matches!(submission.await, Err(CHANGED)));
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    assert!(inspect(&state).await.unwrap().last_request_id.is_none());
    server.abort();
}

#[tokio::test]
async fn explicitly_busy_before_write_preserves_the_previous_receipt_and_never_replays() {
    let (state, service, server, _temporary) = fixture().await;
    let session = Session::capture(&state.platform_auth).unwrap();
    let receipt = state
        .backups
        .receipt(&session.endpoint, &session.account_id, "field");
    restore::remember(&receipt, &"a".repeat(32)).unwrap();
    preview(&state).await;
    *service.apply_reply.lock() = ApplyReply::Busy;
    let result = apply(&state, confirmation()).await.unwrap();
    assert_eq!(result.state, "not_accepted");
    assert_eq!(serde_json::to_value(result).unwrap()["sections"]["business"]["state"], "skipped");
    assert_eq!(restore::recall(&receipt), Some("a".repeat(32)));
    assert!(supplement::Report::read(&receipt, &confirmation().request_id).is_none());
    assert!(apply(&state, confirmation()).await.is_err());
    assert_eq!(service.writes.load(Ordering::SeqCst), 1);

    // 同样的状态码缺少写入前标记时不能推断为未受理。
    preview(&state).await;
    *service.apply_reply.lock() = ApplyReply::UnmarkedLimit;
    assert_eq!(
        apply(&state, confirmation()).await.unwrap().state,
        "uncertain"
    );
    assert_eq!(restore::recall(&receipt), Some(confirmation().request_id));
    assert_eq!(service.writes.load(Ordering::SeqCst), 2);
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
    let session = Session::capture(&state.platform_auth).unwrap();
    let receipt = state.backups.receipt(&session.endpoint, &session.account_id, "field");
    let scope_path = receipt.with_extension(format!("{}.scope", confirmation().request_id));
    assert_eq!(files.len(), 2);
    assert!(files.contains(&receipt) && files.contains(&scope_path));
    assert_eq!(
        std::fs::read_to_string(&receipt).unwrap(),
        confirmation().request_id
    );
    assert!(files.iter().all(|f| !f.file_name().unwrap().to_string_lossy().contains("field")));
    let raw = std::fs::read_to_string(scope_path).unwrap();
    let saved: serde_json::Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(saved["scope"]["mask"], 1 | ALL_BUSINESS);
    assert_eq!(saved["scope"]["pending_seen"], false);
    for secret in ["hidden-credentials", "test-session", "snapshot-1", "permit", "sha256"] {
        assert!(!raw.contains(secret));
    }
    drop(session);
    // 新会话只能恢复查询句柄和分项状态，不能重建任何可下发的许可。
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
    service.missing_head.store(true, Ordering::SeqCst);
    let error = lookup(&state, target.key.clone(), confirmation().request_id)
        .await
        .err()
        .unwrap();
    assert!(error.contains("平台"));
    assert!(!error.contains("hidden-credentials"));
    service.missing_head.store(false, Ordering::SeqCst);
    service.missing_result.store(true, Ordering::SeqCst);
    let missing = lookup(&state, target.key.clone(), confirmation().request_id)
        .await
        .unwrap();
    assert_eq!(missing.state, "not_found");
    assert_eq!(restore::recall(&receipt), Some(confirmation().request_id));
    assert_eq!(
        serde_json::to_value(missing).unwrap()["scope_mask"],
        1 | ALL_BUSINESS
    );
    service.missing_result.store(false, Ordering::SeqCst);
    *service.result_scope.lock() = 0;
    assert!(lookup(&state, target.key.clone(), confirmation().request_id).await.is_err());
    *service.result_scope.lock() = 1 | ALL_BUSINESS;
    // 首次明确受理的证据可能来自只读查询。重建上位机后不能因短暂查不到就解除锁定。
    *service.lookup_state.lock() = Some("pending");
    let pending = lookup(&state, target.key.clone(), confirmation().request_id)
        .await
        .unwrap();
    assert_eq!(pending.state, "pending");
    state.backups = Arc::new(BackupTasks::new(temporary.path().to_path_buf()));
    service.missing_result.store(true, Ordering::SeqCst);
    let missing = lookup(&state, target.key.clone(), confirmation().request_id)
        .await
        .unwrap();
    let missing = serde_json::to_value(missing).unwrap();
    assert_eq!(missing["state"], "not_found");
    assert_eq!(missing["scope_mask"], 1 | ALL_BUSINESS);
    assert_eq!(missing["pending_seen"], true);
    service.missing_result.store(false, Ordering::SeqCst);
    *service.lookup_state.lock() = None;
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
async fn resume_checks_only_relax_the_runtime_generation_on_the_original_connection() {
    let (state, service, server, _temporary) = fixture().await;
    let target = inspect(&state).await.unwrap().key;
    let previous = state.conn_manager.runtime_generation();
    assert!(!restore::reconnected(&state, &target, previous));
    state.conn_manager.clear_runtime_cache();
    assert!(restore::reconnected(&state, &target, previous));
    let changed = TargetKey {
        session: "other".into(),
        ..target.clone()
    };
    assert!(!restore::reconnected(&state, &changed, previous));
    assert!(state.conn_manager.set_manager_addr("127.0.0.1:1".into()));
    assert!(!restore::reconnected(&state, &target, previous));
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    server.abort();
}

#[tokio::test]
async fn expanded_scope_requires_another_preview_and_never_reaches_device() {
    let (state, service, server, _temporary) = fixture().await;
    for (include_dispatch, include_vertical) in [(true, false), (false, true), (true, true)] {
        preview(&state).await;
        let changed = Confirm {
            include_dispatch,
            include_vertical,
            ..confirmation()
        };
        assert!(apply(&state, changed).await.is_err());
    }
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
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
    // 切到原机后，单机历史不得接受其他设备的版本。
    let source = Query {
        device_id: "retired".into(),
        ..query()
    };
    assert!(matches!(
        history(&state.platform_auth, source).await,
        Err(INVALID)
    ));
    preview(&state).await;
    state.platform_auth.logout().await.unwrap();
    assert!(history(&state.platform_auth, query()).await.is_err());
    assert!(apply(&state, confirmation()).await.is_err());
    server.abort();
}

fn source_device() -> BackupDevice {
    BackupDevice {
        device_id: "retired".into(),
        device_sn: "001".into(),
        display_name: "原设备".into(),
        last_backup_at_ms: 1234,
        backup_count: 48,
        retired: true,
    }
}

// 沿用平台登录授权，分页单位是设备。旧平台、撤权及退出登录均不回退到全量历史。
#[tokio::test]
async fn source_devices_are_paged_by_platform_and_require_a_current_session() {
    let (state, service, server, _temporary) = fixture().await;
    let query = |target: &str| DeviceQuery {
        exclude_device_id: target.into(),
        search: " 001 ".into(),
        offset: 20,
    };
    let auth = &state.platform_auth;
    let old = backup_devices(auth, query("")).await.err().unwrap();
    assert!(old.contains("升级平台") && !old.contains("hidden-credentials"));
    let unfiltered = service.device_query.lock().take().unwrap();
    assert_eq!(unfiltered.exclude_device_id, "");

    *service.device_reply.lock() = Some(BackupDeviceList {
        devices: vec![source_device()],
        has_more: false,
    });
    let page = backup_devices(auth, query("field")).await.unwrap();
    assert_eq!(
        service.device_query.lock().take().unwrap(),
        BackupDeviceQuery {
            exclude_device_id: "field".into(),
            search: "001".into(),
            limit: 20,
            offset: 20,
        }
    );
    assert_eq!(
        serde_json::to_value(page).unwrap(),
        serde_json::json!({
            "devices": [{
                "device_id": "retired", "device_sn": "001", "display_name": "原设备",
                "last_backup_at_ms": 1234, "backup_count": 48, "retired": true
            }],
            "has_more": false
        })
    );
    assert!(backup_devices(auth, query("invalid/id")).await.is_err());
    let long = DeviceQuery {
        search: "测".repeat(86),
        ..query("field")
    };
    assert!(backup_devices(auth, long).await.is_err());
    assert!(service.device_query.lock().is_none());
    *service.denied.lock() = true;
    let error = backup_devices(auth, query("field")).await.err().unwrap();
    assert!(error.contains("权限") && !error.contains("hidden-credentials"));
    auth.logout().await.unwrap();
    assert!(matches!(
        backup_devices(auth, query("")).await,
        Err(CHANGED)
    ));
    server.abort();
}

// 一页中不能混入目标机、重复设备或错误统计，编号待补录仍可查看备份。
#[test]
fn source_device_summaries_are_validated_before_display() {
    let page = |devices| BackupDeviceList {
        devices,
        has_more: false,
    };
    let device = source_device();
    assert!(device_page(page(vec![device.clone()]), "retired").is_err());
    assert!(device_page(page(vec![device.clone(); 2]), "").is_err());
    for invalid in [
        BackupDevice {
            backup_count: 0,
            ..device.clone()
        },
        BackupDevice {
            backup_count: u64::MAX,
            ..device.clone()
        },
        BackupDevice {
            last_backup_at_ms: i64::MAX,
            ..device.clone()
        },
        BackupDevice {
            device_id: "bad/id".into(),
            ..device.clone()
        },
    ] {
        assert!(matches!(device_page(page(vec![invalid]), ""), Err(INVALID)));
    }
    let mut devices: Vec<_> = (0..21)
        .map(|i| BackupDevice {
            device_id: format!("device-{i}"),
            device_sn: String::new(),
            ..device.clone()
        })
        .collect();
    assert!(device_page(page(devices.clone()), "").is_err());
    devices.pop();
    let mut complete = page(devices);
    complete.has_more = true;
    let mut incomplete = complete.clone();
    incomplete.devices.pop();
    assert!(device_page(incomplete, "").is_err());
    assert!(device_page(complete, "").unwrap().has_more);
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
fn first_scope_receipt_creates_its_directory_and_cannot_replay_a_plan() {
    use supplement::Report;
    let temporary = tempfile::tempdir().unwrap();
    let tasks = BackupTasks::new(temporary.path().join("new-user"));
    let path = tasks.receipt("http://a", "user", "field");
    let id = "a".repeat(32);
    assert!(!path.parent().unwrap().exists());
    assert!(Report::read(&path, &id).is_none());
    let pending = Report::incomplete("等待 DSP 结果");
    assert!(pending.save(&path, "../invalid").is_err());
    let invalid = Report::incomplete("无效范围").with_scope(progress::Record::new(1 | STARTUP));
    assert!(invalid.save(&path, &id).is_err());
    assert!(Report::read(&path, &id).is_none());
    pending.save(&path, &id).unwrap();
    assert_eq!(restore::recall(&path), None);
    let report = serde_json::to_value(Report::read(&path, &id).unwrap()).unwrap();
    assert_eq!(
        report,
        serde_json::json!({"state":"incomplete","message":"等待 DSP 结果"})
    );
    assert!(Report::read(&path, &"b".repeat(32)).is_none());
    assert!(Report::read(&tasks.receipt("http://a", "other", "field"), &id).is_none());
    restore::remember(&path, &id).unwrap();
    std::fs::write(path.with_extension(format!("{id}.scope")), b"{").unwrap();
    let report = serde_json::to_value(Report::read(&path, &id).unwrap()).unwrap();
    assert_eq!(report["state"], "incomplete");
    assert_eq!(restore::recall(&path), Some(id));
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

// 首次确认的纵密阶段即使中途失败或超时，退出后的保护期也覆盖组合恢复中的专网写入。
#[tokio::test]
async fn vertical_operation_defers_recapture_in_both_result_and_saved_receipt() {
    use supplement::{Progress, Report};
    let temporary = tempfile::tempdir().unwrap();
    let tasks = BackupTasks::new(temporary.path().to_path_buf());
    let path = tasks.receipt("http://a", "user", "field");
    for dispatch_changed in [false, true] {
        for (index, error) in [None, Some("模拟纵密失败详情"), Some("扩展恢复超时")]
            .into_iter()
            .enumerate()
        {
            let id = format!("{:032x}", index + if dispatch_changed { 3 } else { 0 });
            let mut done = Vec::new();
            if dispatch_changed {
                done.push("专网脚本已部署");
            }
            if error.is_none() {
                done.push("纵密已回读");
            }
            let progress = Progress {
                dispatch_write_pending: dispatch_changed,
                vertical_started: true,
                done,
                scope: Some(progress::Record::new(if dispatch_changed { 6 } else { 4 })),
            };
            let report = progress
                .finish(&path, &id, error.map(str::to_owned), async {
                    panic!("纵密保护期间不能立即通过 SSH 重新采集");
                })
                .await;
            let immediate = serde_json::to_value(report).unwrap();
            let stored = serde_json::to_value(Report::read(&path, &id).unwrap()).unwrap();
            for value in [&immediate, &stored] {
                let message = value["message"].as_str().unwrap();
                assert_eq!(
                    value["state"],
                    if error.is_some() { "incomplete" } else { "completed" }
                );
                assert_eq!(message.contains("专网脚本已部署"), dispatch_changed);
                assert_eq!(message.contains("纵密已回读"), error.is_none());
                assert!(message.contains("保护结束后") && message.contains("下一轮定时采集"));
                assert!(message.contains("尚未确认") && message.contains("稍后刷新"));
                assert!(value["notes"].to_string().contains("定时采集"));
            }
            if let Some(reason) = error {
                assert!(immediate["message"].as_str().unwrap().contains(reason));
                assert!(!immediate["notes"].to_string().contains(reason));
                assert!(!stored["message"].as_str().unwrap().contains(reason));
                assert!(!stored.to_string().contains(reason));
            } else {
                assert_eq!(stored, immediate);
            }
        }
    }
}

// 用原有回环 DSP 和平台确认检查发生在采集命令成功之后，只核对专网地址。
#[tokio::test]
async fn dispatch_only_recapture_requires_address_status_on_the_same_target() {
    let (state, service, server, temporary) = fixture().await;
    service.enable_dispatch_missing();
    let target = inspect(&state).await.unwrap().key;
    let path = temporary.path().join("dispatch.receipt");
    let calls = AtomicUsize::new(0);
    for (index, after) in ["ready", "missing", "error", "legacy", "target-changed"]
        .into_iter()
        .enumerate()
    {
        service.enable_dispatch_missing();
        service.status.lock().address_state = "missing".into();
        let refresh = supplement::refresh_dispatch(&state, &target, async {
            calls.fetch_add(1, Ordering::SeqCst);
            let mut status = service.status.lock();
            status.device_state = "busy".into();
            if after == "legacy" {
                status.schema_version = 1;
                status.address_state.clear();
                status.device_state.clear();
            } else if after == "target-changed" {
                status.device_id = "different".into();
                status.address_state = "ready".into();
            } else {
                status.address_state = after.into();
            }
            Ok(())
        });
        let progress = supplement::Progress {
            dispatch_write_pending: true,
            vertical_started: false,
            done: vec!["专网脚本已部署"],
            scope: Some(progress::Record::new(2)),
        };
        let id = format!("{index:032x}");
        let result = serde_json::to_value(progress.finish(&path, &id, None, refresh).await).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), index + 1);
        assert_eq!(result["state"], "completed");
        let message = result["message"].as_str().unwrap();
        assert_eq!(message.contains("尚未确认"), after != "ready");
        assert_eq!(result["notes"].to_string().contains("重新采集"), after != "ready");
        assert!(!message.contains("纵密"));
        let stored = serde_json::to_value(supplement::Report::read(&path, &id).unwrap()).unwrap();
        assert_eq!(stored, result);
    }
    assert_eq!(service.uploads.load(Ordering::SeqCst), 0);
    assert_eq!(service.writes.load(Ordering::SeqCst), 0);
    server.abort();
}
