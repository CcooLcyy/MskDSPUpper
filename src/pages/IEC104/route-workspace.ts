import type { DcConnectionInfo, DcEndpoint, DcPointUpdate, DcRoute, Iec104Point } from '../../adapters/types';
import { endpointKey } from '../DataBus/route-draft.ts';
import { canChangeSource, isRoutablePoint, sameRoutePoint, type RouteEdit } from './point-route-service.ts';
import type { StationMatch } from './station-route-match.ts';

export type PointRouteIndex = Map<string, DcRoute[]>;
export type PointRouteFilter = 'unbound' | 'bound' | 'multiple' | 'missing';
export type SourceChoice = DcConnectionInfo | DcEndpoint;
export type DraftFilter = 'all' | 'edited' | 'attention' | 'unbound' | 'multiple' | 'excluded';

export type RouteRowDraft = {
  /** 首次编辑时的完整入向路由，刷新不能改写这个基线。 */
  before: DcRoute[];
  /** 空数组仅表示用户显式移除全部来源。 */
  after: SourceChoice[];
  kind: 'manual' | 'group' | 'suggestion';
  /** 将自动匹配来源追加为多来源时，仍需按生成时的设备点表复核它。 */
  matched?: { source: DcEndpoint; match: StationMatch };
};

export interface RouteDraft {
  targets: Iec104Point[];
  rows: Map<string, RouteRowDraft>;
  match?: StationMatch;
  excluded?: Set<string>;
}

export function filterRoutePoint(
  point: Iec104Point, filter: PointRouteFilter | undefined, index?: PointRouteIndex, missing?: Set<string>,
) {
  if (!filter) return true;
  if (!index || !isRoutablePoint(point)) return false;
  const count = index.get(point.tag)?.length ?? 0;
  switch (filter) {
    case 'bound': return count > 0;
    case 'unbound': return !count;
    case 'multiple': return count > 1;
    case 'missing': return count > 0 && !!missing?.has(point.tag);
  }
}

// 仅在主动筛选时读取目的端快照。值为 0、false 或品质异常的点仍然有值。
export async function readMissingRouteValues(
  connId: number, points: Iec104Point[], index: PointRouteIndex,
  read: (id: number, tags: string[]) => Promise<DcPointUpdate[]>, current: () => boolean,
) {
  const tags = points.filter(point => filterRoutePoint(point, 'bound', index)).map(point => point.tag);
  const missing = new Set(tags);
  for (let i = 0; i < tags.length; i += 512) {
    if (!current()) return null;
    const batch = tags.slice(i, i + 512);
    const expected = new Set(batch);
    const values = await read(connId, batch);
    if (!current()) return null;
    for (const item of values) {
      if (item.dst_conn_id !== connId || !expected.has(item.dst_tag)) throw new Error('目的端最新值与所查点位不匹配');
      if (item.value != null) missing.delete(item.dst_tag);
    }
  }
  return missing;
}

export const sourceLabel = (source: DcEndpoint) => [source.module_name, source.conn_name, source.tag].join(' / ');

/** 编辑中的筛选只影响显示，不改变草稿目标集合或最后提交的差异。 */
export function filterDraftTargets(
  draft: RouteDraft, index: PointRouteIndex | undefined, conflicts: Map<string, string> | undefined,
  search: string, filter: DraftFilter,
) {
  const keyword = search.trim().toLocaleLowerCase();
  if (!keyword && filter === 'all') return draft.targets;
  return draft.targets.filter(point => {
    const tag = point.tag;
    const row = draft.rows.get(tag);
    if (filter === 'edited' && (!row || row.kind === 'suggestion')) return false;
    if (filter === 'excluded' && !draft.excluded?.has(tag)) return false;
    if (filter === 'attention' && !conflicts?.has(tag)
      && !(row?.before.length && row.after.some(item => !('tag' in item)))) return false;
    if ((filter === 'unbound' || filter === 'multiple') && !filterRoutePoint(point, filter, index)) return false;
    if (!keyword || tag.toLocaleLowerCase().includes(keyword) || String(point.ioa).includes(keyword)) return true;
    const matches = (source: SourceChoice) => ('tag' in source ? sourceLabel(source) : source.conn_name)
      .toLocaleLowerCase().includes(keyword);
    return row?.after.some(matches) || index?.get(tag)?.some(route => matches(route.src));
  });
}

export function sameSources(a: DcEndpoint[], b: DcEndpoint[]) {
  if (a.length !== b.length) return false;
  const right = new Map(b.map(row => [endpointKey(row), row]));
  return right.size === b.length && new Set(a.map(endpointKey)).size === a.length && a.every(row => {
    const other = right.get(endpointKey(row));
    return other && (!row.conn_id || !other.conn_id || row.conn_id === other.conn_id);
  });
}

function sameIncoming(a: DcRoute[], b: DcRoute[]) {
  return sameSources(a.map(row => row.src), b.map(row => row.src))
    && a.every(({ dst }) => b.every(row => sameSources([dst], [row.dst])));
}

export function validateSources(before: DcRoute[], after: DcEndpoint[]) {
  if (new Set(after.map(endpointKey)).size !== after.length) return '同一点的来源重复，请移除重复项';
  if (after.some(item => !item.tag.trim())) return '请重新选择来源标签';
  if (before.some(route => !canChangeSource(route) && !after.some(src => sameSources([route.src], [src])))) {
    return '内部来源或身份不明确的路由必须保留';
  }
}

export function buildRoutePlan(draft: RouteDraft, byTag: ReadonlyMap<string, Iec104Point>, index: PointRouteIndex) {
  const changes: RouteEdit[] = [];
  const conflicts = new Map<string, string>();
  let pending = 0;
  let skipped = 0;
  let unassigned = 0;
  let fillable = 0;
  let protectedCount = 0;
  const confirmedTags = new Set<string>();
  let error: string | undefined;
  for (const point of draft.targets) {
    const { tag } = point;
    const actual = byTag.get(tag);
    const routes = index.get(tag) ?? [];
    const row = draft.rows.get(tag);
    if (!actual || (point !== actual && !sameRoutePoint(point, actual))) {
      error ??= '目标点「' + tag + '」已变化，请放弃原草稿后重新选点';
      continue;
    }
    if (!isRoutablePoint(point)) {
      protectedCount++;
      if (row) conflicts.set(tag, '该点不允许配置路由');
      continue;
    }
    if (!row) {
      if (!routes.length) {
        unassigned++;
        if (!draft.excluded?.has(tag)) fillable++;
      }
      continue;
    }
    const after = row.after.filter((choice): choice is DcEndpoint => 'tag' in choice);
    if (after.length !== row.after.length) {
      // 沿用连接只预填下拉框。已有点换源未选完时禁止把空值解释为删除。
      if (!row.before.length && !after.length && !routes.length) skipped++;
      else pending++;
      continue;
    }
    const invalid = validateSources(row.before, after);
    if (invalid) {
      conflicts.set(tag, invalid);
      continue;
    }
    if (!sameIncoming(row.before, routes)) {
      if (sameSources(routes.map(route => route.src), after)) confirmedTags.add(tag);
      else conflicts.set(tag, '原路由已变化，请撤销此项后重新核对');
      continue;
    }
    if (!sameSources(row.before.map(route => route.src), after)) {
      changes.push({ point, before: row.before, after });
    }
  }
  if (conflicts.size) {
    const [tag, reason] = conflicts.entries().next().value!;
    error ??= '「' + tag + '」' + reason + (conflicts.size > 1 ? '（共 ' + conflicts.size + ' 项）' : '');
  }
  return {
    changes, protectedCount, pending, unassigned, fillable, skipped, confirmed: confirmedTags.size, confirmedTags, conflicts,
    unchanged: draft.targets.length - changes.length, error,
  };
}
