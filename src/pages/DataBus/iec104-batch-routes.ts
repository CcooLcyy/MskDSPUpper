import type { DcConnectionInfo, DcRoute, Iec104Point } from '../../adapters';
import { MAX_IOA } from '../IEC104/ioa-category.ts';
import { endpointKey, routeEndpoint } from './route-draft.ts';

export type Iec104BatchOptions = {
  sourceTags: readonly string[];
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

export function planIec104BatchRoutes({
  sourceTags, devices, destination, points, firstIoa, stride, existingRoutes,
}: Iec104BatchOptions): Iec104BatchRow[] {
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

  const validParameters = isValidIoa(firstIoa) && isValidIoa(stride);
  const requestedIoaCounts = new Map<number, number>();
  const slots = devices.flatMap(({ connection, tags, startIoa }, index) => {
    const baseIoa = startIoa ?? firstIoa + index * stride;
    const available = new Set(tags);
    return sourceTags.map((sourceTag, offset) => {
      // 缺点仍保留原地址，避免后续点位错配。
      const ioa = baseIoa + offset;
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
