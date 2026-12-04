import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import ts from 'typescript';
import vm from 'node:vm';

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

function pollingFixture() {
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
  const request = (mode, connId, tags) => new Promise((resolve, reject) => {
    requests.push({ mode, connId, tags: Array.from(tags), start: now, resolve, reject });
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
          dcGetSourceLatest: (connId, tags) => request('source', connId, tags),
          dcGetLatest: (connId, tags) => request('destination', connId, tags),
        },
      };
      return {};
    },
  };
  realtimeModule.runInNewContext(context);
  return {
    requests,
    render(next = selection) {
      selection = next;
      cursor = 0;
      const state = context.exports.useProtocolRealtime(...selection);
      effects.splice(0).forEach((effect) => effect());
      return state;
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
