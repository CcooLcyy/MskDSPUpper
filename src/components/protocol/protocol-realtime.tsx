import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Tag, Typography } from 'antd';
import { api } from '../../adapters';
import type { DcPointUpdate, DcPointValue, DcSourcePointUpdate } from '../../adapters';
import type { VisiblePointsResult } from '../../adapters/types';
import type { VisiblePointSession } from './visible-point-rows';
import { useCapability } from '../../offline/use-capability.ts';
import { formatAutoRealtimeNumber, formatDecimalDisplay } from '../../utils/realtime-value';

const { Text } = Typography;

const QUALITY_META: Record<number, { label: string; color: string }> = {
  0: { label: '未指定', color: 'default' },
  1: { label: '正常', color: 'green' },
  2: { label: '异常', color: 'red' },
  3: { label: '不确定', color: 'orange' },
};

const PROTOCOL_SOURCE_LATEST_REFRESH_MS = 500;
const MAX_RETRY_MS = 8000;

export type ProtocolRealtimeCellRevision = {
  value: number;
  timestamp: number;
  quality: number;
};

export type ProtocolRealtimeQueryMode = 'source' | 'destination';

type ProtocolRealtimeState = {
  realtimeByTag: Record<string, DcSourcePointUpdate>;
  realtimeRevisionByTag: Record<string, ProtocolRealtimeCellRevision>;
};

function createEmptyRealtimeCellRevision(): ProtocolRealtimeCellRevision {
  return {
    value: 0,
    timestamp: 0,
    quality: 0,
  };
}

// 未启用查询时复用空映射，避免配置页面的输入使点表列缓存失效。
function emptyRealtime(): ProtocolRealtimeState {
  return { realtimeByTag: Object.create(null), realtimeRevisionByTag: Object.create(null) };
}

const EMPTY_REALTIME_STATE = emptyRealtime();

type Field = keyof ProtocolRealtimeCellRevision;

// 订阅只在有单元格挂载时存在，缓冲区中的点只更新数据，不触发表格渲染。
export function createRealtimeCells(
  connId: number | null | undefined, mode: ProtocolRealtimeQueryMode,
  session: VisiblePointSession | undefined, enabled: boolean,
) {
  let current = EMPTY_REALTIME_STATE;
  const mounted = new Map<string, Map<Field, Set<() => void>>>();
  return {
    read: (tag: string) => current.realtimeByTag[tag],
    revision: (tag: string, field: Field) => current.realtimeRevisionByTag[tag]?.[field],
    subscribe(tag: string, field: Field, notify: () => void) {
      const fields = mounted.get(tag) ?? new Map<Field, Set<() => void>>();
      mounted.set(tag, fields);
      const listeners = fields.get(field) ?? new Set<() => void>();
      fields.set(field, listeners);
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
        if (!listeners.size) fields.delete(field);
        if (!fields.size) mounted.delete(tag);
      };
    },
    publish(next: ProtocolRealtimeState, query: RealtimeQuery) {
      if (!enabled || query.connId !== connId || query.mode !== mode || query.session !== session) return;
      const before = current;
      current = next;
      mounted.forEach((fields, tag) => {
        if (before.realtimeByTag[tag] === next.realtimeByTag[tag]) return;
        fields.forEach((listeners, field) => {
          if (before.realtimeRevisionByTag[tag]?.[field] !== next.realtimeRevisionByTag[tag]?.[field]) {
            listeners.forEach(notify => notify());
          }
        });
      });
    },
  };
}

export type RealtimeCells = ReturnType<typeof createRealtimeCells>;

function normalizeTags(tags: string[]): string[] {
  // Tags are DataCenter keys; preserve whitespace because it is part of the exact tag identity.
  return Array.from(new Set(tags.filter((tag) => tag.length > 0)));
}

function normalizeDestinationUpdate(update: DcPointUpdate): DcSourcePointUpdate {
  return {
    conn_id: update.dst_conn_id,
    tag: update.dst_tag,
    value: update.value,
    ts_ms: update.ts_ms,
    quality: update.quality,
    quality_flags: update.quality_flags,
    sequence: 0,
  };
}

function arePointValuesEqual(
  left: DcPointValue | null | undefined,
  right: DcPointValue | null | undefined,
): boolean {
  if (left == null || right == null) {
    return left == null && right == null;
  }

  if (left.type !== right.type) {
    return false;
  }

  if (left.type === 'Bytes' && right.type === 'Bytes') {
    if (left.value.length !== right.value.length) {
      return false;
    }

    return left.value.every((value, index) => value === right.value[index]);
  }

  return left.value === right.value;
}

function arePointUpdatesEqual(left: DcSourcePointUpdate | undefined, right: DcSourcePointUpdate): boolean {
  if (!left) {
    return false;
  }

  return left.conn_id === right.conn_id
    && left.tag === right.tag
    && left.ts_ms === right.ts_ms
    && left.quality === right.quality
    && left.quality_flags === right.quality_flags
    && left.sequence === right.sequence
    && arePointValuesEqual(left.value, right.value);
}

function getNextRealtimeCellRevision(
  previousUpdate: DcSourcePointUpdate | undefined,
  nextUpdate: DcSourcePointUpdate,
  previousRevision: ProtocolRealtimeCellRevision | undefined,
): ProtocolRealtimeCellRevision {
  if (!previousUpdate) {
    return previousRevision ?? createEmptyRealtimeCellRevision();
  }

  const nextRevision = previousRevision
    ? { ...previousRevision }
    : createEmptyRealtimeCellRevision();

  if (!arePointValuesEqual(previousUpdate.value, nextUpdate.value)) {
    nextRevision.value += 1;
  }

  if (previousUpdate.ts_ms !== nextUpdate.ts_ms) {
    nextRevision.timestamp += 1;
  }

  if (previousUpdate.quality !== nextUpdate.quality || previousUpdate.quality_flags !== nextUpdate.quality_flags) {
    nextRevision.quality += 1;
  }

  return nextRevision;
}

interface RealtimeQuery {
  connId: number;
  mode: ProtocolRealtimeQueryMode;
  tags: string[];
  session?: VisiblePointSession;
}

interface RealtimeResult {
  query: RealtimeQuery;
  realtime: ProtocolRealtimeState;
  error: string | null;
}

// 同一运行视图滚动时保留仍在视口中的点。切换连接、方向、视图后不继承。
function visibleState(query: RealtimeQuery, previous: RealtimeResult | null) {
  if (previous?.query === query) return previous.realtime;
  if (!previous || !query.session || query.session !== previous.query.session
    || query.connId !== previous.query.connId || query.mode !== previous.query.mode) return EMPTY_REALTIME_STATE;
  const kept = emptyRealtime();
  for (const tag of query.tags) {
    const update = previous.realtime.realtimeByTag[tag];
    if (!update) continue;
    kept.realtimeByTag[tag] = update;
    kept.realtimeRevisionByTag[tag] = previous.realtime.realtimeRevisionByTag[tag];
  }
  return Object.keys(kept.realtimeByTag).length ? kept : EMPTY_REALTIME_STATE;
}

function mergeRealtimeUpdates(
  previous: ProtocolRealtimeState,
  response: VisiblePointsResult,
  connId: number,
  tags: Set<string>,
): ProtocolRealtimeState {
  let next = previous;
  const writable = () => {
    if (next === previous) {
      next = emptyRealtime();
      Object.assign(next.realtimeByTag, previous.realtimeByTag);
      Object.assign(next.realtimeRevisionByTag, previous.realtimeRevisionByTag);
    }
    return next;
  };
  const remove = (tag: string) => {
    if (!next.realtimeByTag[tag]) return;
    delete writable().realtimeByTag[tag];
    delete next.realtimeRevisionByTag[tag];
  };
  const apply = (update: DcSourcePointUpdate) => {
    const tag = update.tag;
    const old = previous.realtimeByTag[tag];
    if (arePointUpdatesEqual(old, update)) return;
    writable().realtimeByTag[tag] = update;
    next.realtimeRevisionByTag[tag] = getNextRealtimeCellRevision(old, update, previous.realtimeRevisionByTag[tag]);
  };

  const missing = response.full ? new Set(Object.keys(previous.realtimeByTag)) : null;
  for (const update of response.updates) {
    if (update.conn_id !== connId || !tags.has(update.tag)) continue;
    missing?.delete(update.tag);
    apply(update);
  }
  missing?.forEach(remove);
  response.removed.forEach(remove);
  for (const { tag, ts_ms } of response.times) {
    const old = next.realtimeByTag[tag];
    if (old) apply({ ...old, ts_ms });
  }
  return next;
}

async function readVisiblePoints({ connId, tags, mode }: RealtimeQuery, cursor: string): Promise<VisiblePointsResult> {
  if (typeof api.dcReadVisiblePoints === 'function') {
    return api.dcReadVisiblePoints(connId, tags, mode === 'destination', cursor);
  }
  const updates = mode === 'destination'
    ? (await api.dcGetLatest(connId, tags)).map(normalizeDestinationUpdate)
    : await api.dcGetSourceLatest(connId, tags);
  return { cursor: '', full: true, updates, removed: [], times: [] };
}

export function useProtocolRealtime(
  sourceConnId: number | null | undefined,
  tags: string[],
  mode: ProtocolRealtimeQueryMode = 'source',
  session?: VisiblePointSession,
  cellsOnly = false,
): {
  cells: RealtimeCells;
  realtimeByTag: Record<string, DcSourcePointUpdate>;
  realtimeRevisionByTag: Record<string, ProtocolRealtimeCellRevision>;
  loading: boolean;
  error: string | null;
  retry: () => void;
} {
  const normalizedTags = useMemo(() => normalizeTags(tags), [tags]);
  // 离线工作区没有实时数据：直接视为无查询，既不请求也不轮询。
  const realtimeEnabled = useCapability('realtime');
  const query = useMemo(() => (
    realtimeEnabled && sourceConnId && normalizedTags.length > 0
      ? { connId: sourceConnId, tags: normalizedTags, mode, session }
      : null
  ), [realtimeEnabled, sourceConnId, normalizedTags, mode, session]);
  const requestInFlight = useRef<Promise<boolean> | null>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const published = useRef<RealtimeResult | null>(null);
  const [result, setResult] = useState<RealtimeResult | null>(null);
  // 同一视图换窗口时保留交集；方向或连接变化时同步隔离，避免短暂显示旧设备数据。
  const cells = useMemo(() => createRealtimeCells(sourceConnId, mode, session, realtimeEnabled),
    [sourceConnId, mode, session, realtimeEnabled]);

  useEffect(() => {
    if (!query) return undefined;

    const { connId, tags: queryTags } = query;
    const activeTags = new Set(queryTags);
    let cancelled = false;
    let timer: number | undefined;
    let cursor = '';
    let failures = 0;
    let realtime = visibleState(query, published.current);

    const publishResult = (error: string | null) => {
      if (cancelled) return;
      const last = published.current;
      if (last?.query === query && last.realtime === realtime && last.error === error) return;
      published.current = { query, realtime, error };
      if (cellsOnly) {
        cells.publish(realtime, query);
        if (last?.query === query && last.error === error
          && Boolean(Object.keys(last.realtime.realtimeByTag).length) === Boolean(Object.keys(realtime.realtimeByTag).length)) return;
      }
      setResult(published.current);
    };

    const readSnapshot = async () => {
      try {
        const response = await readVisiblePoints(query, cursor);
        if (cancelled) return false;
        if (!cursor && !response.full) throw new Error('实时查询缺少初始快照');
        realtime = mergeRealtimeUpdates(realtime, response, connId, activeTags);
        cursor = response.cursor;
        failures = 0;
        publishResult(null);
        return true;
      } catch (reason) {
        cursor = '';
        failures++;
        publishResult(String(reason) || '实时数据读取失败');
        return false;
      }
    };

    const refresh = async () => {
      // 切换查询时等旧请求完成，已清理的查询会丢弃迟到结果。
      if (requestInFlight.current) {
        await requestInFlight.current;
      }
      if (cancelled) return;
      // 视口仍在滚动时暂停旧标签查询。若最终标签未变，同一游标可继续使用。
      if (query.session && !query.session.canRead()) {
        timer = window.setTimeout(() => { void refresh(); }, 100);
        return;
      }

      const startedAt = performance.now();
      const request = readSnapshot();
      requestInFlight.current = request;
      const succeeded = await request;
      requestInFlight.current = null;
      if (cancelled) return;

      // 成功按起点计时，失败从完成时刻起退避。游标只在本轮查询内有效。
      const delayMs = succeeded
        ? Math.max(0, Math.ceil(startedAt + PROTOCOL_SOURCE_LATEST_REFRESH_MS - performance.now()))
        : Math.min(MAX_RETRY_MS, PROTOCOL_SOURCE_LATEST_REFRESH_MS * 2 ** (failures - 1));
      timer = window.setTimeout(() => { void refresh(); }, delayMs);
    };

    retryRef.current = () => {
      if (cancelled || requestInFlight.current) return;
      window.clearTimeout(timer);
      void refresh();
    };
    void refresh();

    return () => {
      cancelled = true;
      retryRef.current = null;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [query, cells, cellsOnly]);

  const current = query && result?.query === query ? result : null;
  const visible = useMemo(() => query ? visibleState(query, result) : EMPTY_REALTIME_STATE, [query, result]);
  return {
    cells,
    ...visible,
    loading: query !== null && current === null && visible === EMPTY_REALTIME_STATE,
    error: current?.error ?? null,
    retry: () => retryRef.current?.(),
  };
}

export function formatProtocolRealtimeValue(value: DcPointValue | null): string {
  if (!value) {
    return '-';
  }

  switch (value.type) {
    case 'Bool':
      return value.value ? 'true' : 'false';
    case 'Int':
      return String(value.value);
    case 'Double':
      return formatAutoRealtimeNumber(value.value);
    case 'Decimal':
      return formatDecimalDisplay(value.value);
    case 'String':
      return value.value;
    case 'Bytes':
      return `[${value.value.length} 字节]`;
    default:
      return '-';
  }
}

export function formatProtocolRealtimeTimestamp(tsMs: number): string {
  if (tsMs <= 0) {
    return '-';
  }

  const date = new Date(tsMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');

  return `${hh}:${mm}:${ss}.${ms}`;
}

function renderProtocolRealtimeCell(
  content: React.ReactNode,
  _revision: number | null | undefined,
  options?: { monospace?: boolean },
): React.ReactNode {
  const className = options?.monospace ? 'protocol-realtime-cell protocol-realtime-cell--mono' : 'protocol-realtime-cell';
  return (
    <span className={className}>
      {content}
    </span>
  );
}

export function renderProtocolRealtimeQuality(quality: number | null | undefined): React.ReactNode {
  if (quality == null) {
    return <Text type="secondary">-</Text>;
  }

  const meta = QUALITY_META[quality] ?? QUALITY_META[0];
  return <Tag color={meta.color}>{meta.label}</Tag>;
}

export function renderProtocolRealtimePlaceholder(): React.ReactNode {
  return <Text type="secondary">-</Text>;
}

export function renderProtocolRealtimeValueCell(
  update: DcSourcePointUpdate | null | undefined,
  revision: number | null | undefined,
): React.ReactNode {
  return renderProtocolRealtimePointValueCell(update?.value, revision);
}

export function renderProtocolRealtimePointValueCell(
  value: DcPointValue | null | undefined,
  revision: number | null | undefined,
): React.ReactNode {
  if (value === undefined) {
    return renderProtocolRealtimePlaceholder();
  }

  return renderProtocolRealtimeCell(formatProtocolRealtimeValue(value), revision);
}

export function renderProtocolRealtimeTimestampCell(
  update: DcSourcePointUpdate | null | undefined,
  revision: number | null | undefined,
): React.ReactNode {
  if (!update) {
    return renderProtocolRealtimePlaceholder();
  }

  return renderProtocolRealtimeCell(
    formatProtocolRealtimeTimestamp(update.ts_ms),
    revision,
    { monospace: true },
  );
}

export function renderProtocolRealtimeQualityCell(
  update: DcSourcePointUpdate | null | undefined,
  revision: number | null | undefined,
): React.ReactNode {
  if (!update) {
    return renderProtocolRealtimePlaceholder();
  }

  return renderProtocolRealtimeCell(renderProtocolRealtimeQuality(update.quality), revision);
}
