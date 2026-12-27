//! 纵密凭据独立于业务快照。只有持有目标设备完整已认证会话的前台请求可以产生保存项。
use super::{
    automatic_account, remote_access, AppState, ConnectionKind, LoginMode, LoginPurpose,
    LoginRequest, LoginResult, SecurityLoginManager,
};
use crate::proto::module_manager_proto::{module_manage_client::ModuleManageClient, Empty};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::watch;
use zeroize::{Zeroize, Zeroizing};

#[path = "security_login_vault_direct.rs"]
mod direct;
#[path = "security_login_vault_local.rs"]
mod local;
#[path = "security_login_vault_platform.rs"]
mod platform;
#[path = "security_login_vault_queue.rs"]
mod queue;
use direct::{DirectAccess, DirectReceipt, DirectStamp};
use platform::Session;
pub(crate) use queue::monitor;
pub(super) use queue::Queue;

pub(crate) fn direct_profile_changed(state: &AppState) {
    state.security_login.vault.profile_changed();
}

#[cfg(test)]
#[path = "security_login_vault_tests.rs"]
mod tests;

type Outcome<T> = Result<T, Fault>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    Unbound,
    Denied,
    Revoked,
    Insecure,
    DirectoryUnavailable,
    Conflict,
    Unavailable,
    Storage,
}

impl Fault {
    fn status(self) -> Status {
        match self {
            Self::Unbound => Status::new(
                "unbound",
                "未核实直连 DSP 与纵密的配对关系，本次不读取或记住密码",
            ),
            Self::Denied => Status::new("unavailable", "请核对平台登录状态和本设备纵密维护权限"),
            Self::Revoked => Status::new(
                "unavailable",
                "平台已确认设备不可用或缺少纵密维护权限，已停用本机旧凭据",
            ),
            Self::Insecure => Status::new(
                "secure_channel_required",
                "当前为 HTTP 连接，凭据仅在本机保存，使用 HTTPS 登录平台后自动补传",
            ),
            Self::Conflict => Status::new(
                "conflict",
                "设备绑定或密码版本已变化，请刷新后用当前密码手动登录",
            ),
            Self::Unavailable | Self::DirectoryUnavailable => Status::new(
                "unavailable",
                "平台凭据服务暂不可用，连接恢复后会自动重试同步",
            ),
            Self::Storage => Status::new(
                "unavailable",
                "本机安全凭据库不可用，请核对 Windows 凭据管理器",
            ),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
struct Version {
    generation: u64,
    revision: u64,
}

impl Version {
    const INITIAL: Self = Self {
        generation: 1,
        revision: 0,
    };
}

struct Record {
    role: u8,
    generation: u64,
    revisions: [u64; 2],
    confirmed_at_ms: i64,
    proof: Option<Zeroizing<String>>,
}

impl Record {
    fn empty_replacement(&self) -> bool {
        self.generation > 1 && self.revisions == [0, 0] && self.proof.is_none()
    }

    fn version(&self) -> Version {
        Version {
            generation: self.generation,
            revision: self.revisions[usize::from(self.role - 1)],
        }
    }

    fn revision_token(&self) -> String {
        format!("{}.{}", self.revisions[0], self.revisions[1])
    }

    fn accepts_reset(&self, binding: &str, revision: &str) -> bool {
        binding == self.generation.to_string() && revision == self.revision_token()
    }
}

#[derive(Serialize)]
pub struct Status {
    state: &'static str,
    message: String,
    local_verified: bool,
    sync_pending: bool,
    direct_delivery: Option<&'static str>,
    binding: Option<String>,
    revision: Option<String>,
    device_id: Option<String>,
}

impl Status {
    fn new(state: &'static str, message: &str) -> Self {
        Self {
            state,
            message: message.into(),
            local_verified: false,
            sync_pending: false,
            direct_delivery: None,
            binding: None,
            revision: None,
            device_id: None,
        }
    }

    fn current(device: &str, record: &Record) -> Self {
        let mut value = if record.proof.is_some() {
            Self::new("saved", "上次验证成功的密码已加密同步至平台，可一键登录")
        } else if record.version().revision > 0 {
            Self::new("rejected", "原密码已停用，请核实后手动输入当前密码")
        } else {
            Self::new("missing", "该角色还没有已验证的密码，可一键登录或手动输入")
        };
        value.binding = Some(record.generation.to_string());
        value.revision = Some(record.revision_token());
        value.device_id = Some(device.into());
        value
    }
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
enum Action {
    Save,           // 已在本机完成认证，尚未收到平台回执
    Reject,         // 已知平台版本的停用请求
    Conflict,       // 禁止自动复用，等待人工核对
    Deliver,        // 旧版交接通知、换代或失效通知，不含凭据
    CachedDelivery, // 平台已确认，本机保留可复用值，尚待采集器交接
    Cached,         // 已完成交接，不再上传或触发交接
    Inactive,       // 装置明确拒绝或平台已停用
    Revoked,        // 账号不再具有该设备维护权限
    CheckRejected,  // 待核实被拒绝的是否正是平台当前版本，只保留本机对比摘要
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Newer {
    id: String,
    confirmed_at_ms: i64,
    proof: String,
}

impl Drop for Newer {
    fn drop(&mut self) {
        self.proof.zeroize();
    }
}

// 旧版 Save 可能已提交但尚未收到回执。保留原操作，用相同的请求 ID 核实。
fn legacy_submitted() -> bool {
    true
}

// 只存在于当前人员的 Windows 凭据库，没有 Debug，绝不经过 Tauri IPC。
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    owner: String,
    device: String,
    role: u8,
    id: String,
    action: Action,
    version: Version,
    confirmed_at_ms: i64,
    proof: String,
    #[serde(default = "legacy_submitted")]
    submitted: bool,
    // 仅网络中已有一笔未决请求时需要，后续成功合并成最后一条。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    next: Option<Newer>,
    // 与最近一次完整登录绑定。旧版凭据不会因升级自动获得 SSH 交接资格。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    direct: Option<DirectStamp>,
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.proof.zeroize();
    }
}

fn hex_id(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(super) fn valid_proof(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn random_id() -> Outcome<String> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| Fault::Storage)?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}

fn stable_origin(origin: &str) -> &str {
    if remote_access::same_device_platform(origin, "60.208.15.90:50000") {
        remote_access::FIELD_TLS_ORIGIN
    } else {
        origin
    }
}

fn owner_id(origin: &str, account: &str) -> String {
    let stable = stable_origin(origin);
    format!(
        "{:x}",
        Sha256::digest(format!("vertical/v1\n{stable}\n{account}"))
    )
}

fn slot_id(owner: &str, device: &str, role: u8) -> String {
    format!("{:x}", Sha256::digest(format!("{owner}\n{device}\n{role}")))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    mode: LoginMode,
    device_id: Option<String>,
    connection_revision: u64,
    role: u8,
}

impl Target {
    fn from_login(request: &LoginRequest) -> Self {
        Self {
            mode: request.mode,
            device_id: request.device_id.clone(),
            connection_revision: request.connection_revision,
            role: request.role,
        }
    }

    async fn resolve(&self, state: &AppState, login: &Session) -> Outcome<(String, u64)> {
        login.check(state)?;
        let selected = state.conn_manager.connection_target();
        if self.connection_revision != selected.revision || !matches!(self.role, 1 | 2) {
            return Err(Fault::Unbound);
        }
        let (id, registration) = match (
            self.mode,
            self.device_id.as_deref(),
            selected.remote.as_deref(),
        ) {
            (LoginMode::Remote, Some(id), Some(remote))
                if remote.device.device_id == id
                    && remote.active()
                    && remote.endpoint == login.origin =>
            {
                (id.to_owned(), 0)
            }
            (LoginMode::Direct, None, None) => {
                // 101 口连接到的 DSP 必须与模块运维当前选择一致。不能按站名、铭牌或管理地址猜测。
                let address = selected.manager_addr.clone();
                // 本地身份快查不等待普通网络诊断的长超时，避免阻塞正常维护。
                tokio::time::timeout(Duration::from_secs(3), async {
                    if address == "11.22.33.1:17000" {
                        return field_identity(&address, &login.origin).await;
                    }
                    let (field, selected) = tokio::try_join!(
                        field_identity("11.22.33.1:17000", &login.origin),
                        field_identity(&address, &login.origin),
                    )?;
                    if field != selected {
                        return Err(Fault::Conflict);
                    }
                    Ok(field)
                })
                .await
                .map_err(|_| Fault::Unavailable)??
            }
            _ => return Err(Fault::Unbound),
        };
        if !valid_id(&id) || super::target_changed(Some(&selected.changes)) {
            return Err(Fault::Unbound);
        }
        login.check(state)?;
        Ok((id, registration))
    }
}

async fn field_identity(address: &str, origin: &str) -> Outcome<(String, u64)> {
    let channel = tonic::transport::Channel::from_shared(format!("http://{address}"))
        .map_err(|_| Fault::Unbound)?
        .connect_lazy();
    let mut request = tonic::Request::new(Empty {});
    request.metadata_mut().insert(
        "x-mskdsp-identity-only",
        tonic::metadata::MetadataValue::from_static("1"),
    );
    let response = ModuleManageClient::new(channel)
        .get_platform_access_config(request)
        .await
        .map_err(|_| Fault::Unavailable)?
        .into_inner();
    // 与现场业务备份一致，关闭 DSP 主动接入不影响已备案且令牌仍在的现场直连。
    if !response.token_configured
        || response.revision == 0
        || !remote_access::same_device_platform(origin, &response.platform_target)
    {
        return Err(Fault::Unbound);
    }
    Ok((response.device_id, response.revision))
}

pub(super) struct Plan {
    login: Session,
    device: String,
    registration: u64,
    version: Version,
    proof: Option<Zeroizing<String>>,
    // 自己实际用过的值才带本机验证 ID。仅从平台读取的值不自动成为本机缓存。
    local_id: Option<String>,
    prior_id: Option<String>,
    access_epoch: u64,
    from_platform: bool,
    has_prior: bool,
}

impl Plan {
    pub(super) fn reusable(&self) -> Option<&str> {
        self.proof.as_ref().map(|value| value.as_str())
    }

    fn matches_record(&self, record: &Record) -> bool {
        self.version == record.version()
            && self.from_platform
            && record
                .proof
                .as_ref()
                .is_some_and(|p| Some(p.as_str()) == self.reusable())
    }

    fn matches_local(&self, item: &Entry) -> bool {
        self.version.generation == item.version.generation
            && item.local().is_some_and(|(id, proof)| {
                self.local_id.as_deref() == Some(id) && self.reusable() == Some(proof)
            })
    }

    fn accepts_receipt(&self, current: &Entry) -> bool {
        self.version.generation == current.version.generation
            && self.version.revision.checked_add(1) == Some(current.version.revision)
            && self.prior_id.as_deref() == Some(current.latest_id())
            && matches!(
                current.action,
                Action::Cached | Action::CachedDelivery | Action::Save | Action::Deliver
            )
    }

    fn unchanged_access(&self, state: &AppState) -> bool {
        state.security_login.vault.epoch(&self.login, &self.device) == self.access_epoch
    }

    // 证书握手后仍需重读 DSP 备案和本机记录。回执、交接只改状态，不改变验证 ID。
    pub(super) async fn still_authorized(&self, state: &AppState, request: &LoginRequest) -> bool {
        let target = Target::from_login(request);
        if self.local_id.is_some() {
            let Ok((device, registration)) = target.resolve(state, &self.login).await else {
                return false;
            };
            return device == self.device
                && registration == self.registration
                && self.unchanged_access(state)
                && state
                    .security_login
                    .vault
                    .read(state, &self.login, &device, request.role)
                    .is_ok_and(|(_, item)| item.is_some_and(|item| self.matches_local(&item)));
        }
        // 借用其他上位机同步的凭据时，仍须在线核实平台授权及版本。
        let checked = tokio::try_join!(
            target.resolve(state, &self.login),
            self.login.get(state, &self.device, request.role),
        );
        checked.is_ok_and(|((id, registration), record)| {
            id == self.device
                && registration == self.registration
                && self.unchanged_access(state)
                && self.matches_record(&record)
        })
    }
}

pub(super) fn verified(
    manager: &SecurityLoginManager,
    request: &LoginRequest,
    response: &LoginResult,
) -> bool {
    let Some(id) = response.session_id.as_deref() else {
        return false;
    };
    if response.state != "authenticated"
        || response.code != "authenticated"
        || response.request_id != request.request_id
        || response.mode != request.mode
        || response.device_id != request.device_id
        || response.role != Some(request.role)
        || response.username.as_deref() != Some(request.username.as_str())
        || response.challenge_id.is_some()
        || response.activation_serial.is_some()
        || response.steps.len() != 4
        || response.legacy_compatibility != (response.certificate_group == Some("old"))
        || !response
            .steps
            .iter()
            .zip(["connect", "tls", "authenticate", "initialize"])
            .all(|(step, expected)| step.id == expected && step.state == "success")
        || !response
            .verified_proof
            .as_ref()
            .is_some_and(|proof| valid_proof(proof))
    {
        return false;
    }
    let mut inner = manager.inner.lock();
    SecurityLoginManager::prune(&mut inner);
    inner.connections.get(id).is_some_and(|connection| {
        let ctx = &connection.context;
        ctx.kind == ConnectionKind::Authenticated
            && ctx.request_id == request.request_id
            && ctx.username == request.username
            && ctx.role == request.role
            && ctx.device_version.is_some()
            && ctx.device_version == response.device_version
            && !super::target_changed(ctx.target_changes.as_ref())
            && ctx.remote.as_ref().is_none_or(|r| r.active())
            && ctx.remote.as_ref().map(|r| r.device.device_id.as_str())
                == request.device_id.as_deref()
    })
}

struct Lookup {
    login: Session,
    device: String,
    registration: u64,
    baseline: Version,
    access_epoch: u64,
    record: Option<Record>,
    local: Option<Entry>,
    fault: Option<Fault>,
}

impl Lookup {
    // Login 复用本机已验证值时只读本机凭据库和 DSP 备案。
    // 状态查询、换机确认和首次获取他人同步的值走独立的在线核对。
    async fn load(
        state: &AppState,
        target: &Target,
        foreground: Option<LoginPurpose>,
    ) -> Outcome<Self> {
        let login = Session::capture(state)?;
        let (device, registration) = target.resolve(state, &login).await?;
        let queue = &state.security_login.vault;
        let access_epoch = queue.epoch(&login, &device);
        let (baseline, local) = queue.read(state, &login, &device, target.role)?;
        if foreground.is_some() && local.as_ref().is_some_and(Entry::local_decision) {
            return Ok(Self {
                login,
                device,
                registration,
                baseline,
                access_epoch,
                record: None,
                local,
                fault: None,
            });
        }

        let (record, fault, granted) = match login.get(state, &device, target.role).await {
            Ok(record) => (Some(record), None, true),
            Err(reason @ (Fault::Insecure | Fault::Unavailable)) => {
                // 只有尚未取得本机凭据的首次登录和后台状态刷新才用目录核对授权。
                // 网络超时不会撤销已经验证的本机身份，明文入口不传输纵密认证值。
                let directory = tokio::time::timeout(
                    Duration::from_secs(2),
                    remote_access::devices_by_id(&state.platform_auth, &device),
                )
                .await;
                login.check(state)?;
                let granted = match directory {
                    Ok(Ok(rows)) => {
                        if !rows
                            .iter()
                            .any(|row| row.device_id == device && row.allow_ssh)
                        {
                            queue.revoke(state, &login, &device)?;
                            return Err(Fault::Revoked);
                        }
                        queue.directory_granted(
                            state,
                            &login,
                            &device,
                            target.role,
                            access_epoch,
                        )?;
                        true
                    }
                    Ok(Err(error))
                        if error.downcast_ref::<tonic::Status>().is_some_and(|s| {
                            matches!(
                                s.code(),
                                tonic::Code::PermissionDenied | tonic::Code::NotFound
                            )
                        }) =>
                    {
                        queue.revoke(state, &login, &device)?;
                        return Err(Fault::Revoked);
                    }
                    Ok(Err(error))
                        if error
                            .downcast_ref::<tonic::Status>()
                            .is_some_and(|s| s.code() == tonic::Code::Unauthenticated) =>
                    {
                        return Err(Fault::Denied)
                    }
                    _ => false,
                };
                (None, Some(reason), granted)
            }
            Err(error) => return Err(error),
        };
        login.check(state)?;
        if state.conn_manager.connection_target().revision != target.connection_revision {
            return Err(Fault::Unbound);
        }
        // 查询期间提交、撤权或换机均可能结束，不能用查询前的本机副本。
        let (baseline, local) = queue.read(state, &login, &device, target.role)?;
        if queue.epoch(&login, &device) != access_epoch {
            return Err(Fault::Revoked);
        }
        let access = DirectAccess::new(
            &login,
            &device,
            target,
            registration,
            baseline.generation,
            access_epoch,
        );
        if granted {
            queue.remember_direct_access(access);
        } else if local.is_none()
            && foreground.is_some()
            && !(foreground.is_some_and(LoginPurpose::remember) && queue.has_direct_access(&access))
        {
            // 未获得本次设备授权时仍允许现场登录，不保存凭据。
            return Err(Fault::DirectoryUnavailable);
        }
        Ok(Self {
            login,
            device,
            registration,
            baseline,
            access_epoch,
            record,
            local,
            fault,
        })
    }

    fn summary(&self) -> Status {
        let mut status = self
            .record
            .as_ref()
            .map(|record| Status::current(&self.device, record))
            .unwrap_or_else(|| self.fault.unwrap_or(Fault::Unavailable).status());
        let Some(item) = &self.local else {
            return status;
        };
        status.local_verified = item.local().is_some();
        status.sync_pending = item.upload();
        if status.local_verified {
            if status.sync_pending {
                status.state = "pending";
                status.message = if !self.login.secure() {
                    "已在本机加密保存。使用同一账号登录平台 HTTPS 入口后自动补传"
                } else if self.fault.is_some() {
                    "平台暂时不可用，连接恢复后自动补传"
                } else {
                    "正在优先同步至平台，不影响纵密操作"
                }
                .into();
            } else {
                status.state = if self.fault.is_some() {
                    "unavailable"
                } else {
                    "saved"
                };
                status.message = if self.fault.is_some() {
                    "上次已同步，暂时无法刷新平台状态"
                } else {
                    "本机验证成功，已同步至平台"
                }
                .into();
            }
        } else {
            match item.action {
                Action::Reject | Action::CheckRejected | Action::Inactive => {
                    status.state = "rejected";
                    status.message = "原密码已停用，请手动输入当前密码".into();
                }
                Action::Conflict => {
                    status.state = "conflict";
                    status.message = "设备绑定或凭据版本已变化，请核对后手动登录".into();
                }
                Action::Revoked => return Fault::Revoked.status(),
                _ => {}
            }
        }
        status
    }

    fn status(&self, state: &AppState) -> Status {
        let mut status = self.summary();
        if self.registration > 0 {
            status.direct_delivery = self.local.as_ref().and_then(|item| {
                state
                    .security_login
                    .vault
                    .direct_status(item, self.registration)
            });
        }
        if status.direct_delivery.is_none()
            && self.local.as_ref().is_some_and(|item| item.delivery())
            && state
                .security_login
                .vault
                .note(&self.login, &self.device)
                .is_none()
        {
            status
                .message
                .push_str("。DSP 采集资料尚未确认更新，请核对维护连接");
        }
        if let Some(record) = self
            .record
            .as_ref()
            .filter(|record| record.empty_replacement())
        {
            if status.state == "missing" {
                status.message = if state.security_login.vault.reset_confirmed(
                    &self.login,
                    &self.device,
                    record.generation,
                    self.registration,
                    state.conn_manager.connection_target().revision,
                ) {
                    "DSP 已确认停用两个角色的旧凭据，可接入新装置并分别登录".into()
                } else {
                    "平台已清除两个角色的原绑定，尚未确认 DSP 停用旧凭据，请先核对维护连接".into()
                };
            }
        }
        if status.direct_delivery.is_none() {
            if let Some(note) = state.security_login.vault.note(&self.login, &self.device) {
                status.message.push_str("。");
                status.message.push_str(note);
            }
        }
        status
    }

    fn plan(self, purpose: LoginPurpose) -> Outcome<Plan> {
        let local = self.local.as_ref();
        if local.is_some_and(|entry| entry.action == Action::Revoked) {
            return Err(Fault::Revoked);
        }
        let from_platform = self
            .record
            .as_ref()
            .is_some_and(|value| value.proof.is_some());
        let version = local
            .map(|entry| entry.version)
            .or_else(|| self.record.as_ref().map(Record::version))
            .unwrap_or(self.baseline);
        let mut plan = Plan {
            login: self.login,
            device: self.device,
            registration: self.registration,
            version,
            proof: None,
            local_id: None,
            from_platform,
            prior_id: local.map(|entry| entry.latest_id().to_owned()),
            access_epoch: self.access_epoch,
            has_prior: from_platform || local.and_then(Entry::local).is_some(),
        };
        if purpose == LoginPurpose::Manual {
            // 本次输入只能通过实际登录验证。保留基线，不加载密码，也不让失败输入改写原值。
            return Ok(plan);
        }
        if let Some(item) = local {
            if let Some((id, proof)) = item.local() {
                if let Some(record) = &self.record {
                    if item.version != record.version() && !item.may_be_accepted(record) {
                        return Err(Fault::Conflict);
                    }
                }
                plan.local_id = Some(id.to_owned());
                plan.proof = Some(Zeroizing::new(proof.to_owned()));
                plan.from_platform = matches!(item.action, Action::Cached | Action::CachedDelivery)
                    || self
                        .record
                        .as_ref()
                        .and_then(|r| r.proof.as_ref())
                        .is_some_and(|p| p.as_str() == proof);
                return Ok(plan);
            }
            // 旧交接通知没有认证值。换机后的空版本允许新装置的初次一键流程。
            if item.action != Action::Deliver
                || (self.record.is_none() && item.version.revision > 0)
            {
                return Err(Fault::Conflict);
            }
        }
        if let Some(record) = self.record {
            if record.version().revision > 0 && record.proof.is_none() {
                return Err(Fault::Conflict);
            }
            plan.version = record.version();
            plan.proof = record.proof;
        }
        Ok(plan)
    }
}

// 只接收已成功读取的当前账号设备目录。断网、DSP 离线、缺少远程服务不构成撤权。
pub(super) fn directory_denied(state: &AppState, remote: &remote_access::RemoteConnection) {
    let Ok(login) = Session::capture(state) else {
        return;
    };
    if remote.active()
        && remote.endpoint == login.origin
        && valid_id(&remote.device.device_id)
        && state
            .security_login
            .vault
            .revoke(state, &login, &remote.device.device_id)
            .is_err()
    {
        tracing::warn!("纵密维护权限已变更，本机凭据停用状态未能持久保存");
    }
}

pub(super) async fn prepare(
    state: &AppState,
    request: &LoginRequest,
    purpose: LoginPurpose,
) -> Result<Option<Plan>, &'static str> {
    if purpose == LoginPurpose::Legacy {
        return Ok(None);
    }
    let lookup = Lookup::load(state, &Target::from_login(request), Some(purpose)).await;
    match lookup {
        Ok(lookup)
            if purpose == LoginPurpose::Manual
                && lookup
                    .local
                    .as_ref()
                    .is_some_and(|item| item.action == Action::Revoked) =>
        {
            Ok(None)
        }
        Ok(lookup) => lookup.plan(purpose).map(Some).map_err(|err| match err {
            Fault::Revoked => "平台已确认设备不可用或维护权限已撤销，未使用旧密码",
            _ => "已停用旧密码或绑定有变化，请核实后手动输入当前密码",
        }),
        Err(Fault::Unbound) if request.mode == LoginMode::Direct => Ok(None),
        Err(_) if purpose == LoginPurpose::Manual => Ok(None),
        Err(Fault::DirectoryUnavailable) if purpose == LoginPurpose::OneClick => Ok(None),
        Err(Fault::Denied | Fault::Revoked) => Err("无法确认该设备的纵密维护权限，请重新登录平台"),
        Err(_) => Err("无法核实设备和密码版本，请手动登录"),
    }
}

pub(super) async fn finish(
    state: &AppState,
    request: &LoginRequest,
    purpose: LoginPurpose,
    response: &mut LoginResult,
    plan: Plan,
    cancellation: &watch::Receiver<bool>,
) {
    let rejected = plan.reusable().is_some()
        && response.state == "failed"
        && response.code == "credentials_rejected";
    // 装置要求改密时也不再允许后台继续使用旧值。新密码只在完整重登后单独入队。
    let expired = plan.has_prior
        && purpose.remember()
        && response.state == "password_change_required"
        && matches!(response.code, "default_password" | "password_expired")
        && response.username.as_deref() == Some(request.username.as_str())
        && response.role == Some(request.role)
        && response
            .challenge_id
            .as_ref()
            .is_some_and(|id| state.security_login.connection_active(id));
    let save = purpose.remember() && verified(&state.security_login, request, response);
    if !save && !rejected && !expired {
        return;
    }
    let confirmed_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0);
    // 发生重连、注销、目标变化或会话被取消时丢弃临时值，保留上一条已确认记录。
    let target = Target::from_login(request);
    let Ok((device, registration)) = target.resolve(state, &plan.login).await else {
        return;
    };
    if device != plan.device
        || registration != plan.registration
        || *cancellation.borrow()
        || (save && !verified(&state.security_login, request, response))
    {
        return;
    }
    let Ok(id) = random_id() else { return };
    let (action, proof) = if save {
        let Some(mut value) = response.verified_proof.take() else {
            return;
        };
        (Action::Save, std::mem::take(&mut *value))
    } else if let Some(proof) = plan.reusable() {
        // 后台仅停用版本和值都与本次被拒记录一致的凭据。
        (Action::CheckRejected, Entry::rejected_tag(proof))
    } else if plan.from_platform {
        (Action::Reject, String::new())
    } else {
        (Action::Conflict, String::new())
    };
    let item = Entry {
        owner: plan.login.owner.clone(),
        device,
        role: request.role,
        id,
        action,
        version: plan.version,
        confirmed_at_ms,
        proof,
        submitted: false,
        next: None,
        direct: DirectStamp::new(request.mode, registration, plan.version.revision, action),
    };
    let queue = &state.security_login.vault;
    if queue.store(state, &plan, item).is_err() {
        tracing::warn!("纵密凭据未能写入本机安全队列，不影响已建立的维护会话");
        queue.hint(
            &plan.login,
            &plan.device,
            Some("本机保存未完成，请核对设备和平台凭据状态"),
        );
        if save {
            response.credential_notice =
                Some("登录成功，本次未能安全保存凭据，已建立的会话仍可使用。");
        }
    } else if save {
        // 从本机已授权的记录一键登录时无需访问平台，仍可在相同现场会话中继续核实另一角色。
        queue.remember_direct_access(DirectAccess::new(
            &plan.login,
            &plan.device,
            &target,
            registration,
            plan.version.generation,
            plan.access_epoch,
        ));
        response.credential_notice = None;
    } else if rejected {
        response.message = "装置明确拒绝了已记住的密码，已停用该版本，请手动输入当前密码".into();
    }
    queue.wake_upload();
}

#[tauri::command]
pub async fn get_vertical_security_credential_status(
    state: tauri::State<'_, AppState>,
    request: Target,
) -> Result<Status, String> {
    Ok(match Lookup::load(&state, &request, None).await {
        Ok(lookup) => lookup.status(&state),
        Err(error) => error.status(),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResetRequest {
    mode: LoginMode,
    device_id: Option<String>,
    connection_revision: u64,
    role: u8,
    expected_device_id: String,
    binding: String,
    revision: String,
}

#[tauri::command]
pub async fn reset_vertical_security_credentials(
    state: tauri::State<'_, AppState>,
    request: ResetRequest,
) -> Result<Status, String> {
    let manager = &state.security_login;
    let busy = "请退出纵密工作台并等待正在执行的操作结束";
    let _guard = manager.authentication.try_lock().map_err(|_| busy)?;
    {
        let mut inner = manager.inner.lock();
        SecurityLoginManager::prune(&mut inner);
        if !inner.connections.is_empty() || !inner.pending.is_empty() {
            return Err(busy.into());
        }
    }
    let target = Target {
        mode: request.mode,
        device_id: request.device_id,
        connection_revision: request.connection_revision,
        role: request.role,
    };
    let lookup = Lookup::load(&state, &target, None)
        .await
        .map_err(|e| e.status().message)?;
    let current = lookup
        .record
        .as_ref()
        .ok_or("请先登录平台 HTTPS 入口再确认换机")?;
    if lookup.device != request.expected_device_id
        || !current.accepts_reset(&request.binding, &request.revision)
        || target.resolve(&state, &lookup.login).await
            != Ok((lookup.device.clone(), lookup.registration))
    {
        return Err("目标或任一角色的密码版本已改变，请重新核对".into());
    }
    let id = random_id().map_err(|e| e.status().message)?;
    lookup
        .login
        .reset(&state, &lookup.device, current, &id)
        .await
        .map_err(|_| "平台未确认清除，请先刷新核实两角色状态")?;
    manager
        .vault
        .after_reset(
            &state,
            &lookup.login,
            &lookup.device,
            current.generation + 1,
            &id,
        )
        .map_err(|_| "平台已清除，但本机待传记录清理未确认，请刷新后检查")?;
    let mut status = Status::new(
        "missing",
        "平台已清除旧绑定，新装置需分别验证两个角色；未更改装置密码",
    );
    status.device_id = Some(lookup.device);
    Ok(status)
}

#[derive(Serialize)]
struct CollectorAccount<'a> {
    revision: u64,
    verified_at_ms: i64,
    username: &'static str,
    login_digest: &'a str,
}

#[derive(Serialize)]
struct CollectorInput<'a> {
    device_id: &'a str,
    generation: u64,
    administrator: CollectorAccount<'a>,
    operator: CollectorAccount<'a>,
}

fn collection_account(record: &Record) -> Outcome<CollectorAccount<'_>> {
    let (username, _) = automatic_account(record.role).ok_or(Fault::Conflict)?;
    let digest = record
        .proof
        .as_ref()
        .map(|value| value.as_str())
        .unwrap_or("");
    Ok(CollectorAccount {
        revision: record.version().revision,
        verified_at_ms: record.confirmed_at_ms,
        username: if digest.is_empty() { "" } else { username },
        login_digest: digest,
    })
}

fn collection_input(
    device: &str,
    administrator: &Record,
    operator: &Record,
) -> Outcome<Zeroizing<Vec<u8>>> {
    // 两次读取必须看到同一代次与同一对版本，期间有人改密或换机就丢弃整份交接。
    if !valid_id(device)
        || administrator.role != 1
        || operator.role != 2
        || administrator.generation != operator.generation
        || administrator.revisions != operator.revisions
    {
        return Err(Fault::Conflict);
    }
    let data = CollectorInput {
        device_id: device,
        generation: administrator.generation,
        administrator: collection_account(administrator)?,
        operator: collection_account(operator)?,
    };
    let mut bytes = Zeroizing::new(Vec::with_capacity(1024));
    serde_json::to_writer(&mut *bytes, &data).map_err(|_| Fault::Conflict)?;
    bytes.push(b'\n');
    Ok(bytes)
}
