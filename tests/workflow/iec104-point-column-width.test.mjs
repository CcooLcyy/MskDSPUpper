import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  parsePointColumnWidths, pointColumnLayout, pointColumnWidth, pointWidthFromKey, MAX_POINT_COLUMN_WIDTH,
} from '../../src/pages/IEC104/point-column-width.ts';

const columns = [
  { key: 'tag', width: 180, fixed: 'left' },
  { key: 'ioa', width: 230 },
  { key: 'route_source', width: 222 },
  { key: 'action', width: 108, fixed: 'right' },
];

test('列宽按列标识和视图区分，重排列不串用，选择列始终占用 48 像素', () => {
  const widths = { 'config:route_source': 433, 'config:tag': 160, 'runtime:tag': 234 };
  const result = pointColumnLayout(columns, widths, 'config', 48, 720);
  assert.equal(result.scrollX, 48 + 160 + 230 + 433 + 108);
  assert.equal(result.items[2].width, 433);
  assert.equal(result.items[3].preference, undefined);
  const runtime = pointColumnLayout([columns[1], columns[0]], widths, 'runtime', 0, 450);
  assert.equal(runtime.items[1].width, 234);
  assert.equal(runtime.scrollX, 464);
});

test('窄窗优先留出内容区，放宽恢复固定列，不覆盖用户尺寸', () => {
  const widths = { 'config:tag': 350, 'config:route_source': 540 };
  const layout = width => pointColumnLayout(columns, widths, 'config', 48, width).items;
  assert.equal(layout(600)[0].fixed, 'left');
  assert.equal(layout(600)[3].fixed, undefined);
  assert.equal(layout(480)[0].fixed, undefined);
  assert.equal(layout(480)[0].width, 350);
  assert.equal(layout(1780)[0].fixed, 'left');
  assert.equal(layout(1780)[3].fixed, 'right');
  assert.equal(layout(1780)[2].width, 540);
  assert.deepEqual(widths, { 'config:tag': 350, 'config:route_source': 540 });
});

test('来源选择器和普通来源互不覆盖，异常存储值按默认列宽显示', () => {
  const widths = parsePointColumnWidths('{"config:route_source":150,"runtime:tag":"900","config:tag":-1}');
  assert.deepEqual(widths, { 'config:route_source': 150 });
  assert.deepEqual(parsePointColumnWidths('invalid'), {});
  assert.deepEqual(parsePointColumnWidths(null), {});
  const editColumns = [...columns.slice(0, 2), { key: 'route_source', width: 384 }];
  assert.equal(pointColumnLayout(editColumns, widths, 'editor', 0, 700).items[2].width, 384);
  assert.equal(pointColumnLayout(columns, widths, 'config', 48, 700).items[2].width, 150);
});

test('左右键调整列宽，Shift 扩大步长，按键与拖动使用一致的上下限', () => {
  assert.equal(pointColumnWidth(175.9, 80), 176);
  assert.equal(pointColumnWidth(-20, 80), 80);
  assert.equal(pointColumnWidth(8000, 80), MAX_POINT_COLUMN_WIDTH);
  assert.equal(pointWidthFromKey('ArrowRight', 180, 80, false), 196);
  assert.equal(pointWidthFromKey('ArrowLeft', 180, 80, true), 132);
  assert.equal(pointWidthFromKey('ArrowLeft', 100, 80, true), 80);
  assert.equal(pointWidthFromKey('ArrowRight', MAX_POINT_COLUMN_WIDTH, 80, true), MAX_POINT_COLUMN_WIDTH);
  assert.equal(pointWidthFromKey('Home', 180, 80, false), 80);
  assert.equal(pointWidthFromKey('End', 180, 80, false), MAX_POINT_COLUMN_WIDTH);
  assert.equal(pointWidthFromKey('Tab', 180, 80, false), undefined);
});
