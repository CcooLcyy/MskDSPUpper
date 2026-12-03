import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const router = read('../../src/router.tsx');
const layout = read('../../src/layouts/MainLayout.tsx');
const page = read('../../src/pages/AlertsLogs/index.tsx');
const adapter = read('../../src/adapters/tauri.ts');
const command = read('../../src-tauri/src/commands/alarms.rs');

test('告警日志菜单进入设备告警页并可跳转远程运维查看原始日志', () => {
  assert.match(router, /path: 'alerts-logs'[\s\S]*<AlertsLogsPage\s*\/>/);
  assert.match(layout, /key: '\/alerts-logs',[\s\S]*requires: 'runtime.read'/);
  assert.doesNotMatch(layout, /const parentMenuKeys[^\n]*'\/alerts-logs'/);
  assert.match(page, /to="\/remote-ops"/);
});

test('按设备目标代次查询和确认，切换设备重建页面状态', () => {
  assert.match(page, /<DeviceAlarms key=\{revision\}/);
  assert.match(page, /api\.acknowledgeAlarm\(alarm\.id, targetRevision\)/);
  assert.match(adapter, /acknowledgeAlarm:[\s\S]*'acknowledge_alarm',[\s\S]*\{ id, targetRevision \}/);
  assert.match(command, /target_revision != target\.revision\.to_string\(\)/);
  assert.match(command, /platform_auth[\s\S]*\.status\(\)[\s\S]*\.username/);
});
