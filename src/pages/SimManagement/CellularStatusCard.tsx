import { Alert, Card, Descriptions, Space, Tag, Typography } from 'antd';
import type { CellularStatus } from './api';

const phases = [
  '未知', '拨号已禁用', '等待模组', '检查 SIM 卡', '网络注册中',
  '拨号中', '等待 PPP 取址', 'PPP 在线', '等待重试', '拨号故障',
];
const modes = ['未识别', '5G SA', '5G NSA', '4G LTE', '其他制式'];
const peers = ['未检测（未配置目标）', '未检测', 'TCP 可达', 'TCP 不可达'];

export default function CellularStatusCard({ status }: { status: CellularStatus }) {
  const online = status.phase === 7;
  const phaseColor = online ? 'success' : status.phase === 9 ? 'error' : status.phase === 1 ? 'default' : 'processing';
  const disabled = status.phase === 1;
  const unchecked = disabled ? '未检查' : '未识别';
  return <Card title="蜂窝拨号状态" size="small">
    <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} items={[
      { key: 'phase', label: '拨号阶段', children: <Tag color={phaseColor}>{phases[status.phase] ?? '未知'}</Tag> },
      { key: 'modem', label: '蜂窝模组', children: status.modem_present ? '已识别' : unchecked },
      { key: 'sim', label: 'SIM 卡', children: status.sim_ready ? '已就绪' : disabled ? '未检查' : '未就绪' },
      { key: 'registered', label: '网络注册', children: status.registered ? '已注册' : disabled ? '未检查' : '未注册' },
      { key: 'operator', label: '运营商', children: status.operator_name || '—' },
      { key: 'rssi', label: '信号强度', children: status.rssi_dbm === null ? '—' : `${status.rssi_dbm} dBm` },
      { key: 'requested', label: '尝试制式', children: modes[status.requested_mode] ?? '未识别' },
      { key: 'serving', label: '实际驻网制式', children: modes[status.serving_mode] ?? '未识别' },
      { key: 'attempt', label: '尝试次数', children: status.attempt },
      { key: 'apn', label: '实际 APN', children: status.effective_apn || '—' },
      { key: 'ipv4', label: `${status.interface_name || 'ppp0'} IPv4`, children: status.ipv4 || '未取址' },
      { key: 'peer', label: '专网探测', children: peers[status.peer_status] ?? '未检测' },
    ]} />
    <Space orientation="vertical" style={{ width: '100%' }}>
      {status.detail && <Typography.Text type="secondary">{status.detail}</Typography.Text>}
      {!online && status.fallback_reason && <Alert type="warning" showIcon title="制式回落" description={status.fallback_reason} />}
      {!online && status.last_error && <Alert type="error" showIcon title="最近一次拨号错误" description={<Space orientation="vertical" size={2}>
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
