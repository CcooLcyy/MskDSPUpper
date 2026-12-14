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

  const publish = () => {
    timer = undefined;
    const tags = [...new Set([...visible].map(row => rows.get(row)!))].sort();
    if (tags.length === snapshot.tags.length && tags.every((tag, i) => tag === snapshot.tags[i])) return;
    const session: VisiblePointSession = snapshot.session ?? {
      canRead: () => snapshot.session === session && observer !== undefined && timer === undefined,
    };
    snapshot = tags.length ? { tags, session } : inactive;
    notify?.();
  };
  const schedule = () => {
    // 等滚动、展开和虚拟行换入稳定后再换查询，避免快速滑动反复重建游标。
    if (timer !== undefined) window.clearTimeout(timer);
    timer = window.setTimeout(publish, 60);
  };
  const stop = () => {
    observer?.disconnect();
    observer = undefined;
    visible.clear();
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
        if (!rows.size) stop();
        else if (visible.delete(row)) schedule();
      };
    },
  };
}

export function useVisiblePointRows(owner: PointTableOwner | null) {
  const enabled = useCapability('realtime');
  const rows = useMemo(() => owner && enabled ? createVisiblePointRows() : null, [owner, enabled]);
  const snapshot = useSyncExternalStore(rows?.subscribe ?? noSubscription, rows?.getSnapshot ?? readInactive, readInactive);
  return { observeTag: rows?.observeTag, realtimeTags: snapshot.tags, realtimeSession: snapshot.session };
}
