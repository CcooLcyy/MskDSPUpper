import { useEffect, useMemo, useState, type RefCallback } from 'react';
import { Alert, Button, Collapse, Descriptions, Dropdown, Popconfirm, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { DeleteOutlined, EditOutlined, EllipsisOutlined, PauseCircleOutlined, PlayCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import type { AvcGroupInfo, AvcMemberConfig, AvcSignalSpec, DcPointUpdate } from '../../adapters';
import CapabilityGate from '../../offline/ui/CapabilityGate';
import { resolveAgcDecimalText } from '../../utils/agc-decimal';
import { readRuntimeNumericText, runtimePointState, selectAgcOverviewUpdates } from '../../utils/agc-runtime-overview';
import { formatDecimalDisplay } from '../../utils/realtime-value';
import type { SetpointOperation } from '../../utils/agvc-setpoint';
import AgvcSetpointButton from './AgvcSetpointButton';
import AvcLocalVoltagePolicyPanel from './AvcLocalVoltagePolicyPanel';
import ControlRemoteOperationButton from './ControlRemoteOperationButton';
import ControlRuntimeStatus from './ControlRuntimeStatus';
import './agc-runtime-overview.css';

export interface AvcRuntimeOverviewProps {
  group: AvcGroupInfo;
  windowMembers: AvcMemberConfig[];
  observeMember?: RefCallback<HTMLSpanElement>;
  updates: Record<string, DcPointUpdate>;
  publishedUpdates: Record<string, DcPointUpdate>;
  observedTags: string[];
  maxAgeMs: number;
  error: string | null;
  loading: boolean;
  operation: 'start' | 'stop' | 'delete' | 'remote-operation' | 'setpoint' | null;
  setpointOperation: SetpointOperation;
  groupBusy: boolean;
  functionEnabled: boolean;
  remoteEnabled: boolean | null;
  remoteOperationDisabled: boolean;
  pendingRouteError: boolean;
  editDisabled: boolean;
  renameDisabled: boolean;
  startDisabled: boolean;
  stopDisabled: boolean;
  allocationLabel: string;
  onEdit: () => void;
  onRename: () => void;
  onDelete: () => void;
  onStart: () => void;
  onStop: () => void;
  onRefresh: () => void;
  onRemoteOperation: (enabled: boolean) => void;
}

const { Text, Title } = Typography;
const groupStateLabels: Record<number, string> = { 1: '已停止', 2: '运行中', 3: '待删除' };
const qualityLabels: Record<number, string> = { 0: '未指定', 1: '有效', 2: '无效', 3: '不确定' };
const controlModeLabels: Record<number, string> = { 0: '事件触发（兼容）', 1: '事件触发', 2: '周期分配' };
const defaultPointKinds = { commandEcho: 5, voltage: 6, qTarget: 7, qMeasurement: 8, qError: 9, voltageError: 10 };

const formatPointTime = (point: DcPointUpdate | undefined) => point && point.ts_ms > 0 && Number.isFinite(new Date(point.ts_ms).getTime())
  ? new Date(point.ts_ms).toLocaleString('zh-CN', { hour12: false }) : '未知';

const formatPointValue = (point: DcPointUpdate | undefined): string => {
  const value = readRuntimeNumericText(point);
  return value === null ? '—' : formatDecimalDisplay(value);
};

function PointDetails({ label, signal, point }: { label: string; signal: AvcSignalSpec | null | undefined; point: DcPointUpdate | undefined }) {
  const scale = signal && resolveAgcDecimalText(signal, 'scale', 'scale_decimal', '1');
  const offset = signal && resolveAgcDecimalText(signal, 'offset', 'offset_decimal');
  const quality = point ? qualityLabels[point.quality] ?? '未知' : '未知';
  return <Descriptions size="small" column={1} title={label}>
    <Descriptions.Item label="本地点名">{signal?.tag || '未配置'}</Descriptions.Item>
    <Descriptions.Item label="配置单位 / 缩放 / 偏移">{signal ? `${signal.unit || '未知'} / ${scale} / ${offset}` : '—'}</Descriptions.Item>
    <Descriptions.Item label="点值时间">{formatPointTime(point)}</Descriptions.Item>
    <Descriptions.Item label="质量">{quality}{point?.quality_flags ? `（标志 ${point.quality_flags}）` : ''}</Descriptions.Item>
  </Descriptions>;
}

export default function AvcRuntimeOverview(props: AvcRuntimeOverviewProps) {
  const { group, maxAgeMs, remoteEnabled, operation, publishedUpdates } = props;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) setNowMs(Date.now()); }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const defaultTags = useMemo(() => new Map(group.default_points.map(point => [point.kind, point.tag.trim()])), [group]);
  const config = group.config;
  if (!config) return null;
  const running = group.state === 2;
  const remote = remoteEnabled === true;
  const voltageMode = !!config.voltage_cmd;
  const remoteVoltage = remote && voltageMode;
  const commandSignal = config.voltage_cmd ?? config.q_total_cmd?.signal;
  const commandModeLabel = voltageMode ? '目标电压模式' : config.q_total_cmd ? '总无功模式' : '未配置命令';
  const controlModeLabel = controlModeLabels[config.control_mode] ?? controlModeLabels[0];

  const publishedTags = [
    ...defaultTags.values(),
    ...props.windowMembers.filter(member => member.controllable).map(member => member.q_set?.signal?.tag.trim() ?? ''),
  ];
  const runtimeUpdates = selectAgcOverviewUpdates(props.updates, publishedUpdates, publishedTags);
  const suppressedTags = new Set<string | undefined>();
  if (!remote) {
    suppressedTags.add(defaultTags.get(defaultPointKinds.qTarget));
    suppressedTags.add(defaultTags.get(defaultPointKinds.qError));
    suppressedTags.add(commandSignal?.tag.trim());
  }
  if (!remoteVoltage) {
    suppressedTags.add(defaultTags.get(defaultPointKinds.commandEcho));
    suppressedTags.add(defaultTags.get(defaultPointKinds.voltageError));
  }
  const observedTags = props.observedTags.filter(tag => !suppressedTags.has(tag));
  const offline = !!props.error;
  const pointState = (point: DcPointUpdate | undefined) => runtimePointState(point, nowMs, maxAgeMs, offline);
  const readPoint = (signal: AvcSignalSpec | null | undefined, cache = props.updates) => signal?.tag ? cache[signal.tag.trim()] : undefined;

  const columns: ColumnsType<AvcMemberConfig> = [
    { title: '成员', key: 'member', fixed: 'left', width: 148, render: (_, member, index) => <div><span ref={props.observeMember} data-realtime-tag={index} />
      <Text strong>{member.member_name}</Text>
      <div className="agc-runtime-member-caption"><Text type="secondary">
        {member.controllable ? `可控 · 权重 ${resolveAgcDecimalText(member, 'weight', 'weight_decimal', '1')}` : '仅测量'}
      </Text></div>
    </div> },
    { title: <Tooltip title="数据中心缓存原值，换算参数见成员详情。">无功实测</Tooltip>, key: 'measurement', align: 'right', width: 130, render: (_, member) => {
      const value = formatPointValue(readPoint(member.q_meas));
      return <span>{value} {value !== '—' && <Text type="secondary">{member.q_meas?.unit}</Text>}</span>;
    } },
    { title: <Tooltip title="AVC 最近一次发布到数据中心的无功设定。括号内为当前配置的指令模式，设备执行状态需看实测反馈。">已发布设定</Tooltip>, key: 'setpoint', align: 'right', width: 150, render: (_, member) => {
      if (!member.controllable || !member.q_set?.signal?.tag) return '—';
      const value = formatPointValue(readPoint(member.q_set.signal, publishedUpdates));
      return <span>{value} <Text type="secondary">{value !== '—' && 'kvar'}（{member.q_set.mode === 2 ? '增量' : '绝对值'}）</Text></span>;
    } },
    { title: '测量状态', key: 'quality', width: 145, render: (_, member) => {
      const state = member.q_meas?.tag ? pointState(readPoint(member.q_meas)) : '未配置量测点';
      return <Text type={state === '新鲜 · 有效' ? 'success' : 'warning'}>{state}</Text>;
    } },
  ];

  const voltageUnit = config.voltage_meas?.unit.trim() ?? '';
  const voltageTag = defaultTags.get(defaultPointKinds.voltage);
  const voltagePoint = voltageTag ? publishedUpdates[voltageTag] : undefined;
  const voltageValue = formatPointValue(voltagePoint);
  const cachedVoltage = voltageValue === '—' ? null : { value: voltageValue, unit: voltageUnit, state: pointState(voltagePoint) };
  const remoteCards = [
    { label: '总无功目标', kind: defaultPointKinds.qTarget, unit: 'kvar', description: 'AVC 已发布的总无功可下发目标，受成员调节范围约束。' },
    { label: '总无功实测', kind: defaultPointKinds.qMeasurement, unit: 'kvar', description: 'AVC 根据成员无功实测量汇总的值。' },
    { label: '总无功偏差', kind: defaultPointKinds.qError, unit: 'kvar', description: 'AVC 已发布的总无功目标减总无功实测。' },
    ...(remoteVoltage ? [
      { label: '当前电压', kind: defaultPointKinds.voltage, unit: voltageUnit, description: 'AVC 发布的主电压量测工程值。' },
      { label: '目标电压指令回显', kind: defaultPointKinds.commandEcho, unit: config.voltage_cmd?.unit.trim() || voltageUnit, description: 'AVC 回显收到的目标电压指令工程值。当前电压见主电压量测。' },
    ] : []),
  ];

  return <section className="agc-runtime-overview" aria-label="AVC 运行总览">
    <div className="agc-runtime-heading">
      <div>
        <Space wrap>
          <Title level={4}>{config.group_name}</Title>
          <Tag color={running ? 'green' : group.state === 3 ? 'orange' : 'default'}>{groupStateLabels[group.state] ?? '未知'}</Tag>
          <Tag>{props.functionEnabled ? '功能投入' : '功能退出'}</Tag>
          <Tag>{remoteEnabled === null ? '远方／就地未知' : remote ? '远方' : '就地'}</Tag>
          <ControlRemoteOperationButton groupName={config.group_name} remoteEnabled={remoteEnabled} loading={operation === 'remote-operation'} disabled={props.remoteOperationDisabled} onChange={props.onRemoteOperation} />
          <AgvcSetpointButton
            group={group} publishedUpdates={publishedUpdates} maxAgeMs={maxAgeMs} nowMs={nowMs}
            remoteEnabled={remoteEnabled} functionEnabled={props.functionEnabled}
            offline={offline} busy={props.remoteOperationDisabled} operation={props.setpointOperation} onRefresh={props.onRefresh}
          />
        </Space>
        <div className="agc-runtime-context"><Text type="secondary">{controlModeLabel} · {props.allocationLabel}{remote && ` · ${commandModeLabel}`}</Text></div>
      </div>
      <Space wrap>
        <Popconfirm title={`确认删除 ${config.group_name}？${running ? ' 删除前会停止正在运行的控制组。' : ''}`} okText="确认" cancelText="取消" onConfirm={props.onDelete}>
          <Button danger icon={<DeleteOutlined />} loading={operation === 'delete'} disabled={props.groupBusy || props.pendingRouteError}>{group.state === 3 ? '重试删除' : '删除'}</Button>
        </Popconfirm>
        <Button icon={<EditOutlined />} disabled={props.editDisabled} onClick={props.onEdit}>编辑</Button>
        <Dropdown trigger={['click']} menu={{ items: [{ key: 'rename', label: '重命名', disabled: props.renameDisabled }], onClick: props.onRename }}>
          <Button icon={<EllipsisOutlined />}>更多</Button>
        </Dropdown>
        <Button aria-label="刷新运行数据" icon={<ReloadOutlined />} loading={props.loading} disabled={props.groupBusy} onClick={props.onRefresh} />
        <CapabilityGate need="runtime.control">
          {running ? <Popconfirm title="确认停止该控制组？" okText="停止控制组" cancelText="取消" onConfirm={props.onStop}>
            <Button danger icon={<PauseCircleOutlined />} loading={operation === 'stop'} disabled={props.stopDisabled}>停止控制组</Button>
          </Popconfirm> : <Button type="primary" icon={<PlayCircleOutlined />} loading={operation === 'start'} disabled={props.startDisabled} onClick={props.onStart}>启动控制组</Button>}
        </CapabilityGate>
      </Space>
    </div>
    {props.windowMembers.length < config.members.length && <Text type="secondary">运行摘要包含组级点和当前成员窗口内的点。</Text>}
    <ControlRuntimeStatus updates={runtimeUpdates} tags={observedTags} maxAgeMs={maxAgeMs} offline={offline} details />
    {group.last_error && <Alert type="error" showIcon title="最近错误" description={group.last_error} />}
    {remote && <div className="agc-runtime-power-grid">
      {remoteCards.map(({ label, kind, unit, description }) => {
        const tag = defaultTags.get(kind);
        const point = tag ? publishedUpdates[tag] : undefined;
        const state = pointState(point);
        const value = formatPointValue(point);
        return <article key={kind} aria-label={label} className="agc-runtime-power-card">
          <Tooltip title={description}><Text type="secondary">{label}</Text></Tooltip>
          <div className="agc-runtime-power-value">{value} {value !== '—' && unit && <span>{unit}</span>}</div>
          <Text type={state === '新鲜 · 有效' ? 'secondary' : 'warning'}>{tag ? state : '未配置输出点'}</Text>
        </article>;
      })}
    </div>}
    <CapabilityGate need="runtime.read">
      <AvcLocalVoltagePolicyPanel
        groupName={config.group_name}
        connId={group.conn_id}
        groupBusy={props.groupBusy}
        remoteEnabled={remoteEnabled}
        cachedVoltage={cachedVoltage}
      />
    </CapabilityGate>
    <div className="agc-runtime-section-heading"><Text strong>成员运行</Text><Text type="secondary">{config.members.length} 个成员 · 缓存值对照</Text></div>
    <Table<AvcMemberConfig> virtual={config.members.length > 8} className="agc-runtime-members" rowKey="member_name" columns={columns} dataSource={config.members} pagination={false} size="small" scroll={{ x: 680, y: config.members.length > 8 ? 440 : undefined }} locale={{ emptyText: '暂无成员配置' }} expandable={{
      expandedRowRender: member => <div className="agc-runtime-point-details">
        <PointDetails label="无功量测点" signal={member.q_meas} point={readPoint(member.q_meas)} />
        {member.controllable && <>
          <PointDetails label="已发布设定点" signal={member.q_set?.signal} point={readPoint(member.q_set?.signal, publishedUpdates)} />
          <Text type="secondary">调节范围 {resolveAgcDecimalText(member, 'q_min_kvar', 'q_min_kvar_decimal')}～{resolveAgcDecimalText(member, 'q_max_kvar', 'q_max_kvar_decimal')} kvar</Text>
        </>}
      </div>,
      expandIcon: ({ expanded, onExpand, record }) => <Button type="link" size="small" aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'}成员 ${record.member_name}`} onClick={event => onExpand(record, event)}>{expanded ? '收起' : '展开'}</Button>,
      columnTitle: '详情', columnWidth: 72,
    }} />
    <Collapse ghost items={[{ key: 'config', label: '配置与点位详情', children: <>
      <Descriptions size="small" column={{ xs: 1, sm: 2 }}>
        <Descriptions.Item label="连接 ID">{group.conn_id}</Descriptions.Item>
        <Descriptions.Item label="成员数量">{config.members.length}</Descriptions.Item>
        <Descriptions.Item label="控制方式">{controlModeLabel}</Descriptions.Item>
        <Descriptions.Item label="分配方式">{props.allocationLabel}</Descriptions.Item>
        <Descriptions.Item label="远方命令模式">{commandModeLabel}</Descriptions.Item>
        {config.control_mode === 2 && <Descriptions.Item label="控制周期">计算 {config.calculation_execution_period_seconds} 秒 / 命令 {config.command_control_period_seconds} 秒</Descriptions.Item>}
        {config.voltage_control && <Descriptions.Item label="远方电压调节参数">
          Kp {resolveAgcDecimalText(config.voltage_control, 'kp', 'kp_decimal')} / 死区 {resolveAgcDecimalText(config.voltage_control, 'deadband', 'deadband_decimal')}
        </Descriptions.Item>}
      </Descriptions>
      <div className="agc-runtime-point-details">
        <PointDetails label="主电压量测点" signal={config.voltage_meas} point={readPoint(config.voltage_meas)} />
        <PointDetails label="远方命令点" signal={commandSignal} point={remote ? readPoint(commandSignal) : undefined} />
      </div>
    </> }]} />
  </section>;
}
