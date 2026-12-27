import type { DcPointUpdate, DcSourcePointUpdate, VisiblePointsResult } from '../../adapters/types';

type Read = (connId: number, tags: string[], destination: boolean, cursor: string) => Promise<VisiblePointsResult>;

/** 每个设备代次独享，源端和目的端各有游标。调用方负责串行调度及两路共同成功后发布。 */
export function createControlWindowRead(read: Read, current: (connId: number) => boolean = () => true) {
  const direction = (destination: boolean) => {
    let cursor = '';
    let key = '';
    let values = new Map<string, DcSourcePointUpdate>();
    let snapshot: DcSourcePointUpdate[] = [];
    return async (connId: number, tags: string[]) => {
      if (!current(connId)) throw new Error('控制组读取目标已切换');
      const identity = JSON.stringify([connId, tags]);
      if (identity !== key) {
        key = identity;
        cursor = '';
        values.clear();
      }
      if (!tags.length) return [];
      try {
        const response = await read(connId, tags, destination, cursor);
        if (!current(connId)) throw new Error('控制组读取目标已切换');
        if (!response.full && !cursor) throw new Error('运行数据缺少初始快照');
        if (!response.full && !response.removed.length && !response.updates.length && !response.times.length) {
          cursor = response.cursor;
          return snapshot;
        }
        const wanted = new Set(tags);
        const next = response.full ? new Map<string, DcSourcePointUpdate>() : new Map(values);
        for (const point of response.updates) {
          if (point.conn_id === connId && wanted.has(point.tag)) next.set(point.tag, point);
        }
        for (const tag of response.removed) next.delete(tag);
        for (const { tag, ts_ms } of response.times) {
          const point = next.get(tag);
          if (point) next.set(tag, { ...point, ts_ms });
        }
        cursor = response.cursor;
        values = next;
        snapshot = [...values.values()];
        return snapshot;
      } catch (error) {
        cursor = '';
        throw error;
      }
    };
  };
  const receive = direction(true);
  let received: DcSourcePointUpdate[] | undefined;
  let destinationSnapshot: DcPointUpdate[] = [];
  let publishedDestination: DcPointUpdate[] | undefined;
  let publishedSource: DcSourcePointUpdate[] | undefined;
  return {
    source: direction(false),
    // 双路都成功并确认目标仍在显示时才标为已发布，避免单路失败时丢失另一侧的变化。
    acceptPair(destination: DcPointUpdate[], source: DcSourcePointUpdate[]) {
      if (destination === publishedDestination && source === publishedSource) return false;
      publishedDestination = destination;
      publishedSource = source;
      return true;
    },
    async destination(connId: number, tags: string[]) {
      const updates = await receive(connId, tags);
      if (received === updates) return destinationSnapshot;
      received = updates;
      destinationSnapshot = updates.map(point => ({
        src_conn_id: 0, src_tag: '', dst_conn_id: connId, dst_tag: point.tag,
        value: point.value, ts_ms: point.ts_ms, quality: point.quality, quality_flags: point.quality_flags,
      }));
      return destinationSnapshot;
    },
  };
}
