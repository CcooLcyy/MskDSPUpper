import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { backupDevices, backupVersions, turnBackupPage } from '../../src/utils/config-backup-history.ts';

test('本机直查目标，换机设备页排除目标，未连接时允许浏览全部授权原机', () => {
  const local = backupVersions('target');
  assert.deepEqual(local.query, { device_id: 'target', search: '', offset: 0 });
  assert.equal(local.back, undefined);
  assert.deepEqual(backupDevices('target', '  001  ').query,
    { exclude_device_id: 'target', search: '001', offset: 0 });
  assert.deepEqual(backupDevices().query, { exclude_device_id: '', search: '', offset: 0 });
});

test('设备和版本分页相互独立，更换原机保留设备搜索和页码，重新选择从首版开始', () => {
  const devices = turnBackupPage(backupDevices('target', '同名设备'), 1);
  const first = backupVersions('old-a', devices);
  const next = turnBackupPage(first, 1);
  assert.deepEqual(first.query, { device_id: 'old-a', search: '', offset: 0 });
  assert.deepEqual(next.query, { device_id: 'old-a', search: '', offset: 20 });
  assert.deepEqual(next.back.query, { exclude_device_id: 'target', search: '同名设备', offset: 20 });
  assert.deepEqual(backupVersions('old-b', next.back).query,
    { device_id: 'old-b', search: '', offset: 0 });
  assert.deepEqual(turnBackupPage(next, -1), first);
});

test('恢复目标和当前备份状态在滚动区外，恢复结果与历史共用下方可收缩区域', () => {
  const view = readFileSync(new URL('../../src/components/remote/ConfigBackup.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../src/pages/ModuleOps/index.css', import.meta.url), 'utf8');
  const [header, panel] = view.split('className="restore-panel"');
  assert.match(header, /className="restore-target"[\s\S]*当前备份状态/);
  assert.match(panel, /<RestoreStatus[\s\S]*<BackupHistory/);
  const body = css.match(/\.config-backup-drawer \.ant-drawer-body\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(body, /display:\s*grid;/);
  assert.match(body, /grid-template-rows:\s*auto minmax\(0,\s*1fr\);/);
  assert.match(body, /overflow:\s*hidden;/);
  assert.match(css, /\.restore-panel\s*\{[^}]*overflow:\s*auto;/);
  assert.doesNotMatch(css, /\.restore-target\s*(?:,[^{]*)?\{[^}]*position:\s*(?:sticky|fixed)/);
});
