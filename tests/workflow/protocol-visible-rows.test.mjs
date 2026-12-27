import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const read = path => readFileSync(new URL('../../src/' + path, import.meta.url), 'utf8');
const rowsSource = read('components/protocol/visible-point-rows.ts');

function fixture() {
  const document = new EventTarget();
  document.visibilityState = 'visible';
  const timers = new Map();
  let observer;
  class IntersectionObserver {
    targets = new Set();
    constructor(callback) { this.callback = callback; observer = this; }
    observe(row) { this.targets.add(row); }
    unobserve(row) { this.targets.delete(row); }
    disconnect() { this.targets.clear(); }
    report(...changes) {
      this.callback(changes.map(([target, isIntersecting]) => ({ target, isIntersecting })), this);
    }
  }
  const context = {
    document, IntersectionObserver, exports: {},
    require: () => ({}),
    window: {
      setTimeout(cb) { const id = Symbol(); timers.set(id, cb); return id; },
      clearTimeout(id) { timers.delete(id); },
    },
  };
  vm.runInNewContext(ts.transpileModule(rowsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText, context);
  const rows = context.exports.createVisiblePointRows();
  let changes = 0;
  const subscribe = () => rows.subscribe(() => changes++);
  const attach = (tag) => {
    const row = {};
    const detach = rows.observeTag({ dataset: { realtimeTag: tag }, closest: () => row });
    return { row, detach };
  };
  return {
    subscribe, attach, setOrder: rows.setOrder,
    current: () => observer,
    changes: () => changes,
    snapshot: rows.getSnapshot,
    tags: () => Array.from(rows.getSnapshot().tags),
    hide(hidden) {
      document.visibilityState = hidden ? 'hidden' : 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    },
    flush() {
      for (const [id, cb] of [...timers]) if (timers.delete(id)) cb();
    },
  };
}

test('按相交行合并可见点，滚动、筛选、折叠及虚拟行卸载不保留离屏标签', () => {
  const f = fixture();
  const a = f.attach(' P ');
  const b = f.attach('Q');
  const unsubscribe = f.subscribe();
  const c = f.attach('R');
  const duplicate = f.attach('Q');
  assert.equal(f.current().targets.size, 4);
  f.current().report([a.row, true], [b.row, true], [c.row, false], [duplicate.row, true]);
  f.flush();
  assert.deepEqual(f.tags(), [' P ', 'Q']);
  const session = f.snapshot().session;
  assert.equal(session.canRead(), true);
  b.detach();
  f.flush();
  assert.equal(f.changes(), 1);
  f.current().report([a.row, false]);
  f.current().report([c.row, true]);
  assert.equal(session.canRead(), false);
  f.flush();
  assert.equal(session.canRead(), true);
  assert.deepEqual(f.tags(), ['Q', 'R']);
  assert.equal(f.changes(), 2);
  assert.equal(f.snapshot().session, session);
  c.detach();
  duplicate.detach();
  f.current().report([c.row, true]);
  f.flush();
  assert.deepEqual(f.tags(), []);
  unsubscribe();
  assert.equal(f.current().targets.size, 0);
});

test('文档隐藏立即停查，重新显示后等待新的相交结果并隔离旧回调', () => {
  const f = fixture();
  const unsubscribe = f.subscribe();
  const { row } = f.attach('T');
  const old = f.current();
  old.report([row, true]);
  f.flush();
  const session = f.snapshot().session;
  f.hide(true);
  assert.deepEqual(f.tags(), []);
  assert.equal(session.canRead(), false);
  f.hide(false);
  old.report([row, true]);
  f.flush();
  assert.deepEqual(f.tags(), []);
  f.current().report([row, true]);
  f.flush();
  assert.deepEqual(f.tags(), ['T']);
  assert.notEqual(f.snapshot().session, session);
  assert.equal(session.canRead(), false);
  unsubscribe();
});

test('设备重连即使标签相同也重新首读，离开运行视图立即停查', () => {
  const f = fixture();
  const unsubscribe = f.subscribe();
  const { row } = f.attach('T');
  f.current().report([row, true]);
  f.flush();
  const before = f.snapshot().session;
  unsubscribe();
  assert.deepEqual(f.tags(), []);
  assert.equal(before.canRead(), false);
  const next = fixture();
  const stop = next.subscribe();
  const tag = next.attach('T');
  next.current().report([tag.row, true]);
  next.flush();
  assert.notEqual(next.snapshot().session, before);
  assert.deepEqual(next.tags(), ['T']);
  tag.detach();
  assert.deepEqual(next.tags(), []);
  stop();
});

test('四个协议页共用可见点查询，单点和数据块仅运行列注册观察', () => {
  for (const name of ['ModbusRTU', 'ModbusTCP', 'DLT645', 'IEC104']) {
    const page = read('pages/' + name + '/index.tsx');
    assert.match(page, /usePointTableOwner\(selectedConn, selectedLink\?\.conn_id, linkGeneration, pointLoadRequestRef\)/);
    assert.match(page, /const \[points, setPoints\] = usePointTableState<\w+Point\[\]>\(pointTableOwner, \[\]\)/);
    assert.match(page, /if \(selectedConn && pointTableOwner\) \{\s*void loadPoint(?:s|Table)\(selectedConn\)/);
    assert.match(page, /useVisiblePointRows\([\s\S]*?\? pointTableOwner : null,/);
    const gate = page.match(/useVisiblePointRows\(\s*([^,]+),/);
    assert.ok(gate, name);
    const pointTableOwner = { connName: 'A', connId: 7, generation: 1 };
    const evaluate = writing => vm.runInNewContext(gate[1], {
      currentView: 'config', pointTableReady: true, realtimeConnId: 7, pointsLoading: false, pointTableOwner, writing,
    });
    assert.equal(evaluate(false), pointTableOwner, name);
    assert.equal(evaluate(true), null, name);
    assert.match(page, /useProtocolRealtime\([\s\S]*?realtimeTags,[\s\S]*?realtimeSession/);
  }
  for (const name of ['ModbusRTU', 'DLT645']) {
    const table = read('pages/' + name + '/components/PointTable.tsx');
    assert.match(table, /tableView === 'runtime'[\s\S]*?observeTag/);
    assert.match(table, /data-realtime-tag/);
  }
  assert.match(read('pages/IEC104/index.tsx'), /pointTableView === 'runtime'[\s\S]*?data-realtime-tag/);
  assert.match(read('pages/IEC104/index.tsx'), /\[simulationSnapshot, setSimulationSnapshot\] = usePointTableState/);
  assert.match(read('pages/DLT645/index.tsx'), /\[blocks, setBlocks\] = usePointTableState/);
  assert.match(read('pages/DLT645/index.tsx'), /const writing = [^;]*templateApplying/);
  assert.match(read('pages/DLT645/index.tsx'), /setApplying=\{setTemplateApplying\}/);
});

test('按实际排序的上下窗口预取，低于半屏再补，快速跳转与过滤不会查询中间行', () => {
  const f = fixture();
  const tags = Array.from({ length: 100 }, (_, i) => 'T' + i);
  f.setOrder(tags);
  const rows = tags.map(tag => f.attach(tag));
  const stop = f.subscribe();
  const see = first => f.current().report(...rows.map(({ row }, i) => [row, i >= first && i < first + 10]));
  see(30);
  f.flush();
  assert.deepEqual(f.tags(), tags.slice(20, 50));
  see(34);
  f.flush();
  assert.equal(f.changes(), 1);
  see(36);
  f.flush();
  assert.deepEqual(f.tags(), tags.slice(26, 56));
  see(55);
  see(85);
  f.flush();
  assert.deepEqual(f.tags(), tags.slice(75));
  assert.equal(f.changes(), 3);
  f.setOrder(tags.slice(85, 95));
  f.flush();
  assert.deepEqual(f.tags(), tags.slice(85, 95));
  stop();
});
