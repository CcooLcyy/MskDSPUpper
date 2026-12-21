import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  createCellularDraft,
  isCurrentCellularResult,
  matchesCellularConfig,
  prepareCellularSave,
} from '../../src/pages/SimManagement/model.ts';

const saved = { enabled: false, apn: '', probe_address: '', probe_port: 0, revision: '9007199254740993' };
const values = { enabled: true, apn: ' pv.example ', probe_address: ' 10.2.3.4 ', probe_port: 2404 };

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
  const deviceA = { manager_addr: '10.0.0.1:17000', revision: '12' };
  const deviceB = { manager_addr: '10.0.0.2:17000', revision: '13' };
  assert.equal(isCurrentCellularResult(deviceA, deviceB, 2, 2), false);
  assert.equal(isCurrentCellularResult(deviceA, { ...deviceA, revision: '14' }, 2, 2), false);
  assert.equal(isCurrentCellularResult(deviceA, null, 2, 2), false);
  assert.equal(isCurrentCellularResult(deviceA, deviceA, 2, 3), false);
  assert.equal(isCurrentCellularResult(deviceA, { ...deviceA }, 3, 3), true);
});

function loadStatusCard() {
  const source = readFileSync(new URL('../../src/pages/SimManagement/CellularStatusCard.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(createRequire(import.meta.url), exports);
  return exports.default;
}

const StatusCard = loadStatusCard();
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
