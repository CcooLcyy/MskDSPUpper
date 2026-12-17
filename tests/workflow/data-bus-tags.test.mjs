import assert from 'node:assert/strict';
import test from 'node:test';
import { createTagDirectory, describeTagCount } from '../../src/pages/DataBus/tag-directory.ts';

const connections = Array.from({ length: 60 }, (_, index) => ({
  conn_id: index + 1, module_name: '设备', conn_name: String(index + 1),
  tag_count: index === 3 ? 614 : 2,
}));

test('60 个连接只读取目录和映射涉及的 3 个连接，并复用加载中的请求和结果', async () => {
  const calls = [];
  const directory = createTagDirectory(connections, async (id) => {
    calls.push(id);
    return { conn_id: id, tags: ['功率', '电压'] };
  });
  assert.equal(describeTagCount(connections[3], directory.getSnapshot()), '614 个标签');
  assert.deepEqual(calls, []);
  await Promise.all([directory.ensure([1]), directory.ensure([60, 4, 60]), directory.ensure([4, null, -1, 888])]);
  await directory.ensure([1, 4, 60]);
  assert.deepEqual(calls, [1, 60, 4]);
  assert.equal(describeTagCount(connections[3], directory.getSnapshot()), '2 个标签');
});

test('区分旧设备缺少计数、零标签和读取失败，失败允许重试且不丢失同批成功结果', async () => {
  const legacy = { ...connections[0], tag_count: undefined };
  const empty = { ...connections[1], tag_count: 0 };
  const calls = [];
  const directory = createTagDirectory([legacy, empty, connections[2]], async (id) => {
    calls.push(id);
    if (calls.length === 1) throw new Error('读取超时');
    return { conn_id: id, tags: ['功率'] };
  });
  assert.equal(describeTagCount(legacy, directory.getSnapshot()), '标签数待查询');
  assert.equal(describeTagCount(empty, directory.getSnapshot()), '0 个标签');
  await directory.ensure([1, 2, 3]);
  const failed = directory.getSnapshot();
  assert.equal(failed.tags.has(1), false);
  assert.ok(failed.failed.has(1));
  assert.deepEqual(failed.tags.get(2), []);
  assert.deepEqual(failed.tags.get(3), ['功率']);
  await directory.ensure([1, 2, 3]);
  assert.deepEqual(calls, [1, 3, 1]);
  assert.equal(directory.getSnapshot().failed.size, 0);
  assert.equal(describeTagCount(legacy, directory.getSnapshot()), '1 个标签');
  assert.ok(failed.failed.has(1), '已发布的快照不可变');
});

test('刷新目录后连接编号可被复用，迟到响应不覆盖新连接或重新核对过的标签', async () => {
  const old = Promise.withResolvers();
  const previous = createTagDirectory(connections, () => old.promise);
  const stale = previous.ensure([1]);
  const renamed = { ...connections[0], conn_name: '新连接' };
  const current = createTagDirectory([renamed], async (id) => ({ conn_id: id, tags: ['新标签'] }));
  await current.ensure([1]);
  previous.update([{ connection: connections[0], tags: ['旧连接已核对'] }]);
  old.resolve({ conn_id: 1, tags: ['旧标签'] });
  await stale;
  assert.deepEqual(previous.getSnapshot().tags.get(1), ['旧连接已核对']);
  assert.deepEqual(current.getSnapshot().tags.get(1), ['新标签']);
  current.update([{ connection: renamed, tags: ['已核对'] }]);
  await current.ensure([1]);
  assert.deepEqual(current.getSnapshot().tags.get(1), ['已核对']);
});

test('按样板选择多台设备合并通知，连接编号不符时不把错误数据当空标签', async () => {
  const directory = createTagDirectory(connections, async (id) => ({
    conn_id: id === 2 ? 3 : id, tags: [String(id)],
  }));
  let notifications = 0;
  const unsubscribe = directory.subscribe(() => { notifications++; });
  await directory.ensure([1, 2, 3]);
  const snapshot = directory.getSnapshot();
  assert.equal(notifications, 1);
  assert.deepEqual([...snapshot.failed], [2]);
  assert.equal(snapshot.tags.has(2), false);
  assert.deepEqual(snapshot.tags.get(3), ['3']);
  unsubscribe();
  await directory.ensure([4]);
  assert.equal(notifications, 1);
});

test('大站样板全选时排队中的读取可复用，离页后停止调度且不发布迟到结果', async () => {
  const release = Promise.withResolvers();
  const calls = [];
  const directory = createTagDirectory(connections, async (id) => {
    calls.push(id);
    await release.promise;
    return { conn_id: id, tags: ['功率'] };
  });
  let notifications = 0;
  directory.subscribe(() => { notifications++; });
  const first = directory.ensure(connections.map(({ conn_id }) => conn_id));
  const dispatched = calls.length;
  assert.ok(dispatched > 0 && dispatched <= 8);
  const queued = directory.ensure([60]);
  assert.equal(calls.length, dispatched);
  directory.cancelPending();
  release.resolve();
  await Promise.all([first, queued]);
  assert.equal(calls.length, dispatched);
  assert.equal(notifications, 0);
  await directory.ensure([60]);
  assert.equal(calls.at(-1), 60);
  assert.deepEqual(directory.getSnapshot().tags.get(60), ['功率']);
  assert.equal(notifications, 1);
});
