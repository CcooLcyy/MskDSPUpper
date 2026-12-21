import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as drafts from '../../src/drafts/config-drafts.ts';
import * as connection from '../../src/utils/module-ops-connection.ts';
import * as confirmations from '../../src/utils/read-confirmations.ts';
import * as model from '../../src/pages/SimManagement/model.ts';

const {
  createCellularDraft,
  isCurrentCellularResult,
  matchesCellularConfig,
  prepareCellularSave,
} = model;

const saved = { enabled: false, apn: '', probe_address: '', probe_port: 0, revision: '9007199254740993' };
const values = { enabled: true, apn: ' pv.example ', probe_address: ' 10.2.3.4 ', probe_port: 2404 };
const direct = { mode: 'direct', manager_addr: '10.0.0.1:17000', revision: '12' };
const remote = { mode: 'remote', endpoint: 'http://site.example', device_id: 'dev-1', display_name: '光伏一站', revision: '12' };

test('polling and reselecting a device retain the draft and its original revision', () => {
  const originalDraft = createCellularDraft(saved, undefined, values);
  const newConfig = { ...saved, apn: 'other.example', revision: '9007199254740994' };
  const edited = createCellularDraft(newConfig, originalDraft, { ...values, enabled: false });
  assert.equal(edited.baseRevision, saved.revision);
  assert.deepEqual(prepareCellularSave(newConfig, edited), { error: '配置已变化，请核对设备配置后保留或放弃草稿' });
  assert.deepEqual(prepareCellularSave(newConfig, createCellularDraft(newConfig, undefined, edited.values)), {
    request: { config: { ...values, enabled: false, apn: 'pv.example', probe_address: '10.2.3.4' }, expected_revision: newConfig.revision },
  });
});

test('saving preserves the full revision and validates the optional IPv4 TCP target as a pair', () => {
  const prepare = (input) => prepareCellularSave(saved, createCellularDraft(saved, undefined, input));
  assert.deepEqual(prepare(values), {
    request: { config: { ...values, apn: 'pv.example', probe_address: '10.2.3.4' }, expected_revision: saved.revision },
  });
  assert.match(prepare({ ...values, apn: ' ' }).error, /APN/);
  assert.match(prepare({ ...values, apn: 'invalid"' }).error, /APN/);
  assert.match(prepare({ ...values, probe_address: 'probe.example' }).error, /IPv4/);
  assert.match(prepare({ ...values, probe_address: '127.0.0.1' }).error, /IPv4/);
  assert.match(prepare({ ...values, probe_port: 0 }).error, /端口/);
  assert.match(prepare({ ...values, probe_port: 65536 }).error, /端口/);
  assert.match(prepare({ ...values, probe_address: '' }).error, /同时/);
  const cleared = { ...values, probe_address: '', probe_port: 0 };
  assert.ok(prepare(cleared).request);
});

test('only a readback matching the full draft can retire it after an interrupted save', () => {
  const readback = { ...values, apn: 'pv.example', probe_address: '10.2.3.4', revision: '9007199254740994' };
  assert.equal(matchesCellularConfig(readback, values), true);
  assert.equal(matchesCellularConfig({ ...readback, probe_port: 502 }, values), false);
  assert.equal(matchesCellularConfig({ ...readback, enabled: false }, values), false);
});

test('old reads and writes cannot apply after a target switch or a newer save begins', () => {
  assert.equal(isCurrentCellularResult(direct, { ...direct, manager_addr: '10.0.0.2:17000' }, 2, 2), false);
  for (const target of [direct, remote]) {
    assert.equal(isCurrentCellularResult(target, { ...target, revision: '14' }, 2, 2), false);
    assert.equal(isCurrentCellularResult(target, null, 2, 2), false);
    assert.equal(isCurrentCellularResult(target, target, 2, 3), false);
    assert.equal(isCurrentCellularResult(target, { ...target }, 3, 3), true);
  }
  for (const other of [direct, { ...remote, device_id: 'dev-2' }, { ...remote, endpoint: 'http://other.example' }]) {
    assert.equal(isCurrentCellularResult(remote, other, 2, 2), false);
  }
});

const require = createRequire(import.meta.url);
function loadCellular(file, dependencies = {}, timers = {}) {
  const source = readFileSync(new URL('../../src/pages/SimManagement/' + file, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  new Function('require', 'exports', 'window', outputText)(name => dependencies[name] ?? require(name), exports, timers);
  return exports;
}

const StatusCard = loadCellular('CellularStatusCard.tsx').default;
const status = {
  phase: 7, requested_mode: 2, serving_mode: 2, operator_name: 'CHN-UNICOM',
  modem_present: true, sim_ready: true, registered: true, interface_name: 'ppp0',
  ipv4: '10.9.1.237', effective_apn: 'cmnet', attempt: 2, detail: '',
  last_error: '专网 CID 1 未激活', last_error_code: '257', last_error_phase: 5,
  last_error_unix_ms: 0, peer_status: 3, config_revision: '13', rssi_dbm: -77,
  fallback_reason: 'NR5G-SA 未建立数据链路',
};
const render = (current) => renderToStaticMarkup(createElement(StatusCard, { status: current }));

function assertSimAndRegistration(html, sim, registration) {
  const text = html.replace(/<[^>]+>/g, '');
  assert.ok(text.includes(`SIM 卡${sim}`), `SIM 卡应显示“${sim}”`);
  assert.ok(text.includes(`网络注册${registration}`), `网络注册应显示“${registration}”`);
}

test('PPP 取址后显示在线制式，掉线后重新显示拨号诊断', () => {
  const online = render(status);
  assert.match(online, /PPP 在线/);
  assert.match(online, /5G NSA/);
  assert.match(online, /10\.9\.1\.237/);
  assert.match(online, /TCP 不可达/);
  assertSimAndRegistration(online, '已就绪（拨号前快照）', '已注册（拨号前快照）');
  assert.doesNotMatch(online, /制式回落|最近一次拨号错误|错误码 257/);

  // 旧版下位机可能在断链后继续携带拨号前的 sim_ready 和 registered。
  const offline = render({
    ...status, phase: 9, ipv4: '', peer_status: 1, last_error: 'PPP 链路已断开',
    last_error_phase: 7, last_error_code: '',
  });
  assert.match(offline, /未取址/);
  assert.match(offline, /制式回落/);
  assert.match(offline, /最近一次拨号错误/);
  assert.match(offline, /PPP 链路已断开/);
  assertSimAndRegistration(offline, '未检查', '未检查');
  assert.doesNotMatch(offline, /已就绪|已注册/);
});

const simFailure = {
  ...status, phase: 8, sim_ready: false, registered: false, ipv4: '', interface_name: '',
  last_error_phase: 3, last_error_code: '10', last_error: '模组返回 +CME ERROR',
  fallback_reason: '', peer_status: 1,
};

test('只在本轮检查 SIM 失败时解释错误码，并保留原始诊断', () => {
  for (const [code, message] of [
    ['10', '未检测到 SIM 卡'], ['14', 'SIM 卡忙'], ['13', 'SIM 卡故障'], ['15', 'SIM 卡错误'],
    ['11', '需要 PIN 码'], ['12', '需要 PUK 码'], ['16', 'SIM 卡密码错误'], ['17', '需要 PIN2 码'], ['18', '需要 PUK2 码'],
    ['SIM_PIN', '需要 PIN 码'], ['SIM_PUK', '需要 PUK 码'], ['SIM_PIN2', '需要 PIN2 码'], ['SIM_PUK2', '需要 PUK2 码'],
    ['SIM_NOT_READY', '未就绪'], ['SIM_STATE_CONFLICT', 'SIM 卡状态不一致'], ['SIM_STATUS_UNKNOWN', '状态未知'],
    ['AT_TIMEOUT', 'AT 通信超时'], ['AT_IO_ERROR', 'AT 通信错误'], ['AT_PORT_CLOSED', '未检查'],
  ]) {
    const html = render({ ...simFailure, last_error_code: code });
    assertSimAndRegistration(html, message, '未检查');
    assert.ok(html.includes(`错误码 ${code}`), code);
    assert.match(html, /失败阶段 检查 SIM 卡/);
    if (code !== '10') assert.doesNotMatch(html, /未检测到 SIM 卡/);
  }
  const fault = render({ ...simFailure, phase: 9, last_error_code: '14' });
  assert.match(fault, /SIM 卡忙/);
  const legacy = render({ ...simFailure, last_error_code: '', last_error: 'SIM 卡未就绪' });
  assertSimAndRegistration(legacy, '状态未知', '未检查');
  assert.doesNotMatch(legacy, /未检测到 SIM 卡/);
});

test('本轮检查进度独立于上次错误，缺设备和其他阶段的错误不能推断无卡', () => {
  const disabled = render({ ...simFailure, phase: 1, modem_present: false, last_error: '' });
  assertSimAndRegistration(disabled, '未检查', '未检查');
  const waiting = render({ ...simFailure, phase: 2, modem_present: false });
  assertSimAndRegistration(waiting, '未检查', '未检查');
  assert.doesNotMatch(waiting, /未检测到 SIM 卡|未就绪/);
  const checking = render({ ...simFailure, phase: 3, detail: '正在读取卡初始化状态' });
  assertSimAndRegistration(checking, '检查中', '未检查');
  assert.match(checking, /正在读取卡初始化状态/);
  assert.match(checking, /上次尝试的拨号错误/);
  assert.match(checking, /错误码 10/);
  assert.doesNotMatch(checking, /未检测到 SIM 卡|未就绪/);
  const ready = render({ ...simFailure, phase: 4, sim_ready: true });
  assertSimAndRegistration(ready, '本轮已就绪', '未注册');
  assert.doesNotMatch(ready, /未检测到 SIM 卡/);
  const unavailable = render({ ...simFailure, last_error_phase: 2, last_error_code: '', last_error: '串口不可用' });
  assertSimAndRegistration(unavailable, '未检查', '未检查');
  assert.doesNotMatch(unavailable, /未检测到 SIM 卡|未就绪/);
  const unrelated = render({ ...simFailure, last_error_phase: 5, sim_ready: true });
  assert.doesNotMatch(unrelated, /未检测到 SIM 卡/);
});

// 沿用模块读取测试的钩子和时钟夹具。用 React 渲染实际页面，截取表单事件，在 IPC 边界替换设备。
async function cellularPage(t, config = saved) {
  const store = drafts.createConfigDraftStore();
  const slots = [], effects = [], dialogs = [], reads = [], writes = [];
  let cursor, fields, html, poll;
  const device = {
    target: remote, config,
    read: () => ({ config: { Ok: device.config }, status: { Ok: simFailure } }),
    save: request => (device.config = { ...request.config, revision: '9007199254740994' }),
  };
  const api = loadCellular('api.ts', { '@tauri-apps/api/core': { invoke: async (command, args) => {
    if (command === 'get_cellular_target') return device.target;
    if (command === 'read_cellular_dialer') { reads.push(args.target); return device.read(); }
    assert.equal(command, 'save_cellular_dialer');
    writes.push(args);
    return device.save(args.request);
  } } });
  const changed = (slot, deps) => !slot || deps.some((value, i) => value !== slot.deps[i]);
  const hooks = {
    useContext: () => ({ store }),
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useState(initial) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useMemo(fn, deps) {
      const id = cursor++;
      if (changed(slots[id], deps)) slots[id] = { deps, value: fn() };
      return slots[id].value;
    },
    useCallback: (fn, deps) => hooks.useMemo(() => fn, deps),
    useLayoutEffect: (fn, deps) => hooks.useEffect(fn, deps),
    useEffect(fn, deps) {
      const id = cursor++;
      if (changed(slots[id], deps)) effects.push(() => {
        slots[id]?.cleanup?.();
        slots[id] = { deps, cleanup: fn() };
      });
    },
  };
  const modal = { confirm(options) {
    const dialog = { ...options, destroy() { dialog.destroyed = true; } };
    dialogs.push(dialog);
    return dialog;
  } };
  const field = props => { fields[props.id] = props; return null; };
  const Form = Object.assign(props => { fields.form = props; return props.children; }, { Item: props => props.children });
  const Page = loadCellular('index.tsx', {
    react: hooks, antd: { ...require('antd'), App: { useApp: () => ({ modal }) }, Form, Input: field, InputNumber: field, Switch: field },
    '../../auth/platform-auth-api': { isPlatformDesktop: () => true },
    '../../offline/app-mode-context': { useAppMode: () => ({ can: () => true }) },
    '../../utils/module-ops-connection': connection, '../../utils/read-confirmations': confirmations,
    '../../drafts/config-drafts': drafts, './model': model, './api': api, './CellularStatusCard': { default: StatusCard },
  }, { setInterval(fn) { poll = fn; }, clearInterval() { poll = null; } }).default;
  const discard = start => slots.splice(start).forEach(slot => slot.cleanup?.());
  t.after(() => discard(0));
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await setImmediate();
      cursor = 0;
      fields = {};
      html = renderToStaticMarkup(createElement(Page));
      discard(cursor);
      effects.splice(0).forEach(effect => effect());
    }
  };
  await settle();
  return {
    store, device, dialogs, reads, writes, settle,
    text: () => html.replace(/<[^>]+>/g, ''), apn: () => fields['cellular-apn']?.value,
    edit: async value => { fields['cellular-apn'].onChange({ target: { value } }); await settle(); },
    enable: async enabled => { fields['cellular-enabled'].onChange(enabled); await settle(); },
    submit: async () => { fields.form.onFinish(); await settle(); return dialogs.at(-1); },
    poll: async () => { poll(); await settle(); },
    select: async target => { await connection.changeModuleOpsConnection(async () => { device.target = target; }); await settle(); },
  };
}

test('远程无卡、PPP 未取址仍可管理，校验后核对设备，取消不写，重复确认只写一次', async t => {
  const ui = await cellularPage(t);
  assert.deepEqual(ui.reads, [remote]);
  assert.match(ui.text(), /光伏一站.*dev-1.*未检测到 SIM 卡.*未取址/);
  await ui.enable(true);
  assert.equal(await ui.submit(), undefined);
  assert.match(ui.text(), /请输入 APN/);
  await ui.edit(' pv.example ');
  const cancelled = await ui.submit();
  assert.match(renderToStaticMarkup(cancelled.content), /光伏一站.*dev-1.*pv\.example/);
  cancelled.onCancel();
  cancelled.onOk();
  assert.deepEqual(ui.writes, []);
  const dialog = await ui.submit();
  await ui.poll();
  dialog.onOk();
  dialog.onOk();
  await ui.settle();
  assert.deepEqual(ui.writes, [{ target: remote, request: {
    config: { enabled: true, apn: 'pv.example', probe_address: '', probe_port: 0 }, expected_revision: saved.revision,
  } }]);
  assert.match(ui.text(), /下位机已保存拨号配置/);
  await ui.enable(false);
  assert.match(renderToStaticMarkup((await ui.submit()).content), /断开专网/);
});

test('重拨前提示风险，确认期间版本或设备变化作废旧操作，直连保留原交互', async t => {
  const ui = await cellularPage(t, { ...saved, enabled: true, apn: 'old' });
  await ui.edit('new');
  const stale = await ui.submit();
  assert.match(renderToStaticMarkup(stale.content), /重拨.*专网/);
  ui.device.config = { ...ui.device.config, revision: '9007199254740995' };
  await ui.poll();
  assert.equal(stale.destroyed, true);
  stale.onOk();
  assert.match(ui.text(), /设备配置已变化/);
  assert.equal(ui.apn(), 'new');
  await ui.select({ ...remote, endpoint: 'http://other.example' });
  assert.equal(ui.apn(), 'old');
  await ui.edit('elsewhere');
  const previous = await ui.submit();
  await ui.select(direct);
  previous.onOk();
  assert.equal(previous.destroyed, true);
  assert.deepEqual(ui.writes, []);
  assert.equal(ui.apn(), 'old');
  await ui.edit('direct');
  await ui.submit();
  assert.equal(ui.dialogs.length, 2);
  assert.deepEqual(ui.writes.map(item => item.target), [direct]);
  await ui.select({ ...remote, revision: '14' });
  assert.equal(ui.apn(), 'new');
  assert.match(ui.text(), /设备配置已变化/);
});

test('远程写回执丢失只读回，部分匹配保留草稿，完全一致才撤销未确认提示', async t => {
  const ui = await cellularPage(t);
  ui.device.save = () => { throw { code: 'save_uncertain', message: '保存未确认' }; };
  await ui.edit('pv.example');
  const slow = Promise.withResolvers();
  const read = ui.device.read;
  ui.device.read = () => slow.promise;
  await ui.poll();
  ui.device.read = read;
  (await ui.submit()).onOk();
  await ui.settle();
  assert.deepEqual(ui.reads, [remote, remote, remote], '慢查询未结束也要立即读回');
  slow.resolve({ config: { Ok: { ...saved, apn: 'pv.example' } }, status: { Ok: simFailure } });
  await ui.settle();
  assert.match(ui.text(), /保存未确认/);
  const scope = JSON.stringify(['remote', remote.endpoint, remote.device_id]);
  ui.device.config = { ...saved, apn: 'pv.example', enabled: true, revision: '9007199254740994' };
  await ui.poll();
  assert.equal(ui.store.has(scope, '/sim-management'), true);
  assert.match(ui.text(), /保存未确认/);
  ui.device.config = { ...ui.device.config, enabled: false, revision: '9007199254740995' };
  await ui.poll();
  assert.equal(ui.store.has(scope, '/sim-management'), false);
  assert.doesNotMatch(ui.text(), /保存未确认/);
  assert.equal(ui.writes.length, 1);
});

test('远程服务未开放不回退直连，切换设备后丢弃上一台的迟到结果', async t => {
  const ui = await cellularPage(t);
  const pending = Promise.withResolvers();
  ui.device.read = () => pending.promise;
  await ui.poll();
  const next = { ...remote, device_id: 'dev-2', display_name: '光伏二站', revision: '13' };
  const unavailable = { code: 'service_unavailable', message: '设备未开放 CellularDialer' };
  ui.device.read = () => ({ config: { Err: unavailable }, status: { Err: unavailable } });
  await ui.select(next);
  pending.resolve({ config: { Ok: { ...saved, apn: 'stale' } }, status: { Ok: status } });
  await ui.settle();
  assert.match(ui.text(), /光伏二站.*设备未开放 CellularDialer/);
  assert.equal(ui.apn(), undefined);
  ui.device.read = () => ({ config: { Ok: saved }, status: { Err: { code: 'timeout', message: '状态读取超时' } } });
  await ui.poll();
  assert.match(ui.text(), /状态读取超时/);
  assert.equal(ui.apn(), '');
  assert.deepEqual(ui.reads, [remote, remote, next, next]);
});
