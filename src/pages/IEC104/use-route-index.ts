import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api, type DcRoute, type Iec104Point } from '../../adapters';
import type { PointTableOwner } from '../../components/protocol/point-table-owner';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText } from '../../utils/runtime-restart';
import { readPointRoutes } from './point-routes';
import { readMissingRouteValues, type PointRouteIndex } from './route-workspace';

interface Snapshot {
  query: object;
  index?: PointRouteIndex;
  missing?: Set<string>;
  error?: string;
}

/** 普通浏览仅查当前点位窗口。完整编辑与路由筛选复用同一份当前连接索引。 */
export function useRouteIndex(
  owner: PointTableOwner | null, points: Iec104Point[], paged: boolean, checkMissing = false,
) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const queue = useRef<Promise<void> | undefined>(undefined);
  const device = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const query = useMemo(() => owner && !device.pending && (points.length || !paged)
    ? { owner, points, paged, checkMissing, revision, device } : null, [owner, points, paged, checkMissing, revision, device]);

  useEffect(() => {
    if (!query) return;
    let disposed = false;
    const current = () => !disposed && query.owner.isCurrent() && query.device === getModuleOpsConnectionChange();
    const read = async () => {
      if (!current()) return;
      let index: PointRouteIndex | undefined;
      try {
        index = query.points.length
          ? await readPointRoutes(query.owner, current, query.paged ? query.points.map(point => point.tag) : undefined)
          : new Map<string, DcRoute[]>();
        if (!current()) return;
        const missing = query.checkMissing
          ? await readMissingRouteValues(query.owner.connId, query.points, index, api.dcGetLatest, current)
          : undefined;
        if (current() && missing !== null) setSnapshot({ query, index, missing });
      } catch (cause) {
        if (!current()) return;
        const error = formatErrorText(cause) || '无法核对当前连接的路由';
        console.warn('IEC104 点表路由读取失败', { connName: query.owner.connName, error });
        setSnapshot({ query, index, error });
      }
    };
    // 串行合并快速滚动产生的窗口，已失效的排队读取不会访问设备。
    const timer = window.setTimeout(() => {
      queue.current = (queue.current ?? Promise.resolve()).then(read);
    }, query.paged ? 60 : 0);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [query]);
  const result = query && snapshot?.query === query ? snapshot : undefined;
  return { index: result?.index, missing: result?.missing, loading: !!query && !result, error: result?.error, refresh };
}
