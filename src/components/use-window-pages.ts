import { useMemo, useSyncExternalStore } from 'react';

export interface WindowPage<T> {
  items: readonly T[];
  total: number;
  revision?: string;
  available?: number;
  warning?: string;
}

export interface WindowOptions<T> {
  enabled: boolean;
  read: (offset: number, limit: number) => Promise<WindowPage<T>>;
  initialSize?: number;
  refreshMs?: number;
}

interface WindowState<T> {
  total: number;
  items: ReadonlyMap<number, T>;
  revision?: string;
  available?: number;
  warning?: string;
  receivedAt?: number;
  loading: boolean;
  ready: boolean;
  error: string | null;
}

interface Range { first: number; end: number }

const range = (first: number, end: number) => ({ first, end });
const clampSize = (n: number) => Math.min(256, Math.max(1, Math.ceil(n)));

/** 同一查询只保留当前窗口。首次或跳转先读可见区，低水位时只补差集。 */
export function createWindowPages<T>({ enabled, read, initialSize = 24, refreshMs }: WindowOptions<T>) {
  const listeners = new Set<() => void>();
  let state: WindowState<T> = {
    total: 0, items: new Map(), loading: enabled, ready: false, error: null,
  };
  let viewport = range(0, clampSize(initialSize));
  let target = viewport;
  let generation = 0;
  let busy = false;
  let pendingRefresh = false;
  let settle: number | undefined;
  let polling: number | undefined;
  const active = () => enabled && listeners.size > 0 && document.visibilityState !== 'hidden';
  const publish = (next: WindowState<T>) => {
    state = next;
    listeners.forEach(listener => listener());
  };
  const plan = (force = false) => {
    const size = clampSize(viewport.end - viewport.first);
    const first = Math.max(0, viewport.first - size);
    const end = viewport.end + size;
    const margin = Math.ceil(size / 2);
    if (!force && target.first <= Math.max(0, viewport.first - margin)
      && target.end >= viewport.end + margin && target.end - target.first <= size * 4) return;
    target = range(first, end);
  };
  const missing = ({ first, end }: Range) => {
    const max = Math.min(end, state.ready ? state.total : end);
    let i = first;
    while (i < max && state.items.has(i)) i++;
    if (i >= max) return;
    let j = i + 1;
    while (j < max && !state.items.has(j) && j - i < 256) j++;
    return range(i, j);
  };
  const keep = (items: ReadonlyMap<number, T>) => {
    const result = new Map<number, T>();
    items.forEach((value, i) => {
      if (i >= target.first && i < target.end) result.set(i, value);
    });
    return result;
  };
  const pollLater = () => {
    window.clearTimeout(polling);
    if (refreshMs && active()) polling = window.setTimeout(refresh, refreshMs);
  };
  async function pump() {
    if (!active() || busy || settle !== undefined) return;
    const refreshing = pendingRefresh;
    const next = refreshing
      ? (target.end - target.first > 256 ? viewport : target)
      : missing(viewport) ?? missing(target);
    if (!next) {
      const items = keep(state.items);
      if (items.size !== state.items.size) publish({ ...state, items });
      pollLater();
      return;
    }
    const serial = generation;
    const offset = next.first;
    const limit = Math.min(next.end - offset, 256);
    pendingRefresh = false;
    busy = true;
    let failed = false;
    if (!state.ready && !state.loading) publish({ ...state, loading: true, error: null });
    try {
      const page = await read(offset, limit);
      if (serial !== generation) return;
      if (!Number.isSafeInteger(page.total) || page.total < 0 || page.items.length > limit
        || page.items.length > Math.max(0, page.total - offset) || (offset < page.total && !page.items.length)) {
        throw new Error('分页响应的条数与总数不一致');
      }
      // 快速拖动期间只接纳最终窗口的数据。版本改变即废弃所有旧行，优先补回视口。
      if (offset >= target.end || offset + limit <= target.first) return;
      // SFTP 同一目录句柄的总数可随遍历增加，已有前缀仍有效。
      const reset = refreshing || state.revision !== page.revision
        || (state.total !== page.total && (!page.revision || page.total < state.total));
      const items = reset ? new Map<number, T>() : keep(state.items);
      page.items.forEach((item, i) => {
        const index = offset + i;
        if (index >= target.first && index < target.end) items.set(index, item);
      });
      if (page.total && viewport.first >= page.total) {
        const size = clampSize(viewport.end - viewport.first);
        viewport = range(Math.max(0, page.total - size), page.total);
        plan(true);
      }
      publish({
        items, total: page.total, revision: page.revision, ready: true, error: null, loading: false,
        available: page.available, warning: page.warning, receivedAt: Date.now(),
      });
    } catch (reason) {
      if (serial !== generation || offset >= target.end || offset + limit <= target.first) return;
      failed = true;
      publish({ ...state, loading: false, error: String(reason) || '读取失败' });
      pollLater();
    } finally {
      if (serial === generation) {
        busy = false;
        // 只阻止本次失败后的原地重试。先前窗口的错误不能挡住新的滚动目标。
        if (!failed || pendingRefresh) void pump();
      }
    }
  }
  function refresh() {
    if (!active()) return;
    pendingRefresh = true;
    void pump();
  }
  const retry = () => {
    if (!active() || busy) return;
    if (!missing(viewport) && !missing(target)) pendingRefresh = true;
    void pump();
  };
  const show = (first: number, last: number) => {
    if (!enabled || !Number.isFinite(first) || !Number.isFinite(last) || last < first) return;
    first = Math.max(0, Math.floor(first));
    const end = first + clampSize(last - first + 1);
    const previous = target;
    const same = viewport.first === first && viewport.end === end;
    viewport = range(first, end);
    plan();
    if (same && target === previous) return;
    // 连续滚动期间定期读取最新位置，避免一直等到松开滚轮才补页。
    if (settle !== undefined) return;
    settle = window.setTimeout(() => {
      settle = undefined;
      void pump();
    }, 55);
  };
  const visibilityChanged = () => {
    if (active()) {
      if (refreshMs && state.ready) refresh();
      else void pump();
    } else {
      window.clearTimeout(polling);
    }
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1 && enabled) {
      document.addEventListener('visibilitychange', visibilityChanged);
      // 严格模式下临时挂载会立即释放，避免为它启动远程请求或打开目录句柄。
      const serial = generation;
      void Promise.resolve().then(() => { if (serial === generation) void pump(); });
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      document.removeEventListener('visibilitychange', visibilityChanged);
      generation++;
      busy = false;
      window.clearTimeout(settle);
      window.clearTimeout(polling);
      settle = undefined;
    };
  };
  return { subscribe, getSnapshot: () => state, show, refresh, retry };
}

export function useWindowPages<T>({ enabled, read, initialSize, refreshMs }: WindowOptions<T>) {
  const controller = useMemo(() => createWindowPages<T>({ enabled, read, initialSize, refreshMs }),
    [enabled, read, initialSize, refreshMs]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  return useMemo(() => ({
    ...state, show: controller.show, refresh: controller.refresh, retry: controller.retry,
  }), [state, controller]);
}
