import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { buildAgcCommunicationSources, buildAgcMemberSignals, buildAgcMemberBindingEdits, collectAgcMemberMappingFields } from '../../src/utils/agc-member-bindings.ts';
import { memberCommunicationState } from '../../src/utils/agc-runtime-overview.ts';
import { normalizeAgcMemberDecimalFields } from '../../src/utils/agc-decimal.ts';
import { deriveConnTags } from '../../src/offline/workspace/derive-tags.ts';
import { mergeControlRuntimeUpdates } from '../../src/utils/control-runtime-values.ts';
import { controlEndpointKey, controlMappingFieldKey } from '../../src/utils/control-mapping-editor.ts';

const signal = (tag) => ({ tag, unit: '', scale: 1, offset: 0, scale_decimal: '1', offset_decimal: '0' });
const member = { member_name: '逆变器', controllable: true, capacity_kw: 100, weight: 1, min_kw: 0, max_kw: 100, p_meas: signal('p'), p_set: null, communication_state: signal('通信输入'), communication_timeout_ms: 30000 };
const point = (value, extra = {}) => ({ value: { type: 'Int', value }, quality: 1, ts_ms: 100000, ...extra });
const stateKey = controlMappingFieldKey({ direction: 'input', tag: '通信输入' });

// 验证同名连接按模块区分，只有系统状态点可选，切换测量点不会改绑通信来源。
test('通信状态来源优先展示测量连接并保留独立选择', () => {
  const rtu = { module_name: 'ModbusRTU', conn_name: '1', tag: '__communication_state' };
  const other = { ...rtu, module_name: 'OtherModule' };
  const measurement = { ...rtu, tag: '有功' };
  const otherMeasurement = { ...other, tag: '有功' };
  const points = [other, measurement, rtu].map(endpoint => ({ value: controlEndpointKey(endpoint), label: endpoint.tag, endpoint }));
  const created = buildAgcCommunicationSources(points, [measurement], [], false);
  assert.equal(created.value, created.choices[0].value);
  assert.equal(created.choices[0].label, '不关联');
  assert.deepEqual(created.choices.slice(1).map(({ label, endpoint }) => [label, endpoint]), [
    ['ModbusRTU / 1（有功测量点所属连接）', rtu],
    ['OtherModule / 1', other],
  ]);
  const edited = buildAgcCommunicationSources(points, [otherMeasurement], [rtu], true);
  assert.equal(edited.choices[1].endpoint, other);
  assert.equal(edited.value, controlEndpointKey(rtu));
});

// 验证无法用单个可选连接回显的历史绑定保留原配置，仍可主动解除。
test('通信状态来源保留多来源和当前未列出的历史配置', () => {
  const oldSource = { module_name: 'ModbusRTU', conn_name: '1', tag: '__communication_state' };
  const listed = { ...oldSource, conn_name: '2' };
  const points = [{ value: controlEndpointKey(listed), label: listed.tag, endpoint: listed }];
  for (const [selected, label] of [
    [[oldSource], 'ModbusRTU / 1（已有绑定）'],
    [[oldSource, listed], '保留已有来源（2 个）'],
    [[], '已配置（未绑定来源）'],
  ]) {
    const model = buildAgcCommunicationSources(points, [], selected, true);
    const current = model.choices.find(({ value }) => value === model.value);
    assert.equal(current.label, label);
    assert.equal(current.disabled, true);
    assert.equal(model.choices[0].label, '不关联');
    assert.equal(model.choices[2].endpoint, listed);
  }
});

// 验证通信输入使用独立内部标签、保持原绑定，并正确解除旧路由。
test('通信状态标签与绑定支持创建、保留、清除', () => {
  const created = buildAgcMemberSignals({ memberName: '逆变器', existingMembers: [], communicationEnabled: true, changedSignals: { p_meas: true, p_set: true, communication_state: true } });
  assert.equal(created.communication_state.unit, '');
  assert.equal(created.communication_state.scale_decimal, '1');
  assert.notEqual(created.communication_state.tag, '__communication_state');
  const preserved = buildAgcMemberSignals({ memberName: '改名', originalMember: member, existingMembers: [], changedSignals: { p_meas: false, p_set: false } });
  assert.deepEqual(preserved.communication_state, member.communication_state);
  const endpoint = { module_name: 'ModbusRTU', conn_name: '逆变器1', tag: '__communication_state' };
  assert.deepEqual(buildAgcMemberBindingEdits({ member, selected: { communication_state: [endpoint] } })[stateKey], [endpoint]);
  const cleared = { ...member, communication_state: null, communication_timeout_ms: 0 };
  assert.deepEqual(buildAgcMemberBindingEdits({ member: cleared, originalMember: member, selected: { communication_state: [] } })[stateKey], []);
  assert.ok(collectAgcMemberMappingFields([member]).some(field => field.tag === '通信输入' && field.direction === 'input'));
});

// 验证离线注册与成员归一化不会丢失通信状态配置，旧配置继续不关联。
test('通信状态配置通过离线标签与归一化保留', () => {
  const normalized = normalizeAgcMemberDecimalFields(member);
  assert.deepEqual(normalized.communication_state, member.communication_state);
  assert.equal(normalized.communication_timeout_ms, 30000);
  assert.ok(deriveConnTags({ module: 'AGC', config: { members: [member] } }).includes('通信输入'));
  assert.equal(memberCommunicationState({ controllable: true }, undefined, 101000, false).label, '未关联');
});

// 量测有效期独立于通信绑定；旧配置以及仅测量成员均关闭该检查。
test('有功量测有效期经成员归一化保留', () => {
  const configured = { ...member, communication_state: null, measurement_validity_ms: 10000 };
  assert.equal(normalizeAgcMemberDecimalFields(configured).measurement_validity_ms, 10000);
  assert.equal(normalizeAgcMemberDecimalFields(member).measurement_validity_ms, 0);
  assert.equal(normalizeAgcMemberDecimalFields({ ...configured, controllable: false }).measurement_validity_ms, 0);
});

// 验证仅新鲜且质量有效的状态值 1 允许参与，异常、停止、缺失和超时均明确退出。
test('通信状态显示不将缓存正常或未知状态判为可参与', () => {
  for (const [value, label] of [[0, '未知'], [1, '通信正常'], [2, '通信异常'], [3, '已停止'], [4, '状态值无效']]) {
    const state = memberCommunicationState(member, point(value), 101000, false);
    assert.equal(state.label, label);
    assert.equal(state.eligible, value === 1);
  }
  assert.equal(memberCommunicationState(member, undefined, 101000, false).eligible, false);
  assert.equal(memberCommunicationState(member, point(1, { quality_flags: 128 }), 101000, false).label, '质量异常');
  assert.equal(memberCommunicationState(member, point(1, { quality_flags: 0 }), 101000, false).eligible, true);
  assert.equal(memberCommunicationState(member, point(1, { quality: 2 }), 101000, false).label, '质量异常');
  assert.equal(memberCommunicationState(member, point(1), 130001, false).label, '心跳超时');
  assert.equal(memberCommunicationState(member, point(1), 99000, false).eligible, false);
  assert.equal(memberCommunicationState(member, point(1), 101000, true).label, '查询异常');
  assert.equal(memberCommunicationState({ ...member, controllable: false }, point(1), 101000, false).eligible, false);
  assert.equal(memberCommunicationState(member, point('1.1'), 101000, false).eligible, false);
});


// 验证源端快照转换为监视缓存时仍保留品质位，避免转换过程误判正常。
test('通信状态监视快照保留品质位', () => {
  const updates = mergeControlRuntimeUpdates([], [{ conn_id: 1, tag: '通信输入', ...point(1, { quality_flags: 16 }) }]);
  assert.equal(updates['通信输入'].quality_flags, 16);
  assert.equal(memberCommunicationState(member, updates['通信输入'], 101000, false).eligible, false);
});


// 验证浏览器开发适配器同样暴露系统状态标签和成员本地通信输入。
test('浏览器开发适配器提供通信状态标签', () => {
  const source = readFileSync(new URL('../../src/adapters/browser.ts', import.meta.url), 'utf8');
  const rtu = source.slice(source.indexOf('  const modbus = [...modbusLinks.values()]'), source.indexOf('  const modbusTcp = [...modbusTcpLinks.values()]'));
  assert.match(rtu, /__communication_state/);
  const agc = source.slice(source.indexOf('  const agc = [...agcGroups.values()]'), source.indexOf('  const avc = [...avcGroups.values()]'));
  assert.match(agc, /collectSignalTag\(member\.communication_state, tags\)/);
});
