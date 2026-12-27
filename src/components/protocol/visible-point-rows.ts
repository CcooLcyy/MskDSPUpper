import { useMemo, useSyncExternalStore } from 'react';
import { useCapability } from '../../offline/use-capability';
import type { PointTableOwner } from './point-table-owner';

export interface VisiblePointSession {
  canRead: () => boolean;
}

interface VisibleRows {
  tags: string[];
  session?: VisiblePointSession;
}

const inactive: VisibleRows = { tags: [] };
const readInactive = () => inactive;
const noSubscription = () => () => {};

/** 每个点表实例只观察运行列所在的行。浏览器负责滚动容器裁剪，无需滚动时遍历点表。 */
export function createVisiblePointRows() {
  const rows = new Map<Element, string>();
  const visible = new Set<Element>();
  let snapshot = inactive;
  let observer: IntersectionObserver | undefined;
  let notify: (() => void) | undefined;
  let timer: number | undefined;
  let order: readonly string[] = [];
  let positions = new Map<string, number>();
  let buffer: { first: number; end: number } | undefined;

  const bufferedTags = () => {
    const visibleTags = [...new Set([...visible].map(row => rows.get(row)!))];
    if (!order.length || !visibleTags.length) return visibleTags.sort();
    const indices = visibleTags.map(tag => positions.get(tag)).filter((i): i is number => i !== undefined);
    if (!indices.length) return [];
    const first = Math.min(...indices);
    const end = Math.max(...indices) + 1;
    const size = end - first;
    const margin = Math.ceil(size / 2);
    if (!buffer || buffer.first > Math.max(0, first - margin)
      || buffer.end < Math.min(order.length, end + margin) || buffer.end - buffer.first > size * 4) {
      buffer = { first: Math.max(0, first - size), end: Math.min(order.length, end + size) };
    }
    // 可见标签优先。虚拟表只挂载少量行，预取范围必须按筛选、排序后的业务顺序计算。
    const tags = new Set(visibleTags.filter(tag => positions.has(tag)));
    for (let i = buffer.first; i < buffer.end && tags.size < 512; i++) tags.add(order[i]);
    return [...tags].sort();
  };

  const publish = () => {
    timer = undefined;
    const tags = bufferedTags();
    if (tags.length === snapshot.tags.length && tags.every((tag, i) => tag === snapshot.tags[i])) return;
    const session: VisiblePointSession = snapshot.session ?? {
      canRead: () => snapshot.session === session && observer !== undefined && timer === undefined,
    };
    snapshot = tags.length ? { tags, session } : inactive;
    notify?.();
  };
  const schedule = () => {
    // 等滚动、展开和虚拟行换入稳定后再换查询，避免快速滑动反复重建游标。
    if (timer === undefined) timer = window.setTimeout(publish, 60);
  };
  const stop = () => {
    observer?.disconnect();
    observer = undefined;
    visible.clear();
    buffer = undefined;
    if (timer !== undefined) window.clearTimeout(timer);
    publish();
  };
  const watch = () => {
    if (!notify || observer || !rows.size || document.visibilityState === 'hidden') return;
    observer = new IntersectionObserver((entries, source) => {
      if (source !== observer) return;
      for (const { target, isIntersecting } of entries) {
        if (!rows.has(target)) continue;
        if (isIntersecting) visible.add(target);
        else visible.delete(target);
      }
      schedule();
    });
    for (const row of rows.keys()) observer.observe(row);
  };
  const visibilityChanged = () => {
    if (document.visibilityState === 'hidden') stop();
    else watch();
  };

  return {
    getSnapshot: () => snapshot,
    setOrder(tags: readonly string[]) {
      if (tags.length === order.length && tags.every((tag, index) => order[index] === tag)) return;
      order = tags;
      positions = new Map(tags.map((tag, index) => [tag, index]));
      buffer = undefined;
      if (visible.size) schedule();
    },
    subscribe(listener: () => void) {
      notify = listener;
      document.addEventListener('visibilitychange', visibilityChanged);
      watch();
      return () => {
        notify = undefined;
        document.removeEventListener('visibilitychange', visibilityChanged);
        stop();
      };
    },
    observeTag(element: HTMLSpanElement | null) {
      const tag = element?.dataset.realtimeTag;
      if (!element || !tag) return;
      const row = element.closest('[data-row-key]') ?? element;
      rows.set(row, tag);
      if (observer) observer.observe(row);
      else watch();
      return () => {
        observer?.unobserve(row);
        rows.delete(row);
        if (!rows.size && !order.length) stop();
        else if (visible.delete(row)) schedule();
      };
    },
  };
}

export function useVisiblePointRows(owner: PointTableOwner | null) {
  const enabled = useCapability('realtime');
  const rows = useMemo(() => owner && enabled ? createVisiblePointRows() : null, [owner, enabled]);
  const snapshot = useSyncExternalStore(rows?.subscribe ?? noSubscription, rows?.getSnapshot ?? readInactive, readInactive);
  return {
    observeTag: rows?.observeTag, setRealtimeOrder: rows?.setOrder,
    realtimeTags: snapshot.tags, realtimeSession: snapshot.session,
  };
}
