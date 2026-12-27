import type { DcConnectionInfo, DcConnTags } from '../../adapters';
import { readDataCenterConnections } from '../../utils/data-center-reads.ts';

type TagSnapshot = {
  tags: ReadonlyMap<number, string[]>;
  failed: ReadonlySet<number>;
};

export function describeTagCount(connection: DcConnectionInfo, snapshot?: TagSnapshot) {
  const count = snapshot?.tags.get(connection.conn_id)?.length ?? connection.tag_count;
  return count === undefined ? '标签数待查询' : `${count} 个标签`;
}

// 每次刷新连接列表都创建独立目录，旧设备或同编号旧连接的迟到响应只会更新旧目录。
export function createTagDirectory(
  connections: readonly DcConnectionInfo[],
  read: (id: number) => Promise<DcConnTags>,
) {
  const known = new Map(connections.map((connection) => [connection.conn_id, connection]));
  const empty = new Map<number, string[]>();
  for (const connection of connections) {
    if (connection.tag_count === 0) empty.set(connection.conn_id, []);
  }
  let snapshot: TagSnapshot = { tags: empty, failed: new Set() };
  const listeners = new Set<() => void>();
  const pending = new Map<number, Promise<void>>();
  let generation = 0;

  function publish(tags: ReadonlyMap<number, string[]>, failed: ReadonlySet<number>) {
    snapshot = { tags, failed };
    listeners.forEach((listener) => listener());
  }

  async function ensure(ids: readonly (number | null)[]) {
    const requests = new Set<Promise<void>>();
    const missing: DcConnectionInfo[] = [];
    for (const id of new Set(ids)) {
      if (id === null || snapshot.tags.has(id)) continue;
      const connection = known.get(id);
      if (!connection) continue;
      const current = pending.get(id);
      if (current) requests.add(current);
      else missing.push(connection);
    }
    if (missing.length) {
      if (missing.some(({ conn_id }) => snapshot.failed.has(conn_id))) {
        const failed = new Set(snapshot.failed);
        missing.forEach(({ conn_id }) => failed.delete(conn_id));
        publish(snapshot.tags, failed);
      }
      // 样板映射可能一次全选几十台设备。排队中的连接也复用整批请求，只通知一次界面。
      const batchGeneration = generation;
      const batch = readDataCenterConnections(missing, async ({ conn_id }) => {
        const response = await read(conn_id);
        if (response.conn_id !== conn_id) throw new Error('标签响应连接编号不一致');
        return response.tags;
      }, () => batchGeneration === generation).then((results) => {
        if (!results || batchGeneration !== generation) return;
        const tags = new Map(snapshot.tags);
        const failed = new Set(snapshot.failed);
        missing.forEach(({ conn_id: id }, index) => {
          pending.delete(id);
          if (tags.has(id)) return;
          const result = results[index];
          if (result.status === 'fulfilled') tags.set(id, result.value);
          else {
            console.warn('数据总线读取连接标签失败', { id, error: result.reason });
            failed.add(id);
          }
        });
        publish(tags, failed);
      });
      missing.forEach(({ conn_id }) => pending.set(conn_id, batch));
      requests.add(batch);
    }
    await Promise.all(requests);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    ensure,
    cancelPending() {
      generation++;
      pending.clear();
    },
    // 创建样板路由之前会重新核对设备数据，预览也要使用同一份标签。
    update(devices: readonly { connection: DcConnectionInfo; tags: string[] }[]) {
      const tags = new Map(snapshot.tags);
      const failed = new Set(snapshot.failed);
      for (const device of devices) {
        tags.set(device.connection.conn_id, device.tags);
        failed.delete(device.connection.conn_id);
      }
      publish(tags, failed);
    },
  };
}
