import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { Space, Tag } from 'antd';
import type { DcConnectionInfo, DcEndpoint } from '../../adapters';
import { api } from '../../adapters';
import { queryConnectionPage, queryPointPage } from '../../services/data-center-pages';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { controlEndpointKey } from '../../utils/control-mapping-editor';
import { AGC_COMMUNICATION_STATE_TAG } from '../../utils/agc-member-bindings';
import WindowSelect from '../WindowSelect';
import WindowedChunks from '../WindowedChunks';
import { loadBooleanSourceTags } from './useControlMappings';

export type GroupIdentity = { moduleName: string; groupName: string };

const isLocal = (item: DcConnectionInfo | DcEndpoint, group: GroupIdentity) =>
  group.moduleName === item.module_name && group.groupName.trim() === item.conn_name;

const describe = (point: DcEndpoint) => [point.module_name, point.conn_name, point.tag].join(' / ');

type Row = { endpoint: DcEndpoint; disabled: boolean };
interface Props {
  group: GroupIdentity;
  label: string;
  disabled: boolean;
  selected: DcEndpoint[];
  onChange: (endpoints: DcEndpoint[]) => void;
  connectionFirst?: boolean;
  booleanOnly?: boolean;
  excludeHeartbeat?: boolean;
  placeholder?: string;
}

export default function PagedEndpointSelect({
  group, selected, label, disabled, onChange, connectionFirst, booleanOnly, excludeHeartbeat, placeholder,
}: Props) {
  const [connection, setConnection] = useState<DcConnectionInfo>();
  const device = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const moduleName = connectionFirst ? connection?.module_name ?? selected[0]?.module_name : undefined;
  const connName = connectionFirst ? connection?.conn_name ?? selected[0]?.conn_name : undefined;
  const connectionId = connection?.conn_id;
  const multiple = !connectionFirst || selected.length > 1;
  const connections = useCallback(async (offset: number, limit: number, search: string) => {
    if (device.pending || device !== getModuleOpsConnectionChange()) throw new Error('设备已切换，请重新选择');
    const page = await queryConnectionPage({ offset, limit, search });
    if (device !== getModuleOpsConnectionChange()) throw new Error('设备已切换，请重新选择');
    return page;
  }, [device]);
  const read = useMemo(() => {
    let links: ReturnType<typeof api.iec104ListLinks> | undefined;
    const readLinks = () => {
      links ??= api.iec104ListLinks().catch(error => {
        links = undefined;
        throw error;
      });
      return links;
    };
    const isCurrent = () => !device.pending && device === getModuleOpsConnectionChange();
    return async (offset: number, limit: number, search: string) => {
      if (connectionFirst && (!connName || !moduleName)) return { items: [], total: 0 };
      if (!isCurrent()) throw new Error('设备已切换，请重新选择');
      const page = await queryPointPage({
        offset, limit, search, moduleName, connNames: connName ? [connName] : undefined,
        connIds: connectionId === undefined ? undefined : [connectionId],
      });
      if (!isCurrent()) throw new Error('设备已切换，请重新选择');
      const first = page.items[0];
      if (connectionFirst && page.items.some(point => point.moduleName !== moduleName
        || point.connName !== connName || point.connId !== (connectionId ?? first.connId))) {
        throw new Error('连接已变化，请重新选择');
      }
      const allowed = booleanOnly && first && connectionFirst
        ? new Set(await loadBooleanSourceTags({
          conn_id: first.connId, module_name: first.moduleName, conn_name: first.connName,
        }, readLinks, isCurrent, page.items.map(item => item.tag))) : undefined;
      if (!isCurrent()) throw new Error('设备已切换，请重新选择');
      return { ...page, items: page.items.map(point => ({
        endpoint: { module_name: point.moduleName, conn_name: point.connName, tag: point.tag, conn_id: point.connId },
        disabled: !!((allowed && !allowed.has(point.tag)) || (excludeHeartbeat && point.tag === AGC_COMMUNICATION_STATE_TAG)),
      })) };
    };
  }, [moduleName, connName, connectionId, connectionFirst, booleanOnly, excludeHeartbeat, device]);

  const common = {
    read, getValue: (row: Row) => controlEndpointKey(row.endpoint), getLabel: (row: Row) => describe(row.endpoint),
    getDisabled: (row: Row) => row.disabled || isLocal(row.endpoint, group),
    'aria-label': label, allowClear: true, style: { width: '100%' },
    disabled: disabled || !!(connectionFirst && !connName),
    placeholder: placeholder ?? (connName ? '搜索点名，选择已有点位' : '请先选择连接'),
  };
  return <Space orientation="vertical" style={{ width: '100%' }}>
    {connectionFirst && <WindowSelect read={connections} disabled={disabled}
      aria-label={label + '连接'} placeholder="先选择连接" style={{ width: '100%' }}
      getValue={item => item.conn_id} getDisabled={item => isLocal(item, group)}
      getLabel={item => item.module_name + ' / ' + item.conn_name}
      value={connectionId} selectedLabel={moduleName && connName ? moduleName + ' / ' + connName : undefined}
      onChange={(_, item) => setConnection(item)} />}
    {multiple ? <>
      <WindowSelect {...common} mode="multiple" value={selected.map(controlEndpointKey)}
        onChange={(keys, row) => {
          const next = new Set(keys);
          const kept = selected.filter(point => next.has(controlEndpointKey(point)));
          if (row && kept.length < next.size) kept.push(row.endpoint);
          onChange(kept);
        }} />
      <WindowedChunks items={selected} rowHeight={24}>{slice => <Space wrap size={4}>
        {slice.map(endpoint => <Tag key={controlEndpointKey(endpoint)} closable={!disabled}
          onClose={event => {
            event.preventDefault();
            onChange(selected.filter(item => controlEndpointKey(item) !== controlEndpointKey(endpoint)));
          }}>{describe(endpoint)}</Tag>)}
      </Space>}</WindowedChunks>
    </> : <WindowSelect {...common} value={selected[0] && controlEndpointKey(selected[0])}
      selectedLabel={selected[0] && describe(selected[0])} onChange={(_, row) => onChange(row ? [row.endpoint] : [])} />}
  </Space>;
}
