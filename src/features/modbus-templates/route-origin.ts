import { api, type DcConnectionInfo } from '../../adapters';
import { getAppMode } from '../../offline/mode';
import { getWorkspaceDraftIdentity } from '../../offline/workspace/store';
import { collectDataCenterPages, queryPointPage } from '../../services/data-center-pages';
import { readDataCenterConnections } from '../../utils/data-center-reads';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { modbusLinkSignature } from './bindings';
import { resolveRouteOrigins, type OriginTable, type RouteOriginDevice } from './route-origin-core';

export type { RouteOriginDevice } from './route-origin-core';

export function captureModbusTarget() {
  const device = getModuleOpsConnectionChange();
  const workspace = getWorkspaceDraftIdentity();
  const mode = getAppMode();
  return () => !device.pending && device === getModuleOpsConnectionChange()
    && mode === getAppMode() && (mode !== 'offline' || workspace === getWorkspaceDraftIdentity());
}

async function readOriginTable(connection: DcConnectionInfo): Promise<OriginTable & { generation?: string }> {
  const { module_name, conn_name } = connection;
  if (module_name !== 'ModbusRTU' && module_name !== 'ModbusTCP') throw Error('仅支持 Modbus 设备');
  const rtu = module_name === 'ModbusRTU';
  const { link, table, runtime_generation } = getAppMode() === 'offline'
    ? await Promise.all([
      rtu ? api.modbusRtuGetLink(conn_name) : api.modbusTcpGetLink(conn_name),
      rtu ? api.modbusRtuGetPointTable(conn_name) : api.modbusTcpGetPointTable(conn_name),
    ]).then(([link, table]) => ({ link, table, runtime_generation: undefined }))
    : await (rtu ? api.getModbusRtuTemplateContext(conn_name) : api.getModbusTcpTemplateContext(conn_name));
  if (link.state === 3 || link.conn_id !== connection.conn_id || link.config?.conn_name !== conn_name) {
    throw Error('设备连接已变化，请刷新后重试');
  }
  return {
    connection, table, addressBase: link.config.address_base, generation: runtime_generation,
    linkSignature: modbusLinkSignature(link.config),
  };
}

/** RTU 通信状态是数据总线注册的系统标签，独立于用户点表，不能仅凭模块名称补造。 */
async function readCommunicationTags(devices: RouteOriginDevice[], current: () => boolean) {
  const tag = '__communication_state';
  const owners = new Map(devices.filter(d => d.connection.module_name === 'ModbusRTU' && !d.unavailable)
    .map(d => [d.connection.conn_id, d]));
  if (!owners.size) return;
  try {
    const matches = await collectDataCenterPages((offset, limit) => queryPointPage({
      offset, limit, moduleName: 'ModbusRTU', connIds: [...owners.keys()], endpointTags: [tag],
    }), current);
    for (const row of matches) {
      const owner = owners.get(row.connId);
      if (owner && row.moduleName === 'ModbusRTU' && owner.connection.conn_name === row.connName
        && row.tag === tag && !owner.points.some(p => p.tag === tag)) {
        owner.communicationTag = tag;
        if (!owner.points.some(p => p.readable)) owner.warning = '仅有系统通信状态可选，请手动分组';
      }
    }
  } catch {
    for (const owner of owners.values()) owner.warning = [owner.warning, '未能核实通信状态标签'].filter(Boolean).join('，');
  }
}

/** 一次操作只使用同一设备或离线工作区的快照。单台读取失败仍保留其目录位置与失败原因。 */
export async function loadRouteOriginDevices(
  connections: readonly DcConnectionInfo[], isCurrent: () => boolean,
): Promise<RouteOriginDevice[]> {
  const target = captureModbusTarget();
  const current = () => target() && isCurrent();
  if (new Set(connections.map(c => c.conn_id)).size !== connections.length
    || new Set(connections.map(c => JSON.stringify([c.module_name, c.conn_name]))).size !== connections.length) {
    throw Error('数据总线连接目录重复，请刷新后重试');
  }
  const results = await readDataCenterConnections(connections, readOriginTable, current);
  if (!results) throw Error('读取目标已切换，请重新读取');
  const tables = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
  if (new Set(tables.map(t => t.generation)).size > 1) throw Error('读取期间设备已切换，请重新读取');
  const resolved = resolveRouteOrigins(tables);
  let next = 0;
  const devices = results.map((r, i) => r.status === 'fulfilled' ? resolved[next++] : {
    connection: connections[i], points: [], unavailable: true, warning: '读取设备点表失败，' + String(r.reason),
  });
  await readCommunicationTags(devices, current);
  if (!current()) throw Error('读取目标已切换，请重新读取');
  return devices;
}
