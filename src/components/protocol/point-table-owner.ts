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

interface PointTableRead {
  connName: string;
  error: string | null;
}

/** 同一连接合并重试。切换时只让最新选择接续读取，迟到的成功和失败均不能更新当前页。 */
export function usePointTableRead(
  owner: PointTableOwner | null,
  request: { current: number },
  markFailure: (owner: PointTableOwner | null, retry?: () => void) => void,
  read: (connName: string, requestId: number) => Promise<void>,
  failureLabel: string,
) {
  const [pointTableRead, setRead] = usePointTableState<PointTableRead | null>(owner, null);
  const confirmed = useRef<PointTableOwner | null>(null);
  const pending = useRef<{ owner: PointTableOwner; requestId: number; done: Promise<void> } | null>(null);
  const loadPoints = useCallback(async function load(connName: string): Promise<void> {
    if (!owner?.isCurrent() || owner.connName !== connName) return;
    const previous = pending.current;
    if (previous?.owner === owner && previous.requestId === request.current) return previous.done;
    const requestId = ++request.current;
    markFailure(null);
    setRead(null);
    const current = () => owner.isCurrent() && requestId === request.current;
    const run = async () => {
      await previous?.done;
      if (!current()) return;
      try {
        await read(connName, requestId);
        if (!current()) return;
        confirmed.current = owner;
        setRead({ connName, error: null });
      } catch (error) {
        if (!current()) return;
        console.warn(failureLabel, error);
        const message = error instanceof Error ? error.message : String(error);
        setRead({ connName, error: message || failureLabel });
        // 有上次结果时沿用归属实例，避免恢复连接列表后清空仍可查看的点表。
        markFailure(owner, confirmed.current === owner ? () => void load(connName) : undefined);
      }
    };
    const done = run();
    pending.current = { owner, requestId, done };
    await done;
    if (pending.current?.done === done) pending.current = null;
  }, [owner, request, markFailure, read, failureLabel, setRead]);

  return {
    loadPoints, pointTableRead,
    pointsLoading: owner !== null && pointTableRead === null,
    pointTableReady: pointTableRead !== null && pointTableRead.error === null,
    pointTableError: pointTableRead?.error ?? null,
  };
}
