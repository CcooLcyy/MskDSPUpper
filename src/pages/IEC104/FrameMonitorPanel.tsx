import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Card, Descriptions, Modal, Select, Space, Table, Tag, Typography } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import type { ColumnsType, TableRef } from 'antd/es/table';
import type { Iec104LinkInfo } from '../../adapters/types';
import { useAppMode } from '../../offline/app-mode-context';
import { formatErrorText } from '../../utils/runtime-restart';
import { describeFrame, formatFrameHex, frameEventKind } from './frame-monitor';
import type { FrameClass } from './frame-monitor';
import { frameHistoryCursor, frameScrollTarget, mergeFrameHistory } from './frame-history';
import type { FrameHistory, FramePage, FrameRow } from './frame-history';
import './frame-monitor.css';

const { Text } = Typography;
const REFRESH_MS = 150;
const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
});

const monitorStatus = {
  waiting: ['default', '等待 IEC104 模块就绪'],
  connecting: ['processing', '订阅连接中'],
  ready: ['success', '订阅就绪'],
  reconnecting: ['processing', '正在重新订阅'],
  legacy: ['warning', '单连接兼容模式'],
  unsupported: ['default', '设备不支持监看'],
  error: ['error', '报文订阅异常'],
} as const;

const diagnostics: Record<number, string> = {
  [frameEventKind.ready]: '订阅就绪',
  [frameEventKind.writeError]: '写入失败',
  [frameEventKind.disconnected]: 'TCP 会话断开',
  [frameEventKind.dropped]: '监看记录丢弃',
};

function frameLabel(row: FrameRow) {
  if (!row.frameClass) return diagnostics[row.kind] ?? '未知事件';
  return row.frameClass === 'unknown' ? '未知帧' : `${row.frameClass} 帧`;
}

function firstVisibleRow(container: HTMLDivElement | null) {
  const viewport = container?.querySelector('.ant-table-tbody-virtual-holder');
  if (!viewport) return null;
  const top = viewport.getBoundingClientRect().top;
  for (const row of viewport.querySelectorAll<HTMLElement>('[data-row-key]')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top) {
      // 虚拟列表收到非零偏移才会按行顶端对齐。
      return { key: Number(row.dataset.rowKey), offset: rect.top - top || 0.01 };
    }
  }
  return null;
}

function displayTime(timestamp: number) {
  return Number.isFinite(new Date(timestamp).getTime()) ? clock.format(timestamp) : '—';
}

function FrameDetailsDialog({ row, onClose, onCopy }: {
  row: FrameRow | null;
  onClose: () => void;
  onCopy: (hex: string) => void;
}) {
  const details = useMemo(() => row ? describeFrame(Array.from(row.apdu)) : null, [row]);
  const hex = useMemo(() => row ? formatFrameHex(row.apdu) : '', [row]);
  const header = details?.header;
  const objects = details?.objects?.map((object, index) => ({ ...object, index }));

  return (
    <Modal
      title={row ? `${displayTime(row.timestamp_ms)} · ${row.direction} · ${frameLabel(row)}` : '报文详情'}
      open={row !== null}
      onCancel={onClose}
      width={740}
      className="iec104-config-modal"
      footer={<Button onClick={onClose}>关闭</Button>}
    >
      {row && details && (
        <Space orientation="vertical" size={12} className="iec104-frame-details">
          <Space>
            <Text strong>原始 APDU（HEX）</Text>
            <Button size="small" icon={<CopyOutlined />} onClick={() => onCopy(hex)}>复制报文</Button>
          </Space>
          <pre className="iec104-frame-details-hex">{hex}</pre>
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
                { title: '值', dataIndex: 'value', align: 'right' },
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

function FrameMonitor({ connId, connName, linkStatus }: { connId: number; connName: string; linkStatus?: string }) {
  const { message } = App.useApp();
  const [history, setHistory] = useState<FrameHistory>();
  const [readError, setReadError] = useState('');
  const [paused, setPaused] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [directionFilter, setDirectionFilter] = useState<'RX' | 'TX' | 'all'>('all');
  const [classFilter, setClassFilter] = useState<FrameClass | 'all'>('all');
  const [selectedFrame, setSelectedFrame] = useState<FrameRow | null>(null);
  const table = useRef<TableRef>(null);
  const container = useRef<HTMLDivElement>(null);
  const anchor = useRef<ReturnType<typeof firstVisibleRow>>(null);
  const requestOlder = useRef(false);
  const [bodyHeight, setBodyHeight] = useState(180);

  const acceptPage = useEffectEvent((previous: FrameHistory | undefined, page: FramePage, older: boolean) => {
    const changed = previous !== undefined && previous.epoch !== page.epoch;
    const next = mergeFrameHistory(previous, page, older, !paused || changed);
    if (changed) {
      setSelectedFrame(null);
      setPaused(false);
      requestOlder.current = false;
      setLoadingOlder(false);
    } else if (paused && previous?.rows[0]?.id !== next.rows[0]?.id) {
      // 向前翻页和旧记录自然轮换会改变首行编号，按可见行还原阅读位置。
      anchor.current = firstVisibleRow(container.current);
    }
    setHistory(next);
    setReadError('');
    return next;
  });

  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let current: FrameHistory | undefined;
    // 翻页和追赶最新报文共用一个在途请求。切页只停止本地读取，后台仍持续记录。
    async function read() {
      if (document.hidden) {
        timer = window.setTimeout(read, REFRESH_MS);
        return;
      }
      const older = requestOlder.current;
      requestOlder.current = false;
      let delay = REFRESH_MS;
      try {
        const page = await invoke<FramePage>('iec104_read_frame_history', {
          connId, connName, ...frameHistoryCursor(current, older),
        });
        if (disposed) return;
        current = acceptPage(current, page, older);
        if ((current.rows.at(-1)?.id ?? 0) < page.latest_id) delay = 16;
      } catch (cause) {
        if (disposed) return;
        setReadError(formatErrorText(cause));
        delay = 1000;
      } finally {
        if (!disposed) {
          if (older) setLoadingOlder(false);
          timer = window.setTimeout(read, requestOlder.current ? 0 : delay);
        }
      }
    }

    timer = window.setTimeout(read, 0);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [connId, connName]);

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

  const rows = history?.rows;
  const filteredRows = useMemo(() => {
    if (!rows) return [];
    if (directionFilter === 'all' && classFilter === 'all') return rows;
    return rows.filter(row => !row.direction || (
      (directionFilter === 'all' || row.direction === directionFilter)
      && (classFilter === 'all' || row.frameClass === classFilter)
    ));
  }, [classFilter, directionFilter, rows]);

  useLayoutEffect(() => {
    const target = frameScrollTarget(filteredRows, paused, anchor.current);
    anchor.current = null;
    if (!target) return;
    if (paused) {
      table.current?.scrollTo(target);
      return;
    }
    const frame = requestAnimationFrame(() => table.current?.scrollTo(target));
    return () => cancelAnimationFrame(frame);
  }, [bodyHeight, filteredRows, paused]);

  const columns = useMemo<ColumnsType<FrameRow>>(() => [
    {
      title: <span title="下位机记录时刻，按本机时区显示">时间</span>, width: 136,
      render: (_value, row) => displayTime(row.timestamp_ms),
    },
    {
      title: '方向', width: 80,
      render: (_value, row) => row.direction ? <Tag color={row.direction === 'RX' ? 'blue' : 'cyan'}>{row.direction}</Tag> : '—',
    },
    { title: '类型 / 事件', width: 138, render: (_value, row) => frameLabel(row) },
    {
      title: '原始 APDU（HEX） / 说明', ellipsis: true,
      render: (_value, row) => {
        if (row.direction) return <span className="iec104-frame-hex">{formatFrameHex(row.apdu)}</span>;
        if (row.kind === frameEventKind.dropped) return row.detail || `丢弃 ${row.dropped_count} 条监看记录`;
        return row.detail || '—';
      },
    },
    {
      title: '操作', width: 72, fixed: 'right',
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

  const [statusColor, statusText] = monitorStatus[history?.status ?? 'connecting'];
  const notice = history && history.status !== 'waiting' && history.status !== 'connecting' && history.message;
  const hasEarlier = history && history.rows.length > 0 && history.rows[0].id > history.oldest_id;
  const emptyText = readError ? '读取报文缓存失败'
    : rows?.length ? '已加载的报文中没有匹配记录'
      : history?.status === 'ready' || history?.status === 'legacy' ? '暂无报文记录' : statusText;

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
        <Button size="small" aria-pressed={paused} onClick={() => setPaused(!paused)}>
          {paused ? '恢复滚动' : '暂停滚动'}
        </Button>
        <Button size="small" disabled={!hasEarlier} loading={loadingOlder} onClick={() => {
          setPaused(true);
          setLoadingOlder(true);
          requestOlder.current = true;
        }}>加载更早记录</Button>
        {!readError && <Tag color={statusColor}>{statusText}</Tag>}
        {linkStatus && <Text type="secondary">{linkStatus}</Text>}
        {history && <Text type="secondary">已加载 {history.rows.length} 条，缓存 {history.total} 条</Text>}
        {paused && <Text type="secondary">自动滚动已暂停</Text>}
        {history && history.oldest_id > 1 && <Text type="secondary">更早记录已轮换</Text>}
        {history && history.dropped > 0 && <Tag color="warning">本连接监看已丢弃 {history.dropped} 条</Tag>}
        {history && history.stream_dropped > 0 && <Tag color="warning">
          设备监看累计缺失 {history.stream_dropped} 条，连接未知。最近一次 {displayTime(history.stream_gap_ms)} {history.stream_gap}
        </Tag>}
        {history?.interrupted && <Tag color="warning">监看曾中断，记录可能不连续</Tag>}
      </Space>
      {readError ? <Alert type="warning" showIcon title="读取本机报文缓存失败，将自动重试" description={readError} />
        : notice && <Alert type={history?.status === 'unsupported' ? 'info' : 'warning'} showIcon title={notice} />}
      <div ref={container} className="iec104-frame-table"
        onWheelCapture={event => { if (event.deltaY < 0 && !event.ctrlKey) setPaused(true); }}
        onKeyDownCapture={event => { if (['PageUp', 'ArrowUp', 'Home'].includes(event.key)) setPaused(true); }}>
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
  const selected = links.find(link => link.config?.conn_name === connName);

  return (
    <Card title="报文日志" size="small" className="protocol-log-card iec104-frame-panel">
      <Space wrap size={8} className="iec104-frame-toolbar">
        <Text>IEC104 连接</Text>
        <Select
          aria-label="IEC104 连接" placeholder={loading ? '正在读取连接' : '选择连接'}
          size="small" style={{ minWidth: 200 }} options={options} value={selected?.config?.conn_name}
          loading={loading} disabled={options.length === 0} onChange={onSelect}
        />
      </Space>
      {!can('realtime') ? <Alert type="info" showIcon title="离线工作区无法查看实时报文" />
        : !desktopRuntime ? <Alert type="info" showIcon title="实时报文需要在桌面上位机连接下位机" />
          : selected && connName ? <FrameMonitor key={JSON.stringify([selected.conn_id, connName])}
              connId={selected.conn_id} connName={connName} linkStatus={linkStatus} />
            : <Text type="secondary">{loading ? '正在读取 IEC104 连接' : '暂无可监看的 IEC104 连接'}</Text>}
    </Card>
  );
}
