use super::{
    auth_method, authorized_update_device, credential_target, is_safe_ssh_user, parse_upload_account,
    validate_sudo_password, LowerUpdateRemoteTargetDto, LowerUpdateSshAuthDto,
};
use crate::{
    grpc::connection::{ConnectionManager, ConnectionTarget},
    platform_software::validate_endpoint,
    remote_access,
    state::AppState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;
use zeroize::Zeroizing;

const KEYRING_SERVICE: &str = "mskdsp-module-ops:maintenance";
const PLATFORM_SSH_DEFAULT_USER: &str = "megsky";
const PLATFORM_SSH_DEFAULT_SERVICE: &str = "mskdsp-platform-ssh-default";
const PROFILE_MISSING: &str = "请先在模块运维保存当前 DSP 的维护凭据";
const PROFILE_INVALID: &str = "已保存的维护凭据格式不合法，请清除后重新保存";
const TARGET_CHANGED: &str = "模块运维的 DSP 连接已切换或失效，请刷新后重试";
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
    platform_default_ssh_account: Option<&'static str>,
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

impl StoredProfile {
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
    let (profile, platform_default_ssh_account) = match load_profile(&target) {
        Ok(Some(profile)) => (Some(profile.summary()), None),
        Ok(None) => {
            let default_account = match &target {
                ModuleOpsMaintenanceTarget::Remote { endpoint, .. } => {
                    load_platform_ssh_default(endpoint)?.map(|_| PLATFORM_SSH_DEFAULT_USER)
                }
                ModuleOpsMaintenanceTarget::Direct { .. } => None,
            };
            (None, default_account)
        }
        Err(error) if error == PROFILE_INVALID => {
            tracing::warn!("已保存的维护凭据格式不合法，可在模块运维重新保存");
            (None, None)
        }
        Err(error) => return Err(error),
    };
    require_current(&selection)?;
    Ok(ModuleOpsMaintenanceSummary { target, profile, platform_default_ssh_account })
}

#[tauri::command]
pub fn save_module_ops_maintenance(
    state: State<'_, AppState>,
    target: ModuleOpsMaintenanceTarget,
    ssh_account: String,
    auth: LowerUpdateSshAuthDto,
    sudo_password: String,
    reuse_ssh_password_for_sudo: bool,
) -> Result<(), String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    let (selection, target) = selected_target(&state.conn_manager, Some(&target))?;
    let mut profile = StoredProfile {
        ssh_account,
        auth,
        sudo_password,
        reuse_ssh_password_for_sudo,
    };
    profile.validate(&target)?;
    let value = Zeroizing::new(serde_json::to_string(&profile).map_err(|_| "构造维护凭据失败")?);
    let entry = entry(&target)?;
    require_current(&selection)?;
    entry.set_password(&value).map_err(|_| "保存系统维护凭据失败".into())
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
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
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
        let devices = remote_access::list_devices(&state.platform_auth)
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
    let login = ssh_login(target, profile, load_platform_ssh_default)?;
    require_current(&selection)?;
    Ok(login)
}

fn ssh_login(
    target: ModuleOpsMaintenanceTarget,
    profile: Option<StoredProfile>,
    load_default_password: impl FnOnce(&str) -> Result<Option<Zeroizing<String>>, String>,
) -> Result<(String, String, u16, String), String> {
    if let Some(mut profile) = profile {
        profile.validate(&target)?;
        return profile.into_connection(target).into_password_login();
    }
    let ModuleOpsMaintenanceTarget::Remote { endpoint, .. } = target else {
        return Err(PROFILE_MISSING.into());
    };
    let password = load_default_password(&endpoint)?.ok_or(PROFILE_MISSING)?;
    Ok((PLATFORM_SSH_DEFAULT_USER.into(), "remote".into(), 22, password.to_string()))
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

#[cfg(test)]
mod tests {
    use super::*;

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
        let (user, host, port, password) =
            ssh_login(target, Some(profile), |_| panic!("已有专用凭据，无需读取默认密码")).unwrap();
        assert_eq!((user.as_str(), host.as_str(), port), ("operator", "dsp", 2222));
        assert_eq!(password, "fixture-ssh");
    }

    // 新平台设备使用对应平台密码，专用凭据优先，直连设备缺少凭据时拒绝登录。
    #[test]
    fn platform_default_ssh_is_used_only_without_a_device_profile() {
        let remote = || ModuleOpsMaintenanceTarget::Remote {
            endpoint: "http://platform-a:50000".into(),
            device_id: "new-dsp".into(),
        };
        let login = ssh_login(remote(), None, |endpoint| {
            assert_eq!(endpoint, "http://platform-a:50000");
            Ok(Some(Zeroizing::new("fixture-default".into())))
        })
        .unwrap();
        assert_eq!(
            (login.0.as_str(), login.1.as_str(), login.2, login.3.as_str()),
            ("megsky", "remote", 22, "fixture-default")
        );
        assert_eq!(ssh_login(remote(), None, |_| Ok(None)).unwrap_err(), PROFILE_MISSING);

        let profile = StoredProfile {
            ssh_account: "operator".into(),
            auth: LowerUpdateSshAuthDto::Password { password: "fixture-device".into() },
            sudo_password: String::new(),
            reuse_ssh_password_for_sudo: true,
        };
        let login =
            ssh_login(remote(), Some(profile), |_| panic!("已有专用凭据，无需读取默认密码"))
                .unwrap();
        assert_eq!(login.0, "operator");
        assert_eq!(login.3, "fixture-device");

        let direct = ModuleOpsMaintenanceTarget::Direct { manager_addr: "dsp:17000".into() };
        let error = ssh_login(direct, None, |_| panic!("直连不应读取平台默认密码")).unwrap_err();
        assert_eq!(error, PROFILE_MISSING);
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
