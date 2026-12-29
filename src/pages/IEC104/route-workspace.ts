import type { DcConnectionInfo, DcEndpoint, DcPointUpdate, DcRoute, Iec104Point } from '../../adapters/types';
import { endpointKey } from '../DataBus/route-draft.ts';
import { canChangeSource, isRoutablePoint, sameRoutePoint, type RouteChange } from './point-route-service.ts';

export type PointRouteIndex = Map<string, DcRoute[]>;
export type PointRouteFilter = 'unbound' | 'bound' | 'multiple' | 'missing';
export type SourceChoice = DcConnectionInfo | DcEndpoint;

export interface RouteDraft {
  targets: Iec104Point[];
  sources: Map<string, SourceChoice>;
  /** 仅从单点详情明确选择更换来源时填写。 */
  previous?: DcRoute;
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

export function buildRoutePlan(draft: RouteDraft, byTag: ReadonlyMap<string, Iec104Point>, index: PointRouteIndex) {
  const { targets, sources, previous } = draft;
  const changes: RouteChange[] = [];
  let pending = 0;
  let unassigned = 0;
  let protectedCount = 0;
  let error: string | undefined;
  for (const point of targets) {
    const { tag } = point;
    const actual = byTag.get(tag);
    if (!actual || !sameRoutePoint(point, actual)) {
      error = '目标点「' + tag + '」已变化，请重新选点';
      break;
    }
    const routes = index.get(tag) ?? [];
    const choice = sources.get(tag);
    const source = choice && 'tag' in choice ? choice : undefined;
    if (previous) {
      if (targets.length !== 1 || !isRoutablePoint(point) || !canChangeSource(previous) || routes.length !== 1
        || endpointKey(previous.dst) !== endpointKey(routes[0].dst)
        || endpointKey(previous.src) !== endpointKey(routes[0].src)) {
        error = '原路由已变化或存在多个来源，请重新核对「' + tag + '」';
        break;
      }
      if (source && endpointKey(source) === endpointKey(previous.src)) {
        error = '新旧来源相同，请选择其他来源';
        break;
      }
    } else if (routes.length || !isRoutablePoint(point)) {
      if (choice) {
        error = '「' + tag + '」已经配置或不支持添加路由，请重新选点';
        break;
      }
      protectedCount++;
      continue;
    }
    if (!choice) unassigned++;
    if (!source) pending++;
    else changes.push(previous ? { point, source, previous } : { point, source });
  }
  return { changes, protectedCount, pending, unassigned, error };
}
