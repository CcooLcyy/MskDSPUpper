import type { Dlt645Block, Dlt645BlockItem, Dlt645LinkInfo, Dlt645Point, Dlt645PointTable } from '../../adapters';
import { formatDecimal20Units, parseDecimal20Units } from '../../utils/decimal-input.ts';
import { createDlt645EngineeringFields, resolveDlt645EngineeringDecimalText } from './dlt645-decimal.ts';
import { findDlt645PointConflict, isDlt645EnumValid } from './dlt645-form-rules.ts';
import { expandPcdStatusCodes } from './pcd-status-codes.ts';

const dataTypes = new Map([
  ['BOOL', 1], ['UINT16', 2], ['UINT32', 3], ['FLOAT', 4], ['STRING', 5], ['BCD', 6],
]);
const accesses = new Map([['read', 1], ['write', 2], ['readwrite', 3]]);

interface PointDetails {
  dataType: string;
  unit: string;
  note: string;
}

export interface PcdTemplatePoint extends PointDetails {
  point: Dlt645Point;
}

export interface PcdTemplateBlock {
  name: string;
  block: Dlt645Block;
  details: PointDetails[];
}

export interface PcdTemplate {
  pointCount: number;
  notes: string[];
  points: PcdTemplatePoint[];
  blocks: PcdTemplateBlock[];
}

export interface PcdTemplateContext {
  link: Dlt645LinkInfo;
  table: Dlt645PointTable;
  runtime_generation: string;
  auth_generation: string;
}

export interface PcdTemplateSelection {
  points: Dlt645Point[];
  blocks: Dlt645Block[];
}

export type PcdPreviewRow = (
  | { kind: 'point'; value: PcdTemplatePoint }
  | { kind: 'block'; value: PcdTemplateBlock }
) & { key: string; reason: string; status: 'add' | 'existing' | 'conflict' };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('PCD 模板记录无效');
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error(`PCD 模板缺少有效的${field}`);
  return value.trim();
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw Error(`PCD 模板的${field}无效`);
  }
  return value;
}

function di(value: unknown): string {
  const normalized = text(value, 'DI').toUpperCase();
  if (!/^[A-F0-9]{8}$/.test(normalized)) throw Error('PCD 模板的 DI 必须为 8 位十六进制');
  return normalized;
}

function readItem(raw: Record<string, unknown>, kind: 'point' | 'block'): {
  item: Omit<Dlt645Point, 'di'>; details: PointDetails;
} {
  const tag = text(raw.tag, 'Tag');
  const dataType = text(raw.data_type, '数据类型');
  const data_type = dataTypes.get(dataType);
  const access = accesses.get(text(raw.access, '读写属性'));
  const data_len = integer(raw.data_len, '字节数', 1, 250);
  const bit_index = raw.bit_index == null ? null : integer(raw.bit_index, '位下标', 0, 7);
  const byte_index = raw.byte_index == null ? null : integer(raw.byte_index, '字节下标', 0, data_len - 1);
  const enum_mask = raw.enum_mask == null ? null : integer(raw.enum_mask, '枚举掩码', 1, 65535);
  const enum_value = raw.enum_value == null ? null : integer(raw.enum_value, '枚举值', 0, 65535);
  const useEnum = enum_mask != null || enum_value != null;
  if (useEnum && (kind !== 'point' || data_type !== 1 || access !== 1 || data_len !== 2
    || bit_index != null || byte_index != null || !isDlt645EnumValid(enum_mask, enum_value))) {
    throw Error(`PCD 模板点位 ${tag} 的枚举匹配无效，请检查掩码、匹配值及只读 BOOL 单点配置`);
  }
  if (!data_type || !access
    || (data_type === 1 && !useEnum && (bit_index === null ? data_len !== 1 || byte_index !== null : access !== 1))
    || (data_type !== 1 && (bit_index !== null || byte_index !== null))
    || (data_type === 2 && data_len !== 2)
    || ((data_type === 3 || data_type === 4) && data_len !== 4)) {
    throw Error(`PCD 模板点位 ${tag} 的类型、长度、读写属性或位位置不匹配`);
  }
  const decimal = (field: string, fallback: string) => {
    const value = raw[field] === undefined ? fallback : text(raw[field], field);
    return formatDecimal20Units(parseDecimal20Units(value, field), field);
  };
  const engineering = createDlt645EngineeringFields({
    scale: decimal('scale_decimal', '1'),
    offset: decimal('offset_decimal', '0'),
    deadband: decimal('deadband_decimal', '0'),
  });
  return {
    item: {
      tag, data_type, data_len, access, bit_index, byte_index,
      ...(useEnum ? { enum_mask, enum_value } : {}), ...engineering,
    },
    details: {
      dataType,
      unit: typeof raw.unit === 'string' ? raw.unit : '',
      note: typeof raw.note === 'string' ? raw.note : '',
    },
  };
}

export function parsePcdTemplate(json: string): PcdTemplate {
  const raw = object(JSON.parse(json));
  if (raw.schema_version !== 1 || raw.protocol !== 'DLT645' || raw.protocol_variant !== 'PCD'
    || !Array.isArray(raw.points) || !Array.isArray(raw.blocks)) throw Error('平台返回了不支持的 PCD 点表');
  const points = expandPcdStatusCodes(raw.protocol_version, raw.points).map((entry: unknown): PcdTemplatePoint => {
    const source = object(entry);
    const { item, details } = readItem(source, 'point');
    return { point: { ...item, di: di(source.di) }, ...details };
  });
  const blocks = raw.blocks.map((entry: unknown): PcdTemplateBlock => {
    const source = object(entry);
    const block_di = di(source.block_di);
    const block_data_len = integer(source.block_data_len, '块总字节数', 1, 250);
    if (!Array.isArray(source.items) || !source.items.length) throw Error(`PCD 模板数据块 ${block_di} 缺少子项`);
    const details: PointDetails[] = [];
    const items = source.items.map((entry: unknown): Dlt645BlockItem => {
      const child = object(entry);
      const parsed = readItem(child, 'block');
      if (parsed.item.access !== 1 || (child.trim_right_space !== undefined && typeof child.trim_right_space !== 'boolean')) {
        throw Error(`PCD 模板数据块 ${block_di} 的子项必须可按块读取`);
      }
      details.push(parsed.details);
      return { ...parsed.item, trim_right_space: child.trim_right_space !== false };
    });
    if (items.reduce((length, item) => length + item.data_len, 0) !== block_data_len) {
      throw Error(`PCD 模板数据块 ${block_di} 的子项长度之和与块长度不一致`);
    }
    return { name: text(source.name, '块名称'), block: { block_di, block_data_len, items }, details };
  });
  const size = points.length + blocks.reduce((total, value) => total + value.block.items.length, 0);
  if (!size || size > 10000) throw Error('PCD 模板点位数量无效');
  const notes = Array.isArray(raw.notes) ? raw.notes.filter((note): note is string => typeof note === 'string') : [];
  const template = { points, blocks, notes, pointCount: size };
  const invalid = buildPcdPreview(template, { conn_name: '', points: [], blocks: [] })
    .find((row) => row.status !== 'add');
  if (invalid) throw Error(`PCD 模板内部冲突：${invalid.reason || '配置重复'}`);
  return template;
}

function itemSignature(item: Dlt645Point | Dlt645BlockItem) {
  const decimal = (field: 'scale' | 'offset' | 'deadband') =>
    parseDecimal20Units(resolveDlt645EngineeringDecimalText(item, field), field);
  return JSON.stringify([
    item.tag.trim(), item.data_len, item.data_type, item.access,
    (decimal('scale') || 10n ** 20n).toString(),
    decimal('offset').toString(), decimal('deadband').toString(),
    item.bit_index ?? null, item.bit_index == null ? null : item.byte_index ?? 0,
    'di' in item ? item.enum_mask ?? null : null, 'di' in item ? item.enum_value ?? null : null,
    'trim_right_space' in item && item.data_type === 5 ? item.trim_right_space !== false : null,
  ]);
}

function sameBlock(left: Dlt645Block, right: Dlt645Block) {
  return left.block_data_len === right.block_data_len && left.items.length === right.items.length
    && left.items.every((item, index) => itemSignature(item) === itemSignature(right.items[index]));
}

export function buildPcdPreview(template: PcdTemplate, table: Dlt645PointTable): PcdPreviewRow[] {
  const pointsByTag = new Map<string, Dlt645Point>();
  const pointsByDi = new Map<string, Dlt645Point[]>();
  const blocksByDi = new Map<string, Dlt645Block>();
  const blockByTag = new Map<string, string>();
  const addPoint = (point: Dlt645Point) => {
    const normalized = { ...point, di: point.di.trim().toUpperCase() };
    pointsByTag.set(point.tag.trim(), normalized);
    const aliases = pointsByDi.get(normalized.di) ?? [];
    aliases.push(normalized);
    pointsByDi.set(normalized.di, aliases);
  };
  const addBlock = (block: Dlt645Block) => {
    const address = block.block_di.trim().toUpperCase();
    blocksByDi.set(address, block);
    block.items.forEach((item) => blockByTag.set(item.tag.trim(), address));
  };
  table.points.forEach(addPoint);
  table.blocks.forEach(addBlock);
  const rows: PcdPreviewRow[] = [];
  for (const value of template.points) {
    const point = value.point;
    const existing = pointsByTag.get(point.tag);
    const identical = existing?.di === point.di && itemSignature(existing) === itemSignature(point);
    const owner = blockByTag.get(point.tag);
    const aliases = pointsByDi.get(point.di) ?? [];
    const diConflict = findDlt645PointConflict(point, aliases);
    const reason = identical ? '' : existing ? `Tag ${point.tag} 已有不同定义`
      : owner ? `Tag ${point.tag} 已由数据块 ${owner} 发布`
      : blocksByDi.has(point.di) ? `DI ${point.di} 已用于数据块`
      : diConflict === 'di' && (point.bit_index != null || point.enum_mask != null)
        ? `DI ${point.di} 已由「${aliases[0].tag}」整体读取，请先处理原点位及其路由`
      : diConflict === 'di_length' ? '同 DI 的遥信数据长度不同'
      : diConflict === 'di_enum' ? '相同 DI、掩码和匹配值的遥信已存在'
      : diConflict ? 'DI 或位位置已被其他点位使用' : '';
    rows.push({ key: `point:${point.tag}`, kind: 'point', value, status: identical ? 'existing' : reason ? 'conflict' : 'add', reason });
    if (!identical && !reason) addPoint(point);
  }
  for (const value of template.blocks) {
    const block = value.block;
    const address = block.block_di;
    const existing = blocksByDi.get(address);
    const identical = !!existing && sameBlock(existing, block);
    const childTags = block.items.map((item) => item.tag);
    const conflictTag = childTags.find((tag) => pointsByTag.has(tag) || blockByTag.has(tag));
    const reason = identical ? '' : existing ? `块 DI ${address} 已有不同定义`
      : pointsByDi.has(address) ? `块 DI ${address} 已用于单点`
      : new Set(childTags).size !== childTags.length ? '数据块内有重复 Tag'
      : conflictTag ? `子项 Tag ${conflictTag} 已被点表使用` : '';
    rows.push({ key: `block:${address}`, kind: 'block', value, status: identical ? 'existing' : reason ? 'conflict' : 'add', reason });
    if (!identical && !reason) addBlock(block);
  }
  return rows;
}
