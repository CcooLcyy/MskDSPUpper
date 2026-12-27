use super::{
    auth_method, authorized_update_device, credential_target, is_safe_ssh_user, parse_upload_account,
    read_packaged_ssh_default, validate_sudo_password, LowerUpdateRemoteTargetDto,
    LowerUpdateSshAuthDto, DEFAULT_DIRECT_SSH_ACCOUNT,
};
use crate::{
    commands::module_ops::validate_manager_addr,
    grpc::connection::{ConnectionManager, ConnectionTarget},
    platform_software::{validate_endpoint, DEFAULT_ENDPOINT},
    remote_access,
    state::AppState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;
use zeroize::Zeroizing;

const KEYRING_SERVICE: &str = "mskdsp-module-ops:maintenance";
pub(super) const PLATFORM_SSH_DEFAULT_USER: &str = "megsky";
const PLATFORM_SSH_DEFAULT_SERVICE: &str = "mskdsp-platform-ssh-default";
const DIRECT_SSH_DEFAULT_PORT: u16 = 10022;
const PROFILE_MISSING: &str = "请先在模块运维保存当前 DSP 的维护凭据";
const PROFILE_INVALID: &str = "已保存的维护凭据格式不合法，请清除后重新保存";
const TARGET_CHANGED: &str = "模块运维的 DSP 连接已切换或失效，请刷新后重试";
const DEFAULT_PASSWORD_MISSING: &str = "系统未配置默认 SSH 密码";
const DEFAULT_PASSWORD_INVALID_REQUEST: &str = "仅可为直连默认 SSH 账号使用系统默认密码，密码输入必须为空";
static STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModuleOpsMaintenanceTarget {
    Direct { manager_addr: String },
    Remote { endpoint: String, device_id: String },
}

#[derive(Serialize)]
struct ProfileSummary {
    ssh_account: String,
    auth_method: &'static str,
    reuse_ssh_password_for_sudo: bool,
}

#[derive(Serialize)]
pub struct ModuleOpsMaintenanceSummary {
    target: ModuleOpsMaintenanceTarget,
    profile: Option<ProfileSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    platform_default_ssh_account: Option<String>,
    uses_packaged_default_ssh: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    suggested_ssh_account: Option<String>,
}

pub(super) struct DefaultSshPassword {
    pub(super) password: Zeroizing<String>,
    packaged: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredProfile {
    ssh_account: String,
    auth: LowerUpdateSshAuthDto,
    sudo_password: String,
    reuse_ssh_password_for_sudo: bool,
}

#[derive(Serialize)]
pub struct ModuleOpsMaintenanceConnection {
    pub(super) upload_account: String,
    pub(super) auth: LowerUpdateSshAuthDto,
    pub(super) sudo_password: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) remote_target: Option<LowerUpdateRemoteTargetDto>,
}

impl ModuleOpsMaintenanceConnection {
    pub(crate) fn into_password_login(self) -> Result<(String, String, u16, String), String> {
        let LowerUpdateSshAuthDto::Password { password } = self.auth else {
            return Err("远程运维需要设备 SSH 密码，请在模块运维配置".into());
        };
        let account = parse_upload_account(&self.upload_account)?;
        Ok((account.user, account.host, account.port, password))
    }
}

pub(super) fn selected_target(
    manager: &ConnectionManager,
    expected: Option<&ModuleOpsMaintenanceTarget>,
) -> Result<(ConnectionTarget, ModuleOpsMaintenanceTarget), String> {
    let selection = manager.connection_target();
    let target = match &selection.remote {
        Some(remote) if remote.active() => ModuleOpsMaintenanceTarget::Remote {
            endpoint: validate_endpoint(&remote.endpoint)?,
            device_id: remote.device.device_id.clone(),
        },
        Some(_) => return Err(TARGET_CHANGED.into()),
        None => ModuleOpsMaintenanceTarget::Direct { manager_addr: selection.manager_addr.clone() },
    };
    if expected.is_some_and(|expected| expected != &target) {
        return Err(TARGET_CHANGED.into());
    }
    Ok((selection, target))
}

pub(super) fn require_current(selection: &ConnectionTarget) -> Result<(), String> {
    if !matches!(selection.changes.has_changed(), Ok(false))
        || selection.remote.as_ref().is_some_and(|remote| !remote.active())
    {
        return Err(TARGET_CHANGED.into());
    }
    Ok(())
}

fn keyring_target(target: &ModuleOpsMaintenanceTarget) -> Result<String, String> {
    let identity = serde_json::to_vec(target).map_err(|_| "无法识别维护凭据目标")?;
    Ok(format!("{:x}", Sha256::digest(identity)))
}

fn entry(target: &ModuleOpsMaintenanceTarget) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &keyring_target(target)?)
        .map_err(|_| "无法打开系统维护凭据库".into())
}

fn read_password(entry: &keyring::Entry) -> Result<Option<Zeroizing<String>>, String> {
    match entry.get_password() {
        Ok(value) => Ok(Some(Zeroizing::new(value))),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("读取系统维护凭据失败".into()),
    }
}

fn load_profile(target: &ModuleOpsMaintenanceTarget) -> Result<Option<StoredProfile>, String> {
    read_password(&entry(target)?)?
        .map(|value| serde_json::from_str(&value).map_err(|_| PROFILE_INVALID.into()))
        .transpose()
}

fn load_platform_ssh_default(endpoint: &str) -> Result<Option<Zeroizing<String>>, String> {
    let entry = keyring::Entry::new_with_target(
        &format!("{PLATFORM_SSH_DEFAULT_SERVICE}:{endpoint}"),
        PLATFORM_SSH_DEFAULT_SERVICE,
        PLATFORM_SSH_DEFAULT_USER,
    )
    .map_err(|_| "无法打开系统默认 SSH 凭据".to_string())?;
    Ok(read_password(&entry)?.filter(|password| !password.is_empty()))
}

fn direct_default_ssh_host(manager_addr: &str) -> Result<String, String> {
    let addr = validate_manager_addr(manager_addr)?;
    let (host, _) = addr.rsplit_once(':').expect("已校验 ModuleManager 主机和端口");
    Ok(host.to_owned())
}

fn suggested_direct_ssh_account(
    target: &ModuleOpsMaintenanceTarget,
) -> Result<Option<String>, String> {
    let ModuleOpsMaintenanceTarget::Direct { manager_addr } = target else {
        return Ok(None);
    };
    let host = direct_default_ssh_host(manager_addr)?;
    Ok(Some(format!("{PLATFORM_SSH_DEFAULT_USER}@{host}:{DIRECT_SSH_DEFAULT_PORT}")))
}

fn load_system_default_password_for_target(
    target: &ModuleOpsMaintenanceTarget,
    configured_endpoint: impl FnOnce() -> Result<String, String>,
    load_default_password: impl FnOnce(&str) -> Result<Option<Zeroizing<String>>, String>,
) -> Result<Option<Zeroizing<String>>, String> {
    match target {
        ModuleOpsMaintenanceTarget::Direct { .. } => {
            let Ok(endpoint) = configured_endpoint().and_then(|endpoint| validate_endpoint(&endpoint)) else {
                return Ok(None);
            };
            load_default_password(&endpoint)
        }
        ModuleOpsMaintenanceTarget::Remote { endpoint, .. } => load_default_password(endpoint),
    }
}

fn select_default_ssh_password(
    target: &ModuleOpsMaintenanceTarget,
    load_packaged_password: impl FnOnce() -> Result<Option<String>, String>,
    load_system_password: impl FnOnce() -> Result<Option<Zeroizing<String>>, String>,
) -> Result<Option<DefaultSshPassword>, String> {
    let use_packaged_default = match target {
        ModuleOpsMaintenanceTarget::Direct { .. } => {
            suggested_direct_ssh_account(target)?.as_deref() == Some(DEFAULT_DIRECT_SSH_ACCOUNT)
        }
        ModuleOpsMaintenanceTarget::Remote { endpoint, .. } => endpoint == DEFAULT_ENDPOINT,
    };
    if use_packaged_default {
        if let Some(password) = load_packaged_password()? {
            return Ok(Some(DefaultSshPassword { password: Zeroizing::new(password), packaged: true }));
        }
    }
    Ok(load_system_password()?.map(|password| DefaultSshPassword { password, packaged: false }))
}

pub(super) fn load_default_ssh_password(
    state: &AppState,
    target: &ModuleOpsMaintenanceTarget,
) -> Result<Option<DefaultSshPassword>, String> {
    select_default_ssh_password(
        target,
        || read_packaged_ssh_default(state.runtime_paths.executable_dir()),
        || {
            load_system_default_password_for_target(
                target,
                || Ok(state.platform_auth.settings()?.grpc_endpoint),
                load_platform_ssh_default,
            )
        },
    )
}

impl StoredProfile {
    fn apply_default_ssh_password(
        &mut self,
        target: &ModuleOpsMaintenanceTarget,
        load_password: impl FnOnce() -> Result<Option<Zeroizing<String>>, String>,
    ) -> Result<(), String> {
        let LowerUpdateSshAuthDto::Password { password } = &mut self.auth else {
            return Err(DEFAULT_PASSWORD_INVALID_REQUEST.into());
        };
        if !password.is_empty()
            || suggested_direct_ssh_account(target)?.as_deref() != Some(self.ssh_account.as_str())
        {
            return Err(DEFAULT_PASSWORD_INVALID_REQUEST.into());
        }
        *password = load_password()?.ok_or(DEFAULT_PASSWORD_MISSING)?.to_string();
        Ok(())
    }

    fn validate(&mut self, target: &ModuleOpsMaintenanceTarget) -> Result<(), String> {
        self.ssh_account = match target {
            ModuleOpsMaintenanceTarget::Direct { .. } => {
                let target = parse_upload_account(&self.ssh_account)?;
                if target.host.eq_ignore_ascii_case("remote") && target.port == 22 {
                    return Err("请填写 DSP 的实际 SSH 地址".into());
                }
                credential_target(&target)
            }
            ModuleOpsMaintenanceTarget::Remote { .. } => {
                let user = self.ssh_account.trim();
                if !is_safe_ssh_user(user) {
                    return Err("请输入有效的 SSH 用户名".into());
                }
                if !matches!(self.auth, LowerUpdateSshAuthDto::Password { .. }) {
                    return Err("平台远程仅支持 SSH 密码认证".into());
                }
                user.to_string()
            }
        };
        if let LowerUpdateSshAuthDto::Password { password } = &self.auth {
            if password.is_empty() {
                return Err("SSH 密码不能为空".into());
            }
            if self.reuse_ssh_password_for_sudo {
                validate_sudo_password(password)?;
                self.sudo_password.clear();
                return Ok(());
            }
        } else if self.reuse_ssh_password_for_sudo {
            return Err("SSH 证书认证需要单独填写 sudo 密码".into());
        }
        validate_sudo_password(&self.sudo_password)
    }

    fn summary(&self) -> ProfileSummary {
        ProfileSummary {
            ssh_account: self.ssh_account.clone(),
            auth_method: auth_method(&self.auth),
            reuse_ssh_password_for_sudo: self.reuse_ssh_password_for_sudo,
        }
    }

    fn into_connection(self, target: ModuleOpsMaintenanceTarget) -> ModuleOpsMaintenanceConnection {
        let (upload_account, remote_target) = match target {
            ModuleOpsMaintenanceTarget::Direct { .. } => (self.ssh_account, None),
            ModuleOpsMaintenanceTarget::Remote { endpoint, device_id } => (
                format!("{}@remote:22", self.ssh_account),
                Some(LowerUpdateRemoteTargetDto { endpoint, device_id }),
            ),
        };
        let sudo_password = match &self.auth {
            LowerUpdateSshAuthDto::Password { password } if self.reuse_ssh_password_for_sudo => {
                password.clone()
            }
            _ => self.sudo_password,
        };
        ModuleOpsMaintenanceConnection { upload_account, auth: self.auth, sudo_password, remote_target }
    }
}

#[tauri::command]
pub fn get_module_ops_maintenance(
    state: State<'_, AppState>,
) -> Result<ModuleOpsMaintenanceSummary, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    let (selection, target) = selected_target(&state.conn_manager, None)?;
    let (profile, default_password, suggested_ssh_account) = match load_profile(&target) {
        Ok(Some(profile)) => (Some(profile.summary()), None, None),
        Ok(None) => {
            let suggested_account = suggested_direct_ssh_account(&target)?;
            (None, load_default_ssh_password(&state, &target)?, suggested_account)
        }
        Err(error) if error == PROFILE_INVALID => {
            tracing::warn!("已保存的维护凭据格式不合法，可在模块运维重新保存");
            (None, None, suggested_direct_ssh_account(&target)?)
        }
        Err(error) => return Err(error),
    };
    require_current(&selection)?;
    Ok(ModuleOpsMaintenanceSummary {
        target,
        profile,
        platform_default_ssh_account: default_password.as_ref().map(|_| {
            suggested_ssh_account.clone().unwrap_or_else(|| PLATFORM_SSH_DEFAULT_USER.to_owned())
        }),
        uses_packaged_default_ssh: default_password.is_some_and(|default| default.packaged),
        suggested_ssh_account,
    })
}

#[tauri::command]
pub fn save_module_ops_maintenance(
    state: State<'_, AppState>,
    target: ModuleOpsMaintenanceTarget,
    ssh_account: String,
    auth: LowerUpdateSshAuthDto,
    sudo_password: String,
    reuse_ssh_password_for_sudo: bool,
    use_default_ssh_password: Option<bool>,
) -> Result<(), String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    let (selection, target) = selected_target(&state.conn_manager, Some(&target))?;
    let mut profile = StoredProfile {
        ssh_account,
        auth,
        sudo_password,
        reuse_ssh_password_for_sudo,
    };
    if use_default_ssh_password == Some(true) {
        state.platform_auth.require_authenticated()?;
        profile.apply_default_ssh_password(&target, || {
            load_system_default_password_for_target(
                &target,
                || Ok(state.platform_auth.settings()?.grpc_endpoint),
                load_platform_ssh_default,
            )
        })?;
    }
    profile.validate(&target)?;
    let value = Zeroizing::new(serde_json::to_string(&profile).map_err(|_| "构造维护凭据失败")?);
    let entry = entry(&target)?;
    require_current(&selection)?;
    entry.set_password(&value).map_err(|_| "保存系统维护凭据失败")?;
    if matches!(target, ModuleOpsMaintenanceTarget::Direct { .. }) {
        crate::commands::security_login::vault::direct_profile_changed(&state);
    }
    Ok(())
}

#[tauri::command]
pub fn clear_module_ops_maintenance(
    state: State<'_, AppState>,
    target: ModuleOpsMaintenanceTarget,
) -> Result<(), String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    let (selection, target) = selected_target(&state.conn_manager, Some(&target))?;
    let entry = entry(&target)?;
    require_current(&selection)?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {
            if matches!(target, ModuleOpsMaintenanceTarget::Direct { .. }) {
                crate::commands::security_login::vault::direct_profile_changed(&state);
            }
            Ok(())
        }
        Err(_) => Err("清除系统维护凭据失败".into()),
    }
}

#[tauri::command]
pub async fn resolve_module_ops_maintenance(
    state: State<'_, AppState>,
    target: ModuleOpsMaintenanceTarget,
) -> Result<ModuleOpsMaintenanceConnection, String> {
    let (selection, target) = authorize_maintenance_target(&state, target).await?;
    load_resolved_profile(&selection, target)
}

async fn authorize_maintenance_target(
    state: &AppState,
    target: ModuleOpsMaintenanceTarget,
) -> Result<(ConnectionTarget, ModuleOpsMaintenanceTarget), String> {
    let (selection, target) = selected_target(&state.conn_manager, Some(&target))?;
    if let ModuleOpsMaintenanceTarget::Remote { device_id, .. } = &target {
        let devices = remote_access::devices_by_id(&state.platform_auth, device_id)
            .await
            .map_err(|_| "无法核对当前平台设备的 SSH 权限")?;
        let device = authorized_update_device(devices, device_id)?;
        if !device.services.iter().any(|service| service == "ssh") {
            return Err("当前 DSP 未开放 SSH 维护服务".into());
        }
    }

    Ok((selection, target))
}

pub(crate) async fn resolve_ssh_login(
    state: &AppState,
    target: ModuleOpsMaintenanceTarget,
) -> Result<(String, String, u16, String), String> {
    let (selection, target) = authorize_maintenance_target(state, target).await?;
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    require_current(&selection)?;
    let profile = load_profile(&target)?;
    let login = ssh_login(target, profile, |target| load_default_ssh_password(state, target))?;
    require_current(&selection)?;
    Ok(login)
}

fn ssh_login(
    target: ModuleOpsMaintenanceTarget,
    profile: Option<StoredProfile>,
    load_default_password: impl FnOnce(&ModuleOpsMaintenanceTarget) -> Result<Option<DefaultSshPassword>, String>,
) -> Result<(String, String, u16, String), String> {
    if let Some(mut profile) = profile {
        profile.validate(&target)?;
        return profile.into_connection(target).into_password_login();
    }
    let (host, port) = match &target {
        ModuleOpsMaintenanceTarget::Direct { manager_addr } => {
            (direct_default_ssh_host(manager_addr)?, DIRECT_SSH_DEFAULT_PORT)
        }
        ModuleOpsMaintenanceTarget::Remote { .. } => ("remote".into(), 22),
    };
    let default = load_default_password(&target)?.ok_or(PROFILE_MISSING)?;
    Ok((PLATFORM_SSH_DEFAULT_USER.into(), host, port, default.password.to_string()))
}

pub(super) fn load_resolved_profile(
    selection: &ConnectionTarget,
    target: ModuleOpsMaintenanceTarget,
) -> Result<ModuleOpsMaintenanceConnection, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    require_current(selection)?;
    let mut profile = load_profile(&target)?.ok_or(PROFILE_MISSING)?;
    profile.validate(&target)?;
    require_current(selection)?;
    Ok(profile.into_connection(target))
}

// 恢复按选定 DSP 使用现有维护身份。设备自有凭据无效时不尝试默认密码。
fn dispatch_profile(
    target: &ModuleOpsMaintenanceTarget,
    profile: Option<StoredProfile>,
    load_default: impl FnOnce() -> Result<Option<DefaultSshPassword>, String>,
) -> Result<StoredProfile, String> {
    let mut profile = match profile {
        Some(profile) => profile,
        None => {
            let password = load_default()?.ok_or(PROFILE_MISSING)?;
            StoredProfile {
                ssh_account: suggested_direct_ssh_account(target)?
                    .unwrap_or_else(|| PLATFORM_SSH_DEFAULT_USER.into()),
                auth: LowerUpdateSshAuthDto::Password { password: password.password.to_string() },
                sudo_password: String::new(),
                reuse_ssh_password_for_sudo: true,
            }
        }
    };
    profile.validate(target)?;
    if let ModuleOpsMaintenanceTarget::Direct { manager_addr } = target {
        let host = direct_default_ssh_host(manager_addr)?;
        if !parse_upload_account(&profile.ssh_account)?.host.eq_ignore_ascii_case(&host) {
            return Err("调度专网恢复要求 SSH 主机与当前直连 DSP 地址相同，请核对模块运维凭据".into());
        }
    }
    Ok(profile)
}

pub(super) async fn resolve_dispatch_profile(
    state: &AppState,
    target: ModuleOpsMaintenanceTarget,
) -> Result<(ConnectionTarget, ModuleOpsMaintenanceConnection), String> {
    let (selection, target) = authorize_maintenance_target(state, target).await?;
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    require_current(&selection)?;
    let profile = dispatch_profile(&target, load_profile(&target)?, || {
        load_default_ssh_password(state, &target)
    })?;
    require_current(&selection)?;
    Ok((selection, profile.into_connection(target)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_profile_never_uses_a_saved_account_for_another_direct_host() {
        let target = ModuleOpsMaintenanceTarget::Direct { manager_addr: "dsp:17000".into() };
        let profile = |host: &str| StoredProfile {
            ssh_account: format!("operator@{host}:2222"),
            auth: LowerUpdateSshAuthDto::Certificate,
            sudo_password: "fixture-only".into(),
            reuse_ssh_password_for_sudo: false,
        };
        assert!(dispatch_profile(&target, Some(profile("other")), || panic!("已有配置")).is_err());
        let profile = dispatch_profile(&target, Some(profile("dsp")), || panic!("已有配置")).unwrap();
        assert_eq!(profile.ssh_account, "operator@dsp:2222");
        assert!(matches!(profile.auth, LowerUpdateSshAuthDto::Certificate));
        assert!(dispatch_profile(&target, None, || Ok(None)).is_err());
        let fallback = dispatch_profile(&target, None, || Ok(Some(DefaultSshPassword {
            password: Zeroizing::new("fixture-only".into()), packaged: false,
        }))).unwrap();
        assert!(fallback.reuse_ssh_password_for_sudo);
        assert_eq!(fallback.ssh_account, suggested_direct_ssh_account(&target).unwrap().unwrap());
    }

    // 当前目标变化后拒绝继续使用旧凭据，即使随后切回相同地址。
    #[test]
    fn stale_maintenance_selection_is_rejected() {
        let manager = ConnectionManager::new("dsp-a:17000".into());
        let (selection, target) = selected_target(&manager, None).unwrap();
        assert!(require_current(&selection).is_ok());

        manager.set_manager_addr("dsp-b:17000".into());
        assert!(selected_target(&manager, Some(&target)).is_err());
        manager.set_manager_addr("dsp-a:17000".into());
        assert!(selected_target(&manager, Some(&target)).is_ok());
        assert!(require_current(&selection).is_err());
    }

    // 远程运维使用已保存的 SSH 地址、端口和设备密码。
    #[test]
    fn password_login_uses_saved_ssh_credentials() {
        let target = ModuleOpsMaintenanceTarget::Direct { manager_addr: "dsp:17000".into() };
        let profile = StoredProfile {
            ssh_account: "operator@dsp:2222".into(),
            auth: LowerUpdateSshAuthDto::Password { password: "fixture-ssh".into() },
            sudo_password: "fixture-sudo".into(),
            reuse_ssh_password_for_sudo: false,
        };
        let (user, host, port, password) = ssh_login(
            target,
            Some(profile),
            |_| panic!("已有专用凭据，无需读取默认密码"),
        )
        .unwrap();
        assert_eq!((user.as_str(), host.as_str(), port), ("operator", "dsp", 2222));
        assert_eq!(password, "fixture-ssh");
    }

    // 专用凭据优先，随包密码缺失时使用所选平台的 Windows 凭据。
    #[test]
    fn platform_default_ssh_is_used_only_without_a_device_profile() {
        let remote = || ModuleOpsMaintenanceTarget::Remote {
            endpoint: DEFAULT_ENDPOINT.into(),
            device_id: "new-dsp".into(),
        };
        let unused_direct_endpoint = || -> Result<String, String> {
            panic!("平台远程应使用目标的平台地址");
        };
        let login = ssh_login(remote(), None, |target| {
            let default = select_default_ssh_password(
                target,
                || Ok(None),
                || {
                    load_system_default_password_for_target(target, unused_direct_endpoint, |endpoint| {
                        assert_eq!(endpoint, DEFAULT_ENDPOINT);
                        Ok(Some(Zeroizing::new("fixture-default".into())))
                    })
                },
            )?.unwrap();
            assert!(!default.packaged);
            Ok(Some(default))
        })
        .unwrap();
        assert_eq!(
            (login.0.as_str(), login.1.as_str(), login.2, login.3.as_str()),
            ("megsky", "remote", 22, "fixture-default")
        );
        assert_eq!(
            ssh_login(remote(), None, |_| Ok(None)).unwrap_err(),
            PROFILE_MISSING
        );

        let profile = StoredProfile {
            ssh_account: "operator".into(),
            auth: LowerUpdateSshAuthDto::Password { password: "fixture-device".into() },
            sudo_password: String::new(),
            reuse_ssh_password_for_sudo: true,
        };
        let login = ssh_login(remote(), Some(profile), |_| {
            panic!("已有专用凭据，无需读取默认密码")
        })
        .unwrap();
        assert_eq!(login.0, "operator");
        assert_eq!(login.3, "fixture-device");
    }

    // 直连使用本地配置的平台地址读取默认密码，并连接所选设备的默认 SSH 端口。
    #[test]
    fn direct_ssh_uses_configured_platform_default_for_selected_host() {
        let direct = || ModuleOpsMaintenanceTarget::Direct { manager_addr: "dsp-a:17000".into() };
        let configured_endpoint = || Ok("http://platform-b:80/".into());
        assert_eq!(
            suggested_direct_ssh_account(&direct()).unwrap().as_deref(),
            Some("megsky@dsp-a:10022")
        );
        let login = ssh_login(direct(), None, |target| {
            select_default_ssh_password(
                target,
                || panic!("非默认直连账号不可读取随包密码"),
                || {
                    load_system_default_password_for_target(target, configured_endpoint, |endpoint| {
                        assert_eq!(endpoint, "http://platform-b");
                        Ok(Some(Zeroizing::new("fixture-default".into())))
                    })
                },
            )
        })
        .unwrap();
        assert_eq!(
            (login.0.as_str(), login.1.as_str(), login.2, login.3.as_str()),
            ("megsky", "dsp-a", 10022, "fixture-default")
        );
        assert!(
            load_system_default_password_for_target(
                &direct(),
                || Err("平台地址未配置".into()),
                |_| panic!("缺少平台地址时无需读取默认密码"),
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(
            load_system_default_password_for_target(&direct(), configured_endpoint, |_| {
                Err("凭据库不可用".into())
            })
            .unwrap_err(),
            "凭据库不可用"
        );
        let invalid = ModuleOpsMaintenanceTarget::Direct { manager_addr: "dsp-a:0".into() };
        assert!(
            ssh_login(invalid, None, |_| panic!("无效直连地址不应读取密码"))
                .is_err()
        );
    }

    #[test]
    fn packaged_default_ssh_uses_only_the_default_platform_and_direct_account() {
        let remote = |endpoint: &str| ModuleOpsMaintenanceTarget::Remote {
            endpoint: endpoint.into(),
            device_id: "fixture-dsp".into(),
        };
        let direct = |manager_addr: &str| ModuleOpsMaintenanceTarget::Direct {
            manager_addr: manager_addr.into(),
        };
        let direct_account = parse_upload_account(DEFAULT_DIRECT_SSH_ACCOUNT).unwrap();
        let default_direct_address = format!("{}:17000", direct_account.host);
        let load_packaged_password = || Ok(Some("fixture-packaged".into()));
        for (target, expected_host, expected_port) in [
            (remote(DEFAULT_ENDPOINT), "remote", 22),
            (
                direct(&default_direct_address),
                direct_account.host.as_str(),
                DIRECT_SSH_DEFAULT_PORT,
            ),
        ] {
            let login = ssh_login(target, None, |target| {
                let default = select_default_ssh_password(target, load_packaged_password, || {
                    panic!("有随包默认凭据时无需读取 Windows 凭据库")
                })?.unwrap();
                assert!(default.packaged);
                Ok(Some(default))
            })
            .unwrap();
            assert_eq!(
                (login.0.as_str(), login.1.as_str(), login.2, login.3.as_str()),
                (PLATFORM_SSH_DEFAULT_USER, expected_host, expected_port, "fixture-packaged")
            );
        }

        for target in [remote("http://platform-b"), direct("dsp-b:17000")] {
            assert_eq!(
                ssh_login(target, None, |target| {
                    select_default_ssh_password(
                        target,
                        || panic!("非默认目标不可读取随包密码"),
                        || Ok(None),
                    )
                })
                .unwrap_err(),
                PROFILE_MISSING
            );
        }
        assert_eq!(
            ssh_login(remote(DEFAULT_ENDPOINT), None, |target| {
                select_default_ssh_password(target, || Ok(None), || Ok(None))
            })
            .unwrap_err(),
            PROFILE_MISSING
        );
    }

    #[test]
    fn storing_default_password_requires_the_selected_direct_default_account() {
        let direct = ModuleOpsMaintenanceTarget::Direct { manager_addr: "dsp-a:17000".into() };
        let remote = ModuleOpsMaintenanceTarget::Remote {
            endpoint: "http://platform-b".into(),
            device_id: "dsp-a".into(),
        };
        let mut profile = StoredProfile {
            ssh_account: "megsky@dsp-b:10022".into(),
            auth: LowerUpdateSshAuthDto::Password { password: String::new() },
            sudo_password: String::new(),
            reuse_ssh_password_for_sudo: true,
        };
        let unused_password = || -> Result<Option<Zeroizing<String>>, String> {
            panic!("不符合默认密码使用条件，无需读取凭据库");
        };
        assert_eq!(
            profile.apply_default_ssh_password(&direct, unused_password).unwrap_err(),
            DEFAULT_PASSWORD_INVALID_REQUEST
        );
        profile.ssh_account = suggested_direct_ssh_account(&direct).unwrap().unwrap();
        assert_eq!(
            profile.apply_default_ssh_password(&remote, unused_password).unwrap_err(),
            DEFAULT_PASSWORD_INVALID_REQUEST
        );
        assert_eq!(
            profile.apply_default_ssh_password(&direct, || Ok(None)).unwrap_err(),
            DEFAULT_PASSWORD_MISSING
        );
        profile.auth = LowerUpdateSshAuthDto::Certificate;
        assert_eq!(
            profile.apply_default_ssh_password(&direct, unused_password).unwrap_err(),
            DEFAULT_PASSWORD_INVALID_REQUEST
        );
        profile.auth = LowerUpdateSshAuthDto::Password { password: String::new() };
        profile
            .apply_default_ssh_password(&direct, || Ok(Some(Zeroizing::new("fixture-default".into()))))
            .unwrap();
        assert_eq!(
            profile.apply_default_ssh_password(&direct, unused_password).unwrap_err(),
            DEFAULT_PASSWORD_INVALID_REQUEST
        );

        profile.validate(&direct).unwrap();
        let connection = profile.into_connection(direct);
        assert_eq!(connection.sudo_password, "fixture-default");
        assert_eq!(connection.into_password_login().unwrap().3, "fixture-default");
    }

    // 凭据索引隔离直连地址和平台设备，摘要只返回账号及认证选项。
    #[test]
    fn profile_summary_exposes_only_non_secret_fields() {
        let direct = ModuleOpsMaintenanceTarget::Direct { manager_addr: "dsp:17000".into() };
        let remote = |endpoint: &str| ModuleOpsMaintenanceTarget::Remote {
            endpoint: endpoint.into(),
            device_id: "dsp".into(),
        };
        let target = remote("http://platform-a");
        assert_ne!(keyring_target(&target).unwrap(), keyring_target(&direct).unwrap());
        assert_ne!(
            keyring_target(&target).unwrap(),
            keyring_target(&remote("http://platform-b")).unwrap()
        );

        let mut profile = StoredProfile {
            ssh_account: "operator".into(),
            auth: LowerUpdateSshAuthDto::Password { password: "fixture-password".into() },
            sudo_password: "fixture-sudo".into(),
            reuse_ssh_password_for_sudo: true,
        };
        profile.validate(&target).unwrap();
        assert!(profile.sudo_password.is_empty());
        assert_eq!(
            serde_json::to_value(profile.summary()).unwrap(),
            serde_json::json!({
                "ssh_account": "operator",
                "auth_method": "password",
                "reuse_ssh_password_for_sudo": true
            })
        );
        let connection = profile.into_connection(target);
        assert_eq!(connection.upload_account, "operator@remote:22");
        assert_eq!(connection.sudo_password, "fixture-password");
    }
}
