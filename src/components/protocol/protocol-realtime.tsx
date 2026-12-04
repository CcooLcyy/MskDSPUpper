import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Tag, Typography } from 'antd';
import { api } from '../../adapters';
import type { DcPointUpdate, DcPointValue, DcSourcePointUpdate } from '../../adapters';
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
const EMPTY_REALTIME_STATE: ProtocolRealtimeState = {
  realtimeByTag: {},
  realtimeRevisionByTag: {},
};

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
    sequence: 0,
  };
}

function buildUpdateMap(updates: DcSourcePointUpdate[], sourceConnId: number): Record<string, DcSourcePointUpdate> {
  const next: Record<string, DcSourcePointUpdate> = {};
  for (const update of updates) {
    if (update.conn_id === sourceConnId) {
      next[update.tag] = update;
    }
  }
  return next;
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

  if (previousUpdate.quality !== nextUpdate.quality) {
    nextRevision.quality += 1;
  }

  return nextRevision;
}

function mergeRealtimeUpdates(
  previous: ProtocolRealtimeState,
  updatesByTag: Record<string, DcSourcePointUpdate>,
): ProtocolRealtimeState {
  let changed = false;
  const nextRealtimeByTag = { ...previous.realtimeByTag };
  const nextRealtimeRevisionByTag = { ...previous.realtimeRevisionByTag };

  for (const [tag, update] of Object.entries(updatesByTag)) {
    const previousUpdate = previous.realtimeByTag[tag];

    if (arePointUpdatesEqual(previousUpdate, update)) {
      continue;
    }

    changed = true;
    nextRealtimeByTag[tag] = update;
    nextRealtimeRevisionByTag[tag] = getNextRealtimeCellRevision(
      previousUpdate,
      update,
      nextRealtimeRevisionByTag[tag],
    );
  }

  return changed
    ? {
        realtimeByTag: nextRealtimeByTag,
        realtimeRevisionByTag: nextRealtimeRevisionByTag,
      }
    : previous;
}

export function useProtocolRealtime(
  sourceConnId: number | null | undefined,
  tags: string[],
  mode: ProtocolRealtimeQueryMode = 'source',
): {
  realtimeByTag: Record<string, DcSourcePointUpdate>;
  realtimeRevisionByTag: Record<string, ProtocolRealtimeCellRevision>;
  loading: boolean;
  error: string | null;
} {
  const normalizedTags = useMemo(() => normalizeTags(tags), [tags]);
  // 离线工作区没有实时数据：直接视为无查询，既不请求也不轮询。
  const realtimeEnabled = useCapability('realtime');
  const query = useMemo(() => (
    realtimeEnabled && sourceConnId && normalizedTags.length > 0
      ? { connId: sourceConnId, tags: normalizedTags, mode }
      : null
  ), [realtimeEnabled, sourceConnId, normalizedTags, mode]);
  const requestInFlight = useRef<Promise<boolean> | null>(null);
  const [result, setResult] = useState<{
    query: NonNullable<typeof query>;
    realtime: ProtocolRealtimeState;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!query) return undefined;

    const { connId, tags: queryTags, mode } = query;
    const activeTags = new Set(queryTags);
    let cancelled = false;
    let timer: number | undefined;

    console.info('协议实时值查询模式已启用', { connId, mode, tagCount: queryTags.length });

    const publishResult = (updates: Record<string, DcSourcePointUpdate> | null, error: string | null) => {
      if (cancelled) return;

      setResult((previous) => {
        const last = previous?.query === query ? previous : null;
        const realtime = last?.realtime ?? EMPTY_REALTIME_STATE;
        const next = updates ? mergeRealtimeUpdates(realtime, updates) : realtime;
        return last && last.realtime === next && last.error === error
          ? last
          : { query, realtime: next, error };
      });
    };

    const readSnapshot = async () => {
      try {
        const updates = mode === 'destination'
          ? (await api.dcGetLatest(connId, queryTags)).map(normalizeDestinationUpdate)
          : await api.dcGetSourceLatest(connId, queryTags);
        if (cancelled) return false;

        const updatesByTag = buildUpdateMap(updates, connId);
        const currentUpdates = Object.fromEntries(
          Object.entries(updatesByTag).filter(([tag]) => activeTags.has(tag)),
        );
        publishResult(currentUpdates, null);
        return true;
      } catch (reason) {
        publishResult(null, String(reason));
        return false;
      }
    };

    const refresh = async () => {
      // 切换查询时等旧请求完成，已清理的查询会丢弃迟到结果。
      if (requestInFlight.current) {
        await requestInFlight.current;
      }
      if (cancelled) return;

      const startedAt = performance.now();
      const request = readSnapshot();
      requestInFlight.current = request;
      const succeeded = await request;
      requestInFlight.current = null;
      if (cancelled) return;

      // 成功后按请求起点计间隔，失败后等待一个完整周期再重试。
      const delayMs = succeeded
        ? Math.max(0, Math.ceil(startedAt + PROTOCOL_SOURCE_LATEST_REFRESH_MS - performance.now()))
        : PROTOCOL_SOURCE_LATEST_REFRESH_MS;
      timer = window.setTimeout(() => { void refresh(); }, delayMs);
    };

    void refresh();

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [query]);

  // 切换或重新启用查询时，首个响应到达前只显示空映射和加载状态。
  const current = query && result?.query === query ? result : null;
  return {
    ...(current?.realtime ?? EMPTY_REALTIME_STATE),
    loading: query !== null && current === null,
    error: current?.error ?? null,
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
  revision: number | null | undefined,
  options?: { monospace?: boolean },
): React.ReactNode {
  const classNames = ['protocol-realtime-cell'];
  if (revision != null && revision > 0) {
    classNames.push('protocol-realtime-cell--pulse');
  }
  if (options?.monospace) {
    classNames.push('protocol-realtime-cell--mono');
  }

  return (
    <span key={`protocol-realtime-${revision ?? 0}`} className={classNames.join(' ')}>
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
    <Text style={{ fontFamily: '"Consolas", monospace', fontSize: 12 }}>
      {formatProtocolRealtimeTimestamp(update.ts_ms)}
    </Text>,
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
