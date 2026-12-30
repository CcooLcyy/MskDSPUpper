import type { DcConnectionInfo, ModbusPoint, ModbusPointTable } from '../../adapters/types.ts';
import { checkPointTable } from '../../components/protocol/point-page.ts';
import { MODBUS_FUNCTION, isExplicitReadFunction } from '../../pages/ModbusRTU/modbus-form-rules.ts';
import { parseTemplateBindings, pointSignature } from './bindings.ts';
import type { TemplateApplication, TemplateBindings } from './bindings.ts';

export interface OriginTable {
  connection: DcConnectionInfo;
  linkSignature?: string;
  addressBase: number;
  table: ModbusPointTable;
}

export interface RouteOriginDevice {
  connection: DcConnectionInfo;
  linkSignature?: string;
  points: { tag: string; readable: boolean; signature: string; fieldKey?: string }[];
  revision?: string;
  origin?: { kind: 'template' | 'copy'; groupKey: string; label: string };
  communicationTag?: string;
  unavailable?: boolean;
  warning?: string;
}

interface CopyOrigin {
  version: 1;
  root: Pick<DcConnectionInfo, 'module_name' | 'conn_id' | 'conn_name'>;
  address_base: number;
  fields: string[];
}

type Bindings = TemplateBindings & { copy_origin?: CopyOrigin };

const identity = ({ module_name, conn_id, conn_name }: DcConnectionInfo) => ({ module_name, conn_id, conn_name });
const copyGroup = (connection: DcConnectionInfo, base: number) => JSON.stringify(['copy', identity(connection), base]);
const validConnection = (c: DcConnectionInfo) => ['ModbusRTU', 'ModbusTCP'].includes(c.module_name)
  && Number.isSafeInteger(c.conn_id) && c.conn_id > 0 && typeof c.conn_name === 'string' && !!c.conn_name.trim();
const fieldSignature = (base: number, point: ModbusPoint) => base + ':' + pointSignature(point);

function readPoints({ connection, table, addressBase }: OriginTable): RouteOriginDevice['points'] {
  if (!validConnection(connection)) throw Error('连接标识无效');
  checkPointTable(table, connection.conn_name, true);
  if (table.revision && table.page && table.revision !== table.page.revision) throw Error('设备点表版本不一致');
  const tags = new Set<string>();
  return table.points.map(p => {
    if (!p.tag?.trim() || tags.has(p.tag)) throw Error('点表标签为空或重复');
    tags.add(p.tag);
    const readable = p.function === MODBUS_FUNCTION.READ_COILS || isExplicitReadFunction(p.function);
    return { tag: p.tag, readable, signature: fieldSignature(addressBase, p) };
  });
}

/** 仅给手工连接的副本补充一次来源，不写首台，不把复制记录注册为平台模板。 */
export function buildCopyBindings(input: OriginTable): string {
  const points = readPoints(input);
  const raw = input.table.template_bindings_json ?? '';
  const bindings: Bindings = parseTemplateBindings(raw);
  if (bindings.applications.length || bindings.copy_origin !== undefined || !points.length) return raw;
  if (![1, 2].includes(input.addressBase)) throw Error('连接地址基准无效，无法记录复制来源');
  const origin: CopyOrigin = {
    version: 1, root: identity(input.connection), address_base: input.addressBase,
    fields: points.map(p => p.signature),
  };
  const result = JSON.stringify({ ...bindings, copy_origin: origin });
  parseTemplateBindings(result);
  return result;
}

function assignTemplate(device: RouteOriginDevice, apps: TemplateApplication[], base: number) {
  const byTag = new Map(device.points.map(p => [p.tag, p]));
  const active = apps.filter(a => a.mappings.some(m => byTag.has(m.target_tag)));
  const first = active[0];
  if (!first) throw Error('模板来源已无对应点位');
  if (active.some(a => a.platform_id !== first.platform_id || a.template_id !== first.template_id)) {
    throw Error('连接混用了多个平台或模板');
  }
  if (active.some(a => a.address_base !== base)) throw Error('模板地址基准已变化');
  const mappings = active.flatMap(a => a.mappings.filter(m => byTag.has(m.target_tag)));
  const counts = new Map<string, number>();
  for (const m of mappings) counts.set(m.source_point_id, (counts.get(m.source_point_id) ?? 0) + 1);
  for (const m of mappings) {
    const point = byTag.get(m.target_tag)!;
    // 标签可在上位机显式改名。其余参数与该来源的应用基线不符时，不自动对应。
    if (point.readable && counts.get(m.source_point_id) === 1
      && point.signature === fieldSignature(base, { ...m.baseline, tag: m.target_tag })) point.fieldKey = m.source_point_id;
  }
  device.origin = {
    kind: 'template', groupKey: JSON.stringify(['template', first.platform_id, first.template_id]),
    label: first.template_snapshot.name,
  };
}

function validateCopy(origin: CopyOrigin, input: OriginTable) {
  if (origin?.version !== 1 || !origin.root || !validConnection(origin.root)
    || origin.root.module_name !== input.connection.module_name || origin.root.conn_id === input.connection.conn_id
    || ![1, 2].includes(origin.address_base) || origin.address_base !== input.addressBase
    || !Array.isArray(origin.fields) || !origin.fields.length
    || origin.fields.some(s => typeof s !== 'string' || !s.startsWith(origin.address_base + ':{'))
    || new Set(origin.fields).size !== origin.fields.length) throw Error('复制来源记录无效或地址基准已变化');
}

/** 保留完整点表返回顺序。先登记明确的复制关系，再反查从未被写入元数据的首台。 */
export function resolveRouteOrigins(inputs: readonly OriginTable[]): RouteOriginDevice[] {
  const families = new Map<string, { origin: CopyOrigin; keys: Map<string, string>; ambiguous: boolean }>();
  const candidates = new Map<RouteOriginDevice, string>();
  const devices = inputs.map(input => {
    const { connection, table, addressBase } = input;
    const device: RouteOriginDevice = {
      connection, points: [], revision: table.revision ?? table.page?.revision, linkSignature: input.linkSignature,
    };
    let ready = false;
    try {
      device.points = readPoints(input);
      ready = true;
      const bindings: Bindings = parseTemplateBindings(table.template_bindings_json);
      if (bindings.applications.length) {
        assignTemplate(device, bindings.applications, addressBase);
      } else if (bindings.copy_origin !== undefined) {
        const origin = bindings.copy_origin;
        validateCopy(origin, input);
        const key = copyGroup(origin.root, addressBase);
        const previous = families.get(key);
        if (!previous) families.set(key, { origin, keys: new Map(origin.fields.map((s, i) => [s, String(i)])), ambiguous: false });
        else if (previous.origin.fields.length !== origin.fields.length
          || previous.origin.fields.some((s, i) => s !== origin.fields[i])) previous.ambiguous = true;
        candidates.set(device, key);
      } else {
        candidates.set(device, copyGroup(connection, addressBase));
      }
    } catch (error) {
      if (!ready) device.unavailable = true;
      for (const p of device.points) delete p.fieldKey;
      device.warning = error instanceof Error ? error.message : '无法核对设备点表';
    }
    return device;
  });

  for (const [device, key] of candidates) {
    const family = families.get(key);
    if (!family) continue;
    if (family.ambiguous) {
      device.warning = '同一首台存在不同版本的复制记录';
      continue;
    }
    // 只在明确同源的设备中校验复制时记录的每个字段，增删点不会引起后续字段错位。
    for (const p of device.points) if (p.readable) p.fieldKey = family.keys.get(p.signature);
    device.origin = { kind: 'copy', groupKey: key, label: family.origin.root.conn_name };
  }
  for (const device of devices) {
    if (!device.points.some(p => p.fieldKey)) {
      delete device.origin;
      device.warning = device.points.some(p => p.readable)
        ? (device.warning ?? '无可用的模板或复制来源') + '，请手动分组并指定完整来源标签'
        : device.warning ?? '点表没有可用的读取点';
    } else if (device.points.some(p => p.readable && !p.fieldKey)) {
      device.warning = '部分点位无唯一来源或已修改，已跳过自动对应';
    }
  }
  return devices;
}
