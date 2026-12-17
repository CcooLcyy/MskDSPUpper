import type { AgcGroupInfo, AgcTuningStatus, AgvcSetpointInput, AgvcSetpointResult, AvcGroupInfo } from '../adapters';
import { resolveAgcDecimalText } from './agc-decimal.ts';
import { readRuntimeNumericText } from './agc-runtime-overview.ts';
import { describeControlRuntimePoints } from './control-runtime-values.ts';
import type { ControlRuntimeUpdates } from './control-runtime-values.ts';
import { getDecimalTextError } from './decimal-input.ts';
import { isRunningState } from './runtime-restart.ts';

type Group = AgcGroupInfo | AvcGroupInfo;
type Target = Omit<AgvcSetpointInput, 'engineering_value_decimal'>;

/** 只选取已保存的组命令，保留原始换算字段供下位机校验。 */
export function getSetpointTarget(group: Group): Target | null {
  const config = group.config;
  if (!config?.group_name.trim() || !group.conn_id || ![0, 1, 2].includes(config.control_mode)) return null;
  const agc = 'p_cmd' in config;
  const power = agc ? config.p_cmd : config.q_total_cmd;
  const voltage = agc ? null : config.voltage_cmd;
  if (!!power === !!voltage || (power && ![0, 1, 2].includes(power.mode))) return null;
  const signal = voltage ?? power?.signal;
  if (!signal?.tag.trim()) return null;
  const delta = power?.mode === 2;
  const deltaBase = delta ? power.delta_base : 0;
  const baseTag = deltaBase === 3 ? power?.base_tag ?? '' : '';
  if (![0, 1, 2, 3].includes(deltaBase) || (deltaBase === 3 && !baseTag.trim())) return null;
  return {
    module_name: agc ? 'AGC' : 'AVC',
    conn_id: group.conn_id,
    group_name: config.group_name,
    kind: agc ? 'active_power' : voltage ? 'voltage' : 'reactive_power',
    tag: signal.tag,
    unit: signal.unit,
    scale_decimal: resolveAgcDecimalText(signal, 'scale', 'scale_decimal', '1'),
    offset_decimal: resolveAgcDecimalText(signal, 'offset', 'offset_decimal'),
    delta,
    delta_base: deltaBase,
    base_tag: baseTag,
    control_mode: config.control_mode,
  };
}

/** 同一设备、同一组和同一份配置才能继续核对先前输入的工程量。 */
export const setpointSessionKey = (group: Group, revision: number) =>
  JSON.stringify([revision, group.conn_id, group.config]);

const powerUnit = (target: Target) => target.module_name === 'AGC' ? 'kW' : 'kvar';
const voltageUnit = (group: Group) => group.config && 'voltage_meas' in group.config
  ? group.config.voltage_meas?.unit.trim() || group.config.voltage_cmd?.unit.trim() || '电压单位未配置'
  : '';

export function describeSetpoint(target: Target, group: Group) {
  const label = { active_power: '总有功', reactive_power: '总无功', voltage: '目标电压' }[target.kind];
  const configured = target.unit.trim();
  const unit = target.kind === 'voltage' ? configured || voltageUnit(group) : powerUnit(target);
  const unitNotice = configured && configured.toLowerCase() !== unit.toLowerCase()
    ? '命令点配置单位为 ' + configured + '，下位机按 ' + unit + ' 调节，请直接输入 ' + unit + ' 数值。' : '';
  const base = ['当前实测（默认）', '上一轮期望总目标', '当前实测', '指定点「' + target.base_tag + '」'][target.delta_base];
  const fallback = target.delta_base === 1 || target.delta_base === 3 ? '，缺失时使用当前实测' : '';
  return { label, unit, unitNotice, mode: target.delta ? '增量，基准为' + base + fallback : '绝对值' };
}

export const isGroupTuning = (groupName: string | null, status: AgcTuningStatus | null) =>
  status?.state === 2 && status.group_name === groupName;

interface SetpointState {
  currentDevice: boolean;
  state: number;
  remoteEnabled: boolean | null;
  functionEnabled: boolean;
  tuning: boolean;
  busy: boolean;
  offline: boolean;
}

export function getSetpointBlockReason(state: SetpointState): string {
  if (state.offline) return '设备连接异常，请刷新运行数据。';
  if (!state.currentDevice) return '请刷新当前设备的控制组列表和运行数据后再调节。';
  if (state.busy) return '控制组正在执行其他操作。';
  if (state.tuning) return 'AGC 正在自动调试，暂不能下发调节指令。';
  if (!isRunningState(state.state)) return '控制组未运行。';
  if (!state.functionEnabled) return '控制功能未投入。';
  if (state.remoteEnabled === null) return '无法确认远方／就地状态。';
  if (!state.remoteEnabled) return '就地模式下不接受远方调节指令。';
  return '';
}

// 只去掉展示值无意义的尾零，保留指令与回执的十进制精度。
const quantity = (value: string, unit: string) => value.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1') + ' ' + unit;

/** 所有监视值来自本组发布的源端快照。闭锁遥信只用于提示，不参与下发门禁。 */
export function getSetpointReadings(
  group: Group, published: ControlRuntimeUpdates, nowMs: number, maxAgeMs: number, offline: boolean,
) {
  const target = getSetpointTarget(group);
  const config = group.config;
  if (!target || !config) return [];
  const tags = new Map(group.default_points.map(point => [point.kind, point.tag.trim()]));
  const read = (label: string, tag: string | undefined, unit?: string) => {
    const source = tag ? published[tag] : undefined;
    const point = source?.src_conn_id === group.conn_id && source.src_tag === tag ? source : undefined;
    const issues = point ? describeControlRuntimePoints(published, [point.src_tag], nowMs, maxAgeMs)[0].issues : ['点值缺失'];
    if (offline) issues.unshift('连接异常');
    if (point?.quality_flags) issues.push('质量标志异常');
    let value: string;
    if (unit !== undefined) {
      const numeric = readRuntimeNumericText(point);
      if (point && numeric === null) issues.push('数值异常');
      value = numeric === null ? '—' : quantity(numeric, unit);
    } else {
      const state = point?.value;
      if (point && state?.type !== 'Bool') issues.push('状态值异常');
      value = issues.length || state?.type !== 'Bool' ? '未知' : state.value ? '闭锁' : '未闭锁';
    }
    return { label, value, state: issues.join(' · ') || '新鲜 · 有效' };
  };
  const unit = powerUnit(target);
  const agc = 'p_cmd' in config;
  const command = describeSetpoint(target, group);
  return [
    ...(target.kind === 'voltage' ? [
      read('目标电压回显', tags.get(5), command.unit),
      read('当前电压', tags.get(6), voltageUnit(group)),
    ] : [read(target.delta ? '增量指令回显' : '指令回显', tags.get(5), command.unit)]),
    read(agc ? '总有功目标' : '总无功目标', agc ? config.outputs?.p_total_target?.tag.trim() : tags.get(7), unit),
    read(agc ? '总有功实测' : '总无功实测', agc ? config.outputs?.p_total_meas?.tag.trim() : tags.get(8), unit),
    read('可调下限', tags.get(3), unit),
    read('可调上限', tags.get(4), unit),
    read('增闭锁', tags.get(agc ? 9 : 13)),
    read('减闭锁', tags.get(agc ? 10 : 14)),
  ];
}

export function getSetpointReceipt(target: Target, result: AgvcSetpointResult) {
  const accepted = result.status === 'accepted';
  const title = accepted ? (target.control_mode === 2 ? '指令已受理 · 周期分配' : '指令已受理')
    : result.status === 'rejected' ? '指令被拒绝' : '下发结果未确认';
  // 电压和增量模式返回的仍是总功率，不可将该值用作电压回显或设备实测。
  const type = target.module_name === 'AGC' ? '总有功' : '总无功';
  const values = [
    ['请求' + type, result.requested_value_decimal],
    ['受理' + type, accepted ? result.accepted_value_decimal : ''],
    ['返回下限', result.lower_limit_decimal],
    ['返回上限', result.upper_limit_decimal],
  ].filter(([, value]) => value).map(([label, value]) => ({ label, value: quantity(value, powerUnit(target)) }));
  return { title, values };
}

export interface SetpointOperation {
  deviceRevision: number | null;
  begin: () => boolean;
  end: () => void;
}

/** 共用启停和模式切换的组操作锁。一次确认只发一次，超时不得自动重试。 */
export async function runSetpointOperation(
  target: Target,
  text: string,
  operation: SetpointOperation & {
    isCurrent: () => boolean;
    execute: (input: AgvcSetpointInput) => Promise<AgvcSetpointResult>;
  },
) {
  const error = getDecimalTextError(text, '工程量');
  if (error) throw new Error(error);
  if (!operation.isCurrent()) throw new Error('设备、控制组或配置已变更，请重新核对。');
  if (!operation.begin()) throw new Error('控制组正在执行其他操作。');
  try {
    // 保留核对时的完整文本，由下位机拒绝超出精度的值，避免前端舍入后误发零值。
    return await operation.execute({ ...target, engineering_value_decimal: text });
  } finally {
    operation.end();
  }
}
