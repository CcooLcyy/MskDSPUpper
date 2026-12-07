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

test('PPP 取址后显示在线制式，掉线后重新显示拨号诊断', () => {
  const source = readFileSync(new URL('../../src/pages/SimManagement/CellularStatusCard.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  new Function('require', 'exports', outputText)(createRequire(import.meta.url), exports);
  const status = {
    phase: 7, requested_mode: 2, serving_mode: 2, operator_name: 'CHN-UNICOM',
    modem_present: true, sim_ready: true, registered: true, interface_name: 'ppp0',
    ipv4: '10.9.1.237', effective_apn: 'cmnet', attempt: 2, detail: '',
    last_error: '专网 CID 1 未激活', last_error_code: '257', last_error_phase: 5,
    last_error_unix_ms: 0, peer_status: 3, config_revision: '13', rssi_dbm: -77,
    fallback_reason: 'NR5G-SA 未建立数据链路',
  };
  const render = (current) => renderToStaticMarkup(createElement(exports.default, { status: current }));

  const online = render(status);
  assert.match(online, /PPP 在线/);
  assert.match(online, /5G NSA/);
  assert.match(online, /10\.9\.1\.237/);
  assert.match(online, /TCP 不可达/);
  assert.doesNotMatch(online, /制式回落|最近一次拨号错误|错误码 257/);

  const offline = render({ ...status, phase: 9, ipv4: '', peer_status: 1, last_error: 'PPP 链路已断开', last_error_code: '' });
  assert.match(offline, /未取址/);
  assert.match(offline, /制式回落/);
  assert.match(offline, /最近一次拨号错误/);
  assert.match(offline, /PPP 链路已断开/);
});
