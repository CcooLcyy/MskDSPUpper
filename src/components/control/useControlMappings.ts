import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../adapters';
import type { DcConnectionInfo, DcEndpoint, DcRoute, Dlt645Point, ModbusPoint } from '../../adapters';
import { POINT_TYPE_SINGLE } from '../../pages/IEC104/batch-edit';
import { isExplicitReadFunction, MODBUS_DATA_TYPE, MODBUS_FUNCTION } from '../../pages/ModbusRTU/modbus-form-rules';
import type { ConnectionPointOption } from '../../utils/connection-point-options';
import type { ControlDataBusBinding } from '../../utils/control-auto-routing';
import { buildControlMappingPlan, controlEndpointKey, controlMappingFieldKey, getControlMappingEndpoints } from '../../utils/control-mapping-editor';
import type { ControlMappingField } from '../../utils/control-mapping-editor';
import { formatErrorText } from '../../utils/runtime-restart';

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

async function loadBooleanSourceTags(connection: DcConnectionInfo, iec104Links: ReturnType<typeof api.iec104ListLinks>) {
  const { module_name: moduleName, conn_name: connName } = connection;
  switch (moduleName) {
    case 'ModbusRTU':
    case 'ModbusTCP': {
      const loadTable = moduleName === 'ModbusRTU' ? api.modbusRtuGetPointTable : api.modbusTcpGetPointTable;
      return (await loadTable(connName)).points.filter(isModbusBooleanSource).map((point) => point.tag);
    }
    case 'DLT645': {
      const { points, blocks } = await api.dlt645GetPointTable(connName);
      return [...points, ...blocks.flatMap((block) => block.items)]
        .filter(isDlt645BooleanSource).map((point) => point.tag);
    }
    case 'IEC104': {
      // 主站（station_role = 1）把接收的单点遥信发布到 DataCenter。
      const link = (await iec104Links).find(({ config }) => config?.conn_name === connName);
      if (link?.config?.station_role !== 1) return [];
      return (await api.iec104GetPointTable(connName)).points
        .filter((point) => point.point_type === POINT_TYPE_SINGLE).map((point) => point.tag);
    }
    default:
      return [];
  }
}

export default function useControlMappings(moduleName: 'AGC' | 'AVC', preserveBaseline = false) {
  const [groupName, setGroupName] = useState('');
  const [routes, setRoutes] = useState<DcRoute[]>([]);
  const [options, setOptions] = useState<ControlMappingPointOption[]>([]);
  const [edited, setEdited] = useState<Record<string, DcEndpoint[]>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const requestRef = useRef(0);
  const initializedRef = useRef(false);
  const editedRef = useRef(edited);

  useEffect(() => () => { requestRef.current += 1; }, []);

  const load = useCallback(async (nextGroupName: string, reset: boolean, draft?: ControlMappingDraft) => {
    const request = ++requestRef.current;
    setGroupName(nextGroupName);
    setLoading(true);
    setError(null);
    setWarning(null);
    if (reset) {
      initializedRef.current = false;
      editedRef.current = draft?.edited ?? {};
      setEdited(editedRef.current);
      setRoutes(draft?.routes ?? []);
      setOptions([]);
    }
    try {
      const [connections, existingRoutes] = await Promise.all([
        api.dcListConnections(), api.dcListRoutes(0, '', 0, ''),
      ]);
      const iec104Links = moduleName === 'AGC' && connections.some((connection) => connection.module_name === 'IEC104')
        ? api.iec104ListLinks() : Promise.resolve([]);
      const tagResults = await Promise.allSettled(connections
        .filter((connection) => connection.module_name !== moduleName || connection.conn_name !== nextGroupName)
        .map(async (connection) => {
          const [tags, booleanSources] = await Promise.all([
            api.dcGetConnTags(connection.conn_id),
            moduleName === 'AGC' ? loadBooleanSourceTags(connection, iec104Links).catch((error: unknown) => {
              console.warn('AGC 检修状态点类型读取失败', { 连接: connection.conn_name, 模块: connection.module_name, 错误: error });
              return null;
            }) : Promise.resolve([]),
          ]);
          const booleanTags = new Set(booleanSources ?? []);
          return { metadataFailed: booleanSources === null, options: tags.tags.map((tag) => {
            const endpoint = { module_name: connection.module_name, conn_name: connection.conn_name, tag };
            return { value: controlEndpointKey(endpoint), label: `${connection.module_name} / ${connection.conn_name} / ${tag}`, endpoint, booleanSource: booleanTags.has(tag) };
          }) };
        }));
      if (request !== requestRef.current) return;
      setOptions(tagResults.flatMap((result) => result.status === 'fulfilled' ? result.value.options : [])
        .sort((left, right) => left.label.localeCompare(right.label, 'zh-CN')));
      const failures = tagResults.filter((result) => result.status === 'rejected' || result.value.metadataFailed);
      if (failures.length > 0) {
        setWarning(`${failures.length} 个连接的点位加载失败，可刷新重试；已有映射仍完整显示。`);
        console.warn('控制组部分外部点位加载失败', { 模块: moduleName, 控制组: nextGroupName, 失败数量: failures.length });
      }
      // 编辑期间刷新选项不扩大待删除基线，避免清理用户尚未看过的新路由。
      if (!draft && (reset || (!preserveBaseline && Object.keys(editedRef.current).length === 0))) setRoutes(existingRoutes);
      initializedRef.current = true;
      console.info('控制组已有映射加载完成', { 模块: moduleName, 控制组: nextGroupName, 路由数量: existingRoutes.length });
    } catch (loadError) {
      if (request !== requestRef.current) return;
      initializedRef.current = false;
      setError(`加载已有映射失败：${formatErrorText(loadError)}`);
      console.error('控制组映射加载失败', { 模块: moduleName, 控制组: nextGroupName, 错误: loadError });
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [moduleName, preserveBaseline]);

  const open = useCallback(async (nextGroupName: string, connId?: number, draft?: ControlMappingDraft) => {
    console.info('打开控制组映射编辑', { 模块: moduleName, 控制组: nextGroupName, 连接编号: connId });
    await load(nextGroupName, true, draft);
  }, [load, moduleName]);
  const refresh = useCallback(async () => { await load(groupName, false); }, [groupName, load]);
  const getEndpoints = (field: ControlMappingField): DcEndpoint[] =>
    edited[controlMappingFieldKey(field)] ?? getControlMappingEndpoints(routes, moduleName, groupName, field);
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
  return { moduleName, groupName, options, routes, edited, loading, error, warning, changed: Object.keys(edited).length > 0, open, refresh, getEndpoints, setEndpoints, plan };
}

export type ControlMappingsDraft = ReturnType<typeof useControlMappings>;
