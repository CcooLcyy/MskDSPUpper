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

#[path = "security_login_vault_platform.rs"]
mod platform;
#[path = "security_login_vault_queue.rs"]
mod queue;
use platform::Session;
pub(crate) use queue::monitor;
pub(super) use queue::Queue;

#[cfg(test)]
#[path = "security_login_vault_tests.rs"]
mod tests;

type Outcome<T> = Result<T, Fault>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    Unbound,
    Denied,
    Insecure,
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
            Self::Insecure => Status::new(
                "secure_channel_required",
                "密码不会经明文连接同步。请使用平台 HTTPS 入口重新登录",
            ),
            Self::Conflict => Status::new(
                "conflict",
                "设备绑定或密码版本已变化，请刷新后用当前密码手动登录",
            ),
            Self::Unavailable => Status::new(
                "unavailable",
                "暂时无法核实平台凭据，未尝试其他密码，可手动登录",
            ),
            Self::Storage => Status::new(
                "unavailable",
                "本机安全凭据库不可用，请核对 Windows 凭据管理器",
            ),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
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
    binding: Option<String>,
    revision: Option<String>,
    device_id: Option<String>,
}

impl Status {
    fn new(state: &'static str, message: &str) -> Self {
        Self {
            state,
            message: message.into(),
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
    Save,
    Reject,
    Conflict,
    Deliver,
}

// 只存在于当前人员的 Windows 凭据库；没有 Debug，绝不经过 Tauri IPC。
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
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.proof.zeroize();
    }
}

impl Entry {
    fn valid(&self) -> bool {
        self.version.generation > 0
            && valid_id(&self.device)
            && matches!(self.role, 1 | 2)
            && hex_id(&self.owner, 64)
            && hex_id(&self.id, 32)
            && match self.action {
                Action::Save => valid_proof(&self.proof) && self.confirmed_at_ms > 0,
                Action::Reject => self.proof.is_empty() && self.version.revision > 0,
                _ => self.proof.is_empty(),
            }
    }

    fn slot(&self) -> String {
        slot_id(&self.owner, &self.device, self.role)
    }

    fn transition(&mut self, action: Action) {
        self.proof.zeroize();
        self.action = action;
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

fn owner_id(origin: &str, account: &str) -> String {
    let stable = if remote_access::same_device_platform(origin, "60.208.15.90:50000") {
        remote_access::FIELD_TLS_ORIGIN
    } else {
        origin
    };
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
    _slot: Option<tokio::sync::OwnedMutexGuard<()>>,
    version: Version,
    proof: Option<Zeroizing<String>>,
    from_platform: bool,
    has_prior: bool,
}

impl Plan {
    pub(super) fn reusable(&self) -> Option<&str> {
        self.proof.as_ref().map(|value| value.as_str())
    }

    fn matches_record(&self, record: &Record) -> bool {
        self.version == record.version()
            && (!self.from_platform
                || record
                    .proof
                    .as_ref()
                    .is_some_and(|p| Some(p.as_str()) == self.reusable()))
    }

    // TLS 握手及前台让行可能等待数秒。仅复用已存密码时，发出前再核验授权和原设备版本。
    pub(super) async fn still_authorized(&self, state: &AppState, request: &LoginRequest) -> bool {
        let target = Target::from_login(request);
        let checked = tokio::try_join!(
            target.resolve(state, &self.login),
            self.login.get(state, &self.device, request.role),
        );
        checked.is_ok_and(|((id, registration), record)| {
            id == self.device && registration == self.registration && self.matches_record(&record)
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
    slot: Option<tokio::sync::OwnedMutexGuard<()>>,
    record: Option<Record>,
    local: Option<Entry>,
    fault: Option<Fault>,
}

impl Lookup {
    async fn load(state: &AppState, target: &Target, reserve: bool) -> Outcome<Self> {
        let login = Session::capture(state)?;
        let (device, registration) = target.resolve(state, &login).await?;
        // 只等待同一账号、同一设备和同一角色的在途提交，不持有凭据库锁等待网络。
        let slot = if reserve {
            let key = slot_id(&login.owner, &device, target.role);
            Some(state.security_login.vault.slot(&key).lock_owned().await)
        } else {
            None
        };
        let local = state
            .security_login
            .vault
            .read(state, &login, &device, target.role)?;
        let (record, fault) = match login.get(state, &device, target.role).await {
            Ok(record) => (Some(record), None),
            Err(reason @ (Fault::Insecure | Fault::Unavailable)) => {
                // 过渡期只在现有目录仍明确授权本设备时保留本机待传项，不通过旧通道发送认证值。
                let directory = tokio::time::timeout(
                    Duration::from_secs(3),
                    remote_access::list_devices(&state.platform_auth),
                )
                .await
                .map_err(|_| Fault::Unavailable)?
                .map_err(|_| Fault::Unavailable)?;
                if !directory
                    .iter()
                    .any(|row| row.device_id == device && row.allow_ssh)
                {
                    return Err(Fault::Denied);
                }
                (None, Some(reason))
            }
            Err(error) => return Err(error),
        };
        login.check(state)?;
        if state.conn_manager.connection_target().revision != target.connection_revision {
            return Err(Fault::Unbound);
        }
        Ok(Self {
            login,
            device,
            registration,
            slot,
            record,
            local,
            fault,
        })
    }

    fn status(&self, state: &AppState) -> Status {
        let mut status = self
            .record
            .as_ref()
            .map(|record| Status::current(&self.device, record))
            .unwrap_or_else(|| self.fault.unwrap_or(Fault::Unavailable).status());
        if let Some(item) = &self.local {
            match item.action {
                Action::Save if !self.login.secure() => {
                    status.message = "本次密码已验证，仅在本机加密待传。请使用平台 HTTPS 入口重新登录，系统会自动补传".into();
                }
                Action::Save => {
                    status.state = "pending";
                    status.message = "登录已验证，正在优先同步至平台。连接恢复后将自动补传".into();
                }
                Action::Reject => {
                    status.state = "rejected";
                    status.message = "已停止使用被拒绝或需修改的密码，正在同步停用状态".into();
                }
                Action::Conflict => {
                    status.state = "conflict";
                    status.message =
                        "密码版本冲突或本机记录已停用，请刷新后手动输入当前密码".into();
                }
                Action::Deliver
                    if state
                        .security_login
                        .vault
                        .note(&self.login, &self.device)
                        .is_none() =>
                {
                    status
                        .message
                        .push_str("。DSP 采集资料尚未确认更新，请核对维护连接");
                }
                Action::Deliver => {}
            }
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
        if let Some(note) = state.security_login.vault.note(&self.login, &self.device) {
            status.message.push_str("。");
            status.message.push_str(note);
        }
        status
    }

    fn allow_manual_save(&self) -> bool {
        // 未知代次时可以临时使用手动输入，不能把本机已有的操作改写成初代首次保存。
        self.record.is_some() || self.local.is_none()
    }

    fn plan(self, purpose: LoginPurpose) -> Outcome<Plan> {
        let version = self
            .record
            .as_ref()
            .map(Record::version)
            .unwrap_or(Version::INITIAL);
        let from_platform = self
            .record
            .as_ref()
            .is_some_and(|value| value.proof.is_some());
        let mut plan = Plan {
            login: self.login,
            device: self.device,
            registration: self.registration,
            version,
            _slot: self.slot,
            proof: None,
            from_platform,
            has_prior: from_platform
                || self
                    .local
                    .as_ref()
                    .is_some_and(|entry| entry.action == Action::Save),
        };
        if purpose == LoginPurpose::Manual {
            return Ok(plan);
        }
        // 未知的设备代次不能当作初代。只允许人工验证后以初代空记录为条件排队。
        if self.record.is_none() && (self.local.is_some() || plan.login.secure()) {
            return Err(self.fault.unwrap_or(Fault::Unavailable));
        }
        if let Some(item) = self.local.as_ref() {
            match item.action {
                Action::Reject | Action::Conflict => return Err(Fault::Conflict),
                Action::Save => {
                    // 未获回执期间仅限同一人员、同一设备和未变化的基线。跨代绝不重放。
                    if item.version != version {
                        let equivalent = item.version.generation == version.generation
                            && self
                                .record
                                .as_ref()
                                .and_then(|r| r.proof.as_ref())
                                .is_some_and(|p| p.as_str() == item.proof);
                        if !equivalent {
                            return Err(Fault::Conflict);
                        }
                    } else {
                        plan.proof = Some(Zeroizing::new(item.proof.clone()));
                        plan.from_platform = self
                            .record
                            .as_ref()
                            .and_then(|r| r.proof.as_ref())
                            .is_some_and(|p| p.as_str() == item.proof);
                        return Ok(plan);
                    }
                }
                Action::Deliver => {}
            }
        }
        if let Some(record) = self.record {
            if record.version().revision > 0 && record.proof.is_none() {
                return Err(Fault::Conflict);
            }
            plan.from_platform = record.proof.is_some();
            plan.proof = record.proof;
        }
        Ok(plan)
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
    let lookup = Lookup::load(state, &Target::from_login(request), true).await;
    match lookup {
        Ok(lookup) if purpose == LoginPurpose::Manual && !lookup.allow_manual_save() => Ok(None),
        Ok(lookup) => lookup.plan(purpose).map(Some).map_err(|err| match err {
            Fault::Conflict => "已停用旧密码或绑定有变化，请核实后手动输入当前密码",
            Fault::Insecure => "待传密码需要通过平台 HTTPS 入口核对设备版本，请切换入口或手动登录",
            _ => "无法确认已保存的纵密密码，未尝试其他密码，请手动登录",
        }),
        // 现场独立维护不以平台存储成功为前提。没有可信目标时不能带出任何凭据。
        Err(Fault::Unbound) if request.mode == LoginMode::Direct => Ok(None),
        Err(_) if purpose == LoginPurpose::Manual => Ok(None),
        Err(Fault::Denied) => Err("无法确认该设备的纵密维护权限，请重新登录平台"),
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
    };
    let queue = &state.security_login.vault;
    if queue.store(state, &plan.login, &item).is_err() {
        tracing::warn!("纵密凭据未能写入本机安全队列，不影响已建立的维护会话");
        queue.hint(
            &plan.login,
            &item.device,
            Some("本机凭据库不可用，未同步本次更新"),
        );
        if save {
            response.credential_notice = Some("登录成功，本机凭据库不可用，本次未记住密码。");
        }
    } else if save {
        response.credential_notice = None;
    } else if rejected {
        response.message = "装置明确拒绝了已记住的密码，已停用该版本，请手动输入当前密码".into();
    }
    drop(plan._slot);
    queue.wake_upload();
}

#[tauri::command]
pub async fn get_vertical_security_credential_status(
    state: tauri::State<'_, AppState>,
    request: Target,
) -> Result<Status, String> {
    Ok(match Lookup::load(&state, &request, false).await {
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
    let lookup = Lookup::load(&state, &target, false)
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
