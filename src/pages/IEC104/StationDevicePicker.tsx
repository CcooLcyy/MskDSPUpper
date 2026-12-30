import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, Select, Spin, Typography } from 'antd';
import type { DcConnectionInfo } from '../../adapters';
import { captureModbusTarget, loadRouteOriginDevices, type RouteOriginDevice } from '../../features/modbus-templates/route-origin';
import { formatErrorText } from '../../utils/runtime-restart';
import type { RouteTarget } from './point-route-service';
import { readStationDirectory } from './station-route-directory';
import { parseDeviceOrder } from './station-route-match';

interface Props {
  target: RouteTarget & { isCurrent: () => boolean };
  previous: RouteOriginDevice[];
  onLoaded: (devices: RouteOriginDevice[]) => void;
  onChange: () => void;
}

const cellText = (d: DcConnectionInfo) => d.module_name + '\t' + d.conn_name;

export default function StationDevicePicker({ target, previous, onLoaded, onChange }: Props) {
  const [context] = useState<() => boolean>(captureModbusTarget);
  const [directory, setDirectory] = useState<DcConnectionInfo[]>();
  const [error, setError] = useState('');
  const [request, setRequest] = useState(0);
  const [busy, setBusy] = useState(false);
  const [incomplete, setIncomplete] = useState<RouteOriginDevice[]>();
  const [text, setText] = useState(() => previous.map(d => cellText(d.connection)).join('\n'));
  const [search, setSearch] = useState('');
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    let live = true;
    const current = () => live && context() && target.isCurrent();
    readStationDirectory(target, current).then(rows => {
      if (current()) setDirectory(rows);
    }).catch(cause => {
      if (live && target.isCurrent()) setError(formatErrorText(cause) || '读取设备目录失败');
    });
    return () => { live = false; active.current = false; };
  }, [context, request, target]);

  const order = useMemo<{ items: DcConnectionInfo[]; error?: string }>(() => {
    if (!directory || !text.trim()) return { items: [] };
    try {
      return { items: parseDeviceOrder(text, directory) };
    } catch (cause) {
      return { items: [], error: formatErrorText(cause) };
    }
  }, [text, directory]);
  const chosen = new Set(order.items.map(d => d.conn_id));
  const options = (directory ?? []).filter(d => !chosen.has(d.conn_id)
    && cellText(d).toLowerCase().includes(search.trim().toLowerCase()));
  const change = (value: string) => { setText(value); setError(''); setIncomplete(undefined); onChange(); };
  const append = (items: DcConnectionInfo[]) => change([text.replace(/[\r\n]+$/, ''), ...items.map(cellText)].filter(Boolean).join('\n'));
  const load = async () => {
    if (busy || !order.items.length) return;
    setBusy(true);
    setIncomplete(undefined);
    setError('');
    const current = () => active.current && context() && target.isCurrent();
    try {
      const devices = await loadRouteOriginDevices(order.items, current);
      if (!current()) return;
      const failures = devices.filter(d => d.unavailable);
      if (previous.length && failures.length) {
        setIncomplete(devices);
        setError(failures.length + ' 台设备未能读取，原匹配仍保留。请重新读取或明确跳过失败设备，跳过后可能清除相应的来源选择。');
      } else onLoaded(devices);
    } catch (cause) {
      if (active.current && target.isCurrent()) setError(formatErrorText(cause) || '读取设备点表失败，请重试');
    } finally {
      if (active.current && target.isCurrent()) setBusy(false);
    }
  };
  if (!directory) return error
    ? <Alert showIcon type="error" title={error} action={<Button size="small"
      onClick={() => { setError(''); setRequest(request + 1); }}>重新读取</Button>} />
    : <Spin tip="正在读取采集连接"><div style={{ height: 120 }} /></Spin>;
  if (!directory.length) return <Alert type="info" showIcon title="当前设备没有可选的 Modbus RTU 或 TCP 采集连接。" />;

  return <div className="iec104-match-stack">
    <Typography.Text>按 104 点组顺序排列采集连接。可从表格粘贴一列完整连接名，重名时粘贴模块和连接名两列。</Typography.Text>
    <div className="iec104-match-tools">
      <Input allowClear placeholder="筛选连接名或模块" aria-label="筛选采集连接" value={search}
        style={{ width: 200 }} disabled={busy} onChange={e => setSearch(e.target.value)} />
      <Select<number> value={undefined} placeholder="逐台追加设备" aria-label="逐台追加采集连接" disabled={busy}
        style={{ width: 256 }} showSearch={{ optionFilterProp: 'label' }}
        options={options.map(d => ({ value: d.conn_id, label: d.module_name + ' / ' + d.conn_name }))}
        onChange={id => append(options.filter(d => d.conn_id === id))} />
      <Button disabled={busy || !options.length || !!order.error} onClick={() => append(options)}>
        按目录顺序追加 {options.length} 台
      </Button>
    </div>
    <label htmlFor="iec104-device-order">设备顺序 · 每行一台，遥信和遥测共用</label>
    <Input.TextArea id="iec104-device-order" rows={7} disabled={busy} wrap="off"
      placeholder="粘贴设备顺序或从上方追加设备" value={text} onChange={event => change(event.target.value)} />
    {(order.error || error) && <Alert type="error" showIcon title={order.error || error}
      description={incomplete?.filter(d => d.unavailable).map(d => d.connection.conn_name).join('、')}
      action={incomplete && <Button size="small" onClick={() => onLoaded(incomplete)}>跳过失败设备</Button>} />}
    <div className="iec104-match-tools">
      <Button type="primary" disabled={!order.items.length} loading={busy} onClick={() => void load()}>
        读取设备分组{order.items.length ? '（' + order.items.length + ' 台）' : ''}
      </Button>
      <Typography.Text type="secondary">只读取所选设备。全部读取点配置相同的设备自动归组，写入点不参与分组。</Typography.Text>
    </div>
  </div>;
}
