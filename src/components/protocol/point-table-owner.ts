import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface PointTableOwner {
  connName: string;
  connId: number;
  generation: number;
  isCurrent: () => boolean;
}

/** 只在归属改变时换实例。同名同 ID 重连、A → B → A 也不能接收旧实例的响应。 */
export function usePointTableOwner(
  connName: string | null,
  connId: number | undefined,
  generation: number,
  request: { current: number },
) {
  const active = useRef<PointTableOwner | null>(null);
  const owner = useMemo(() => {
    if (!connName || connId === undefined) return null;
    const next: PointTableOwner = {
      connName, connId, generation,
      isCurrent: () => active.current === next,
    };
    return next;
  }, [connName, connId, generation]);
  useLayoutEffect(() => {
    active.current = owner;
    return () => {
      active.current = null;
      request.current += 1;
    };
  }, [owner, request]);
  return owner;
}

/** 首次渲染新连接时就隐藏旧表，异步保存完成时只允许写回发起操作的实例。 */
export function usePointTableState<T>(owner: PointTableOwner | null, empty: T) {
  const [initial] = useState(empty);
  const [data, setData] = useState<{ owner: PointTableOwner; value: T } | null>(null);
  const update = useCallback((value: T) => {
    if (owner?.isCurrent()) setData({ owner, value });
  }, [owner]);
  return [data && data.owner === owner ? data.value : initial, update] as const;
}
