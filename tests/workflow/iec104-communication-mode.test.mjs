import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseWorkspace, serializeWorkspace } from '../../src/offline/workspace/serialize.ts';
import { createEmptyWorkspace } from '../../src/offline/workspace/types.ts';
import { checkIec104ImportModes, resolveIec104Mode } from '../../src/utils/iec104-communication-mode.ts';
import {
  IEC104_COMMUNICATION_MODES,
  communicationModeLabel,
  communicationModeLockReason,
  saveIec104LinkWithMode,
} from '../../src/pages/IEC104/communication-mode.ts';

const page = readFileSync(new URL('../../src/pages/IEC104/index.tsx', import.meta.url), 'utf8');
const link = (mode, state = 1, name = '站端') => ({
  conn_id: 4, state, connection_state: 1, config: { conn_name: name, communication_mode: mode },
});

test('旧配置新建默认标准，更新缺失字段保留原值，显式标准可以覆盖兼容', () => {
  for (const missing of [undefined, null]) {
    assert.equal(resolveIec104Mode(missing), 0);
    assert.equal(resolveIec104Mode(missing, 1), 1);
  }
  assert.equal(resolveIec104Mode(0, 1), 0);
  assert.equal(resolveIec104Mode(1, 0), 1);
  for (const invalid of [2, -1, '1']) assert.throws(() => resolveIec104Mode(invalid), /未知/);
});

test('工作区序列化保留各连接的模式，旧配置缺席字段不改写', () => {
  const workspace = createEmptyWorkspace('通信模式', '2026-12-25T00:00:00Z');
  const links = ['旧站', '标准站', '兼容站'].map((conn_name, index) => ({
    link: { config: { conn_name, role: 1, station_role: 2, ...(index ? { communication_mode: index - 1 } : {}) } },
    point_table: { conn_name, points: [], replace: true },
  }));
  workspace.config.iec104.links = links;
  assert.deepEqual(parseWorkspace(serializeWorkspace(workspace)).config.iec104.links, links);
});

test('导入在自动停链、删除连接之前检查模式，只拦截需要切换的未停链连接和非法模式', () => {
  for (const mode of [0, 1]) {
    const target = [link(mode).config];
    checkIec104ImportModes(target, [link(1 - mode)]);
    checkIec104ImportModes(target, [link(mode, 2)]);
    checkIec104ImportModes([link(null).config], [link(mode, 2)]);
    checkIec104ImportModes(target, [link(1 - mode, 2, '旁站')]);
    assert.throws(() => checkIec104ImportModes(target, [link(1 - mode, 2)]), /站端.*手动停止/);
  }
  assert.throws(() => checkIec104ImportModes([link(8).config], []), /未知/);
  assert.throws(() => checkIec104ImportModes([link(1).config], [link(null)]), /下位机/);
  checkIec104ImportModes([link(0).config], [link(null, 2)]);
});

function prepare(original, mode, overrides = {}) {
  const calls = [];
  const config = { conn_name: '站端', communication_mode: mode };
  let current = original;
  const options = {
    original, config, online: true,
    getLink: async (name) => {
      calls.push(['读取', name]);
      return current;
    },
    save: async () => {
      calls.push(['保存', config.conn_name]);
      current = link(mode, 1, config.conn_name);
    },
    runWithRestart: async (run, initialState) => {
      calls.push(['普通配置流程', initialState]);
      await run();
      return { stoppedBeforeRun: initialState === 2 };
    },
    ...overrides,
  };
  return { calls, options, change: (next) => { current = next; } };
}

test('通信模式只有标准和兼容两项，旧配置显示标准，未知数值不误显示兼容', () => {
  assert.deepEqual(IEC104_COMMUNICATION_MODES, [
    { value: 0, label: '标准模式' }, { value: 1, label: '兼容模式' },
  ]);
  for (const mode of [undefined, null, 0]) assert.equal(communicationModeLabel(mode), '标准模式');
  assert.equal(communicationModeLabel(1), '兼容模式');
  assert.match(communicationModeLabel(2), /未知/);
  assert.match(page, /连接详情/);
  assert.match(page, /label="通信模式">\{communicationModeLabel\(selectedLink.config.communication_mode\)\}/);
  assert.match(page, /<summary>高级设置<\/summary>[\s\S]*?链路控制[\s\S]*?name="communication_mode"[\s\S]*?<Radio\.Group[\s\S]*?options=\{IEC104_COMMUNICATION_MODES\}/);
  assert.match(page, /communication_mode: 0,/);
  assert.match(page, /communication_mode: c.communication_mode \?\? 0,/);
  assert.match(page, /communication_mode: values.communication_mode \?\? editingLink\?\.communication_mode \?\? 0,/);
  assert.match(page, /await saveIec104LinkWithMode\(/);
});

test('TCP 断开但链路运行、状态未知或待删除时禁止切换，提交旧草稿也不自动停链', async () => {
  for (const state of [2, 0, 3]) {
    const current = link(0, state);
    assert.match(communicationModeLockReason(current, true), /停止/);
    const { options, calls, change } = prepare(link(0), 1);
    change(current);
    await assert.rejects(saveIec104LinkWithMode(options), /停止/);
    assert.deepEqual(calls, [['读取', '站端']]);
  }
  assert.match(page, /disabled=\{[^}]*modeLockReason/);
});

test('停止后可双向切换，改名时读取旧连接并按新名称核对保存结果，不自动启停', async () => {
  for (const mode of [0, 1]) {
    const { options, calls } = prepare(link(1 - mode), mode);
    options.config.conn_name = '站端二';
    assert.equal(await saveIec104LinkWithMode(options), null);
    assert.deepEqual(calls, [['读取', '站端'], ['保存', '站端二'], ['读取', '站端二']]);
  }
});

test('在线旧设备未提供模式时在改名前拦截，离线旧工作区仍可切为兼容', async () => {
  for (const mode of [undefined, null]) {
    const legacy = link(mode);
    assert.match(communicationModeLockReason(legacy, true), /不支持/);
    assert.equal(communicationModeLockReason(legacy, false), undefined);
    const { options, calls } = prepare(legacy, 1);
    options.config.conn_name = '新名称';
    await assert.rejects(saveIec104LinkWithMode(options), /不支持/);
    assert.deepEqual(calls, [['读取', '站端']]);
    const offline = prepare(legacy, 1, { online: false });
    await saveIec104LinkWithMode(offline.options);
    assert.deepEqual(offline.calls, [['读取', '站端'], ['保存', '站端'], ['读取', '站端']]);
  }
});

test('编辑期间连接被替换或模式变化，保存其他设置也不能用过期模式覆盖', async () => {
  for (const latest of [link(1), { ...link(0), conn_id: 6 }, link(0, 1, '另一站'), { ...link(0), config: null }]) {
    const { options, calls, change } = prepare(link(0), 0);
    change(latest);
    await assert.rejects(saveIec104LinkWithMode(options), /变化/);
    assert.deepEqual(calls, [['读取', '站端']]);
  }
  const unchanged = prepare(link(1, 2), 1);
  await saveIec104LinkWithMode(unchanged.options);
  assert.deepEqual(unchanged.calls, [['读取', '站端'], ['普通配置流程', 2], ['保存', '站端']]);
});

test('切换期间后端拒绝更新时不回退到自动停启，未知模式不写入', async () => {
  const failed = prepare(link(0), 1, { save: async () => { throw new Error('FAILED_PRECONDITION'); } });
  await assert.rejects(saveIec104LinkWithMode(failed.options), /FAILED_PRECONDITION/);
  assert.deepEqual(failed.calls, [['读取', '站端']]);
  for (const original of [null, link(0)]) {
    const unknown = prepare(original, 3);
    await assert.rejects(saveIec104LinkWithMode(unknown.options), /未知/);
    assert.deepEqual(unknown.calls, []);
  }
});

test('新建兼容及修改模式都必须回读，缺失、错误、意外运行时不能报告成功', async () => {
  for (const original of [null, link(0)]) {
    for (const readback of [link(null), link(0), link(9), link(1, 2), link(1, 1, '另一站')]) {
      const { options, calls, change } = prepare(original, 1);
      options.save = async () => change(readback);
      await assert.rejects(saveIec104LinkWithMode(options), /核对/);
      assert.ok(!calls.some(([action]) => action === '普通配置流程'));
    }
  }
});

test('停止后保存成功但回读失败，提示核对且不重复写入', async () => {
  const { options, calls } = prepare(link(0), 1);
  const read = options.getLink;
  options.getLink = async (name) => {
    if (calls.some(([action]) => action === '保存')) throw new Error('连接超时');
    return read(name);
  };
  await assert.rejects(saveIec104LinkWithMode(options), /已保存.*回读失败.*核对.*连接超时/);
  assert.deepEqual(calls, [['读取', '站端'], ['保存', '站端']]);
});
