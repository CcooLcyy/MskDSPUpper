//! 配置恢复专用的临时纵密会话。仅由配置备份后端调用，不向 WebView 暴露原始文件或会话。
use super::{
    admin, automatic_account, operator, operator_codec, run_login_exclusive, target_changed,
    AdminRequest, AdminResult, AppState, LoginMode, LoginRequest, OperatorRequest, OperatorResult,
    SecurityLoginManager, MANAGED_PASSWORD,
};
use operator_codec::Row;
use tokio::sync::MutexGuard;

#[path = "security_login_backup_data.rs"]
mod data;
use data::{
    build, catalog_names, check_inventory, check_table, parse_bundle, Bundle, Certificates, Names,
    KINDS, LABELS, MAX_TOTAL,
};

// 只在配置恢复的单次确认记录中持有，不实现 Clone、Debug 或 Serialize。
pub(crate) struct Plan {
    pub changes: Vec<String>,
    binding: Binding,
    before: Bundle,
    names: Names,
    bidirectional: bool,
    imports: Certificates,
    tables: [Option<Vec<Row>>; 4],
}

#[derive(PartialEq, Eq)]
struct Binding {
    device: Option<String>,
    address: String,
    revision: u64,
    endpoint: String,
    account: String,
    certificate_generation: u64,
}

const TARGET_CHANGED: &str = "纵密恢复目标、模块运维连接或登录证书已变化，请重新预演";

impl Binding {
    fn capture(state: &AppState, device: Option<&str>) -> Result<Self, String> {
        let current = state.conn_manager.connection_target();
        let (endpoint, _, generation) = state
            .platform_auth
            .remote_credentials()
            .map_err(|_| TARGET_CHANGED)?;
        let account = state
            .platform_auth
            .account_id_for_session(generation)
            .ok_or(TARGET_CHANGED)?;
        if current.remote.as_ref().map(|r| r.device.device_id.as_str()) != device
            || current
                .remote
                .as_ref()
                .is_some_and(|r| !r.active() || r.endpoint != endpoint)
            || target_changed(Some(&current.changes))
            || device.is_some_and(str::is_empty)
        {
            return Err(TARGET_CHANGED.into());
        }
        Ok(Self {
            device: device.map(str::to_owned),
            address: current.manager_addr,
            revision: current.revision,
            endpoint,
            account,
            certificate_generation: state.security_login.inner.lock().config_generation,
        })
    }

    fn verify(&self, state: &AppState) -> Result<(), String> {
        if Self::capture(state, self.device.as_deref())? != *self {
            return Err(TARGET_CHANGED.into());
        }
        Ok(())
    }
}

fn login_failure(role: u8, code: &str, message: String) -> String {
    // 采集让行未确认时未发送纵密账号，保留连接失败原文。
    if code.starts_with("maintenance_") {
        return message;
    }
    let role_name = if role == 1 { "系统管理员" } else { "安全操作员" };
    format!(
        "纵密{role_name}认证未完成，{message}。请先在纵密工作台完成首次登录或处理账号状态，再退出工作台重试"
    )
}

// 不借用前台连接。读取也会改变操作员会话内的草稿版本，不能让后台读取使草稿失效。
struct Exclusive<'a> {
    authentication: MutexGuard<'a, ()>,
    _probe: MutexGuard<'a, ()>,
}

impl<'a> Exclusive<'a> {
    fn acquire(manager: &'a SecurityLoginManager) -> Result<Self, String> {
        let busy = "纵密装置已有登录或维护操作，请先退出纵密工作台再预演恢复";
        let authentication = manager.authentication.try_lock().map_err(|_| busy)?;
        let probe = manager.management_probe.try_lock().map_err(|_| busy)?;
        let mut inner = manager.inner.lock();
        SecurityLoginManager::prune(&mut inner);
        if !inner.connections.is_empty() || !inner.pending.is_empty() {
            return Err(busy.into());
        }
        Ok(Self {
            authentication,
            _probe: probe,
        })
    }

    async fn login<'s>(
        &'s self,
        state: &'s AppState,
        binding: &'s Binding,
        role: u8,
    ) -> Result<Session<'s>, String> {
        binding.verify(state)?;
        let mut random = [0_u8; 16];
        getrandom::fill(&mut random).map_err(|_| "无法为纵密恢复分配临时会话")?;
        let request_id = format!("restore-{:032x}", u128::from_be_bytes(random));
        let (username, _) = automatic_account(role).ok_or("纵密恢复角色无效")?;
        let mode = if binding.device.is_some() {
            LoginMode::Remote
        } else {
            LoginMode::Direct
        };
        let request = LoginRequest {
            request_id: request_id.clone(),
            mode,
            device_id: binding.device.clone(),
            connection_revision: binding.revision,
            role,
            username: username.to_owned(),
            password: MANAGED_PASSWORD.into(),
        };
        // 只走普通登录的单次认证分支。默认凭据、改密、激活、账号切换均不在此流程执行。
        let result = run_login_exclusive(state, request, super::LoginPurpose::Restore, &self.authentication).await?;
        let mut session = Session {
            state,
            binding,
            request_id,
            id: String::new(),
        };
        if result.state != "authenticated" {
            return Err(login_failure(role, result.code, result.message));
        }
        if result.role != Some(role)
            || result.mode != mode
            || result.device_id != binding.device
            || result.request_id != session.request_id
        {
            return Err(TARGET_CHANGED.into());
        }
        session.id = result.session_id.ok_or("纵密装置未建立有效会话")?;
        binding.verify(state)?;
        Ok(session)
    }
}

struct Session<'a> {
    state: &'a AppState,
    binding: &'a Binding,
    request_id: String,
    id: String,
}

impl Drop for Session<'_> {
    fn drop(&mut self) {
        // 也涵盖一次性改密/激活挑战和调用方取消，绝不关闭其他登录请求的连接。
        let _ = self.state.security_login.cancel(&self.request_id);
    }
}

impl Session<'_> {
    async fn operator(
        &self,
        kind: &str,
        revision: Option<String>,
        rows: Option<Vec<Row>>,
    ) -> Result<OperatorResult, String> {
        self.binding.verify(self.state)?;
        let result = self
            .state
            .security_login
            .run_operator(OperatorRequest {
                session_id: self.id.clone(),
                action: if rows.is_some() { "save" } else { "read" }.into(),
                kind: kind.into(),
                revision,
                rows,
            })
            .await?;
        self.binding.verify(self.state)?;
        Ok(result)
    }

    async fn admin(
        &self,
        action: &str,
        name: Option<String>,
        data: Option<Vec<u8>>,
    ) -> Result<AdminResult, String> {
        self.binding.verify(self.state)?;
        let result = self
            .state
            .security_login
            .run_admin(AdminRequest {
                session_id: self.id.clone(),
                action: action.into(),
                certificate_type: name.as_ref().map(|_| 5),
                name,
                data,
                tunnel_id: None,
            })
            .await?;
        self.binding.verify(self.state)?;
        Ok(result)
    }

    async fn tables(&self, expected: &Bundle) -> Result<ReadState, String> {
        let mut revisions = [const { String::new() }; 4];
        let mut bidirectional = false;
        for (index, kind) in KINDS.iter().copied().enumerate() {
            let result = self.operator(kind, None, None).await?;
            if result.kind != kind || result.revision.is_empty() {
                return Err("纵密装置返回的配置表或版本无效".into());
            }
            check_table(index, &expected.files[index], &result.raw)?;
            if kind == "tunnels"
                && (result.certificates.len() != expected.certificates.len()
                    || result
                        .certificates
                        .iter()
                        .any(|name| !expected.certificates.contains_key(name)))
            {
                return Err(
                    "纵密操作员读取的加密网关证书目录与目标备份不一致，请重新采集并预演".into(),
                );
            }
            revisions[index] = result.revision;
            bidirectional = result.bidirectional_allowed;
        }
        Ok(ReadState {
            revisions,
            bidirectional,
        })
    }

    async fn inventory(&self, expected: &Certificates) -> Result<Names, String> {
        let list = self
            .admin("list_certificates", None, None)
            .await?
            .certificates;
        let names = catalog_names(&list)?;
        let mut actual = Certificates::new();
        let mut total = 0usize;
        for entry in list.into_iter().filter(|c| c.certificate_type == 5) {
            let name = entry
                .name
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .to_string();
            if !expected.contains_key(&name) {
                return Err("目标纵密加密网关证书目录已变化，请重新采集后预演".into());
            }
            let bytes = self
                .admin("read_certificate", Some(entry.name), None)
                .await?
                .data
                .ok_or("纵密装置未返回加密网关证书")?;
            total += bytes.len();
            if total > MAX_TOTAL {
                return Err("目标纵密证书总量超出备份上限".into());
            }
            actual.insert(name, bytes);
        }
        check_inventory(expected, &actual)?;
        Ok(names)
    }

    async fn import(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        self.admin(
            "import_certificate",
            Some(name.into()),
            Some(bytes.to_vec()),
        )
        .await?;
        let list = self
            .admin("list_certificates", None, None)
            .await?
            .certificates;
        let names = catalog_names(&list)?;
        if names.get(name) != Some(&5) {
            return Err("纵密证书写入后未在加密网关证书目录中找到对应条目".into());
        }
        let entry = list
            .into_iter()
            .find(|c| c.certificate_type == 5 && c.name.rsplit('/').next() == Some(name))
            .ok_or("纵密证书目录变化，无法回读")?;
        let result = self
            .admin("read_certificate", Some(entry.name), None)
            .await?;
        if result.data.as_deref() != Some(bytes) {
            return Err("纵密加密网关证书已导入，但回读内容不一致".into());
        }
        Ok(())
    }
}

struct ReadState {
    revisions: [String; 4],
    bidirectional: bool,
}

pub(crate) async fn preview(
    state: &AppState,
    remote_device: Option<&str>,
    bundle: &[u8],
    target_bundle: &[u8],
) -> Result<Plan, String> {
    let binding = Binding::capture(state, remote_device)?;
    let source = parse_bundle(bundle).map_err(|e| format!("来源备份不可用，{e}"))?;
    let before = parse_bundle(target_bundle).map_err(|e| format!("目标备份不可用，{e}"))?;
    let scope = Exclusive::acquire(&state.security_login)?;
    let bidirectional = {
        let operator = scope.login(state, &binding, 2).await?;
        operator.tables(&before).await?.bidirectional
    };
    let names = {
        let admin = scope.login(state, &binding, 1).await?;
        admin.inventory(&before.certificates).await?
    };
    let draft = build(source, &before, &names, bidirectional)?;
    binding.verify(state)?;
    Ok(Plan {
        changes: draft.changes,
        binding,
        before,
        names,
        bidirectional,
        imports: draft.imports,
        tables: draft.tables,
    })
}

fn check_save(index: usize, kind: &str, verified: bool) -> Result<(), String> {
    if verified && kind == KINDS[index] {
        Ok(())
    } else {
        Err(format!(
            "纵密{}表写入后回读不一致，已停止后续操作",
            LABELS[index]
        ))
    }
}

/// 成功值表示是否有表已写入并核对，需要操作员手动安排装置重启。
pub(crate) async fn apply(
    state: &AppState,
    remote_device: Option<&str>,
    mut plan: Plan,
) -> Result<bool, String> {
    if plan.binding.device.as_deref() != remote_device {
        return Err(TARGET_CHANGED.into());
    }
    plan.binding.verify(state)?;
    let scope = Exclusive::acquire(&state.security_login)?;
    let mut started = false;
    let result = apply_once(state, &scope, &mut plan, &mut started).await;
    match result {
        Err(reason) if started => Err(format!(
            "纵密装置可能已部分写入，{reason}。请先核对现场状态，请勿重复提交"
        )),
        other => other,
    }
}

async fn apply_once(
    state: &AppState,
    scope: &Exclusive<'_>,
    plan: &mut Plan,
    started: &mut bool,
) -> Result<bool, String> {
    // 有证书要导入时，必须先验证四张表。无证书变化时只需要后面的操作员会话。
    if !plan.imports.is_empty() {
        let operator = scope.login(state, &plan.binding, 2).await?;
        if operator.tables(&plan.before).await?.bidirectional != plan.bidirectional {
            return Err("纵密装置策略能力已变化，请重新预演".into());
        }
    }
    {
        let admin = scope.login(state, &plan.binding, 1).await?;
        if admin.inventory(&plan.before.certificates).await? != plan.names {
            return Err("目标纵密证书目录已变化，请重新预演".into());
        }
        for (name, bytes) in std::mem::take(&mut plan.imports) {
            *started = true;
            admin.import(&name, &bytes).await?;
            plan.before.certificates.insert(name.clone(), bytes);
            plan.names.insert(name, 5);
        }
        if *started && admin.inventory(&plan.before.certificates).await? != plan.names {
            return Err("纵密导入后的证书目录与预演不一致".into());
        }
    }
    // 此次读取生成的四个版本只属于当前会话。保存时既有操作员接口还会逐张重读比对。
    let operator = scope.login(state, &plan.binding, 2).await?;
    let current = operator.tables(&plan.before).await?;
    if current.bidirectional != plan.bidirectional {
        return Err("纵密装置策略能力已变化，请重新预演".into());
    }
    let mut reboot_needed = false;
    for (index, revision) in current.revisions.into_iter().enumerate() {
        if let Some(rows) = plan.tables[index].take() {
            *started = true;
            let result = operator
                .operator(KINDS[index], Some(revision), Some(rows))
                .await
                .map_err(|e| format!("纵密{}表写入未完成，{e}", LABELS[index]))?;
            check_save(index, &result.kind, result.verified)?;
            reboot_needed = true;
        }
    }
    plan.binding.verify(state)?;
    Ok(reboot_needed)
}

#[cfg(test)]
#[path = "security_login_backup_tests.rs"]
mod tests;
