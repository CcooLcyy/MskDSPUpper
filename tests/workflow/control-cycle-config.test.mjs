import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { agcRefreshWarning } from '../../src/utils/agc-refresh.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const read = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');

test('AGC 与 AVC 控制周期协议字段保持一致', () => {
  const agcProto = read('proto/AGC.proto');
  const avcProto = read('proto/AVC.proto');

  for (const source of [agcProto, avcProto]) {
    const modes = source.match(/enum ControlMode\s*\{([^}]+)\}/)?.[1] ?? '';
    assert.match(modes, /^\s*CONTROL_MODE_\w+\s*=\s*1;/m);
    assert.match(modes, /^\s*CONTROL_MODE_\w+\s*=\s*2;/m);
    assert.match(source, /calculation_execution_period_seconds/);
    assert.match(source, /command_control_period_seconds/);
  }
  assert.match(agcProto, /control_mode\s*=\s*7/);
  assert.match(agcProto, /calculation_execution_period_seconds\s*=\s*8/);
  assert.match(agcProto, /command_control_period_seconds\s*=\s*9/);
  assert.match(agcProto, /optional uint32 setpoint_refresh_interval_seconds\s*=\s*11/);
  assert.match(agcProto, /bool supports_setpoint_refresh_interval\s*=\s*8/);
  assert.match(avcProto, /control_mode\s*=\s*8/);
  assert.match(avcProto, /calculation_execution_period_seconds\s*=\s*9/);
  assert.match(avcProto, /command_control_period_seconds\s*=\s*10/);
});

// 旧端可能原样转发未知字段，只有支持该设置且间隔回读一致时才能确认生效。
test('AGC 同值刷新核对设备能力与回读间隔', () => {
  const group = (seconds, supported) => ({
    supports_setpoint_refresh_interval: supported,
    config: { setpoint_refresh_interval_seconds: seconds },
  });
  assert.equal(agcRefreshWarning(undefined, group(0, true)), null);
  assert.equal(agcRefreshWarning(90, group(90, true)), null);
  assert.match(agcRefreshWarning(90, group(90, false)), /旧版.*30 秒/);
  assert.match(agcRefreshWarning(0, group(undefined, undefined)), /旧版.*30 秒/);
  assert.match(agcRefreshWarning(0, group(undefined, true)), /未返回/);
  assert.match(agcRefreshWarning(90, group(0, true)), /90.*0/);
  assert.match(agcRefreshWarning(0, null), /未返回/);
});

test('周期分配表单仅允许标准规定的周期范围', () => {
  const agcPage = read('src/pages/AGC/index.tsx');
  const avcPage = read('src/pages/AVC/index.tsx');
  for (const source of [agcPage, avcPage]) {
    assert.match(source, /calculation_execution_period_seconds/);
    assert.match(source, /command_control_period_seconds/);
    assert.match(source, /min: 1, max: 15/);
    assert.match(source, /min: 4, max: 30/);
    assert.match(source, /CONTROL_MODE_PERIODIC_ALLOCATION/);
  }
});

test('旧控制组配置默认按事件触发兼容', () => {
  const agcCommand = read('src-tauri/src/commands/agc.rs');
  const avcCommand = read('src-tauri/src/commands/avc.rs');
  const browserAdapter = read('src/adapters/browser.ts');
  for (const source of [agcCommand, avcCommand]) {
    assert.match(source, /#\[serde\(default\)\]/);
    assert.match(source, /控制模式无效/);
  }
  assert.match(browserAdapter, /control_mode: config\.control_mode \?\? 1/);
});
