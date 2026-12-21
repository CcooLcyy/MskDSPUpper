import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDefaultModbusPoint } from '../../src/pages/ModbusRTU/modbus-form-rules.ts';
import { createModbusEngineeringFields } from '../../src/pages/ModbusRTU/modbus-decimal.ts';
import { createTemplateFromPoints } from '../../src/features/modbus-templates/model.ts';
import { createApplication } from '../../src/features/modbus-templates/bindings.ts';
import {
  canRetryWrite, isWritePoint, prepareWriteTarget, previewWrite, sendWrites, writeParameterText, writeSelectionError,
} from '../../src/pages/ModbusRTU/write-point.ts';

const fields = (scale, offset = '0') => createModbusEngineeringFields({ scale, offset, deadband: '0' });
const point = { ...createDefaultModbusPoint(1), tag: '加载速率', address: 20, function: 4, ...fields('0.1') };
function context(id = 1, port = 'RS485-1') {
  const conn_name = 'NB' + id;
  return {
    runtime_generation: '12345678901234567',
    link: { conn_id: id, state: 2, config: { conn_name, device_id: id, transport_type: 2, serial_port: port, address_base: 1 } },
    table: { conn_name, points: [{ ...point }], revision: '9007199254740993' },
  };
}
function target(id, port) {
  const item = context(id, port);
  return prepareWriteTarget(item.link, point, item);
}
const options = { current: () => true, stopped: () => false, report: () => {} };

// 下位机只接收工程量，原始值供确认页预览，不能重复进行反算。
test('加载速率 100% 预览为 1000，发送保留工程量与原始点表快照', async () => {
  const preview = previewWrite(point, '1e2');
  assert.deepEqual(preview, { value: '100', raw: '1000', display: '100', rounded: false });
  const selected = target(11);
  const calls = [];
  await sendWrites([selected], preview.value, { ...options, send: async input => {
    calls.push(input);
    return { status: 'accepted' };
  } });
  assert.deepEqual(calls, [{ ...selected.input, engineering_value: '100' }]);
  assert.equal(calls[0].expected_revision, '9007199254740993');
  assert.equal(calls[0].runtime_generation, '12345678901234567');
  assert.equal(calls[0].point.address, 20);
});

// 验证先检查原始范围再取整，兼容负倍率、偏移、零倍率和整数边界。
test('写入预览与 Decimal20 反算和有符号半数舍入一致', () => {
  const signed = { ...point, data_type: 4, ...fields('-2', '1') };
  assert.deepEqual(writeParameterText({ ...point, ...fields('1e-3', '-1e-20') }),
    { scale: '0.001', offset: '-0.00000000000000000001' });
  assert.equal(writeParameterText({ ...point, ...fields('0') }).scale, '1');
  assert.deepEqual(previewWrite(signed, '4'), { value: '4', raw: '-2', display: '5', rounded: true });
  assert.equal(previewWrite(point, '.05').raw, '1');
  assert.equal(previewWrite({ ...point, ...fields('0') }, '65535').raw, '65535');
  assert.equal(previewWrite({ ...point, ...fields('1e-20') }, '10e-21').raw, '1');
  assert.equal(previewWrite({ ...point, function: 5, data_type: 5, reg_count: 2, ...fields('1') }, '-2147483648').raw, '-2147483648');
  assert.equal(previewWrite({ ...point, function: 5, data_type: 3, reg_count: 2, ...fields('1') }, '4294967295').raw, '4294967295');
  for (const value of ['-0.01', '6553.51', '1e-21', '1.000000000000000000001', '', '1e', '1,0', ' 2', 'NaN']) {
    assert.throws(() => previewWrite(point, value));
  }
});

// 布尔不能默认置位或复位，线圈和寄存器显示各自的编码。
test('FC05 和 FC06 布尔值需要明确选择，读点与非法组合不可写', () => {
  const coil = { ...point, function: 6, data_type: 1 };
  assert.equal(previewWrite(coil, 'true').raw, '0xFF00');
  assert.equal(previewWrite(coil, 'false').raw, '0x0000');
  assert.equal(previewWrite({ ...coil, function: 4 }, 'true').raw, '1');
  for (const input of ['', '1', '0']) assert.throws(() => previewWrite(coil, input));
  for (const fn of [0, 1, 2, 3]) {
    assert.equal(isWritePoint({ ...point, function: fn }), false);
    assert.throws(() => previewWrite({ ...point, function: fn }, '1'));
  }
  assert.throws(() => previewWrite({ ...point, data_type: 3 }, '1'));
});

// 同名点、同名连接、同名设备都不可替代原确认的端点。
test('批量匹配核对设备、运行状态、从站、基址和写点定义', () => {
  const reference = target(1);
  const expected = context(2).link;
  for (const address of [0, 248]) {
    const bad = context(2);
    bad.link.config.device_id = address;
    assert.throws(() => prepareWriteTarget(bad.link, point, bad, reference), /从站地址/);
  }
  for (const change of [
    c => c.runtime_generation = '9', c => c.link.state = 1, c => c.link.conn_id++,
    c => c.link.config.device_id++, c => c.link.config.serial_port = '另一个串口',
    c => c.table.conn_name = '其他', c => c.table.points.push(point), c => c.table.points.length = 0,
    c => c.table.points[0].address++, c => c.table.points[0].function = 2, c => c.table.points[0].data_type = 4,
    c => c.table.points[0].scale_decimal = '0.10000000000000000001', c => c.table.points[0].byte_order = 2,
  ]) {
    const other = context(2);
    change(other);
    assert.throws(() => prepareWriteTarget(expected, point, other, reference));
  }
  const oneBased = context(2);
  oneBased.link.config.address_base = 2;
  assert.throws(() => prepareWriteTarget(oneBased.link, point, oneBased, reference));
  const legacy = context(2);
  legacy.table.points[0].scale_decimal = '';
  delete legacy.table.revision;
  const input = prepareWriteTarget(expected, point, legacy, reference).input;
  assert.equal(input.point.scale_decimal, '');
  assert.equal(input.expected_revision, '0');
});

// 复用真实模板映射格式，不能将不同单位或不同来源混在同一批命令中。
test('单位来自应用基线，批量匹配拒绝同名不同单位或模板', () => {
  const template = createTemplateFromPoints({ id: 'fixture', name: '逆变器', addressBase: 1, points: [point] });
  const from = (id, unit, templateId, reference) => {
    template.points[0].unit = unit;
    const { application } = createApplication({
      platformId: 'test', templateId, revision: '5', template, addressBase: 1, prefix: '',
      selectedIds: [template.points[0].id], existingPoints: [], applicationId: 'test-' + id,
    });
    const item = context(id);
    item.table.template_bindings_json = JSON.stringify({ schema_version: 1, applications: [application] });
    return prepareWriteTarget(item.link, point, item, reference);
  };
  const first = from(1, '%', 'A');
  assert.equal(first.unit, '%');
  assert.equal(from(2, '%', 'A', first).unit, '%');
  assert.throws(() => from(2, 'kW', 'A', first));
  assert.throws(() => from(2, '%', 'B', first));
});

// 不同串口可以独立写，同一串口不得让后续命令抢在前一条回执之前。
test('同口串行，异口并发，超时结果不混入可重试的失败项', async () => {
  const sent = [];
  const results = new Map();
  const gate = Promise.withResolvers();
  const job = sendWrites([target(1), target(2), target(3, 'RS485-2')], '100', {
    ...options, report: (id, result) => results.set(id, result),
    send: async input => {
      sent.push(input.conn_id);
      if (input.conn_id === 1) await gate.promise;
      if (input.conn_id === 2) throw Error('超时');
      return { status: input.conn_id === 1 ? 'accepted' : 'rejected' };
    },
  });
  assert.deepEqual(sent, [1, 3]);
  gate.resolve();
  await job;
  assert.deepEqual(sent, [1, 3, 2]);
  assert.equal(results.get(2).status, 'unknown');
  assert.deepEqual([...results.keys()].filter(id => canRetryWrite(results.get(id))), [3]);
});

// 明确停止或切换目标，都不再向后续从站下发。重复从站须在第一笔写入前发现。
test('停止后续下发、设备切换、重复从站均不会多写', async () => {
  const duplicate = target(2);
  duplicate.input.expected_config.device_id = 1;
  assert.match(writeSelectionError([target(1), duplicate]), /RS485-1.*地址 1 重复/);
  assert.equal(writeSelectionError([target(1, 'RS485-2'), duplicate]), '');
  for (const stop of ['stopped', 'current']) {
    const sent = [];
    const results = new Map();
    const run = {
      ...options, [stop]: () => stop === 'current' ? !sent.length : !!sent.length,
      report: (id, result) => results.set(id, result),
      send: async input => { sent.push(input.conn_id); return { status: 'accepted' }; },
    };
    await assert.rejects(sendWrites([target(1), target(1)], '1', run), /重复/);
    assert.deepEqual(sent, []);
    await sendWrites([target(1), target(2)], '1', run);
    assert.deepEqual(sent, [1]);
    assert.equal(results.get(1).status, stop === 'current' ? 'unknown' : 'accepted');
    assert.equal(results.get(2).status, 'not_sent');
    assert.equal(canRetryWrite(results.get(2)), true);
  }
});
