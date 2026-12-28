import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseWorkspace, serializeWorkspace } from '../../src/offline/workspace/serialize.ts';
import { createEmptyWorkspace } from '../../src/offline/workspace/types.ts';
import { checkIec104ImportModes, resolveIec104Mode } from '../../src/utils/iec104-communication-mode.ts';
import { mergeLinkChanges } from '../../src/components/protocol/link-sync.ts';
import {
  IEC104_COMMUNICATION_MODES,
  activeModeLabel,
  applyCommunicationMode,
  communicationModeActions,
  communicationModeLabel,
  communicationModeLockReason,
  lastAutomaticSwitchLabel,
  modeCountsLabel,
  modeDeviceLabel,
  sameModeTarget,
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
  assert.match(page, /label="配置模式">\{communicationModeLabel\(selectedLink.config.communication_mode\)\}/);
  assert.match(page, /label="当前运行模式"/);
  assert.match(page, /最近自动切换/);
  assert.match(page, /兼容处理次数/);
  assert.match(page, /<summary>高级设置<\/summary>[\s\S]*?链路控制[\s\S]*?name="communication_mode"[\s\S]*?<Radio\.Group[\s\S]*?options=\{IEC104_COMMUNICATION_MODES\}/);
  assert.match(page, /communication_mode: 0,/);
  assert.match(page, /communication_mode: c.communication_mode \?\? 0,/);
  assert.match(page, /communication_mode: values.communication_mode \?\? editingLink\?\.communication_mode \?\? 0,/);
  assert.match(page, /await saveIec104LinkWithMode\(/);
});

test('旧设备在链路运行、状态未知或待删除时禁止表单切换，提交旧草稿也不自动停链', async () => {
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

const onlineLink = (mode, active = mode, state = 2) => ({
  ...link(mode, state), connection_state: active == null ? 1 : 3, runtime_generation: '12',
  mode_status: {
    active_mode: active, automatic: active === 1 && mode === 0,
    last_auto_switch_unix_ms: 0, last_auto_switch_reason: '', counts: [],
  },
});

test('独立切换可在运行中双向执行，监听和停止时只保存，原表单不允许改模式', async () => {
  for (const before of [0, 1]) {
    const mode = 1 - before;
    for (const current of [onlineLink(before), onlineLink(before, null), onlineLink(before, null, 1),
      { ...onlineLink(before, null), connection_state: 2, runtime_generation: '0' }]) {
      const calls = [];
      assert.deepEqual(communicationModeActions(current).map(action => action.mode), [mode]);
      assert.match(communicationModeLockReason(current, true), /连接详情/);
      const receipt = {
        ...onlineLink(mode, current.mode_status.active_mode == null ? null : mode, current.state),
        runtime_generation: current.runtime_generation, connection_state: current.connection_state,
      };
      const result = await applyCommunicationMode(current, mode, async (...args) => {
        calls.push(args);
        return receipt;
      });
      assert.deepEqual(calls, [['站端', 4, mode, before, current.runtime_generation]]);
      assert.ok(result.includes(communicationModeLabel(mode)));
      if (current.mode_status.active_mode == null) assert.match(result, /无 TCP 会话/);
      const staleDraft = prepare(current, mode);
      await assert.rejects(saveIec104LinkWithMode(staleDraft.options), /连接详情/);
      assert.deepEqual(staleDraft.calls, [['读取', '站端']]);
    }
  }
});

test('配置标准而会话自动兼容时，切回标准和保存为兼容分别发送一次明确指令', async () => {
  const automatic = onlineLink(0, 1);
  assert.deepEqual(communicationModeActions(automatic), [
    { mode: 0, label: '切回标准模式' }, { mode: 1, label: '保存为兼容模式' },
  ]);
  const calls = [];
  for (const mode of [0, 1]) {
    await applyCommunicationMode(automatic, mode, async (...args) => {
      calls.push(args);
      return onlineLink(mode);
    });
  }
  assert.deepEqual(calls, [['站端', 4, 0, 0, '12'], ['站端', 4, 1, 0, '12']]);
  const triggeredAgain = await applyCommunicationMode(automatic, 0, async () => automatic);
  assert.match(triggeredAgain, /已保存标准模式.*自动.*兼容模式/);
});

test('只更新运行状态的增量保留配置，最近自动事件和多次容错不代替当前模式', () => {
  const initial = onlineLink(0);
  const reason = 'S 帧确认号越界';
  const event = {
    last_auto_switch_unix_ms: Date.UTC(2026, 11, 28, 1, 2, 3), last_auto_switch_reason: reason,
    counts: [{ reason, count: 3 }, { reason: '其他原因', count: 1 }],
  };
  const change = (prior, current) => mergeLinkChanges([prior], {
    full: false, removed_conn_ids: [],
    links: [{ ...current, config: null, mode_status: { ...current.mode_status, ...event } }],
  })[0];
  const automatic = change(initial, onlineLink(0, 1));
  assert.equal(automatic.config, initial.config);
  assert.equal(activeModeLabel(automatic.mode_status), '兼容模式（自动切换）');
  assert.match(lastAutomaticSwitchLabel(automatic.mode_status), /09:02:03.*S 帧确认号越界/);
  assert.match(modeCountsLabel(automatic.mode_status), /S 帧确认号越界 3 次.*其他原因 1 次/);
  const disconnected = change(automatic, onlineLink(0, null));
  assert.equal(activeModeLabel(disconnected.mode_status), '无 TCP 会话');
  const next = change(disconnected, onlineLink(0));
  assert.equal(activeModeLabel(next.mode_status), '标准模式');
  assert.equal(lastAutomaticSwitchLabel(next.mode_status), lastAutomaticSwitchLabel(automatic.mode_status));
  assert.equal(modeCountsLabel(next.mode_status), modeCountsLabel(automatic.mode_status));
  assert.equal(activeModeLabel(onlineLink(1).mode_status), '兼容模式（人工配置）');
  assert.match(activeModeLabel(null), /未提供/);
  assert.match(activeModeLabel({ ...initial.mode_status, active_mode: 7 }), /未知/);
  assert.match(lastAutomaticSwitchLabel(initial.mode_status), /暂无/);
  assert.equal(modeCountsLabel(initial.mode_status), '0 次');
});

test('切换前校验设备、连接及模式来源，旧设备与待删除连接不发送，次数增量不打断确认', async () => {
  const current = onlineLink(0);
  for (const blocked of [link(0), onlineLink(0, null, 3), onlineLink(0, null, 0), onlineLink(0, 3),
    { ...current, runtime_generation: '' }, { ...current, config: null }, { ...current, conn_id: 0 },
    { ...current, connection_state: 0 }, { ...current, connection_state: 1 }, { ...current, connection_state: 2 },
    { ...current, state: 1 }, { ...onlineLink(0, null), connection_state: 3 },
    { ...onlineLink(0, null, 1), connection_state: 2 }]) {
    assert.deepEqual(communicationModeActions(blocked), []);
    const calls = [];
    await assert.rejects(applyCommunicationMode(blocked, 1, async () => calls.push('写入')));
    assert.deepEqual(calls, []);
  }
  for (const changed of [null, { ...current, conn_id: 5 }, { ...current, runtime_generation: '13' },
    { ...current, config: link(0, 2, '同站其他连接').config }, onlineLink(1), onlineLink(0, 1), onlineLink(0, null)]) {
    assert.equal(sameModeTarget(current, changed), false);
  }
  assert.equal(sameModeTarget(current, {
    ...current, mode_status: { ...current.mode_status, counts: [{ reason: 'S 帧确认号越界', count: 3 }] },
  }), true);
  const waiting = onlineLink(0, null);
  assert.equal(sameModeTarget(waiting, { ...waiting, connection_state: 2 }), false);
});

test('写入过程中 TCP 可断开或接入，结果按照实际回读说明当前与下次会话的影响', async () => {
  const disconnected = await applyCommunicationMode(onlineLink(0), 1, async () => onlineLink(1, null));
  assert.match(disconnected, /已保存兼容模式.*无 TCP 会话.*下次连接/);
  const connected = await applyCommunicationMode(onlineLink(1, null), 0, async () => onlineLink(0));
  assert.match(connected, /已保存标准模式.*当前会话生效/);
});

test('写入异常或回读设备、实际模式、配置不符时不重发，不把未确认反馈显示为成功', async () => {
  const current = onlineLink(0);
  const target = onlineLink(1);
  for (const response of [new Error('回执中断'), current, { ...target, mode_status: null },
    { ...target, conn_id: 9 }, { ...target, runtime_generation: '13' },
    { ...target, config: link(1, 2, '别站').config }, onlineLink(1, 0),
    { ...onlineLink(1, null, 1), connection_state: 2 }]) {
    let writes = 0;
    await assert.rejects(applyCommunicationMode(current, 1, async () => {
      writes++;
      if (response instanceof Error) throw response;
      return response;
    }), /未确认|回执中断/);
    assert.equal(writes, 1);
  }
});

test('确认面板只能展示与目标连接同一次读取的设备，直连和远程均保留完整身份', () => {
  const direct = { runtime_generation: '12', remote: false, active: false, manager_addr: '192.0.2.1:17000' };
  const remote = { ...direct, remote: true, active: true, device_id: 'DSP-001' };
  assert.match(modeDeviceLabel(direct, '12'), /现场直连.*192\.0\.2\.1:17000/);
  assert.match(modeDeviceLabel(remote, '12'), /平台远程.*DSP-001/);
  for (const stale of [{ ...direct, runtime_generation: '13' }, { ...remote, active: false },
    { ...remote, device_id: '' }, { ...direct, manager_addr: '' }]) {
    assert.throws(() => modeDeviceLabel(stale, '12'), /设备|连接/);
  }
});

test('在线确认只走专用 RPC，保留设备复核、写入防重、离线阻断和结果核对入口', () => {
  const dialog = readFileSync(new URL('../../src/pages/IEC104/CommunicationModeDialog.tsx', import.meta.url), 'utf8');
  const adapter = readFileSync(new URL('../../src/adapters/tauri.ts', import.meta.url), 'utf8');
  assert.match(page, /<CommunicationModeDialog/);
  assert.match(dialog, /sameModeTarget\(/);
  assert.match(dialog, /getAppMode\(\) === 'online'/);
  assert.match(dialog, /submitting\.current/);
  assert.match(dialog, /api\.iec104SetCommunicationMode/);
  assert.match(dialog, /刷新状态/);
  assert.match(dialog, /width=\{400\}/);
  assert.match(dialog, /title=\{[^\n]*action\.label[^\n]*link\.config\?\.conn_name/);
  assert.match(dialog, /提交时.*TCP 会话.*立即.*无会话.*只保存/);
  assert.match(dialog, /后续连接.*保存的模式/);
  assert.match(dialog, /cancelRef\.current\?\.focus/);
  assert.match(dialog, /刷新只查询状态，不会重复写入/);
  assert.match(page, /afterOpenChange=[\s\S]*?modeFocusRef\.current[\s\S]*?\.focus\(/);
  assert.doesNotMatch(dialog, /iec104(?:StopLink|StartLink|UpsertLink)|runWithRuntimeRestart/);
  assert.match(adapter, /'iec104_set_communication_mode', \{ connName, connId, mode, expectedConfiguredMode, runtimeGeneration \}/);
});
