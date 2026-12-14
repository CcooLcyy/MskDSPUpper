import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseWorkspace, serializeWorkspace } from '../../src/offline/workspace/serialize.ts';
import { createEmptyWorkspace } from '../../src/offline/workspace/types.ts';
import { resolveIec104SoeEdit } from '../../src/pages/IEC104/batch-edit.ts';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const page = read('../../src/pages/IEC104/index.tsx');
const panel = read('../../src/pages/IEC104/SoeHistoryPanel.tsx');
const views = read('../../src/components/protocol/protocol-view.ts');
const switcher = read('../../src/components/protocol/ProtocolHeaderViewSwitcher.tsx');
const adapter = read('../../src/adapters/tauri.ts');
const mock = read('../../src/adapters/browser.ts');
const batch = read('../../src/pages/IEC104/BatchEditFields.tsx');

test('IEC104 页面在连接配置和报文日志之间提供 SOE 历史视图', () => {
  assert.match(views, /value: 'soe'/);
  assert.match(page, /currentView === 'soe'/);
  assert.match(page, /<SoeHistoryPanel connName=\{selectedConn\}/);
});

test('SOE 历史页签切换保留 SOE 视图标识', () => {
  assert.match(switcher, /normalizeProtocolView\(String\(nextValue\), includeSoe\)/);
});

test('SOE 历史页提供北京时间、筛选、5 秒刷新和两种导出', () => {
  assert.match(panel, /timeZone: 'Asia\/Shanghai'/);
  assert.match(panel, /window\.setInterval\([^\n]*5000/);
  assert.match(panel, /导出当前页/);
  assert.match(panel, /导出全部/);
  assert.match(panel, /acknowledged_filter/);
});

test('SOE 历史页按点表 IOA 显示点名并导出', () => {
  assert.match(page, /<SoeHistoryPanel connName=\{selectedConn\} points=\{points\}/);
  assert.match(panel, /pointNameByIoa/);
  assert.match(panel, /title: '名称'/);
  assert.match(panel, /'事件序号', 'IOA', '名称'/);
});

test('IEC104 SOE 查询在 Tauri 和浏览器适配器中均可用', () => {
  assert.match(adapter, /iec104QuerySoe:/);
  assert.match(adapter, /iec104_query_soe/);
  assert.match(mock, /iec104QuerySoe: async/);
  assert.match(mock, /before_event_sequence/);
});

test('点位和连接编辑提供各自的 SOE 开关，批量操作仅列出开启和关闭', () => {
  assert.match(page, /pointSoeAvailable \? \([\s\S]*?name="soe_enabled"/);
  const advanced = page.match(/<summary>高级设置<\/summary>[\s\S]*?<\/details>/)?.[0] ?? '';
  assert.match(advanced, /点值上送[\s\S]*?isLinkFormSlaveStation \? \([\s\S]*?name="soe_replay_enabled"/);
  assert.match(page, /重连后仅补传本次开启期间生成且未被主站确认的 SOE/);
  assert.match(batch, /toggleOptions = \[\{ label: '开启', value: 'on' \}, \{ label: '关闭', value: 'off' \}\]/);
  assert.match(batch, /aria-label="批量设置 SOE"[^\n]*placeholder="选择开启或关闭"\s*options=\{toggleOptions\}/);
});

test('连接关闭重连补传时，单点和批量 SOE 控件置灰', () => {
  assert.match(page, /soeReplayEnabled = selectedLink\?\.config\?\.soe_replay_enabled === true/);
  const field = page.match(/name="soe_enabled"[\s\S]*?<\/Form\.Item>/)?.[0] ?? '';
  assert.match(field, /<Switch disabled=\{pointSubmitting \|\| !soeReplayEnabled\}/);
  assert.match(page, /soeEditDisabledReason = soeReplayEnabled \? undefined/);
  assert.match(page, /<BatchEditFields[\s\S]*?soeEditDisabledReason=\{soeEditDisabledReason\}/);
  assert.match(batch, /soeLocked = soeEditDisabledReason !== undefined/);
  assert.match(batch, /aria-label="批量设置 SOE"[\s\S]*?disabled=\{disabled \|\| soeLocked/);
});

test('关闭补传时忽略 SOE 草稿并保留旧点缺省值，开启后可显式开关', () => {
  for (const saved of [true, false, undefined]) {
    assert.equal(resolveIec104SoeEdit(true, undefined, saved), saved);
    for (const draft of [true, false]) {
      assert.equal(resolveIec104SoeEdit(false, draft, saved), saved);
      assert.equal(resolveIec104SoeEdit(true, draft, saved), draft);
    }
  }
});

test('离线工作区保存和导入保留 SOE 开关以及旧点缺席字段', () => {
  const point = { tag: '遥信', ioa: 1, point_type: 2, business_type: 1 };
  const config = { conn_name: 'slave', role: 1, station_role: 2, soe_replay_enabled: true };
  const task = {
    link: { config },
    point_table: { conn_name: config.conn_name, points: [point, { ...point, tag: '新遥信', ioa: 2, soe_enabled: false }], replace: true },
  };
  const workspace = createEmptyWorkspace('SOE 配置测试', '2026-12-11T00:00:00Z');
  workspace.config.iec104.links = [task];
  const restored = parseWorkspace(serializeWorkspace(workspace));
  assert.deepEqual(restored.config.iec104.links, [task]);
});
