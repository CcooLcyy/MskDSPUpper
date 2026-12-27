//! 本机已验证值和未决操作原子保存在凭据库，只有需后台处理的记录保留空索引。
use super::{
    collection_input, hex_id, local::Floor, slot_id, stable_origin, Action, AppState, DirectAccess,
    Entry, Fault, LoginMode, Outcome, Plan, Record, Session, Target, Version,
};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::ErrorKind,
    path::PathBuf,
    time::Duration,
};
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::Notify;
use zeroize::Zeroizing;

#[path = "security_login_vault_direct_queue.rs"]
mod direct;

// 两条路径对同一个直连维护账号只允许一次失败。模块列表刷新不代表 SSH 凭据变化。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct SshContext {
    session: u64,
    revision: u64,
    profile: u64,
}

#[derive(Default)]
pub(in crate::commands::security_login) struct Queue {
    gate: Mutex<()>,
    // 即使 Windows 凭据库写入失败，本进程也不允许复用被停用或被撤权的身份。
    blocked: Mutex<HashSet<String>>,
    // 撤权时递增。撤权前发起的查询结果不能重新授权，已完成的登录也不能补写。
    epochs: Mutex<HashMap<String, u64>>,
    upload: Notify,
    deliver: Notify,
    direct: Notify,
    direct_access: Mutex<Option<DirectAccess>>,
    direct_profile: std::sync::atomic::AtomicU64,
    direct_hints: Mutex<HashMap<String, (String, &'static str)>>,
    ssh_gate: tokio::sync::Mutex<Option<SshContext>>,
    hints: Mutex<HashMap<String, &'static str>>,
    disabled: Mutex<HashMap<String, (u64, u64, u64, u64)>>,
}

fn root(state: &AppState, owner: &str) -> PathBuf {
    state
        .runtime_paths
        .data_dir()
        .join("vertical-pending")
        .join(owner)
}

fn credential(slot: &str) -> Outcome<keyring::Entry> {
    if !hex_id(slot, 64) {
        return Err(Fault::Storage);
    }
    keyring::Entry::new("com.mskdsp.upper:vertical-v1", slot).map_err(|_| Fault::Storage)
}

fn read_item(owner: &str, slot: &str) -> Outcome<Option<Entry>> {
    let encoded = match credential(slot)?.get_password() {
        Ok(text) => Zeroizing::new(text),
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(_) => return Err(Fault::Storage),
    };
    let value: Entry = serde_json::from_str(&encoded).map_err(|_| Fault::Storage)?;
    if value.owner != owner || value.slot() != slot || !value.valid() {
        return Err(Fault::Storage);
    }
    Ok(Some(value))
}

fn save_item(state: &AppState, login: &Session, item: &Entry) -> Outcome<()> {
    login.check(state)?;
    if item.owner != login.owner || !item.valid() {
        return Err(Fault::Storage);
    }
    let slot = item.slot();
    let dir = root(state, &login.owner);
    fs::create_dir_all(&dir).map_err(|_| Fault::Storage)?;
    let path = dir.join(&slot);
    // 先建可恢复索引，再单次替换系统凭据。进程中断最多留下空索引。
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(_) => {}
        Err(e)
            if e.kind() == ErrorKind::AlreadyExists
                && fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() == 0) => {}
        _ => return Err(Fault::Storage),
    }
    let raw = Zeroizing::new(serde_json::to_string(item).map_err(|_| Fault::Storage)?);
    credential(&slot)?
        .set_password(&raw)
        .map_err(|_| Fault::Storage)
}

fn remove_index(state: &AppState, login: &Session, slot: &str) -> Outcome<()> {
    match fs::remove_file(root(state, &login.owner).join(slot)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Fault::Storage),
    }
}

fn remove_item(state: &AppState, login: &Session, slot: &str) -> Outcome<()> {
    login.check(state)?;
    match credential(slot)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(_) => return Err(Fault::Storage),
    }
    remove_index(state, login, slot)
}

fn floor_key(login: &Session, device: &str) -> String {
    slot_id(stable_origin(&login.origin), device, 0)
}

fn floor(login: &Session, device: &str) -> Outcome<Floor> {
    match credential(&floor_key(login, device))?.get_password() {
        Ok(raw) => serde_json::from_str(&raw).map_err(|_| Fault::Storage),
        Err(keyring::Error::NoEntry) => Ok(Floor::default()),
        Err(_) => Err(Fault::Storage),
    }
}

fn save_floor(login: &Session, device: &str, value: &Floor) -> Outcome<()> {
    let text = serde_json::to_string(value).map_err(|_| Fault::Storage)?;
    credential(&floor_key(login, device))?
        .set_password(&text)
        .map_err(|_| Fault::Storage)
}

// 此函数及下方 *_locked 只持有本机短锁，不等待网络或认证完成。
fn load_locked(
    state: &AppState,
    login: &Session,
    device: &str,
    role: u8,
) -> Outcome<(Version, Option<Entry>)> {
    login.check(state)?;
    if !matches!(role, 1 | 2) {
        return Err(Fault::Unbound);
    }
    let slot = slot_id(&login.owner, device, role);
    let known = floor(login, device)?;
    let version = known.version(role);
    let mut item = read_item(&login.owner, &slot)?;
    if let Some(entry) = item.as_mut() {
        if !known.allows(entry) && entry.action != Action::Revoked {
            // 一旦发现本机其他账号已确认的换代或更高版本，不再交给登录或上传。
            entry.transition(if known.inactive(role) {
                Action::Inactive
            } else {
                Action::Conflict
            });
            entry.version = version;
            save_item(state, login, entry)?;
        }
    } else if known.inactive(role) {
        item = Some(Entry {
            owner: login.owner.clone(),
            device: device.into(),
            role,
            version,
            id: super::random_id()?,
            action: Action::Inactive,
            proof: String::new(),
            submitted: false,
            next: None,
            direct: None,
            confirmed_at_ms: 0,
        });
    }
    Ok((version, item))
}

impl Queue {
    pub(super) fn ssh_context(&self, login: &Session, revision: u64) -> SshContext {
        SshContext {
            session: login.generation,
            revision,
            profile: self
                .direct_profile
                .load(std::sync::atomic::Ordering::Acquire),
        }
    }

    pub(super) fn remember_direct_access(&self, value: Option<DirectAccess>) {
        if value.is_some() {
            *self.direct_access.lock() = value;
        }
    }

    pub(super) fn has_direct_access(&self, value: &Option<DirectAccess>) -> bool {
        value.is_some() && self.direct_access.lock().as_ref() == value.as_ref()
    }

    pub(super) fn reset_confirmed(
        &self,
        login: &Session,
        device: &str,
        generation: u64,
        registration: u64,
        connection_revision: u64,
    ) -> bool {
        self.disabled
            .lock()
            .get(&slot_id(&login.owner, device, 0))
            .copied()
            == Some((
                login.generation,
                generation,
                registration,
                connection_revision,
            ))
    }

    // 提交和交接不持锁等待网络，前台可以直接读取已验证的记录。

    pub(super) fn note(&self, login: &Session, device: &str) -> Option<&'static str> {
        self.hints
            .lock()
            .get(&slot_id(&login.owner, device, 0))
            .copied()
    }

    pub(super) fn hint(&self, login: &Session, device: &str, note: Option<&'static str>) {
        let slot = slot_id(&login.owner, device, 0);
        let mut notes = self.hints.lock();
        if let Some(note) = note {
            notes.insert(slot, note);
        } else {
            notes.remove(&slot);
        }
    }

    pub(super) fn read(
        &self,
        state: &AppState,
        login: &Session,
        device: &str,
        role: u8,
    ) -> Outcome<(Version, Option<Entry>)> {
        let _guard = self.gate.lock();
        if self
            .blocked
            .lock()
            .contains(&slot_id(&login.owner, device, role))
        {
            return Err(Fault::Revoked);
        }
        load_locked(state, login, device, role)
    }

    pub(super) fn epoch(&self, login: &Session, device: &str) -> u64 {
        self.epochs
            .lock()
            .get(&slot_id(&login.owner, device, 0))
            .copied()
            .unwrap_or_default()
    }

    fn advance_epoch(&self, login: &Session, device: &str) {
        let mut epochs = self.epochs.lock();
        let number = epochs.entry(slot_id(&login.owner, device, 0)).or_default();
        *number = number.saturating_add(1);
    }

    pub(super) fn revoke(&self, state: &AppState, login: &Session, device: &str) -> Outcome<()> {
        let _guard = self.gate.lock();
        login.check(state)?;
        self.advance_epoch(login, device);
        let keys = [
            slot_id(&login.owner, device, 1),
            slot_id(&login.owner, device, 2),
        ];
        self.blocked.lock().extend(keys.iter().cloned());
        let known = floor(login, device)?;
        for (role, key) in [1, 2].into_iter().zip(keys) {
            let mut entry = match read_item(&login.owner, &key)? {
                Some(item) => item,
                None => Entry {
                    owner: login.owner.clone(),
                    device: device.into(),
                    role,
                    id: super::random_id()?,
                    version: known.version(role),
                    action: Action::Inactive,
                    proof: String::new(),
                    confirmed_at_ms: 0,
                    next: None,
                    direct: None,
                    submitted: false,
                },
            };
            if entry.action != Action::Revoked {
                entry.transition(Action::Revoked);
                save_item(state, login, &entry)?;
            }
            self.blocked.lock().remove(&key);
        }
        Ok(())
    }

    pub(super) fn directory_granted(
        &self,
        state: &AppState,
        login: &Session,
        device: &str,
        role: u8,
        epoch: u64,
    ) -> Outcome<()> {
        let _guard = self.gate.lock();
        login.check(state)?;
        if self.epoch(login, device) != epoch {
            return Err(Fault::Revoked);
        }
        let slot = slot_id(&login.owner, device, role);
        if read_item(&login.owner, &slot)?.is_some_and(|item| item.action == Action::Revoked) {
            // 新的正向授权只允许再次验证。绝不还原被撤销的密码。
            remove_item(state, login, &slot)?;
        }
        Ok(())
    }

    pub(super) fn observe(
        &self,
        state: &AppState,
        login: &Session,
        device: &str,
        record: &Record,
        epoch: u64,
    ) -> Outcome<()> {
        let _guard = self.gate.lock();
        login.check(state)?;
        if self.epoch(login, device) != epoch {
            return Err(Fault::Revoked);
        }
        let slot = slot_id(&login.owner, device, record.role);
        let mut value = floor(login, device)?;
        let before = value.clone();
        let mut current = read_item(&login.owner, &slot)?;
        value.observe(record, current.as_ref())?;
        if before != value {
            self.persist_floor(login, device, &value)?;
        }
        if let Some(item) = current.as_mut() {
            if item.action == Action::Revoked {
                // 已重新在线授权。旧值已经销毁，必须从当前版本重新验证。
                remove_item(state, login, &slot)?;
            } else if !value.allows(item) {
                if matches!(item.action, Action::Cached | Action::CachedDelivery)
                    && item.version.generation == record.generation
                    && record
                        .proof
                        .as_ref()
                        .is_some_and(|p| p.as_str() == item.proof)
                {
                    // 其他人刚用同一个值完成验证，本机仍保留自己实际登录的时间和 ID。
                    item.version = record.version();
                    save_item(state, login, item)?;
                } else {
                    let _ = load_locked(state, login, device, record.role)?;
                }
            }
        }
        self.blocked.lock().remove(&slot);
        Ok(())
    }

    fn persist_floor(&self, login: &Session, device: &str, value: &Floor) -> Outcome<()> {
        if let Err(error) = save_floor(login, device, value) {
            self.blocked
                .lock()
                .extend([1, 2].map(|role| slot_id(&login.owner, device, role)));
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn store(&self, state: &AppState, plan: &Plan, mut item: Entry) -> Outcome<()> {
        let login = &plan.login;
        let _guard = self.gate.lock();
        if !plan.unchanged_access(state) {
            return Err(Fault::Revoked);
        }
        let key = item.slot();
        let disable = item.action != Action::Save;
        let result = (|| {
            if self.blocked.lock().contains(&key) {
                return Err(Fault::Revoked);
            }
            let (known, current) = load_locked(state, login, &item.device, item.role)?;
            if let Some(old) = &current {
                if plan.local_id.is_some() && !plan.matches_local(old) {
                    return Err(Fault::Conflict);
                }
                if old.version != plan.version {
                    // 认证过程中原请求收到了回执，只能接续这条已确认的本机记录。
                    if !plan.accepts_receipt(old) {
                        return Err(Fault::Conflict);
                    }
                    item.version = old.version;
                }
            } else if plan.local_id.is_some() || known > plan.version {
                return Err(Fault::Conflict);
            }
            let staged = Entry::stage(current, item)?;
            save_item(state, login, &staged)?;
            self.hint(login, &staged.device, None);
            self.direct_hints.lock().remove(&key);
            if staged.direct_pending() {
                self.direct.notify_one();
            }
            Ok(())
        })();
        if result == Err(Fault::Storage) && disable {
            self.blocked.lock().insert(key);
        }
        result
    }

    pub(super) fn wake_upload(&self) {
        self.upload.notify_one();
    }

    pub(super) fn after_reset(
        &self,
        state: &AppState,
        login: &Session,
        device: &str,
        generation: u64,
        id: &str,
    ) -> Outcome<()> {
        let _guard = self.gate.lock();
        login.check(state)?;
        // 先记录设备代次下限，其他平台账号的旧缓存和在途提交也不能再使用。
        let mut value = floor(login, device)?;
        value.advance(generation)?;
        self.persist_floor(login, device, &value)?;
        let item = Entry {
            owner: login.owner.clone(),
            device: device.into(),
            role: 1,
            id: id.into(),
            version: Version {
                generation,
                revision: 0,
            },
            confirmed_at_ms: 0,
            action: Action::Deliver,
            proof: String::new(),
            submitted: false,
            next: None,
            direct: None,
        };
        save_item(state, login, &item)?;
        self.hint(login, device, None);
        for role in [1, 2] {
            self.blocked
                .lock()
                .remove(&slot_id(&login.owner, device, role));
        }
        self.deliver.notify_one();
        remove_item(state, login, &slot_id(&login.owner, device, 2))?;
        Ok(())
    }

    fn pending(&self, state: &AppState, login: &Session, accept: fn(&Entry) -> bool) -> Vec<Entry> {
        let mut items = Vec::new();
        let Ok(paths) = fs::read_dir(root(state, &login.owner)) else {
            return items;
        };
        for path in paths.flatten() {
            let Ok(slot) = path.file_name().into_string() else {
                continue;
            };
            if !hex_id(&slot, 64) {
                continue;
            }
            let _guard = self.gate.lock();
            if login.check(state).is_err() {
                break;
            }
            if let Ok(Some(item)) = read_item(&login.owner, &slot) {
                if !self.blocked.lock().contains(&slot) && accept(&item) {
                    items.push(item);
                }
            }
        }
        items.sort_by_key(|item| std::cmp::Reverse(item.verified_time()));
        items
    }

    fn current_locked(
        &self,
        state: &AppState,
        login: &Session,
        item: &Entry,
    ) -> Outcome<Option<Entry>> {
        if self.blocked.lock().contains(&item.slot()) {
            return Ok(None);
        }
        let (_, local) = load_locked(state, login, &item.device, item.role)?;
        Ok(local.filter(|entry| entry.same_request(item)))
    }

    // 读到未决请求的旧基线并不能排除服务端仍在提交。未确认的原请求保持相同 ID，
    // 只有收到精确回执才接续下一笔，绝不根据任意平台版本抬高写入基线。
    fn begin_submit(
        &self,
        state: &AppState,
        login: &Session,
        pending: &Entry,
        record: Option<&Record>,
    ) -> Outcome<Option<Entry>> {
        let _guard = self.gate.lock();
        let Some(mut job) = self.current_locked(state, login, pending)? else {
            return Ok(None);
        };
        if let Some(record) = record {
            job.reconcile(record)?;
            save_item(state, login, &job)?;
        }
        if !matches!(job.action, Action::Save | Action::Reject) {
            return Ok(None);
        }
        if !job.submitted {
            job.submitted = true;
            save_item(state, login, &job)?;
        }
        Ok(Some(job))
    }

    fn acknowledge(
        &self,
        state: &AppState,
        login: &Session,
        original: &Entry,
        outcome: Outcome<()>,
    ) -> Outcome<()> {
        if matches!(outcome, Err(Fault::Revoked)) {
            return self.revoke(state, login, &original.device);
        }
        let _guard = self.gate.lock();
        let Some(mut entry) = self.current_locked(state, login, original)? else {
            return Ok(());
        };
        match outcome {
            Ok(()) => {
                // 重新读取，保留发送过程中刚刚完成验证的新值。
                entry.acknowledged()?;
                save_item(state, login, &entry)?;
                let mut value = floor(login, &entry.device)?;
                value.committed(entry.role, entry.version, original.action == Action::Reject)?;
                self.persist_floor(login, &entry.device, &value)?;
                if entry.upload() {
                    self.wake_upload();
                } else {
                    self.hint(login, &entry.device, Some("正在核对 DSP 采集资料"));
                    self.deliver.notify_one();
                }
                Ok(())
            }
            Err(Fault::Conflict) => {
                entry.transition(Action::Conflict);
                save_item(state, login, &entry)
            }
            Err(reason) => Err(reason),
        }
    }

    async fn synchronize(&self, state: &AppState, login: &Session, pending: &Entry) -> Outcome<()> {
        let record = if pending.submitted || pending.action == Action::CheckRejected {
            // 只处理可信查询。查询超时、乱序或响应无效时保留待传项，绝不冒充本次写回执。
            Some(login.get(state, &pending.device, pending.role).await?)
        } else {
            None
        };
        let Some(job) = self.begin_submit(state, login, pending, record.as_ref())? else {
            return Ok(());
        };
        let result = login.submit(state, &job).await;
        self.acknowledge(state, login, &job, result)
    }

    fn complete_delivery(&self, state: &AppState, login: &Session, item: &Entry) {
        let _guard = self.gate.lock();
        if let Ok(Some(mut live)) = self.current_locked(state, login, item) {
            if live.action == Action::Deliver {
                // 无认证值的旧版通知或换机通知不作为本机验证记录。
                let _ = remove_item(state, login, &live.slot());
            } else {
                live.delivered();
                if save_item(state, login, &live).is_ok() && !live.direct_pending() {
                    // 清理后台索引即可，下一次一键登录仍从系统凭据库读取同一个值。
                    let _ = remove_index(state, login, &live.slot());
                }
            }
        }
    }

    // 任何一方有新认证待传或处于停用核对中，旧的双角色资料都不得交接给 DSP。
    fn ready_for_handoff(
        &self,
        state: &AppState,
        login: &Session,
        device: &str,
        tickets: &[&Entry],
        snapshot: Option<[&Record; 2]>,
    ) -> bool {
        let _guard = self.gate.lock();
        for role in [1, 2] {
            if self
                .blocked
                .lock()
                .contains(&slot_id(&login.owner, device, role))
            {
                return false;
            }
            let Ok((known, current)) = load_locked(state, login, device, role) else {
                return false;
            };
            let record = snapshot.map(|pair| pair[usize::from(role - 1)]);
            if !matches_handoff(role, known, current.as_ref(), tickets, record) {
                return false;
            }
        }
        true
    }
}

// SSH 建连期间任一角色可能刚被验证、停用或完成交接。重新比对两边，
// 即使最初只有一个角色通知，也不能把另一角色的旧快照写入 DSP。
pub(super) fn matches_handoff(
    role: u8,
    known: Version,
    current: Option<&Entry>,
    tickets: &[&Entry],
    record: Option<&Record>,
) -> bool {
    if record.is_some_and(|value| value.role != role || value.version() < known) {
        return false;
    }
    let ticket = tickets.iter().find(|item| item.role == role);
    let Some(item) = current else {
        return ticket.is_none();
    };
    if item.upload() || matches!(item.action, Action::Revoked | Action::Conflict) {
        return false;
    }
    if let Some(value) = record {
        if value.version() < item.version
            || (item.action == Action::Inactive && value.proof.is_some())
            || item
                .local()
                .is_some_and(|(_, proof)| value.proof.as_ref().map(|p| p.as_str()) != Some(proof))
        {
            return false;
        }
    }
    match ticket {
        Some(ticket) => item.delivery() && item.same_request(ticket),
        None => !item.delivery(),
    }
}

pub(crate) async fn monitor<R: Runtime>(app: AppHandle<R>) {
    let state = app.state::<AppState>();
    // 平台备份和 SSH 交接各自运行。现场维护慢、SSH 不通都不占用下一份成功记录的补传通道。
    tokio::join!(
        uploads(&state),
        deliveries(&state),
        direct::deliveries(&state)
    );
}

#[derive(Default)]
pub(super) struct Retry {
    session: Option<u64>,
    online: bool,
    failures: u32,
    next: Option<tokio::time::Instant>,
}

impl Retry {
    pub(super) fn due(
        &mut self,
        generation: u64,
        online: bool,
        forced: bool,
        now: tokio::time::Instant,
    ) -> bool {
        let recovered = self.session != Some(generation) || (!self.online && online);
        self.session = Some(generation);
        self.online = online;
        if recovered || forced {
            self.failures = 0;
            return true;
        }
        self.next.is_none_or(|at| now >= at)
    }

    pub(super) fn schedule(&mut self, failed: bool, now: tokio::time::Instant) {
        self.failures = if failed {
            (self.failures + 1).min(7)
        } else {
            0
        };
        let seconds = if failed {
            (5_u64 << (self.failures - 1)).min(300)
        } else {
            60
        };
        self.next = Some(now + Duration::from_secs(seconds));
    }
}

async fn uploads(state: &AppState) {
    let queue = &state.security_login.vault;
    let mut retry = Retry::default();
    loop {
        let forced = tokio::select! {
            _ = queue.upload.notified() => true,
            _ = tokio::time::sleep(Duration::from_secs(5)) => false,
        };
        let Ok(login) = Session::capture(state) else {
            retry = Retry::default();
            continue;
        };
        if !login.secure() {
            retry = Retry::default();
            continue;
        }
        // 平台断线重连并不一定改变登录代次。恢复在线后无需等满上一次失败退避。
        let online = state.platform_auth.status().connection_state == "online";
        if !retry.due(
            login.generation,
            online,
            forced,
            tokio::time::Instant::now(),
        ) {
            continue;
        }
        let pending = queue.pending(state, &login, Entry::upload);
        let mut failed = false;
        for entry in pending {
            if login.check(state).is_err() {
                break;
            }
            if queue.synchronize(state, &login, &entry).await.is_err() {
                failed = true;
            }
        }
        retry.schedule(failed, tokio::time::Instant::now());
    }
}

pub(super) fn retry_delay(result: Outcome<&'static str>, count: usize) -> Option<Duration> {
    // 只重送已确认的资料，不重试失败的 SSH 身份认证，不触发纵密认证。
    if matches!(result, Err(Fault::Unavailable) | Ok("pending")) {
        [30, 120].get(count).copied().map(Duration::from_secs)
    } else {
        None
    }
}

async fn deliveries(state: &AppState) {
    let queue = &state.security_login.vault;
    let mut previous = None;
    let mut attempted = HashSet::new();
    let mut retry_at = None;
    let mut retries = 0;
    loop {
        let forced = tokio::select! {
            _ = queue.deliver.notified() => true,
            _ = tokio::time::sleep(Duration::from_secs(5)) => false,
        };
        let Ok(login) = Session::capture(state) else {
            continue;
        };
        if !login.secure() {
            continue;
        }
        let selected = state.conn_manager.connection_target();
        let identity = (
            queue.ssh_context(&login, selected.revision),
            selected.generation,
        );
        if previous != Some(identity) {
            previous = Some(identity);
            queue.disabled.lock().clear();
            retries = 0;
            attempted.clear();
        } else if forced {
            retries = 0;
        } else if retry_at.is_none_or(|at| tokio::time::Instant::now() < at) {
            continue;
        }
        retry_at = None;
        let items = queue.pending(state, &login, Entry::delivery);
        if items.is_empty() {
            continue;
        }
        let target = Target {
            mode: if selected.remote.is_some() {
                LoginMode::Remote
            } else {
                LoginMode::Direct
            },
            device_id: selected.remote.as_ref().map(|r| r.device.device_id.clone()),
            connection_revision: selected.revision,
            role: 1,
        };
        let (device, registration) = match target.resolve(state, &login).await {
            Ok(identity) => identity,
            Err(reason) => {
                retry_at =
                    retry_delay(Err(reason), retries).map(|d| tokio::time::Instant::now() + d);
                retries += 1;
                continue;
            }
        };
        let tickets: Vec<_> = items.iter().filter(|item| item.device == device).collect();
        if !tickets.iter().any(|item| !attempted.contains(&item.id)) {
            continue;
        }
        // 仅提交当前平台的最新两角色，不复用排队时的状态。禁止在后台猜测口令、改密或登录纵密。
        let result = handoff(state, &login, &target, &device, registration, &tickets).await;
        retry_at = retry_delay(result, retries).map(|d| tokio::time::Instant::now() + d);
        retries += 1;
        let hint = match result {
            Ok("applied" | "disabled") => None,
            Ok("paused") => Some("DSP 已保留人工或安全暂停，未自动解除"),
            Ok("pending") => Some("DSP 等待双角色验证或采集条件就绪，未触发纵密登录"),
            Ok("stale") => Some("DSP 拒绝了不匹配的采集资料，请核对设备绑定和时间"),
            _ => Some("DSP 采集资料尚未更新，请核对版本、维护配置和已信任的 SSH 主机"),
        };
        queue.hint(&login, &device, hint);
        for ticket in tickets {
            if retry_at.is_none() {
                attempted.insert(ticket.id.clone());
            }
            // 换机空版本保留不含口令的交接通知。下次重新登录平台或重连 DSP 仍需重新确认。
            if matches!(result, Ok("applied")) {
                queue.complete_delivery(state, &login, ticket);
            }
        }
    }
}

async fn handoff(
    state: &AppState,
    login: &Session,
    target: &Target,
    device: &str,
    registration: u64,
    tickets: &[&Entry],
) -> Outcome<&'static str> {
    let queue = &state.security_login.vault;
    if !queue.ready_for_handoff(state, login, device, tickets, None) {
        return Err(Fault::Unavailable);
    }
    let (admin, operator) =
        tokio::try_join!(login.get(state, device, 1), login.get(state, device, 2))?;
    for ticket in tickets {
        if admin.generation < ticket.version.generation
            || (admin.generation == ticket.version.generation
                && admin.revisions[usize::from(ticket.role - 1)] < ticket.version.revision)
        {
            return Err(Fault::Conflict);
        }
    }
    let data = collection_input(device, &admin, &operator)?;
    // 平台查询结束后才串行占用 SSH，平台超时不会阻塞直连交接。
    let mut failed = queue.ssh_gate.lock().await;
    let direct = target.mode == LoginMode::Direct;
    let context = queue.ssh_context(login, target.connection_revision);
    if direct && *failed == Some(context) {
        return Err(Fault::Storage);
    }
    if target.resolve(state, login).await? != (device.to_owned(), registration) {
        return Err(Fault::Unbound);
    }
    let current = || {
        (!direct || queue.ssh_context(login, target.connection_revision) == context)
            && queue.ready_for_handoff(state, login, device, tickets, Some([&admin, &operator]))
    };
    let status = crate::commands::lower_update::verified_collection::deliver(
        state,
        device,
        target.connection_revision,
        login.generation,
        &data,
        current,
    )
    .await
    .map_err(|_| {
        if direct && current() {
            *failed = Some(context);
        }
        Fault::Storage
    })?;
    if status == "disabled" {
        if !admin.empty_replacement() || !operator.empty_replacement() {
            return Err(Fault::Conflict);
        }
        state.security_login.vault.disabled.lock().insert(
            slot_id(&login.owner, device, 0),
            (
                login.generation,
                admin.generation,
                registration,
                target.connection_revision,
            ),
        );
    }
    Ok(status)
}
