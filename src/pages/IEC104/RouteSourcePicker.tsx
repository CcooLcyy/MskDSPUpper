import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Button, Typography } from 'antd';
import { api, resolveApiImplementation } from '../../adapters';
import type { DcConnectionInfo, DcEndpoint } from '../../adapters';
import WindowSelect from '../../components/WindowSelect';
import {
  formatProtocolRealtimeTimestamp, formatProtocolRealtimeValue, renderProtocolRealtimeQuality,
} from '../../components/protocol/protocol-realtime';
import { useCapability } from '../../offline/use-capability';
import { getWorkspaceDraftIdentity, subscribeWorkspace } from '../../offline/workspace/store';
import { queryConnectionPage, queryTagPage } from '../../services/data-center-pages';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { canChooseRouteSource, createRouteSourceReader, isInternalSource, type RouteSourceSnapshot } from './route-source-readings';
import type { SourceChoice } from './route-workspace';
import './route-source-picker.css';

type Device = ReturnType<typeof getModuleOpsConnectionChange>;
type Props = {
  target: { connName: string; connId: number };
  value?: SourceChoice;
  onChange: (value: SourceChoice | undefined, fillEmpty?: boolean) => void;
  unassigned: number;
  disabled?: boolean;
  label: string;
  realtime: boolean;
};

const readers = new WeakMap<Device, ReturnType<typeof createRouteSourceReader>>();

function readerFor(device: Device) {
  let reader = readers.get(device);
  if (!reader) {
    const implementation = resolveApiImplementation();
    reader = createRouteSourceReader(queryConnectionPage, (id, tags) => api.dcGetSourceLatest(id, tags),
      () => !device.pending && device === getModuleOpsConnectionChange() && implementation === resolveApiImplementation());
    readers.set(device, reader);
  }
  return reader;
}

function OnlineSourceValue({ value, device }: { value: DcEndpoint; device: Device }) {
  const { conn_id, module_name, conn_name, tag } = value;
  const [result, setResult] = useState<RouteSourceSnapshot>();
  useEffect(() => readerFor(device).subscribe({ conn_id, module_name, conn_name, tag }, setResult),
    [device, conn_id, module_name, conn_name, tag]);

  if (!result) return <Typography.Text type="secondary">正在读取源值…</Typography.Text>;
  if (result.error) return <div className="iec104-source-reading">
    <Typography.Text type="danger">源值读取失败，{result.error}</Typography.Text>
    <Button type="link" size="small" onClick={() => readerFor(device).retry()}>重试</Button>
  </div>;
  const { update } = result;
  if (!update) return <Typography.Text type="secondary">源值 — 暂无采样</Typography.Text>;
  return <div className="iec104-source-reading">
    <span>源值 <strong>{update.value == null ? '— 无值' : formatProtocolRealtimeValue(update.value)}</strong></span>
    <Typography.Text type="secondary">
      {update.ts_ms > 0
        ? new Date(update.ts_ms).toLocaleDateString('zh-CN') + ' ' + formatProtocolRealtimeTimestamp(update.ts_ms)
        : '时间未知'}
    </Typography.Text>
    {renderProtocolRealtimeQuality(update.quality)}
    {!!update.quality_flags && <Typography.Text type="warning">品质标志 0x{update.quality_flags.toString(16).toUpperCase()}</Typography.Text>}
  </div>;
}

export function RouteSourcePreview({ value, realtime }: { value: DcEndpoint; realtime: boolean }) {
  const enabled = useCapability('realtime');
  const device = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [initial] = useState(getModuleOpsConnectionChange);
  if (isInternalSource(value)) return <Typography.Text type="secondary">控制编排内部来源，未读取源值</Typography.Text>;
  if (!enabled || !realtime) return <Typography.Text type="secondary">
    {enabled ? '源值 — 未启用实时读取' : '源值 — 离线无实时值'}
  </Typography.Text>;
  if (device.pending || device !== initial) return <Typography.Text type="warning">设备已切换，请重新核对来源</Typography.Text>;
  return <OnlineSourceValue key={JSON.stringify([value.module_name, value.conn_name, value.conn_id, value.tag])}
    value={value} device={device} />;
}

const connectionLabel = (item: DcConnectionInfo | DcEndpoint) => item.module_name + ' / ' + item.conn_name;

export default function RouteSourcePicker({ target, value, onChange, unassigned, label, disabled, realtime }: Props) {
  const device = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const workspace = useSyncExternalStore(subscribeWorkspace, getWorkspaceDraftIdentity, getWorkspaceDraftIdentity);
  const [initial] = useState(() => ({ device, workspace, implementation: resolveApiImplementation() }));
  const endpoint = value && 'tag' in value ? value : undefined;
  const moduleName = value?.module_name;
  const connName = value?.conn_name;
  const id = value?.conn_id;
  const { connName: targetName, connId: targetId } = target;
  const current = useCallback(() => !initial.device.pending && initial.device === getModuleOpsConnectionChange()
    && initial.workspace === getWorkspaceDraftIdentity() && initial.implementation === resolveApiImplementation(), [initial]);
  const connections = useCallback(async (offset: number, limit: number, search: string) => {
    if (!current()) throw new Error('设备已切换，请重新选择');
    const page = await queryConnectionPage({ offset, limit, search, hideInternal: true });
    if (!current()) throw new Error('设备已切换，请重新选择');
    return page;
  }, [current]);
  const points = useCallback(async (offset: number, limit: number, search: string) => {
    if (!moduleName || !connName) return { items: [], total: 0 };
    if (!current()) throw new Error('设备已切换，请重新选择');
    // 先核对归属，再只按标签搜索，防止搜数字时连接名或连接编号命中全部点位。
    const page = await queryConnectionPage({ offset: 0, limit: 2, moduleName, connNames: [connName], hideInternal: true });
    const owner = page.items[0];
    if (!current() || page.total !== 1 || !owner || owner.module_name !== moduleName || owner.conn_name !== connName
      || (id && id !== owner.conn_id) || !canChooseRouteSource(owner, { connName: targetName, connId: targetId })) {
      throw new Error('来源连接已变化，请重新选择');
    }
    const tags = await queryTagPage({ connId: owner.conn_id, offset, limit, search });
    if (!current()) throw new Error('设备已切换，请重新选择');
    return { ...tags, items: tags.items.map(tag => ({
      module_name: moduleName, conn_name: connName, conn_id: owner.conn_id, tag,
    })) };
  }, [moduleName, connName, id, current, targetName, targetId]);

  if (device.pending || device !== initial.device || workspace !== initial.workspace) {
    return <Typography.Text type="warning">设备或工作区已切换，请重新选择来源</Typography.Text>;
  }
  return <div className="iec104-source-picker">
    <div className="iec104-source-fields">
      <div>
        <Typography.Text type="secondary">来源连接</Typography.Text>
        <WindowSelect<DcConnectionInfo, number> read={connections} getValue={item => item.conn_id}
          getLabel={item => connectionLabel(item) + (canChooseRouteSource(item, target) ? '' : '（不可选）')}
          getDisabled={item => !canChooseRouteSource(item, target)} disabled={disabled}
          placeholder="搜索模块或连接" aria-label={label + '来源连接'}
          allowClear value={id} selectedLabel={value && connectionLabel(value)}
          onChange={(_, item) => {
            if (!current() || (item && !canChooseRouteSource(item, target))) return;
            if (!item) onChange(undefined);
            else if (id !== item.conn_id || moduleName !== item.module_name || connName !== item.conn_name) {
              onChange({ module_name: item.module_name, conn_name: item.conn_name, conn_id: item.conn_id });
            }
          }} />
      </div>
      <div>
        <Typography.Text type="secondary">来源标签</Typography.Text>
        <WindowSelect<DcEndpoint, string> key={JSON.stringify([moduleName, connName, id])} read={points}
          getValue={item => item.tag} getLabel={item => item.tag} disabled={disabled || !value}
          placeholder={value ? '搜索标签' : '请先选择连接'} aria-label={label + '来源标签'}
          allowClear value={endpoint?.tag} selectedLabel={endpoint?.tag}
          onChange={(_, item) => {
            if (!current()) return;
            onChange(item ?? (value?.conn_id
              ? { conn_id: value.conn_id, module_name: value.module_name, conn_name: value.conn_name } : undefined));
          }} />
      </div>
    </div>
    {value && unassigned > 0 && <Button size="small" type="link" disabled={disabled}
      onClick={() => { if (current()) onChange(value, true); }}>其余 {unassigned} 个未选点沿用此连接</Button>}
    {endpoint && <RouteSourcePreview value={endpoint} realtime={realtime} />}
  </div>;
}
