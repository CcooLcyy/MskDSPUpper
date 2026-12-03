import type { AgcMemberConfig, AgcSignalSpec, AgcValueSpec, DcEndpoint } from '../adapters';
import { controlEndpointKey, controlMappingFieldKey } from './control-mapping-editor.ts';
import type { ControlMappingField } from './control-mapping-editor.ts';
import { pointConnectionKey } from './connection-point-options.ts';
import type { ConnectionPointOption } from './connection-point-options.ts';

export const AGC_COMMUNICATION_STATE_TAG = '__communication_state';

type AgcCommunicationSourceOption = {
  value: string;
  label: string;
  endpoint?: DcEndpoint;
  disabled?: boolean;
};

/** 通信来源只选连接，保留单一下拉框无法直接表达的历史绑定。 */
export function buildAgcCommunicationSources(
  points: ConnectionPointOption[],
  measurements: DcEndpoint[],
  selected: DcEndpoint[],
  configured: boolean,
) {
  const measurementConnections = new Set(measurements.map(pointConnectionKey));
  const preferred: AgcCommunicationSourceOption[] = [];
  const other: AgcCommunicationSourceOption[] = [];
  for (const { value, endpoint } of points) {
    if (endpoint.tag !== AGC_COMMUNICATION_STATE_TAG) continue;
    const matchesMeasurement = measurementConnections.has(pointConnectionKey(endpoint));
    const connectionLabel = `${endpoint.module_name} / ${endpoint.conn_name}`;
    const label = matchesMeasurement ? `${connectionLabel}（有功测量点所属连接）` : connectionLabel;
    (matchesMeasurement ? preferred : other).push({ value, label, endpoint });
  }

  const sources = [...preferred, ...other];
  const choices: AgcCommunicationSourceOption[] = [{ value: 'none', label: '不关联' }];
  const [source] = selected;
  const current = selected.length === 1
    ? sources.find(({ value }) => value === controlEndpointKey(source))
    : undefined;
  if (current || (!configured && !source)) {
    return { choices: [...choices, ...sources], value: current?.value ?? 'none' };
  }

  let label = '已配置（未绑定来源）';
  if (selected.length > 1) label = `保留已有来源（${selected.length} 个）`;
  else if (source) label = `${source.module_name} / ${source.conn_name}（已有绑定）`;
  choices.push({ value: 'existing', label, disabled: true });
  return { choices: [...choices, ...sources], value: 'existing' };
}

export const AGC_MEMBER_DIRECTION_BLOCKS = [
  ['increase_block_input', '禁止增出力遥信（可选）', '禁止增出力'],
  ['decrease_block_input', '禁止减出力遥信（可选）', '禁止减出力'],
] as const;
export const AGC_MEMBER_BOOLEAN_INPUTS = [
  ...AGC_MEMBER_DIRECTION_BLOCKS,
  ['maintenance_status', '检修状态点（可选）', '检修状态'],
] as const;
export type AgcBooleanInput = typeof AGC_MEMBER_BOOLEAN_INPUTS[number][0];
type AgcDirectionBlockInput = typeof AGC_MEMBER_DIRECTION_BLOCKS[number][0];
export type AgcMemberPointKind = 'p_meas' | 'p_set' | 'base_tag' | 'communication_state' | AgcBooleanInput;
export type AgcMemberEndpoints = Partial<Record<AgcMemberPointKind, DcEndpoint[]>>;

const memberSignalTags = (member?: AgcMemberConfig) => [
  member?.p_meas?.tag, member?.p_set?.signal?.tag, member?.p_set?.base_tag, member?.communication_state?.tag,
  ...AGC_MEMBER_BOOLEAN_INPUTS.map(([kind]) => member?.[kind]?.tag),
];

/** 成员只使用协议点表已经换算好的工程量，未换点的历史参数保持原样。 */
export function buildAgcMemberSignals(options: {
  memberName: string;
  existingMembers: AgcMemberConfig[];
  originalMember?: AgcMemberConfig;
  groupTags?: string[];
  communicationEnabled?: boolean;
  directionBlocksEnabled?: Partial<Record<AgcDirectionBlockInput, boolean>>;
  maintenanceEnabled?: boolean;
  changedSignals: { p_meas: boolean; p_set: boolean; base_tag?: boolean; communication_state?: boolean } & Partial<Record<AgcBooleanInput, boolean>>;
}): { p_meas: AgcSignalSpec; p_set: AgcValueSpec; communication_state: AgcSignalSpec | null } & Record<AgcBooleanInput, AgcSignalSpec | null> {
  const occupied = new Set(options.groupTags?.map((tag) => tag.trim()) ?? []);
  for (const member of options.existingMembers) {
    for (const tag of memberSignalTags(member)) {
      if (tag?.trim()) occupied.add(tag.trim());
    }
  }
  const name = options.memberName.trim().replace(/[\\/:\s]+/g, '_') || '成员';
  const tagFor = (original: string | undefined, suffix: string) => {
    if (original?.trim()) {
      occupied.add(original.trim());
      return original.trim();
    }
    const base = `${name}_${suffix}`;
    let tag = base;
    let index = 2;
    while (occupied.has(tag)) tag = `${base}_${index++}`;
    occupied.add(tag);
    return tag;
  };
  const signalFor = (original: AgcSignalSpec | null | undefined, changed: boolean, suffix: string): AgcSignalSpec => {
    const tag = tagFor(original?.tag, suffix);
    if (original && !changed) return { ...original, tag };
    return { tag, unit: 'kW', scale: 1, offset: 0, scale_decimal: '1', offset_decimal: '0' };
  };
  // 先保留原有标签，防止为缺失信号生成的名称占用另一个历史信号。
  for (const tag of memberSignalTags(options.originalMember)) {
    if (tag?.trim()) occupied.add(tag.trim());
  }
  const originalSet = options.originalMember?.p_set;
  const preserveBaseConversion = originalSet?.mode === 2 && originalSet.delta_base === 3
    && Boolean(originalSet.base_tag?.trim()) && !options.changedSignals.base_tag;
  const resetSetConversion = Boolean(options.changedSignals.base_tag)
    || (options.changedSignals.p_set && !preserveBaseConversion);
  const p_set: AgcValueSpec = {
    // 换算参数用于 BASE_TAG 输入；仅换设定输出时保留旧基准换算，换新 kW 基准时恢复恒等换算。
    signal: signalFor(originalSet?.signal, resetSetConversion, '有功功率设定'),
    mode: originalSet?.mode ?? 1,
    delta_base: originalSet?.delta_base ?? 0,
    base_tag: originalSet?.base_tag ?? '',
  };
  if (p_set.mode === 2 && p_set.delta_base === 3) {
    p_set.base_tag = tagFor(p_set.base_tag, '有功增量基准');
  }
  const rawInput = (original: AgcSignalSpec | null | undefined, suffix: string, enabled?: boolean) => (enabled ?? Boolean(original?.tag)) ? {
    tag: tagFor(original?.tag, suffix),
    unit: '', scale: 1, offset: 0, scale_decimal: '1', offset_decimal: '0',
  } : null;
  const booleanInput = (kind: AgcBooleanInput, label: string) => {
    const original = options.originalMember?.[kind];
    const enabled = kind === 'maintenance_status' ? options.maintenanceEnabled : options.directionBlocksEnabled?.[kind];
    if (!(enabled ?? Boolean(original?.tag))) return null;
    // 新建或换绑使用新的目标标签，避免读取到旧路由保留在 DataCenter 的最后值。
    return options.changedSignals[kind]
      ? rawInput(null, `${label}_${crypto.randomUUID()}`, true)
      : rawInput(original, label, true);
  };
  return {
    communication_state: rawInput(options.originalMember?.communication_state, '通信状态', options.communicationEnabled),
    increase_block_input: booleanInput('increase_block_input', '禁止增出力'),
    decrease_block_input: booleanInput('decrease_block_input', '禁止减出力'),
    maintenance_status: booleanInput('maintenance_status', '检修状态'),
    p_meas: signalFor(options.originalMember?.p_meas, options.changedSignals.p_meas, '有功功率测量'),
    p_set,
  };
}

/** 记录成员的全部本地路由字段，删除成员后仍可用这些字段清理旧映射。 */
export function collectAgcMemberMappingFields(members: AgcMemberConfig[]): ControlMappingField[] {
  const fields: ControlMappingField[] = [];
  for (const member of members) {
    if (member.p_meas?.tag) fields.push({ label: `${member.member_name} 有功测量`, tag: member.p_meas.tag, direction: 'input' });
    if (member.communication_state?.tag) fields.push({ label: `${member.member_name} 通信状态`, tag: member.communication_state.tag, direction: 'input' });
    if (!member.controllable) continue;
    for (const [kind, , label] of AGC_MEMBER_BOOLEAN_INPUTS) {
      const tag = member[kind]?.tag;
      if (tag) fields.push({ label: `${member.member_name} ${label}`, tag, direction: 'input' });
    }
    if (member.p_set?.signal?.tag) fields.push({ label: `${member.member_name} 有功设定`, tag: member.p_set.signal.tag, direction: 'output' });
    if (member.p_set?.mode === 2 && member.p_set.delta_base === 3 && member.p_set.base_tag) {
      fields.push({ label: `${member.member_name} 增量基准`, tag: member.p_set.base_tag, direction: 'input' });
    }
  }
  return fields;
}

/** 只替换明确选择的绑定；关闭控制或增量基准时解除对应旧路由。 */
export function buildAgcMemberBindingEdits(options: {
  member: AgcMemberConfig;
  originalMember?: AgcMemberConfig;
  selected: AgcMemberEndpoints;
}): Record<string, DcEndpoint[]> {
  const edits: Record<string, DcEndpoint[]> = {};
  const nextFields = collectAgcMemberMappingFields([options.member]);
  const nextKeys = new Set(nextFields.map(controlMappingFieldKey));
  for (const field of collectAgcMemberMappingFields(options.originalMember ? [options.originalMember] : [])) {
    const key = controlMappingFieldKey(field);
    if (!nextKeys.has(key)) edits[key] = [];
  }
  const put = (kind: AgcMemberPointKind, tag: string | null | undefined, direction: 'input' | 'output') => {
    const endpoints = options.selected[kind];
    if (!tag || endpoints === undefined) return;
    edits[controlMappingFieldKey({ label: '', tag, direction })] = endpoints.map((endpoint) => ({ ...endpoint }));
  };
  put('p_meas', options.member.p_meas?.tag, 'input');
  put('communication_state', options.member.communication_state?.tag, 'input');
  if (options.member.controllable) {
    for (const [kind] of AGC_MEMBER_BOOLEAN_INPUTS) put(kind, options.member[kind]?.tag, 'input');
    put('p_set', options.member.p_set?.signal?.tag, 'output');
    if (options.member.p_set?.mode === 2 && options.member.p_set.delta_base === 3) {
      put('base_tag', options.member.p_set.base_tag, 'input');
    }
  }
  return edits;
}
