import type { DcConnectionInfo, DcEndpoint, DcRoute, Iec104Point } from '../../adapters/types.ts';
import type { RouteOriginDevice } from '../../features/modbus-templates/route-origin-core.ts';
import { routeEndpoint } from '../DataBus/route-draft.ts';
import type { AgcEchoDirectory, AgcEchoMatch } from './agc-echo-match.ts';
import { getPointBusinessTypeByIoa, MAX_IOA } from './ioa-category.ts';
import { canChangeSource, isRoutablePoint, sameRoutePoint, type RouteEdit } from './point-route-service.ts';
import { sameSources, type PointRouteIndex, type RouteDraft } from './route-workspace.ts';

export type SectionKind = 1 | 2;
export interface MatchSection {
  first?: number;
  stride?: number;
  widths: Map<string, number>;
  /** 按 104 点组的位置指定例外起点，交换设备时地址留在原位。 */
  starts: Map<number, number>;
  /** 分组 → 组内 IOA 偏移 → 明确指定的来源字段。 */
  fields: Map<string, Map<number, string>>;
  replace: boolean;
}

export interface StationMatch {
  devices: RouteOriginDevice[];
  manual: Map<number, string>;
  sections: Record<SectionKind, MatchSection>;
  /** 本次从控制组、写入路由和登记标签核对的结果，以采集连接编号索引。 */
  agcEcho?: AgcEchoDirectory;
}
export interface StationProposal {
  point: Iec104Point;
  before: DcRoute[];
  source: DcEndpoint;
}
export interface StationPreview {
  kind: SectionKind;
  ioa: number;
  position: number;
  point?: Iec104Point;
  before: DcRoute[];
  reason: string;
  proposal?: StationProposal;
  echo?: AgcEchoMatch;
}
export const AGC_ECHO_FIELD = 'agc-command-echo';
export const sectionKinds = [1, 2] as const;
export const sectionTitle = (kind: SectionKind) => kind === 1 ? '遥信' : '遥测';
export const pointKind = (p: Iec104Point) => p.business_type || getPointBusinessTypeByIoa(p.ioa);

export const emptySection = (): MatchSection => ({ starts: new Map(), widths: new Map(), fields: new Map(), replace: false });
export const createStationMatch = (devices: RouteOriginDevice[]): StationMatch => ({
  devices, manual: new Map(), sections: { 1: emptySection(), 2: emptySection() },
});

/** 不跳过中间空行，不从连接名推断编号或相似设备。 */
export function parseDeviceOrder(text: string, directory: DcConnectionInfo[]) {
  const used = new Set<number>();
  return text.replace(/\r/g, '').replace(/\n+$/, '').split('\n').map((line, i) => {
    const fields = line.split('\t');
    const name = fields.at(-1);
    const at = '第 ' + (i + 1) + ' 行';
    if (!name?.trim() || fields.length > 2 || !fields[0].trim()) throw Error(at + '请填写连接名或模块和连接名两列');
    const matches = directory.filter(c => c.conn_name === name && (fields.length === 1 || c.module_name === fields[0]));
    if (!matches.length) throw Error(at + '未找到「' + name + '」，请核对完整连接名');
    if (matches.length > 1) throw Error(at + '有同名连接，请填写模块和连接名两列');
    if (used.has(matches[0].conn_id)) throw Error(at + '重复选择了「' + name + '」');
    used.add(matches[0].conn_id);
    return matches[0];
  });
}

type SourceField = { tag: string; signature: string };
interface DeviceGroup {
  key: string;
  title: string;
  positions: number[];
  options: { label: string; value: string }[];
}
type DeviceSlot = { group?: DeviceGroup; sources: Map<string, SourceField> };

function groupKey(device: RouteOriginDevice, name?: string) {
  return name ? JSON.stringify(['manual', name]) : device.readTableKey;
}

function sourceKey(device: RouteOriginDevice, tag: string) {
  return device.communicationTag === tag ? 'communication' : 'tag:' + tag;
}

export function stationCatalog({ devices, manual }: Pick<StationMatch, 'devices' | 'manual'>) {
  const groups = new Map<string, DeviceGroup>();
  const seen = new Map<string, Set<string>>();
  let automatic = 0;
  const slots = devices.map((device, pos): DeviceSlot => {
    const { connection, points, communicationTag } = device;
    const sources = new Map<string, SourceField>();
    const name = manual.get(connection.conn_id);
    const key = groupKey(device, name);
    if (!key) return { sources };
    const group: DeviceGroup = groups.get(key) ?? {
      key, positions: [], options: [],
      title: name ? '手动 · ' + name : '第 ' + (++automatic) + ' 组 · ' + points.filter(p => p.readable).length + ' 个读取点',
    };
    group.positions.push(pos);
    groups.set(key, group);
    const listed = seen.get(key) ?? new Set<string>();
    seen.set(key, listed);
    function add(value: string, field: SourceField, label = field.tag) {
      sources.set(value, field);
      if (!listed.has(value)) {
        group.options.push({ value, label });
        listed.add(value);
      }
    }
    // 自动组已核对过整份读取点表。手动组仍逐台检查指定的完整标签。
    for (const p of points) if (p.readable) add('tag:' + p.tag, p);
    if (communicationTag) add('communication', { tag: communicationTag, signature: communicationTag }, '通信状态（系统）');
    return { group, sources };
  });
  // 现场点可能与系统通信状态的显示名称相同。
  for (const group of groups.values()) {
    const names = new Map<string, number>();
    for (const item of group.options) names.set(item.label, (names.get(item.label) ?? 0) + 1);
    for (const item of group.options) {
      if (names.get(item.label)! > 1) {
        const pos = group.positions.find(i => slots[i].sources.has(item.value))!;
        item.label += '（' + devices[pos].connection.conn_name + ' · ' + slots[pos].sources.get(item.value)!.tag + '）';
      }
    }
  }
  return { slots, groups: [...groups.values()] };
}

/** 重新读取或调整分组时不沿用已变更的定义。设备集合变化则从头确认分区。 */
export function refreshStationMatch(match: StationMatch, devices: RouteOriginDevice[], manual = match.manual): StationMatch {
  const previous = new Map(match.devices.map(({ connection: c }, i) => [c.conn_id, { ...c, i }]));
  if (previous.size !== devices.length || devices.some(({ connection: c }) => {
    const old = previous.get(c.conn_id);
    return !old || old.module_name !== c.module_name || old.conn_name !== c.conn_name;
  })) return createStationMatch(devices);
  const old = stationCatalog(match);
  const current = stationCatalog({ devices, manual });
  const priorPositions = devices.map(d => previous.get(d.connection.conn_id)!.i);
  const refresh = (section: MatchSection): MatchSection => {
    const fields = new Map<string, Map<number, string>>();
    const widths = new Map<string, number>();
    for (const group of current.groups) {
      // 拆组时沿用原有的地址占用数。合并前各台占用数不一致时不替用户选其中一个。
      const oldWidths = group.positions.map(i => {
        const key = old.slots[priorPositions[i]].group?.key;
        return key ? section.widths.get(key) : undefined;
      });
      const width = oldWidths.find(n => n !== undefined);
      if (width && oldWidths.every(n => (n ?? section.stride) === width)) widths.set(group.key, width);
      const kept = new Map<number, string>();
      for (const [offset, key] of section.fields.get(group.key) ?? []) {
        if (group.options.some(item => item.value === key) && group.positions.every(i => {
          const wasAt = priorPositions[i];
          if (match.devices[wasAt].linkSignature !== devices[i].linkSignature) return false;
          const slot = old.slots[wasAt];
          const was = slot.sources.get(key);
          const now = current.slots[i].sources.get(key);
          return slot.group?.key === group.key && was?.tag === now?.tag && was?.signature === now?.signature;
        })) kept.set(offset, key);
      }
      if (kept.size) fields.set(group.key, kept);
    }
    return { ...section, fields, widths };
  };
  const next = { devices, manual, sections: { 1: refresh(match.sections[1]), 2: refresh(match.sections[2]) } };
  // 重新分组可能改变后续各台的默认起点，不能将旧选择直接套到其他 IOA。
  for (const kind of sectionKinds) {
    const before = stationRanges(match, kind);
    if (!before.starts.length) continue;
    const after = stationRanges(next, kind);
    for (const group of current.groups) {
      if (group.positions.some(i => before.starts[i] !== after.starts[i] || before.widths[i] !== after.widths[i])) {
        next.sections[kind].fields.delete(group.key);
      }
    }
  }
  return next;
}

interface Ranges { starts: number[]; defaults: number[]; widths: number[]; error?: string }

export function stationRanges(match: StationMatch, kind: SectionKind): Ranges {
  const section = match.sections[kind];
  const { first, stride } = section;
  const defaults: number[] = [];
  const widths: number[] = [];
  const invalid = (text: string): Ranges => ({ starts: [], defaults, widths, error: sectionTitle(kind) + text });
  if (!first || !stride || !Number.isSafeInteger(first) || !Number.isSafeInteger(stride) || first < 1 || stride < 1) {
    return invalid('请填写起始 IOA 和每台占用的 IOA 数');
  }
  let cursor = first;
  const starts = match.devices.map((device, i) => {
    const key = groupKey(device, match.manual.get(device.connection.conn_id));
    const width = key ? section.widths.get(key) ?? stride : stride;
    const start = section.starts.get(i) ?? cursor;
    defaults.push(cursor);
    widths.push(width);
    // 各组占用数决定后续的默认起点。单台例外仅作用于本台。
    cursor += width;
    return start;
  });
  const sorted = starts.map((ioa, index) => ({ ioa, index, width: widths[index] })).sort((a, b) => a.ioa - b.ioa);
  for (const [i, { ioa, index, width }] of sorted.entries()) {
    if (!Number.isSafeInteger(ioa) || ioa < 1 || !Number.isSafeInteger(width) || width < 1 || ioa + width - 1 > MAX_IOA) {
      return invalid('第 ' + (index + 1) + ' 台的 IOA 超出有效范围');
    }
    if (i && ioa < sorted[i - 1].ioa + sorted[i - 1].width) {
      return invalid('第 ' + (sorted[i - 1].index + 1) + ' 台和第 ' + (index + 1) + ' 台地址范围重叠');
    }
  }
  return { starts, defaults, widths };
}

/** 从已导入的实际地址提取可配置的位置，不能按最大地址或间隔分配整段数组。 */
export function sectionOffsets(match: StationMatch, kind: SectionKind, points: Iec104Point[]) {
  const section = match.sections[kind];
  const { starts, widths } = stationRanges(match, kind);
  const offsets = new Set<number>();
  if (!starts.length || !section.stride) return [];
  const ordered = starts.map((start, i) => ({ start, end: start + widths[i] })).sort((a, b) => a.start - b.start);
  const addresses = points.filter(p => pointKind(p) === kind).map(p => p.ioa).sort((a, b) => a - b);
  let i = 0;
  for (const ioa of addresses) {
    while (i < ordered.length && ordered[i].end <= ioa) i++;
    if (i < ordered.length && ioa >= ordered[i].start) offsets.add(ioa - ordered[i].start);
  }
  for (const fields of section.fields.values()) for (const offset of fields.keys()) offsets.add(offset);
  return [...offsets].sort((a, b) => a - b);
}

/** 只操作明确选中的遥测位置。范围可跨分组、跨表格分页，仍按设备原序读取。 */
export function stationEchoScope(match: StationMatch, offset: number, groupKey?: string) {
  const section = match.sections[2];
  const { widths, error } = stationRanges(match, 2);
  const { groups, slots } = stationCatalog(match);
  const eligible = groups.filter(group => !error && Number.isSafeInteger(offset) && offset >= 0
    && offset < widths[group.positions[0]] && (groupKey === undefined || group.key === groupKey));
  const keys = new Set(eligible.map(group => group.key));
  const conflicts = eligible.filter(group => {
    const fields = section.fields.get(group.key);
    return fields && [...fields].some(([i, value]) =>
      i === offset ? value !== AGC_ECHO_FIELD : value === AGC_ECHO_FIELD);
  }).length;
  const devices = match.devices.filter((_, i) => keys.has(slots[i].group?.key ?? ''));
  return { offset, groups: eligible, devices, conflicts };
}

export type StationEchoScope = ReturnType<typeof stationEchoScope>;

export function applyStationEcho(
  match: StationMatch, scope: StationEchoScope, directory: AgcEchoDirectory,
) {
  const section = match.sections[2];
  const fields = new Map(section.fields);
  const agcEcho = new Map(match.agcEcho);
  const warnings: string[] = [];
  for (const { key, title, positions } of scope.groups) {
    const values = new Map(fields.get(key));
    const ids = positions.map(i => match.devices[i].connection.conn_id);
    const occupied = values.has(scope.offset) || [...values.values()].includes(AGC_ECHO_FIELD);
    if (occupied && !ids.some(id => directory.get(id)?.source)) {
      const reasons = new Set(ids.map(id => directory.get(id)?.reason ?? '未找到 AGC 绑定'));
      warnings.push(title + ' 未匹配到回显，保留原选择。' + [...reasons].join('、'));
      continue;
    }
    // 同组重新选择位置时移动回显，其他组及本组其他采集字段原样保留。
    for (const [i, value] of values) if (value === AGC_ECHO_FIELD) values.delete(i);
    values.set(scope.offset, AGC_ECHO_FIELD);
    fields.set(key, values);
    for (const id of ids) agcEcho.set(id, directory.get(id) ?? { reason: '未找到 AGC 绑定' });
  }
  const next = warnings.length === scope.groups.length ? match
    : { ...match, agcEcho, sections: { ...match.sections, 2: { ...section, fields } } };
  return { match: next, warnings };
}

/** 样机引用只从当前设备到该点的明确单条路由读取，不跨设备借用。 */
export function referenceFields(
  match: StationMatch, kind: SectionKind, position: number, points: Iec104Point[], index: PointRouteIndex,
) {
  const result = new Map<number, string>();
  const range = stationRanges(match, kind);
  const start = range.starts[position];
  const stride = range.widths[position];
  if (!start || !stride) return result;
  const { sources } = stationCatalog(match).slots[position];
  const { connection } = match.devices[position];
  for (const point of points) {
    const offset = point.ioa - start;
    if (offset < 0 || offset >= stride || pointKind(point) !== kind || !isRoutablePoint(point)) continue;
    const routes = index.get(point.tag);
    if (routes?.length !== 1 || !canChangeSource(routes[0])) continue;
    const src = routes[0].src;
    const key = sourceKey(match.devices[position], src.tag);
    if (sources.has(key) && sameSources([src], [routeEndpoint(connection, src.tag)])) result.set(offset, key);
  }
  return result;
}

export function planStationMatch(match: StationMatch, draft: RouteDraft, points: Iec104Point[], index: PointRouteIndex) {
  const proposals: StationProposal[] = [];
  const rows: StationPreview[] = [];
  const result = (error?: string) => ({ proposals: error ? [] : proposals, rows, error });
  const addresses = new Map(points.map(p => [p.ioa, p]));
  const targets = new Map(draft.targets.map(p => [p.tag, p]));
  if (addresses.size !== points.length || new Set(points.map(p => p.tag)).size !== points.length) {
    return result('104 点表存在重复地址或标签，请先核对点表');
  }
  if (new Set(match.devices.map(d => d.connection.conn_id)).size !== match.devices.length) {
    return result('同一个采集连接出现多次，请核对设备顺序');
  }
  const { slots } = stationCatalog(match);
  for (const kind of sectionKinds) {
    const section = match.sections[kind];
    if (![...section.fields.values()].some(fields => fields.size)) continue;
    const { starts, widths, error } = stationRanges(match, kind);
    if (error) return result(error);
    for (const [position, start] of starts.entries()) {
      const { sources, group } = slots[position];
      const fields = group && section.fields.get(group.key);
      if (!group || !fields?.size) {
        rows.push({ position, kind, ioa: start, before: [], reason: group ? '本组未选字段' : '未分组' });
        continue;
      }
      for (const [offset, key] of [...fields].sort(([a], [b]) => a - b)) {
        if (!Number.isInteger(offset) || offset < 0 || offset >= widths[position]) {
          return result(sectionTitle(kind) + '「' + group.title + '」第 ' + (offset + 1) + ' 点超出本组地址范围，请清除或调整占用数');
        }
        const ioa = start + offset;
        const point = addresses.get(ioa);
        const before = point ? index.get(point.tag) ?? [] : [];
        const device = match.devices[position];
        const field = sources.get(key);
        const echo: AgcEchoMatch | undefined = kind === 2 && key === AGC_ECHO_FIELD
          ? match.agcEcho?.get(device.connection.conn_id) ?? { reason: '请重新匹配 AGC 回显' } : undefined;
        const source = echo ? echo.source : field && routeEndpoint(device.connection, field.tag);
        const row: StationPreview = { kind, ioa, position, point, before, reason: '', echo };
        rows.push(row);
        if (!point) row.reason = '缺少目标点';
        else if (pointKind(point) !== kind) row.reason = '业务类型不符';
        else if (!targets.has(point.tag)) row.reason = '未勾选';
        else if (targets.get(point.tag) !== point && !sameRoutePoint(targets.get(point.tag)!, point)) {
          return result('所选点位已变化，请重新选点');
        } else if (!isRoutablePoint(point)) row.reason = point.fixed_value_enabled ? '固定上报' : '受保护点位';
        else if (draft.excluded?.has(point.tag)) row.reason = '已逐点撤销';
        else if (draft.rows.get(point.tag)?.kind === 'manual') row.reason = '已逐点编辑';
        else if (before.length > 1) row.reason = '多个来源';
        else if (before.some(route => !canChangeSource(route))) row.reason = '受保护来源';
        else if (!source) row.reason = echo?.reason ?? '缺少来源点';
        else {
          if (sameSources(before.map(r => r.src), [source])) row.reason = '来源相同';
          else if (before.length && !section.replace) row.reason = '保留已有来源';
          else {
            row.reason = before.length ? '替换' : '新增';
            row.proposal = { point, source, before };
            proposals.push(row.proposal);
          }
        }
      }
    }
  }
  return result();
}

/** 提交前重新读取来源。手动组也必须核对选中点的实际配置，防止同标签被重新定义。 */
export function checkMatchedSources(
  match: StationMatch, changes: RouteEdit[], latest: RouteOriginDevice[], currentEcho?: AgcEchoDirectory,
) {
  const old = stationCatalog(match);
  const next = stationCatalog({ devices: latest, manual: match.manual });
  const positions = new Map(match.devices.map((d, i) => [d.connection.conn_id, i]));
  const updated = new Map(latest.map((d, i) => [d.connection.conn_id, i]));
  // 多台逆变器可以共用一个 AGC 连接。用已确认的目标位置找采集设备，不能拿 AGC 连接编号查逆变器。
  const echoPositions = new Map<number, number>();
  if (match.agcEcho) {
    const { starts } = stationRanges(match, 2);
    for (const [i, start] of starts.entries()) {
      const group = old.slots[i].group;
      if (!group) continue;
      for (const [offset, key] of match.sections[2].fields.get(group.key) ?? []) {
        if (key === AGC_ECHO_FIELD) echoPositions.set(start + offset, i);
      }
    }
  }
  for (const { point, after } of changes) {
    const source = after[0];
    const echo = source?.module_name === 'AGC';
    const was = echo ? echoPositions.get(point.ioa) : positions.get(source?.conn_id ?? -1);
    const id = was === undefined ? -1 : match.devices[was].connection.conn_id;
    const now = updated.get(id);
    const stale = () => Error('「' + point.tag + '」的设备、分组或来源点已变化，请重新读取设备并重新匹配');
    if (after.length !== 1 || was === undefined || now === undefined
      || match.devices[was].linkSignature !== latest[now].linkSignature) throw stale();
    const prior = old.slots[was];
    const slot = next.slots[now];
    if (!slot.group || slot.group.key !== prior.group?.key) throw stale();
    if (echo) {
      const before = match.agcEcho?.get(id);
      const current = currentEcho?.get(id);
      if (pointKind(point) !== 2 || !before?.source || !current?.source || before.signature !== current.signature
        || !sameSources([source], [before.source]) || !sameSources([source], [current.source])) throw stale();
      continue;
    }
    const key = sourceKey(match.devices[was], source.tag);
    const entry = prior.sources.get(key);
    const field = slot.sources.get(key);
    if (!entry || !field || field.signature !== entry.signature
      || !sameSources([source], [routeEndpoint(latest[now].connection, field.tag)])) throw stale();
  }
}
