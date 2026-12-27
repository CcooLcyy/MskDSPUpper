import type { api, DcConnectionInfo, DcEndpoint, DcPointUpdate, DcRoute } from '../adapters';
import { readDataCenterConnections } from '../utils/data-center-reads.ts';

type Legacy = Pick<typeof api, 'dcListConnections' | 'dcGetConnTags' | 'dcListRoutes' | 'dcGetLatest'>;
interface RangeQuery {
  offset: number;
  limit: number;
  search?: string;
}
export interface ConnectionQuery extends RangeQuery {
  connIds?: number[];
  endpointTags?: string[];
  connNames?: string[];
  moduleName?: string;
  hideInternal?: boolean;
}
export interface RouteQuery extends RangeQuery {
  connIds?: number[];
  endpointTags?: string[];
  /** 离线及旧快照中端点可能没有运行编号，补充同一连接的稳定主键。 */
  legacyOwners?: Array<Pick<DcEndpoint, 'module_name' | 'conn_name'>>;
  srcConnId?: number;
  srcTag?: string;
  dstConnId?: number;
  dstTag?: string;
  hideInternal?: boolean;
}
export interface MonitorQuery extends RangeQuery { eitherConnId?: number }
export interface MonitorRow extends DcPointUpdate {
  source?: DcConnectionInfo;
  destination?: DcConnectionInfo;
}
interface PointItem {
  connId: number;
  moduleName: string;
  connName: string;
  tag: string;
}
export type DataCenterQuery = (ConnectionQuery | RouteQuery | MonitorQuery) & {
  kind: 'connections' | 'modules' | 'tags' | 'routes' | 'monitor';
  searchOwner?: boolean;
};
export interface DevicePage {
  total: number;
  available: number;
  revision: string;
  connections: DcConnectionInfo[];
  points: DcEndpoint[];
  routes: DcRoute[];
  updates: DcPointUpdate[];
}
export interface DataCenterPage<T> {
  items: T[];
  total: number;
  available: number;
  revision?: string;
  warning?: string;
  // 仅旧接口或离线工作区一次性返回整表。显式全选时复用同一快照，禁止再次跨页拼接。
  legacySnapshot?: T[];
}

const internal = (row: DcEndpoint | DcConnectionInfo) =>
  row.module_name === 'ControlOrchestrator' && row.conn_name === 'control-orchestrator';
const matches = (text: string, search?: string) => !search || text.toLowerCase().includes(search.toLowerCase());
const ownerText = (row: DcConnectionInfo) => [row.module_name, row.conn_name, row.conn_id].join(' ');
// 长数字段按有效位数和文本排序，等值优先较短的原始字段，与分页设备一致。
function naturalTagOrder(a: string, b: string) {
  const digit = (text: string, i: number) => text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (digit(a, i) && digit(b, j)) {
      const startA = i;
      const startB = j;
      while (digit(a, i)) i++;
      while (digit(b, j)) j++;
      const left = a.slice(startA, i).replace(/^0+/, '');
      const right = b.slice(startB, j).replace(/^0+/, '');
      if (left.length !== right.length) return left.length - right.length;
      if (left !== right) return left < right ? -1 : 1;
      if (i - startA !== j - startB) return (i - startA) - (j - startB);
    } else {
      const first = a.codePointAt(i)!;
      const second = b.codePointAt(j)!;
      if (first !== second) return first - second;
      i += first > 0xffff ? 2 : 1;
      j += second > 0xffff ? 2 : 1;
    }
  }
  return (a.length - i) - (b.length - j);
}
const devicePage = <T>(page: DevicePage, items: T[]): DataCenterPage<T> =>
  ({ items, total: page.total, available: page.available, revision: page.revision });
const localPage = <T>(query: RangeQuery, rows: T[], available = rows.length): DataCenterPage<T> => ({
  items: rows.slice(query.offset, query.offset + query.limit), total: rows.length, available, legacySnapshot: rows,
});
const monitorRows = (updates: DcPointUpdate[], connections: DcConnectionInfo[]): MonitorRow[] => {
  const byId = new Map(connections.map(row => [row.conn_id, row]));
  return updates.map(row => ({ ...row, source: byId.get(row.src_conn_id), destination: byId.get(row.dst_conn_id) }));
};

/** 只有需完整集合的显式操作调用。浏览窗口及普通滚动不能调用此方法。 */
export async function collectDataCenterPages<T>(
  read: (offset: number, limit: number) => Promise<Pick<DataCenterPage<T>, 'items' | 'total' | 'revision' | 'legacySnapshot'>>,
  isCurrent = () => true,
): Promise<T[]> {
  const rows: T[] = [];
  const limit = 512;
  let expected: { revision?: string; total: number } | undefined;
  do {
    if (!isCurrent()) throw new Error('读取目标已切换，请重新读取');
    const page = await read(rows.length, limit);
    if (!isCurrent()) throw new Error('读取目标已切换，请重新读取');
    if (expected && (expected.revision !== page.revision || expected.total !== page.total)) {
      throw new Error('数据总线版本或总数已变化，请重新读取');
    }
    if (page.legacySnapshot && !expected && page.legacySnapshot.length === page.total) return page.legacySnapshot;
    if (!Number.isSafeInteger(page.total) || page.total < 0 || page.items.length !== Math.min(limit, page.total - rows.length)
        || (!page.revision && page.total > limit)) {
      throw new Error('数据总线分页长度或版本无效，已停止操作');
    }
    expected = page;
    rows.push(...page.items);
  } while (rows.length < expected.total);
  return rows;
}

/** 仅明确不支持新 RPC 的设备、浏览器演示或离线工作区走旧接口。 */
export function createDataCenterQueries(
  legacy: Legacy, request: (query: DataCenterQuery) => Promise<DevicePage | null>,
  isCurrent = () => true,
) {
  const queryModulePage = async (query: RangeQuery & { hideInternal?: boolean }): Promise<DataCenterPage<DcConnectionInfo>> => {
    const search = query.search?.trim();
    const page = await request({ ...query, search, kind: 'modules' });
    if (page) return devicePage(page, page.connections);
    const modules = new Map<string, DcConnectionInfo>();
    for (const row of await legacy.dcListConnections(true)) {
      if (query.hideInternal && internal(row)) continue;
      const previous = modules.get(row.module_name);
      if (!previous || previous.conn_id > row.conn_id) modules.set(row.module_name, row);
    }
    const rows = [...modules.values()].filter(row => matches(row.module_name, search)).sort((a, b) => a.conn_id - b.conn_id);
    return localPage(query, rows, modules.size);
  };

  const queryConnectionPage = async (query: ConnectionQuery): Promise<DataCenterPage<DcConnectionInfo>> => {
    if (query.connIds?.length === 0 || query.connNames?.length === 0) return localPage(query, []);
    const search = query.search?.trim();
    const page = await request({ ...query, search, kind: 'connections' });
    if (page) return devicePage(page, page.connections);
    const all = (await legacy.dcListConnections(true)).filter(row => !(query.hideInternal && internal(row)));
    const ids = query.connIds && new Set(query.connIds);
    return localPage(query, all.filter(row => (!ids || ids.has(row.conn_id))
      && (!query.connNames || query.connNames.includes(row.conn_name))
      && (!query.moduleName || query.moduleName === row.module_name)
      && matches(ownerText(row), search)), all.length);
  };

  const queryTagPage = async ({ connId, ...query }: RangeQuery & {
    connId: number; endpointTags?: string[];
  }): Promise<DataCenterPage<string>> => {
    if (query.endpointTags?.length === 0) return localPage(query, []);
    const search = query.search?.trim();
    const page = await request({ ...query, search, kind: 'tags', connIds: [connId] });
    if (page) return devicePage(page, page.points.map(point => point.tag));
    const table = await legacy.dcGetConnTags(connId);
    if (table.conn_id !== connId) throw new Error('标签响应连接编号不一致');
    const tags = query.endpointTags && new Set(query.endpointTags.map(tag => tag.trim()));
    return localPage(query, table.tags.filter(tag => (!tags || tags.has(tag.trim()))
      && matches(tag, search)).sort(naturalTagOrder), table.tags.length);
  };

  const queryPointPage = async (query: ConnectionQuery): Promise<DataCenterPage<PointItem>> => {
    if (query.connIds?.length === 0 || query.connNames?.length === 0 || query.endpointTags?.length === 0) return localPage(query, []);
    const candidates = query.endpointTags && new Set(query.endpointTags.map(tag => tag.trim()));
    const search = query.search?.trim();
    const page = await request({ ...query, search, kind: 'tags', searchOwner: true });
    if (page) return devicePage(page, page.points.map(point => ({
      connId: point.conn_id!, moduleName: point.module_name, connName: point.conn_name, tag: point.tag,
    })));
    const ids = query.connIds && new Set(query.connIds);
    const owners = (await legacy.dcListConnections(true)).filter(row => (!ids || ids.has(row.conn_id))
      && (!query.connNames || query.connNames.includes(row.conn_name))
      && (!query.moduleName || query.moduleName === row.module_name) && !(query.hideInternal && internal(row))
      && row.tag_count !== 0);
    const result = await readDataCenterConnections(owners, async row => {
      const table = await legacy.dcGetConnTags(row.conn_id);
      if (table.conn_id !== row.conn_id) throw new Error('标签响应连接编号不一致');
      return table.tags;
    }, isCurrent);
    if (!result) throw new Error('读取目标已切换，请重新读取');
    const rows: PointItem[] = [];
    let available = 0;
    result.forEach((item, index) => {
      if (item.status === 'rejected') throw item.reason;
      const owner = owners[index];
      available += item.value.length;
      const visible = matches(ownerText(owner), search);
      for (const tag of [...item.value].sort(naturalTagOrder)) {
        if (candidates && !candidates.has(tag.trim())) continue;
        if (visible || matches(tag, search)) rows.push({
          connId: owner.conn_id, moduleName: owner.module_name, connName: owner.conn_name, tag,
        });
      }
    });
    return localPage(query, rows, available);
  };

  const queryRoutePage = async ({ legacyOwners, ...query }: RouteQuery): Promise<DataCenterPage<DcRoute>> => {
    if (query.connIds?.length === 0 || query.endpointTags?.length === 0) return localPage(query, []);
    const search = query.search?.trim();
    const page = await request({ ...query, search, kind: 'routes' });
    if (page) return devicePage(page, page.routes);
    const all = (await legacy.dcListRoutes(0, '', 0, '')).filter(({ src, dst }) =>
      !query.hideInternal || (!internal(src) && !internal(dst)));
    const ids = query.connIds && new Set(query.connIds);
    const tags = query.endpointTags && new Set(query.endpointTags);
    const hit = (point: DcEndpoint) => (!ids || ids.has(point.conn_id ?? 0) || legacyOwners?.some(owner =>
      owner.module_name === point.module_name && owner.conn_name === point.conn_name)) && (!tags || tags.has(point.tag));
    const rows = all.filter(({ src, dst }) => (hit(src) || hit(dst))
      && (!query.srcConnId || query.srcConnId === src.conn_id)
      && (!query.srcTag || query.srcTag === src.tag) && (!query.dstConnId || query.dstConnId === dst.conn_id)
      && (!query.dstTag || query.dstTag === dst.tag) && (!search || matches([
        src.module_name, src.conn_name, src.tag, src.conn_id, dst.module_name, dst.conn_name, dst.tag, dst.conn_id,
      ].join(' '), search)));
    return localPage(query, rows, all.length);
  };

  const queryMonitorPage = async (query: MonitorQuery): Promise<DataCenterPage<MonitorRow> | null> => {
    const page = await request({ ...query, search: query.search?.trim(), kind: 'monitor' });
    return page && devicePage(page, monitorRows(page.updates, page.connections));
  };

  return {
    queryConnectionPage, queryModulePage, queryTagPage, queryPointPage, queryRoutePage, queryMonitorPage,
    getRouteCount: async () => (await queryRoutePage({ offset: 0, limit: 0 })).total,
  };
}

/** 旧设备无法按源端查目的缓存，保留完整批次的部分成功、限流和离页取消语义。 */
export function createLegacyMonitor(legacy: Pick<Legacy, 'dcListConnections' | 'dcGetLatest'>) {
  let connections: DcConnectionInfo[] | undefined;
  let latest: { rows: MonitorRow[]; warning?: string } | undefined;
  let pending: Promise<void> | undefined;
  let generation = 0;
  async function load(owner: number) {
    const current = () => owner === generation;
    const conns = connections ?? await legacy.dcListConnections();
    if (!current()) return;
    connections = conns;
    const results = await readDataCenterConnections(conns, conn => legacy.dcGetLatest(conn.conn_id, []), current);
    if (!results || !current()) return;
    const failures = results.flatMap((result, index) => result.status === 'rejected'
      ? [conns[index].conn_name + '（' + String(result.reason) + '）'] : []);
    if (failures.length && failures.length === results.length) {
      throw new Error('所有连接读取失败，首个失败连接为' + failures[0]);
    }
    latest = {
      rows: monitorRows(results.flatMap(result => result.status === 'fulfilled' ? result.value : []), conns),
      warning: failures.length ? failures.length + ' 个连接读取失败，仅显示本轮成功结果。首个失败连接为' + failures[0] : undefined,
    };
  }
  return {
    cancel() { generation++; latest = undefined; connections = undefined; },
    refresh() { latest = undefined; },
    async read(query: MonitorQuery): Promise<DataCenterPage<MonitorRow>> {
      const owner = generation;
      while (pending) {
        try { await pending; } catch { /* 旧视图的错误由原调用者处理。 */ }
        if (owner !== generation) throw new Error('已离开运行监视');
      }
      if (!latest) {
        pending = load(owner);
        try { await pending; } finally { pending = undefined; }
      }
      if (owner !== generation || !latest) throw new Error('已离开运行监视');
      const { eitherConnId: id } = query;
      const search = query.search?.trim();
      const rows = latest.rows.filter(row => (!id || row.src_conn_id === id || row.dst_conn_id === id)
        && (!search || matches([row.src_tag, row.dst_tag, row.src_conn_id, row.dst_conn_id].join(' '), search)));
      return { ...localPage(query, rows, latest.rows.length), warning: latest.warning };
    },
  };
}
