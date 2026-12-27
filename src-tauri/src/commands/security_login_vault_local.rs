//! 本机状态变化只在 Windows 凭据库短锁内完成。前台不等待平台或 SSH 交接。
use super::{
    hex_id, slot_id, valid_id, valid_proof, Action, Entry, Fault, Newer, Outcome, Record, Version,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroize;

impl Entry {
    pub(super) fn valid(&self) -> bool {
        self.version.generation > 0
            && valid_id(&self.device)
            && matches!(self.role, 1 | 2)
            && hex_id(&self.owner, 64)
            && hex_id(&self.id, 32)
            && self.direct.is_none_or(|stamp| {
                stamp.registration > 0
                    && stamp.base_revision <= self.version.revision
                    && self.local().is_some()
            })
            && self.next.as_ref().is_none_or(|next| {
                matches!(self.action, Action::Save | Action::Reject)
                    && self.submitted
                    && next.id != self.id
                    && hex_id(&next.id, 32)
                    && valid_proof(&next.proof)
                    && next.confirmed_at_ms > 0
            })
            && match self.action {
                Action::Save => valid_proof(&self.proof) && self.confirmed_at_ms > 0,
                Action::Cached | Action::CachedDelivery => {
                    self.version.revision > 0
                        && valid_proof(&self.proof)
                        && self.confirmed_at_ms > 0
                }
                Action::Reject => self.proof.is_empty() && self.version.revision > 0,
                Action::CheckRejected => hex_id(&self.proof, 64),
                _ => self.proof.is_empty(),
            }
    }

    pub(super) fn slot(&self) -> String {
        slot_id(&self.owner, &self.device, self.role)
    }

    pub(super) fn transition(&mut self, action: Action) {
        self.next = None;
        self.direct = None;
        self.submitted = false;
        self.proof.zeroize();
        self.action = action;
    }

    pub(super) fn upload(&self) -> bool {
        matches!(
            self.action,
            Action::Save | Action::Reject | Action::CheckRejected
        )
    }

    pub(super) fn delivery(&self) -> bool {
        matches!(self.action, Action::Deliver | Action::CachedDelivery)
    }

    pub(super) fn local(&self) -> Option<(&str, &str)> {
        if let Some(next) = &self.next {
            return Some((&next.id, &next.proof));
        }
        matches!(
            self.action,
            Action::Save | Action::CachedDelivery | Action::Cached
        )
        .then_some((self.id.as_str(), self.proof.as_str()))
    }

    // 已验证值可直接登录，明确停用的值也无需等待网络即可拒绝复用。
    pub(super) fn local_decision(&self) -> bool {
        !matches!(
            self.action,
            Action::Deliver | Action::Revoked | Action::Conflict
        )
    }

    pub(super) fn rejected_tag(proof: &str) -> String {
        let tag = Sha256::new()
            .chain_update(b"rejected/v1\n")
            .chain_update(proof.as_bytes())
            .finalize();
        format!("{tag:x}")
    }

    // 只合并同一位操作者在同一台 DSP 上、同一角色和代次的完整认证。
    // 未发送的旧请求可直接替换。已发送的请求保留不变，后继不占用其请求 ID。
    pub(super) fn stage(current: Option<Self>, mut newest: Self) -> Outcome<Self> {
        if !newest.valid() {
            return Err(Fault::Storage);
        }
        let Some(mut current) = current else {
            return Ok(newest);
        };
        if current.slot() != newest.slot()
            || current.version != newest.version
            || current.action == Action::Revoked
        {
            return Err(Fault::Conflict);
        }
        if newest.action == Action::Save
            && current.submitted
            && matches!(current.action, Action::Save | Action::Reject)
        {
            current.direct = newest.direct;
            current.next = Some(Newer {
                id: std::mem::take(&mut newest.id),
                proof: std::mem::take(&mut newest.proof),
                confirmed_at_ms: newest.confirmed_at_ms,
            });
            return Ok(current);
        }
        Ok(newest)
    }

    pub(super) fn promote(&mut self) -> Outcome<()> {
        let mut next = self.next.take().ok_or(Fault::Conflict)?;
        let direct = self.direct.take();
        self.transition(Action::Save);
        self.direct = direct;
        self.id = std::mem::take(&mut next.id);
        self.proof = std::mem::take(&mut next.proof);
        self.confirmed_at_ms = next.confirmed_at_ms;
        Ok(())
    }

    // 只有服务端完全匹配原请求的回执才允许接续到下一版本。
    pub(super) fn acknowledged(&mut self) -> Outcome<()> {
        if !matches!(self.action, Action::Save | Action::Reject) {
            return Err(Fault::Conflict);
        }
        self.version.revision = self
            .version
            .revision
            .checked_add(1)
            .ok_or(Fault::Conflict)?;
        if self.next.is_some() {
            return self.promote();
        }
        self.submitted = false;
        self.action = if self.action == Action::Save {
            Action::CachedDelivery
        } else {
            Action::Deliver
        };
        Ok(())
    }

    pub(super) fn delivered(&mut self) {
        if self.action == Action::CachedDelivery {
            self.action = Action::Cached;
        } else if self.action == Action::Deliver {
            self.transition(Action::Inactive);
        }
    }

    pub(super) fn same_request(&self, other: &Self) -> bool {
        self.id == other.id
            && self.action == other.action
            && self.version == other.version
            && self.slot() == other.slot()
    }

    pub(super) fn may_be_accepted(&self, record: &Record) -> bool {
        self.submitted
            && self.role == record.role
            && self.version.generation == record.generation
            && self.version.revision.checked_add(1) == Some(record.version().revision)
            && match self.action {
                Action::Save => record
                    .proof
                    .as_ref()
                    .is_some_and(|p| p.as_str() == self.proof),
                Action::Reject => record.proof.is_none(),
                _ => false,
            }
    }

    // 被装置拒绝的值不保留登录能力。只比较不可用于登录的本机标记，不删除其他人的新版本。
    pub(super) fn can_reject(&self, record: &Record) -> bool {
        let revision = record.version().revision;
        self.action == Action::CheckRejected
            && record.role == self.role
            && self.version.generation == record.generation
            && revision == self.version.revision
            && record
                .proof
                .as_ref()
                .is_some_and(|proof| Self::rejected_tag(proof) == self.proof)
    }

    pub(super) fn reconcile(&mut self, record: &Record) -> Outcome<()> {
        if record.role != self.role || self.version.generation != record.generation {
            self.transition(Action::Conflict);
        } else if self.action == Action::CheckRejected {
            if self.can_reject(record) {
                self.version = record.version();
                self.transition(Action::Reject);
            } else {
                self.transition(Action::Inactive);
            }
        } else if self.version != record.version() && !self.may_be_accepted(record) {
            self.transition(Action::Conflict);
        }
        Ok(())
    }

    pub(super) fn latest_id(&self) -> &str {
        self.next
            .as_ref()
            .map(|item| item.id.as_str())
            .unwrap_or(&self.id)
    }
}

// 平台账号切换后仍应记住这台 DSP 已确认的换机和失效事件。
// 只记录已经确认的代次与版本下限。没有用户名、账号令牌或登录认证值。
#[derive(Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Seen {
    revision: u64,
    inactive: bool,
    // 读取已看到写入、但确切回执仍未收到。仅允许原始请求继续核对。
    awaiting: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Floor {
    generation: u64,
    roles: [Seen; 2],
}

impl Default for Floor {
    fn default() -> Self {
        Self {
            generation: Version::INITIAL.generation,
            roles: Default::default(),
        }
    }
}

impl Floor {
    pub(super) fn version(&self, role: u8) -> Version {
        Version {
            generation: self.generation,
            revision: self.roles[usize::from(role - 1)].revision,
        }
    }

    pub(super) fn inactive(&self, role: u8) -> bool {
        self.roles[usize::from(role - 1)].inactive
    }

    pub(super) fn committed(&mut self, role: u8, version: Version, inactive: bool) -> Outcome<()> {
        self.advance(version.generation)?;
        let known = &mut self.roles[usize::from(role - 1)];
        if version.revision < known.revision {
            return Err(Fault::Conflict);
        }
        *known = Seen {
            revision: version.revision,
            inactive,
            awaiting: None,
        };
        Ok(())
    }

    pub(super) fn advance(&mut self, generation: u64) -> Outcome<()> {
        if generation < self.generation {
            return Err(Fault::Conflict);
        }
        if generation > self.generation {
            self.generation = generation;
            self.roles = Default::default();
        }
        Ok(())
    }

    pub(super) fn observe(&mut self, record: &Record, current: Option<&Entry>) -> Outcome<()> {
        self.advance(record.generation)?;
        let known = &mut self.roles[usize::from(record.role - 1)];
        let revision = record.version().revision;
        if revision < known.revision {
            return Err(Fault::Conflict);
        }
        if revision > known.revision {
            known.awaiting = current
                .filter(|entry| entry.may_be_accepted(record))
                .map(|e| e.id.clone());
        }
        known.revision = revision;
        known.inactive = revision > 0 && record.proof.is_none();
        Ok(())
    }

    pub(super) fn allows(&self, entry: &Entry) -> bool {
        if entry.version.generation != self.generation {
            return entry.version.generation > self.generation;
        }
        let known = &self.roles[usize::from(entry.role - 1)];
        if entry.version.revision == known.revision {
            return !known.inactive
                || !matches!(entry.action, Action::Cached | Action::CachedDelivery);
        }
        entry.version.revision > known.revision
            || (entry.submitted
                && known.awaiting.as_deref() == Some(entry.id.as_str())
                && entry.version.revision.checked_add(1) == Some(known.revision))
    }
}
