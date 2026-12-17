import assert from 'node:assert/strict';
import test from 'node:test';

import {
  describeSetpoint,
  isGroupTuning,
  getSetpointBlockReason,
  getSetpointReadings,
  getSetpointReceipt,
  getSetpointTarget,
  runSetpointOperation,
  setpointSessionKey,
} from '../../src/utils/agvc-setpoint.ts';
import { mergeControlRuntimeUpdates } from '../../src/utils/control-runtime-values.ts';

const signal = { tag: '调节', unit: 'kW', scale: 1, offset: -1, scale_decimal: '1.00000000000000000001', offset_decimal: '-1.00000000000000000000' };
const power = { signal, mode: 1, delta_base: 3, base_tag: '未使用' };
const group = config => ({
  conn_id: 12, state: 2, function_enabled: true, remote_enabled: true,
  config: { group_name: '一组', control_mode: 0, ...config },
  default_points: Array.from({ length: 14 }, (_, index) => ({ kind: index + 1, tag: '点' + (index + 1) })),
});
const agc = group({ p_cmd: power, outputs: { p_total_target: { tag: '有功目标' }, p_total_meas: { tag: '有功实测' } } });
const voltage = group({ voltage_cmd: { tag: '电压', unit: '', scale: 0.1, offset: 0 }, voltage_meas: { unit: 'V' }, control_mode: 2 });
const target = getSetpointTarget(agc);
const receipt = {
  status: 'accepted', requested_value_decimal: '10.00', accepted_value_decimal: '9.99',
  lower_limit_decimal: '-10', upper_limit_decimal: '10',
};
const point = (tag, value, overrides) => ({
  conn_id: 12, tag, ts_ms: 99500, quality: 1, sequence: 1,
  value: { type: typeof value === 'boolean' ? 'Bool' : 'Decimal', value }, ...overrides,
});
const readings = (config, points, offline = false) => Object.fromEntries(
  getSetpointReadings(config, mergeControlRuntimeUpdates([], points), 100000, 1000, offline).map(item => [item.label, item]),
);

// 从保存的总控命令生成请求，不能误用输出点或把十进制换算字段截为双精度。
test('AGC 绝对值保留原始换算与兼容控制模式，清空不生效的增量参数', () => {
  assert.deepEqual(target, {
    module_name: 'AGC', group_name: '一组', conn_id: 12, tag: '调节', kind: 'active_power',
    delta: false, delta_base: 0, base_tag: '', unit: 'kW', scale_decimal: signal.scale_decimal,
    offset_decimal: signal.offset_decimal, control_mode: 0,
  });
  assert.equal(describeSetpoint(target, agc).mode, '绝对值');
  assert.equal(getSetpointTarget(group({ p_cmd: { ...power, mode: 0 } })).delta, false);
});

// 功率命令实际按 kW / kvar 解释，历史异常单位保留在请求中但不能修改输入和回显的量纲。
test('历史功率单位与实际调节量纲不符时提示，并保留原始单位用于配置校验', () => {
  for (const [field, configured, unit] of [['p_cmd', 'MW', 'kW'], ['q_total_cmd', 'Mvar', 'kvar']]) {
    const config = group({ [field]: { ...power, signal: { ...signal, unit: configured } } });
    const command = getSetpointTarget(config);
    const display = describeSetpoint(command, config);
    assert.equal(command.unit, configured);
    assert.equal(command.delta, false);
    assert.equal(display.unit, unit);
    assert.ok(display.unitNotice.includes(configured));
    assert.ok(display.unitNotice.includes(unit));
    assert.equal(readings(config, [point('点5', '1.1')])['指令回显'].value, '1.1 ' + unit);
  }
  assert.equal(describeSetpoint(target, agc).unitNotice, '');
});

// 总无功与总有功采用组命令自己的基准，只有指定点基准才传点名。
test('AGC 与 AVC 增量保留四种基准及单位，未配置或有歧义的命令不能下发', () => {
  for (const field of ['p_cmd', 'q_total_cmd']) {
    for (const [delta_base, expected] of [/当前实测.*默认/, /上一轮期望/, /当前实测/, /指定点.*基准值/].entries()) {
      const config = group({ [field]: { ...power, mode: 2, delta_base, base_tag: '基准值', signal: { ...signal, unit: field === 'p_cmd' ? 'kW' : 'kvar' } } });
      const command = getSetpointTarget(config);
      assert.equal(command.kind, field === 'p_cmd' ? 'active_power' : 'reactive_power');
      assert.equal(command.delta, true);
      assert.equal(command.delta_base, delta_base);
      assert.equal(command.base_tag, delta_base === 3 ? '基准值' : '');
      const mode = describeSetpoint(command, config).mode;
      assert.match(mode, expected);
      if (delta_base === 1 || delta_base === 3) assert.match(mode, /缺失时使用当前实测/);
    }
  }
  assert.equal(getSetpointTarget(group({ p_cmd: null })), null);
  assert.equal(getSetpointTarget(group({ q_total_cmd: power, voltage_cmd: signal })), null);
  assert.equal(getSetpointTarget(group({ p_cmd: { ...power, mode: 2, base_tag: '' } })), null);
  assert.equal(getSetpointTarget(group({ p_cmd: { ...power, mode: 7 } })), null);
});

// 目标电压使用自己的单位或主电压量测单位，反馈的功率始终以 kvar 计。
test('AVC 电压模式兼容旧换算字段，原始单位与展示单位分开', () => {
  const command = getSetpointTarget(voltage);
  assert.deepEqual(command, {
    module_name: 'AVC', group_name: '一组', conn_id: 12, tag: '电压', kind: 'voltage',
    delta: false, delta_base: 0, base_tag: '', unit: '', scale_decimal: '0.1', offset_decimal: '0', control_mode: 2,
  });
  assert.equal(describeSetpoint(command, voltage).unit, 'V');
  const result = getSetpointReceipt(command, receipt);
  assert.match(result.title, /已受理.*周期/);
  assert.deepEqual(result.values.map(item => item.value), ['10 kvar', '9.99 kvar', '-10 kvar', '10 kvar']);
});

// 没有受理时即使下位机返回计算值，也不能显示成已接受的功率。
test('拒绝和结果未知保留返回限值，隐藏未受理的计算值', () => {
  for (const status of ['rejected', 'unknown']) {
    const result = getSetpointReceipt(target, { ...receipt, status });
    assert.doesNotMatch(result.title, /已受理/);
    assert.deepEqual(result.values.map(item => item.value), ['10 kW', '-10 kW', '10 kW']);
  }
  assert.deepEqual(getSetpointReceipt(target, { ...receipt, status: 'unknown', requested_value_decimal: '', lower_limit_decimal: '', upper_limit_decimal: '' }).values, []);
});

// 设备、组和命令配置变化都要让旧的确认步骤失效，轮询到的同配置对象不影响输入。
test('确认会话绑定设备、组和已保存的命令语义', () => {
  const key = setpointSessionKey(agc, 8);
  assert.equal(setpointSessionKey(structuredClone(agc), 8), key);
  assert.notEqual(setpointSessionKey(agc, 9), key);
  assert.notEqual(setpointSessionKey({ ...agc, conn_id: 13 }, 8), key);
  for (const change of [{ group_name: '二组' }, { control_mode: 2 }, { p_cmd: { ...power, mode: 2 } },
    { p_cmd: { ...power, signal: { ...signal, scale_decimal: '1.1' } } }]) {
    assert.notEqual(setpointSessionKey({ ...agc, config: { ...agc.config, ...change } }, 8), key);
  }
});

// 每个禁止条件独立生效，闭锁只用于显示，避免拦截反向命令。
test('调节入口检查当前设备、控制组运行状态、远方、投入、自动调试及操作互斥', () => {
  const ready = { currentDevice: true, state: 2, remoteEnabled: true, functionEnabled: true, tuning: false, busy: false, offline: false };
  assert.equal(getSetpointBlockReason(ready), '');
  for (const change of [{ currentDevice: false }, { state: 1 }, { state: 3 }, { remoteEnabled: null }, { remoteEnabled: false },
    { functionEnabled: false }, { tuning: true }, { busy: true }, { offline: true }]) {
    assert.ok(getSetpointBlockReason({ ...ready, ...change }));
  }
});

// 只采用当前组运行中的自动调试状态，迟到的旧组状态不应阻挡新组。
test('自动调试门禁区分控制组与已结束的任务', () => {
  const status = { state: 2, group_name: '一组' };
  assert.equal(isGroupTuning('一组', status), true);
  assert.equal(isGroupTuning('二组', status), false);
  assert.equal(isGroupTuning('一组', { ...status, state: 3 }), false);
  assert.equal(isGroupTuning('一组', null), false);
});

// 两组只读闭锁种类不同，不得将 AGC 成员输入、AVC 无功偏差或电压偏差当成组闭锁。
test('调节弹窗使用实际源端目标、指令回显、实测、动态限值及增减闭锁', () => {
  const points = [point('点3', '0'), point('点4', '100'), point('点5', '232.05'), point('点6', '231.1'),
    point('点7', '11'), point('点8', '-4.5'), point('点9', true), point('点10', false),
    point('点13', false), point('点14', true), point('有功目标', '20.05'), point('有功实测', '12')];
  const p = readings(agc, points);
  assert.equal(p['总有功目标'].value, '20.05 kW');
  assert.equal(p['总有功实测'].value, '12 kW');
  assert.equal(p['可调下限'].value, '0 kW');
  assert.equal(p['增闭锁'].value, '闭锁');
  assert.equal(p['减闭锁'].value, '未闭锁');
  const v = readings(voltage, points);
  assert.equal(v['目标电压回显'].value, '232.05 V');
  assert.equal(v['当前电压'].value, '231.1 V');
  assert.equal(v['总无功实测'].value, '-4.5 kvar');
  assert.equal(v['可调上限'].value, '100 kvar');
  assert.equal(v['增闭锁'].value, '未闭锁');
  assert.equal(v['减闭锁'].value, '闭锁');
});

// 状态缺失、过期、来源错误或品质异常时不能将闭锁展示为正常。
test('闭锁异常显示未知，实测缓存标注异常原因', () => {
  for (const overrides of [{ quality: 3 }, { quality_flags: 128 }, { ts_ms: 90000 }, { conn_id: 9 }, { value: { type: 'Int', value: 1 } }]) {
    assert.equal(readings(agc, [point('点9', false, overrides)])['增闭锁'].value, '未知');
  }
  assert.equal(readings(agc, [])['减闭锁'].value, '未知');
  assert.equal(readings(agc, [point('点9', true)], true)['增闭锁'].value, '未知');
  assert.match(readings(agc, [point('有功实测', '42', { ts_ms: 90000 })])['总有功实测'].state, /陈旧/);
  assert.match(readings(agc, [point('有功实测', '42', { quality_flags: 1 })])['总有功实测'].state, /质量/);
  assert.equal(readings(agc, [])['总有功目标'].value, '—');
});

// 只允许已确认且当前有效的操作进入执行器，传输途中拒绝重入，未知结果不重发。
test('下发锁覆盖整个请求，保留原始小数且不会重试未知结果', async () => {
  let busy = false;
  let current = true;
  const calls = [];
  const operation = {
    deviceRevision: 2,
    begin: () => busy ? false : (busy = true),
    end: () => { busy = false; },
    isCurrent: () => current,
    execute: async input => { calls.push(input); return { ...receipt, status: 'unknown' }; },
  };
  const first = runSetpointOperation(target, '-0.10000000000000000001', operation);
  assert.equal(busy, true);
  await assert.rejects(runSetpointOperation(target, '2', operation), /操作/);
  assert.equal((await first).status, 'unknown');
  assert.equal(busy, false);
  assert.deepEqual(calls, [{ ...target, engineering_value_decimal: '-0.10000000000000000001' }]);
  for (const invalid of ['', ' 5', 'NaN', '1e', '1,0']) {
    await assert.rejects(runSetpointOperation(target, invalid, operation), /工程量/);
  }
  current = false;
  await assert.rejects(runSetpointOperation(target, '2', operation), /变更/);
  assert.equal(calls.length, 1);
  current = true;
  for (const text of ['0', '1e-21']) {
    await runSetpointOperation(target, text, operation);
    assert.equal(calls.at(-1).engineering_value_decimal, text);
  }
  await assert.rejects(runSetpointOperation(target, '2', { ...operation, execute: async () => { throw new Error('请升级下位机'); } }), /升级/);
  assert.equal(busy, false);
});
