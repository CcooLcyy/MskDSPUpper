import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import vm from 'node:vm';
import * as linkSync from '../../src/components/protocol/link-sync.ts';
import * as pointPage from '../../src/components/protocol/point-page.ts';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const realtimeSource = read('../../src/components/protocol/protocol-realtime.tsx');
const tauriAdapterSource = read('../../src/adapters/tauri.ts');
const browserAdapterSource = read('../../src/adapters/browser.ts');
const dataCenterCommandSource = read('../../src-tauri/src/commands/data_center.rs');
const dataCenterGrpcSource = read('../../src-tauri/src/grpc/data_center.rs');
const iec104Source = read('../../src/pages/IEC104/index.tsx');
const modbusSource = read('../../src/pages/ModbusRTU/index.tsx');
const dlt645Source = read('../../src/pages/DLT645/index.tsx');

// 验证协议实时值 Hook 和非 IEC104 从站页面保留 DataCenter 源端查询路径。
test('protocol realtime source latest path remains available', () => {
  assert.match(realtimeSource, /export function useProtocolRealtime\(/);
  assert.match(realtimeSource, /api\.dcGetSourceLatest\(/);
  assert.match(tauriAdapterSource, /dcGetSourceLatest:/);
  assert.match(browserAdapterSource, /dcGetSourceLatest:/);
  assert.match(dataCenterCommandSource, /pub async fn dc_get_source_latest\(/);
  assert.match(dataCenterGrpcSource, /get_source_latest\(/);
  assert.match(iec104Source, /useProtocolRealtime/);
  assert.match(modbusSource, /useProtocolRealtime/);
  assert.match(dlt645Source, /useProtocolRealtime/);
});

// 验证 IEC104 从站运行视图读取路由后的目的端最新值。
test('IEC104 slave runtime monitor uses destination latest query', () => {
  assert.match(realtimeSource, /export type ProtocolRealtimeQueryMode = 'source' \| 'destination'/);
  assert.match(realtimeSource, /mode === 'destination'/);
  assert.match(realtimeSource, /api\.dcGetLatest\(/);
  assert.match(realtimeSource, /dst_conn_id[\s\S]*dst_tag/);
  assert.match(iec104Source, /const realtimeQueryMode[\s\S]*isSlaveStationConfig\(selectedLink\?\.config\)/);
  assert.match(iec104Source, /useProtocolRealtime\([\s\S]*realtimeQueryMode/);
});

const realtimeModule = new vm.Script(ts.transpileModule(realtimeSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText);

function pollingFixture({ incremental = false } = {}) {
  const hooks = [];
  const effects = [];
  const requests = [];
  const timers = new Map();
  let cursor = 0;
  let now = 0;
  let updates = 0;
  let selection = [7, ['P'], 'source'];
  const dependenciesChanged = (slot, deps) => !slot || deps?.length !== slot.deps?.length
    || !deps || deps.some((dep, index) => !Object.is(dep, slot.deps[index]));
  const react = {
    useRef(initial) {
      return hooks[cursor++] ??= { current: initial };
    },
    useMemo(create, deps) {
      const index = cursor++;
      if (dependenciesChanged(hooks[index], deps)) hooks[index] = { deps, value: create() };
      return hooks[index].value;
    },
    useCallback(callback, deps) { return react.useMemo(() => callback, deps); },
    useLayoutEffect(effect, deps) { react.useEffect(effect, deps); },
    useState(initial) {
      const index = cursor++;
      const slot = hooks[index] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, (next) => {
        slot.value = typeof next === 'function' ? next(slot.value) : next;
        updates += 1;
      }];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!dependenciesChanged(hooks[index], deps)) return;
      effects.push(() => {
        hooks[index]?.dispose?.();
        hooks[index] = { deps, dispose: effect() };
      });
    },
  };
  const request = (mode, connId, tags, cursor) => new Promise((resolve, reject) => {
    requests.push({ mode, connId, tags: Array.from(tags), cursor, start: now, resolve, reject });
  });
  const context = {
    exports: {},
    console: { info() {} },
    performance: { now: () => now },
    window: {
      setTimeout(callback, delay) {
        const id = Symbol();
        timers.set(id, { callback, time: now + delay });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    require(name) {
      if (name === 'react') return react;
      if (name === 'antd') return { Typography: {}, Tag: () => null };
      if (name.includes('use-capability')) return { useCapability: () => true };
      if (name.includes('adapters')) return {
        api: {
          ...(incremental ? {
            dcReadVisiblePoints: (connId, tags, destination, cursor) =>
              request(destination ? 'destination' : 'source', connId, tags, cursor),
          } : {}),
          dcGetSourceLatest: (connId, tags) => request('source', connId, tags),
          dcGetLatest: (connId, tags) => request('destination', connId, tags),
        },
      };
      return {};
    },
  };
  realtimeModule.runInNewContext(context);
  const runHook = callback => {
    cursor = 0;
    const result = callback();
    effects.splice(0).forEach((effect) => effect());
    return result;
  };
  return {
    requests, react, runHook, clock: context.window,
    render(next = selection) {
      selection = next;
      return runHook(() => context.exports.useProtocolRealtime(...selection));
    },
    advance(ms) {
      const target = now + ms;
      for (const [id, { callback, time }] of [...timers].sort((left, right) => left[1].time - right[1].time)) {
        if (time > target) break;
        if (!timers.delete(id)) continue;
        now = time;
        callback();
      }
      now = target;
    },
    stateWrites: () => updates,
    unmount: () => hooks.forEach((slot) => slot.dispose?.()),
  };
}

// 复用实时查询的 Hook 和时钟，按实际协议的选择规则推进连接列表读取。
function linkPollingFixture(iec104 = false) {
  const { react, runHook, advance, clock, unmount } = pollingFixture();
  const window = Object.assign(new EventTarget(), clock);
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  let reconnect;
  const context = {
    exports: {}, window, document, queueMicrotask,
    require(name) {
      if (name === 'react') return react;
      if (name === './link-sync') return linkSync;
      if (name.includes('runtime-restart')) return { formatErrorText: String };
      if (name.includes('manager-runtime-events')) return {
        subscribeManagerRuntimeRefreshed: (fn) => { reconnect = fn; return () => { reconnect = undefined; }; },
      };
      throw new Error(name);
    },
  };
  vm.runInNewContext(ts.transpileModule(read('../../src/components/protocol/use-protocol-links.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText, context);
  const pending = [];
  const fetch = cursor => new Promise((resolve, reject) => pending.push({ cursor, resolve, reject }));
  let selected = null;
  const select = updater => { selected = updater(selected); };
  const render = (writing = false) => runHook(() => context.exports.useProtocolLinks(fetch, 3000, select, writing, iec104));
  return {
    render, pending, document, window, advance, unmount,
    get selected() { return selected; },
    get reconnect() { return reconnect; },
  };
}

test('列表单次在途，写入时暂停，失败时仅恢复读取失败的点表，重连必换代', async () => {
  const fixture = linkPollingFixture(true);
  const { render, pending, document, window, advance, unmount } = fixture;
  const snapshot = { cursor: 'a', full: true, removed_conn_ids: [], links: [
    { conn_id: 7, config: { conn_name: 'A' }, state: 2, connection_state: 3 },
  ] };
  const opening = render();
  assert.equal(opening.linksReady, false);
  assert.equal(opening.loading, true);
  await setImmediate();
  window.dispatchEvent(new Event('focus'));
  assert.equal(pending.length, 1);
  pending[0].resolve(snapshot);
  await setImmediate();
  assert.equal(fixture.selected, 'A');
  const first = render();
  assert.equal(first.linksReady, true);
  assert.equal(first.loading, false);
  assert.equal(first.linkGeneration, 0);
  render(true);
  advance(3000);
  assert.equal(pending.length, 1);
  render();
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  advance(10000);
  assert.equal(pending.length, 1);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(pending[1].cursor, 'a');
  pending[1].reject(new Error('网络异常'));
  await setImmediate();
  const stale = render();
  assert.equal(stale.links[0].connection_state, 0);
  assert.equal(stale.linksReady, false);
  assert.match(stale.refreshError, /网络异常/);
  assert.ok(stale.lastRefreshAt);
  advance(6000);
  assert.equal(pending[2].cursor, '');
  pending[2].resolve(snapshot);
  await setImmediate();
  assert.equal(render().linkGeneration, 0);
  assert.equal(render().linksReady, true);
  first.markPointTableFailure({ connName: 'A', connId: 7, isCurrent: () => true });
  advance(3000);
  pending[3].reject(new Error('断线'));
  await setImmediate();
  advance(6000);
  pending[4].resolve(snapshot);
  await setImmediate();
  assert.equal(render().linkGeneration, 1);
  fixture.reconnect();
  assert.equal(render().links.length, 0);
  assert.equal(render().linksReady, false);
  assert.equal(render().loading, true);
  assert.equal(pending[5].cursor, '');
  pending[5].resolve(snapshot);
  await setImmediate();
  assert.equal(render().linkGeneration, 2);
  fixture.reconnect();
  assert.equal(render().linksReady, false);
  assert.equal(pending[6].cursor, '');
  pending[6].reject(new Error('重连首读失败'));
  await setImmediate();
  const failed = render();
  assert.equal(failed.loading, false);
  assert.equal(failed.linksReady, false);
  assert.equal(failed.lastRefreshAt, null);
  assert.match(failed.refreshError, /重连首读失败/);
  const retry = failed.refreshLinks();
  void render().refreshLinks();
  assert.equal(pending.length, 8);
  assert.equal(render().loading, true);
  pending[7].resolve(snapshot);
  await retry;
  assert.equal(render().linkGeneration, 3);
  const removed = render(true).refreshLinks({ silent: true, deleted: 'A' });
  assert.equal(render().links.length, 0);
  pending[8].resolve({ cursor: 'b', full: false, removed_conn_ids: [7], links: [] });
  await removed;
  assert.equal(fixture.selected, null);
  assert.equal(render().linksReady, true);
  assert.equal(render().links.length, 0);
  unmount();
  advance(10000);
  assert.equal(fixture.reconnect, undefined);
  assert.equal(pending.length, 9);
});

test('RTU 恢复时不开放空表编辑，列表游标未变化也显示新进度，完成后接收增量', async () => {
  const fixture = linkPollingFixture();
  const { render, pending, advance, unmount } = fixture;
  const empty = { cursor: 'base', full: true, removed_conn_ids: [], links: [] };
  render();
  await setImmediate();
  pending[0].resolve({ ...empty, restore_progress: { processed: 0, total: 0 } });
  await setImmediate();
  assert.equal(render().restoreMessage, '正在恢复连接…');
  for (const processed of [0, 101, 134]) {
    advance(3000);
    assert.equal(pending.at(-1).cursor, 'base');
    pending.at(-1).resolve({ ...empty, full: false, restore_progress: { processed, total: 134 } });
    await setImmediate();
    const restoring = render();
    assert.equal(restoring.restoreMessage, `正在恢复连接 ${processed}/134`);
    assert.equal(restoring.loading, true);
    assert.equal(restoring.linksReady, false);
    assert.equal(restoring.refreshError, null);
  }
  assert.equal(pending.length, 4);
  advance(3000);
  const link = { conn_id: 1, config: { conn_name: '逆变器#01' }, state: 2 };
  pending[4].resolve({ ...empty, full: false, cursor: 'ready', links: [link], restore_progress: null });
  await setImmediate();
  const ready = render();
  assert.equal(ready.restoreMessage, undefined);
  assert.equal(ready.loading, false);
  assert.equal(ready.linksReady, true);
  assert.equal(ready.links[0], link);
  assert.equal(fixture.selected, '逆变器#01');
  unmount();
});

test('RTU 恢复中断显示读取失败，重连清除进度并忽略旧设备迟到响应，旧版空表仍可用', async () => {
  const fixture = linkPollingFixture();
  const { render, pending, advance, unmount } = fixture;
  const empty = { cursor: 'base', full: true, removed_conn_ids: [], links: [] };
  const restoring = { ...empty, restore_progress: { processed: 9, total: 12 } };
  render();
  await setImmediate();
  pending[0].resolve(restoring);
  await setImmediate();
  advance(3000);
  pending[1].reject(new Error('连接中断'));
  await setImmediate();
  assert.match(render().refreshError, /连接中断/);
  assert.equal(render().restoreMessage, undefined);
  assert.equal(render().linksReady, false);
  advance(6000);
  assert.equal(pending[2].cursor, '');
  pending[2].resolve(restoring);
  await setImmediate();
  assert.equal(render().restoreMessage, '正在恢复连接 9/12');
  advance(3000);
  fixture.reconnect();
  assert.equal(render().restoreMessage, undefined);
  pending[3].resolve(restoring);
  await setImmediate();
  assert.equal(render().restoreMessage, undefined);
  assert.equal(render().linksReady, false);
  assert.equal(pending[4].cursor, '');
  pending[4].resolve(empty);
  await setImmediate();
  assert.equal(render().links.length, 0);
  assert.equal(render().linksReady, true);
  assert.equal(render().loading, false);
  unmount();
});

test('点表按名称、ID 和重连代次隔离，普通状态刷新保持原表，旧读取和保存不能覆盖新表', () => {
  const { react, runHook, unmount } = pollingFixture();
  const context = { exports: {}, require: () => react };
  vm.runInNewContext(ts.transpileModule(read('../../src/components/protocol/point-table-owner.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText, context);
  const request = { current: 0 };
  const render = (name, id, generation) => runHook(() => {
    const owner = context.exports.usePointTableOwner(name, id, generation, request);
    const [rows, save] = context.exports.usePointTableState(owner, []);
    return { owner, rows, save };
  });
  const waiting = render('A', undefined, 0);
  assert.equal(waiting.owner, null);
  const first = render('A', 0, 0);
  first.save(['old']);
  waiting.save(['no owner']);
  const stable = render('A', 0, 0);
  assert.equal(stable.owner, first.owner);
  assert.deepEqual(stable.rows, ['old']);
  const pending = request.current;
  const recreated = render('A', 7, 0);
  assert.notEqual(request.current, pending);
  assert.deepEqual(recreated.rows, []);
  assert.equal(first.owner.isCurrent(), false);
  recreated.save(['new']);
  first.save(['late']);
  assert.deepEqual(render('A', 7, 0).rows, ['new']);
  const reconnected = render('A', 7, 1);
  assert.notEqual(reconnected.owner, recreated.owner);
  assert.deepEqual(reconnected.rows, []);
  reconnected.save(['other device']);
  assert.deepEqual(render('B', 7, 1).rows, []);
  const back = render('A', 7, 1);
  assert.notEqual(back.owner, reconnected.owner);
  reconnected.save(['stale']);
  assert.deepEqual(render('A', 7, 1).rows, []);
  back.save(['current']);
  assert.deepEqual(render('A', undefined, 1).rows, []);
  const restored = render('A', 7, 2);
  assert.deepEqual(restored.rows, []);
  unmount();
  assert.equal(restored.owner.isCurrent(), false);
});

// 复用连接归属和慢请求时钟，检查首读、首次空表和带旧值刷新失败的实际可写状态。
test('点表重试合并，首读成功前不可编辑，重读失败保留上次结果，切换连接丢弃迟到响应', async () => {
  const { react, runHook, unmount, stateWrites } = pollingFixture();
  const context = { exports: {}, require: () => react, console: { warn() {} } };
  vm.runInNewContext(ts.transpileModule(read('../../src/components/protocol/point-table-owner.ts'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText, context);
  const request = { current: 0 };
  const pending = [];
  let failedOwner = null;
  const mark = owner => { failedOwner = owner; };
  const render = (name = 'A', generation = 0) => runHook(() => {
    const owner = context.exports.usePointTableOwner(name, 7, generation, request);
    const [points, setPoints] = context.exports.usePointTableState(owner, []);
    const readPoints = async (connName, id) => {
      const rows = await new Promise((resolve, reject) => pending.push({ connName, resolve, reject }));
      if (id === request.current) setPoints(rows);
    };
    return { points, owner, ...context.exports.usePointTableRead(owner, request, mark, readPoints, '加载点表失败') };
  });
  const first = render();
  assert.equal(first.pointsLoading, true);
  assert.equal(first.pointTableReady, false);
  // StrictMode 会对相同 owner 先清理再挂载，同一毫秒失效的读取也不能吞掉下一次请求。
  void first.loadPoints('A');
  request.current += 1;
  const loading = first.loadPoints('A');
  void first.loadPoints('A');
  await setImmediate();
  assert.equal(pending.length, 1);
  pending[0].reject(new Error('网络中断'));
  await loading;
  const failure = render();
  assert.equal(failedOwner, first.owner);
  assert.equal(failure.pointsLoading, false);
  assert.equal(failure.pointTableReady, false);
  assert.match(failure.pointTableError, /网络中断/);
  const retry = failure.loadPoints('A');
  await setImmediate();
  pending[1].resolve([]);
  await retry;
  assert.equal(render().pointTableReady, true);
  assert.equal(render().points.length, 0);
  const refresh = render().loadPoints('A');
  await setImmediate();
  pending[2].resolve(['已保存点位']);
  await refresh;
  const disconnect = render().loadPoints('A');
  await setImmediate();
  pending[3].reject(new Error('超时'));
  await disconnect;
  assert.deepEqual(render().points, ['已保存点位']);
  assert.equal(render().pointTableReady, false);
  const late = render().loadPoints('A');
  await setImmediate();
  const changed = render('B');
  assert.equal(changed.points.length, 0);
  assert.equal(changed.pointsLoading, true);
  assert.equal(changed.pointTableError, null);
  void changed.loadPoints('B');
  const back = render('A', 1);
  const current = back.loadPoints('A');
  await setImmediate();
  assert.equal(pending.length, 5);
  pending[4].resolve(['旧连接']);
  await late;
  await setImmediate();
  assert.equal(pending.length, 6);
  assert.equal(pending[5].connName, 'A');
  assert.equal(render('A', 1).points.length, 0);
  unmount();
  const writes = stateWrites();
  pending[5].reject(new Error('卸载后失败'));
  await current;
  assert.equal(stateWrites(), writes);
});

test('协议实时轮询保持 500 ms 最短起点间隔，慢请求完成后立即继续', async () => {
  const { render, requests, advance } = pollingFixture();
  render();
  await setImmediate();
  assert.equal(requests[0].start, 0);
  advance(100);
  requests[0].resolve([]);
  await setImmediate();
  advance(399);
  assert.equal(requests.length, 1);
  advance(1);
  assert.equal(requests[1].start, 500);

  advance(650);
  assert.equal(requests.length, 2);
  requests[1].resolve([]);
  await setImmediate();
  assert.equal(requests.length, 2);
  advance(0);
  assert.equal(requests[2].start, 1150);
});

test('协议实时轮询失败后从完成时刻等待 500 ms 再重试', async () => {
  const { render, requests, advance } = pollingFixture();
  render();
  await setImmediate();
  advance(650);
  requests[0].reject(new Error('请求超时'));
  await setImmediate();
  assert.match(render().error, /请求超时/);
  advance(499);
  assert.equal(requests.length, 1);
  advance(1);
  assert.equal(requests[1].start, 1150);
  requests[1].resolve([]);
  await setImmediate();
  assert.equal(render().error, null);
});

test('实时值手动重读取消退避计时，不与慢请求叠加，卸载后不再发送', async () => {
  const { render, requests, advance, unmount } = pollingFixture({ incremental: true });
  render();
  requests[0].reject(new Error('断线'));
  await setImmediate();
  const { retry } = render();
  retry();
  retry();
  advance(1500);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].cursor, '');
  requests[1].resolve({ cursor: 'base', full: true, updates: [], removed: [], times: [] });
  await setImmediate();
  assert.equal(render().error, null);
  unmount();
  retry();
  advance(5000);
  assert.equal(requests.length, 2);
});

for (const [change, selection] of [
  ['连接', [8, ['P'], 'source']],
  ['查询方向', [7, ['P'], 'destination']],
  ['标签', [7, ['P', 'Q'], 'source']],
]) {
  test(`协议实时切换${change}时等待在途请求并丢弃旧结果`, async () => {
    const { render, requests, advance } = pollingFixture();
    render();
    await setImmediate();
    const oldPoint = { conn_id: 7, tag: 'P', value: { type: 'Int', value: 1 }, ts_ms: 1, quality: 1, sequence: 1 };
    requests[0].resolve([oldPoint]);
    await setImmediate();
    assert.equal(render().realtimeByTag.P.value.value, 1);

    advance(500);
    const switched = render(selection);
    assert.equal(switched.realtimeByTag.P, undefined);
    assert.equal(switched.loading, true);
    advance(50);
    assert.equal(requests.length, 2);

    requests[1].resolve([oldPoint]);
    await setImmediate();
    advance(0);
    assert.equal(requests.length, 3);
    assert.equal(render().realtimeByTag.P, undefined);
    const { connId, tags, mode, start } = requests[2];
    assert.deepEqual([connId, tags, mode, start], [...selection, 550]);
  });
}

test('协议实时查询禁用或卸载后停止调度并忽略迟到结果', async () => {
  const disabled = pollingFixture();
  disabled.render();
  await setImmediate();
  disabled.requests[0].resolve([]);
  await setImmediate();
  disabled.render([null, ['P'], 'source']);
  disabled.advance(1000);
  assert.equal(disabled.requests.length, 1);

  const unmounted = pollingFixture();
  unmounted.render();
  await setImmediate();
  unmounted.unmount();
  const writesBefore = unmounted.stateWrites();
  unmounted.requests[0].reject(new Error('迟到的响应'));
  await setImmediate();
  unmounted.advance(1000);
  assert.equal(unmounted.stateWrites(), writesBefore);
  assert.equal(unmounted.requests.length, 1);
});

const point = (tag, value = 1) => ({
  conn_id: 7, tag, value: { type: 'Int', value }, ts_ms: 100, quality: 1, sequence: 1,
});
const delta = (cursor, changes = {}) => ({ cursor, full: false, updates: [], removed: [], times: [], ...changes });

test('可见点首批、时间增量、移除、完整替换和无变化游标推进', async () => {
  const { render, requests, advance, stateWrites } = pollingFixture({ incremental: true });
  render([7, ['P', 'P', '', 'Q'], 'destination']);
  assert.equal(requests[0].mode, 'destination');
  assert.equal(requests[0].cursor, '');
  assert.deepEqual(requests[0].tags, ['P', 'Q']);
  requests[0].resolve(delta('first', { full: true, updates: [point('P'), point('Q'), point('X'), { ...point('P', 2), conn_id: 8 }] }));
  await setImmediate();
  const first = render();
  assert.equal(first.realtimeByTag.P.value.value, 1);
  assert.equal(first.realtimeByTag.X, undefined);
  const before = stateWrites();
  advance(500);
  assert.equal(requests[1].cursor, 'first');
  requests[1].resolve(delta('second'));
  await setImmediate();
  assert.equal(stateWrites(), before);
  assert.equal(render().realtimeByTag, first.realtimeByTag);
  advance(500);
  assert.equal(requests[2].cursor, 'second');
  requests[2].resolve(delta('third', { times: [{ tag: 'P', ts_ms: 101 }], removed: ['Q'] }));
  await setImmediate();
  const changed = render();
  assert.equal(changed.realtimeByTag.P.ts_ms, 101);
  assert.equal(changed.realtimeByTag.P.value, first.realtimeByTag.P.value);
  assert.equal(changed.realtimeByTag.Q, undefined);
  assert.equal(changed.realtimeRevisionByTag.Q, undefined);
  assert.deepEqual({ ...changed.realtimeRevisionByTag.P }, { value: 0, timestamp: 1, quality: 0 });
  advance(500);
  requests[3].resolve(delta('new', { full: true, updates: [point('Q', 4)] }));
  await setImmediate();
  assert.equal(render().realtimeByTag.P, undefined);
  assert.equal(render().realtimeByTag.Q.value.value, 4);
});

test('连续失败按完成时间退避并清游标，恢复后只保留完整快照中的点', async () => {
  const { render, requests, advance } = pollingFixture({ incremental: true });
  render();
  requests[0].resolve(delta('one', { full: true, updates: [point('P')] }));
  await setImmediate();
  advance(500);
  assert.equal(requests[1].cursor, 'one');
  for (const delay of [500, 1000, 2000, 4000, 8000, 8000]) {
    const count = requests.length;
    advance(200);
    requests.at(-1).reject(new Error('断线'));
    await setImmediate();
    assert.equal(render().realtimeByTag.P.value.value, 1);
    assert.match(render().error, /断线/);
    advance(delay - 1);
    assert.equal(requests.length, count);
    advance(1);
    assert.equal(requests.at(-1).cursor, '');
    assert.equal(requests.length, count + 1);
  }
  requests.at(-1).resolve(delta('recovered', { full: true }));
  await setImmediate();
  assert.equal(render().realtimeByTag.P, undefined);
  assert.equal(render().error, null);
  advance(500);
  assert.equal(requests.at(-1).cursor, 'recovered');
});

test('滚动保留同一视图重叠行，离开视图或重新选连接不带旧值和游标', async () => {
  const { render, requests, advance } = pollingFixture({ incremental: true });
  const session = { canRead: () => true };
  render([7, ['P', 'Q'], 'source', session]);
  requests[0].resolve(delta('old', { full: true, updates: [point('P'), point('Q')] }));
  await setImmediate();
  advance(500);
  const scrolled = render([7, ['P', 'R'], 'source', session]);
  assert.equal(scrolled.realtimeByTag.P.value.value, 1);
  assert.equal(scrolled.realtimeByTag.Q, undefined);
  assert.equal(scrolled.loading, false);
  assert.equal(requests.length, 2);
  requests[1].resolve(delta('late', { updates: [point('P', 9)] }));
  await setImmediate();
  assert.equal(requests[2].cursor, '');
  assert.deepEqual(requests[2].tags, ['P', 'R']);
  assert.equal(render().realtimeByTag.P.value.value, 1);
  requests[2].resolve(delta('fresh', { full: true, updates: [point('P', 3)] }));
  await setImmediate();
  assert.equal(render().realtimeByTag.P.value.value, 3);
  const hidden = render([7, [], 'source']);
  assert.equal(hidden.realtimeByTag.P, undefined);
  advance(1000);
  assert.equal(requests.length, 3);
  assert.equal(render([7, ['P'], 'source', { canRead: () => true }]).realtimeByTag.P, undefined);
  assert.equal(requests[3].cursor, '');
});

test('滚动尚未稳定时不继续请求旧标签，稳定后只首读新视口', async () => {
  const { render, requests, advance } = pollingFixture({ incremental: true });
  let settled = true;
  const session = { canRead: () => settled };
  render([7, ['P'], 'source', session]);
  requests[0].resolve(delta('first', { full: true, updates: [point('P')] }));
  await setImmediate();
  settled = false;
  advance(500);
  advance(500);
  assert.equal(requests.length, 1);
  settled = true;
  render([7, ['Q'], 'source', session]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].cursor, '');
  assert.deepEqual(requests[1].tags, ['Q']);
});

test('旧接口的目的端快照支持缺项清除且不向空视口发起查询', async () => {
  const { render, requests, advance } = pollingFixture();
  render([7, [], 'destination']);
  assert.equal(requests.length, 0);
  render([7, ['P'], 'destination']);
  requests[0].resolve([{ ...point('P'), dst_conn_id: 7, dst_tag: 'P', quality_flags: 0 }]);
  await setImmediate();
  assert.equal(render().realtimeByTag.P.value.value, 1);
  assert.equal(render().realtimeByTag.P.quality_flags, 0);
  advance(500);
  requests[1].resolve([]);
  await setImmediate();
  assert.equal(render().realtimeByTag.P, undefined);
});

test('缺少基线的增量不得作为完整首读，重试后品质位变化和空点值按原义保留', async () => {
  const { render, requests, advance } = pollingFixture({ incremental: true });
  render();
  requests[0].resolve(delta('unusable', { updates: [point('P')] }));
  await setImmediate();
  assert.match(render().error, /初始快照/);
  assert.equal(render().realtimeByTag.P, undefined);
  advance(500);
  assert.equal(requests[1].cursor, '');
  requests[1].resolve(delta('ok', { full: true, updates: [{ ...point('P'), value: null }] }));
  await setImmediate();
  assert.equal(render().realtimeByTag.P.value, null);
  advance(500);
  requests[2].resolve(delta('updated', { updates: [{ ...point('P'), value: null, quality_flags: 0 }] }));
  await setImmediate();
  assert.equal(render().realtimeByTag.P.quality_flags, 0);
  assert.equal(render().realtimeRevisionByTag.P.quality, 1);
});

test('点表订阅只通知变化的单元格，时间增量不重绘整页和预览值', async () => {
  const { render, requests, advance, stateWrites } = pollingFixture({ incremental: true });
  const session = { canRead: () => true };
  const { cells } = render([7, ['P', 'Q'], 'source', session, true]);
  const seen = [];
  const off = ['timestamp', 'value', 'quality'].map(field => cells.subscribe('P', field, () => seen.push(field)));
  requests[0].resolve(delta('a', { full: true, updates: [point('P'), point('Q')] }));
  await setImmediate();
  assert.equal(seen.length, 3);
  seen.length = 0;
  const writes = stateWrites();
  advance(500);
  requests[1].resolve(delta('b', { times: [{ tag: 'P', ts_ms: 999 }], updates: [point('Q', 2)] }));
  await setImmediate();
  assert.deepEqual(seen, ['timestamp']);
  assert.equal(stateWrites(), writes);
  assert.equal(cells.read('P').ts_ms, 999);
  off.forEach(dispose => dispose());
  advance(500);
  requests[2].resolve(delta('c', { removed: ['P'] }));
  await setImmediate();
  assert.equal(cells.read('P'), undefined);
  assert.deepEqual(seen, ['timestamp']);
  assert.notEqual(render([7, ['P'], 'source', { canRead: () => true }, true]).cells, cells);
});

test('实时查询不会为协议表体开启加载遮罩或重新挂载实时内容', () => {
  for (const source of [iec104Source, read('../../src/pages/ModbusRTU/components/PointTable.tsx'),
    read('../../src/pages/DLT645/components/PointTable.tsx')]) {
    const bodies = [...source.matchAll(/<(?:Iec104PointTable|Table)(?:<\w+>)?\s[\s\S]*?\/>/g)];
    assert.ok(bodies.length);
    for (const [body] of bodies) assert.doesNotMatch(body, /loading=\{[^}]*realtimeLoading/);
    assert.match(source, /<RealtimeCell/);
  }
  assert.match(iec104Source, /<Iec104PointTable[\s\S]*?loading=\{pointsLoading\}/);
  assert.match(read('../../src/pages/IEC104/PointTable.tsx'), /loading=\{loading && !points\.length\}/);
  assert.match(read('../../src/pages/ModbusRTU/components/PointTable.tsx'), /loading=\{pointsLoading && !page\.rows\.length\}/);
  const dlt = read('../../src/pages/DLT645/components/PointTable.tsx');
  for (const rows of ['single', 'groups']) assert.ok(dlt.includes('loading={pointsLoading && !' + rows + '.rows.length}'));
  assert.doesNotMatch(realtimeSource, /<span key=\{.protocol-realtime-/);
});

// 使用和连接重连、源端增量相同的 Hook 时钟，分别控制分页和完整数据的到达顺序。
function pointSourceFixture() {
  const { react, runHook, unmount } = pollingFixture();
  const load = (name, imports) => {
    const context = { exports: {}, require: id => id === 'react' ? react : imports[id] };
    vm.runInNewContext(ts.transpileModule(read('../../src/components/protocol/' + name + '.ts'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    }).outputText, context);
    return context.exports;
  };
  const ownerHooks = load('point-table-owner', {});
  const sourceHooks = load('use-point-source', { './point-table-owner': ownerHooks, './point-page.ts': pointPage });
  const request = { current: 1 };
  const calls = [];
  const get = (name, page) => new Promise(resolve => calls.push({ name, page, resolve }));
  const normalize = row => row;
  const render = (name = 'A', canAct = true) => runHook(() => {
    const owner = ownerHooks.usePointTableOwner(name, 7, 0, request);
    const [rows, setPoints] = ownerHooks.usePointTableState(owner, []);
    const source = sourceHooks.usePointSource({ owner, request, canAct, get, normalize, setPoints });
    return { rows, ...source };
  });
  const answer = async (revision = 'r1') => {
    const call = calls.at(-1);
    const offset = call.page?.offset ?? 0;
    const length = Math.min(1000 - offset, call.page?.limit ?? 1000);
    call.resolve({
      conn_name: call.name,
      points: Array.from({ length }, (_, index) => ({ tag: 'P' + (offset + index) })),
      page: { revision, offset, total: 1000, unfiltered_total: 1000, point_count: 1000, block_count: 0 },
    });
    await setImmediate();
  };
  const open = async () => {
    const first = render().readPoints('A', request.current);
    await answer();
    await first;
    return render();
  };
  return { calls, render, open, answer, unmount };
}

test('千点浏览仅取首页和跳转窗口，重复编辑只补读一次，保存带本次确认的修订', async () => {
  const f = pointSourceFixture();
  const first = await f.open();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].page.limit, 24);
  assert.equal(first.complete, false);
  assert.equal(first.rows.length, 0);
  assert.throws(first.writeGuard, /完整点表/);
  const home = await first.read({ offset: 0, limit: 24 });
  assert.equal(home.items.length, 24);
  assert.equal(f.calls.length, 1);
  const jump = first.read({ offset: 800, limit: 12 });
  await f.answer();
  assert.equal((await jump).items[0].tag, 'P800');
  assert.equal(f.calls.length, 2);
  let opened = 0;
  first.run(() => opened++);
  first.run(() => opened++);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].page, undefined);
  assert.equal(f.render().preparing, true);
  assert.equal(opened, 0);
  await f.answer();
  const full = f.render();
  assert.equal(opened, 1);
  assert.equal(full.rows.length, 1000);
  assert.equal(full.rows.at(-1).tag, 'P999');
  assert.equal(full.writeGuard().expectedRevision, 'r1');
  full.writeGuard().committed('r2');
  assert.equal(f.render().writeGuard().expectedRevision, 'r2');
  assert.equal(opened, 1);
  f.unmount();
});

test('整表补读期间切换连接、失去编辑条件或修订变更，均不重放旧操作', async () => {
  for (const reason of ['owner', 'blocked', 'revision']) {
    const f = pointSourceFixture();
    const initial = await f.open();
    let opened = 0;
    initial.run(() => opened++);
    const name = reason === 'owner' ? 'B' : 'A';
    f.render(name, reason !== 'blocked');
    await f.answer(reason === 'revision' ? 'r2' : 'r1');
    const current = f.render(name);
    assert.equal(current.complete, false);
    assert.equal(current.rows.length, 0);
    assert.equal(current.preparing, false);
    assert.throws(current.writeGuard, /完整点表/);
    if (reason === 'revision') assert.match(current.error, /已变化/);
    assert.equal(opened, 0);
    f.unmount();
  }
});
