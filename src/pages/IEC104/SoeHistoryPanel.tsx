import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePointBodyHeight } from '../../components/protocol/point-window';
import ProtocolReadBoundary from '../../components/protocol/ProtocolReadBoundary';
import ResponsiveActions from '../../components/layout/ResponsiveActions';
import { pointTableWidth, useProtocolLayout } from '../../components/protocol/use-protocol-layout';
import { Button, Card, Input, InputNumber, Select, Space, Statistic, Table, Typography, message } from 'antd';
import { DownloadOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { api, type Iec104Point, type Iec104SoeQuery, type Iec104SoeRecord } from '../../adapters';

const { Text } = Typography;
const PAGE_SIZE = 100;

const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const formatBeijingTime = (tsMs: number): string => beijingTime.format(tsMs);

const parseBeijingInput = (value: string): number | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!match) return null;
  const [, year, month, day, hour, minute, second = '0'] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour) - 8, Number(minute), Number(second));
};

const stateLabel = (state: boolean): string => state ? '合' : '分';
const qualityLabel = (quality: number): string => `0x${quality.toString(16).padStart(2, '0').toUpperCase()}`;

const csvCell = (value: unknown): string => {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

interface Props {
  connName: string | null;
  points: Iec104Point[];
  pointTableReady: boolean;
}

const SoeHistoryPanel: React.FC<Props> = ({ connName, points, pointTableReady }) => {
  const [rows, setRows] = useState<Iec104SoeRecord[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [unacknowledgedCount, setUnacknowledgedCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [startInput, setStartInput] = useState('');
  const [endInput, setEndInput] = useState('');
  const [ioaInput, setIoaInput] = useState<number | null>(null);
  const [acknowledgedFilter, setAcknowledgedFilter] = useState<number | undefined>(undefined);
  const [lastRefreshAt, setLastRefreshAt] = useState<number | null>(null);
  const [messageApi, contextHolder] = message.useMessage();
  const loadRef = useRef<(beforeEventSequence?: number, silent?: boolean) => Promise<void>>(() => Promise.resolve());
  const requestIdRef = useRef(0);
  const busyRef = useRef(false);
  const [browsingHistory, setBrowsingHistory] = useState(false);
  const activeCursor = useRef<number | undefined>(undefined);
  const failedCursor = useRef<number | undefined>(undefined);
  const pointNameByIoa = useMemo(
    () => new Map(points.map((point) => [point.ioa, point.tag.trim()])),
    [points],
  );
  const getPointName = useCallback(
    (row: Iec104SoeRecord): string => row.point_tag != null
      ? row.point_tag.trim() || '未配置'
      : pointNameByIoa.get(row.ioa) || (pointTableReady ? '未配置' : '点表待确认'),
    [pointNameByIoa, pointTableReady],
  );

  const buildQuery = useCallback((beforeEventSequence?: number): Iec104SoeQuery | null => {
    if (!connName) return null;
    return {
      conn_name: connName,
      start_ts_ms: parseBeijingInput(startInput),
      end_ts_ms: parseBeijingInput(endInput),
      ioa: ioaInput == null ? null : ioaInput,
      acknowledged_filter: acknowledgedFilter ?? 0,
      page_size: PAGE_SIZE,
      before_event_sequence: beforeEventSequence ?? null,
    };
  }, [acknowledgedFilter, connName, endInput, ioaInput, startInput]);

  const load = useCallback(async (beforeEventSequence?: number, silent = false): Promise<void> => {
    if (busyRef.current) return;
    const query = buildQuery(beforeEventSequence);
    if (!query) return;
    const requestId = ++requestIdRef.current;
    busyRef.current = true;
    setLoading(true);
    try {
      const page = await api.iec104QuerySoe(query);
      if (requestId !== requestIdRef.current) return;
      setError(null);
      failedCursor.current = undefined;
      activeCursor.current = beforeEventSequence;
      setBrowsingHistory(beforeEventSequence !== undefined);
      setRows(previous => previous.length === page.events.length && previous.every((row, index) => {
        const next = page.events[index];
        return row.event_sequence === next.event_sequence && row.ioa === next.ioa && row.point_tag === next.point_tag
          && row.state === next.state && row.ts_ms === next.ts_ms && row.quality === next.quality && row.acknowledged === next.acknowledged;
      }) ? previous : page.events);
      setTotalCount(page.total_count);
      setUnacknowledgedCount(page.unacknowledged_count);
      setHasMore(page.has_more);
      setLastRefreshAt(Date.now());
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      const text = cause instanceof Error ? cause.message : String(cause);
      failedCursor.current = beforeEventSequence;
      setError(text || '未知错误');
      if (!silent) messageApi.error(`SOE 查询失败：${text}`);
    } finally {
      if (requestId === requestIdRef.current) {
        busyRef.current = false;
        setLoading(false);
      }
    }
  }, [buildQuery, messageApi]);

  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    if (!connName) return undefined;
    let active = true;
    queueMicrotask(() => {
      if (active) void loadRef.current();
    });
    const poll = () => {
      if (document.visibilityState === 'visible' && activeCursor.current === undefined) void loadRef.current(undefined, true);
    };
    const timer = window.setInterval(poll, 5000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      active = false;
      requestIdRef.current += 1;
      busyRef.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [connName]);

  const exportRows = useCallback((items: Iec104SoeRecord[], filename: string) => {
    const header = ['事件序号', 'IOA', '名称', '状态', '事件时标（北京时间）', '品质', '确认状态'];
    const lines = [header, ...items.map((row) => [
      row.event_sequence, row.ioa, getPointName(row), stateLabel(row.state), formatBeijingTime(row.ts_ms), qualityLabel(row.quality), row.acknowledged ? '已确认' : '未确认',
    ])].map((line) => line.map(csvCell).join(','));
    const blob = new Blob([`\ufeff${lines.join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; anchor.click(); URL.revokeObjectURL(url);
  }, [getPointName]);

  const exportAll = useCallback(async (): Promise<void> => {
    const first = buildQuery();
    if (!first || busyRef.current) return;
    const requestId = ++requestIdRef.current;
    busyRef.current = true;
    setLoading(true);
    try {
      const all: Iec104SoeRecord[] = [];
      let cursor: number | undefined;
      let guard = 0;
      do {
        const page = await api.iec104QuerySoe({ ...first, before_event_sequence: cursor ?? null, page_size: 8000 });
        if (requestId !== requestIdRef.current) return;
        all.push(...page.events);
        cursor = page.has_more ? (page.next_event_sequence ?? undefined) : undefined;
        guard += 1;
      } while (cursor != null && guard < 4);
      exportRows(all, `iec104-soe-${connName}-${new Date().toISOString().slice(0, 10)}.csv`);
      messageApi.success(`已导出 ${all.length} 条 SOE 记录`);
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      messageApi.error(`导出失败：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      if (requestId === requestIdRef.current) {
        busyRef.current = false;
        setLoading(false);
      }
    }
  }, [buildQuery, connName, exportRows, messageApi]);

  const { measure, leading, secondary } = useProtocolLayout();
  const { measure: sizeBody, height } = usePointBodyHeight();
  const measureTable = useCallback((el: HTMLDivElement | null) => {
    const stopWidth = measure(el);
    const stopHeight = sizeBody(el);
    return () => { stopWidth?.(); stopHeight?.(); };
  }, [measure, sizeBody]);
  const columns = useMemo<ColumnsType<Iec104SoeRecord>>(() => [
    { title: '事件序号', dataIndex: 'event_sequence', key: 'sequence', width: 110, fixed: leading },
    { title: 'IOA', dataIndex: 'ioa', key: 'ioa', width: 90, fixed: secondary },
    { title: '名称', key: 'name', width: 180, ellipsis: true, render: (_value: unknown, row: Iec104SoeRecord) => getPointName(row) },
    { title: '状态', dataIndex: 'state', key: 'state', width: 90, render: (value: boolean) => stateLabel(value) },
    { title: '事件时标（北京时间）', dataIndex: 'ts_ms', key: 'ts', width: 210, render: (value: number) => formatBeijingTime(value) },
    { title: '品质', dataIndex: 'quality', key: 'quality', width: 90, render: (value: number) => qualityLabel(value) },
    { title: '确认状态', dataIndex: 'acknowledged', key: 'ack', width: 110, render: (value: boolean) => value ? <Text type="success">已确认</Text> : <Text type="warning">未确认</Text> },
  ], [getPointName, leading, secondary]);

  if (!connName) return <Card title="SOE 历史" size="small"><Text type="secondary">请先从左侧选择连接。</Text></Card>;

  return <>
    {contextHolder}
    <Card title={<Space wrap><span>SOE 历史</span><Text type="secondary">{connName}</Text></Space>} size="small" bordered className="protocol-soe-card"
      extra={<Space wrap>
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>刷新</Button>
        <ResponsiveActions>
          <Button size="small" icon={<DownloadOutlined />} disabled={rows.length === 0} onClick={() => exportRows(rows, `iec104-soe-${connName}-当前页.csv`)}>导出当前页</Button>
          <Button size="small" icon={<DownloadOutlined />} loading={loading} disabled={totalCount === 0} onClick={() => void exportAll()}>导出全部</Button>
        </ResponsiveActions>
      </Space>}
    >
      <Space wrap style={{ marginBottom: 12 }}>
        <Input aria-label="开始时间（北京时间）" type="datetime-local" size="small" value={startInput} onChange={(event) => setStartInput(event.target.value)} />
        <span>至</span>
        <Input aria-label="结束时间（北京时间）" type="datetime-local" size="small" value={endInput} onChange={(event) => setEndInput(event.target.value)} />
        <InputNumber aria-label="IOA" size="small" min={0} max={16777215} placeholder="IOA" value={ioaInput ?? undefined} onChange={(value) => setIoaInput(value == null ? null : Number(value))} />
        <Select aria-label="确认状态" size="small" allowClear placeholder="全部确认状态" value={acknowledgedFilter} options={[{ value: 1, label: '已确认' }, { value: 2, label: '未确认' }]} onChange={(value) => setAcknowledgedFilter(value)} />
        <Button type="primary" size="small" icon={<SearchOutlined />} disabled={loading} onClick={() => void load()}>查询</Button>
      </Space>
      <ProtocolReadBoundary label="SOE 历史" loading={lastRefreshAt === null ? !error || loading : !!error && loading}
        error={error} hasData={rows.length > 0} lastRefreshAt={lastRefreshAt}
        onRetry={() => void load(failedCursor.current)}
      >
        <Space wrap size={[24, 8]} style={{ marginBottom: 12 }}>
          <Statistic title="缓存总数" value={totalCount} suffix="条" />
          <Statistic title="未确认" value={unacknowledgedCount} suffix="条" />
          <Text type="secondary">{!browsingHistory ? '每 5 秒自动刷新' : '正在查看历史页，点击刷新返回最新记录'}{lastRefreshAt ? ` · 最近 ${formatBeijingTime(lastRefreshAt)}` : ''}</Text>
        </Space>
        <div ref={measureTable} className="protocol-table-scroll protocol-table-fill">
          <Table<Iec104SoeRecord> virtual rowKey="event_sequence" size="small" columns={columns} dataSource={rows} pagination={false}
            scroll={{ x: pointTableWidth(columns), y: height }} locale={{ emptyText: '暂无 SOE 记录' }} />
        </div>
        {hasMore ? <Button type="link" size="small" disabled={loading} onClick={() => void load(rows[rows.length - 1]?.event_sequence)}>加载更早记录</Button> : null}
      </ProtocolReadBoundary>
    </Card>
  </>;
};

export default SoeHistoryPanel;
