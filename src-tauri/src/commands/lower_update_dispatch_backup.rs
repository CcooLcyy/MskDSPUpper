//! 调度专网恢复。仅从备份取六个静态 IPv4，实际脚本和路径均由当前上位机确定。
use super::{
    build_vertical_security_install_command, clear_vertical_security_temp_dir,
    create_vertical_security_temp_dir, deploy_vertical_security_script_to_dir,
    execute_root_ssh_command, module_ops_maintenance as maintenance, remote_package_path,
    resolve_vertical_security_ssh_target, shell_quote, vertical_security_network as network,
    AppState, ConnectionTarget, LowerUpdateSshAuthDto, LowerUpdateUploadTarget,
    VerticalSecurityDeployRequestDto, LOWER_UPDATE_RUNTIME_QUERY_TIMEOUT,
    VERTICAL_SECURITY_INSTALL_PATH, VERTICAL_SECURITY_MAX_SCRIPT_BYTES,
    VERTICAL_SECURITY_SCRIPT_NAME, VERTICAL_SECURITY_SERVICE_PATH,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{net::Ipv4Addr, time::Duration};
use zeroize::Zeroize;

const TEMPLATE: &str = include_str!("../../../src/utils/vertical-security-script.ts");
const UNSUPPORTED_TEMPLATE: &str = "当前版本的调度专网脚本模板不兼容，未下发脚本";
const CHANGED: &str = "调度专网恢复目标、连接或维护账号已变化，请重新预演";
const REFRESH_COMMAND: &str = "systemctl start mskdsp-vertical-backup.service";
const LABELS: [&str; 6] = [
    "本端 RTU",
    "本端纵密",
    "本端网关",
    "对端 RTU",
    "对端纵密",
    "对端网关",
];
type Addresses = [Ipv4Addr; 6];

pub(crate) struct Plan {
    pub changes: Vec<String>,
    binding: Binding,
    // 来源明确未配置时不连接 SSH，不清除已有脚本。
    deployment: Option<(String, Installed, Addresses)>,
}

#[derive(PartialEq, Eq)]
pub(super) enum Installed {
    Missing,
    Configured(Addresses, String),
}

#[derive(Deserialize)]
struct Encoded<'a> {
    version: u32,
    address_state: &'a str,
    #[serde(borrow)]
    addresses: Vec<&'a str>,
}

fn parse_bundle(bytes: &[u8]) -> Result<Option<Addresses>, String> {
    let invalid = "调度专网六地址采集不完整或格式无效，请重新采集";
    if bytes.len() > 32 * 1024 * 1024 {
        return Err(invalid.into());
    }
    let data: Encoded<'_> = serde_json::from_slice(bytes).map_err(|_| invalid)?;
    match (data.version, data.address_state, data.addresses.len()) {
        (1, "missing", 0) => Ok(None),
        (1, "ready", 6) => {
            let mut result = [Ipv4Addr::UNSPECIFIED; 6];
            for (out, address) in result.iter_mut().zip(data.addresses) {
                *out = address.parse().map_err(|_| invalid)?;
            }
            Ok(Some(result))
        }
        _ => Err(invalid.into()),
    }
}

fn addresses(dto: network::VerticalSecurityNetworkAddressesDto) -> Result<Addresses, String> {
    let mut result = [Ipv4Addr::UNSPECIFIED; 6];
    for (out, value) in result.iter_mut().zip([
        dto.local_rtu_address,
        dto.local_security_address,
        dto.local_gateway_address,
        dto.remote_rtu_address,
        dto.remote_security_address,
        dto.remote_gateway_address,
    ]) {
        *out = value.parse().map_err(|_| "无法读取目标调度专网地址")?;
    }
    Ok(result)
}

// 与 TS 生成器共用同一版本的模板。只展开固定的七个占位符和模板当前使用的两种转义。
// 如果将来引入新的动态表达式或转义，停止生成，禁止向 DSP 发送未经支持的模板。
pub(super) fn render(values: &Addresses) -> Result<String, String> {
    let source = TEMPLATE.replace("\r\n", "\n");
    let body = source
        .split_once("  return `#!/usr/bin/env bash\n")
        .and_then(|(_, rest)| rest.split_once("\n`;\n}"))
        .map(|(body, _)| body)
        .ok_or(UNSUPPORTED_TEMPLATE)?;
    let mut template = format!("#!/usr/bin/env bash\n{body}\n");
    let names = [
        "device",
        "localRtuAddress",
        "localSecurityAddress",
        "localGatewayAddress",
        "remoteRtuAddress",
        "remoteSecurityAddress",
        "remoteGatewayAddress",
    ];
    for (index, name) in names.iter().enumerate() {
        let key = format!("${{shellQuote({name})}}");
        if template.matches(&key).count() != 1 {
            return Err(UNSUPPORTED_TEMPLATE.into());
        }
        let value = if index == 0 {
            "MskDSP".to_string()
        } else {
            values[index - 1].to_string()
        };
        template = template.replace(&key, &format!("'{value}'"));
    }
    let mut script = String::with_capacity(template.len());
    let mut chars = template.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some('\\') => script.push('\\'),
                Some('$') if chars.peek() == Some(&'{') => script.push('$'),
                _ => return Err(UNSUPPORTED_TEMPLATE.into()),
            },
            '$' if chars.peek() == Some(&'{') => return Err(UNSUPPORTED_TEMPLATE.into()),
            '\0' | '`' | '\r' => return Err(UNSUPPORTED_TEMPLATE.into()),
            _ => script.push(c),
        }
    }
    if script.len() > VERTICAL_SECURITY_MAX_SCRIPT_BYTES
        || addresses(network::parse_addresses(script.as_bytes())?)? != *values
    {
        return Err(UNSUPPORTED_TEMPLATE.into());
    }
    Ok(script)
}

fn check_current(expected: Option<Addresses>, current: &Installed) -> Result<(), String> {
    match (expected, current) {
        (None, Installed::Missing) => Ok(()),
        (Some(values), Installed::Configured(actual, _)) if values == *actual => Ok(()),
        _ => Err("目标调度专网六地址与最近备份不一致，请重新采集后预演".into()),
    }
}

fn changes(source: &Addresses, current: &Installed) -> Vec<String> {
    match current {
        Installed::Missing => vec!["目标尚未配置调度专网，将首次部署六地址和开机服务".into()],
        Installed::Configured(before, _) => {
            let labels: Vec<_> = LABELS
                .iter()
                .enumerate()
                .filter_map(|(i, &label)| (before[i] != source[i]).then_some(label))
                .collect();
            if labels.is_empty() {
                return vec![];
            }
            vec![format!(
                "调度专网将更新{}，重新部署业务服务并自动获取 PPP 地址",
                labels.join("、")
            )]
        }
    }
}

fn fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn protected_paths() -> String {
    // 与采集侧保持一致，只认可 root 拥有、不可组写或其他用户写的普通文件。
    format!(
        r#"for p in {} {}; do
  if [ -e "$p" ] || [ -L "$p" ]; then
    [ ! -L "$p" ] && [ -f "$p" ] && [ "$(stat -c %u -- "$p")" = 0 ] || exit 44
    permissions=$(stat -c %a -- "$p") || exit 44
    case "$permissions" in *[2367]?|*[2367]) exit 44 ;; esac
  fi
done
"#,
        shell_quote(VERTICAL_SECURITY_SERVICE_PATH),
        shell_quote(VERTICAL_SECURITY_INSTALL_PATH),
    )
}

pub(super) fn guarded_install(
    remote_path: &str,
    script: &str,
    before: &Installed,
) -> Result<String, String> {
    let path = shell_quote(VERTICAL_SECURITY_INSTALL_PATH);
    let unit = shell_quote(VERTICAL_SECURITY_SERVICE_PATH);
    let approved = match before {
        Installed::Missing => format!(
            "[ ! -e {path} ] && [ ! -L {path} ] && [ ! -e {unit} ] && [ ! -L {unit} ] || exit 46"
        ),
        Installed::Configured(_, hash) => {
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err("目标调度专网脚本指纹无效".into());
            }
            format!("[ -f {unit} ] || exit 46\ncheck_digest {path} '{hash}'")
        }
    };
    Ok(format!(
        r#"{}check_digest() {{
  digest=$(sha256sum -- "$1") || exit 46
  [ "${{digest%% *}}" = "$2" ] || exit 46
}}
check_digest {} '{}'
{}
{}"#,
        protected_paths(),
        shell_quote(remote_path),
        fingerprint(script.as_bytes()),
        approved,
        build_vertical_security_install_command(remote_path)
    ))
}

// 选择修订号只在目标切换时变化。ModuleManager 缓存重建不应使同一 DSP 的计划失效。
#[derive(PartialEq, Eq)]
struct Binding {
    revision: u64,
    address: String,
    device: Option<String>,
    account: String,
    endpoint: String,
}

impl Binding {
    fn capture(state: &AppState, device: Option<&str>) -> Result<Self, String> {
        let current = state.conn_manager.connection_target();
        maintenance::require_current(&current)?;
        let (endpoint, _, generation) = state
            .platform_auth
            .remote_credentials()
            .map_err(|_| CHANGED)?;
        let account = state
            .platform_auth
            .account_id_for_session(generation)
            .ok_or(CHANGED)?;
        if current.remote.as_ref().map(|r| r.device.device_id.as_str()) != device
            || current
                .remote
                .as_ref()
                .is_some_and(|r| r.endpoint != endpoint)
            || device.is_some_and(str::is_empty)
        {
            return Err(CHANGED.into());
        }
        Ok(Self {
            revision: current.revision,
            address: current.manager_addr,
            device: device.map(str::to_owned),
            account,
            endpoint,
        })
    }

    fn verify(&self, state: &AppState) -> Result<(), String> {
        if Self::capture(state, self.device.as_deref())? != *self {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}

struct Access<'a> {
    state: &'a AppState,
    binding: &'a Binding,
    selection: ConnectionTarget,
    target: LowerUpdateUploadTarget,
    request: VerticalSecurityDeployRequestDto,
}

impl Drop for Access<'_> {
    fn drop(&mut self) {
        self.request.sudo_password.zeroize();
        if let LowerUpdateSshAuthDto::Password { password } = &mut self.request.auth {
            password.zeroize();
        }
    }
}

impl<'a> Access<'a> {
    async fn open(state: &'a AppState, binding: &'a Binding) -> Result<Self, String> {
        binding.verify(state)?;
        let (_, selected) = maintenance::selected_target(&state.conn_manager, None)?;
        let (selection, profile) = maintenance::resolve_dispatch_profile(state, selected).await?;
        binding.verify(state)?;
        let target = resolve_vertical_security_ssh_target(
            state,
            &profile.upload_account,
            profile.remote_target.as_ref(),
            &profile.auth,
            selection.remote.as_ref(),
        )
        .await?;
        let access = Self {
            state,
            binding,
            request: VerticalSecurityDeployRequestDto {
                remote_target: profile.remote_target,
                manager_addr: selection
                    .remote
                    .is_none()
                    .then(|| selection.manager_addr.clone()),
                script_content: String::new(),
                install_dir: None,
                upload_account: profile.upload_account,
                auth: profile.auth,
                sudo_password: profile.sudo_password,
            },
            selection,
            target,
        };
        access.verify()?;
        Ok(access)
    }

    fn verify(&self) -> Result<(), String> {
        maintenance::require_current(&self.selection)?;
        self.binding.verify(self.state)
    }

    async fn read(&self) -> Result<Installed, String> {
        self.verify()?;
        let command = protected_paths() + &network::module_ops_read_command();
        let result = tokio::time::timeout(
            LOWER_UPDATE_RUNTIME_QUERY_TIMEOUT,
            execute_root_ssh_command(
                &self.target,
                &self.request.auth,
                &self.request.sudo_password,
                &command,
            ),
        )
        .await
        .map_err(|_| "目标调度专网地址读取超时")?
        .map_err(|_| "调度专网读取失败，请检查模块运维的 SSH 信任和维护凭据")?;
        self.verify()?;
        match network::parse_module_ops_read_output(result)? {
            network::ModuleOpsVerticalSecurityNetwork::Configured {
                addresses: dto,
                fingerprint,
            } => Ok(Installed::Configured(addresses(dto)?, fingerprint)),
            network::ModuleOpsVerticalSecurityNetwork::Missing => Ok(Installed::Missing),
            network::ModuleOpsVerticalSecurityNetwork::Incomplete { .. } => {
                Err("目标调度专网脚本或服务缺失，请先修复不完整的安装".into())
            }
        }
    }

    async fn deploy(&mut self, values: Addresses, before: &Installed) -> Result<(), String> {
        self.request.script_content = render(&values)?;
        self.verify()?;
        let dir = create_vertical_security_temp_dir(&self.target, &self.request.auth).await?;
        let remote_path = remote_package_path(&dir, VERTICAL_SECURITY_SCRIPT_NAME);
        let output = deploy_vertical_security_script_to_dir(
            &self.target,
            &self.request,
            &dir,
            &remote_path,
            || self.verify(),
            Some(before),
        )
        .await;
        clear_vertical_security_temp_dir(&self.target, &self.request.auth, &dir, &remote_path)
            .await;
        self.verify()?;
        match output {
            Ok(output) if output.exit_code == Some(0) => {}
            Ok(output) if output.exit_code == Some(46) => {
                return Err("调度专网安装前文件校验失败，请核对目标并重新预演".into())
            }
            _ => return Err("调度专网服务部署未确认，请核对目标 DSP 状态，勿重复提交".into()),
        }
        let expected =
            Installed::Configured(values, fingerprint(self.request.script_content.as_bytes()));
        if self
            .read()
            .await
            .map_err(|_| "调度专网脚本已部署但回读失败，请核对原设备")?
            != expected
        {
            return Err("调度专网脚本已部署但六地址或脚本指纹不一致，请核对原设备".into());
        }
        Ok(())
    }
}

pub(crate) async fn preview(
    state: &AppState,
    remote_device: Option<&str>,
    bundle: &[u8],
    target_bundle: &[u8],
) -> Result<Plan, String> {
    let binding = Binding::capture(state, remote_device)?;
    let Some(values) = parse_bundle(bundle)? else {
        return Ok(Plan {
            changes: vec![],
            binding,
            deployment: None,
        });
    };
    let expected = parse_bundle(target_bundle)?;
    let access = Access::open(state, &binding).await?;
    let current = access.read().await?;
    check_current(expected, &current)?;
    let changes = changes(&values, &current);
    if !changes.is_empty() {
        render(&values)?;
    }
    let account = access.request.upload_account.clone();
    drop(access);
    Ok(Plan {
        changes,
        binding,
        deployment: Some((account, current, values)),
    })
}

pub(crate) async fn apply(
    state: &AppState,
    remote_device: Option<&str>,
    plan: Plan,
) -> Result<bool, String> {
    if plan.binding.device.as_deref() != remote_device {
        return Err(CHANGED.into());
    }
    plan.binding.verify(state)?;
    let Some((account, before, values)) = plan.deployment else {
        return Ok(false);
    };
    let mut access = Access::open(state, &plan.binding).await?;
    if access.request.upload_account != account {
        return Err(CHANGED.into());
    }
    if access.read().await? != before {
        return Err("目标调度专网设置已变化，未下发脚本，请重新预演".into());
    }
    if changes(&values, &before).is_empty() {
        return Ok(false);
    }
    access.deploy(values, &before).await?;
    Ok(true)
}

pub(crate) async fn refresh(state: &AppState, remote_device: Option<&str>) -> Result<(), String> {
    let binding = Binding::capture(state, remote_device)?;
    let access = Access::open(state, &binding).await?;
    let output = tokio::time::timeout(
        Duration::from_secs(105),
        execute_root_ssh_command(
            &access.target,
            &access.request.auth,
            &access.request.sudo_password,
            REFRESH_COMMAND,
        ),
    )
    .await;
    access.verify()?;
    if !matches!(output, Ok(Ok(result)) if result.exit_code == Some(0)) {
        return Err("未确认调度专网与纵密备份刷新，请等待 DSP 下一轮自动采集".into());
    }
    Ok(())
}

#[cfg(test)]
#[path = "lower_update_dispatch_backup_tests.rs"]
mod tests;
