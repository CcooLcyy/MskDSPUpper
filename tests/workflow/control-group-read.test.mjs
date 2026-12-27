import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import {
  createControlGroupReader,
  controlGroupView,
  createControlRuntimePoller,
  readControlPair,
} from '../../src/components/control/control-group-read.ts';

const group = group_name => ({ config: { group_name } });

function fixture() {
  const requests = [];
  const errors = [];
  let current = true;
  const reader = createControlGroupReader(() => {
    const request = Promise.withResolvers();
    requests.push(request);
    return request.promise;
  }, () => current, error => errors.push(error));
  const stop = reader.subscribe(() => {});
  return { reader, errors, requests, stop, switchDevice: () => { current = false; },
    view: () => controlGroupView(reader.getSnapshot()) };
}

test('控制组初次读取、失败和手动重试期间均不显示空列表，只有成功读取零组才允许新增', async t => {
  const f = fixture();
  t.after(f.stop);
  const blocked = { ready: false, visible: false, empty: false, stale: false };
  assert.deepEqual(f.view(), blocked);
  assert.equal(f.reader.getSnapshot().loading, true);
  await setImmediate();
  f.requests[0].reject(new Error('远程读取失败'));
  await setImmediate();
  assert.deepEqual(f.view(), blocked);
  assert.equal(f.reader.getSnapshot().loading, false);
  assert.equal(f.reader.getSnapshot().error, '远程读取失败');
  assert.deepEqual(f.errors, ['远程读取失败']);
  assert.equal(f.requests.length, 1);
  const retry = f.reader.refreshGroups();
  assert.deepEqual(f.view(), blocked);
  assert.equal(f.reader.getSnapshot().error, '远程读取失败');
  assert.equal(f.reader.canOperate(), false);
  f.requests[1].resolve([]);
  await retry;
  assert.deepEqual(f.view(), { ready: true, visible: true, empty: true, stale: false });
  assert.equal(f.reader.getSnapshot().error, null);
  assert.equal(f.reader.canOperate(), true);
});

test('控制组刷新失败保留已选组并禁止写操作，恢复后优先保留选择，旧组消失时回到首组', async t => {
  const f = fixture();
  t.after(f.stop);
  await setImmediate();
  f.requests[0].resolve([group('甲'), group('乙')]);
  await setImmediate();
  f.reader.selectGroup('乙');
  const refresh = f.reader.refreshGroups();
  assert.equal(f.reader.canOperate(), false);
  f.requests[1].reject('超时');
  await refresh;
  assert.equal(f.reader.canOperate(), false);
  assert.deepEqual(f.view(), { ready: false, visible: true, empty: false, stale: true });
  assert.equal(f.reader.getSnapshot().selectedGroupName, '乙');
  assert.equal(f.reader.getSnapshot().groups.length, 2);
  const retry = f.reader.refreshGroups();
  assert.equal(f.reader.canOperate(), false);
  assert.equal(f.reader.getSnapshot().error, '超时');
  f.requests[2].resolve([group('丙'), group('乙')]);
  await retry;
  assert.equal(f.reader.getSnapshot().selectedGroupName, '乙');
  assert.equal(f.reader.canOperate(), true);
  const next = f.reader.refreshGroups('已删除');
  f.requests[3].resolve([group('丙')]);
  await next;
  assert.equal(f.reader.getSnapshot().selectedGroupName, '丙');
  assert.equal(f.view().empty, false);
});

test('切换模式后的控制组回读优先于先发的列表查询，后者不能覆盖新状态', async t => {
  const f = fixture();
  t.after(f.stop);
  await setImmediate();
  f.requests[0].resolve([{ ...group('甲'), remote_enabled: true }]);
  await setImmediate();
  const refresh = f.reader.refreshGroups();
  f.reader.setGroups(previous => previous.map(item => ({ ...item, remote_enabled: false })));
  f.requests[1].resolve([{ ...group('甲'), remote_enabled: true }]);
  await refresh;
  assert.equal(f.reader.getSnapshot().groups[0].remote_enabled, false);
  assert.equal(f.reader.canOperate(), true);
});

test('已确认空列表的下次刷新失败时撤回空状态与新增引导', async t => {
  const f = fixture();
  t.after(f.stop);
  await setImmediate();
  f.requests[0].resolve([]);
  await setImmediate();
  assert.equal(f.view().empty, true);
  const refresh = f.reader.refreshGroups();
  assert.equal(f.view().visible, false);
  f.requests[1].reject(new Error('通信中断'));
  await refresh;
  assert.equal(f.view().empty, false);
  assert.equal(f.reader.canOperate(), false);
});

test('控制组刷新只接纳最后一次请求，换设备及离开页面后不发布迟到结果或错误', async t => {
  const f = fixture();
  t.after(f.stop);
  await setImmediate();
  const superseded = f.reader.refreshGroups();
  const current = f.reader.refreshGroups('乙');
  f.requests[2].resolve([group('甲'), group('乙')]);
  await current;
  f.requests[0].resolve([group('迟到')]);
  f.requests[1].reject('迟到错误');
  await superseded;
  assert.equal(f.reader.getSnapshot().selectedGroupName, '乙');
  const pending = f.reader.refreshGroups();
  const before = f.reader.getSnapshot();
  f.switchDevice();
  f.requests[3].reject('上台设备错误');
  await pending;
  assert.equal(f.reader.getSnapshot(), before);
  assert.deepEqual(f.errors, []);
  assert.equal(f.reader.canOperate(), false);
  const other = fixture();
  await setImmediate();
  other.stop();
  other.requests[0].resolve([group('已卸载')]);
  await setImmediate();
  assert.equal(other.view().visible, false);
});

test('控制组启停后的延时确认随页面一起取消，严格模式重挂不会重复初刷', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.stop();
  const stop = f.reader.subscribe(() => {});
  await setImmediate();
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve([group('甲')]);
  await setImmediate();
  const next = f.reader.confirmGroupState();
  f.requests[1].resolve([group('甲')]);
  await next;
  t.mock.timers.tick(1000);
  assert.equal(f.requests.length, 3);
  f.requests[2].resolve([group('甲')]);
  await setImmediate();
  const last = f.reader.confirmGroupState();
  f.requests[3].resolve([group('甲')]);
  await last;
  stop();
  t.mock.timers.tick(3000);
  assert.equal(f.requests.length, 4);
});

test('运行点值双路读取有一路先失败时等待另一路结束，跨组只启动最新一轮，卸载后停止', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const slow = Promise.withResolvers();
  const poller = createControlRuntimePoller();
  const calls = [];
  const stop = poller.start(async () => {
    calls.push('甲');
    await assert.rejects(readControlPair(Promise.reject(new Error('源端失败')), slow.promise), /源端失败/);
  });
  await setImmediate();
  t.mock.timers.tick(8000);
  poller.refresh();
  assert.deepEqual(calls, ['甲']);
  stop();
  const stopSecond = poller.start(async () => { calls.push('乙'); });
  stopSecond();
  const foreground = [];
  const stopThird = poller.start(async (manual) => { calls.push('丙'); foreground.push(manual); });
  slow.resolve([]);
  await setImmediate();
  assert.deepEqual(calls, ['甲', '丙']);
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.deepEqual(calls, ['甲', '丙', '丙']);
  await poller.refresh();
  assert.deepEqual(foreground, [true, false, true]);
  stopThird();
  t.mock.timers.tick(4000);
  poller.refresh();
  assert.equal(calls.length, 4);
  assert.deepEqual(await readControlPair(Promise.resolve('目的'), Promise.resolve('源')), ['目的', '源']);
});

test('摘要列表只取选中组详情，旧设备全量结果复用，换组的迟到详情不得覆盖新一轮读取', async t => {
  const summary = name => ({ config: { group_name: name }, summary_only: true });
  const calls = [];
  const pending = Promise.withResolvers();
  const reader = createControlGroupReader(async () => [summary('甲'), summary('乙'), { config: { group_name: '旧' } }],
    () => true, assert.fail, async name => {
      calls.push(name);
      if (name === '乙') return pending.promise;
      return { config: { group_name: name, members: [1] }, summary_only: false };
    });
  t.after(reader.subscribe(() => {}));
  await setImmediate();
  assert.deepEqual(calls, ['甲']);
  assert.deepEqual(reader.getSnapshot().groups[0].config.members, [1]);
  reader.selectGroup('旧');
  assert.deepEqual(calls, ['甲']);
  reader.selectGroup('乙');
  assert.equal(reader.canOperate(), false);
  await reader.refreshGroups('甲');
  pending.resolve({ config: { group_name: '乙' } });
  await setImmediate();
  assert.deepEqual(calls, ['甲', '乙', '甲']);
  assert.equal(reader.getSnapshot().selectedGroupName, '甲');
  assert.equal(reader.canOperate(), true);
});

test('组详情与摘要的连接不同则保留上一组，只读等待重试，刷新后重试请求的组', async t => {
  const summary = (name, id) => ({ config: { group_name: name }, conn_id: id, summary_only: true });
  const names = [];
  const errors = [];
  const reader = createControlGroupReader(async () => [summary('甲', 3), summary('乙', 4)],
    () => true, error => errors.push(error), async name => {
      names.push(name);
      return { config: { group_name: name }, conn_id: names.length === 3 ? 4 : 3 };
    });
  t.after(reader.subscribe(() => {}));
  await setImmediate();
  reader.selectGroup('乙');
  await setImmediate();
  assert.equal(reader.canOperate(), false);
  assert.equal(reader.getSnapshot().selectedGroupName, '甲');
  assert.match(errors[0], /归属/);
  await reader.refreshGroups();
  assert.deepEqual(names, ['甲', '乙', '乙']);
  assert.equal(reader.canOperate(), true);
  assert.equal(reader.getSnapshot().selectedGroupName, '乙');
});
