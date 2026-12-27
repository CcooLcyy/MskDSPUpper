import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';
import { Alert, App, Button, Input, Modal, Progress, Radio, Segmented, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { invoke } from '@tauri-apps/api/core';
import { api } from '../../../adapters';
import type { ModbusLinkInfo, ModbusPoint, ModbusRtuWriteResult } from '../../../adapters';
import { usePlatformAuth } from '../../../auth/platform-auth-context';
import type { PointTableOwner } from '../../../components/protocol/point-table-owner';
import { useAppMode } from '../../../offline/app-mode-context';
import { getAppMode } from '../../../offline/mode';
import { readDataCenterConnections } from '../../../utils/data-center-reads';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../../utils/module-ops-connection';
import { formatErrorText, RUNNING_STATE } from '../../../utils/runtime-restart';
import { getMinimumAddress, MODBUS_DATA_TYPE, MODBUS_FUNCTION } from '../modbus-form-rules';
import {
  canRetryWrite, portName, prepareWriteTarget, previewWrite, sendWrites, writeSelectionError,
} from '../write-point';
import type { WriteTarget } from '../write-point';
import './write-point.css';

interface Props {
  link: ModbusLinkInfo;
  links: ModbusLinkInfo[];
  point: ModbusPoint;
  revision: number;
  owner: PointTableOwner;
  ready: boolean;
  onClose: () => void;
}

type Phase = 'edit' | 'review' | 'sending' | 'done';
type Row = { link: ModbusLinkInfo; target?: WriteTarget; issue?: string };
type Receipt = ModbusRtuWriteResult | 'sending';
const { Text } = Typography;
const connectionOrder = new Intl.Collator('zh-CN', { numeric: true });
const rowId = (row: Row) => row.link.conn_id;
const statusLabels = {
  accepted: ['success', '写应答成功'], rejected: ['error', '写入失败'],
  unknown: ['warning', '结果未确认'], not_sent: ['default', '未发送'],
};

async function deviceLabel(endpoint?: string) {
  const status = await invoke<{
    remote: boolean; device_id: string | null; active: boolean; manager_addr: string; endpoint: string | null;
  }>('remote_connection_status');
  if (!status.remote) return '现场直连 · ' + status.manager_addr;
  if (!status.active || !status.device_id || !endpoint || status.endpoint !== endpoint) {
    throw Error('远程设备连接已失效，请重新连接');
  }
  const list = await invoke<Array<{
    device_id: string; display_name: string; online: boolean; allow_grpc: boolean;
  }>>('remote_list_devices', { deviceId: status.device_id });
  const device = list.find(item => item.device_id === status.device_id);
  if (!device?.allow_grpc) throw Error('当前平台设备不可访问或未授权 gRPC');
  if (!device.online) throw Error('当前平台设备离线');
  return device.display_name ? device.display_name + ' · ' + status.device_id : status.device_id;
}

function WriteNavigationGuard() {
  const blocker = useBlocker(true);
  const { message } = App.useApp();
  useEffect(() => {
    if (blocker.state === 'blocked') {
      blocker.reset();
      message.warning('正在写入，请等待回执或停止后续下发');
    }
  }, [blocker, message]);
  return null;
}

function displayPreview(point: ModbusPoint, value: string) {
  try { return { preview: previewWrite(point, value), error: '' }; }
  catch (cause) { return { preview: null, error: formatErrorText(cause) }; }
}

export default function WritePointModal({ link, links, point, revision, owner, ready, onClose }: Props) {
  const { desktopRuntime } = useAppMode();
  const { snapshot } = usePlatformAuth();
  const [endpoint] = useState(snapshot.settings?.grpc_endpoint);
  const router = useContext(UNSAFE_DataRouterContext);
  const connection = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [phase, setPhase] = useState<Phase>('edit');
  const [device, setDevice] = useState('');
  const [single, setSingle] = useState<WriteTarget>();
  const [others, setOthers] = useState<Row[]>();
  const [batch, setBatch] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [selected, setSelected] = useState<number[]>([link.conn_id]);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [receipts, setReceipts] = useState<Record<number, Receipt>>({});
  const [retry, setRetry] = useState<number[]>([]);
  const [stopping, setStopping] = useState(false);
  const mounted = useRef(false);
  const submitting = useRef(false);
  const readingBatch = useRef(false);
  const stopped = useRef(false);
  const current = () => mounted.current && owner.isCurrent() && getAppMode() === 'online'
    && getModuleOpsConnectionChange().revision === revision && !getModuleOpsConnectionChange().pending;
  const blocked = !ready || connection.pending > 0 || connection.revision !== revision
    || endpoint !== snapshot.settings?.grpc_endpoint;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; stopped.current = true; };
  }, []);
  useLayoutEffect(() => { if (blocked) stopped.current = true; }, [blocked]);

  useEffect(() => {
    let active = true;
    queueMicrotask(async () => {
      if (!active || !owner.isCurrent() || getModuleOpsConnectionChange().revision !== revision) return;
      try {
        const [context, label] = await Promise.all([
          api.getModbusRtuTemplateContext(owner.connName),
          desktopRuntime ? deviceLabel(endpoint) : '浏览器开发模式 · 不发送实际命令',
        ]);
        if (!active || !owner.isCurrent() || getModuleOpsConnectionChange().revision !== revision) return;
        setSingle(prepareWriteTarget(link, point, context));
        setDevice(label);
      } catch (cause) {
        if (active) setError(formatErrorText(cause));
      }
    });
    return () => { active = false; };
  }, [desktopRuntime, endpoint, link, owner, point, revision]);

  const changeScope = async (multiple: boolean) => {
    if (readingBatch.current || !single || !current() || blocked) return;
    setBatch(multiple);
    setError('');
    if (!multiple || others) return;
    readingBatch.current = true;
    setScanning(true);
    const candidates = links.filter(l => l.conn_id !== link.conn_id && l.config)
      .sort((a, b) => connectionOrder.compare(a.config!.conn_name, b.config!.conn_name));
    // 先给出全部连接的位置。后台分批核对完整上下文，未核对完成时不开放选择或下发。
    const rows: Row[] = candidates.map(link => ({ link }));
    setOthers(rows.slice());
    try {
      let start = 0;
      while (start < candidates.length && current()) {
        const group = candidates.slice(start, start + (start ? 32 : 8));
        const results = await readDataCenterConnections(group, async candidate => {
          if (candidate.state !== RUNNING_STATE) throw Error('连接未运行');
          const context = await api.getModbusRtuTemplateContext(candidate.config!.conn_name);
          return prepareWriteTarget(candidate, point, context, single);
        }, current);
        if (!results || !current()) return;
        results.forEach((result, i) => {
          rows[start + i] = result.status === 'fulfilled'
            ? { link: result.value.link, target: result.value }
            : { link: group[i], issue: formatErrorText(result.reason) };
        });
        start += group.length;
        setOthers(rows.slice());
      }
    } finally {
      readingBatch.current = false;
      if (mounted.current) setScanning(false);
    }
  };

  const rows = useMemo<Row[]>(() => [
    { link: single?.link ?? link, target: single }, ...(batch ? others ?? [] : []),
  ], [single, link, batch, others]);
  const checked = useMemo(() => rows.filter(row => row.target || row.issue !== undefined).length, [rows]);
  const eligible = useMemo(() => rows.filter(row => row.target), [rows]);
  const chosen = useMemo(() => {
    if (!batch) return eligible;
    const ids = new Set(selected);
    return eligible.filter(row => ids.has(rowId(row)));
  }, [batch, eligible, selected]);
  const planned = useMemo(() => {
    if (!retry.length) return chosen;
    const ids = new Set(retry);
    return chosen.filter(row => ids.has(rowId(row)));
  }, [retry, chosen]);
  const { preview, error: validation } = displayPreview(point, value);
  const failed = chosen.filter(row => {
    const receipt = receipts[rowId(row)];
    return receipt !== 'sending' && canRetryWrite(receipt);
  });
  const editing = phase === 'edit';
  const reviewing = phase === 'review';
  const sending = phase === 'sending';
  const complete = phase === 'done';
  const targets = useMemo(() => planned.map(row => row.target!), [planned]);
  const selectionError = useMemo(() => writeSelectionError(targets), [targets]);
  const valid = !blocked && !!preview && !!single && !scanning && checked === rows.length && targets.length > 0 && !selectionError;
  const close = () => { if (!submitting.current) onClose(); };
  const review = (ids: number[] = []) => {
    if (!valid || !current() || readingBatch.current || submitting.current) return;
    setRetry(ids);
    setError('');
    setPhase('review');
  };
  const submit = async () => {
    if (!reviewing || !valid || !preview || !current() || readingBatch.current || submitting.current) return;
    submitting.current = true;
    stopped.current = false;
    setStopping(false);
    setPhase('sending');
    setError('');
    setReceipts(previous => {
      const next = { ...previous };
      for (const row of planned) delete next[rowId(row)];
      return next;
    });
    // 同一帧内的多台回执只触发一轮结果表更新。完成前主动提交最后一批。
    let pending: Record<number, Receipt> = {};
    let frame: number | undefined;
    const flush = () => {
      frame = undefined;
      const updates = pending;
      pending = {};
      if (mounted.current && owner.isCurrent() && Object.keys(updates).length) {
        setReceipts(previous => ({ ...previous, ...updates }));
      }
    };
    try {
      await sendWrites(targets, preview.value, {
        current, stopped: () => stopped.current,
        send: input => api.modbusRtuWritePoint(input),
        report: (id, result) => {
          if (result !== 'sending') console.info('Modbus RTU 手动写点回执', {
            连接编号: id, 标签: point.tag, 工程量: preview.value, 结果: result.status, 请求编号: result.request_id,
          });
          if (!mounted.current || !owner.isCurrent()) return;
          pending[id] = result;
          if (frame === undefined && typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(flush);
        },
      });
    } catch (cause) {
      if (current()) setError(formatErrorText(cause));
    } finally {
      if (frame !== undefined) cancelAnimationFrame(frame);
      flush();
      submitting.current = false;
      if (mounted.current) {
        setPhase('done');
        setRetry([]);
      }
    }
  };

  const completed = Object.values(receipts).filter(item => item !== 'sending');
  const accepted = completed.filter(result => result.status === 'accepted').length;
  const unknown = completed.filter(result => result.status === 'unknown').length;
  const bool = point.data_type === MODBUS_DATA_TYPE.BOOL;
  const fc = point.function === MODBUS_FUNCTION.WRITE_SINGLE_COIL ? '05'
    : point.function === MODBUS_FUNCTION.WRITE_SINGLE_REGISTER ? '06' : '10';
  const config = link.config!;
  const parameters = single?.parameters;
  const columns: ColumnsType<Row> = [
    { title: '连接', width: 120, fixed: 'left', render: (_, row) => <Text strong>{row.link.config?.conn_name}</Text> },
    { title: '串口', width: 128, render: (_, row) => portName(row.link.config!) },
    { title: '从站', width: 60, render: (_, row) => row.link.config?.device_id },
    { title: sending || complete ? '写入结果' : '核对结果', render: (_, row) => {
      if (!row.target) return <Text type="secondary">{row.issue ?? '等待核对'}</Text>;
      if (editing || reviewing) return row.link.communication_state === 1
        ? <Text type="success">写点匹配</Text> : <Text type="warning">写点匹配，通信状态待确认</Text>;
      const result = receipts[rowId(row)];
      if (!result) return <Text type="secondary">{sending ? '等待下发' : '未发送'}</Text>;
      if (result === 'sending') return <Tag color="processing">下发中</Tag>;
      const [color, label] = statusLabels[result.status];
      return <Space size={[4, 2]} wrap>
        <Tooltip title={result.request_id || undefined}><Tag color={color}>{label}</Tag></Tooltip>
        {result.status !== 'accepted' && <Text>{result.reason}</Text>}
        {complete && canRetryWrite(result) && <Button size="small" type="link" disabled={!valid}
          onClick={() => review([rowId(row)])}>重试</Button>}
      </Space>;
    } },
  ];

  const footer = sending ? <Button disabled={stopping} onClick={() => {
    stopped.current = true;
    setStopping(true);
  }}>{stopping ? '等待已发命令返回' : '停止后续下发'}</Button> : complete ? <Space wrap>
    {failed.length > 1 && <Button disabled={!valid} onClick={() => review(failed.map(rowId))}>重试失败项（{failed.length}）</Button>}
    <Button type="primary" onClick={close}>关闭</Button>
  </Space> : reviewing ? <Space wrap>
    <Button onClick={() => { setPhase(retry.length ? 'done' : 'edit'); setRetry([]); }}>返回</Button>
    <Button type="primary" danger disabled={!valid} onClick={() => void submit()}>确认下发（{planned.length} 台）</Button>
  </Space> : <Space wrap>
    <Button onClick={close}>取消</Button>
    <Button type="primary" disabled={!valid} onClick={() => review()}>核对写入（{chosen.length} 台）</Button>
  </Space>;

  return <Modal open width={760} centered className="modbus-write-modal" footer={footer}
    title={editing ? '设置写点' : reviewing ? (retry.length ? '核对重试设备' : '核对写入') : sending ? '正在写入' : '写入结果'}
    keyboard={!sending} maskClosable={false} closable={!sending} onCancel={close}>
    {sending && router && <WriteNavigationGuard />}
    {blocked && <Alert showIcon type="error" title="当前设备或连接列表已变化，请关闭并重新核对。已发出的命令请先确认现场结果。" />}
    {error && <Alert showIcon type="error" title={error} />}
    {!single && !error && !blocked && <Spin tip="正在核对连接和点表"><div style={{ height: 100 }} /></Spin>}
    {single && <>
      <div className="modbus-write-point">
        <Text type="secondary">{device}</Text>
        <Space wrap>
          <Text strong>{point.tag}</Text>
          <Tag color="blue">FC{fc}</Tag>
          <Text>地址 {point.address}（{getMinimumAddress(config.address_base)} 基）</Text>
          <Text>{['', 'BOOL', 'UINT16', 'UINT32', 'INT16', 'INT32'][point.data_type]}</Text>
          {parameters && <Text type="secondary">倍率 {parameters.scale} · 偏移 {parameters.offset}</Text>}
        </Space>
        {single.note && <Text type="secondary">{single.note}</Text>}
      </div>
      {editing ? <>
        <div className="modbus-write-entry">
          <div>
            <Text strong>{bool ? '写入状态' : '工程量'}{single.unit && '（' + single.unit + '）'}</Text>
            {bool ? <Radio.Group value={value} onChange={event => setValue(event.target.value)}
              options={[{ value: 'true', label: '真（1）' }, { value: 'false', label: '假（0）' }]} />
              : <Input aria-label="写入工程量" autoFocus autoComplete="off" value={value}
                placeholder="输入工程量" suffix={single.unit} onChange={event => setValue(event.target.value)}
                status={value && validation ? 'error' : undefined} />}
          </div>
          <Segmented options={['当前连接', '批量设置']} disabled={scanning || blocked}
            value={batch ? '批量设置' : '当前连接'} onChange={scope => void changeScope(scope === '批量设置')} />
        </div>
        {value && validation && <Text type="danger">{validation}</Text>}
      </> : null}
      {preview && <div className="modbus-write-preview">
        <Text>工程量 <b>{bool ? preview.display : preview.value} {single.unit}</b></Text>
        <Text>原始值 <b>{preview.raw}</b></Text>
        {preview.rounded && <Text type="warning">取整后对应 {preview.display} {single.unit}</Text>}
      </div>}
      {editing && batch && <Text type="secondary">{scanning ? '正在核对其他连接的点表，已核对 ' + checked + ' / ' + rows.length + ' 台'
        : '可选 ' + eligible.length + ' 台，共 ' + rows.length + ' 台。只可选择写点定义和来源一致的连接。'}</Text>}
      {selectionError && <Text type="danger">{selectionError}</Text>}
      {reviewing && <Alert showIcon type="warning" title="请避开自动调节。手动写入可能中止同一连接上一条控制命令的重试或回读。"
        description="系统只校验编码范围，请核对设备允许的取值。每台设备独立执行，已成功的写入不会回滚。" />}
      {(sending || complete) && <div role="status">
        <Space wrap>
          <Text strong>已完成 {completed.length} / {chosen.length}</Text>
          <Text type="success">成功 {accepted}</Text>
          <Text type="danger">失败或未发送 {failed.length}</Text>
          <Text type="warning">未确认 {unknown}</Text>
        </Space>
        {sending && <Progress percent={Math.round(100 * completed.length / chosen.length)} showInfo={false} />}
      </div>}
      <Table<Row> virtual rowKey={rowId} size="small" pagination={false} columns={columns}
        dataSource={editing ? rows : reviewing ? planned : chosen}
        scroll={{ x: 570, y: 235 }}
        rowSelection={editing && batch ? {
          fixed: true,
          selectedRowKeys: selected, getCheckboxProps: row => ({ disabled: !row.target || scanning || blocked }),
          onChange: keys => setSelected(keys.map(Number)),
        } : undefined} />
      {complete && <Alert type={unknown ? 'warning' : 'info'} showIcon
        title={unknown ? '部分写入结果未确认，请核实现场状态，避免重复下发。' : '写应答成功仅表示收到设备应答，实际值需要单独回读。'} />}
    </>}
  </Modal>;
}
