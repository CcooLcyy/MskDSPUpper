import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveSplitLayout } from '../../src/components/layout/split-size.ts';
import { observeContentSize, observeWidthBreakpoints } from '../../src/components/layout/observe-size.ts';

const directory = { minSize: 220, maxSize: 440, preferredSize: 400, vertical: false };

test('分栏按本地宽度收窄，重新展开工作区恢复原目录宽度', () => {
  const layout = extent => resolveSplitLayout({ ...directory, extent });
  assert.deepEqual(layout(1024), { size: 400, limit: 440, stacked: false });
  assert.deepEqual(layout(620), { size: 250, limit: 250, stacked: false });
  // 220px 目录 + 10px 分隔条 + 360px 内容恰好放得下。
  assert.deepEqual(layout(590), { size: 220, limit: 220, stacked: false });
  assert.equal(layout(589).stacked, true);
  assert.equal(layout(1024).size, 400);
  assert.equal(layout(0).size, 400);
});

test('上下分栏为点表保留空间，低高度不把面板转换成左右目录', () => {
  const layout = extent => resolveSplitLayout({ ...directory, minSize: 240, vertical: true, extent });
  assert.deepEqual(layout(560), { size: 310, limit: 310, stacked: false });
  assert.deepEqual(layout(420), { size: 240, limit: 240, stacked: false });
  assert.equal(layout(850).size, 400);
});

function mockRegion(t) {
  const previousStyle = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle');
  const previousObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  t.after(() => {
    if (previousStyle) Object.defineProperty(globalThis, 'getComputedStyle', previousStyle);
    else delete globalThis.getComputedStyle;
    if (previousObserver) Object.defineProperty(globalThis, 'ResizeObserver', previousObserver);
    else delete globalThis.ResizeObserver;
  });
  const region = { clientWidth: 624, clientHeight: 430 };
  let notify;
  let disconnected = false;
  globalThis.getComputedStyle = () => ({
    paddingLeft: '8px', paddingRight: '16px', paddingTop: '10px', paddingBottom: '20px',
  });
  globalThis.ResizeObserver = class {
    constructor(callback) { notify = callback; }
    observe(element) { assert.equal(element, region); }
    disconnect() { disconnected = true; }
  };
  return {
    region,
    resize: (width, height) => notify([{ contentRect: { width, height } }]),
    isDisconnected: () => disconnected,
  };
}

test('首次测量扣除内边距，隐藏页签的零宽度不改变布局，卸载即停止观察', t => {
  const { region, resize, isDisconnected } = mockRegion(t);
  const measurements = [];
  const stop = observeContentSize(region, (width, height) => measurements.push([width, height]));
  resize(0, 0);
  resize(480, 360);
  assert.deepEqual(measurements, [[600, 400], [480, 360]]);
  stop();
  assert.equal(isDisconnected(), true);
});

test('拖动时只在跨过断点后切换表格布局，回到边界时恢复对应列', t => {
  const { region, resize } = mockRegion(t);
  const changes = [];
  const stop = observeWidthBreakpoints(region, [640, 320, 464], limit => changes.push(limit));
  for (const width of [598, 497, 464, 463, 423, 0, 319, 320, 639, 640, 641]) resize(width, 350);
  assert.deepEqual(changes, [464, 320, 0, 320, 464, 640]);
  stop();
});
