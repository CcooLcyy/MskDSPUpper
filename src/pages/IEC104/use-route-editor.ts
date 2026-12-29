import { useCallback, useMemo, useRef } from 'react';
import type { DcRoute, Iec104Point } from '../../adapters';
import { usePointTableState, type PointTableOwner } from '../../components/protocol/point-table-owner';
import { useCompleteAction, type CompleteAction } from '../../components/protocol/use-point-source';
import { useConfigDraft } from '../../drafts/config-drafts';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText } from '../../utils/runtime-restart';
import { isRoutablePoint, savePointRoutes, type RouteTarget } from './point-routes';
import { buildRoutePlan, type PointRouteIndex, type RouteDraft, type SourceChoice } from './route-workspace';

type SavedDraft = RouteDraft & { connId: number };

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

export function useRouteEditor({
  owner, points, selected, index, complete, writable, key, onWriting, onSaved, onRefresh, onHint,
}: Options) {
  const store = useConfigDraft<SavedDraft>('/protocol/iec104');
  const retained = store.read(key);
  const [draft, setDraft] = usePointTableState<SavedDraft | null>(owner, null);
  const [detail, setDetail] = usePointTableState<Iec104Point | null>(owner, null);
  const [review, setReview] = usePointTableState(owner, false);
  const [failure, setFailure] = usePointTableState(owner, '');
  const submitting = useRef(false);
  const byTag = useMemo(() => new Map(points.map(point => [point.tag, point])), [points]);
  const plan = useMemo(() => draft && index ? buildRoutePlan(draft, byTag, index) : undefined, [draft, byTag, index]);
  const error = draft && draft.connId !== owner?.connId ? '连接编号已变化，请放弃原草稿后重新选点' : plan?.error;
  const canSubmit = !!(writable && !error && plan?.changes.length && !plan.pending);

  // 勾选跨分页时，先由公共点表读取器核对同一版本的完整点表，再固定每个目标的身份。
  const begin = useCompleteAction(complete, (previous?: DcRoute) => {
    if (!owner?.isCurrent() || !writable || submitting.current) return;
    if (previous && retained) {
      onHint('请先处理已暂存的路由草稿');
      return;
    }
    // 详情关闭后，不能因迟到的点表补读重新打开换源编辑器。
    if (previous && detail?.tag !== previous.dst.tag) return;
    const tags = previous ? [previous.dst.tag] : selected;
    const targets = tags.flatMap(tag => byTag.get(tag) ?? []);
    if (!retained && (!targets.length || tags.length !== targets.length)) {
      onHint('所选点位已变化，请重新勾选');
      return;
    }
    setDetail(null);
    setFailure('');
    setDraft(retained ?? { targets, previous, connId: owner.connId, sources: new Map() });
  });

  const choose = useCallback((tag: string, source: SourceChoice | undefined, fillEmpty = false) => {
    if (!writable || !draft || !index || !owner?.isCurrent() || submitting.current) return;
    const sources = new Map(draft.sources);
    if (fillEmpty) {
      // 只沿用连接，标签必须逐个指定。已选连接、已配路由和不可编辑行保持不动。
      if (!source?.conn_id || draft.previous) return;
      const connection = { module_name: source.module_name, conn_name: source.conn_name, conn_id: source.conn_id };
      for (const point of draft.targets) {
        if (isRoutablePoint(point) && !sources.has(point.tag) && !index.get(point.tag)?.length) {
          sources.set(point.tag, connection);
        }
      }
    } else if (source) sources.set(tag, source);
    else sources.delete(tag);
    const next = { ...draft, sources };
    if (sources.size) store.write(key, next);
    else store.clear(key);
    setDraft(next);
  }, [writable, draft, index, owner, store, key, setDraft]);

  const close = (discard: boolean) => {
    if (submitting.current || !owner?.isCurrent()) return;
    if (discard) store.clear(key);
    setDraft(null);
    setFailure('');
    setReview(false);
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
      await savePointRoutes(owner, plan.changes, current);
      if (!current()) return;
      if (store.read(key) === draft) store.clear(key);
      setDraft(null);
      onSaved(plan.changes.length, !!draft.previous);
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

  return { draft, retained, plan, error, failure, review, canSubmit, detail, begin, choose, setDetail, setReview, close, submit, store };
}
