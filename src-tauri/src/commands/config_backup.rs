//! 备份正文只在下位机与平台之间中转。Tauri 边界只传递历史元数据和用户选择。
use crate::{
    grpc::connection::{ConnectionManager, ConnectionTarget},
    platform_auth::PlatformAuthManager,
    remote_access::{
        authorized, platform_channel,
        protocol::{
            backup_relay_service_client::BackupRelayServiceClient,
            backup_service_client::BackupServiceClient, BackupDeviceList, BackupDeviceQuery,
            BackupExport, BackupFrame, BackupHead, BackupHeader, BackupProbe, BackupQuery,
            BackupRecord, BackupStatus, BackupTarget, RestoreConfirmation, RestoreLookup,
            RestoreResult, RestoreSelection,
        },
    },
    state::AppState,
};
use parking_lot::Mutex;
use prost::Message;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::State;
use tokio::{sync::watch, time::timeout};
use tonic::{transport::Channel, Code, Request, Status};

#[path = "config_backup_error.rs"]
mod error;
use error::{busy_before_write, Step};
#[path = "config_backup_stream.rs"]
mod stream;
use stream::{forward, valid_content, valid_hex, valid_states, Transfer};
#[path = "config_backup_progress.rs"]
mod progress;
pub use progress::Sections;
#[path = "config_backup_restore.rs"]
mod restore;
#[path = "config_backup_supplement.rs"]
mod supplement;
use restore::{apply, inspect, lookup, prepare, Prepared};
pub use restore::{Confirm, PreviewDto, ResultDto, Selection, TargetDto};

#[cfg(test)]
#[path = "config_backup_tests.rs"]
mod tests;

const CHANGED: &str = "连接、登录或目标设备已变化，请重新读取当前设备";
const INVALID: &str = "配置备份协议响应无效，已停止操作";
const TIMEOUT: &str = "备份服务响应超时，请检查连接";
const BUSY: &str = "正在传输配置备份，请稍后重试";
const RPC_BUDGET: Duration = Duration::from_secs(30);
const TRANSFER_BUDGET: Duration = Duration::from_secs(180);
const PAGE_SIZE: u32 = 20;
type Outcome<T> = Result<T, &'static str>;

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b"._-".contains(&v))
}

fn text(value: &str, limit: usize) -> bool {
    value.len() <= limit && !value.chars().any(char::is_control)
}

struct Session<'a> {
    auth: &'a PlatformAuthManager,
    endpoint: String,
    generation: u64,
    token: String,
    account_id: String,
}

impl<'a> Session<'a> {
    fn capture(auth: &'a PlatformAuthManager) -> Outcome<Self> {
        let (endpoint, token, generation) = auth.remote_credentials().map_err(|_| CHANGED)?;
        let account_id = auth.account_id_for_session(generation).ok_or(CHANGED)?;
        let session = Self {
            auth,
            endpoint,
            generation,
            token,
            account_id,
        };
        session.verify()?;
        Ok(session)
    }

    fn verify(&self) -> Outcome<()> {
        self.auth
            .remote_generation_valid(self.generation)
            .then_some(())
            .ok_or(CHANGED)
    }

    fn request<T>(&self, body: T) -> Outcome<Request<T>> {
        self.verify()?;
        authorized(body, &self.token).map_err(|_| CHANGED)
    }

    async fn platform(&self) -> Outcome<BackupServiceClient<Channel>> {
        self.verify()?;
        let channel = platform_channel(&self.endpoint)
            .await
            .map_err(|_| "无法连接平台备份服务")?;
        self.verify()?;
        Ok(BackupServiceClient::new(channel))
    }
}

#[derive(Deserialize, Serialize, PartialEq, Clone)]
#[serde(deny_unknown_fields)]
pub struct TargetKey {
    device_id: String,
    session: String,
    generation: String,
    revision: String,
    remote: bool,
}

struct Context<'a> {
    manager: &'a ConnectionManager,
    session: Session<'a>,
    target: ConnectionTarget,
}

impl<'a> Context<'a> {
    fn capture(manager: &'a ConnectionManager, auth: &'a PlatformAuthManager) -> Outcome<Self> {
        let session = Session::capture(auth)?;
        let target = manager.connection_target();
        let context = Self {
            manager,
            session,
            target,
        };
        context.verify()?;
        Ok(context)
    }

    fn verify(&self) -> Outcome<()> {
        self.session.verify()?;
        if self.manager.runtime_generation() != self.target.generation
            || !matches!(self.target.changes.has_changed(), Ok(false))
            || self
                .target
                .remote
                .as_ref()
                .is_some_and(|remote| !remote.active() || remote.endpoint != self.session.endpoint)
        {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn key(&self, device_id: &str) -> TargetKey {
        TargetKey {
            session: self.session.generation.to_string(),
            revision: self.target.revision.to_string(),
            generation: self.target.generation.to_string(),
            remote: self.target.remote.is_some(),
            device_id: device_id.into(),
        }
    }

    fn require(&self, expected: &TargetKey) -> Outcome<()> {
        self.verify()?;
        if !valid_id(&expected.device_id) || self.key(&expected.device_id) != *expected {
            return Err(CHANGED);
        }
        Ok(())
    }

    async fn job(&self) -> Outcome<Job<'_>> {
        self.verify()?;
        let channel = if self.target.remote.is_some() {
            self.manager
                .remote_service(self.target.generation, "ModuleManager")
                .await
                .map_err(|_| "无法连接目标设备的远程管理服务")?
                .channel
                .clone()
        } else {
            self.manager
                .get_channel(&self.target.manager_addr)
                .await
                .map_err(|_| "无法连接现场下位机")?
        };
        self.verify()?;
        Ok(Job {
            context: self,
            relay: BackupRelayServiceClient::new(channel),
            platform: self.session.platform().await?,
        })
    }
}

struct Job<'a> {
    context: &'a Context<'a>,
    relay: BackupRelayServiceClient<Channel>,
    platform: BackupServiceClient<Channel>,
}

// 状态说明只用于当前目标。重复、未知或与本次快照不一致的值不向界面或日志转发。
fn vertical_reason(
    status: &BackupStatus,
    metadata: &tonic::metadata::MetadataMap,
) -> Option<&'static str> {
    if status.schema_version != 2 || status.device_state != "unauthorized" {
        return None;
    }
    let reasons = metadata.get_all("x-mskdsp-vertical-reason");
    let mut entries = reasons.iter();
    let value = entries.next()?.to_str().ok()?;
    if entries.next().is_some() {
        return None;
    }
    [
        "tls_certificate_failed",
        "tls_handshake_failed",
        "credentials_rejected",
        "account_locked",
        "authentication_uncertain",
        "license_required",
        "password_expired",
    ]
    .into_iter()
    .find(|reason| *reason == value)
}

impl Job<'_> {
    async fn probe(&mut self, expected: &str, prepare_restore: bool) -> Outcome<BackupStatus> {
        self.probe_with_reason(expected, prepare_restore)
            .await
            .map(|(status, _)| status)
    }

    async fn probe_with_reason(
        &mut self,
        expected: &str,
        prepare_restore: bool,
    ) -> Outcome<(BackupStatus, Option<&'static str>)> {
        self.context.verify()?;
        let remote = self
            .context
            .target
            .remote
            .as_ref()
            .map(|remote| remote.device.device_id.as_str());
        if remote.is_some_and(|id| !expected.is_empty() && expected != id) {
            return Err(CHANGED);
        }
        let id = remote.unwrap_or(expected);
        let (metadata, status, _) = self
            .relay
            .get_backup_status(BackupProbe {
                device_id: id.into(),
                prepare_restore,
            })
            .await
            .map_err(|err| Step::Probe.error(err))?
            .into_parts();
        self.context.verify()?;
        if status.device_id.is_empty() {
            return Err("请先为下位机配置平台接入和设备 ID");
        }
        if !valid_id(&status.device_id) || (!id.is_empty() && status.device_id != id) {
            return Err(CHANGED);
        }
        if !crate::remote_access::same_device_platform(
            &self.context.session.endpoint, &status.platform_target,
        ) {
            return Err("登录平台与下位机接入平台不同，已停止备份");
        }
        if !valid_content(&status.sha256, status.byte_count, status.schema_version)
            || !valid_states(
                status.schema_version,
                &status.address_state,
                &status.device_state,
            )
            || (prepare_restore && !valid_hex(&status.request_id, 32))
        {
            return Err(INVALID);
        }
        let reason = vertical_reason(&status, &metadata);
        Ok((status, reason))
    }

    async fn head(&mut self, device_id: &str) -> Outcome<Option<BackupRecord>> {
        self.context.verify()?;
        let request = self.context.session.request(BackupTarget {
            device_id: device_id.into(),
        })?;
        let BackupHead { latest } = self
            .platform
            .get_backup_head(request)
            .await
            .map_err(|err| Step::Head.error(err))?
            .into_inner();
        self.context.verify()?;
        if latest
            .as_ref()
            .is_some_and(|record| record.device_id != device_id || !valid_record(record))
        {
            return Err(INVALID);
        }
        Ok(latest)
    }

    // 头查询同时核对当前账号的权限。失败、过期基线和真正的空历史必须区分。
    async fn sync(&mut self, status: &BackupStatus) -> Outcome<()> {
        let latest = self.head(&status.device_id).await?;
        if synchronized(latest.as_ref(), status)? {
            return Ok(());
        }
        let base_id = latest.map(|record| record.snapshot_id).unwrap_or_default();
        let frames = self
            .relay
            .export_backup(BackupExport {
                device_id: status.device_id.clone(),
                base_id: base_id.clone(),
                expected_sha256: status.sha256.clone(),
            })
            .await
            .map_err(|err| Step::Export.error(err))?
            .into_inner();
        let context = self.context;
        let platform = &mut self.platform;
        let (_, record) = forward(
            context,
            frames,
            Transfer::Upload(status, &base_id),
            |stream| async move {
                let request = context.session.request(stream)?;
                Ok(platform
                    .upload_backup(request)
                    .await
                    .map_err(|err| Step::Upload.error(err))?
                    .into_inner())
            },
        )
        .await?;
        context.verify()?;
        if !valid_record(&record)
            || record.device_id != status.device_id
            || !synchronized(Some(&record), status)?
        {
            return Err(INVALID);
        }
        tracing::info!(
            bytes = record.byte_count,
            sections = record.section_count,
            "上位机已完成配置代传，平台已确认备份"
        );
        Ok(())
    }
}

fn synchronized(latest: Option<&BackupRecord>, status: &BackupStatus) -> Outcome<bool> {
    let Some(record) = latest.filter(|record| record.sha256 == status.sha256) else {
        return Ok(false);
    };
    if record.byte_count != status.byte_count
        || record.section_count != status.section_count
        || record.schema_version != status.schema_version
        || record.address_state != status.address_state
        || record.device_state != status.device_state
    {
        return Err(INVALID);
    }
    Ok(true)
}

fn valid_identity(id: &str, name: &str, sn: &str) -> bool {
    valid_id(id) && text(name, 1024) && text(sn, 256)
}

fn valid_record(value: &BackupRecord) -> bool {
    valid_identity(&value.device_id, &value.display_name, &value.device_sn)
        && !value.snapshot_id.is_empty()
        && text(&value.snapshot_id, 256)
        && valid_content(&value.sha256, value.byte_count, value.schema_version)
        && valid_states(
            value.schema_version,
            &value.address_state,
            &value.device_state,
        )
        && matches!(value.via.as_str(), "direct" | "relay")
}

#[derive(Default, Clone, Copy)]
struct Monitor {
    login: Option<u64>,
    runtime: Option<u64>,
}

pub(crate) struct BackupTasks {
    monitor: watch::Sender<Monitor>,
    transfer: tokio::sync::Mutex<()>,
    prepared: Mutex<Option<Prepared>>,
    progress: Mutex<Option<progress::Snapshot>>,
    // 只存查询句柄和分项完成分类，按平台、账号和设备隔离。
    receipts: PathBuf,
}

impl BackupTasks {
    pub(crate) fn new(receipts: PathBuf) -> Self {
        Self {
            monitor: watch::Sender::new(Monitor::default()),
            transfer: Default::default(),
            prepared: Default::default(),
            progress: Default::default(),
            receipts,
        }
    }

    // 人工操作在同一传输队列里等候短暂的后台同步。等待期间切换账号或设备时，
    // 不允许把原操作移交给新连接。后台任务只在队列空闲时发起同步。
    async fn foreground(&self, context: &Context<'_>) -> Outcome<tokio::sync::MutexGuard<'_, ()>> {
        let lock = timeout(Duration::from_secs(15), self.transfer.lock())
            .await
            .map_err(|_| BUSY)?;
        context.verify()?;
        Ok(lock)
    }

    fn receipt(&self, endpoint: &str, account_id: &str, device_id: &str) -> PathBuf {
        use sha2::{Digest, Sha256};
        let mut key = Sha256::new();
        for part in [endpoint.trim_end_matches('/'), account_id, device_id] {
            key.update((part.len() as u64).to_be_bytes());
            key.update(part.as_bytes());
        }
        self.receipts.join(format!("{:x}.id", key.finalize()))
    }

    pub(super) fn enable(&self, login: Option<u64>) {
        self.monitor.send_if_modified(|state| {
            let changed = state.login != login;
            state.login = login;
            changed
        });
        if login.is_none() {
            self.prepared.lock().take();
        }
    }

    pub(super) fn ready(&self, generation: u64) {
        self.monitor.send_if_modified(|state| {
            let changed = state.runtime != Some(generation);
            state.runtime = Some(generation);
            changed
        });
    }
}

pub(crate) async fn run_monitor(
    tasks: Arc<BackupTasks>,
    manager: Arc<ConnectionManager>,
    auth: Arc<PlatformAuthManager>,
) {
    let mut updates = tasks.monitor.subscribe();
    loop {
        let gate = *updates.borrow_and_update();
        let context = match Context::capture(&manager, &auth) {
            Ok(current)
                if current.target.remote.is_none()
                    && gate.login == Some(current.session.generation)
                    && gate.runtime == Some(current.target.generation) =>
            {
                current
            }
            _ => {
                if updates.changed().await.is_err() {
                    return;
                }
                continue;
            }
        };
        // 复用本次连接快照的订阅，避免核对代次和开始等待之间漏掉地址或连接模式变化。
        let mut target_changes = context.target.changes.clone();
        let sync = async {
            let _lock = tasks.transfer.try_lock().map_err(|_| BUSY)?;
            let mut job = context.job().await?;
            let current = job.probe("", false).await?;
            job.sync(&current).await
        };
        let mut interval = Duration::from_secs(30);
        tokio::select! {
            biased;
            _ = updates.changed() => continue,
            _ = target_changes.changed() => {
                tracing::debug!("连接目标已切换，取消旧现场连接的后台备份");
                continue;
            }
            result = timeout(TRANSFER_BUDGET, sync) => {
                if let Err(reason) = result.unwrap_or(Err(TIMEOUT)) {
                    // 打开备份页时可能恰好在读取设备身份，尽快补上让出的首备机会。
                    if reason == BUSY {
                        interval = Duration::from_secs(1);
                    }
                    tracing::debug!(reason, "现场备份暂未完成，等待下一轮同步");
                }
            }
        }
        tokio::select! {
            _ = updates.changed() => {},
            _ = target_changes.changed() => {},
            _ = tokio::time::sleep(interval) => {},
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Query {
    device_id: String,
    search: String,
    offset: u32,
}

#[derive(Serialize)]
pub struct RecordDto {
    schema_version: u32,
    address_state: String,
    device_state: String,
    snapshot_id: String,
    device_id: String,
    device_sn: String,
    display_name: String,
    byte_count: u64,
    section_count: u32,
    via: String,
    created_at_ms: i64,
    retired: bool,
}

#[derive(Serialize)]
pub struct HistoryDto {
    records: Vec<RecordDto>,
    has_more: bool,
}

fn search_filter(id: &str, search: &str) -> Outcome<String> {
    if !text(search, 512) || (!id.is_empty() && !valid_id(id)) {
        return Err("请输入有效的名称、编号或设备 ID");
    }
    let search = search.trim();
    if search.len() > 256 {
        return Err("搜索内容过长，请缩短名称、铭牌编号或设备 ID");
    }
    Ok(search.into())
}

async fn history(auth: &PlatformAuthManager, query: Query) -> Outcome<HistoryDto> {
    let search = search_filter(&query.device_id, &query.search)?;
    let session = Session::capture(auth)?;
    let mut client = session.platform().await?;
    let request = session.request(BackupQuery {
        device_id: query.device_id.clone(),
        search,
        limit: PAGE_SIZE,
        offset: query.offset,
    })?;
    let result = client
        .list_backups(request)
        .await
        .map_err(|err| Step::History.error(err))?
        .into_inner();
    session.verify()?;
    if result.records.len() > PAGE_SIZE as usize
        || result.records.iter().any(|v| {
            !valid_record(v) || (!query.device_id.is_empty() && v.device_id != query.device_id)
        })
    {
        return Err(INVALID);
    }
    Ok(HistoryDto {
        records: result
            .records
            .into_iter()
            .map(|value| RecordDto {
                schema_version: value.schema_version,
                address_state: value.address_state,
                device_state: value.device_state,
                snapshot_id: value.snapshot_id,
                device_id: value.device_id,
                device_sn: value.device_sn,
                display_name: value.display_name,
                byte_count: value.byte_count,
                section_count: value.section_count,
                created_at_ms: value.created_at_ms,
                via: value.via,
                retired: value.retired,
            })
            .collect(),
        has_more: result.has_more,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceQuery {
    exclude_device_id: String,
    search: String,
    offset: u32,
}

#[derive(Serialize)]
struct BackupDeviceDto {
    device_id: String,
    device_sn: String,
    display_name: String,
    last_backup_at_ms: i64,
    backup_count: u64,
    retired: bool,
}

#[derive(Serialize)]
pub struct BackupDevicesDto {
    devices: Vec<BackupDeviceDto>,
    has_more: bool,
}

fn device_page(page: BackupDeviceList, excluded: &str) -> Outcome<BackupDevicesDto> {
    let size = page.devices.len();
    if size > PAGE_SIZE as usize || (page.has_more && size != PAGE_SIZE as usize) {
        return Err(INVALID);
    }
    let mut seen = HashSet::new();
    for device in &page.devices {
        // 数量和时间必须能由界面的 Number 及 Date 准确显示。
        if !valid_identity(&device.device_id, &device.display_name, &device.device_sn)
            || device.device_id == excluded
            || !seen.insert(&device.device_id)
            || !(1..=9_007_199_254_740_991).contains(&device.backup_count)
            || !(1..=8_640_000_000_000_000).contains(&device.last_backup_at_ms)
        {
            return Err(INVALID);
        }
    }
    Ok(BackupDevicesDto {
        devices: page
            .devices
            .into_iter()
            .map(|device| BackupDeviceDto {
                device_id: device.device_id,
                device_sn: device.device_sn,
                display_name: device.display_name,
                last_backup_at_ms: device.last_backup_at_ms,
                backup_count: device.backup_count,
                retired: device.retired,
            })
            .collect(),
        has_more: page.has_more,
    })
}

// 平台先按备份授权汇总再分页，避免普通设备目录遗漏已注销原机或混入无备份的设备。
async fn backup_devices(
    auth: &PlatformAuthManager,
    query: DeviceQuery,
) -> Outcome<BackupDevicesDto> {
    let search = search_filter(&query.exclude_device_id, &query.search)?;
    let session = Session::capture(auth)?;
    let mut client = session.platform().await?;
    let request = session.request(BackupDeviceQuery {
        exclude_device_id: query.exclude_device_id.clone(),
        search,
        limit: PAGE_SIZE,
        offset: query.offset,
    })?;
    let result = client
        .list_backup_devices(request)
        .await
        .map_err(|err| Step::History.error(err))?
        .into_inner();
    session.verify()?;
    device_page(result, &query.exclude_device_id)
}

#[tauri::command]
pub fn set_config_backup_monitor(state: State<'_, AppState>, enabled: bool) -> Outcome<()> {
    let login = if enabled {
        Some(Session::capture(&state.platform_auth)?.generation)
    } else {
        None
    };
    state.backups.enable(login);
    Ok(())
}

#[tauri::command]
pub async fn list_config_backups(state: State<'_, AppState>, query: Query) -> Outcome<HistoryDto> {
    timeout(RPC_BUDGET, history(&state.platform_auth, query))
        .await
        .map_err(|_| TIMEOUT)?
}

#[tauri::command]
pub async fn list_config_backup_devices(
    state: State<'_, AppState>,
    query: DeviceQuery,
) -> Outcome<BackupDevicesDto> {
    timeout(RPC_BUDGET, backup_devices(&state.platform_auth, query))
        .await
        .map_err(|_| TIMEOUT)?
}

#[tauri::command]
pub async fn get_config_backup_target(state: State<'_, AppState>) -> Outcome<TargetDto> {
    timeout(RPC_BUDGET, inspect(&state))
        .await
        .map_err(|_| TIMEOUT)?
}

#[tauri::command]
pub async fn preview_config_restore(
    state: State<'_, AppState>,
    selection: Selection,
) -> Result<PreviewDto, String> {
    timeout(TRANSFER_BUDGET, Box::pin(prepare(&state, selection)))
        .await
        .map_err(|_| TIMEOUT)?
}

#[tauri::command]
pub async fn apply_config_restore(
    state: State<'_, AppState>,
    confirmation: Confirm,
) -> Outcome<ResultDto> {
    // Tauri 在窗口线程上按值传递命令任务。将恢复流程的异步状态放到堆上，避免分发时耗尽主线程栈。
    Box::pin(apply(&state, confirmation)).await
}

#[tauri::command]
pub async fn get_config_restore_progress(
    state: State<'_, AppState>,
    target: TargetKey,
    request_id: String,
) -> Outcome<Option<Sections>> {
    if !valid_hex(&request_id, 32) {
        return Err(INVALID);
    }
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    // DSP 重启可使通道代次变化，仍须匹配最初预演的目标、会话和选择修订号。
    let mut current = target.clone();
    current.generation = context.target.generation.to_string();
    context.require(&current)?;
    Ok(state.backups.progress_for(&target, &request_id))
}

#[tauri::command]
pub async fn get_config_restore_result(
    state: State<'_, AppState>,
    target: TargetKey,
    request_id: String,
) -> Outcome<ResultDto> {
    timeout(RPC_BUDGET, lookup(&state, target, request_id))
        .await
        .map_err(|_| TIMEOUT)?
}
