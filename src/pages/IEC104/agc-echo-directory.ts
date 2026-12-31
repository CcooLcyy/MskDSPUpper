import type { api, AgcGroupInfo } from '../../adapters';
import type { RouteOriginDevice } from '../../features/modbus-templates/route-origin-core.ts';
import { collectDataCenterPages, type createDataCenterQueries, type DataCenterPage } from '../../services/data-center-queries.ts';
import { readDataCenterConnections } from '../../utils/data-center-reads.ts';
import { matchAgcEchoes, type AgcEchoDirectory } from './agc-echo-match.ts';

type AgcApi = Pick<typeof api, 'agcListGroups' | 'agcGetGroup'>;
type Queries = Pick<ReturnType<typeof createDataCenterQueries>, 'queryConnectionPage' | 'queryPointPage' | 'queryRoutePage'>;
const stale = () => Error('设备或工作区已切换，请重新读取 AGC 控制路由');

async function readGroups(client: AgcApi, current: () => boolean): Promise<AgcGroupInfo[]> {
  const groups = await client.agcListGroups(false);
  if (!current()) throw stale();
  if (!groups.some(g => g.summary_only)) return groups;

  // 仅摘要需要补读。请求失败或归属变化时不能把一次不完整的读取当成未绑定。
  const details = await readDataCenterConnections(groups, async group => {
    const name = group.config?.group_name;
    if (!group.summary_only || !name?.trim() || group.state === 3) return group;
    const detail = await client.agcGetGroup(name);
    if (detail.summary_only || detail.conn_id !== group.conn_id || detail.config?.group_name !== name
      || (group.member_count != null && group.member_count !== detail.config?.members?.length)) {
      throw Error('AGC 控制组归属或成员已变化，请重新读取');
    }
    return detail;
  }, current);
  if (!details) throw stale();
  return details.map(entry => {
    if (entry.status === 'rejected') throw entry.reason;
    return entry.value;
  });
}

/** 仅读取控制组目录、已登记标签和现有路由，不注册标签或修改控制绑定。 */
export async function loadAgcEchoDirectory(
  devices: readonly RouteOriginDevice[], current: () => boolean, client: AgcApi, queries: Queries,
): Promise<AgcEchoDirectory> {
  let closed = false;
  const active = () => !closed && current();
  if (!active()) throw stale();
  if (!devices.length) return new Map();
  // 三类目录共用拓扑版本。旧接口和离线工作区整表返回，均不提供版本。
  let revision: string | undefined | null = null;
  async function sameRevision<T>(pending: Promise<DataCenterPage<T>>) {
    const page = await pending;
    if (revision === null) revision = page.revision;
    if (revision !== page.revision) throw Error('数据总线版本已变化，请重新匹配 AGC 回显');
    return page;
  }
  try {
    const [groups, owners] = await Promise.all([
      readGroups(client, active),
      collectDataCenterPages((offset, limit) => sameRevision(queries.queryConnectionPage({ offset, limit, moduleName: 'AGC' })), active),
    ]);
    if (!active()) throw stale();
    const byId = new Map(owners.map(row => [row.conn_id, row.conn_name]));
    if (owners.some(row => row.module_name !== 'AGC' || !row.conn_name?.trim()
      || !Number.isSafeInteger(row.conn_id) || row.conn_id <= 0)
      || byId.size !== owners.length || new Set(byId.values()).size !== owners.length
      || groups.some(g => !byId.has(g.conn_id) || byId.get(g.conn_id) !== g.config?.group_name)) {
      throw Error('AGC 控制组与连接目录不一致，请重新读取');
    }
    const connIds = [...byId.keys()];
    if (!connIds.length) return matchAgcEchoes(devices, groups, [], []);
    // 不按目的设备截断路由，其他设备或模块也可能是同一设定点的目的。
    const [routes, points] = await Promise.all([
      collectDataCenterPages((offset, limit) => sameRevision(queries.queryRoutePage({ offset, limit, connIds, legacyOwners: owners })), active),
      collectDataCenterPages((offset, limit) => sameRevision(queries.queryPointPage({ offset, limit, moduleName: 'AGC', connIds })), active),
    ]);
    if (!active()) throw stale();
    return matchAgcEchoes(devices, groups, routes, points.map(p => ({
      module_name: p.moduleName, conn_id: p.connId, conn_name: p.connName, tag: p.tag,
    })));
  } catch (cause) {
    if (!active()) throw stale();
    if (cause instanceof Error) throw cause;
    throw new Error('无法核实 AGC 控制路由，请重新读取', { cause });
  } finally {
    closed = true;
  }
}
