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
type RouteApi = Pick<typeof api, 'iec104GetLink' | 'iec104GetPointTable' | 'dcUpsertRoutes' | 'dcDeleteRoutes'>;
type Queries = Pick<ReturnType<typeof createDataCenterQueries>, 'queryConnectionPage' | 'queryPointPage' | 'queryRoutePage'>;
type Current = () => boolean;
type Incoming = Map<string, DcRoute[]>;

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

function planRoutes(target: RouteTarget, changes: RouteChange[]): DcRoute[] {
  if (!changes.length) throw new Error('请至少选择一个 104 目标点');
  if (changes.length !== 1 && changes.some(change => change.previous)) throw new Error('修改来源时只能选择一个点');
  const tags = new Set<string>();
  return changes.map(({ point, source, previous }) => {
    if (!isRoutablePoint(point) || tags.has(point.tag)) throw new Error(`目标点「${point.tag}」重复或不允许添加路由`);
    tags.add(point.tag);
    const { module_name, conn_name, conn_id, tag } = source;
    if (!module_name || !conn_name || !tag.trim() || !conn_id || !canChooseRouteSource({ module_name, conn_name, conn_id }, target)) {
      throw new Error(`请重新选择「${point.tag}」的来源`);
    }
    const dst = { module_name: 'IEC104', conn_name: target.connName, conn_id: target.connId, tag: point.tag };
    if (previous && (!canChangeSource(previous) || !sameEndpoint(previous.dst, dst)
      || endpointKey(previous.src) === endpointKey(source))) {
      throw new Error(`「${point.tag}」原路由不可修改或新旧来源相同，请重新核对`);
    }
    return { src: { module_name, conn_name, conn_id, tag }, dst };
  });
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

async function verifyPoints(port: RouteApi, target: RouteTarget, changes: RouteChange[], current: Current) {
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
    // 只核对新配对。旧源可能已退役，允许从唯一、身份明确的旧路由改到有效来源。
    const endpoints = routes.flatMap(row => [row.src, row.dst]);
    const connIds = [...new Set(endpoints.map(row => row.conn_id!))];
    const endpointTags = [...new Set(endpoints.map(row => row.tag))];
    const points = await collectDataCenterPages(
      (offset, limit) => queries.queryPointPage({ connIds, endpointTags, offset, limit }), current,
    );
    const keys = new Set(points.map(p => JSON.stringify([p.connId, p.moduleName, p.connName, p.tag])));
    const missing = endpoints.find(p => !keys.has(JSON.stringify([p.conn_id, p.module_name, p.conn_name, p.tag])));
    if (missing) throw new Error(`连接或标签「${missing.conn_name} / ${missing.tag}」已变化，请刷新后核对`);
  }

  async function verifyPreviousOwner(src: DcEndpoint, current: Current) {
    // 定向删除只要求原连接仍能解析，不依赖原标签还在标签表内。
    const owners = await collectDataCenterPages((offset, limit) => queries.queryConnectionPage({
      offset, limit, moduleName: src.module_name, connNames: [src.conn_name],
    }), current);
    const matching = owners.filter(row => row.module_name === src.module_name && row.conn_name === src.conn_name);
    if (matching.length !== 1 || (src.conn_id && src.conn_id !== matching[0].conn_id)) {
      throw new Error(`原来源连接「${src.conn_name}」已变化，请刷新后核对`);
    }
  }

  async function savePointRoutes(target: RouteTarget, changes: RouteChange[], current: Current): Promise<Incoming> {
    requireCurrent(target, current);
    const routes = planRoutes(target, changes);
    const previous = changes[0].previous;
    const tags = routes.map(row => row.dst.tag);
    // 每次写前及最终回读都核对同一台设备。仅靠 104 连接名和编号不能区分重连后的会话。
    const readForSave = async () => {
      requireCurrent(target, current);
      const [link, related] = await Promise.all([
        port.iec104GetLink(target.connName), readRelated(target, current, tags),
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
      checkDirection(routes, related.rows);
      return related.incoming;
    };
    await Promise.all([
      verifyPoints(port, target, changes, current),
      verifyEndpoints(routes, current),
      previous && verifyPreviousOwner(previous.src, current),
    ]);
    const before = await readForSave();
    for (const { dst } of routes) {
      const sources = before.get(dst.tag) ?? [];
      if (previous ? sources.length !== 1 || !sameRoute(sources[0], previous) : sources.length !== 0) {
        throw new Error(`「${dst.tag}」已有来源或路由已变化，请刷新后核对`);
      }
    }
    requireCurrent(target, current);
    console.info('IEC104 从站增量配置入向路由', { connId: target.connId, count: routes.length, changeSource: !!previous });
    let phase = previous ? '新来源写入结果未确认，未删除原路由' : '新增路由结果未确认';
    try {
      await port.dcUpsertRoutes(routes, false);
      if (previous) {
        // 无单条原子替换接口。只在回读恰好为用户确认的新旧两条时，精确删除原路由。
        phase = '新来源已提交，未删除原路由，可能存在多个来源';
        const interim = await readForSave();
        const sources = interim.get(tags[0]) ?? [];
        const old = sources.find(row => sameRoute(row, previous));
        if (sources.length !== 2 || !old || !sources.some(row => sameRoute(row, routes[0]))) {
          throw new Error('回读的来源与预期不一致');
        }
        requireCurrent(target, current);
        phase = '新来源已提交，原路由删除结果未确认，可能存在多个来源';
        await port.dcDeleteRoutes([old]);
      }
      phase = previous ? '修改来源已提交，结果未确认' : '新增路由已提交，结果未确认';
      const saved = await readForSave();
      requireCurrent(target, current);
      for (const row of routes) {
        const sources = saved.get(row.dst.tag) ?? [];
        if (sources.length !== 1 || !sameRoute(sources[0], row)) {
          throw new Error(`「${row.dst.tag}」未读回唯一的新来源`);
        }
      }
      return saved;
    } catch (error) {
      throw new Error(`${phase}。请重新读取「${target.connName}」的路由后核对。${formatErrorText(error)}`);
    }
  }

  return { readPointRoutes, savePointRoutes };
}
