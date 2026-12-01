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
    sudo_password: String,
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

fn load_profile(
    entry: &keyring::Entry,
    allow_replacement: bool,
) -> Result<Option<StoredProfile>, String> {
    match entry.get_password() {
        Ok(value) => {
            let value = Zeroizing::new(value);
            match serde_json::from_str(&value) {
                Ok(profile) => Ok(Some(profile)),
                Err(_) if allow_replacement => {
                    tracing::warn!("已保存的维护凭据格式不合法，可在模块运维重新保存");
                    Ok(None)
                }
                Err(_) => Err("已保存的维护凭据格式不合法，请清除后重新保存".into()),
            }
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("读取系统维护凭据失败".into()),
    }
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
    let profile = load_profile(&entry(&target)?, true)?.map(|profile| profile.summary());
    require_current(&selection)?;
    Ok(ModuleOpsMaintenanceSummary { target, profile })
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

    load_resolved_profile(&selection, target)
}

pub(super) fn load_resolved_profile(
    selection: &ConnectionTarget,
    target: ModuleOpsMaintenanceTarget,
) -> Result<ModuleOpsMaintenanceConnection, String> {
    let _guard = STORE_LOCK.lock().map_err(|_| "系统维护凭据库不可用")?;
    require_current(selection)?;
    let mut profile = load_profile(&entry(&target)?, false)?
        .ok_or("请先在模块运维保存当前 DSP 的维护凭据")?;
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
        let connection = ModuleOpsMaintenanceConnection {
            upload_account: "operator@dsp:2222".into(),
            auth: LowerUpdateSshAuthDto::Password { password: "fixture-ssh".into() },
            sudo_password: "fixture-sudo".into(),
            remote_target: None,
        };
        let (user, host, port, password) = connection.into_password_login().unwrap();
        assert_eq!((user.as_str(), host.as_str(), port), ("operator", "dsp", 2222));
        assert_eq!(password, "fixture-ssh");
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
