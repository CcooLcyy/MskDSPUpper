import type { LinkChanges, LinkRestoreProgress } from '../../adapters/types';

export interface ProtocolLink {
  conn_id: number;
  config: { conn_name: string } | null;
  state: number;
}

function compareNames(left: ProtocolLink, right: ProtocolLink): number {
  const name = (link: ProtocolLink) => link.config?.conn_name ?? `conn_${link.conn_id}`;
  return name(left).localeCompare(name(right), 'zh-CN') || left.conn_id - right.conn_id;
}

/** 增量里的空配置表示仅覆盖状态。仅在旧设备或重建基线时比较完整列表。 */
export function mergeLinkChanges<T extends ProtocolLink>(previous: T[], response: LinkChanges<T>): T[] {
  if (!response.full && !response.links.length && !response.removed_conn_ids.length) return previous;

  const rows = new Map(previous.map((link) => [link.conn_id, link]));
  if (response.full) {
    const sorted = response.links.map((link) => {
      const old = rows.get(link.conn_id);
      return old && JSON.stringify(old) === JSON.stringify(link) ? old : link;
    }).sort(compareNames);
    return sorted.length === previous.length && sorted.every((link, i) => link === previous[i]) ? previous : sorted;
  }

  let sort = false;
  for (const id of response.removed_conn_ids) rows.delete(id);
  for (const change of response.links) {
    const old = rows.get(change.conn_id);
    if (change.config) {
      if (change.config.conn_name !== old?.config?.conn_name) sort = true;
      rows.set(change.conn_id, change);
    } else {
      if (!old?.config) throw new Error('连接状态增量缺少配置基线');
      rows.set(change.conn_id, { ...change, config: old.config });
    }
  }
  const list = [...rows.values()];
  return sort ? list.sort(compareNames) : list;
}

export function nextSelection(current: string | null, links: ProtocolLink[], selectFirst: boolean): string | null {
  if (current && links.some((link) => link.config?.conn_name === current)) return current;
  if (selectFirst) return links.find((link) => link.config?.conn_name && link.state !== 3)?.config?.conn_name ?? null;
  return links.length === 1 ? links[0].config?.conn_name ?? null : null;
}

export function refreshDelay(intervalMs: number, failures: number) {
  return Math.min(30_000, intervalMs * 2 ** failures);
}

/**
 * 每个页面至多执行一次读取。普通刷新复用进行中的调用，写入后的刷新等待旧读退出再核对一次。
 * 已确认的本地删除只影响显示，直到收到下一次设备响应才推进游标对应的基线。
 */
export function createLinkReader<T extends ProtocolLink>(
  read: (cursor: string) => Promise<LinkChanges<T>>,
  onSuccess: (links: T[], progress: LinkRestoreProgress | null) => void,
  onFailure: (error: unknown) => void,
) {
  let baseline: T[] = [];
  let cursor = '';
  let version = 0;
  let runningVersion = 0;
  let pending = false;
  let inFlight: Promise<void> | null = null;

  const invalidate = (reset = false) => {
    version++;
    pending = false;
    if (reset) {
      baseline = [];
      cursor = '';
    }
  };

  const readOnce = async (ticket: number) => {
    try {
      const response = await read(cursor);
      if (ticket !== version) return;
      if (!cursor && !response.full) throw new Error('连接列表缺少初始快照');
      baseline = mergeLinkChanges(baseline, response);
      cursor = response.cursor;
      // 游标只描述连接列表，恢复进度可能随空增量更新或结束。
      onSuccess(baseline, response.restore_progress ?? null);
    } catch (error) {
      if (ticket !== version) return;
      cursor = '';
      onFailure(error);
    }
  };

  const drain = async () => {
    try {
      do {
        pending = false;
        runningVersion = version;
        await readOnce(runningVersion);
      } while (pending);
    } finally {
      inFlight = null;
    }
  };
  const refresh = (afterWrite = false) => {
    if (inFlight && afterWrite) version++;
    if (inFlight && runningVersion !== version) pending = true;
    inFlight ??= drain();
    return inFlight;
  };
  return { refresh, invalidate };
}
