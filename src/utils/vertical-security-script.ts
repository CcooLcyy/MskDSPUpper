import { save } from '@tauri-apps/plugin-dialog';
import { api } from '../adapters';
import type {
  LowerUpdateRemoteTarget,
  LowerUpdateSshAuth,
  VerticalSecurityDeployResult,
  VerticalSecurityStatusRequest,
  VerticalSecurityStatusResult,
} from '../adapters';

export type VerticalSecurityScriptValues = {
  device: string;
  localRtuAddress: string;
  localSecurityAddress: string;
  localGatewayAddress: string;
  remoteRtuAddress: string;
  remoteSecurityAddress: string;
  remoteGatewayAddress: string;
};

const DEFAULT_SCRIPT_FILE_NAME = 'mskdsp-vertical-security.sh';

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function requireScriptValue(name: string, value: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${name}不能为空`);
  }
  if (/\r|\n/.test(normalized)) {
    throw new Error(`${name}不能包含换行`);
  }
  return normalized;
}

export function isValidIpv4Address(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }

  const normalized = value.trim();
  const octets = normalized.split('.');
  return octets.length === 4 && octets.every((octet) => {
    if (!/^\d{1,3}$/.test(octet) || (octet.length > 1 && octet.startsWith('0'))) {
      return false;
    }
    const number = Number(octet);
    return number >= 0 && number <= 255;
  });
}

function requireIpv4Address(name: string, value: string): string {
  const normalized = requireScriptValue(name, value);
  if (!isValidIpv4Address(normalized)) {
    throw new Error(`${name}必须是合法 IPv4 地址`);
  }
  return normalized;
}

export function buildVerticalSecurityScript(values: VerticalSecurityScriptValues): string {
  const device = requireScriptValue('目标设备', values.device);
  const localRtuAddress = requireIpv4Address('本地 RTU 地址', values.localRtuAddress);
  const localSecurityAddress = requireIpv4Address('本地纵密地址', values.localSecurityAddress);
  const localGatewayAddress = requireIpv4Address('本地网关地址', values.localGatewayAddress);
  const remoteRtuAddress = requireIpv4Address('远程 RTU 地址', values.remoteRtuAddress);
  const remoteSecurityAddress = requireIpv4Address('远程纵密地址', values.remoteSecurityAddress);
  const remoteGatewayAddress = requireIpv4Address('远程网关地址', values.remoteGatewayAddress);

  return `#!/usr/bin/env bash
set -Eeuo pipefail

# MskDSP 纵密业务网络配置脚本
# 维护访问通路由纵密访问页面独立配置及恢复，本脚本不管理维护地址或规则。

readonly TARGET_DEVICE=${shellQuote(device)}
readonly LOCAL_RTU_ADDRESS=${shellQuote(localRtuAddress)}
readonly LOCAL_SECURITY_ADDRESS=${shellQuote(localSecurityAddress)}
readonly LOCAL_GATEWAY_ADDRESS=${shellQuote(localGatewayAddress)}
readonly REMOTE_RTU_ADDRESS=${shellQuote(remoteRtuAddress)}
readonly REMOTE_SECURITY_ADDRESS=${shellQuote(remoteSecurityAddress)}
readonly REMOTE_GATEWAY_ADDRESS=${shellQuote(remoteGatewayAddress)}
readonly CONFIG_DIR='/etc/mskdsp'
readonly CONFIG_FILE="\${CONFIG_DIR}/vertical-security.conf"
readonly PENDING_NAT_FILE="\${CONFIG_DIR}/vertical-security-nat.pending"
readonly STATUS_DIR='/run/mskdsp-vertical-security'
readonly STATUS_LOG="\${STATUS_DIR}/steps.log"
readonly STATUS_CURRENT="\${STATUS_DIR}/current"

WATCH_PPP=0
PPP_POLL_SECONDS=5
if [[ "$#" -gt 1 || ( "$#" -eq 1 && "\${1:-}" != '--watch-ppp' ) ]]; then
  echo '参数无效：仅支持 --watch-ppp' >&2
  exit 2
fi
if [[ "\${1:-}" == '--watch-ppp' ]]; then
  WATCH_PPP=1
  PPP_POLL_SECONDS=1
fi
CONNTRACK_TIMEOUT_PENDING_RESTORE=0
CONNTRACK_RESTORE_AT_CS=0

write_step_status() {
  local status="$1"
  local message="$2"
  local timestamp
  timestamp="$(date +%s)"

  install -d -m 0755 "\${STATUS_DIR}"
  printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "\${timestamp}" "\${CURRENT_STEP_ID}" "\${CURRENT_STEP_NAME}" "\${status}" "\${message}" >> "\${STATUS_LOG}"
  printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "\${timestamp}" "\${CURRENT_STEP_ID}" "\${CURRENT_STEP_NAME}" "\${status}" "\${message}" > "\${STATUS_CURRENT}.tmp"
  mv -f "\${STATUS_CURRENT}.tmp" "\${STATUS_CURRENT}"
}

begin_step() {
  CURRENT_STEP_ID="$1"
  CURRENT_STEP_NAME="$2"
  write_step_status 'running' "$3"
}

complete_step() {
  write_step_status 'success' "$1"
}

handle_step_error() {
  local exit_code="$?"
  trap - ERR
  write_step_status 'failed' "执行失败，退出码：\${exit_code}" || true
  exit "\${exit_code}"
}

restore_conntrack_timeout() {
  if [[ "\${CONNTRACK_TIMEOUT_PENDING_RESTORE}" == '1' ]]; then
    if sysctl -w net.netfilter.nf_conntrack_generic_timeout=600; then
      CONNTRACK_TIMEOUT_PENDING_RESTORE=0
    else
      echo '恢复连接跟踪超时为 600 秒失败' >&2
      return 1
    fi
  fi
}

for required_command in sysctl ip iptables install awk date; do
  command -v "\${required_command}" >/dev/null 2>&1 || {
    echo "缺少必要命令：\${required_command}" >&2
    exit 1
  }
done
install -d -m 0755 "\${STATUS_DIR}"
: > "\${STATUS_LOG}"
CURRENT_STEP_ID='precheck'
CURRENT_STEP_NAME='系统预检查'
trap handle_step_error ERR
trap restore_conntrack_timeout EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
begin_step 'precheck' '系统预检查' '检查必要命令和网络接口'
ip link show dev eth0.108 >/dev/null 2>&1
ip link show dev eth0.107 >/dev/null 2>&1
complete_step '必要命令和网络接口检查完成'

PREVIOUS_PPP0_ADDRESS=''
PREVIOUS_LOCAL_SECURITY_ADDRESS=''
PREVIOUS_REMOTE_SECURITY_ADDRESS=''
if [[ -r "\${CONFIG_FILE}" ]]; then
  PREVIOUS_PPP0_ADDRESS="$(awk -F= '$1 == "PPP0_ADDRESS" { print $2; exit }' "\${CONFIG_FILE}")"
  PREVIOUS_LOCAL_SECURITY_ADDRESS="$(awk -F= '$1 == "LOCAL_SECURITY_ADDRESS" { print $2; exit }' "\${CONFIG_FILE}")"
  PREVIOUS_REMOTE_SECURITY_ADDRESS="$(awk -F= '$1 == "REMOTE_SECURITY_ADDRESS" { print $2; exit }' "\${CONFIG_FILE}")"
fi

# 业务链路同样需要共享的 IPv4 转发；不修改独立维护通路的接口参数。
begin_step 'forwarding' '业务 IPv4 转发' '启用业务链路所需的共享 IPv4 转发'
sysctl -w net.ipv4.ip_forward=1
complete_step '业务 IPv4 转发已启用'

# 107 口：使用本地网关地址访问本地纵密。
begin_step 'local_security' '107 本地纵密链路' '配置本地网关地址和本地纵密路由'
ip addr replace "\${LOCAL_GATEWAY_ADDRESS}/32" dev eth0.107
ip route replace "\${LOCAL_SECURITY_ADDRESS}/32" dev eth0.107 scope link src "\${LOCAL_GATEWAY_ADDRESS}"
complete_step '107 本地纵密链路配置完成'

# 107 转发专用出口由纵密功能维护；普通外网出口不管理这里的规则。
# PPP 断开后内核会移除依附于 ppp0 的路由，不可达默认路由继续阻止回落到普通出口。
begin_step 'ppp_policy' '107 PPP 分流' '配置 107 专用 PPP 路由及断线隔离'
existing_ppp_rule="$(ip -4 rule show pref 19900 | awk '{$1=$1; print}')"
if [[ -n "\${existing_ppp_rule}" && "\${existing_ppp_rule}" != '19900: from all iif eth0.107 lookup 18685' ]]; then
  echo '107 PPP 策略优先级已被其他配置占用，停止应用' >&2
  exit 1
fi
ip route replace unreachable default table 18685 metric 32760
if [[ -z "\${existing_ppp_rule}" ]]; then
  ip -4 rule add pref 19900 iif eth0.107 lookup 18685
fi
# Docker 可能将 FORWARD 默认策略设为拒绝，仅放行本功能的双向密文接口组合。
for direction in 'eth0.107 ppp0' 'ppp0 eth0.107'; do
  read -r input_interface output_interface <<< "\${direction}"
  if iptables -C FORWARD -i "\${input_interface}" -o "\${output_interface}" -j ACCEPT 2>/dev/null; then
    :
  else
    check_status="$?"
    if [[ "\${check_status}" != '1' ]]; then
      echo '检查纵密转发规则失败，停止应用' >&2
      exit "\${check_status}"
    fi
    iptables -I FORWARD 1 -i "\${input_interface}" -o "\${output_interface}" -j ACCEPT
  fi
done
complete_step '107 PPP 分流已配置，PPP 未就绪时不会转入普通外网'

# 108 口：使用本地 RTU 地址经固定网关访问远程 RTU。
begin_step 'local_rtu' '108 本地 RTU 链路' '配置本地 RTU 地址和远程 RTU 路由'
ip addr replace "\${LOCAL_RTU_ADDRESS}/32" dev eth0.108
ip route replace "\${REMOTE_RTU_ADDRESS}/32" via 192.168.8.220 dev eth0.108 src "\${LOCAL_RTU_ADDRESS}" onlink
complete_step '108 本地 RTU 链路配置完成'

# 从同一条地址记录读取接口编号和 IPv4，避免把旧地址与刚重建的接口拼在一起。
read_ppp0_snapshot() {
  local details link device family address
  next_link_key=''
  next_address=''
  details="$(ip -4 -o addr show dev ppp0 2>/dev/null)" || return 0
  read -r link device family address _ <<< "\${details}"
  if [[ "$link" =~ ^[0-9]+:$ && "$device" == 'ppp0' && "$family" == 'inet' && -n "$address" ]]; then
    next_link_key="\${link%:}"
    next_address="\${address%%/*}"
  fi
}

# 首次应用等待 PPP；服务模式完成后继续观察重拨。
wait_for_ppp0_ipv4() {
  write_step_status 'waiting' '等待 ppp0 IPv4 地址'

  while true; do
    read_ppp0_snapshot
    if [[ -n "\${next_address}" ]]; then
      PPP0_ADDRESS="\${next_address}"
      PPP0_LINK_KEY="\${next_link_key}"
      return 0
    fi
    sleep "\${PPP_POLL_SECONDS}"
  done
}

# 目标设备可能未启用 comment match，按本功能的完整地址组合清理规则。
remove_nat_rule() {
  local check_status
  while true; do
    if iptables -t nat -C "$@" 2>/dev/null; then
      iptables -t nat -D "$@"
    else
      check_status="$?"
      if [[ "\${check_status}" != '1' ]]; then
        echo "检查业务 NAT 规则失败，退出码：\${check_status}" >&2
        return "\${check_status}"
      fi
      return 0
    fi
  done
}

remove_managed_dnat_rule() {
  local public_address="$1"
  local private_address="$2"
  [[ -n "\${public_address}" && -n "\${private_address}" ]] || return 0

  remove_nat_rule PREROUTING -i ppp0 -d "\${public_address}" -j DNAT --to-destination "\${private_address}"
}

remove_managed_snat_rule() {
  local public_address="$1"
  local private_address="$2"
  local remote_address="$3"
  [[ -n "\${public_address}" && -n "\${private_address}" && -n "\${remote_address}" ]] || return 0

  remove_nat_rule POSTROUTING -o ppp0 -s "\${private_address}/32" -d "\${remote_address}/32" -j SNAT --to-source "\${public_address}"
  # 兼容此前现场验证添加的协议 253 限定规则，不影响其他地址或接口。
  remove_nat_rule POSTROUTING -o ppp0 -p 253 -s "\${private_address}/32" -d "\${remote_address}/32" -j SNAT --to-source "\${public_address}"
}

recover_pending_nat() {
  if [[ -r "\${PENDING_NAT_FILE}" ]]; then
    local pending_public pending_private pending_remote
    pending_public="$(awk -F= '$1 == "PPP0_ADDRESS" { print $2; exit }' "\${PENDING_NAT_FILE}")"
    pending_private="$(awk -F= '$1 == "LOCAL_SECURITY_ADDRESS" { print $2; exit }' "\${PENDING_NAT_FILE}")"
    pending_remote="$(awk -F= '$1 == "REMOTE_SECURITY_ADDRESS" { print $2; exit }' "\${PENDING_NAT_FILE}")"
    if [[ -z "\${pending_public}" || -z "\${pending_private}" || -z "\${pending_remote}" ]]; then
      echo '待恢复 NAT 记录缺少必要地址，停止配置' >&2
      return 1
    fi
    echo "清理上次未完成的业务 NAT，PPP 地址：\${pending_public}"
    remove_managed_dnat_rule "\${pending_public}" "\${pending_private}"
    remove_managed_snat_rule "\${pending_public}" "\${pending_private}" "\${pending_remote}"
    rm -f -- "\${PENDING_NAT_FILE}"
  fi
}

record_pending_nat() {
  install -d -m 0755 "\${CONFIG_DIR}"
  cat > "\${PENDING_NAT_FILE}.tmp" <<EOF
PPP0_ADDRESS=\${PPP0_ADDRESS}
LOCAL_SECURITY_ADDRESS=\${LOCAL_SECURITY_ADDRESS}
REMOTE_SECURITY_ADDRESS=\${REMOTE_SECURITY_ADDRESS}
EOF
  chmod 0600 "\${PENDING_NAT_FILE}.tmp"
  mv -f "\${PENDING_NAT_FILE}.tmp" "\${PENDING_NAT_FILE}"
}

apply_ppp_business_network() {
  begin_step 'remote_security_route' '远程纵密路由' '配置远程纵密经 ppp0 的路由'
  ip route replace "\${REMOTE_SECURITY_ADDRESS}/32" dev ppp0
  ip route replace default dev ppp0 table 18685 metric 10
  complete_step '远程纵密路由配置完成'

  begin_step 'dnat' 'DNAT 规则' '清理旧规则并插入 ppp0 入站 DNAT'
  # 路由就绪后再清理，避免重拨中路由更新失败时丢失上轮仍有效的 NAT 和恢复记录。
  recover_pending_nat
  record_pending_nat
  remove_managed_dnat_rule "\${PREVIOUS_PPP0_ADDRESS}" "\${PREVIOUS_LOCAL_SECURITY_ADDRESS}"
  remove_managed_dnat_rule "\${PPP0_ADDRESS}" "\${LOCAL_SECURITY_ADDRESS}"
  iptables -t nat -I PREROUTING 1 -i ppp0 -d "\${PPP0_ADDRESS}" -j DNAT --to-destination "\${LOCAL_SECURITY_ADDRESS}"
  complete_step 'DNAT 规则配置完成'

  begin_step 'snat' 'SNAT 规则' '配置本地纵密到远程纵密的 ppp0 出站源地址转换'
  remove_managed_snat_rule "\${PREVIOUS_PPP0_ADDRESS}" "\${PREVIOUS_LOCAL_SECURITY_ADDRESS}" "\${PREVIOUS_REMOTE_SECURITY_ADDRESS}"
  remove_managed_snat_rule "\${PPP0_ADDRESS}" "\${LOCAL_SECURITY_ADDRESS}" "\${REMOTE_SECURITY_ADDRESS}"
  iptables -t nat -A POSTROUTING -o ppp0 -s "\${LOCAL_SECURITY_ADDRESS}/32" -d "\${REMOTE_SECURITY_ADDRESS}/32" -j SNAT --to-source "\${PPP0_ADDRESS}"
  complete_step "SNAT 规则配置完成，当前 PPP 地址：\${PPP0_ADDRESS}，不限制协议和端口"
}

# Linux 启动时长精确到百分之一秒，避免设备校时或命令耗时改变恢复窗口。
read_uptime_cs() {
  local seconds hundredths
  IFS='. ' read -r seconds hundredths _ < '/proc/uptime'
  UPTIME_CS=$((10#$seconds * 100 + 10#$hundredths))
}

start_ppp_update() {
  apply_ppp_business_network
  begin_step 'conntrack' '连接跟踪超时' '设置 3 秒并在 30 秒后恢复 600 秒'
  CONNTRACK_TIMEOUT_PENDING_RESTORE=1
  sysctl -w net.netfilter.nf_conntrack_generic_timeout=3
  if [[ "\${WATCH_PPP}" == '1' ]]; then
    read_uptime_cs
    CONNTRACK_RESTORE_AT_CS=$((UPTIME_CS + 3000))
  fi
}

# 保存表单字段和本次 PPP 地址；后续重拨按这些地址精确替换旧业务规则。
save_configuration() {
  begin_step 'save_config' '配置保存' '写入纵密配置文件'
  install -d -m 0755 "\${CONFIG_DIR}"
  cat > "\${CONFIG_FILE}.tmp" <<EOF
TARGET_DEVICE=\${TARGET_DEVICE}
LOCAL_RTU_ADDRESS=\${LOCAL_RTU_ADDRESS}
LOCAL_SECURITY_ADDRESS=\${LOCAL_SECURITY_ADDRESS}
LOCAL_GATEWAY_ADDRESS=\${LOCAL_GATEWAY_ADDRESS}
REMOTE_RTU_ADDRESS=\${REMOTE_RTU_ADDRESS}
REMOTE_SECURITY_ADDRESS=\${REMOTE_SECURITY_ADDRESS}
REMOTE_GATEWAY_ADDRESS=\${REMOTE_GATEWAY_ADDRESS}
PPP0_ADDRESS=\${PPP0_ADDRESS}
EOF
  chmod 0600 "\${CONFIG_FILE}.tmp"
  mv -f "\${CONFIG_FILE}.tmp" "\${CONFIG_FILE}"
  rm -f -- "\${PENDING_NAT_FILE}"
  PREVIOUS_PPP0_ADDRESS="\${PPP0_ADDRESS}"
  PREVIOUS_LOCAL_SECURITY_ADDRESS="\${LOCAL_SECURITY_ADDRESS}"
  PREVIOUS_REMOTE_SECURITY_ADDRESS="\${REMOTE_SECURITY_ADDRESS}"
  complete_step '纵密配置文件保存完成'
}

finish_ppp_update() {
  # 窗口内掉线会将进度切到等待 PPP，恢复结果仍应记在连接跟踪步骤。
  if [[ "\${CURRENT_STEP_ID}" != 'conntrack' ]]; then
    begin_step 'conntrack' '连接跟踪超时' '恢复连接跟踪超时为 600 秒'
  fi
  restore_conntrack_timeout
  complete_step '连接跟踪超时已恢复为 600 秒'
  save_configuration
}

report_ppp_wait() {
  begin_step 'ppp0_wait' 'PPP 链路' 'PPP 链路断开，等待重新取得 IPv4 地址'
  write_step_status 'waiting' 'PPP 链路断开，保留现有业务规则并等待恢复'
}

begin_step 'ppp0_wait' 'PPP 链路' '等待 ppp0 获取 IPv4 地址'
wait_for_ppp0_ipv4
complete_step '已获取 ppp0 IPv4 地址'
start_ppp_update
if [[ "\${WATCH_PPP}" == '0' ]]; then
  sleep 30
  finish_ppp_update
  echo "纵密业务网络配置已完成，目标设备：\${TARGET_DEVICE}"
  exit 0
fi

echo '已启用 PPP 重拨监控，每秒观察地址和接口，变化后立即更新业务路由与双向 NAT'
PPP0_WAS_DOWN=0
while true; do
  sleep "\${PPP_POLL_SECONDS}"
  read_ppp0_snapshot
  if [[ -z "\${next_address}" || -z "\${next_link_key}" ]]; then
    if [[ "\${PPP0_WAS_DOWN}" == '0' ]]; then
      report_ppp_wait
      echo 'PPP 链路断开，等待恢复'
    fi
    PPP0_WAS_DOWN=1
  elif [[ "\${PPP0_WAS_DOWN}" == '1' || "\${next_address}" != "\${PPP0_ADDRESS}" || "\${next_link_key}" != "\${PPP0_LINK_KEY}" ]]; then
    begin_step 'ppp0_wait' 'PPP 链路' 'PPP 链路已恢复或地址发生变化，更新业务规则'
    PPP0_ADDRESS="\${next_address}"
    PPP0_LINK_KEY="\${next_link_key}"
    complete_step "已获取 ppp0 IPv4 地址：\${PPP0_ADDRESS}"
    start_ppp_update
    PPP0_WAS_DOWN=0
    echo "PPP 业务规则已更新，当前地址：\${PPP0_ADDRESS}"
  fi

  # 先处理本轮变化以顺延截止时间。断线等待期间也要按时恢复系统参数。
  if [[ "\${CONNTRACK_TIMEOUT_PENDING_RESTORE}" == '1' ]]; then
    read_uptime_cs
    if (( UPTIME_CS >= CONNTRACK_RESTORE_AT_CS )); then
      finish_ppp_update
      if [[ "\${PPP0_WAS_DOWN}" == '1' ]]; then
        report_ppp_wait
      fi
    fi
  fi
done
`;
}

export async function saveVerticalSecurityScript(
  values: VerticalSecurityScriptValues,
): Promise<string | null> {
  const content = buildVerticalSecurityScript(values);
  const isTauriRuntime = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

  if (!isTauriRuntime) {
    return api.saveVerticalSecurityScript(DEFAULT_SCRIPT_FILE_NAME, content);
  }

  const selectedPath = await save({
    title: '生成纵密配置脚本',
    defaultPath: DEFAULT_SCRIPT_FILE_NAME,
    filters: [{ name: 'Shell 脚本', extensions: ['sh'] }],
  });

  if (!selectedPath) {
    return null;
  }

  return api.saveVerticalSecurityScript(selectedPath, content);
}

export async function deployVerticalSecurityScript(
  values: VerticalSecurityScriptValues,
  connection: {
    uploadAccount: string;
    installDir: string;
    auth: LowerUpdateSshAuth;
    sudoPassword: string;
    remoteTarget?: LowerUpdateRemoteTarget;
    managerAddr?: string;
  },
): Promise<VerticalSecurityDeployResult> {
  const content = buildVerticalSecurityScript(values);
  return api.deployVerticalSecurityScript({
    script_content: content,
    ...(connection.remoteTarget ? { remote_target: connection.remoteTarget } : {}),
    ...(connection.managerAddr ? { manager_addr: connection.managerAddr } : {}),
    upload_account: connection.uploadAccount,
    install_dir: connection.installDir,
    auth: connection.auth,
    sudo_password: connection.sudoPassword,
  });
}

export async function getVerticalSecurityStatus(
  connection: VerticalSecurityStatusRequest,
): Promise<VerticalSecurityStatusResult> {
  return api.getVerticalSecurityStatus(connection);
}
