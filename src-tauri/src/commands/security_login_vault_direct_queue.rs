//! 直连交接独立于平台上传。此处只读取当前平台登录身份和本机凭据，不发起平台请求。
use super::super::DirectReceipt;
use super::{
    load_locked, remove_index, retry_delay, save_item, AppState, Entry, LoginMode, Queue, Session,
    Target,
};
use std::{sync::atomic::Ordering, time::Duration};
use tokio::time::Instant;

impl Queue {
    pub(in crate::commands::security_login::vault) fn profile_changed(&self) {
        self.direct_profile.fetch_add(1, Ordering::AcqRel);
        self.direct.notify_one();
        self.deliver.notify_one();
    }

    pub(in crate::commands::security_login::vault) fn direct_hint(
        &self,
        item: &Entry,
        text: &'static str,
    ) {
        self.direct_hints
            .lock()
            .insert(item.slot(), (item.latest_id().to_owned(), text));
    }

    pub(in crate::commands::security_login::vault) fn direct_status(
        &self,
        item: &Entry,
        registration: u64,
    ) -> Option<&'static str> {
        let stamp = item.direct?;
        if stamp.registration != registration {
            return Some("stale");
        }
        Some(match stamp.receipt {
            DirectReceipt::Stored => "stored",
            DirectReceipt::Applied => "applied",
            DirectReceipt::Waiting => self
                .direct_hints
                .lock()
                .get(&item.slot())
                .filter(|(id, _)| id == item.latest_id())
                .map_or("waiting", |(_, status)| *status),
        })
    }

    fn direct_current(
        &self,
        state: &AppState,
        login: &Session,
        ticket: &Entry,
        profile: u64,
    ) -> bool {
        self.direct_profile.load(Ordering::Acquire) == profile
            && self
                .read(state, login, &ticket.device, ticket.role)
                .is_ok_and(|(_, item)| item.is_some_and(|live| live.same_direct(ticket)))
    }

    fn complete_direct(
        &self,
        state: &AppState,
        login: &Session,
        ticket: &Entry,
        result: &str,
    ) -> bool {
        let _guard = self.gate.lock();
        if self.blocked.lock().contains(&ticket.slot()) {
            return false;
        }
        let Ok((_, Some(mut live))) = load_locked(state, login, &ticket.device, ticket.role) else {
            return false;
        };
        if !live.accept_direct(ticket, result) || save_item(state, login, &live).is_err() {
            return false;
        }
        self.direct_hints.lock().remove(&live.slot());
        // 只清理最后一条后台任务。平台尚未回执时必须保留空索引，供下次登录补传。
        if !live.upload() && !live.delivery() {
            let _ = remove_index(state, login, &live.slot());
        }
        true
    }
}

pub(super) async fn deliveries(state: &AppState) {
    let queue = &state.security_login.vault;
    let mut previous = None;
    let mut attempted: [Option<String>; 2] = [None, None];
    let mut retry_at = None;
    let mut retries = 0;
    loop {
        let forced = tokio::select! {
            _ = queue.direct.notified() => true,
            _ = tokio::time::sleep(Duration::from_secs(5)) => false,
        };
        let Ok(login) = Session::capture(state) else {
            continue;
        };
        let selected = state.conn_manager.connection_target();
        if selected.remote.is_some() {
            continue;
        }
        let identity = queue.ssh_context(&login, selected.revision);
        if previous != Some(identity) {
            previous = Some(identity);
            attempted = [None, None];
            queue.direct_hints.lock().clear();
            retries = 0;
        } else if forced {
            retries = 0;
        } else if retry_at.is_none_or(|at| Instant::now() < at) {
            continue;
        }
        retry_at = None;
        let items = queue.pending(state, &login, Entry::direct_pending);
        if items.is_empty() {
            continue;
        }
        let target = Target {
            mode: LoginMode::Direct,
            device_id: None,
            connection_revision: selected.revision,
            role: 1,
        };
        // 先取得专用于交接的锁，再核对现场 101 口与模块运维目标。与前台登录不共用 SSH。
        let mut failed = queue.ssh_gate.lock().await;
        let (device, registration) = match target.resolve(state, &login).await {
            Ok(value) => value,
            Err(reason) => {
                retry_at = retry_delay(Err(reason), retries).map(|d| Instant::now() + d);
                retries += 1;
                continue;
            }
        };
        for ticket in items.iter().filter(|item| item.device == device) {
            let last = &mut attempted[usize::from(ticket.role - 1)];
            if last.as_deref() == Some(ticket.latest_id()) {
                continue;
            }
            *last = Some(ticket.latest_id().to_owned());
            let Ok(data) = ticket.direct_input(registration) else {
                queue.direct_hint(ticket, "stale");
                continue;
            };
            if *failed == Some(identity) {
                queue.direct_hint(ticket, "unavailable");
                continue;
            }
            let current = || queue.direct_current(state, &login, ticket, identity.profile);
            if !current() {
                continue;
            }
            queue.direct_hint(ticket, "sending");
            let result = crate::commands::lower_update::verified_collection::deliver_direct(
                state,
                &device,
                selected.revision,
                login.generation,
                &data,
                current,
            )
            .await;
            drop(data);
            if !current() {
                continue;
            }
            match result {
                Ok(status @ ("stored" | "applied")) => {
                    if !queue.complete_direct(state, &login, ticket, status) {
                        queue.direct_hint(ticket, "unavailable");
                    }
                }
                Ok("pending") => {
                    queue.direct_hint(ticket, "pending");
                    if let Some(delay) = retry_delay(Ok("pending"), retries) {
                        retry_at = Some(Instant::now() + delay);
                        *last = None;
                    }
                }
                Ok(status @ ("paused" | "stale" | "unsupported")) => {
                    queue.direct_hint(ticket, status);
                }
                _ => {
                    // 同一批次共用一个维护目标，不用另一角色再试失败的 SSH 认证。
                    *failed = Some(identity);
                    queue.direct_hint(ticket, "unavailable");
                }
            }
        }
        retries += 1;
    }
}
