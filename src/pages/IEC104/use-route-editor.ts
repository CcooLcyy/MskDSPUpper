import { useCallback, useMemo, useRef } from 'react';
import type { DcEndpoint, DcRoute, Iec104Point } from '../../adapters';
import { usePointTableState, type PointTableOwner } from '../../components/protocol/point-table-owner';
import { useCompleteAction, type CompleteAction } from '../../components/protocol/use-point-source';
import { useConfigDraft } from '../../drafts/config-drafts';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText } from '../../utils/runtime-restart';
import { isRoutablePoint, sameRoutePoint, saveRouteEdits, verifyMatchSources, type RouteEdit, type RouteTarget } from './point-routes';
import {
  buildRoutePlan, sameSources, validateSources, type PointRouteIndex, type RouteDraft, type SourceChoice,
} from './route-workspace';
import type { StationMatch, StationProposal } from './station-route-match';

type SavedDraft = RouteDraft & { connId: number; runtimeGeneration?: string };
type Detail = { point: Iec104Point; before: DcRoute[]; initial?: SourceChoice[] };

interface Options {
  owner: (PointTableOwner & RouteTarget) | null;
  points: Iec104Point[];
  selected: string[];
  index?: PointRouteIndex;
  complete: CompleteAction;
  writable: boolean;
  key: string;
  onWriting: (value: boolean) => void;
  onSaved: (count: number, modified: boolean) => void;
  onRefresh: () => void;
  onHint: (text: string) => void;
}

function newDraft(owner: RouteTarget, targets: Iec104Point[]): SavedDraft {
  return { targets, connId: owner.connId, runtimeGeneration: owner.runtimeGeneration, rows: new Map() };
}

export function useRouteEditor({
  owner, points, selected, index, complete, writable, key, onWriting, onSaved, onRefresh, onHint,
}: Options) {
  const store = useConfigDraft<SavedDraft>('/protocol/iec104');
  const retained = store.read(key);
  const [saved, setDraft] = usePointTableState<SavedDraft | null>(owner, null);
  const [detail, setDetail] = usePointTableState<Detail | null>(owner, null);
  const [matching, setMatching] = usePointTableState(owner, false);
  const [review, setReview] = usePointTableState(owner, false);
  const [failure, setFailure] = usePointTableState(owner, '');
  const submitting = useRef(false);
  const byTag = useMemo(() => new Map(points.map(point => [point.tag, point])), [points]);
  const plan = useMemo(() => saved && index ? buildRoutePlan(saved, byTag, index) : undefined, [saved, byTag, index]);
  const draft = useMemo(() => {
    if (!saved || !plan?.confirmed) return saved;
    const rows = new Map(saved.rows);
    for (const tag of plan.confirmedTags) rows.delete(tag);
    return { ...saved, rows };
  }, [saved, plan]);
  const active = draft ?? retained;
  const stale = active && (active.connId !== owner?.connId || active.runtimeGeneration !== owner?.runtimeGeneration);
  const error = stale ? '连接编号或会话已变化，请放弃原草稿后重新选点' : plan?.error;
  const canSubmit = !!(writable && !error && plan?.changes.length && !plan.pending);
  const finished = !!(plan?.confirmed && !draft?.rows.size && !error);

  const update = useCallback((next: SavedDraft) => {
    if (next.rows.size || next.match) store.write(key, next);
    else store.clear(key);
    setDraft(next);
  }, [store, key, setDraft]);

  // 跨页操作仅在同一版本的完整点表到达后开始。恢复草稿不自动扩大到后来勾选的点。
  const begin = useCompleteAction(complete, (extend: boolean = false) => {
    if (!owner?.isCurrent() || !writable || submitting.current) return;
    const tags = retained && !extend ? [] : selected;
    const targets = tags.flatMap(tag => byTag.get(tag) ?? []);
    if ((!retained && !targets.length) || tags.length !== targets.length) {
      onHint('所选点位已变化，请重新勾选');
      return;
    }
    setFailure('');
    if (retained && extend) {
      const known = new Set(retained.targets.map(p => p.tag));
      update({ ...retained, targets: [...retained.targets, ...targets.filter(p => !known.has(p.tag))] });
    } else setDraft(retained ?? newDraft(owner, targets));
  });

  const choose = useCallback((tag: string, source: SourceChoice | undefined, fillEmpty = false) => {
    if (!writable || !draft || !index || !owner?.isCurrent() || submitting.current || stale) return;
    const rows = new Map(draft.rows);
    const excluded = new Set(draft.excluded);
    if (fillEmpty) {
      if (!source?.conn_id) return;
      const { module_name, conn_name, conn_id } = source;
      for (const point of draft.targets) {
        if (isRoutablePoint(point) && !excluded.has(point.tag) && !rows.has(point.tag) && !index.get(point.tag)?.length) {
          rows.set(point.tag, { before: [], after: [{ module_name, conn_name, conn_id }], kind: 'suggestion' });
        }
      }
    } else {
      const old = rows.get(tag);
      const before = old?.before ?? index.get(tag) ?? [];
      if (!source || ('tag' in source && sameSources(before.map(route => route.src), [source]))) {
        if (draft.match && old) excluded.add(tag);
        rows.delete(tag);
      } else {
        excluded.delete(tag);
        const matched = old?.matched && 'tag' in source && sameSources([old.matched.source], [source]) ? old.matched : undefined;
        rows.set(tag, { before, after: [source], kind: 'manual', matched });
      }
    }
    update({ ...draft, rows, excluded });
  }, [writable, draft, index, owner, update, stale]);

  const undo = useCallback((tag: string) => choose(tag, undefined), [choose]);
  const allowMatch = useCallback((tag: string) => {
    if (!draft || !writable || !owner?.isCurrent() || submitting.current || stale) return;
    const excluded = new Set(draft.excluded);
    excluded.delete(tag);
    update({ ...draft, excluded });
  }, [draft, writable, owner, stale, update]);
  const openDetail = useCallback((point: Iec104Point, routes: DcRoute[]) => {
    if (!owner?.isCurrent() || submitting.current) return;
    const pending = writable && !stale ? active?.rows.get(point.tag) : undefined;
    const row = pending && pending.after.every(item => 'tag' in item)
      && sameSources(routes.map(r => r.src), pending.after) ? undefined : pending;
    setDetail({ point, before: row?.before ?? routes, initial: row?.after });
  }, [active, owner, setDetail, writable, stale]);
  const closeDetail = useCallback(() => setDetail(null), [setDetail]);
  const stageDetail = useCompleteAction(complete, (original: Detail, after: DcEndpoint[]) => {
    if (!owner?.isCurrent() || !writable || submitting.current || stale || detail !== original) return;
    const { point, before } = original;
    const actual = byTag.get(point.tag);
    const invalid = validateSources(before, after);
    if (invalid || !actual || !isRoutablePoint(actual) || !sameRoutePoint(point, actual)) {
      onHint(invalid ?? '当前目标已变化，请重新选点');
      return;
    }
    const next = active ?? newDraft(owner, [point]);
    const rows = new Map(next.rows);
    const excluded = new Set(next.excluded);
    if (sameSources(before.map(route => route.src), after)) {
      if (next.match && rows.has(point.tag)) excluded.add(point.tag);
      rows.delete(point.tag);
    } else {
      excluded.delete(point.tag);
      const old = rows.get(point.tag)?.matched;
      const matched = old && after.some(item => sameSources([old.source], [item])) ? old : undefined;
      rows.set(point.tag, { before, after, kind: 'manual', matched });
    }
    const targets = next.targets.some(p => p.tag === point.tag) ? next.targets : [...next.targets, point];
    update({ ...next, rows, targets, excluded });
    setDetail(null);
    setFailure('');
    if (!active && rows.size) setReview(true);
  });

  const applyMatch = (match: StationMatch, proposals: StationProposal[]) => {
    if (!owner?.isCurrent() || !writable || !draft || !index || stale || submitting.current) return;
    // 重新匹配只重建本轮批量结果。逐点指定、显式删除与未完成的换源均优先。
    const rows = new Map([...draft.rows].filter(([, entry]) => entry.kind !== 'group'));
    for (const { point, before, source } of proposals) {
      if (!draft.excluded?.has(point.tag) && rows.get(point.tag)?.kind !== 'manual') {
        rows.set(point.tag, { before, after: [source], kind: 'group', matched: { match, source } });
      }
    }
    update({ ...draft, match, rows });
    setMatching(false);
  };

  const close = (discard: boolean) => {
    if (submitting.current || !owner?.isCurrent()) return;
    if (discard || finished) store.clear(key);
    else if (saved !== draft && draft) store.write(key, draft);
    setDraft(null);
    setFailure('');
    setReview(false);
    setDetail(null);
    setMatching(false);
  };

  const submit = async () => {
    if (!owner?.isCurrent() || !draft || !review || !canSubmit || !plan || submitting.current) return;
    const session = getModuleOpsConnectionChange();
    const current = () => owner.isCurrent() && !session.pending && session === getModuleOpsConnectionChange();
    if (!current()) return;
    submitting.current = true;
    onWriting(true);
    setFailure('');
    try {
      const byMatch = new Map<StationMatch, RouteEdit[]>();
      for (const edit of plan.changes) {
        const matched = draft.rows.get(edit.point.tag)?.matched;
        if (!matched) continue;
        const items = byMatch.get(matched.match) ?? [];
        items.push({ ...edit, after: [matched.source] });
        byMatch.set(matched.match, items);
      }
      for (const [match, items] of byMatch) await verifyMatchSources(match, items, current);
      if (!current()) return;
      await saveRouteEdits(owner, plan.changes, current);
      if (!current()) return;
      if (store.read(key) === saved) store.clear(key);
      setDraft(null);
      onSaved(plan.changes.length, plan.changes.some(change => change.before.length > 0));
    } catch (cause) {
      if (!current()) return;
      const text = formatErrorText(cause) || '保存路由失败，请核对当前来源';
      console.warn('IEC104 点表保存路由未完成', { connName: owner.connName, error: text });
      setFailure(text);
    } finally {
      submitting.current = false;
      onWriting(false);
      if (current()) {
        setReview(false);
        // 回执丢失时也只做只读核对，不在后台重复写入。
        onRefresh();
      }
    }
  };

  return {
    draft, retained, plan, error, stale, failure, review, canSubmit, detail, begin, choose, undo, allowMatch, finished,
    openDetail, closeDetail, stageDetail, matching, setMatching, applyMatch, setReview, close, submit, store,
  };
}
