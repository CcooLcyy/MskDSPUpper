import type { DcConnectionInfo, ModbusPoint, ModbusPointTable } from '../../adapters/types.ts';
import { checkPointTable } from '../../components/protocol/point-page.ts';
import { MODBUS_ADDRESS_BASE, MODBUS_FUNCTION, isExplicitReadFunction } from '../../pages/ModbusRTU/modbus-form-rules.ts';
import { parseTemplateBindings, pointSignature } from './bindings.ts';
import type { TemplateBindings } from './bindings.ts';

export interface OriginTable {
  connection: DcConnectionInfo;
  linkSignature?: string;
  addressBase: number;
  table: ModbusPointTable;
}

export interface RouteOriginDevice {
  connection: DcConnectionInfo;
  linkSignature?: string;
  points: { tag: string; readable: boolean; signature: string }[];
  revision?: string;
  /** 仅用于本次匹配，按完整的实际读取点定义精确比较。 */
  readTableKey?: string;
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
const validConnection = (c: DcConnectionInfo) => ['ModbusRTU', 'ModbusTCP'].includes(c.module_name)
  && Number.isSafeInteger(c.conn_id) && c.conn_id > 0 && typeof c.conn_name === 'string' && !!c.conn_name.trim();
const fieldSignature = (base: number, point: ModbusPoint) => base + ':' + pointSignature(point);
const validAddressBase = (base: number) => base === MODBUS_ADDRESS_BASE.ZERO || base === MODBUS_ADDRESS_BASE.ONE;

function readPoints({ connection, table, addressBase }: OriginTable, includeWriteSignatures = false): RouteOriginDevice['points'] {
  if (!validConnection(connection)) throw Error('连接标识无效');
  checkPointTable(table, connection.conn_name, true);
  if (table.revision && table.page && table.revision !== table.page.revision) throw Error('设备点表版本不一致');
  const tags = new Set<string>();
  return table.points.map(p => {
    if (!p.tag?.trim() || tags.has(p.tag)) throw Error('点表标签为空或重复');
    tags.add(p.tag);
    const readable = p.function === MODBUS_FUNCTION.READ_COILS || isExplicitReadFunction(p.function);
    return { tag: p.tag, readable, signature: readable || includeWriteSignatures ? fieldSignature(addressBase, p) : '' };
  });
}

/** 仅给手工连接的副本补充一次来源，不写首台，不把复制记录注册为平台模板。 */
export function buildCopyBindings(input: OriginTable): string {
  const points = readPoints(input, true);
  const raw = input.table.template_bindings_json ?? '';
  const bindings: Bindings = parseTemplateBindings(raw);
  if (bindings.applications.length || bindings.copy_origin !== undefined || !points.length) return raw;
  if (!validAddressBase(input.addressBase)) throw Error('连接地址基准无效，无法记录复制来源');
  const origin: CopyOrigin = {
    version: 1, root: identity(input.connection), address_base: input.addressBase,
    fields: points.map(p => p.signature),
  };
  const result = JSON.stringify({ ...bindings, copy_origin: origin });
  parseTemplateBindings(result);
  return result;
}

/** 只排序用于比较的定义，设备顺序和下拉框中的实际点序保持不变。 */
export function resolveRouteOrigins(inputs: readonly OriginTable[]): RouteOriginDevice[] {
  const keys = new Map<string, string>();
  return inputs.map(input => {
    const { connection, table, addressBase } = input;
    const device: RouteOriginDevice = {
      connection, points: [], revision: table.revision ?? table.page?.revision, linkSignature: input.linkSignature,
    };
    try {
      if (!validAddressBase(addressBase)) throw Error('连接地址基准无效');
      device.points = readPoints(input);
      const reads = device.points.filter(p => p.readable).map(p => p.signature);
      if (reads.length) {
        // 共享相同点表的完整键，避免哈希碰撞或按标签、数量猜测分组。
        const key = JSON.stringify(['reads', reads.sort()]);
        device.readTableKey = keys.get(key) ?? key;
        keys.set(key, device.readTableKey);
      } else {
        device.warning = '点表没有可用的读取点';
      }
    } catch (error) {
      device.unavailable = true;
      device.warning = error instanceof Error ? error.message : '无法核对设备点表';
    }
    return device;
  });
}
