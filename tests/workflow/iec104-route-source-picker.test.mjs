import assert from 'node:assert/strict';
import test from 'node:test';
import { canChooseRouteSource, createRouteSourceReader, readRouteSourceSnapshots } from '../../src/pages/IEC104/route-source-readings.ts';

const rtu = { module_name: 'ModbusRTU', conn_name: '逆变器 01', conn_id: 7 };
const tcp = { ...rtu, module_name: 'ModbusTCP', conn_id: 8 };
const point = { ...rtu, tag: '有功' };
const directory = async () => ({ items: [rtu, tcp], total: 2 });

test('104 来源候选排除本连接、旧编号复用和控制编排内部连接，其他模块同名连接可选', () => {
  const target = { connId: 9, connName: rtu.conn_name };
  assert.equal(canChooseRouteSource(rtu, target), true);
  assert.equal(canChooseRouteSource({ ...rtu, module_name: 'IEC104' }, target), false);
  assert.equal(canChooseRouteSource({ ...rtu, conn_id: 9 }, target), false);
  assert.equal(canChooseRouteSource({
    module_name: 'ControlOrchestrator', conn_name: 'control-orchestrator', conn_id: 3,
  }, target), false);
});

test('同一来源连接合并查询，旧端点按模块和连接名补齐编号，保留零值、坏品质与缺值', async () => {
  const calls = [];
  const zero = { conn_id: 7, tag: '有功', value: { type: 'Double', value: 0 }, quality: 2, ts_ms: 1234 };
  const result = await readRouteSourceSnapshots([
    point, { ...point, tag: '无功' }, { ...point, conn_id: undefined }, { ...tcp, tag: '有功' },
  ], async query => {
    assert.deepEqual(query.connNames, ['逆变器 01']);
    assert.equal(query.hideInternal, true);
    return directory();
  }, async (id, tags) => {
    calls.push([id, tags]);
    if (id === 8) throw new Error('连接超时');
    return [zero];
  });
  assert.deepEqual(calls, [[7, ['有功', '无功']], [8, ['有功']]]);
  assert.deepEqual(result[0].update, zero);
  assert.equal(result[1].update, undefined);
  assert.equal(result[1].error, undefined);
  assert.deepEqual(result[2].update, zero);
  assert.match(result[3].error, /连接超时/);
});

test('来源编号复用、目录重名、响应归属异常都不能显示成正常值或未采集', async () => {
  const stale = await readRouteSourceSnapshots([{ ...point, conn_id: 8 }], directory, async () => assert.fail());
  assert.match(stale[0].error, /连接/);
  const duplicate = await readRouteSourceSnapshots([point], async () => ({
    items: [rtu, { ...rtu, conn_id: 5 }], total: 2,
  }), async () => assert.fail());
  assert.match(duplicate[0].error, /连接/);
  const mismatched = await readRouteSourceSnapshots([point], directory, async () => [{ conn_id: 8, tag: '有功' }]);
  assert.match(mismatched[0].error, /响应/);
});

test('切换设备时中止后续读，丢弃已经发出的源值响应', async () => {
  let active = true;
  const isCurrent = () => active;
  const first = await readRouteSourceSnapshots([point], async () => {
    active = false;
    return directory();
  }, async () => assert.fail(), isCurrent);
  assert.equal(first, null);
  active = true;
  const second = await readRouteSourceSnapshots([point], directory, async () => {
    active = false;
    return [];
  }, isCurrent);
  assert.equal(second, null);
});

test('多行预览共用单个时钟，滚动后同名行不接收旧结果，隐藏与销毁停止读取', async t => {
  const timers = new Map();
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  globalThis.window = {
    setTimeout(callback) { const key = Symbol(); timers.set(key, callback); return key; },
    clearTimeout(key) { timers.delete(key); },
  };
  t.after(() => {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  });
  const fire = () => {
    assert.equal(timers.size, 1);
    const [key, read] = [...timers][0];
    timers.delete(key);
    return read();
  };
  const old = Promise.withResolvers();
  const calls = [];
  const values = [];
  const reader = createRouteSourceReader(directory, async (id, tags) => {
    calls.push([id, tags]);
    return calls.length === 1 ? old.promise : [{ conn_id: id, tag: '有功', sequence: 2 }];
  }, () => true);
  const removeFirst = reader.subscribe(point, row => values.push(row));
  const removeOther = reader.subscribe({ ...point, tag: '无功' }, row => values.push(row));
  const firstRead = fire();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [[7, ['有功', '无功']]]);
  removeFirst();
  removeOther();
  const stop = reader.subscribe(point, row => values.push(row));
  reader.retry();
  assert.equal(timers.size, 0);
  old.resolve([{ conn_id: 7, tag: '有功', sequence: 1 }]);
  await firstRead;
  assert.deepEqual(values, []);
  await fire();
  assert.deepEqual(values.map(row => row.update.sequence), [2]);
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(timers.size, 0);
  document.visibilityState = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(timers.size, 1);
  stop();
  assert.equal(timers.size, 0);
});
