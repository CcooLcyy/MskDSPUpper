import type { DcConnectionInfo, DcConnTags } from '../../adapters';

type TagSnapshot = {
  tags: ReadonlyMap<number, string[]>;
  failed: ReadonlySet<number>;
};

export function describeTagCount(connection: DcConnectionInfo, snapshot: TagSnapshot) {
  const count = snapshot.tags.get(connection.conn_id)?.length ?? connection.tag_count;
  return count === undefined ? '标签数待查询' : `${count} 个标签`;
}

// 每次刷新连接列表都创建独立目录，旧设备或同编号旧连接的迟到响应只会更新旧目录。
export function createTagDirectory(
  connections: readonly DcConnectionInfo[],
  read: (id: number) => Promise<DcConnTags>,
) {
  const known = new Set(connections.map((connection) => connection.conn_id));
  const empty = new Map<number, string[]>();
  for (const connection of connections) {
    if (connection.tag_count === 0) empty.set(connection.conn_id, []);
  }
  let snapshot: TagSnapshot = { tags: empty, failed: new Set() };
  const listeners = new Set<() => void>();
  const pending = new Map<number, Promise<void>>();

  function publish(tags: ReadonlyMap<number, string[]>, failed: ReadonlySet<number>) {
    snapshot = { tags, failed };
    listeners.forEach((listener) => listener());
  }

  async function ensure(ids: readonly (number | null)[]) {
    const requests = new Set<Promise<void>>();
    const missing: number[] = [];
    for (const id of new Set(ids)) {
      if (id === null || !known.has(id) || snapshot.tags.has(id)) continue;
      const current = pending.get(id);
      if (current) requests.add(current);
      else missing.push(id);
    }
    if (missing.length) {
      if (missing.some((id) => snapshot.failed.has(id))) {
        const failed = new Set(snapshot.failed);
        missing.forEach((id) => failed.delete(id));
        publish(snapshot.tags, failed);
      }
      // 样板映射可能一次全选几十台设备，整批只通知一次界面。
      const batch = Promise.all(missing.map(async (id) => {
        try {
          const response = await read(id);
          if (response.conn_id !== id) throw new Error('标签响应连接编号不一致');
          return response.tags;
        } catch (error) {
          console.warn('数据总线读取连接标签失败', { id, error });
          return undefined;
        }
      })).then((results) => {
        const tags = new Map(snapshot.tags);
        const failed = new Set(snapshot.failed);
        missing.forEach((id, index) => {
          pending.delete(id);
          if (tags.has(id)) return;
          const values = results[index];
          if (values) tags.set(id, values);
          else failed.add(id);
        });
        publish(tags, failed);
      });
      missing.forEach((id) => pending.set(id, batch));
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
