//! 直连交接只引用本机最近一次成功登录的认证值，回执与平台的版本、提交状态分开。
use super::{
    automatic_account, slot_id, Action, Entry, Fault, LoginMode, Outcome, Session, Target,
};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

// 维护权限按设备授予。仅在同一前台会话和直连选择内复用已核实的权限。
// 只允许在目录暂不可用时登记另一个角色的新验证，不能读取其他人的平台凭据。
#[derive(PartialEq, Eq)]
pub(super) struct DirectAccess {
    device_slot: String,
    session: u64,
    connection: u64,
    registration: u64,
    generation: u64,
    epoch: u64,
}

impl DirectAccess {
    pub(super) fn new(
        login: &Session,
        device: &str,
        target: &Target,
        registration: u64,
        generation: u64,
        epoch: u64,
    ) -> Option<Self> {
        (target.mode == LoginMode::Direct && target.device_id.is_none() && registration > 0).then(
            || Self {
                device_slot: slot_id(&login.owner, device, 0),
                session: login.generation,
                connection: target.connection_revision,
                registration,
                generation,
                epoch,
            },
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum DirectReceipt {
    Waiting,
    Stored,
    Applied,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DirectStamp {
    pub(super) registration: u64,
    pub(super) base_revision: u64,
    pub(super) receipt: DirectReceipt,
}

impl DirectStamp {
    pub(super) fn new(
        mode: LoginMode,
        registration: u64,
        base_revision: u64,
        action: Action,
    ) -> Option<Self> {
        (mode == LoginMode::Direct && registration > 0 && action == Action::Save).then_some(Self {
            registration,
            base_revision,
            receipt: DirectReceipt::Waiting,
        })
    }
}

#[derive(Serialize)]
struct DirectAccount<'a> {
    id: &'a str,
    base_revision: u64,
    verified_at_ms: i64,
    username: &'static str,
    login_digest: &'a str,
}

#[derive(Serialize)]
struct DirectPayload<'a> {
    device_id: &'a str,
    registration_revision: u64,
    generation: u64,
    administrator: Option<&'a DirectAccount<'a>>,
    operator: Option<&'a DirectAccount<'a>>,
}

impl Entry {
    pub(super) fn verified_time(&self) -> i64 {
        self.next
            .as_ref()
            .map_or(self.confirmed_at_ms, |next| next.confirmed_at_ms)
    }

    pub(super) fn direct_pending(&self) -> bool {
        self.direct
            .is_some_and(|stamp| stamp.receipt == DirectReceipt::Waiting)
            && self.local().is_some()
    }

    // 平台回执可以推进 revision、将 next 提升为当前项，不能改变本次已核实的认证事件。
    pub(super) fn same_direct(&self, ticket: &Self) -> bool {
        self.direct_pending()
            && self.direct == ticket.direct
            && self.owner == ticket.owner
            && self.device == ticket.device
            && self.role == ticket.role
            && self.version.generation == ticket.version.generation
            && self.verified_time() == ticket.verified_time()
            && self.local() == ticket.local()
    }

    pub(super) fn accept_direct(&mut self, ticket: &Self, result: &str) -> bool {
        if !self.same_direct(ticket) {
            return false;
        }
        let Some(stamp) = &mut self.direct else {
            return false;
        };
        stamp.receipt = match result {
            "stored" => DirectReceipt::Stored,
            "applied" => DirectReceipt::Applied,
            _ => return false,
        };
        true
    }

    pub(super) fn direct_input(&self, registration: u64) -> Outcome<Zeroizing<Vec<u8>>> {
        let stamp = self
            .direct
            .filter(|stamp| stamp.registration == registration)
            .ok_or(Fault::Unbound)?;
        if !self.valid() || !self.direct_pending() {
            return Err(Fault::Conflict);
        }
        let (id, login_digest) = self.local().ok_or(Fault::Conflict)?;
        let account = DirectAccount {
            id,
            base_revision: stamp.base_revision,
            verified_at_ms: self.verified_time(),
            username: automatic_account(self.role).ok_or(Fault::Unbound)?.0,
            login_digest,
        };
        let packet = DirectPayload {
            device_id: &self.device,
            registration_revision: registration,
            generation: self.version.generation,
            administrator: (self.role == 1).then_some(&account),
            operator: (self.role == 2).then_some(&account),
        };
        // 长度受各字段上限约束。只向可清零的 SSH 标准输入缓冲区序列化一次。
        let mut data = Zeroizing::new(Vec::with_capacity(1024));
        serde_json::to_writer(&mut *data, &packet).map_err(|_| Fault::Storage)?;
        data.push(b'\n');
        Ok(data)
    }
}
