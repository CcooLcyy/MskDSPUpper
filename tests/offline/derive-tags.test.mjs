import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGC_DEFAULT_POINT_TAGS,
  AVC_DEFAULT_POINT_TAGS,
  IEC104_DEFAULT_TIME_SYNC_TAG,
  agcMemberCommandEchoTags,
  deriveCalcItemTags,
  deriveConnTags,
} from '../../src/offline/workspace/derive-tags.ts';

// IEC104 必须连带注册对时标签，否则主站对时会缺少订阅标签。
test('iec104 tags include the default time sync tag', () => {
  const tags = deriveConnTags({ module: 'IEC104', points: [{ tag: 'A' }, { tag: 'B' }] });

  assert.deepEqual(tags, ['A', 'B', IEC104_DEFAULT_TIME_SYNC_TAG]);
});

// 点表里已声明对时标签时不得重复注册。
test('iec104 does not duplicate a declared time sync tag', () => {
  const tags = deriveConnTags({ module: 'IEC104', points: [{ tag: IEC104_DEFAULT_TIME_SYNC_TAG }] });

  assert.deepEqual(tags, [IEC104_DEFAULT_TIME_SYNC_TAG]);
});

// 配置覆盖对时标签名时必须使用配置值。
test('iec104 honours a configured time sync tag', () => {
  const tags = deriveConnTags({ module: 'IEC104', points: [{ tag: 'A' }], timeSyncTag: 'sync/pulse' });

  assert.deepEqual(tags, ['A', 'sync/pulse']);
});

// Modbus 点表标签必须全量注册，RTU 同时注册独立通信心跳系统点。
test('modbus tags include every point tag', () => {
  assert.deepEqual(
    deriveConnTags({ module: 'ModbusRTU', points: [{ tag: 'B' }, { tag: 'A' }, { tag: 'A' }] }),
    ['A', 'B', '__communication_state'],
  );
  assert.deepEqual(deriveConnTags({ module: 'ModbusTCP', points: [{ tag: 'C' }] }), ['C']);
});

// DLT645 的标签是点表与块配置 items 的并集，且不做任何拼接。
test('dlt645 merges point tags and block item tags', () => {
  const tags = deriveConnTags({
    module: 'DLT645',
    points: [{ tag: 'B' }],
    blocks: [{ block_di: '00000000', block_data_len: 4, items: [{ tag: 'A' }, { tag: 'A' }] }],
  });

  assert.deepEqual(tags, ['A', 'B']);
});

// AGC 必须始终注册 8 个固定默认点。
test('agc always registers the eight fixed default points', () => {
  const tags = deriveConnTags({
    module: 'AGC',
    config: { group_name: 'g', p_cmd: null, members: [], outputs: null },
  });

  assert.deepEqual(tags, [...AGC_DEFAULT_POINT_TAGS].sort());
  assert.equal(AGC_DEFAULT_POINT_TAGS.length, 8);
});

// AGC 必须叠加配置中的字面标签，并在增量模式下叠加 base_tag。
test('agc adds configured tags and conditional base tags', () => {
  const tags = deriveConnTags({
    module: 'AGC',
    config: {
      group_name: 'g',
      p_cmd: { signal: { tag: 'p_cmd_tag' }, mode: 2, delta_base: 3, base_tag: 'p_cmd_base' },
      outputs: { p_total_meas: { tag: 'p_meas_total' }, p_total_target: null, p_total_error: null },
      members: [{
        member_name: '1#',
        p_meas: { tag: 'member_meas' },
        p_set: { signal: { tag: 'member_set' }, mode: 2, delta_base: 3, base_tag: 'member_base' },
      }],
    },
  });

  for (const tag of ['p_cmd_tag', 'p_cmd_base', 'p_meas_total', 'member_meas', 'member_set', 'member_base']) {
    assert.ok(tags.includes(tag), `AGC 标签应包含 ${tag}`);
  }
});

// 绝对值模式下不得把 base_tag 注册成标签。
test('agc ignores base_tag when the value mode is absolute', () => {
  const tags = deriveConnTags({
    module: 'AGC',
    config: {
      group_name: 'g',
      p_cmd: { signal: null, mode: 1, delta_base: 3, base_tag: 'unexpected' },
      members: [],
      outputs: null,
    },
  });

  assert.ok(!tags.includes('unexpected'));
});

const agcMember = (tag, controllable = true) => ({
  member_name: '现场名称', controllable, p_set: { signal: { tag }, mode: 1, delta_base: 0, base_tag: '' },
});

test('AGC 单机命令回显按原始设定标签派生，按成员下标返回且不改变原有业务标签', () => {
  const config = { members: [
    agcMember(' A/设定 '), agcMember('测量成员', false), agcMember('A/设定'),
    { controllable: true, p_set: null }, agcMember(''), agcMember('输出 B'),
  ] };
  const original = structuredClone(config);
  const echoes = agcMemberCommandEchoTags(config);
  assert.deepEqual(echoes, ['AGC单机命令回显/ A/设定 ', '', 'AGC单机命令回显/A/设定', '', '', 'AGC单机命令回显/输出 B']);
  assert.deepEqual(deriveConnTags({ module: 'AGC', config }), [
    ...AGC_DEFAULT_POINT_TAGS, ' A/设定 ', 'A/设定', '输出 B', '测量成员', ...echoes.filter(Boolean),
  ].sort());
  assert.deepEqual(config, original);
});

test('AGC 全组重复的设定标签不生成回显，其他成员继续独立派生', () => {
  const config = { members: [agcMember('A'), agcMember('B', false), agcMember('A'), agcMember('B'), agcMember('C')] };
  assert.deepEqual(agcMemberCommandEchoTags(config), ['', '', '', '', 'AGC单机命令回显/C']);
  assert.deepEqual(deriveConnTags({ module: 'AGC', config }), [
    ...AGC_DEFAULT_POINT_TAGS, 'A', 'B', 'C', 'AGC单机命令回显/C',
  ].sort());
});

test('AGC 回显避免占用组和成员的业务标签，未启用的基准标签只参与冲突判断', () => {
  const echo = 'AGC单机命令回显/A';
  const signal = { tag: echo };
  const groupConflicts = [{ p_cmd: { signal } }, { p_cmd: { signal: { tag: '总控' }, base_tag: echo } },
    ...['p_total_meas', 'p_total_target', 'p_total_error'].map(field => ({ outputs: { [field]: signal } }))];
  for (const conflict of groupConflicts) {
    assert.deepEqual(agcMemberCommandEchoTags({ ...conflict, members: [agcMember('A')] }), ['']);
  }
  for (const field of ['p_meas', 'communication_state', 'increase_block_input', 'decrease_block_input', 'maintenance_status']) {
    const config = { members: [agcMember('A'), { ...agcMember('B'), [field]: signal }] };
    assert.deepEqual(agcMemberCommandEchoTags(config), ['', 'AGC单机命令回显/B'], field);
    assert.equal(deriveConnTags({ module: 'AGC', config }).filter(tag => tag === echo).length, 1);
  }
  const member = agcMember('B');
  member.p_set.base_tag = echo;
  const config = { members: [agcMember('A'), member] };
  assert.deepEqual(agcMemberCommandEchoTags(config), ['', 'AGC单机命令回显/B']);
  assert.ok(!deriveConnTags({ module: 'AGC', config }).includes(echo));
  assert.deepEqual(agcMemberCommandEchoTags({ members: [agcMember('A'), agcMember(echo)] }), [
    '', 'AGC单机命令回显/' + echo,
  ]);
});

// AVC 默认点须包含两路可选转发的闭锁输出。
test('avc always registers the fourteen fixed default points', () => {
  const tags = deriveConnTags({
    module: 'AVC',
    config: { group_name: 'g', members: [] },
  });

  assert.deepEqual(tags, [...AVC_DEFAULT_POINT_TAGS].sort());
  assert.equal(tags.length, 14);
  assert.ok(tags.includes('AVC增闭锁'));
  assert.ok(tags.includes('AVC减闭锁'));
});

// AVC 必须叠加电压量测、命令分支与成员标签。
test('avc adds configured tags for measurement command and members', () => {
  const tags = deriveConnTags({
    module: 'AVC',
    config: {
      group_name: 'g',
      voltage_meas: { tag: 'voltage_meas_tag' },
      voltage_cmd: { tag: 'voltage_cmd_tag' },
      q_total_cmd: { signal: { tag: 'q_total_tag' }, mode: 2, delta_base: 3, base_tag: 'q_total_base' },
      members: [{
        member_name: '1#',
        q_meas: { tag: 'member_q_meas' },
        q_set: { signal: { tag: 'member_q_set' }, mode: 1, delta_base: 0, base_tag: '' },
      }],
    },
  });

  for (const tag of ['voltage_meas_tag', 'voltage_cmd_tag', 'q_total_tag', 'q_total_base', 'member_q_meas', 'member_q_set']) {
    assert.ok(tags.includes(tag), `AVC 标签应包含 ${tag}`);
  }
});

// Calc 聚合项必须按 1-based 编号派生 input_N 与 result。
test('calc aggregate items derive numbered inputs and a result tag', () => {
  const tags = deriveCalcItemTags({
    item_name: 'item',
    operator_kind: 9,
    operands: [{}, {}, {}],
    left_operand: null,
    right_operand: null,
  });

  assert.deepEqual(tags, ['item/input_1', 'item/input_2', 'item/input_3', 'item/result']);
});

// 多输入逻辑与表达式使用编号槽位，旧二元逻辑标签不变。
test('calc logical lists and expressions derive numbered inputs', () => {
  for (const operator_kind of [6, 7, 8, 11]) {
    assert.deepEqual(deriveCalcItemTags({ item_name: 'item', operator_kind, operands: [{}, {}, {}], left_operand: null, right_operand: null }),
      ['item/input_1', 'item/input_2', 'item/input_3', 'item/result']);
  }
  assert.deepEqual(deriveCalcItemTags({ item_name: 'item', operator_kind: 6, operands: [], left_operand: {}, right_operand: {} }),
    ['item/left_input', 'item/result', 'item/right_input']);
});

// Calc 非聚合项（含 NOT）必须派生 left_input 与 right_input。
test('calc non aggregate items derive left and right input tags', () => {
  assert.deepEqual(
    deriveCalcItemTags({
      item_name: 'item',
      operator_kind: 5,
      operands: [],
      left_operand: {},
      right_operand: null,
    }),
    ['item/left_input', 'item/result', 'item/right_input'],
  );
});

// Calc 分组本身没有分组级标签，只由计算项派生。
test('calc group without items yields no tags', () => {
  assert.deepEqual(deriveConnTags({ module: 'Calc', config: { group_name: 'g', items: [] } }), []);
});

// DeviceInfo 与 BoardIO 的固定标签必须与模块硬编码注册保持一致。
test('device info and board io expose fixed tags', () => {
  assert.deepEqual(deriveConnTags({ module: 'DeviceInfo' }), ['cpu.usage_percent', 'memory.usage_percent']);
  assert.deepEqual(deriveConnTags({ module: 'BoardIO', connName: 'board-di' }), ['DI1', 'DI2', 'DI3', 'DI4']);
  assert.deepEqual(deriveConnTags({ module: 'BoardIO', connName: 'board-do' }), ['DO1', 'DO2']);
});

// 未支持的模块必须显式报错，避免静默生成错误的标签注册表。
test('unsupported module raises a chinese error', () => {
  assert.throws(
    () => deriveConnTags({ module: 'IEC61850' }),
    /离线工作区暂不支持派生该模块的标签/,
  );
});
