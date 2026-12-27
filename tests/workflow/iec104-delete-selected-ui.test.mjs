import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { selectPointRange } from '../../src/pages/IEC104/point-selection.ts';

const pageSource = readFileSync(new URL('../../src/pages/IEC104/index.tsx', import.meta.url), 'utf8');

// 验证 IEC104 批量删除只移除勾选点位，并通过现有点表覆盖保存入口提交。
test('IEC104 支持删除选中点位并保留未选中点位', () => {
  assert.match(pageSource, /const handleDeleteSelectedPoints = useCallback/);
  assert.match(pageSource, /const selectedTags = new Set\(selectedPointTags\)/);
  assert.match(pageSource, /const selectedPoints = points\.filter\(\(point\) => selectedTags\.has\(point\.tag\)\)/);
  assert.match(pageSource, /const newPoints = points\.filter\(\(point\) => !selectedTags\.has\(point\.tag\)\)/);
  assert.match(pageSource, /runSelectedLinkStopped\(\(\) => api\.iec104UpsertPointTable\(selectedConn, newPoints, true, writeGuard\(\)\)\)/);
  assert.match(pageSource, /setSelectedPointTags\(\[\]\)/);
});

// 验证删除点位入口合并为下拉菜单，并保留全部删除/选中删除两种选项。
test('IEC104 删除点位下拉菜单提供两种删除范围', () => {
  assert.match(pageSource, /const pointDeleteMenuItems: MenuProps\['items'\] = \[/);
  assert.match(pageSource, /key: 'all',[\s\S]*label: '删除全部点位'/);
  assert.match(pageSource, /key: 'selected',[\s\S]*label: `删除选中点位/);
  assert.match(pageSource, /menu=\{\{ items: pointDeleteMenuItems, onClick: handlePointDeleteMenuClick \}\}/);
  assert.match(pageSource, /<Button danger size="small" icon=\{<DeleteOutlined \/>\} disabled=\{pointDeleteDisabled\}>[\s\S]*删除点位/);
});

// 验证下拉菜单选择后统一通过受控确认框执行对应删除操作。
test('IEC104 删除点位下拉菜单沿用二次确认', () => {
  assert.match(pageSource, /const \[pointDeleteConfirmMode, setPointDeleteConfirmMode\] = usePointTableState<PointDeleteMode \| null>\(pointTableOwner, null\)/);
  assert.match(pageSource, /if \(key === 'all' \|\| key === 'selected'\) \{[\s\S]*setPointDeleteConfirmMode\(key\)/);
  assert.match(pageSource, /title=\{pointDeleteConfirmMode === 'all' \? '确认删除全部点位？' : '确认删除选中点位？'\}/);
  assert.match(pageSource, /const pointDeleteConfirmDisabled = pointDeleteConfirmMode === 'selected' \? selectedPointDeleteDisabled : pointDeleteDisabled/);
  assert.match(pageSource, /open=\{pointDeleteConfirmMode !== null && !pointDeleteConfirmDisabled\}/);
  assert.match(pageSource, /okButtonProps=\{\{ disabled: pointDeleteConfirmDisabled \}\}\s*onConfirm=\{handlePointDeleteConfirm\}/);
  assert.match(pageSource, /const handlePointDeleteConfirm = useCallback\([\s\S]*handleDeleteAllPoints\(\)[\s\S]*handleDeleteSelectedPoints\(\)/);
});

// 复用页面的实际处理函数，模拟自动换连接后才送达的旧弹窗确认事件。
test('IEC104 旧连接或未确认点表的删除回调不下发，当前连接只执行所选范围', () => {
  const handler = pageSource.match(/const handlePointDeleteConfirm = useCallback\((\(\) => \{[\s\S]*?\n  \}), \[/);
  assert.ok(handler);
  for (const mode of ['all', 'selected']) {
    for (const [current, disabled] of [[false, false], [true, true], [true, false]]) {
      const calls = [];
      const confirm = vm.runInNewContext(handler[1], {
        pointDeleteConfirmMode: mode,
        setPointDeleteConfirmMode: next => calls.push(next),
        pointTableOwner: { isCurrent: () => current },
        pointDeleteConfirmDisabled: disabled,
        handleDeleteAllPoints: () => calls.push('all'),
        handleDeleteSelectedPoints: () => calls.push('selected'),
      });
      confirm();
      assert.deepEqual(calls, current && !disabled ? [null, mode] : [null]);
    }
  }
});

test('跨缓冲区按稳定标签连选，保留筛选外选择并遵循降序业务行', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => ({ tag: 'P' + (1000 - i) }));
  const selected = selectPointRange(rows, ['B', 'P970'], 'P970', 'P918', true);
  assert.deepEqual(selected, ['B', ...rows.slice(30, 83).map(item => item.tag)]);
  const removed = selectPointRange(rows, selected, 'P918', 'P970', false);
  assert.deepEqual(removed, ['B']);
  assert.deepEqual(selectPointRange(rows, ['B'], 'gone', 'P970', true), ['B']);
});
