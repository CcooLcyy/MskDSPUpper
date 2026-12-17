import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Card, Descriptions, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import { Channel, invoke } from '@tauri-apps/api/core';
import type { ColumnsType, TableRef } from 'antd/es/table';
import type { Iec104LinkInfo } from '../../adapters/types';
import { useAppMode } from '../../offline/app-mode-context';
import { formatErrorText } from '../../utils/runtime-restart';
import { classifyFrame, describeFrame, formatFrameHex, frameEventKind } from './frame-monitor';
import type { FrameClass, FrameRecord, FrameUpdate } from './frame-monitor';
import './frame-monitor.css';

const { Text } = Typography;
const RECORD_LIMIT = 1000;
const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
});

type Direction = 'RX' | 'TX';
type MonitorState = { type: 'connecting' } | { type: 'ready' } | Exclude<FrameUpdate, { type: 'batch' }>;

interface FrameRow {
  id: number;
  record: FrameRecord;
  direction?: Direction;
  frameClass?: FrameClass;
  hex: string;
  label: string;
}

const diagnostics: Record<number, string> = {
  [frameEventKind.ready]: '订阅就绪',
  [frameEventKind.writeError]: '写入失败',
  [frameEventKind.disconnected]: 'TCP 会话断开',
  [frameEventKind.dropped]: '监看记录丢弃',
};

function makeRow(record: FrameRecord, id: number): FrameRow {
  const direction = record.kind === frameEventKind.rx ? 'RX' : record.kind === frameEventKind.tx ? 'TX' : undefined;
  const frameClass = direction ? classifyFrame(record.apdu) : undefined;
  return {
    id, record, direction, frameClass, hex: formatFrameHex(record.apdu),
    label: frameClass ? (frameClass === 'unknown' ? '未知帧' : `${frameClass} 帧`) : diagnostics[record.kind] ?? '未知事件',
  };
}

function displayTime(timestamp: number) {
  return Number.isFinite(new Date(timestamp).getTime()) ? clock.format(timestamp) : '—';
}

function FrameDetailsDialog({ row, onClose, onCopy }: {
  row: FrameRow | null;
  onClose: () => void;
  onCopy: (hex: string) => void;
}) {
  const details = useMemo(() => row ? describeFrame(row.record.apdu) : null, [row]);
  const header = details?.header;
  const objects = details?.objects?.map((object, index) => ({ ...object, index }));

  return (
    <Modal
      title={row ? `${displayTime(row.record.timestamp_ms)} · ${row.direction} · ${row.label}` : '报文详情'}
      open={row !== null}
      onCancel={onClose}
      width={740}
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      {row && details && (
        <Space orientation="vertical" size={12} className="iec104-frame-details">
          <Space>
            <Text strong>原始 APDU（HEX）</Text>
            <Button size="small" icon={<CopyOutlined />} onClick={() => onCopy(row.hex)}>复制报文</Button>
          </Space>
          <pre className="iec104-frame-details-hex">{row.hex}</pre>
          <Descriptions size="small" column={2}>
            <Descriptions.Item label="APCI">{details.control}</Descriptions.Item>
            {header && <>
              <Descriptions.Item label="类型标识">{header.typeId}{header.typeName && ` (${header.typeName})`}</Descriptions.Item>
              <Descriptions.Item label="传送原因 (COT)">
                {header.cause}{header.causeName && ` (${header.causeName})`}{header.negative && ' · 否定'}{header.test && ' · 测试'}
              </Descriptions.Item>
              <Descriptions.Item label="公共地址 (CA)">{header.commonAddress}</Descriptions.Item>
              <Descriptions.Item label="源地址 (OA)">{header.originator}</Descriptions.Item>
              <Descriptions.Item label="可变结构限定词 (VSQ)">SQ={Number(header.sequence)} · {header.count} 个信息对象</Descriptions.Item>
            </>}
          </Descriptions>
          {details.issue && <Alert type="info" showIcon title={details.issue} />}
          {objects && <>
            <Text strong>信息对象</Text>
            <Table
              columns={[
                { title: '信息对象地址 (IOA)', dataIndex: 'ioa', width: 165 },
                { title: '值', dataIndex: 'value' },
                { title: '品质 / 限定词 / 时标', dataIndex: 'descriptor' },
              ]}
              dataSource={objects}
              rowKey="index"
              size="small"
              pagination={false}
              scroll={{ y: 220 }}
            />
          </>}
        </Space>
      )}
    </Modal>
  );
}

function FrameMonitor({ connName, linkStatus }: { connName: string; linkStatus?: string }) {
  const { message } = App.useApp();
  const [records, setRecords] = useState<FrameRow[]>([]);
  const [pausedRows, setPausedRows] = useState<FrameRow[] | null>(null);
  const [state, setState] = useState<MonitorState>({ type: 'connecting' });
  const [attempt, setAttempt] = useState(0);
  const [dropped, setDropped] = useState(0);
  const [directionFilter, setDirectionFilter] = useState<Direction | 'all'>('all');
  const [classFilter, setClassFilter] = useState<FrameClass | 'all'>('all');
  const [selectedFrame, setSelectedFrame] = useState<FrameRow | null>(null);
  const table = useRef<TableRef>(null);
  const container = useRef<HTMLDivElement>(null);
  const nextId = useRef(0);
  const [bodyHeight, setBodyHeight] = useState(180);

  useEffect(() => {
    const monitorId = crypto.randomUUID();
    let disposed = false;
    const stop = () => void invoke('iec104_stop_frame_monitor', { monitorId }).catch(() => {});
    const events = new Channel<FrameUpdate>((update) => {
      if (disposed) return;
      if (update.type !== 'batch') {
        if (update.type === 'target_changed') {
          setRecords([]);
          setPausedRows(null);
          setSelectedFrame(null);
          setDropped(0);
        }
        setState(update);
        return;
      }
      const batch = update.records.filter(record => record.conn_name === connName);
      if (batch.some(record => record.kind === frameEventKind.ready)) setState({ type: 'ready' });
      const droppedInBatch = batch.reduce((total, record) =>
        record.kind === frameEventKind.dropped ? total + record.dropped_count : total, 0);
      if (droppedInBatch > 0) setDropped(total => total + droppedInBatch);
      const rows = batch.map(record => makeRow(record, ++nextId.current));
      if (rows.length > 0) setRecords(previous => [...previous, ...rows].slice(-RECORD_LIMIT));
    });

    void invoke('iec104_start_frame_monitor', { monitorId, connName, events })
      .then(() => { if (disposed) stop(); })
      .catch((error: unknown) => { if (!disposed) setState({ type: 'error', message: formatErrorText(error) }); });
    return () => {
      disposed = true;
      events.onmessage = () => {};
      stop();
    };
  }, [attempt, connName]);

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => {
      const headerHeight = element.querySelector<HTMLElement>('.ant-table-header')?.offsetHeight ?? 40;
      setBodyHeight(Math.max(80, element.clientHeight - headerHeight));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const filteredRows = useMemo(() => (pausedRows ?? records).filter(row => !row.direction || (
    (directionFilter === 'all' || row.direction === directionFilter)
    && (classFilter === 'all' || row.frameClass === classFilter)
  )), [classFilter, directionFilter, pausedRows, records]);
  const latestVisible = filteredRows.at(-1)?.id;

  useEffect(() => {
    if (pausedRows || latestVisible == null) return;
    const frame = requestAnimationFrame(() => table.current?.scrollTo({ key: latestVisible }));
    return () => cancelAnimationFrame(frame);
  }, [bodyHeight, latestVisible, pausedRows]);

  const columns = useMemo<ColumnsType<FrameRow>>(() => [
    {
      title: <span title="下位机记录时刻，按本机时区显示">时间</span>, width: 136,
      render: (_value, row) => displayTime(row.record.timestamp_ms),
    },
    {
      title: '方向', width: 80,
      render: (_value, row) => row.direction ? <Tag color={row.direction === 'RX' ? 'blue' : 'cyan'}>{row.direction}</Tag> : '—',
    },
    { title: '类型 / 事件', dataIndex: 'label', width: 138 },
    {
      title: '原始 APDU（HEX） / 说明', ellipsis: true,
      render: (_value, row) => {
        if (row.direction) return <span className="iec104-frame-hex">{row.hex}</span>;
        if (row.record.kind === frameEventKind.dropped) return `丢弃 ${row.record.dropped_count} 条监看记录`;
        return row.record.detail || '—';
      },
    },
    {
      title: '操作', width: 72,
      render: (_value, row) => row.direction && <Button size="small" type="link" onClick={() => setSelectedFrame(row)}>详情</Button>,
    },
  ], []);

  async function copyFrame(hex: string) {
    try {
      await navigator.clipboard.writeText(hex);
      void message.success('已复制报文');
    } catch (error) {
      void message.error(`复制报文失败：${formatErrorText(error)}`);
    }
  }

  const retry = <Button size="small" onClick={() => {
    setRecords([]);
    setPausedRows(null);
    setSelectedFrame(null);
    setDropped(0);
    setState({ type: 'connecting' });
    setAttempt(value => value + 1);
  }}>重新订阅</Button>;
  const paused = pausedRows !== null;
  const emptyText = state.type === 'connecting' ? '正在连接报文订阅'
    : state.type !== 'ready' ? '报文订阅未就绪'
      : records.length > 0 ? '当前筛选没有匹配记录' : '暂无报文记录';

  return (
    <>
      <Space wrap size={8} className="iec104-frame-toolbar">
        <Select
          aria-label="方向" size="small" value={directionFilter} onChange={setDirectionFilter}
          options={[{ value: 'all', label: '全部方向' }, { value: 'RX', label: 'RX 接收' }, { value: 'TX', label: 'TX 发送' }]}
        />
        <Select
          aria-label="帧类别" size="small" value={classFilter} onChange={setClassFilter}
          options={[
            { value: 'all', label: '全部帧类别' }, { value: 'I', label: 'I 帧' }, { value: 'S', label: 'S 帧' },
            { value: 'U', label: 'U 帧' }, { value: 'unknown', label: '未知帧' },
          ]}
        />
        <Button size="small" aria-pressed={paused} onClick={() => setPausedRows(paused ? null : records)}>
          {paused ? '恢复滚动' : '暂停滚动'}
        </Button>
        {state.type === 'connecting' && <Tag color="processing">订阅连接中</Tag>}
        {state.type === 'ready' && <Tag color="success">订阅就绪</Tag>}
        {linkStatus && <Text type="secondary">{linkStatus}</Text>}
        <Text type="secondary">最近 {RECORD_LIMIT} 条</Text>
        {paused && <Text type="secondary">{state.type === 'ready' ? '滚动已暂停，继续接收中' : '滚动已暂停'}</Text>}
        {dropped > 0 && <Tag color="warning">下位机监看已丢弃 {dropped} 条</Tag>}
      </Space>
      {state.type === 'unsupported' && <Alert type="info" showIcon title="当前下位机版本不支持实时报文订阅" />}
      {state.type === 'error' && <Alert type="warning" showIcon title="报文订阅中断" description={records.length ? `当前显示的是上次接收的报文。\n${state.message}` : state.message} action={retry} />}
      {state.type === 'target_changed' && <Alert type="info" showIcon title="设备已切换，原报文订阅已结束" action={retry} />}
      {state.type === 'ended' && <Alert type="info" showIcon title="报文订阅已结束" action={retry} />}
      <div ref={container} className="iec104-frame-table">
        <Table<FrameRow>
          ref={table} virtual size="small" tableLayout="fixed" rowKey="id" columns={columns}
          dataSource={filteredRows} pagination={false} scroll={{ x: 760, y: bodyHeight }} locale={{ emptyText }}
        />
      </div>
      <FrameDetailsDialog row={selectedFrame} onClose={() => setSelectedFrame(null)} onCopy={(hex) => void copyFrame(hex)} />
    </>
  );
}

export default function FrameMonitorPanel({ links, connName, loading, linkStatus, onSelect }: {
  links: Iec104LinkInfo[];
  connName: string | null;
  loading: boolean;
  linkStatus?: string;
  onSelect: (connName: string) => void;
}) {
  const { can, desktopRuntime } = useAppMode();
  const options = links.flatMap(link => link.config?.conn_name ? [{ label: link.config.conn_name, value: link.config.conn_name }] : []);
  const selected = options.some(option => option.value === connName) ? connName : null;

  return (
    <Card title="报文日志" size="small" className="protocol-log-card iec104-frame-panel">
      <Space wrap size={8} className="iec104-frame-toolbar">
        <Text>IEC104 连接</Text>
        <Select
          aria-label="IEC104 连接" placeholder={loading ? '正在读取连接' : '选择连接'}
          size="small" style={{ minWidth: 200 }} options={options} value={selected ?? undefined}
          loading={loading} disabled={options.length === 0} onChange={onSelect}
        />
      </Space>
      {!can('realtime') ? <Alert type="info" showIcon title="离线工作区无法查看实时报文" />
        : !desktopRuntime ? <Alert type="info" showIcon title="实时报文需要在桌面上位机连接下位机" />
          : selected ? <FrameMonitor key={selected} connName={selected} linkStatus={linkStatus} />
            : <Text type="secondary">{loading ? '正在读取 IEC104 连接' : '暂无可监看的 IEC104 连接'}</Text>}
    </Card>
  );
}
