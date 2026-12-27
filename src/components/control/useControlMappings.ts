import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../adapters';
import type { DcConnectionInfo, DcEndpoint, DcRoute, Dlt645Point, ModbusPoint } from '../../adapters';
import { POINT_TYPE_SINGLE } from '../../pages/IEC104/batch-edit';
import { isExplicitReadFunction, MODBUS_DATA_TYPE, MODBUS_FUNCTION } from '../../pages/ModbusRTU/modbus-form-rules';
import type { ConnectionPointOption } from '../../utils/connection-point-options';
import type { ControlDataBusBinding } from '../../utils/control-auto-routing';
import { buildControlMappingPlan, controlEndpointKey, controlMappingFieldKey, getControlMappingEndpoints } from '../../utils/control-mapping-editor';
import type { ControlMappingField } from '../../utils/control-mapping-editor';
import { formatErrorText } from '../../utils/runtime-restart';
import { getAppMode } from '../../offline/mode';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { readDataCenterConnections } from '../../utils/data-center-reads';
import { collectDataCenterPages, queryConnectionPage, queryRoutePage } from '../../services/data-center-pages';
import { readControlPair } from './control-group-read';
import { readControlMappingDirectory } from './control-mapping-directory';

export interface ControlMappingDraft {
  routes: DcRoute[];
  edited: Record<string, DcEndpoint[]>;
}

export type ControlMappingPointOption = ConnectionPointOption & { booleanSource: boolean };

const isModbusBooleanSource = (point: ModbusPoint) => point.data_type === MODBUS_DATA_TYPE.BOOL
  && (point.function === MODBUS_FUNCTION.READ_COILS || isExplicitReadFunction(point.function));

// DLT645 点表中的 BOOL、只读和读写枚举值。
const isDlt645BooleanSource = (point: Pick<Dlt645Point, 'data_type' | 'access'>) =>
  point.data_type === 1 && (point.access === 1 || point.access === 3);

export async function loadBooleanSourceTags(
  connection: DcConnectionInfo, readIec104Links: typeof api.iec104ListLinks,
  isCurrent: () => boolean, wanted?: string[],
) {
  const page = wanted ? { tags: wanted, offset: 0, limit: wanted.length } : undefined;
  if (page?.limit === 0) return [];
  const { module_name: moduleName, conn_name: connName } = connection;
  switch (moduleName) {
    case 'ModbusRTU':
    case 'ModbusTCP': {
      const loadTable = moduleName === 'ModbusRTU' ? api.modbusRtuGetPointTable : api.modbusTcpGetPointTable;
      const table = await loadTable(connName, page);
      if (table.conn_name !== connName) throw new Error('返回的 Modbus 点表连接不匹配');
      return table.points.filter(isModbusBooleanSource).map((point) => point.tag);
    }
    case 'DLT645': {
      const { conn_name, points, blocks, page: info } = await api.dlt645GetPointTable(connName, page);
      let matchingBlocks = blocks;
      if (page && info?.block_count && isCurrent()) {
        const blockTable = await api.dlt645GetPointTable(connName, { ...page, blocks: true });
        if (blockTable.conn_name !== connName || blockTable.page?.revision !== info.revision) {
          throw new Error('DLT645 点表已变化，请刷新');
        }
        matchingBlocks = blockTable.blocks;
      }
      if (conn_name !== connName) throw new Error('返回的 DLT645 点表连接不匹配');
      return [...points, ...matchingBlocks.flatMap((block) => block.items)]
        .filter(isDlt645BooleanSource).map((point) => point.tag);
    }
    case 'IEC104': {
      // 主站（station_role = 1）把接收的单点遥信发布到 DataCenter。
      const link = (await readIec104Links()).find(({ config }) => config?.conn_name === connName);
      if (!isCurrent() || link?.config?.station_role !== 1) return [];
      const table = await api.iec104GetPointTable(connName, page);
      if (table.conn_name !== connName) throw new Error('返回的 IEC104 点表连接不匹配');
      return table.points
        .filter((point) => point.point_type === POINT_TYPE_SINGLE).map((point) => point.tag);
    }
    default:
      return [];
  }
}

export default function useControlMappings(moduleName: 'AGC' | 'AVC', preserveBaseline = false) {
  const groupConnection = useRef<number | undefined>(undefined);
  const [paged, setPaged] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [routes, setRoutes] = useState<DcRoute[]>([]);
  const [options, setOptions] = useState<ControlMappingPointOption[]>([]);
  const [edited, setEdited] = useState<Record<string, DcEndpoint[]>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const requestRef = useRef(0);
  const initializedRef = useRef(false);
  const baselineLoaded = useRef(false);
  const editedRef = useRef(edited);

  useLayoutEffect(() => () => { requestRef.current += 1; }, []);

  const load = useCallback(async (nextGroupName: string, reset: boolean, draft?: ControlMappingDraft) => {
    const request = ++requestRef.current;
    const device = getModuleOpsConnectionChange();
    const mode = getAppMode();
    const isCurrent = () => request === requestRef.current && device === getModuleOpsConnectionChange() && mode === getAppMode();
    setGroupName(nextGroupName);
    setLoading(true);
    setError(null);
    setWarning(null);
    if (reset) {
      initializedRef.current = false;
      baselineLoaded.current = !!draft;
      editedRef.current = draft?.edited ?? {};
      setEdited(editedRef.current);
      setRoutes(draft?.routes ?? []);
      setOptions([]);
    }
    // 首次加载失败后重试仍需建立基线。已有草稿或编辑时，刷新选项不得扩大待删除范围。
    const acceptBaseline = (baseline: DcRoute[]) => {
      if (!baselineLoaded.current || (!draft && !preserveBaseline && Object.keys(editedRef.current).length === 0)) {
        setRoutes(baseline);
        baselineLoaded.current = true;
      }
      initializedRef.current = true;
    };
    try {
      // 新端打开配置时仅取本组保存所需的路由基线，候选点在展开选择器时才读。
      const { connId: id, legacySnapshot } = await readControlMappingDirectory(
        queryConnectionPage, isCurrent, moduleName, nextGroupName, groupConnection.current,
      );
      if (!isCurrent()) return;
      if (!legacySnapshot) {
        const baseline = id ? await collectDataCenterPages((offset, limit) =>
          queryRoutePage({ connIds: [id], offset, limit }), isCurrent) : [];
        if (!isCurrent()) return;
        groupConnection.current = id;
        acceptBaseline(baseline);
        setOptions([]);
        setPaged(true);
        return;
      }
      setPaged(false);
      const connections = legacySnapshot;
      const existingRoutes = await api.dcListRoutes(0, '', 0, '');
      if (!isCurrent()) return;
      let iec104Links: ReturnType<typeof api.iec104ListLinks> | undefined;
      const readIec104Links = () => {
        iec104Links ??= api.iec104ListLinks();
        return iec104Links;
      };
      const tagResults = await readDataCenterConnections(
        connections.filter((connection) => connection.module_name !== moduleName || connection.conn_name !== nextGroupName),
        async (connection) => {
          const [tags, booleanSources] = await readControlPair(
            api.dcGetConnTags(connection.conn_id),
            moduleName === 'AGC' ? loadBooleanSourceTags(connection, readIec104Links, isCurrent).catch((error: unknown) => {
              console.warn('AGC 检修状态点类型读取失败', { 连接: connection.conn_name, 模块: connection.module_name, 错误: error });
              return null;
            }) : Promise.resolve([]),
          );
          if (tags.conn_id !== connection.conn_id) throw new Error('返回的标签与当前连接不匹配');
          const booleanTags = new Set(booleanSources ?? []);
          return { metadataFailed: booleanSources === null, options: tags.tags.map((tag) => {
            const endpoint = { module_name: connection.module_name, conn_name: connection.conn_name, tag };
            return { value: controlEndpointKey(endpoint), label: `${connection.module_name} / ${connection.conn_name} / ${tag}`, endpoint, booleanSource: booleanTags.has(tag) };
          }) };
        },
        isCurrent,
      );
      if (!tagResults || !isCurrent()) return;
      setOptions(tagResults.flatMap((result) => result.status === 'fulfilled' ? result.value.options : [])
        .sort((left, right) => left.label.localeCompare(right.label, 'zh-CN')));
      const failures = tagResults.filter((result) => result.status === 'rejected' || result.value.metadataFailed);
      if (failures.length > 0) {
        setWarning(`${failures.length} 个连接的点位加载失败，可刷新重试；已有映射仍完整显示。`);
        console.warn('控制组部分外部点位加载失败', { 模块: moduleName, 控制组: nextGroupName, 失败数量: failures.length });
      }
      acceptBaseline(existingRoutes);
      console.info('控制组已有映射加载完成', { 模块: moduleName, 控制组: nextGroupName, 路由数量: existingRoutes.length });
    } catch (loadError) {
      if (!isCurrent()) return;
      initializedRef.current = false;
      setError(`加载已有映射失败：${formatErrorText(loadError)}`);
      console.error('控制组映射加载失败', { 模块: moduleName, 控制组: nextGroupName, 错误: loadError });
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [moduleName, preserveBaseline]);

  const open = useCallback(async (nextGroupName: string, connId?: number, draft?: ControlMappingDraft) => {
    console.info('打开控制组映射编辑', { 模块: moduleName, 控制组: nextGroupName, 连接编号: connId });
    groupConnection.current = connId;
    await load(nextGroupName, true, draft);
  }, [load, moduleName]);
  const refresh = useCallback(async () => { await load(groupName, false); }, [groupName, load]);
  // 配置弹窗一次构建索引，避免每个成员的每个信号再次扫描全部路由。
  const index = useMemo(() => {
    const entries = new Map<string, DcRoute[]>();
    for (const route of routes) {
      for (const direction of ['input', 'output'] as const) {
        const local = direction === 'input' ? route.dst : route.src;
        if (local.module_name !== moduleName || local.conn_name !== groupName) continue;
        const key = controlMappingFieldKey({ direction, tag: local.tag, label: '' });
        const list = entries.get(key);
        if (list) list.push(route);
        else entries.set(key, [route]);
      }
    }
    return entries;
  }, [routes, moduleName, groupName]);
  const getEndpoints = (field: ControlMappingField): DcEndpoint[] => {
    const key = controlMappingFieldKey(field);
    return edited[key] ?? getControlMappingEndpoints(index.get(key) ?? [], moduleName, groupName, field);
  };
  const setEndpoints = (field: ControlMappingField, endpoints: DcEndpoint[]) => {
    const key = controlMappingFieldKey(field);
    const next = { ...editedRef.current, [key]: endpoints };
    editedRef.current = next;
    setEdited(next);
    console.info('控制组映射草稿已修改', { 模块: moduleName, 控制组: groupName, 点位: field.tag, 方向: field.direction, 端点数量: endpoints.length });
  };
  const plan = (fields: ControlMappingField[], bindings: ControlDataBusBinding[] = [], actualGroupName = groupName, clearedFields: ControlMappingField[] = []) => {
    if (loading || error || !initializedRef.current) throw new Error('请先完成已有映射加载，再保存控制组');
    // 最终保存可能刚完成组内成员编辑，使用最新草稿避免 React 状态更新前遗漏绑定。
    return buildControlMappingPlan({ moduleName, groupName: actualGroupName, fields, baselineRoutes: routes, edited: editedRef.current, bindings, clearedFields });
  };
  return { moduleName, groupName, paged, options, routes, edited, loading, error, warning, changed: Object.keys(edited).length > 0, open, refresh, getEndpoints, setEndpoints, plan };
}

export type ControlMappingsDraft = ReturnType<typeof useControlMappings>;
