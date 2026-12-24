import { Alert, Card, Descriptions, Space, Tag, Typography } from 'antd';
import type { CellularStatus } from './api';

const phases = [
  '未知', '拨号已禁用', '等待模组', '检查 SIM 卡', '网络注册中',
  '拨号中', '等待 PPP 取址', 'PPP 在线', '等待重试', '拨号故障',
];
const modes = ['未识别', '5G SA', '5G NSA', '4G LTE', '其他制式'];
const peers = ['未检测（未配置目标）', '未检测', 'TCP 可达', 'TCP 不可达'];

const phase = { disabled: 1, waitingDevice: 2, checkingSim: 3, online: 7, retryWait: 8, error: 9 } as const;
const simErrors = new Map([
  ['10', '未检测到 SIM 卡'], ['14', 'SIM 卡忙'], ['13', 'SIM 卡故障'], ['15', 'SIM 卡错误'],
  ['11', '需要 PIN 码'], ['12', '需要 PUK 码'], ['16', 'SIM 卡密码错误'], ['17', '需要 PIN2 码'], ['18', '需要 PUK2 码'],
  ['SIM_PIN', '需要 PIN 码'], ['SIM_PUK', '需要 PUK 码'], ['SIM_PIN2', '需要 PIN2 码'], ['SIM_PUK2', '需要 PUK2 码'],
  ['SIM_NOT_READY', '未就绪'], ['SIM_STATE_CONFLICT', 'SIM 卡状态不一致'], ['SIM_STATUS_UNKNOWN', '状态未知'],
  ['AT_TIMEOUT', 'AT 通信超时'], ['AT_IO_ERROR', 'AT 通信错误'], ['AT_RESPONSE_TOO_LONG', 'AT 通信错误'],
  ['AT_PORT_CLOSED', '未检查'], ['AT_PORT_BUSY', '未检查'], ['AT_RECOVERY_UNSAFE', '未检查'],
]);

function describeSimAndRegistration(status: CellularStatus, failed: boolean) {
  if (status.phase === phase.online) {
    return {
      sim: status.sim_ready ? '已就绪（拨号前快照）' : '未知（拨号前快照）',
      registration: status.registered ? '已注册（拨号前快照）' : '未知（拨号前快照）',
    };
  }

  // 仅在本轮故障或等待重试期间使用失败阶段。旧版下位机在断链后还可能保留拨号前的布尔值。
  const stage = failed ? status.last_error_phase : status.phase;
  if (stage <= phase.waitingDevice || stage === phase.online) {
    return { sim: '未检查', registration: '未检查' };
  }
  if (stage === phase.checkingSim) {
    return {
      sim: failed ? simErrors.get(status.last_error_code) ?? '状态未知' : '检查中',
      registration: '未检查',
    };
  }
  return {
    sim: status.sim_ready ? '本轮已就绪' : '状态未知',
    registration: status.registered ? '已注册' : '未注册',
  };
}

export default function CellularStatusCard({ status }: { status: CellularStatus }) {
  const online = status.phase === phase.online;
  const disabled = status.phase === phase.disabled;
  const failed = status.phase === phase.retryWait || status.phase === phase.error;
  const { sim, registration } = describeSimAndRegistration(status, failed);
  const phaseColor = online ? 'success' : status.phase === phase.error ? 'error' : disabled ? 'default' : 'processing';
  const unchecked = disabled ? '未检查' : '未识别';
  return <Card title="蜂窝拨号状态" size="small">
    <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} items={[
      { key: 'phase', label: '拨号阶段', children: <Tag color={phaseColor}>{phases[status.phase] ?? '未知'}</Tag> },
      { key: 'modem', label: '蜂窝模组', children: status.modem_present ? '已识别' : unchecked },
      { key: 'sim', label: 'SIM 卡', children: sim },
      { key: 'registered', label: '网络注册', children: registration },
      { key: 'operator', label: '运营商', children: status.operator_name || '—' },
      { key: 'rssi', label: '信号强度', children: status.rssi_dbm === null ? '—' : `${status.rssi_dbm} dBm` },
      { key: 'requested', label: '尝试制式', children: modes[status.requested_mode] ?? '未识别' },
      { key: 'serving', label: '实际驻网制式', children: modes[status.serving_mode] ?? '未识别' },
      { key: 'attempt', label: '尝试次数', children: status.attempt },
      { key: 'apn', label: '实际 APN', children: status.effective_apn || '—' },
      { key: 'ipv4', label: `${status.interface_name || 'ppp0'} IPv4`, children: status.ipv4 || '未取址' },
      { key: 'peer', label: '专网探测', children: peers[status.peer_status] ?? '未检测' },
    ]} />
    <Space orientation="vertical" size={12} style={{ width: '100%' }}>
      {status.detail && <Typography.Text type="secondary">{status.detail}</Typography.Text>}
      {!online && status.fallback_reason && <Alert type="warning" showIcon title="制式回落" description={status.fallback_reason} />}
      {!online && status.last_error && <Alert type={failed ? 'error' : 'info'} showIcon
        title={failed ? '最近一次拨号错误' : '上次尝试的拨号错误'} description={<Space orientation="vertical" size={4}>
        <span>{status.last_error}</span>
        <Space size={12} wrap>
          {status.last_error_code && <span>错误码 {status.last_error_code}</span>}
          {status.last_error_phase > 0 && <span>失败阶段 {phases[status.last_error_phase] ?? '未知'}</span>}
          {status.last_error_unix_ms > 0 && <span>{new Date(status.last_error_unix_ms).toLocaleString()}</span>}
        </Space>
      </Space>} />}
    </Space>
  </Card>;
}
