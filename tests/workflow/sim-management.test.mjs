import assert from 'node:assert/strict';
import { test } from 'node:test';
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
