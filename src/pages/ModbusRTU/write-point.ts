import type {
  ModbusLinkConfig, ModbusLinkInfo, ModbusPoint, ModbusRtuWriteInput, ModbusRtuWriteResult, ModbusTemplateContext,
} from '../../adapters/types.ts';
import { parseTemplateBindings, pointSignature } from '../../features/modbus-templates/bindings.ts';
import {
  formatDecimal20Units, getDecimalTextError, isExactDecimal20, parseDecimal20Units, roundDecimalUnitsHalfAway,
} from '../../utils/decimal-input.ts';
import { formatErrorText, RUNNING_STATE } from '../../utils/runtime-restart.ts';
import { resolveModbusPointDecimalText } from './modbus-decimal.ts';
import {
  getAllowedRegCountsForFunction, getDefaultRegCount, getMinimumAddress, MODBUS_DATA_TYPE, MODBUS_FUNCTION,
} from './modbus-form-rules.ts';

const unit = 10n ** 20n;
const bounds: Record<number, [bigint, bigint]> = {
  [MODBUS_DATA_TYPE.UINT16]: [0n, 65535n],
  [MODBUS_DATA_TYPE.INT16]: [-32768n, 32767n],
  [MODBUS_DATA_TYPE.UINT32]: [0n, 4294967295n],
  [MODBUS_DATA_TYPE.INT32]: [-2147483648n, 2147483647n],
};

export function isWritePoint(point: ModbusPoint) {
  return point.function === MODBUS_FUNCTION.WRITE_SINGLE_COIL
    || point.function === MODBUS_FUNCTION.WRITE_SINGLE_REGISTER
    || point.function === MODBUS_FUNCTION.WRITE_MULTIPLE_REGISTERS;
}

function divide(a: bigint, b: bigint) {
  const magnitude = roundDecimalUnitsHalfAway(a < 0n ? -a : a, b < 0n ? -b : b);
  return (a < 0n) === (b < 0n) ? magnitude : -magnitude;
}

function engineeringParameters(point: ModbusPoint) {
  return {
    scale: parseDecimal20Units(resolveModbusPointDecimalText(point, 'scale'), '倍率') || unit,
    offset: parseDecimal20Units(resolveModbusPointDecimalText(point, 'offset'), '偏移'),
  };
}

export function writeParameterText(point: ModbusPoint) {
  const { scale, offset } = engineeringParameters(point);
  return { scale: formatDecimal20Units(scale, '倍率'), offset: formatDecimal20Units(offset, '偏移') };
}

/** 按下位机 Decimal20 先反算、检查原始量程，再按半数远离零取整。仅预览，传给下位机的仍是工程量。 */
export function previewWrite(point: ModbusPoint, value: string) {
  const count = point.reg_count || getDefaultRegCount(point.data_type);
  if (!isWritePoint(point) || !count || !getAllowedRegCountsForFunction(point.function, point.data_type).includes(count)) {
    throw Error('该点不支持写入');
  }
  if (point.data_type === MODBUS_DATA_TYPE.BOOL) {
    if (value !== 'true' && value !== 'false') throw Error('请选择写入状态');
    const on = value === 'true';
    const coil = point.function === MODBUS_FUNCTION.WRITE_SINGLE_COIL;
    return { value, raw: coil ? (on ? '0xFF00' : '0x0000') : (on ? '1' : '0'), display: on ? '真（1）' : '假（0）', rounded: false };
  }
  const error = getDecimalTextError(value, '工程量');
  if (error) throw Error(error);
  if (!isExactDecimal20(value)) throw Error('工程量最多支持 20 位有效小数');
  const requested = parseDecimal20Units(value, '工程量');
  const { scale, offset } = engineeringParameters(point);
  const diff = requested - offset;
  formatDecimal20Units(diff, '扣除偏移后的工程量');
  const rawUnits = divide(diff * unit, scale);
  const [min, max] = bounds[point.data_type];
  if (rawUnits < min * unit || rawUnits > max * unit) {
    throw Error('换算后的原始值超出范围（' + min + ' 至 ' + max + '）');
  }
  const raw = divide(rawUnits, unit);
  const effective = raw * scale + offset;
  return {
    value: formatDecimal20Units(requested, '工程量'), raw: raw.toString(),
    display: formatDecimal20Units(effective, '可表示工程量'), rounded: effective !== requested,
  };
}

export type WriteTarget = {
  input: Omit<ModbusRtuWriteInput, 'engineering_value'>;
  link: ModbusLinkInfo;
  parameters: ReturnType<typeof writeParameterText> | null;
  unit: string;
  sourceKey: string;
  note: string;
};

export const portName = (config: ModbusLinkConfig) =>
  config.transport_type === 2 ? config.serial_port : config.serial?.device ?? '';
const busKey = (config: ModbusLinkConfig) => JSON.stringify([config.transport_type, portName(config)]);

export function prepareWriteTarget(
  expected: ModbusLinkInfo, point: ModbusPoint, context: ModbusTemplateContext<ModbusLinkInfo>, reference?: WriteTarget,
): WriteTarget {
  const { link, table, runtime_generation } = context;
  const config = link.config;
  if (!runtime_generation || !config || !expected.config || !link.conn_id || link.conn_id !== expected.conn_id
    || table.conn_name !== config.conn_name || config.conn_name !== expected.config.conn_name
    || config.device_id !== expected.config.device_id || config.address_base !== expected.config.address_base
    || !portName(config) || busKey(config) !== busKey(expected.config)) throw Error('连接或从站已变化，请刷新连接');
  if (link.state !== RUNNING_STATE) throw Error('连接未运行');
  if (!Number.isInteger(config.device_id) || config.device_id < 1 || config.device_id > 247) throw Error('从站地址应为 1 至 247');
  if (reference && reference.input.runtime_generation !== runtime_generation) throw Error('已切换设备，请重新打开设置');
  const matches = table.points.filter(row => row.tag === point.tag);
  const current = matches[0];
  if (matches.length !== 1 || !isWritePoint(current)) throw Error('没有唯一的同名写点');
  if (pointSignature(current) !== pointSignature(point) || (current.byte_order || 1) !== (point.byte_order || 1)
    || (reference && reference.input.expected_config.address_base !== config.address_base)) {
    throw Error('地址、类型或工程参数不一致');
  }
  if (current.address < getMinimumAddress(config.address_base) || current.bit_index != null || current.enum_value != null) {
    throw Error('写点地址或位定义无效');
  }
  const input = {
    runtime_generation, conn_id: link.conn_id, expected_config: config,
    expected_revision: table.revision ?? '0', point: current,
  };
  const parameters = current.data_type === MODBUS_DATA_TYPE.BOOL ? null : writeParameterText(current);
  const target: WriteTarget = { input, link, parameters, unit: '', sourceKey: '', note: '' };
  // 单位只取自匹配当前配置的模板基线，不从标签猜测。
  const bindings = parseTemplateBindings(table.template_bindings_json);
  for (const app of bindings.applications) {
    const mapping = app.mappings.find(item => item.target_tag === current.tag);
    if (!mapping) continue;
    const source = mapping.source_snapshot;
    target.sourceKey = JSON.stringify([app.platform_id, app.template_id, mapping.source_point_id]);
    if (app.address_base === config.address_base && pointSignature({ ...mapping.baseline, tag: current.tag }) === pointSignature(current)) {
      target.unit = source.unit;
      target.note = [source.description, source.condition].filter(Boolean).join(' ');
    }
    break;
  }
  if (reference && (reference.unit !== target.unit || reference.sourceKey !== target.sourceKey)) {
    throw Error('模板来源或单位不一致');
  }
  return target;
}

export const canRetryWrite = (result?: ModbusRtuWriteResult) =>
  result?.status === 'rejected' || result?.status === 'not_sent';

export function writeSelectionError(targets: WriteTarget[]) {
  const seen = new Set<string>();
  for (const { input } of targets) {
    const config = input.expected_config;
    const address = JSON.stringify([busKey(config), config.device_id]);
    if (seen.has(address)) return portName(config) + ' 的从站地址 ' + config.device_id + ' 重复，请只选择一个连接';
    seen.add(address);
  }
  return '';
}

/** 每个串口同一时间只写一台。结果未确认的请求只记录，不自动重发。 */
export async function sendWrites(
  targets: WriteTarget[], value: string, options: {
    current: () => boolean;
    stopped: () => boolean;
    send: (input: ModbusRtuWriteInput) => Promise<ModbusRtuWriteResult>;
    report: (connId: number, result: ModbusRtuWriteResult | 'sending') => void;
  },
) {
  const buses = new Map<string, WriteTarget[]>();
  const issue = writeSelectionError(targets);
  if (issue) throw Error(issue);
  for (const target of targets) {
    const { expected_config: config, point } = target.input;
    const key = busKey(config);
    previewWrite(point, value);
    if (!buses.has(key)) buses.set(key, []);
    buses.get(key)!.push(target);
  }
  const queues = buses.values();
  async function worker() {
    for (const queue of queues) {
      for (const { input } of queue) {
        const id = input.conn_id;
        if (options.stopped() || !options.current()) {
          options.report(id, { status: 'not_sent', reason: '已停止后续下发', request_id: '' });
          continue;
        }
        options.report(id, 'sending');
        let result: ModbusRtuWriteResult;
        try {
          result = await options.send({ ...input, engineering_value: value });
          if (!options.current() && result.status !== 'not_sent') {
            result = { ...result, status: 'unknown', reason: '下发后目标设备已变化，请先核实原设备的写入结果' };
          }
        } catch (cause) {
          result = { status: 'unknown', reason: formatErrorText(cause), request_id: '' };
        }
        options.report(id, result);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, buses.size) }, worker));
}
