import type { DcConnectionInfo, DcRoute, Iec104Point } from '../../adapters';
import { MAX_IOA } from '../IEC104/ioa-category.ts';
import { endpointKey, routeEndpoint } from './route-draft.ts';

export type Iec104BatchTemplate = {
  destinationTags: readonly string[];
  firstIoa: number;
  defaultStride: number;
  offsets: readonly number[];
};

export type Iec104BatchOptions = {
  sourceTags: readonly string[];
  offsets?: readonly number[];
  devices: readonly {
    connection: DcConnectionInfo;
    tags: readonly string[];
    startIoa?: number;
  }[];
  destination: DcConnectionInfo;
  points: readonly Pick<Iec104Point, 'tag' | 'ioa'>[];
  firstIoa: number;
  stride: number;
  existingRoutes: readonly DcRoute[];
};

export type Iec104BatchRow = {
  connId: number;
  sourceTag: string;
  targetTag?: string;
  ioa: number;
  status: 'ready' | 'existing' | 'missing-source' | 'missing-target' | 'conflict';
  route?: DcRoute;
};

const isValidIoa = (value: number): boolean => Number.isInteger(value) && value >= 1 && value <= MAX_IOA;

function indexIncomingSources(routes: readonly DcRoute[]): Map<string, Set<string>> {
  const incoming = new Map<string, Set<string>>();
  for (const route of routes) {
    const key = endpointKey(route.dst);
    const sources = incoming.get(key) ?? new Set<string>();
    sources.add(endpointKey(route.src));
    incoming.set(key, sources);
  }
  return incoming;
}

function indexIec104Points(points: Iec104BatchOptions['points']) {
  const pointsByIoa = new Map<number, string>();
  const ioaByPointTag = new Map<string, number>();
  const duplicatePointIoas = new Set<number>();
  const ambiguousPointTags = new Set<string>();
  for (const { tag, ioa } of points) {
    if (pointsByIoa.has(ioa)) duplicatePointIoas.add(ioa);
    pointsByIoa.set(ioa, tag);
    const previousIoa = ioaByPointTag.get(tag);
    if (previousIoa !== undefined && previousIoa !== ioa) ambiguousPointTags.add(tag);
    ioaByPointTag.set(tag, ioa);
  }
  return { pointsByIoa, ioaByPointTag, duplicatePointIoas, ambiguousPointTags };
}

export function resolveIec104BatchTemplate(
  sourceTags: readonly string[], destinationTags: readonly string[], points: Iec104BatchOptions['points'],
): Iec104BatchTemplate | null {
  if (!destinationTags.length) return null;
  if (sourceTags.length !== destinationTags.length) {
    throw new Error('样板中有未配对的点位，请补全一对一配对或清空目标点位后再批量映射');
  }
  const { ioaByPointTag, duplicatePointIoas, ambiguousPointTags } = indexIec104Points(points);
  let firstIoa = MAX_IOA;
  let lastIoa = 0;
  const ioas = destinationTags.map((tag) => {
    const ioa = ioaByPointTag.get(tag);
    if (ioa === undefined || !isValidIoa(ioa)) {
      throw new Error(`样板目标“${tag}”不存在或 IOA 无效，请核对 104 点表和配对`);
    }
    if (duplicatePointIoas.has(ioa) || ambiguousPointTags.has(tag)) {
      throw new Error(`样板目标“${tag}”的标签或 IOA 重复，请核对 104 点表`);
    }
    firstIoa = Math.min(firstIoa, ioa);
    lastIoa = Math.max(lastIoa, ioa);
    return ioa;
  });
  // 按配对顺序保存相对地址，跳过的地址也计入默认设备步长。
  return { destinationTags, firstIoa, defaultStride: lastIoa - firstIoa + 1, offsets: ioas.map((ioa) => ioa - firstIoa) };
}

export function planIec104BatchRoutes({
  sourceTags, offsets, devices, destination, points, firstIoa, stride, existingRoutes,
}: Iec104BatchOptions): Iec104BatchRow[] {
  const { pointsByIoa, duplicatePointIoas, ambiguousPointTags } = indexIec104Points(points);
  const validParameters = isValidIoa(firstIoa) && isValidIoa(stride);
  const requestedIoaCounts = new Map<number, number>();
  const slots = devices.flatMap(({ connection, tags, startIoa }, index) => {
    const baseIoa = startIoa ?? firstIoa + index * stride;
    const available = new Set(tags);
    return sourceTags.map((sourceTag, position) => {
      // 缺点仍保留原地址，避免后续点位错配。
      const ioa = baseIoa + (offsets ? offsets[position] : position);
      requestedIoaCounts.set(ioa, (requestedIoaCounts.get(ioa) ?? 0) + 1);
      return { connection, sourceTag, ioa, sourceAvailable: available.has(sourceTag), baseIoa };
    });
  });

  const rows = slots.map(({ connection, sourceTag, ioa, sourceAvailable, baseIoa }): Iec104BatchRow => {
    const targetTag = pointsByIoa.get(ioa);
    const row = { connId: connection.conn_id, sourceTag, ioa, targetTag };
    if (!validParameters || !isValidIoa(baseIoa) || !isValidIoa(ioa)
      || requestedIoaCounts.get(ioa) !== 1 || duplicatePointIoas.has(ioa)
      || (targetTag !== undefined && ambiguousPointTags.has(targetTag))) {
      return { ...row, status: 'conflict' };
    }
    if (!sourceTag || !sourceAvailable) return { ...row, status: 'missing-source' };
    if (!targetTag) return { ...row, status: 'missing-target' };
    const route = { src: routeEndpoint(connection, sourceTag), dst: routeEndpoint(destination, targetTag) };
    return { ...row, status: 'ready', route };
  });

  const existingSources = indexIncomingSources(existingRoutes);
  const draftSources = indexIncomingSources(rows.flatMap(({ route }) => route ? [route] : []));
  return rows.map((row): Iec104BatchRow => {
    if (!row.route) return row;
    const { route, ...fields } = row;
    const src = endpointKey(route.src);
    const dst = endpointKey(route.dst);
    const boundSources = existingSources.get(dst);
    const sameRouteExists = boundSources?.has(src) ?? false;
    if (src === dst || existingSources.get(src)?.has(dst) || draftSources.get(src)?.has(dst)
      || (boundSources && boundSources.size > (sameRouteExists ? 1 : 0))) {
      return { ...fields, status: 'conflict' };
    }
    return sameRouteExists ? { ...fields, status: 'existing', route } : row;
  });
}
