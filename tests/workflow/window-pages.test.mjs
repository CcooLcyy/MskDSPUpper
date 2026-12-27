import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../../src/components/use-window-pages.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
}).outputText;

async function fixture(total = 10000) {
  const requests = [];
  const timers = new Map();
  const document = new EventTarget();
  document.visibilityState = 'visible';
  const context = { exports: {}, require: () => ({}), document, window: {
    setTimeout(cb) { const id = Symbol(); timers.set(id, cb); return id; },
    clearTimeout(id) { timers.delete(id); },
  } };
  vm.runInNewContext(code, context);
  const controller = context.exports.createWindowPages({
    initialSize: 10, enabled: true,
    read: (offset, limit) => new Promise((resolve, reject) => requests.push({ offset, limit, resolve, reject })),
  });
  const stop = controller.subscribe(() => {});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  return {
    ...controller, stop, requests,
    async flush() {
      for (const [id, cb] of [...timers]) if (timers.delete(id)) cb();
      await tick();
    },
    async answer(revision = '1') {
      const { offset, limit, resolve } = requests.at(-1);
      resolve({ total, revision, items: Array.from({ length: Math.min(limit, total - offset) }, (_, i) => offset + i) });
      await tick();
    },
    async fail() { requests.at(-1).reject(new Error('断线')); await tick(); },
  };
}

test('首读规模独立于总数，停留不继续遍历，半屏内滑动复用缓冲', async () => {
  for (const total of [1000, 10000]) {
    const f = await fixture(total);
    assert.equal(f.requests[0].limit, 10);
    await f.answer();
    assert.equal(f.getSnapshot().total, total);
    f.show(0, 9);
    await f.flush();
    assert.equal(f.requests[1].offset, 10);
    await f.answer();
    assert.equal(f.getSnapshot().items.size, 20);
    f.show(4, 13);
    await f.flush();
    assert.equal(f.requests.length, 2);
    f.show(6, 15);
    await f.flush();
    assert.equal(f.requests[2].offset, 20);
    await f.answer();
    assert.equal(f.getSnapshot().items.get(25), 25);
    f.stop();
  }
});

test('连续跳转只请求落点，先读当前屏，再补两侧，淘汰远处的内容', async () => {
  const f = await fixture();
  await f.answer();
  f.show(300, 309);
  f.show(600, 609);
  f.show(900, 909);
  await f.flush();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].offset, 900);
  await f.answer();
  await f.answer();
  await f.answer();
  assert.deepEqual([...f.getSnapshot().items.keys()].sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => 890 + i));
  f.stop();
});

test('错误保留原数据，重试跨版本时不拼表，销毁后丢弃在途结果', async () => {
  const f = await fixture();
  await f.answer();
  f.show(0, 9);
  await f.flush();
  await f.fail();
  assert.match(f.getSnapshot().error, /断线/);
  assert.equal(f.getSnapshot().items.get(0), 0);
  f.retry();
  await f.answer('2');
  assert.equal(f.getSnapshot().items.has(0), false);
  const before = f.getSnapshot();
  f.stop();
  await f.answer('2');
  assert.equal(f.getSnapshot(), before);
});

test('在途旧窗口失败不覆盖新落点或阻塞后续补页', async () => {
  const f = await fixture();
  await f.answer();
  f.show(100, 109);
  await f.flush();
  f.show(200, 209);
  await f.flush();
  assert.equal(f.requests.length, 2);
  await f.fail();
  assert.equal(f.getSnapshot().error, null);
  assert.equal(f.requests.at(-1).offset, 200);
  await f.answer();
  assert.equal(f.getSnapshot().items.get(200), 200);
  f.stop();
});

test('大窗口刷新优先可见区域，不先清空当前页去补上方缓冲', async () => {
  const f = await fixture();
  await f.answer();
  f.show(500, 609);
  await f.flush();
  await f.answer();
  await f.answer();
  await f.answer();
  f.refresh();
  assert.equal(f.requests.at(-1).offset, 500);
  await f.answer();
  assert.equal(f.getSnapshot().items.get(609), 609);
  f.stop();
});

test('已有错误后重试还在途中，跳到别处仍优先填充新窗口', async () => {
  const f = await fixture();
  await f.answer();
  f.show(0, 9);
  await f.flush();
  await f.fail();
  f.retry();
  f.show(700, 709);
  await f.flush();
  assert.equal(f.requests.at(-1).offset, 10);
  await f.fail();
  assert.equal(f.requests.at(-1).offset, 700);
  await f.answer();
  assert.equal(f.getSnapshot().items.get(700), 700);
  assert.equal(f.getSnapshot().error, null);
  f.stop();
});
