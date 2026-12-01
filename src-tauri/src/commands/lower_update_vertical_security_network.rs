//! 只读正式安装脚本的静态业务地址，不运行脚本，也不等待 PPP 就绪。
use super::{
    credential_target, execute_user_ssh_command,
    module_ops_maintenance::{
        load_resolved_profile, require_current, selected_target, ModuleOpsMaintenanceTarget,
    },
    parse_upload_account, resolve_vertical_security_ssh_target, shell_quote, LowerUpdateSshAuthDto,
    RemoteCommandOutput, LOWER_UPDATE_RUNTIME_QUERY_TIMEOUT, VERTICAL_SECURITY_INSTALL_PATH,
    VERTICAL_SECURITY_MAX_SCRIPT_BYTES, VERTICAL_SECURITY_SERVICE_PATH,
};
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerticalSecurityNetworkRequestDto {
    pub upload_account: String,
    pub auth: LowerUpdateSshAuthDto,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VerticalSecurityNetworkAddressesDto {
    pub device: String,
    pub local_rtu_address: String,
    pub local_security_address: String,
    pub local_gateway_address: String,
    pub remote_rtu_address: String,
    pub remote_security_address: String,
    pub remote_gateway_address: String,
}

#[derive(Debug, Serialize)]
pub struct VerticalSecurityNetworkResultDto {
    pub upload_account: String,
    pub fingerprint: String,
    pub addresses: VerticalSecurityNetworkAddressesDto,
}

#[derive(Debug, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ModuleOpsVerticalSecurityNetwork {
    Configured { addresses: VerticalSecurityNetworkAddressesDto },
    Missing,
}

const MISSING_MARKER: &str = "__MSKDSP_VERTICAL_SECURITY_NOT_INSTALLED__";
const PARTIAL_INSTALLATION: u32 = 41;
const NO_PATH_ACCESS: u32 = 42;

const KEYS: [&str; 7] = [
    "TARGET_DEVICE",
    "LOCAL_RTU_ADDRESS",
    "LOCAL_SECURITY_ADDRESS",
    "LOCAL_GATEWAY_ADDRESS",
    "REMOTE_RTU_ADDRESS",
    "REMOTE_SECURITY_ADDRESS",
    "REMOTE_GATEWAY_ADDRESS",
];

fn read_command() -> String {
    // 十六进制传输保留原始字节，避免通用SSH输出的有损UTF-8转换掩盖坏文件。
    // 仅固定路径和固定长度进入命令；不调用脚本、不读取运行结果、不提权或写文件。
    format!(
        "set -e; test -f {unit}; test -r {unit}; test -f {script}; test -r {script}; LC_ALL=C od -An -v -tx1 -N {limit} {script}",
        unit = shell_quote(VERTICAL_SECURITY_SERVICE_PATH),
        script = shell_quote(VERTICAL_SECURITY_INSTALL_PATH),
        limit = VERTICAL_SECURITY_MAX_SCRIPT_BYTES + 1,
    )
}

fn module_ops_read_command() -> String {
    // stat 默认读取链接本身。只有确定两处都不存在时，才允许按未安装处理。
    format!(
        r#"path_state() {{
    if diagnostic=$(LC_ALL=C stat -- "$1" 2>&1); then return 0; fi
    case "$diagnostic" in
        *": No such file or directory") return 1 ;;
        *) return 2 ;;
    esac
}}
unit=0; path_state {unit} || unit=$?
script=0; path_state {script} || script=$?
if [ "$unit" = 2 ] || [ "$script" = 2 ]; then exit {no_access}; fi
if [ "$unit" = 1 ] && [ "$script" = 1 ]; then
    printf '%s\n' '{missing}'
    exit 0
fi
if [ "$unit" = 1 ] || [ "$script" = 1 ]; then exit {partial}; fi
{read}"#,
        unit = shell_quote(VERTICAL_SECURITY_SERVICE_PATH),
        script = shell_quote(VERTICAL_SECURITY_INSTALL_PATH),
        no_access = NO_PATH_ACCESS,
        missing = MISSING_MARKER,
        partial = PARTIAL_INSTALLATION,
        read = read_command(),
    )
}

fn decode_script(output: &str) -> Result<Vec<u8>, String> {
    let invalid = || "DSP 已安装纵密脚本的读取结果无效，请核对 DSP 网络配置".to_string();
    if output.len() > (VERTICAL_SECURITY_MAX_SCRIPT_BYTES + 1) * 4 + 1024 {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    for value in output.split_ascii_whitespace() {
        if value.len() != 2 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        bytes.push(u8::from_str_radix(value, 16).map_err(|_| invalid())?);
        if bytes.len() > VERTICAL_SECURITY_MAX_SCRIPT_BYTES {
            return Err("DSP 已安装纵密脚本超出允许大小，无法读取业务地址".into());
        }
    }
    if bytes.is_empty() {
        return Err(invalid());
    }
    Ok(bytes)
}

fn parse_addresses(bytes: &[u8]) -> Result<VerticalSecurityNetworkAddressesDto, String> {
    let invalid = || "DSP 已安装纵密脚本格式不受支持，请先完成 DSP 网络配置".to_string();
    if bytes.is_empty() || bytes.len() > VERTICAL_SECURITY_MAX_SCRIPT_BYTES || bytes.contains(&0) {
        return Err(invalid());
    }
    let script = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let mut lines = script.lines();
    if lines.next() != Some("#!/usr/bin/env bash") || lines.next() != Some("set -Eeuo pipefail") {
        return Err(invalid());
    }
    let lines: Vec<&str> = lines.collect();
    let start = lines.iter().position(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
        .ok_or_else(invalid)?;
    let mut values: [Option<String>; 7] = Default::default();
    for (line_index, line) in lines.iter().enumerate() {
        let Some(declaration) = line.trim_start().strip_prefix("readonly") else { continue; };
        if !declaration.starts_with(char::is_whitespace) { continue; }
        let declaration = declaration.trim_start();
        for (index, key) in KEYS.iter().enumerate() {
            let Some(tail) = declaration.strip_prefix(*key) else { continue; };
            if !tail.is_empty() && !tail.starts_with('=') && !tail.starts_with(char::is_whitespace) {
                continue;
            }
            // 七个常量必须位于生成器头部且顺序连续，不能从函数、注释或后续正文拼出地址。
            if values[index].is_some() || line_index != start + index { return Err(invalid()); }
            // 只接受生成器的单引号字面量，禁止变量、命令替换、尾随命令及其他Shell格式。
            let prefix = format!("readonly {key}='");
            let value = line.strip_prefix(prefix.as_str()).and_then(|value| value.strip_suffix('\''))
                .ok_or_else(invalid)?;
            let valid = if index == 0 {
                value == "MskDSP"
            } else {
                value.parse::<std::net::Ipv4Addr>().is_ok()
            };
            if !valid { return Err(invalid()); }
            values[index] = Some(value.into());
        }
    }
    if values.iter().any(Option::is_none) { return Err(invalid()); }
    let [device, local_rtu_address, local_security_address, local_gateway_address,
        remote_rtu_address, remote_security_address, remote_gateway_address] =
        values.map(|value| value.unwrap_or_default());
    Ok(VerticalSecurityNetworkAddressesDto {
        device, local_rtu_address, local_security_address, local_gateway_address,
        remote_rtu_address, remote_security_address, remote_gateway_address,
    })
}

pub(super) async fn read(
    request: VerticalSecurityNetworkRequestDto,
) -> Result<VerticalSecurityNetworkResultDto, String> {
    let target = parse_upload_account(&request.upload_account)?;
    let output = tokio::time::timeout(
        LOWER_UPDATE_RUNTIME_QUERY_TIMEOUT,
        execute_user_ssh_command(&target, &request.auth, &read_command()),
    ).await
        .map_err(|_| "读取 DSP 网络配置超时，请检查 SSH 连接".to_string())?
        .map_err(|_| "读取 DSP 网络配置失败，请检查 SSH 连接和读取权限".to_string())?;
    if output.exit_code != Some(0) {
        // 不把远端stdout/stderr写入错误或日志，其中可能包含脚本正文和非预期数据。
        return Err("未找到可读取的已安装纵密脚本及服务，请先完成 DSP 网络配置".into());
    }
    let bytes = decode_script(&output.stdout)?;
    let addresses = parse_addresses(&bytes)?;
    let fingerprint = format!("{:x}", Sha256::digest(&bytes));
    tracing::info!("已只读获取 DSP 正式安装的纵密业务地址，不要求 PPP 就绪");
    Ok(VerticalSecurityNetworkResultDto {
        upload_account: credential_target(&target), fingerprint, addresses,
    })
}

fn parse_module_ops_read_output(
    output: RemoteCommandOutput,
) -> Result<ModuleOpsVerticalSecurityNetwork, String> {
    match output.exit_code {
        Some(0) if output.stdout.trim() == MISSING_MARKER => {
            Ok(ModuleOpsVerticalSecurityNetwork::Missing)
        }
        Some(0) => Ok(ModuleOpsVerticalSecurityNetwork::Configured {
            addresses: parse_addresses(&decode_script(&output.stdout)?)?,
        }),
        Some(PARTIAL_INSTALLATION) => {
            Err("DSP 的纵密脚本与服务安装不完整，无法读取业务地址".into())
        }
        Some(NO_PATH_ACCESS) => Err("无法检查 DSP 纵密脚本及服务的安装路径，请核对访问权限".into()),
        _ => Err("无法读取 DSP 已安装的纵密脚本，请检查 SSH 连接和文件读取权限".into()),
    }
}

#[tauri::command]
pub async fn read_module_ops_vertical_security_network(
    state: State<'_, AppState>,
    target: ModuleOpsMaintenanceTarget,
) -> Result<ModuleOpsVerticalSecurityNetwork, String> {
    let (selection, target) = selected_target(&state.conn_manager, Some(&target))?;
    let connection = load_resolved_profile(&selection, target)?;
    let ssh_target = resolve_vertical_security_ssh_target(
        &state,
        &connection.upload_account,
        connection.remote_target.as_ref(),
        &connection.auth,
        selection.remote.as_ref(),
    )
    .await;
    require_current(&selection)?;
    let ssh_target = ssh_target?;
    let command = module_ops_read_command();
    let output = tokio::time::timeout(
        LOWER_UPDATE_RUNTIME_QUERY_TIMEOUT,
        execute_user_ssh_command(&ssh_target, &connection.auth, &command),
    )
    .await;
    require_current(&selection)?;
    let output = output
        .map_err(|_| "读取 DSP 网络配置超时，请检查 SSH 连接".to_string())?
        .map_err(|error| format!("读取 DSP 网络配置失败：{error}"))?;
    let result = parse_module_ops_read_output(output)?;
    require_current(&selection)?;
    tracing::info!("完成当前 DSP 纵密业务地址只读查询");
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn generated_fixture() -> String {
        // 直接取当前TS生成器模板，保留正式生成格式及PPP等待逻辑，防止前后端契约漂移。
        let source = include_str!("../../../src/utils/vertical-security-script.ts").replace("\r\n", "\n");
        let template = source.split_once("  return `#!/usr/bin/env bash\n").unwrap().1
            .split_once("\n`;\n}").unwrap().0;
        let mut script = format!("#!/usr/bin/env bash\n{template}\n");
        for (name, value) in [
            ("device", "MskDSP"),
            ("localRtuAddress", "30.19.80.177"),
            ("localSecurityAddress", "30.19.80.189"),
            ("localGatewayAddress", "30.19.80.190"),
            ("remoteRtuAddress", "30.19.0.1"),
            ("remoteSecurityAddress", "30.19.0.250"),
            ("remoteGatewayAddress", "30.19.0.254"),
        ] {
            script = script.replace(&format!("${{shellQuote({name})}}"), &format!("'{value}'"));
        }
        script
    }

    #[test]
    fn reads_generator_addresses_without_ppp_or_runtime_saved_configuration() {
        let script = generated_fixture();
        assert!(script.contains("wait_for_ppp0_ipv4"));
        let addresses = parse_addresses(script.as_bytes()).unwrap();
        assert_eq!(addresses.device, "MskDSP");
        assert_eq!(addresses.local_rtu_address, "30.19.80.177");
        assert_eq!(addresses.remote_gateway_address, "30.19.0.254");
        let json = serde_json::to_value(addresses).unwrap();
        assert_eq!(json["localSecurityAddress"], "30.19.80.189");
        assert_eq!(json["remoteSecurityAddress"], "30.19.0.250");
        assert!(json.get("local_security_address").is_none());
    }

    #[test]
    fn rejects_missing_duplicate_and_nonliteral_address_constants() {
        let script = generated_fixture();
        for replacement in [
            "", "readonly LOCAL_RTU_ADDRESS='30.19.80.177'\nreadonly LOCAL_RTU_ADDRESS='30.19.80.178'",
            "readonly LOCAL_RTU_ADDRESS='$VALUE'", "readonly LOCAL_RTU_ADDRESS='$(touch /tmp/bad)'",
            "readonly LOCAL_RTU_ADDRESS=$(echo 30.19.80.177)", "readonly LOCAL_RTU_ADDRESS=\"30.19.80.177\"",
            "readonly LOCAL_RTU_ADDRESS='30.19.80.177'; touch /tmp/bad",
            "readonly LOCAL_RTU_ADDRESS='256.0.0.1'", "readonly LOCAL_RTU_ADDRESS='030.19.80.177'",
            " readonly LOCAL_RTU_ADDRESS='30.19.80.177'", "readonly LOCAL_RTU_ADDRESS = '30.19.80.177'",
        ] {
            let modified = script.replace("readonly LOCAL_RTU_ADDRESS='30.19.80.177'", replacement);
            assert!(parse_addresses(modified.as_bytes()).is_err(), "必须拒绝不受支持的常量格式");
        }
        assert!(parse_addresses(script.replace("TARGET_DEVICE='MskDSP'", "TARGET_DEVICE='other'").as_bytes()).is_err());
        assert!(parse_addresses(script.replace("readonly TARGET_DEVICE=", "echo unexpected\nreadonly TARGET_DEVICE=").as_bytes()).is_err());
        let misplaced = script.replace("readonly LOCAL_RTU_ADDRESS='30.19.80.177'\n", "")
            + "\nreadonly LOCAL_RTU_ADDRESS='30.19.80.177'\n";
        assert!(parse_addresses(misplaced.as_bytes()).is_err());
    }

    #[test]
    fn rejects_invalid_encoding_oversized_and_truncated_reads() {
        let mut invalid = generated_fixture().into_bytes();
        invalid.push(0xff);
        assert!(parse_addresses(&invalid).is_err());
        invalid.pop(); invalid.push(0);
        assert!(parse_addresses(&invalid).is_err());
        assert!(parse_addresses(&vec![b' '; VERTICAL_SECURITY_MAX_SCRIPT_BYTES + 1]).is_err());
        for output in ["", "zz", "000", "00 unexpected"] {
            assert!(decode_script(output).is_err());
        }
        assert_eq!(decode_script("23 21 2f\n62 69 6e\n").unwrap(), b"#!/bin");
        assert!(decode_script(&"00 ".repeat(VERTICAL_SECURITY_MAX_SCRIPT_BYTES + 1)).is_err());
    }

    // 只有成功完成两处缺失检查才返回 missing，部分安装和读取错误均不得回退到空地址。
    #[test]
    fn module_ops_read_returns_missing_only_after_a_successful_absence_probe() {
        let output = |exit_code, stdout: String| RemoteCommandOutput {
            exit_code,
            stdout,
            stderr: "private device output".into(),
        };
        let missing = parse_module_ops_read_output(output(Some(0), format!("{MISSING_MARKER}\n")))
            .unwrap();
        assert_eq!(serde_json::to_value(missing).unwrap(), serde_json::json!({"state": "missing"}));

        for (code, expected) in [
            (Some(PARTIAL_INSTALLATION), "安装不完整"),
            (Some(NO_PATH_ACCESS), "安装路径"),
            (Some(1), "文件读取权限"),
            (None, "文件读取权限"),
        ] {
            let error = parse_module_ops_read_output(output(code, MISSING_MARKER.into())).unwrap_err();
            assert!(error.contains(expected));
            assert!(!error.contains("private device output"));
        }
        assert!(parse_module_ops_read_output(output(Some(0), String::new())).is_err());
    }

    // 沿用正式脚本夹具，确认模块运维读回类型传递全部业务地址。
    #[test]
    fn module_ops_read_returns_the_configured_addresses_in_wire_format() {
        let command = module_ops_read_command();
        assert!(command.contains("LC_ALL=C stat --"));
        assert!(command.contains("No such file or directory"));
        assert!(command.ends_with(read_command().as_str()));

        let stdout = generated_fixture().bytes()
            .map(|byte| format!("{byte:02x}"))
            .collect::<Vec<_>>()
            .join(" ");
        let result = parse_module_ops_read_output(RemoteCommandOutput {
            exit_code: Some(0),
            stdout,
            stderr: String::new(),
        })
        .unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({
                "state": "configured",
                "addresses": {
                    "device": "MskDSP",
                    "localRtuAddress": "30.19.80.177",
                    "localSecurityAddress": "30.19.80.189",
                    "localGatewayAddress": "30.19.80.190",
                    "remoteRtuAddress": "30.19.0.1",
                    "remoteSecurityAddress": "30.19.0.250",
                    "remoteGatewayAddress": "30.19.0.254"
                }
            })
        );
    }

    #[test]
    fn fixed_read_command_never_runs_or_changes_installed_configuration() {
        let command = read_command();
        assert!(command.contains("test -f '/etc/systemd/system/mskdsp-vertical-security.service'"));
        assert!(command.contains("od -An -v -tx1 -N 1048577 '/usr/local/libexec/mskdsp-vertical-security'"));
        for forbidden in ["sudo", "source ", "bash ", "systemctl", "ppp0", "vertical-security.conf", ">", "chmod", "install ", "rm ", "mv "] {
            assert!(!command.contains(forbidden), "读取不得执行配置、等待PPP或写设备");
        }
        let target = parse_upload_account("  megsky@192.168.1.219:10022  ").unwrap();
        assert_eq!(credential_target(&target), "megsky@192.168.1.219:10022");
    }
}
