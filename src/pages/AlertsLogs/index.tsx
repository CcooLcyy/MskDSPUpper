import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Card, DatePicker, Flex, Segmented, Select, Space, Spin, Table, Tag, Typography } from 'antd';
import type { TableColumnsType } from 'antd';
import { Link } from 'react-router-dom';
import { api } from '../../adapters';
import type { DeviceAlarm, DeviceAlarmPage } from '../../adapters/alarms';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import RemoteReadState from '../../components/RemoteReadState';
import { observeWidthBreakpoints } from '../../components/layout/observe-size';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import './index.css';

const PAGE_SIZE = 30;
const REFRESH_INTERVAL_MS = 5000;
const tableBreakpoints = { status: 348, kind: 520, count: 600, opened: 760, latest: 940, closed: 1100 };

const pageStyle = { minWidth: 0, margin: 'var(--dsp-page-padding)' };
const protocolOptions = [
  { label: '全部协议', value: '' },
  { label: 'Modbus RTU', value: 'ModbusRTU' },
  { label: 'IEC104', value: 'IEC104' },
];
const alarmKinds: Record<number, string> = {
  1: 'RTU 采集异常',
  2: '链路中断',
  3: '建链超时',
};
const logFiles = new Map([
  ['ModbusRTU', '/data/mskdsp/log/ModbusRTU/ModbusRTU.log'],
  ['IEC104', '/data/mskdsp/log/IEC104/IEC104.log'],
]);
const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

function formatTime(milliseconds: number) {
  return milliseconds > 0 ? timeFormatter.format(milliseconds) : '—';
}

function readAlarmError(error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
  return { code, message: message.trim() || '告警服务未返回错误详情' };
}

function renderStatus(alarm: DeviceAlarm) {
  if (!alarm.closed_at_ms) return <Tag color="error">进行中</Tag>;
  if (alarm.end_reason === 1) return <Tag color="success">已恢复</Tag>;
  return <Tag>{alarm.end_reason === 2 ? '已停止' : '已结束'}</Tag>;
}

function DeviceAlarms() {
  const [view, setView] = useState<'current' | 'history'>('current');
  const [protocol, setProtocol] = useState('');
  const [range, setRange] = useState<[number, number]>([0, 0]);
  const [cursors, setCursors] = useState<string[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [reading, setReading] = useState(false);
  const [acknowledging, setAcknowledging] = useState<string | null>(null);
  const ackInFlight = useRef(false);
  const [ackError, setAckError] = useState('');
  const target = useRef<string | null>(null);
  const tableRegion = useRef<HTMLDivElement>(null);
  const [tableWidth, setTableWidth] = useState(0);
  useLayoutEffect(() => {
    if (tableRegion.current) {
      return observeWidthBreakpoints(tableRegion.current, Object.values(tableBreakpoints), setTableWidth);
    }
  }, []);

  const beforeId = cursors.at(-1) ?? null;
  const [from, to] = range;
  const query = useMemo(() => ({
    active_only: view === 'current',
    module: protocol,
    from_ms: from,
    to_ms: to,
    before_id: beforeId,
    limit: PAGE_SIZE,
  }), [beforeId, from, protocol, to, view]);
  const [result, setResult] = useState<{
    query: typeof query;
    page: DeviceAlarmPage | null;
    error: ReturnType<typeof readAlarmError> | null;
  } | null>(null);
  const latest = result?.query === query ? result : null;
  const page = latest?.page;
  const queryError = latest?.error;
  const visiblePage = page && (!queryError || page.alarms.length > 0) ? page : null;
  const queryBusy = !latest || reading || acknowledging !== null;

  useEffect(() => {
    if (acknowledging) return;
    let active = true;
    let timer: number | undefined;

    async function load(poll = false) {
      if (!active || ackInFlight.current) return;
      if (poll && globalThis.document?.hidden) {
        timer = window.setTimeout(() => void load(true), REFRESH_INTERVAL_MS);
        return;
      }
      setReading(true);
      let canPoll = query.active_only;
      try {
        const page = await api.listAlarms(query, target.current);
        if (!active) return;
        target.current = page.target_revision;
        setResult({ query, page, error: null });
      } catch (error) {
        if (!active) return;
        const failure = readAlarmError(error);
        const sameTarget = failure.code !== 'unsupported' && failure.code !== 'target_changed';
        canPoll = canPoll && sameTarget;
        // 仅保留同一设备、同一查询上次读到的告警，确认操作等到刷新成功后再开放。
        setResult((current) => ({
          query, page: sameTarget && current?.query === query ? current.page : null, error: failure,
        }));
      } finally {
        if (active) {
          setReading(false);
          if (canPoll) timer = window.setTimeout(() => void load(true), REFRESH_INTERVAL_MS);
        }
      }
    }

    queueMicrotask(() => { void load(); });
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [acknowledging, query, refresh]);

  function refreshAlarms() {
    if (queryBusy || ackInFlight.current) return;
    if (queryError?.code === 'target_changed') {
      target.current = null;
      setCursors([]);
    }
    setAckError('');
    setRefresh((previous) => previous + 1);
  }

  async function acknowledge(alarm: DeviceAlarm, targetRevision: string) {
    if (queryBusy || queryError || ackInFlight.current) return;
    ackInFlight.current = true;
    setAcknowledging(alarm.id);
    setAckError('');
    try {
      const confirmed = await api.acknowledgeAlarm(alarm.id, targetRevision);
      setResult((current) => {
        if (!current?.page || current.page.target_revision !== targetRevision) return current;
        const alarms = current.page.alarms.map((row) => row.id === confirmed.id ? {
          ...row,
          acknowledged_at_ms: confirmed.acknowledged_at_ms,
          acknowledged_by: confirmed.acknowledged_by,
        } : row);
        return { ...current, page: { ...current.page, alarms } };
      });
    } catch (error) {
      setAckError(readAlarmError(error).message);
    } finally {
      ackInFlight.current = false;
      setAcknowledging(null);
    }
  }

  // 保留链路、告警类型、状态和确认入口。次要时间、次数可从行详情核对。
  const inlineStatus = tableWidth < tableBreakpoints.status;
  const inlineKind = tableWidth < tableBreakpoints.kind;
  const showCount = tableWidth >= tableBreakpoints.count;
  const showOpened = tableWidth >= tableBreakpoints.opened;
  const showLatest = tableWidth >= tableBreakpoints.latest;
  const showClosed = tableWidth >= tableBreakpoints.closed;
  const columns: TableColumnsType<DeviceAlarm> = [
    {
      title: '链路 / 协议', fixed: inlineStatus ? false : 'left',
      render: (_, alarm) => <Space direction="vertical" size={0}>
        <Typography.Text strong>{alarm.connection}</Typography.Text>
        <Typography.Text type="secondary">{protocolOptions.find(({ value }) => value === alarm.module)?.label ?? alarm.module}</Typography.Text>
        {inlineKind && <Typography.Text>{alarmKinds[alarm.kind] ?? '未知告警'}</Typography.Text>}
        {inlineStatus && renderStatus(alarm)}
      </Space>,
    },
    { title: '告警类型', hidden: inlineKind, width: 120, render: (_, alarm) => alarmKinds[alarm.kind] ?? '未知告警' },
    { title: '状态', hidden: inlineStatus, width: 84, render: (_, alarm) => renderStatus(alarm) },
    { title: '发生时间', hidden: !showOpened, width: 155, render: (_, alarm) => formatTime(alarm.opened_at_ms) },
    { title: '最近异常', hidden: !showLatest, width: 155, render: (_, alarm) => formatTime(alarm.last_at_ms) },
    { title: '结束时间', hidden: view !== 'history' || !showClosed, width: 155, render: (_, alarm) => formatTime(alarm.closed_at_ms) },
    { title: '次数', hidden: !showCount, dataIndex: 'occurrences', width: 64, align: 'right' },
    {
      title: '确认情况', key: 'acknowledgement', fixed: 'right', width: showOpened ? 156 : 112,
      render: (_, alarm) => alarm.acknowledged_at_ms
        ? <Space direction="vertical" size={0}>
            <Typography.Text>{alarm.acknowledged_by}</Typography.Text>
            <Typography.Text type="secondary">{formatTime(alarm.acknowledged_at_ms)}</Typography.Text>
          </Space>
        : <Button size="small" disabled={!page || !!queryError || queryBusy} loading={acknowledging === alarm.id}
            onClick={() => { if (page) void acknowledge(alarm, page.target_revision); }}>确认告警</Button>,
    },
  ];

  return <Card size="small" className="alerts-logs-page" style={pageStyle}>
    <Flex ref={tableRegion} vertical gap={16}>
      <Flex align="center" justify="space-between" gap={12} wrap>
        <Space wrap>
          <Segmented<'current' | 'history'> value={view} options={[
            { label: '当前告警', value: 'current' },
            { label: '告警历史', value: 'history' },
          ]} onChange={(nextView) => { setView(nextView); setCursors([]); setAckError(''); }} />
          {page && <Typography.Text type="secondary">{page.target_label}</Typography.Text>}
        </Space>
        {isPlatformDesktop() && <Link to="/remote-ops">远程运维 · 查看原始日志</Link>}
      </Flex>
      <div className="alerts-logs-filters">
        <Select aria-label="筛选协议" value={protocol} options={protocolOptions} style={{ minWidth: 130 }}
          onChange={(value) => { setProtocol(value); setCursors([]); setAckError(''); }} />
        <DatePicker.RangePicker showTime placeholder={['发生起始时间', '发生截止时间']}
          onChange={(dates) => {
            const start = dates?.[0]?.startOf('second').valueOf() ?? 0;
            // 日期控件精确到秒，选中的结束秒也应纳入查询。
            const end = dates?.[1] ? dates[1].startOf('second').valueOf() + 1000 : 0;
            setRange([start, end]);
            setCursors([]);
            setAckError('');
          }} />
        <Button disabled={queryBusy} loading={reading} onClick={refreshAlarms}>刷新</Button>
      </div>
      {queryError?.code === 'unsupported' && !reading
        ? <Alert showIcon type="warning" title="当前下位机版本暂不支持告警日志" />
        : <RemoteReadState label="告警日志" loading={!latest || (reading && !!queryError)}
            error={queryError?.message} stale={!!visiblePage} onRetry={refreshAlarms} />}
      {ackError && <Alert showIcon type="error" title="确认告警失败" description={ackError} />}
      {visiblePage && <Table<DeviceAlarm> key={JSON.stringify(query)} rowKey="id" size="small" columns={columns}
        dataSource={visiblePage.alarms} pagination={false} tableLayout="fixed" scroll={{ x: inlineStatus ? 264 : tableBreakpoints.status }}
        locale={{ emptyText: view === 'current' ? '没有符合条件的当前告警' : '没有符合条件的告警记录' }}
        expandable={{ fixed: inlineStatus ? false : 'left', columnWidth: 36, expandedRowRender: (alarm) => {
          const logFile = logFiles.get(alarm.module);
          return <Flex vertical gap={4} style={{ overflowWrap: 'anywhere' }}>
            <Typography.Text>告警编号 {alarm.id}</Typography.Text>
            {(!showLatest || (view === 'history' && !showClosed)) && <Flex gap="4px 16px" wrap>
              {!showOpened && <Typography.Text>发生时间 {formatTime(alarm.opened_at_ms)}</Typography.Text>}
              {!showLatest && <Typography.Text>最近异常 {formatTime(alarm.last_at_ms)}</Typography.Text>}
              {view === 'history' && !showClosed && <Typography.Text>结束时间 {formatTime(alarm.closed_at_ms)}</Typography.Text>}
              {!showCount && <Typography.Text>次数 {alarm.occurrences}</Typography.Text>}
            </Flex>}
            <Typography.Text>{alarm.detail || '无详细信息'}</Typography.Text>
            {logFile && <Typography.Text type="secondary">原始日志 <Typography.Text code copyable>{logFile}</Typography.Text></Typography.Text>}
          </Flex>;
        } }} />}
      <Flex align="center" justify="end" gap={8}>
        <Button size="small" disabled={!cursors.length} onClick={() => setCursors((previous) => previous.slice(0, -1))}>上一页</Button>
        <Typography.Text type="secondary">第 {cursors.length + 1} 页</Typography.Text>
        <Button size="small" disabled={queryBusy || !!queryError || !page?.next_before_id} onClick={() => {
          const next = page?.next_before_id;
          if (next) setCursors((previous) => [...previous, next]);
        }}>下一页</Button>
      </Flex>
    </Flex>
  </Card>;
}

export default function AlertsLogsPage() {
  const { can } = useAppMode();
  const { pending, revision } = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  if (!can('runtime.read')) return null;
  if (pending) return <Flex align="center" gap={8} style={pageStyle}><Spin size="small" />正在切换设备</Flex>;
  return <DeviceAlarms key={revision} />;
}
