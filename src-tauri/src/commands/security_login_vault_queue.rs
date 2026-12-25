//! Windows 凭据库保存未收到平台回执的记录。文件系统只有散列索引，重启不依赖当前连接的 DSP。
use super::{
    collection_input, hex_id, slot_id, Action, AppState, Entry, Fault, LoginMode, Outcome, Session,
    Target, Version,
};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::ErrorKind,
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::Notify;
use zeroize::Zeroizing;

#[derive(Default)]
pub(in crate::commands::security_login) struct Queue {
    gate: Mutex<()>,
    slots: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    upload: Notify,
    deliver: Notify,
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

fn remove_item(state: &AppState, login: &Session, slot: &str) -> Outcome<()> {
    login.check(state)?;
    match credential(slot)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(_) => return Err(Fault::Storage),
    }
    match fs::remove_file(root(state, &login.owner).join(slot)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Fault::Storage),
    }
}

impl Queue {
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

    pub(super) fn slot(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut slots = self.slots.lock();
        slots.retain(|_, slot| Arc::strong_count(slot) > 1);
        Arc::clone(slots.entry(key.to_owned()).or_default())
    }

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
    ) -> Outcome<Option<Entry>> {
        let _guard = self.gate.lock();
        login.check(state)?;
        read_item(&login.owner, &slot_id(&login.owner, device, role))
    }

    pub(super) fn store(&self, state: &AppState, login: &Session, item: &Entry) -> Outcome<()> {
        let _guard = self.gate.lock();
        save_item(state, login, item)?;
        self.hint(login, &item.device, None);
        Ok(())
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
        // 先确保换代通知可补发。即使旧请求在途，服务端也会按代次拒绝覆盖。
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
        };
        save_item(state, login, &item)?;
        self.hint(login, device, None);
        self.deliver.notify_one();
        remove_item(state, login, &slot_id(&login.owner, device, 2))?;
        Ok(())
    }

    fn pending(&self, state: &AppState, login: &Session, deliver: bool) -> Vec<Entry> {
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
                if (deliver && item.action == Action::Deliver)
                    || (!deliver && matches!(item.action, Action::Save | Action::Reject))
                {
                    items.push(item);
                }
            }
        }
        items.sort_by_key(|item| std::cmp::Reverse(item.confirmed_at_ms));
        items
    }

    fn current(&self, login: &Session, entry: &Entry) -> bool {
        read_item(&login.owner, &entry.slot())
            .ok()
            .flatten()
            .is_some_and(|current| current.id == entry.id && current.action == entry.action)
    }

    fn acknowledge(
        &self,
        state: &AppState,
        login: &Session,
        mut entry: Entry,
        outcome: Outcome<()>,
    ) -> Outcome<()> {
        let _guard = self.gate.lock();
        // 原请求迟到的回执不能清除新密码，服务端版本冲突也不能自动换版本重发。
        if !self.current(login, &entry) {
            return Ok(());
        }
        match outcome {
            Ok(()) => {
                entry.transition(Action::Deliver);
                entry.version.revision = entry
                    .version
                    .revision
                    .checked_add(1)
                    .ok_or(Fault::Conflict)?;
                save_item(state, login, &entry)?;
                self.hint(login, &entry.device, Some("正在核对 DSP 采集资料"));
                self.deliver.notify_one();
                Ok(())
            }
            Err(Fault::Conflict) => {
                entry.transition(Action::Conflict);
                save_item(state, login, &entry)
            }
            Err(reason) => Err(reason),
        }
    }

    fn complete_delivery(&self, state: &AppState, login: &Session, item: &Entry) {
        let _guard = self.gate.lock();
        if self.current(login, item) {
            let _ = remove_item(state, login, &item.slot());
        }
    }
}

pub(crate) async fn monitor<R: Runtime>(app: AppHandle<R>) {
    let state = app.state::<AppState>();
    // 平台备份和 SSH 交接各自运行。现场维护慢、SSH 不通都不占用下一份成功记录的补传通道。
    tokio::join!(uploads(&state), deliveries(&state));
}

async fn uploads(state: &AppState) {
    let queue = &state.security_login.vault;
    let mut delay = 0_u64;
    let mut last_session = None;
    let mut next = tokio::time::Instant::now();
    loop {
        let forced = tokio::select! {
            _ = queue.upload.notified() => true,
            _ = tokio::time::sleep(Duration::from_secs(5)) => false,
        };
        let Ok(login) = Session::capture(state) else {
            continue;
        };
        if !login.secure() {
            continue;
        }
        let changed = last_session != Some(login.generation);
        if !forced && !changed && tokio::time::Instant::now() < next {
            continue;
        }
        last_session = Some(login.generation);
        let pending = queue.pending(state, &login, false);
        let mut failed = false;
        for entry in pending {
            if login.check(state).is_err() {
                break;
            }
            let Ok(_guard) = queue.slot(&entry.slot()).try_lock_owned() else {
                failed = true;
                continue;
            };
            if !queue.current(&login, &entry) {
                continue;
            }
            let outcome = login.submit(state, &entry).await;
            if queue.acknowledge(state, &login, entry, outcome).is_err() {
                failed = true;
            }
        }
        delay = if failed {
            if changed || forced {
                5
            } else {
                (delay * 2).clamp(5, 300)
            }
        } else {
            60
        };
        next = tokio::time::Instant::now() + Duration::from_secs(delay);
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
        let identity = (login.generation, selected.revision, selected.generation);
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
        let items = queue.pending(state, &login, true);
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
    if target.resolve(state, login).await? != (device.to_owned(), registration) {
        return Err(Fault::Unbound);
    }
    let status = crate::commands::lower_update::verified_collection::deliver(
        state,
        device,
        target.connection_revision,
        login.generation,
        &data,
    )
    .await
    .map_err(|_| Fault::Storage)?;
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
