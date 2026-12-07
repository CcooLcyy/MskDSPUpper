//! 独立配置固定 101/108 纵密维护通路，并由专属服务在重启后恢复。
use super::lower_update::{
    execute_root_ssh_command, resolve_update_target, shell_quote, LowerUpdateRemoteTargetDto,
    LowerUpdateSshAuthDto,
};
use serde::{Deserialize, Deserializer, Serialize};
use std::io::Write;
use std::time::Duration;
use zeroize::Zeroize;

const TARGET_IP: &str = "11.22.33.44";
const SCRIPT: &str = include_str!("security_access_path.sh");
const INSTALLER: &str = include_str!("security_access_path_install.sh");
const TIMEOUT: Duration = Duration::from_secs(60);
static APPLY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const PHASES: [(&str, &str, &str); 6] = [
    (
        "preflight",
        "前置检查",
        "固定接口、地址、路由、权限与依赖检查完成",
    ),
    ("addresses", "维护地址", "101/108 口的固定维护地址已配置"),
    ("routes", "维护路由", "电脑网段与纵密目标的固定路由已配置"),
    (
        "forwarding",
        "转发与回程",
        "仅代理维护目标 11.22.33.44，目标限定的转发、SNAT 与回程规则已配置",
    ),
    (
        "verification",
        "DSP 路由检查",
        "DSP 到目标的实际路由出口为 108 口；尚未验证电脑可达或纵密登录",
    ),
    (
        "persistence",
        "开机恢复",
        "独立维护脚本与开机恢复服务已安装、启用，并保留原服务运行状态",
    ),
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccessPathRequest {
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub platform_endpoint: Option<String>,
    pub upload_account: String,
    #[serde(deserialize_with = "deserialize_auth")]
    pub auth: LowerUpdateSshAuthDto,
    pub sudo_password: String,
}

fn deserialize_auth<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<LowerUpdateSshAuthDto, D::Error> {
    #[derive(Deserialize)]
    #[serde(tag = "method", rename_all = "lowercase", deny_unknown_fields)]
    enum StrictAuth {
        Password { password: String },
        Certificate,
    }
    Ok(match StrictAuth::deserialize(deserializer)? {
        StrictAuth::Password { password } => LowerUpdateSshAuthDto::Password { password },
        StrictAuth::Certificate => LowerUpdateSshAuthDto::Certificate,
    })
}

impl Drop for AccessPathRequest {
    fn drop(&mut self) {
        self.sudo_password.zeroize();
        if let LowerUpdateSshAuthDto::Password { password } = &mut self.auth {
            password.zeroize();
        }
    }
}

#[derive(Debug, Serialize)]
pub struct AccessPathStep {
    id: &'static str,
    name: &'static str,
    state: &'static str,
    message: String,
}

#[derive(Debug, Serialize)]
pub struct AccessPathResult {
    target_ip: &'static str,
    applied: bool,
    exit_code: Option<i32>,
    message: String,
    steps: Vec<AccessPathStep>,
}

fn unavailable(message: &str) -> AccessPathResult {
    AccessPathResult {
        target_ip: TARGET_IP,
        applied: false,
        exit_code: None,
        message: message.into(),
        steps: PHASES
            .iter()
            .map(|(id, name, _)| AccessPathStep {
                id,
                name,
                state: "unknown",
                message: "未取得该阶段的确认结果".into(),
            })
            .collect(),
    }
}

fn ssh_failure_result(error: &str) -> AccessPathResult {
    // 仅识别本机 SSH 辅助函数在认证拒绝时生成的完整固定文本。
    // 其他错误仍无法确认远端执行状态，禁止透传原始异常或任意远程内容。
    if error == "SSH命令未完成（阶段：SSH密码认证）：SSH 用户名或密码错误，或下位机未启用密码认证"
    {
        let mut result = unavailable(
            "SSH 认证失败：用户名或密码错误，或设备未启用密码认证。本次尚未开始配置访问通路，请核对 SSH 凭据后重试。",
        );
        for step in &mut result.steps {
            step.state = "pending";
            step.message = "SSH 认证未通过，该阶段未执行".into();
        }
        return result;
    }
    for reason in [
        super::remote::REMOTE_HOST_UNTRUSTED,
        "设备 SSH 主机密钥已变化，已拒绝更新；请先核实设备身份",
        "远程设备 SSH 信任记录损坏，已拒绝更新",
    ] {
        if error == format!("SSH命令未完成（阶段：SSH连接）：{reason}") {
            return not_started("DSP的SSH主机身份未通过核验，本次尚未执行访问通路配置。请在「模块运维」连接该平台设备，再到「远程运维」核实设备身份并确认主机指纹；指纹变化时须核实原设备及信任记录。");
        }
    }
    unavailable("SSH 或 sudo 执行未成功返回，未确认远端操作是否开始或停止，DSP 可能保留部分配置；请核对连接凭据与当前网络")
}

fn not_started(message: &str) -> AccessPathResult {
    let mut result = unavailable(message);
    for step in &mut result.steps {
        step.state = "pending";
        step.message = "连接前置条件未满足，该阶段未执行".into();
    }
    result
}

fn installer_script() -> String {
    INSTALLER.replace("\r\n", "\n").replace(
        "__MSKDSP_RUNTIME_PAYLOAD__",
        SCRIPT.replace("\r\n", "\n").trim_end_matches('\n'),
    )
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let a = chunk[0] as usize;
        let b = chunk.get(1).copied().unwrap_or(0) as usize;
        let c = chunk.get(2).copied().unwrap_or(0) as usize;
        result.push(TABLE[a >> 2] as char);
        result.push(TABLE[((a & 3) << 4) | (b >> 4)] as char);
        result.push(if chunk.len() > 1 {
            TABLE[((b & 15) << 2) | (c >> 6)] as char
        } else {
            '='
        });
        result.push(if chunk.len() > 2 {
            TABLE[c & 63] as char
        } else {
            '='
        });
    }
    result
}

fn command() -> Result<String, String> {
    // 前端不能传入脚本、接口、目标、端口或任意参数。
    // 复用现有 root SSH 辅助函数引用命令，并经标准输入传递 sudo 凭据。
    // 压缩后以 ASCII 传输，避免多层 SSH 引号和 Windows 命令长度限制。
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    encoder
        .write_all(installer_script().as_bytes())
        .map_err(|_| "准备固定维护脚本失败".to_string())?;
    let encoded = encode_base64(
        &encoder
            .finish()
            .map_err(|_| "准备固定维护脚本失败".to_string())?,
    );
    let bootstrap = format!(
        "set -euo pipefail; for tool in base64 gzip bash; do command -v \"$tool\" >/dev/null; done; printf '%s' '{encoded}' | base64 -d | gzip -d | bash --noprofile --norc -s"
    );
    Ok(format!(
        "bash --noprofile --norc -c {}",
        shell_quote(&bootstrap)
    ))
}

// 仅接收固定诊断代码，禁止将任意远程文本或路径带入页面和本机日志。
fn directory_diagnostic(code: &str) -> Option<&'static str> {
    Some(match code {
        "directory_run" => "目录 /run 的所有者、权限或访问控制不满足可信目录要求",
        "directory_usr" => "目录 /usr 的所有者、权限或访问控制不满足可信目录要求",
        "directory_usr_local" => "目录 /usr/local 的所有者、权限或访问控制不满足可信目录要求",
        "directory_usr_local_lib" => {
            "目录 /usr/local/lib 的所有者、权限或访问控制不满足可信目录要求"
        }
        "directory_etc" => "目录 /etc 的所有者、权限或访问控制不满足可信目录要求",
        "directory_etc_systemd" => "目录 /etc/systemd 的所有者、权限或访问控制不满足可信目录要求",
        "directory_unit" => "目录 /etc/systemd/system 的所有者、权限或访问控制不满足可信目录要求",
        "directory_managed" => "专属维护脚本目录的所有者、权限或访问控制不满足要求",
        "directory_wants" => "开机服务启用目录的所有者、权限或访问控制不满足可信目录要求",
        "root_group_untrusted" => "无法确认 root 组仅包含特权账号，已拒绝组可写目录",
        "proxy_arp_conflict" => {
            "代理 ARP 范围冲突：全局自动代理或 PVLAN 代理已开启，无法保证仅代理固定维护目标"
        }
        "proxy_arp_query" => "无法读取固定维护目标的代理 ARP 状态，已停止配置",
        _ => return None,
    })
}

fn parse_result(exit_code: Option<u32>, output: &str) -> AccessPathResult {
    let mut states = ["unknown"; PHASES.len()];
    let mut success_counts = [0; PHASES.len()];
    let mut result_count = 0;
    let mut has_failure = false;
    let mut success = false;
    let mut rollback = "unknown";
    let mut diagnostic = None;
    // 仅解析固定阶段白名单，不返回原始输出、SSH/sudo 诊断或凭据。
    for line in output.lines() {
        let parts: Vec<_> = line.trim_end_matches('\r').split('|').collect();
        if parts.len() != 3 || parts[0] != "MSKDSP_PATH" {
            continue;
        }
        if let Some(index) = PHASES.iter().position(|(id, _, _)| *id == parts[1]) {
            if matches!(parts[2], "success" | "failed") {
                if parts[2] == "success" {
                    success_counts[index] += 1;
                }
                if parts[2] == "failed" {
                    has_failure = true;
                    states[index] = "failed";
                } else if states[index] != "failed" {
                    states[index] = "success";
                }
            }
        } else if parts[1] == "detail" {
            if let Some(reason) = directory_diagnostic(parts[2]) {
                has_failure = true;
                diagnostic.get_or_insert(reason);
            }
        } else if parts[1] == "result" {
            result_count += 1;
            success = parts[2] == "success";
            if !success {
                has_failure = true;
            }
        } else if parts[1] == "rollback"
            && matches!(
                parts[2],
                "success" | "failed" | "unchanged" | "partial" | "retained"
            )
        {
            has_failure = true;
            rollback = match parts[2] {
                "success" => "success",
                "failed" => "failed",
                "partial" => "partial",
                "retained" => "retained",
                _ => "unchanged",
            };
        }
    }
    // 只有明确失败退出且收到唯一结束记录，才确认失败阶段之后没有继续执行。
    // SSH 断链、超时和缺少结束记录时保留 unknown，不能声称远端未执行。
    if exit_code.is_some_and(|code| code != 0) && result_count == 1 && !success {
        if let Some(failed_index) = states.iter().rposition(|state| *state == "failed") {
            for state in states.iter_mut().skip(failed_index + 1) {
                if *state == "unknown" {
                    *state = "pending";
                }
            }
        }
    }
    let applied = exit_code == Some(0)
        && success
        && !has_failure
        && result_count == 1
        && states.iter().all(|state| *state == "success")
        && success_counts.iter().all(|count| *count == 1);
    let message = if applied {
        "纵密维护通路与独立开机恢复已应用。请继续检查直连，再登录纵密；配置完成不代表纵密已经可达。"
    } else {
        match rollback {
            "unchanged" => "本次未开始修改网络或服务。请检查接口已启动、固定地址／路由冲突、权限、依赖及持久化目录。",
            "success" => "配置未完成，已尽力回退本次记录的变更；不能保证还原内核转发参数切换引发的所有副作用，请核对 DSP 当前网络。",
            "failed" => "配置未完成，且部分回退失败，DSP 可能保留部分配置；请检查当前网络后再重试。",
            "partial" => "配置未完成，已回退本次记录的维护变更；共享 IPv4 转发保留开启，不能保证恢复全部内核副作用，请核对 DSP 当前网络。",
            "retained" => "维护通路与开机恢复配置已更新，但事务文件清理失败，尚未确认完整完成；已保留当前配置，请核对 DSP 状态后重试。",
            _ => "未取得完整配置结果，DSP 可能已应用部分配置；不能确认远端操作已经停止，请检查当前网络。",
        }
    };
    AccessPathResult {
        target_ip: TARGET_IP,
        applied,
        exit_code: exit_code.and_then(|code| i32::try_from(code).ok()),
        message: diagnostic
            .map(|reason| format!("{reason}。{message}"))
            .unwrap_or_else(|| message.into()),
        steps: PHASES
            .iter()
            .enumerate()
            .map(|(index, (id, name, description))| AccessPathStep {
                id,
                name,
                state: states[index],
                message: match states[index] {
                    "success" if applied => (*description).into(),
                    "success" => {
                        "该阶段曾执行完成；后续失败，已尝试回退本次变更，请以当前网络为准".into()
                    }
                    "failed" => diagnostic
                        .unwrap_or("该阶段失败；请结合总体结果核对当前网络")
                        .into(),
                    "pending" => "前序阶段失败，该阶段未执行".into(),
                    _ => "未取得该阶段的确认结果".into(),
                },
            })
            .collect(),
    }
}

#[tauri::command]
pub async fn configure_vertical_security_access_path(
    state: tauri::State<'_, crate::state::AppState>,
    request: AccessPathRequest,
) -> Result<AccessPathResult, String> {
    let mut remote_generation = None;
    let remote = if let Some(device_id) = &request.device_id {
        if let Err(message) = validate_remote_path(device_id, &request.auth) {
            return Ok(not_started(&format!("{message}；本次尚未执行访问通路配置")));
        }
        let (endpoint, _, generation) = match state.platform_auth.remote_credentials() {
            Ok(credentials) => credentials,
            Err(_) => {
                return Ok(not_started(
                    "平台尚未登录或登录已失效，本次尚未执行访问通路配置；请登录后重新选择DSP",
                ))
            }
        };
        if request
            .platform_endpoint
            .as_ref()
            .is_some_and(|expected| expected != &endpoint)
        {
            return Ok(not_started("平台登录已切换，已停止通路配置；请重新选择设备"));
        }
        remote_generation = Some(generation);
        Some(LowerUpdateRemoteTargetDto {
            endpoint,
            device_id: device_id.clone(),
        })
    } else {
        None
    };
    let target = match resolve_update_target(
        &state,
        &request.upload_account,
        remote.as_ref(),
        &request.auth,
    )
    .await {
        Ok(target) => target,
        Err(_) if remote.is_some() => return Ok(not_started("无法准备所选DSP的远程SSH连接，本次尚未执行访问通路配置。请检查平台登录、设备在线状态与SSH维护权限。")),
        Err(error) => return Err(error),
    };
    if remote_generation
        .is_some_and(|generation| !state.platform_auth.remote_generation_valid(generation))
    {
        return Ok(not_started(
            "平台登录已切换，已停止通路配置；请重新选择设备",
        ));
    }
    let command = command()?;
    let Ok(_guard) = APPLY_LOCK.try_lock() else {
        return Ok(unavailable(
            "已有纵密维护通路配置正在执行，请等待其返回结果",
        ));
    };
    tracing::info!(
        operation = "vertical_security_access_path",
        phase = "start",
        device_id = request.device_id.as_deref().unwrap_or("直连"),
        "开始配置纵密维护通路与开机恢复"
    );
    let result = tokio::time::timeout(
        TIMEOUT,
        execute_root_ssh_command(&target, &request.auth, &request.sudo_password, &command),
    )
    .await;
    if remote_generation
        .is_some_and(|generation| !state.platform_auth.remote_generation_valid(generation))
    {
        return Ok(unavailable("平台登录已改变，无法确认原DSP配置结果；设备可能已经应用部分变更，请核对原设备实际网络状态"));
    }
    let result = match result {
        Ok(Ok(output)) => parse_result(output.exit_code, &output.stdout),
        Ok(Err(error)) => ssh_failure_result(&error),
        Err(_) => unavailable("等待配置结果超时；这不代表远端操作已停止或撤销，DSP 可能已应用部分配置。请核对当前网络后再重试"),
    };
    tracing::info!(
        operation = "vertical_security_access_path",
        phase = "finish",
        applied = result.applied,
        exit_code = ?result.exit_code,
        reason = %result.message,
        "纵密维护通路配置请求结束"
    );
    Ok(result)
}

fn validate_remote_path(device_id: &str, auth: &LowerUpdateSshAuthDto) -> Result<(), String> {
    if device_id.trim().is_empty() || device_id.len() > 256 {
        return Err("请选择有效的平台DSP设备".into());
    }
    if !matches!(auth, LowerUpdateSshAuthDto::Password { .. }) {
        return Err(
            "平台远程配置通路仅支持 SSH 密码认证。首次访问请先在「模块运维」选择该平台设备，再打开「远程运维」连接 SSH 并记录设备指纹".into(),
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 远程目标必须显式绑定设备，缺省请求仍保留直连兼容。
    #[test]
    fn remote_path_request_binds_platform_and_device_without_changing_direct_requests() {
        let direct: AccessPathRequest = serde_json::from_value(valid_request()).unwrap();
        assert!(direct.device_id.is_none());
        assert!(direct.platform_endpoint.is_none());
        let mut remote = valid_request();
        remote["device_id"] = json!("field-original");
        remote["platform_endpoint"] = json!("https://platform.example");
        let request: AccessPathRequest = serde_json::from_value(remote).unwrap();
        assert_eq!(request.device_id.as_deref(), Some("field-original"));
        assert_eq!(
            request.platform_endpoint.as_deref(),
            Some("https://platform.example")
        );
    }

    // 远程请求不允许使用空设备或证书认证进入SSH连接阶段。
    #[test]
    fn remote_path_rejects_empty_device_and_certificate() {
        assert!(validate_remote_path(
            "",
            &LowerUpdateSshAuthDto::Password {
                password: "test".into()
            }
        )
        .is_err());
        assert!(validate_remote_path("field", &LowerUpdateSshAuthDto::Certificate).is_err());
        assert!(validate_remote_path(
            "field",
            &LowerUpdateSshAuthDto::Password {
                password: "test".into()
            }
        )
        .is_ok());
    }

    fn valid_request() -> serde_json::Value {
        json!({"upload_account":"fixture@192.0.2.5:22", "auth":{"method":"password","password":"fixture"}, "sudo_password":"fixture"})
    }

    // 固定本机主机身份拒绝发生在命令发送前，明确未执行且不透传异常细节。
    #[test]
    fn remote_host_trust_rejection_reports_not_started() {
        let error = format!(
            "SSH命令未完成（阶段：SSH连接）：{}",
            super::super::remote::REMOTE_HOST_UNTRUSTED
        );
        let result = ssh_failure_result(&error);
        assert!(!result.applied);
        assert!(result.steps.iter().all(|step| step.state == "pending"));
        assert!(result.message.contains("远程运维"));
        assert!(ssh_failure_result(&format!("{error} secret-output"))
            .steps
            .iter()
            .all(|step| step.state == "unknown"));
    }

    // 明确的密码认证拒绝发生在命令发送前，全部配置阶段都应标为未执行。
    #[test]
    fn rejected_password_reports_authentication_failure_without_starting_configuration() {
        let observer = super::super::lower_update::UpdateSshObserver::new(
            "",
            "SSH命令",
            "fixture@fixture-host:10022",
            &[],
        );
        observer.stage("SSH密码认证");
        let error = observer.failure("SSH 用户名或密码错误，或下位机未启用密码认证");
        let result = ssh_failure_result(&error);
        assert!(!result.applied);
        assert_eq!(result.exit_code, None);
        assert!(result.message.contains("SSH 认证失败"));
        assert!(result.message.contains("尚未开始配置"));
        assert!(result.steps.iter().all(|step| step.state == "pending"));
    }

    // 未知错误及带任意前后缀的认证文本不能冒充已确认拒绝，也不能泄露原始内容。
    #[test]
    fn unrecognized_ssh_failures_remain_unknown_without_leaking_error_text() {
        let rejected =
            "SSH命令未完成（阶段：SSH密码认证）：SSH 用户名或密码错误，或下位机未启用密码认证";
        for error in [
            "fixture-secret".to_string(),
            format!("fixture-secret{rejected}"),
            format!("{rejected}fixture-secret"),
            "SSH命令未完成（阶段：SSH响应接收）：连接断开".to_string(),
        ] {
            let result = ssh_failure_result(&error);
            assert!(result.message.contains("未确认远端操作是否开始或停止"));
            assert!(result.steps.iter().all(|step| step.state == "unknown"));
            assert!(!serde_json::to_string(&result)
                .unwrap()
                .contains("fixture-secret"));
        }
    }

    #[test]
    fn request_rejects_arbitrary_scope_and_unknown_auth() {
        assert!(serde_json::from_value::<AccessPathRequest>(valid_request()).is_ok());
        for field in ["script", "target_ip", "port", "interface", "remote_target"] {
            let mut value = valid_request();
            value[field] = json!("forbidden");
            assert!(
                serde_json::from_value::<AccessPathRequest>(value).is_err(),
                "{field}"
            );
        }
        let mut value = valid_request();
        value["auth"]["command"] = json!("forbidden");
        assert!(serde_json::from_value::<AccessPathRequest>(value).is_err());
    }

    #[test]
    fn successful_result_requires_exit_code_and_every_fixed_phase() {
        let stages = PHASES
            .iter()
            .map(|(id, _, _)| format!("MSKDSP_PATH|{id}|success\n"))
            .collect::<String>();
        let complete = format!("{stages}MSKDSP_PATH|result|success\n");
        assert!(parse_result(Some(0), &complete).applied);
        assert!(!parse_result(Some(1), &complete).applied);
        assert!(!parse_result(None, &complete).applied);
        assert!(!parse_result(Some(0), "MSKDSP_PATH|result|success").applied);
        assert!(!parse_result(Some(0), &stages).applied);
    }

    #[test]
    fn arbitrary_remote_output_and_secrets_are_not_returned() {
        let value = parse_result(Some(1), "fixture-secret\nMSKDSP_PATH|preflight|failed\nMSKDSP_PATH|rollback|unchanged\nMSKDSP_PATH|unknown|fixture-secret\n");
        let output = serde_json::to_string(&value).unwrap();
        assert!(!output.contains("fixture-secret"));
        assert!(!value.applied);
        assert_eq!(value.steps[0].state, "failed");
        assert!(value.message.contains("未开始修改"));
    }

    #[test]
    fn partial_failure_and_timeout_are_not_claimed_stopped() {
        let partial = parse_result(
            Some(1),
            "MSKDSP_PATH|rollback|failed\nMSKDSP_PATH|result|failed\n",
        );
        assert!(partial.message.contains("部分回退失败"));
        let missing = parse_result(None, "");
        assert!(missing.message.contains("不能确认远端操作已经停止"));
        assert!(!missing.applied);
    }

    #[test]
    fn command_only_contains_reviewed_fixed_script_with_independent_persistence() {
        let command = command().unwrap();
        assert!(command.starts_with("bash --noprofile --norc -c '"));
        assert!(command.is_ascii());
        assert!(command.len() < 20_000);
        assert!(command.contains("pipefail"));
        assert!(command.contains("base64 -d | gzip -d | bash --noprofile --norc -s"));
        for forbidden in [
            "eth0.107",
            "ppp0",
            "DNAT",
            "systemctl",
            "ip address flush",
            "iptables -F",
            " route replace",
            " route add default",
            "--dport",
            "--sport",
            "-m comment",
        ] {
            assert!(!SCRIPT.contains(forbidden), "{forbidden}");
        }
        assert!(SCRIPT.contains("-s 11.22.33.0/24 -d 11.22.33.44/32"));
        assert!(SCRIPT.contains("--ctstate ESTABLISHED,RELATED"));
        assert!(
            SCRIPT.find("emit preflight success").unwrap() < SCRIPT.find("ip address add").unwrap()
        );
        let installer = installer_script();
        assert!(!installer.contains("__MSKDSP_RUNTIME_PAYLOAD__"));
        assert!(installer.contains("systemctl enable"));
        assert!(!installer.contains("systemctl restart"));
        assert!(!installer.contains("systemctl stop"));
        assert!(!SCRIPT.contains("net.ipv4.ip_forward=0"));
        assert!(installer.contains("emit persistence success"));
    }

    #[test]
    fn missing_or_duplicate_persistence_cannot_report_applied() {
        let stages = PHASES
            .iter()
            .map(|(id, _, _)| format!("MSKDSP_PATH|{id}|success\n"))
            .collect::<String>();
        let complete = format!("{stages}MSKDSP_PATH|result|success\n");
        let missing = complete.replace("MSKDSP_PATH|persistence|success\n", "");
        assert!(!parse_result(Some(0), &missing).applied);
        assert!(
            !parse_result(
                Some(0),
                &format!("MSKDSP_PATH|persistence|success\n{complete}")
            )
            .applied
        );
        assert!(!parse_result(Some(0), &format!("{complete}MSKDSP_PATH|result|success\n")).applied);
        let failed_then_success = format!("MSKDSP_PATH|persistence|failed\n{complete}");
        assert!(!parse_result(Some(0), &failed_then_success).applied);
        assert_eq!(
            parse_result(Some(0), &failed_then_success).steps[5].state,
            "failed"
        );
        let partial = parse_result(Some(1), "MSKDSP_PATH|persistence|failed\nMSKDSP_PATH|rollback|partial\nMSKDSP_PATH|result|failed\n");
        assert!(partial.message.contains("共享 IPv4 转发保留开启"));
    }

    #[test]
    fn fixed_script_transport_handles_base64_padding() {
        for (input, expected) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(encode_base64(input.as_bytes()), expected);
        }
    }
    // 预检已明确结束后只将后续步骤标记为未执行，保留具体白名单诊断。
    #[test]
    fn preflight_failure_reports_allowlisted_reason_and_pending_steps() {
        let result = parse_result(Some(1), "MSKDSP_PATH|detail|directory_usr\nMSKDSP_PATH|preflight|failed\nMSKDSP_PATH|rollback|unchanged\nMSKDSP_PATH|result|failed\n");
        assert!(!result.applied);
        assert!(result
            .message
            .contains("目录 /usr 的所有者、权限或访问控制不满足可信目录要求"));
        assert!(result.steps[0].message.contains("目录 /usr"));
        assert_eq!(result.steps[0].state, "failed");
        assert!(result.steps[1..]
            .iter()
            .all(|step| step.state == "pending" && step.message.contains("未执行")));
    }

    // 未知诊断及任意远程输出不能进入页面或掩盖执行状态不确定性。
    #[test]
    fn interrupted_or_missing_output_stays_unknown_without_leaking_details() {
        let result = parse_result(None, "MSKDSP_PATH|detail|fixture-secret\nMSKDSP_PATH|preflight|failed\nMSKDSP_PATH|result|failed\n");
        assert!(result.steps[1..].iter().all(|step| step.state == "unknown"));
        assert!(!serde_json::to_string(&result)
            .unwrap()
            .contains("fixture-secret"));
        assert!(unavailable("等待结果超时")
            .steps
            .iter()
            .all(|step| step.state == "unknown"));
        let missing = parse_result(Some(1), "");
        assert!(missing.steps.iter().all(|step| step.state == "unknown"));
    }

    // 即使尾部伪装完整成功，前置目录诊断也不能被覆盖。
    #[test]
    fn directory_diagnostic_cannot_be_overridden_by_success_markers() {
        let complete = PHASES
            .iter()
            .map(|(id, _, _)| format!("MSKDSP_PATH|{id}|success\n"))
            .collect::<String>();
        assert!(!parse_result(Some(0), &format!("MSKDSP_PATH|detail|root_group_untrusted\n{complete}MSKDSP_PATH|result|success\n")).applied);
    }

    // 代理范围冲突和查询失败必须显示固定中文原因，且不能被成功标记覆盖。
    #[test]
    fn proxy_arp_diagnostics_are_visible_and_block_success() {
        let stages = PHASES
            .iter()
            .map(|(id, _, _)| format!("MSKDSP_PATH|{id}|success\n"))
            .collect::<String>();
        for (code, reason) in [
            ("proxy_arp_conflict", "代理 ARP 范围冲突"),
            ("proxy_arp_query", "无法读取固定维护目标的代理 ARP 状态"),
        ] {
            let failed = parse_result(Some(1), &format!("MSKDSP_PATH|detail|{code}\nMSKDSP_PATH|preflight|failed\nMSKDSP_PATH|result|failed\n"));
            assert!(failed.steps[0].message.contains(reason));
            let spoofed = parse_result(
                Some(0),
                &format!("MSKDSP_PATH|detail|{code}\n{stages}MSKDSP_PATH|result|success\n"),
            );
            assert!(!spoofed.applied);
        }
    }
}
