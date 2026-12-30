import type { api, DcEndpoint, DcRoute, Iec104Point } from '../../adapters';
import { checkPointTable, pointPageSlice } from '../../components/protocol/point-page.ts';
import { collectDataCenterPages, type createDataCenterQueries } from '../../services/data-center-queries.ts';
import { formatErrorText } from '../../utils/runtime-restart.ts';
import { endpointKey, indexExistingRoutes } from '../DataBus/route-draft.ts';
import { resolveIec104PointDecimalText } from './decimal-input.ts';
import { getPointBusinessTypeByIoa, MAX_IOA } from './ioa-category.ts';
import { canManuallySimulatePoint } from './manual-simulation.ts';
import { canChooseRouteSource, isInternalSource } from './route-source-readings.ts';

export type RouteTarget = { connId: number; connName: string; runtimeGeneration?: string };
export type RouteChange = { point: Iec104Point; source: DcEndpoint; previous?: DcRoute };
/** 一个点的全部原始入向路由和最终来源。只有明确移除全部来源才从非空变为空。 */
export type RouteEdit = { point: Iec104Point; before: DcRoute[]; after: DcEndpoint[] };
type RouteApi = Pick<typeof api, 'iec104GetLink' | 'iec104GetPointTable' | 'dcUpsertRoutes' | 'dcDeleteRoutes'>;
type Queries = Pick<ReturnType<typeof createDataCenterQueries>, 'queryConnectionPage' | 'queryPointPage' | 'queryRoutePage'>;
type Current = () => boolean;
type Incoming = Map<string, DcRoute[]>;
type EditPlan = { point: Iec104Point; before: DcRoute[]; added: DcRoute[]; removed: DcRoute[]; after: DcRoute[] };
type Phase = 'before' | 'interim' | 'after';

// 与临时模拟使用同一套遥测、遥信及固定值判定。模拟快照不改变底层路由。
export function isRoutablePoint(point: Iec104Point): boolean {
  return !!point.tag.trim() && Number.isInteger(point.ioa) && point.ioa > 0 && point.ioa <= MAX_IOA
    && canManuallySimulatePoint(point);
}

export function canChangeSource({ src, dst }: DcRoute): boolean {
  return dst.module_name === 'IEC104' && endpointKey(src) !== endpointKey(dst)
    && [src, dst].every(row => row.module_name && row.conn_name && row.tag.trim() && !isInternalSource(row));
}

function requireCurrent(target: RouteTarget, current: Current) {
  if (!current() || !target.connName || !Number.isSafeInteger(target.connId) || target.connId <= 0) {
    throw new Error('当前 104 连接无法确认，请重新读取');
  }
}

// 离线或旧端的路由可能只有稳定名称。两端都提供运行编号时还需防止同名连接被重建。
const sameEndpoint = (a: DcEndpoint, b: DcEndpoint) => endpointKey(a) === endpointKey(b)
  && (!a.conn_id || !b.conn_id || a.conn_id === b.conn_id);
const sameRoute = (a: DcRoute, b: DcRoute) => sameEndpoint(a.src, b.src) && sameEndpoint(a.dst, b.dst);

function planEdits(target: RouteTarget, edits: RouteEdit[]): EditPlan[] {
  const plans: EditPlan[] = [];
  const tags = new Set<string>();
  const addresses = new Set<number>();
  for (const { point, before: original, after } of edits) {
    // 保留点击确认时的基线。稍后回读可能返回与当前表格引用相同的对象。
    const before = original.map(row => ({ src: { ...row.src }, dst: { ...row.dst } }));
    const dst = { module_name: 'IEC104', conn_name: target.connName, conn_id: target.connId, tag: point.tag };
    const oldByKey = new Map(before.map(row => [endpointKey(row.src), row]));
    const chosen = new Set(after.map(endpointKey));
    if (oldByKey.size !== before.length || chosen.size !== after.length) {
      throw new Error(`「${point.tag}」存在重复来源，请重新核对`);
    }
    if (tags.has(point.tag) || addresses.has(point.ioa) || before.some(row => !sameEndpoint(row.dst, dst))) {
      throw new Error(`目标点「${point.tag}」重复或原路由归属不符，请重新核对`);
    }
    tags.add(point.tag);
    addresses.add(point.ioa);
    const removed = before.filter(row => !chosen.has(endpointKey(row.src)));
    const added: DcRoute[] = [];
    for (const source of after) {
      const old = oldByKey.get(endpointKey(source));
      if (old) {
        if (!sameEndpoint(old.src, source)) throw new Error(`「${point.tag}」原来源连接编号已变化`);
        continue;
      }
      const { module_name, conn_name, conn_id, tag } = source;
      if (!module_name || !conn_name || !tag.trim() || !conn_id || !canChooseRouteSource({ module_name, conn_name, conn_id }, target)) {
        throw new Error(`请重新选择「${point.tag}」的来源`);
      }
      added.push({ src: { module_name, conn_name, conn_id, tag }, dst });
    }
    if (!added.length && !removed.length) continue;
    if (!isRoutablePoint(point) || removed.some(row => !canChangeSource(row))) {
      throw new Error(`「${point.tag}」包含不允许修改的点位或来源`);
    }
    const kept = before.filter(row => chosen.has(endpointKey(row.src)));
    plans.push({ point: { ...point }, before, added, removed, after: kept.concat(added) });
  }
  return plans;
}

// 同一点不能拆到两批。限制每次请求的路由数和长标签总量，普通站的同类操作尽量只落盘一次。
function groupEdits(plans: EditPlan[]) {
  const groups: EditPlan[][] = [];
  let batch: EditPlan[] = [];
  let rows = 0;
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const plan of plans) {
    const count = plan.added.length + plan.removed.length;
    const size = encoder.encode(JSON.stringify([plan.added, plan.removed])).length;
    if (batch.length && (rows + count > 2048 || bytes + size > 1024 * 1024)) {
      groups.push(batch);
      batch = [];
      rows = 0;
      bytes = 0;
    }
    batch.push(plan);
    rows += count;
    bytes += size;
  }
  if (batch.length) groups.push(batch);
  return groups;
}

function verifyIncoming(plans: EditPlan[], incoming: Incoming, phase: Phase) {
  for (const plan of plans) {
    const { tag } = plan.point;
    const actual = incoming.get(tag) ?? [];
    const bySource = new Map(actual.map(row => [endpointKey(row.src), row]));
    const expected = phase === 'interim' ? plan.before.concat(plan.added) : plan[phase];
    if (bySource.size !== actual.length || expected.length !== actual.length || expected.some(row => {
      const found = bySource.get(endpointKey(row.src));
      return !found || !sameRoute(row, found);
    })) throw new Error(`「${tag}」的来源集合已变化，请刷新后核对`);
  }
}

const engineering = ['scale', 'offset', 'deadband'] as const;
const businessType = (point: Iec104Point) => point.business_type || getPointBusinessTypeByIoa(point.ioa);

// 同时用于草稿恢复和写前复核。旧表按 IOA 推断业务类型，工程量按原精度比对。
export function sameRoutePoint(a: Iec104Point, b: Iec104Point): boolean {
  return a.tag === b.tag && a.ioa === b.ioa && a.point_type === b.point_type && businessType(a) === businessType(b)
    && !!a.fixed_value_enabled === !!b.fixed_value_enabled && (a.soe_enabled ?? true) === (b.soe_enabled ?? true)
    && engineering.every(field => resolveIec104PointDecimalText(a, field) === resolveIec104PointDecimalText(b, field));
}

function checkDirection(routes: DcRoute[], related: DcRoute[]) {
  const planned = indexExistingRoutes(routes);
  for (const { src, dst } of related) {
    if (src.module_name === 'IEC104' && planned.keys.has(planned.rowKey({ src: dst, dst: src }))) {
      throw new Error(`「${src.tag}」已存在反向路由，请在数据总线核对`);
    }
  }
}

async function verifyPoints(port: RouteApi, target: RouteTarget, changes: EditPlan[], current: Current) {
  const expected = new Map(changes.map(({ point }) => [point.tag, point]));
  const tags = [...expected.keys()];
  const checked = new Set<string>();
  let revision: string | undefined;
  // 标签筛选每次最多 512 项。旧设备和工作区只读取一次完整快照。
  for (let start = 0; start < tags.length; start += 512) {
    requireCurrent(target, current);
    const selection = tags.slice(start, start + 512);
    let table = await port.iec104GetPointTable(target.connName, { tags: selection, offset: 0, limit: selection.length });
    requireCurrent(target, current);
    checkPointTable(table, target.connName, false, revision);
    if (table.page) {
      revision = table.page.revision;
      pointPageSlice(table, 0, false, selection.length);
      // 部分旧端支持分页但忽略标签筛选。不能把首屏当作选中点的完整集合。
      if (table.page.total > selection.length) {
        table = await port.iec104GetPointTable(target.connName);
        requireCurrent(target, current);
        checkPointTable(table, target.connName, true, revision);
        checked.clear();
      }
    }
    for (const point of table.points) {
      const original = expected.get(point.tag);
      if (!original) continue;
      if (checked.has(point.tag) || !isRoutablePoint(point) || !sameRoutePoint(original, point)) {
        throw new Error(`104 点「${point.tag}」已变化，请重新读取点表`);
      }
      checked.add(point.tag);
    }
    if (!table.page || checked.size === expected.size) break;
  }
  const missing = tags.find(tag => !checked.has(tag));
  if (missing) throw new Error(`未找到 104 点「${missing}」，请重新读取点表`);
}

export function createPointRouteService(port: RouteApi, queries: Queries) {
  async function readRelated(target: RouteTarget, current: Current, tags?: string[]) {
    requireCurrent(target, current);
    const incoming: Incoming = new Map();
    const wanted = tags && new Set(tags);
    const filters = {
      connIds: [target.connId], legacyOwners: [{ module_name: 'IEC104', conn_name: target.connName }],
      endpointTags: wanted && [...wanted],
    };
    // 同一窗口保留正反两个方向和内部路由，以便保存前检测反向冲突及多来源。
    const rows = wanted?.size === 0 ? [] : await collectDataCenterPages(
      (offset, limit) => queries.queryRoutePage({ ...filters, offset, limit }), current,
    );
    for (const row of rows) {
      const dst = row.dst;
      const belongs = dst.module_name === 'IEC104' && dst.conn_name === target.connName;
      if (dst.conn_id && (dst.conn_id === target.connId) !== belongs) throw new Error('104 连接编号已变化，请重新读取路由');
      if (!belongs || (wanted && !wanted.has(dst.tag))) continue;
      const bucket = incoming.get(dst.tag) ?? [];
      bucket.push(row);
      incoming.set(dst.tag, bucket);
    }
    return { incoming, rows };
  }

  async function readPointRoutes(target: RouteTarget, current: Current, tags?: string[]): Promise<Incoming> {
    return (await readRelated(target, current, tags)).incoming;
  }

  async function verifyEndpoints(routes: DcRoute[], current: Current) {
    // 只核对新配对。旧源标签可能已退役，精确移除时不要求它仍在标签表中。
    if (!routes.length) return;
    const endpoints = routes.flatMap(row => [row.src, row.dst]);
    const connIds = [...new Set(endpoints.map(row => row.conn_id!))];
    const endpointTags = [...new Set(endpoints.map(row => row.tag))];
    const points = await collectDataCenterPages(
      (offset, limit) => queries.queryPointPage({ connIds, endpointTags, offset, limit }), current,
    );
    const keys = new Set(points.map(p => JSON.stringify([p.connId, p.moduleName, p.connName, p.tag])));
    if (keys.size !== points.length) throw new Error('来源或目标连接的标签重复，请刷新后核对');
    const missing = endpoints.find(p => !keys.has(JSON.stringify([p.conn_id, p.module_name, p.conn_name, p.tag])));
    if (missing) throw new Error(`连接或标签「${missing.conn_name} / ${missing.tag}」已变化，请刷新后核对`);
  }

  async function verifyPreviousOwners(routes: DcRoute[], current: Current) {
    if (!routes.length) return;
    const connNames = [...new Set(routes.map(row => row.src.conn_name))];
    const owners = await collectDataCenterPages((offset, limit) => queries.queryConnectionPage({
      offset, limit, connNames,
    }), current);
    const byName = new Map<string, number>();
    for (const owner of owners) {
      const key = JSON.stringify([owner.module_name, owner.conn_name]);
      if (byName.has(key)) throw new Error(`原来源连接「${owner.conn_name}」重复，请刷新后核对`);
      byName.set(key, owner.conn_id);
    }
    for (const { src } of routes) {
      const id = byName.get(JSON.stringify([src.module_name, src.conn_name]));
      if (!id || !Number.isSafeInteger(id) || id < 0 || (src.conn_id && src.conn_id !== id)) {
        throw new Error(`原来源连接「${src.conn_name}」已变化，请刷新后核对`);
      }
      // 无编号的旧快照用首次查询到的连接编号约束后续删除，避免中途同名重建。
      src.conn_id = id;
    }
  }

  async function saveRouteEdits(target: RouteTarget, edits: RouteEdit[], current: Current): Promise<Incoming> {
    requireCurrent(target, current);
    const plans = planEdits(target, edits);
    if (!plans.length) return new Map();
    const batches = groupEdits(plans).map(group => ({
      group, tags: group.map(row => row.point.tag), added: group.flatMap(row => row.added),
      removed: group.flatMap(row => row.removed), snapshot: new Map<string, DcRoute[]>(),
    }));
    type Batch = typeof batches[number];
    // 每次写前及最终回读都核对同一台设备。仅靠 104 连接名和编号不能区分重连后的会话。
    const checkBatch = async (batch: Batch, phase: Phase, recheckPoints = false) => {
      requireCurrent(target, current);
      if (phase !== 'after') {
        await Promise.all([
          recheckPoints && verifyPoints(port, target, batch.group, current),
          verifyEndpoints(batch.added, current),
          verifyPreviousOwners(batch.removed, current),
        ]);
        requireCurrent(target, current);
      }
      const [link, related] = await Promise.all([
        port.iec104GetLink(target.connName), readRelated(target, current, batch.tags),
      ]);
      requireCurrent(target, current);
      if (target.runtimeGeneration !== undefined
        && (!target.runtimeGeneration || link.runtime_generation !== target.runtimeGeneration)) {
        throw new Error('设备会话已变化，请重新读取 104 连接');
      }
      const config = link.config;
      if (!config || config.conn_name !== target.connName || link.conn_id !== target.connId
        || !(config.station_role === 2 || (config.station_role === 0 && config.role === 1))) {
        throw new Error('104 从站连接或站点角色已变化，请重新读取');
      }
      if (link.state === 3) throw new Error('104 连接待删除，请刷新连接后核对');
      checkDirection(batch.added, related.rows);
      verifyIncoming(batch.group, related.incoming, phase);
      batch.snapshot = related.incoming;
    };
    // 全量预检成功后才能发首批。先跨批校验同一版点表，再逐批核对原路由和设备身份。
    await verifyPoints(port, target, plans, current);
    for (const batch of batches) await checkBatch(batch, 'before');
    requireCurrent(target, current);
    const additions = batches.filter(batch => batch.added.length);
    const removals = batches.filter(batch => batch.removed.length);
    const addCount = additions.reduce((n, batch) => n + batch.added.length, 0);
    const removeCount = removals.reduce((n, batch) => n + batch.removed.length, 0);
    console.info('IEC104 从站保存路由差异', {
      connId: target.connId, points: plans.length, batches: batches.length, added: addCount, removed: removeCount,
    });
    let deleting = false;
    let pending = 0;
    let added = 0;
    let removed = 0;
    try {
      for (const batch of additions) {
        if (batches.length > 1) await checkBatch(batch, 'before', true);
        requireCurrent(target, current);
        pending = batch.added.length;
        await port.dcUpsertRoutes(batch.added, false);
        added += pending;
        pending = 0;
      }
      if (added && removals.length) {
        // 无原子替换接口。各点都读回完整的新旧来源并集后，才可开始任何删除。
        for (const batch of batches) await checkBatch(batch, 'interim', true);
      }
      for (const batch of removals) {
        if (batches.length > 1) await checkBatch(batch, 'interim', true);
        const index = indexExistingRoutes(batch.removed);
        const actual = new Map([...batch.snapshot.values()].flat().map(row => [index.rowKey(row), row]));
        const rows = batch.removed.map(row => {
          const match = actual.get(index.rowKey(row));
          if (!match || !sameRoute(row, match)) throw new Error('原路由已变化，请重新核对');
          return match;
        });
        requireCurrent(target, current);
        deleting = true;
        pending = rows.length;
        await port.dcDeleteRoutes(rows);
        removed += pending;
        pending = 0;
      }
      const saved: Incoming = new Map();
      for (const batch of batches) {
        await checkBatch(batch, 'after');
        for (const [tag, routes] of batch.snapshot) saved.set(tag, routes);
      }
      requireCurrent(target, current);
      return saved;
    } catch (error) {
      if (!pending && !added && !removed) throw error;
      const phase = pending ? `${deleting ? '删除' : '新增'} ${pending} 条路由结果未确认` : '路由已提交，回读结果未确认';
      const kept = removeCount && !deleting ? '，未删除原路由' : '';
      const unsent = addCount + removeCount - added - removed - pending;
      const summary = `已收到回执的新增 ${added} 条、删除 ${removed} 条，未发送 ${unsent} 条`;
      throw new Error(`${phase}${kept}。${summary}。请重新读取「${target.connName}」的路由后核对。${formatErrorText(error)}`);
    }
  }

  // 旧调用方没有每个目标的完整基线，只允许空点新增或明确的一对一换源。
  async function savePointRoutes(target: RouteTarget, changes: RouteChange[], current: Current): Promise<Incoming> {
    if (!changes.length) throw new Error('请至少选择一个 104 目标点');
    if (changes.length !== 1 && changes.some(change => change.previous)) throw new Error('修改来源时只能选择一个点');
    return saveRouteEdits(target, changes.map(({ point, source, previous }) => {
      if (previous && endpointKey(previous.src) === endpointKey(source)) throw new Error('新旧来源相同，请重新核对');
      return { point, before: previous ? [previous] : [], after: [source] };
    }), current);
  }

  return { readPointRoutes, saveRouteEdits, savePointRoutes };
}
