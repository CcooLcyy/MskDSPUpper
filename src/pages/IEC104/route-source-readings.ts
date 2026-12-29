import type { DcConnectionInfo, DcEndpoint, DcSourcePointUpdate } from '../../adapters';
import type { ConnectionQuery } from '../../services/data-center-pages';
import { readDataCenterConnections } from '../../utils/data-center-reads.ts';
import { formatErrorText } from '../../utils/runtime-restart.ts';

type Target = { connName: string; connId: number };
type Directory = (query: ConnectionQuery) => Promise<{ items: DcConnectionInfo[]; total: number }>;
type ReadLatest = (connId: number, tags: string[]) => Promise<DcSourcePointUpdate[]>;
export type RouteSourceSnapshot = { update?: DcSourcePointUpdate; error?: string };

export const isInternalSource = (source: DcConnectionInfo | DcEndpoint) =>
  source.module_name === 'ControlOrchestrator' && source.conn_name === 'control-orchestrator';

export function canChooseRouteSource(connection: DcConnectionInfo, target: Target) {
  return Number.isSafeInteger(connection.conn_id) && connection.conn_id > 0 && connection.conn_id !== target.connId
    && !(connection.module_name === 'IEC104' && connection.conn_name === target.connName)
    && !isInternalSource(connection);
}

// 只读取当前挂载行的来源。每轮用稳定名称核对连接编号，旧路由缺编号时也不能凭点名猜来源。
export async function readRouteSourceSnapshots(
  points: DcEndpoint[], directory: Directory, latest: ReadLatest, current = () => true,
): Promise<RouteSourceSnapshot[] | null> {
  if (!current()) return null;
  if (!points.length) return [];
  const names = [...new Set(points.map(point => point.conn_name))];
  const page = await directory({ offset: 0, limit: 512, connNames: names, hideInternal: true });
  if (!current()) return null;
  if (page.total !== page.items.length) throw new Error('来源连接目录不完整，请重新读取');
  const results: RouteSourceSnapshot[] = points.map(() => ({}));
  const groups = new Map<number, { tags: Set<string>; rows: number[] }>();
  points.forEach((point, index) => {
    const owners = page.items.filter(item => item.module_name === point.module_name && item.conn_name === point.conn_name);
    const id = owners[0]?.conn_id ?? 0;
    if (!point.module_name || !point.conn_name || !point.tag || isInternalSource(point)
      || owners.length !== 1 || !Number.isSafeInteger(id) || id <= 0 || (point.conn_id && point.conn_id !== id)
      || page.items.some(item => item.conn_id === id && item !== owners[0])) {
      results[index].error = '来源连接已变化或无法确认，请重新核对';
      return;
    }
    const group = groups.get(id) ?? { tags: new Set<string>(), rows: [] as number[] };
    group.tags.add(point.tag);
    group.rows.push(index);
    groups.set(id, group);
  });

  const requests = [...groups];
  const responses = await readDataCenterConnections(requests, async ([id, group]) => {
    const updates = await latest(id, [...group.tags]);
    if (updates.some(update => update.conn_id !== id || !group.tags.has(update.tag))) {
      throw new Error('源值响应与当前来源不一致');
    }
    return updates;
  }, current);
  if (!responses) return null;
  responses.forEach((response, index) => {
    for (const row of requests[index][1].rows) {
      if (response.status === 'rejected') results[row].error = formatErrorText(response.reason) || '读取失败';
      else results[row].update = response.value.find(update => update.tag === points[row].tag);
    }
  });
  return results;
}

// 同一设备的已挂载预览共用一个时钟。翻页、换来源时用订阅对象区分同名行的前后两次挂载。
export function createRouteSourceReader(directory: Directory, latest: ReadLatest, current: () => boolean) {
  type Row = { source: DcEndpoint; notify: (snapshot: RouteSourceSnapshot) => void };
  const rows = new Set<Row>();
  let timer: number | undefined;
  let busy = false;
  let pending = false;
  const enabled = () => rows.size > 0 && current() && document.visibilityState !== 'hidden';

  const schedule = (delay: number) => {
    window.clearTimeout(timer);
    if (!enabled()) return;
    if (busy) pending = true;
    else timer = window.setTimeout(read, delay);
  };
  const retry = () => schedule(0);
  async function read() {
    if (!enabled()) return;
    const batch = [...rows];
    const active = () => enabled() && batch.every(row => rows.has(row));
    busy = true;
    pending = false;
    try {
      const result = await readRouteSourceSnapshots(batch.map(row => row.source), directory, latest, active);
      if (result && active()) batch.forEach((row, i) => { if (rows.has(row)) row.notify(result[i]); });
    } catch (reason) {
      const error = formatErrorText(reason) || '读取来源连接失败';
      if (active()) batch.forEach(row => { if (rows.has(row)) row.notify({ error }); });
    } finally {
      busy = false;
      schedule(pending ? 0 : 1000);
    }
  }
  return {
    retry,
    subscribe(source: DcEndpoint, notify: Row['notify']) {
      const row = { source, notify };
      rows.add(row);
      if (rows.size === 1) document.addEventListener('visibilitychange', retry);
      schedule(60);
      return () => {
        rows.delete(row);
        if (!rows.size) {
          window.clearTimeout(timer);
          document.removeEventListener('visibilitychange', retry);
        } else if (busy) pending = true;
      };
    },
  };
}
