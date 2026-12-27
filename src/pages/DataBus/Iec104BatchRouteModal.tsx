import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowDownOutlined, ArrowUpOutlined } from '@ant-design/icons';
import { Alert, Button, Checkbox, Flex, InputNumber, Modal, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { DcConnectionInfo, DcRoute, Iec104Point } from '../../adapters';
import { MAX_IOA } from '../IEC104/ioa-category';
import { planIec104BatchRoutes, type Iec104BatchRow, type Iec104BatchTemplate } from './iec104-batch-routes';

export type Iec104BatchCreateRequest = {
  deviceIds: number[];
  firstIoa: number;
  stride: number;
  startIoas: ReadonlyMap<number, number>;
  previewRows: Iec104BatchRow[];
};

type Props = {
  source: DcConnectionInfo;
  sourceTags: readonly string[];
  template: Iec104BatchTemplate | null;
  destination: DcConnectionInfo;
  connections: readonly DcConnectionInfo[];
  points: readonly Pick<Iec104Point, 'tag' | 'ioa'>[];
  existingRoutes: readonly DcRoute[];
  routeReadState: ReactNode;
  allConnTags: ReadonlyMap<number, readonly string[]>;
  failedTagIds: ReadonlySet<number>;
  loadTags: (ids: readonly number[]) => Promise<void>;
  onCancel: () => void;
  onCreate: (request: Iec104BatchCreateRequest) => Promise<void>;
};

type RouteStatus = Iec104BatchRow['status'];
type Counts = Record<RouteStatus, number>;

const statusLabels: Record<RouteStatus, { label: string; color: string }> = {
  ready: { label: '可创建', color: 'green' },
  existing: { label: '已配置', color: 'blue' },
  'missing-source': { label: '缺少源点', color: 'orange' },
  'missing-target': { label: '缺少 104 点', color: 'orange' },
  conflict: { label: '冲突', color: 'red' },
};
const routeStatuses = Object.keys(statusLabels) as RouteStatus[];
const connectionNameOrder = new Intl.Collator('zh-CN', { numeric: true });
const { Text } = Typography;

const emptyCounts = (): Counts => ({
  ready: 0,
  existing: 0,
  'missing-source': 0,
  'missing-target': 0,
  conflict: 0,
});
const connectionLabel = (connection: DcConnectionInfo) => `${connection.module_name}/${connection.conn_name}`;
const formatIoa = (ioa: number) => `${ioa} (0x${ioa.toString(16).toUpperCase()})`;
const validIoa = (value: number | null): value is number =>
  value !== null && Number.isInteger(value) && value >= 1 && value <= MAX_IOA;

export function Iec104BatchRouteModal({
  source, sourceTags, template, destination, connections, points, existingRoutes, routeReadState, allConnTags, failedTagIds, loadTags, onCancel, onCreate,
}: Props) {
  const [otherIds, setOtherIds] = useState<number[]>([]);
  const [selectedIoa, setSelectedIoa] = useState<number | null>(null);
  const firstIoa = template?.firstIoa ?? selectedIoa;
  const [stride, setStride] = useState<number | null>(template?.defaultStride ?? sourceTags.length);
  const [startIoas, setStartIoas] = useState<ReadonlyMap<number, number>>(() => new Map());
  const [connectionSearch, setConnectionSearch] = useState('');
  const [skipMissing, setSkipMissing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const submitLock = useRef(false);
  const errorMessage = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);

  const connectionsById = useMemo(() => new Map([
    ...connections.map((connection) => [connection.conn_id, connection] as const),
    [source.conn_id, source] as const,
  ]), [connections, source]);
  const connectionOptions = useMemo(() => connections
    .filter((connection) => connection.conn_id !== source.conn_id && connection.conn_id !== destination.conn_id)
    .sort((left, right) => connectionNameOrder.compare(left.conn_name, right.conn_name)
      || connectionNameOrder.compare(left.module_name, right.module_name))
    .map((connection) => ({ label: connectionLabel(connection), value: connection.conn_id })),
  [connections, destination.conn_id, source.conn_id]);
  const normalizedSearch = connectionSearch.trim().toLowerCase();
  const matchedOptions = useMemo(() => connectionOptions.filter((option) => option.label.toLowerCase().includes(normalizedSearch)),
    [connectionOptions, normalizedSearch]);
  const matchedIds = useMemo(() => new Set(matchedOptions.map((option) => option.value)), [matchedOptions]);
  const selectedOtherIds = useMemo(() => new Set(otherIds), [otherIds]);
  const ioaOptions = useMemo(() => template ? [] : [...points]
    .filter((point) => validIoa(point.ioa))
    .sort((left, right) => left.ioa - right.ioa)
    .map((point) => ({ label: `${formatIoa(point.ioa)} · ${point.tag}`, value: point.ioa })), [points, template]);
  const firstIoaAvailable = !!template || ioaOptions.some(({ value }) => value === firstIoa);

  const deviceIds = useMemo(() => [source.conn_id, ...otherIds], [source.conn_id, otherIds]);
  useEffect(() => { void loadTags(deviceIds); }, [deviceIds, loadTags]);
  const failedIds = deviceIds.filter((id) => failedTagIds.has(id));
  const loadingTags = deviceIds.some((id) => !allConnTags.has(id) && !failedTagIds.has(id));
  const tagsReady = !loadingTags && failedIds.length === 0;
  const devices = useMemo(() => deviceIds.flatMap((id) => {
    const connection = connectionsById.get(id);
    return connection ? [{ connection, tags: allConnTags.get(id) ?? [], startIoa: startIoas.get(id) }] : [];
  }), [allConnTags, connectionsById, deviceIds, startIoas]);
  const { rows, totals, countsByDevice } = useMemo(() => {
    const planned = tagsReady && firstIoaAvailable && validIoa(firstIoa) && validIoa(stride)
      ? planIec104BatchRoutes({ sourceTags, offsets: template?.offsets, devices, destination, points, firstIoa, stride, existingRoutes })
      : [];
    const totals = emptyCounts();
    const countsByDevice = new Map<number, Counts>();
    for (const row of planned) {
      totals[row.status] += 1;
      const counts = countsByDevice.get(row.connId) ?? emptyCounts();
      counts[row.status] += 1;
      countsByDevice.set(row.connId, counts);
    }
    return { rows: planned, totals, countsByDevice };
  }, [destination, devices, existingRoutes, firstIoa, firstIoaAvailable, points, sourceTags, stride, tagsReady, template]);
  const missingCount = totals['missing-source'] + totals['missing-target'];
  const canSubmit = !routeReadState && rows.length > 0 && totals.ready > 0 && totals.conflict === 0 && (missingCount === 0 || skipMissing);

  const resetPreviewDecision = () => {
    setSkipMissing(false);
    setError('');
  };

  const updateOtherIds = (ids: number[]) => {
    setOtherIds(ids);
    const includedIds = new Set(ids);
    setStartIoas((current) => new Map([...current].filter(([id]) => includedIds.has(id))));
    resetPreviewDecision();
  };

  const moveDevice = (position: number, offset: -1 | 1) => {
    const moved = [...otherIds];
    const index = position - 1;
    const destinationIndex = index + offset;
    [moved[index], moved[destinationIndex]] = [moved[destinationIndex], moved[index]];
    updateOtherIds(moved);
  };

  const updateStartIoa = (id: number, value: number | null) => {
    setStartIoas((current) => {
      const next = new Map(current);
      if (value === null) next.delete(id);
      else next.set(id, value);
      return next;
    });
    resetPreviewDecision();
  };

  const submit = async () => {
    if (submitLock.current || !canSubmit || !validIoa(firstIoa) || !validIoa(stride)) return;
    submitLock.current = true;
    setSubmitting(true);
    setError('');
    try {
      await onCreate({ deviceIds: devices.map(({ connection }) => connection.conn_id), firstIoa, stride, startIoas, previewRows: rows });
    } catch (cause) {
      setSkipMissing(false);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitLock.current = false;
      setSubmitting(false);
    }
  };

  const deviceRows = useMemo(() => devices.map(({ connection, startIoa }, index) => ({
    connection,
    id: connection.conn_id,
    position: index,
    startIoa,
    defaultIoa: firstIoaAvailable && validIoa(firstIoa) && validIoa(stride) ? firstIoa + index * stride : null,
    counts: countsByDevice.get(connection.conn_id),
  })), [countsByDevice, devices, firstIoa, firstIoaAvailable, stride]);
  const deviceColumns: ColumnsType<(typeof deviceRows)[number]> = [
    { title: '顺序', key: 'position', width: 90, render: (_, { position }) => position + 1 },
    {
      title: '源连接', key: 'connection',
      render: (_, { connection, position }) => <Space wrap size={8}>
        <span>{connectionLabel(connection)}</span>
        {position === 0 && <Tag>样板</Tag>}
      </Space>,
    },
    {
      title: '起始 IOA', key: 'startIoa', width: 185,
      render: (_, { connection, position, startIoa, defaultIoa }) => position === 0
        ? (defaultIoa === null ? '—' : formatIoa(defaultIoa))
        : <InputNumber<number>
            aria-label={`${connectionLabel(connection)}起始 IOA`}
            value={startIoa ?? null}
            placeholder={defaultIoa === null ? '按设备步长计算' : String(defaultIoa)}
            style={{ width: '100%' }}
            min={1}
            max={MAX_IOA}
            precision={0}
            size="small"
            disabled={submitting}
            onChange={(value) => updateStartIoa(connection.conn_id, value)}
          />,
    },
    {
      title: '映射结果', key: 'counts', width: 280,
      render: (_, { counts }) => counts ? <Space size={[0, 4]} wrap>
        {routeStatuses.filter((status) => counts[status] > 0).map((status) => (
          <Tag key={status} color={statusLabels[status].color}>{statusLabels[status].label} {counts[status]}</Tag>
        ))}
      </Space> : '—',
    },
    {
      title: '调整顺序', key: 'order', fixed: 'right', width: 104,
      render: (_, { connection, position }) => position > 0 && <Space size={4}>
        <Button type="text" size="small" aria-label={`上移 ${connection.conn_name}`} icon={<ArrowUpOutlined />}
          disabled={submitting || position === 1} onClick={() => moveDevice(position, -1)} />
        <Button type="text" size="small" aria-label={`下移 ${connection.conn_name}`} icon={<ArrowDownOutlined />}
          disabled={submitting || position === deviceRows.length - 1} onClick={() => moveDevice(position, 1)} />
      </Space>,
    },
  ];
  const detailColumns: ColumnsType<Iec104BatchRow> = [
    {
      title: '源连接', key: 'connection',
      render: (_, { connId }) => {
        const connection = connectionsById.get(connId);
        return connection ? connectionLabel(connection) : connId;
      },
    },
    { title: '源点', dataIndex: 'sourceTag' },
    { title: '104 点', dataIndex: 'targetTag', render: (tag) => tag ?? '—' },
    { title: 'IOA', dataIndex: 'ioa', width: 165, render: formatIoa },
    {
      title: '结果', dataIndex: 'status', width: 128,
      filters: routeStatuses.map((status) => ({ text: statusLabels[status].label, value: status })),
      onFilter: (value, row) => row.status === value,
      render: (status: RouteStatus) => <Tag color={statusLabels[status].color}>{statusLabels[status].label}</Tag>,
    },
  ];

  return <Modal
    title="按设备批量映射到 IEC104"
    className="route-batch-modal"
    open
    width={1000}
    style={{ top: 24 }}
    styles={{ body: { maxHeight: 'calc(100dvh - 160px)', overflowY: 'auto' } }}
    onCancel={() => { if (!submitLock.current) onCancel(); }}
    onOk={() => void submit()}
    okText={totals.ready > 0 ? `创建 ${totals.ready} 条路由` : '创建路由'}
    cancelText="返回"
    confirmLoading={submitting}
    okButtonProps={{ disabled: !canSubmit || submitting }}
    cancelButtonProps={{ disabled: submitting }}
    closable={!submitting}
    keyboard={!submitting}
    mask={{ closable: false }}
  >
    <Flex vertical gap={12}>
      {routeReadState}
      <Space wrap split={<Text type="secondary">→</Text>}>
        <Text><Text type="secondary">样板源连接 </Text>{connectionLabel(source)}（{sourceTags.length} 个点）</Text>
        <Text><Text type="secondary">目标连接 </Text>{connectionLabel(destination)}</Text>
      </Space>
      <Flex gap={12} wrap>
        <Flex vertical gap={4} flex="1 1 260px">
          <Text strong>其他源连接</Text>
          <Select<number[], (typeof connectionOptions)[number]>
            aria-label="其他源连接"
            mode="multiple"
            showSearch={{
              searchValue: connectionSearch,
              onSearch: setConnectionSearch,
              filterOption: (_, option) => option !== undefined && matchedIds.has(option.value),
            }}
            allowClear
            value={otherIds}
            options={connectionOptions}
            disabled={submitting}
            placeholder="搜索并选择其他逆变器连接"
            notFoundContent="没有符合条件的连接"
            maxTagCount={1}
            onChange={updateOtherIds}
            popupRender={(menu) => <>
              <div style={{ padding: '4px 8px' }} onMouseDown={(event) => event.preventDefault()}>
                <Button size="small" type="text" disabled={!matchedOptions.some((option) => !selectedOtherIds.has(option.value))}
                  onClick={() => updateOtherIds([...otherIds, ...matchedOptions.filter((option) => !selectedOtherIds.has(option.value)).map((option) => option.value)])}>
                  选中筛选结果（{matchedOptions.length}）
                </Button>
              </div>
              {menu}
            </>}
          />
        </Flex>
        <Flex vertical gap={4} flex="1 1 230px">
          <Text strong>{template ? '样板起始 IOA（最小地址）' : '104 起始点'}</Text>
          {template ? <Text>{formatIoa(template.firstIoa)}</Text> : <Select<number>
            aria-label="104 起始点"
            showSearch={{ optionFilterProp: 'label' }}
            value={firstIoa ?? undefined}
            options={ioaOptions}
            disabled={submitting}
            placeholder="选择点表中的已有点"
            status={firstIoa !== null && !firstIoaAvailable ? 'error' : undefined}
            onChange={(value) => { setSelectedIoa(value); resetPreviewDecision(); }}
          />}
        </Flex>
        <Flex vertical gap={4}>
          <Text strong>设备 IOA 步长</Text>
          <InputNumber<number> aria-label="设备 IOA 步长" min={1} max={MAX_IOA} precision={0}
            value={stride} disabled={submitting} style={{ width: 116 }}
            onChange={(value) => { setStride(value); resetPreviewDecision(); }} />
        </Flex>
      </Flex>
      {loadingTags && <Text type="secondary">正在读取所选设备的标签…</Text>}
      {failedIds.length > 0 && <Alert type="error"
        title={`${failedIds.length} 个连接的标签读取失败，请重试后核对预览。`}
        action={<Button size="small" onClick={() => void loadTags(failedIds)}>重试</Button>} />}
      {firstIoa !== null && !firstIoaAvailable && <Alert type="error" showIcon title="起始点已从 104 点表移除，请重新选择。" />}
      {error && <div ref={errorMessage} tabIndex={-1}><Alert type="error" showIcon title={error} /></div>}
      <Text type="secondary">
        {template ? '沿用样板配对，保留各目标点相对最小 IOA 的地址偏移。' : '按源点顺序连续分配地址。'}
        单台起始 IOA 留空时按设备顺序和步长计算。
      </Text>
      <Tabs size="small" items={[
        {
          key: 'devices', label: `设备顺序（${deviceRows.length}）`,
          children: <Table virtual size="small" rowKey="id" columns={deviceColumns} dataSource={deviceRows}
            scroll={{ x: 900, y: 320 }} pagination={false} />,
        },
        {
          key: 'details', label: `映射明细（${rows.length}）`,
          children: <Table virtual size="small" rowKey={(row) => `${row.connId}:${row.sourceTag}`}
            columns={detailColumns} dataSource={rows} scroll={{ x: 820, y: 320 }} pagination={false}
            locale={{ emptyText: !tagsReady ? '等待获取设备标签' : template ? '请填写设备 IOA 步长' : '请选择 104 起始点并填写设备 IOA 步长' }} />,
        },
      ]} />
      {totals.conflict > 0 && <Alert type="error" showIcon
        title={`有 ${totals.conflict} 条映射冲突，请在映射明细中查看并调整对应设备或地址。`} />}
      {missingCount > 0 && <Alert type="warning" showIcon
        title={`${totals['missing-source']} 条缺少源点，${totals['missing-target']} 条缺少 104 点。`}
        description={<Checkbox checked={skipMissing} disabled={submitting || totals.ready === 0}
          onChange={(event) => setSkipMissing(event.target.checked)}>跳过缺点，只创建可用路由</Checkbox>} />}
    </Flex>
  </Modal>;
}
