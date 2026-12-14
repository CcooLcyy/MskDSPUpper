import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createLinkReader,
  mergeLinkChanges,
  nextSelection,
  refreshDelay,
} from '../../src/components/protocol/link-sync.ts';

function link(conn_id, conn_name, state = 1) {
  return { conn_id, config: conn_name ? { conn_name, port: 502 } : null, state, communication_state: 0, last_error: '' };
}

const changes = (cursor, links = [], removed_conn_ids = [], full = false) => ({ cursor, links, removed_conn_ids, full });
const snapshot = (...links) => changes('base', links, [], true);

// 验证无变化时沿用整表，状态变化保留配置并覆盖零值、空错误，增删改名后保持排序。
test('列表变化按连接编号合并，不覆盖状态清零或重建未变对象', () => {
  const a = { ...link(17, 'a', 2), communication_state: 2, last_error: '异常' };
  const b = link(9, 'b');
  const initial = mergeLinkChanges([], snapshot(b, a));
  assert.deepEqual(initial, [a, b]);
  assert.equal(mergeLinkChanges(initial, changes('base')), initial);
  assert.equal(mergeLinkChanges(initial, snapshot({ ...b }, structuredClone(a))), initial);

  const current = mergeLinkChanges(initial, changes('now', [link(17, null, 0)]));
  assert.equal(current[1], b);
  assert.equal(current[0].config, a.config);
  assert.equal(current[0].state, 0);
  assert.equal(current[0].last_error, '');
  assert.equal(current[0].communication_state, 0);
  assert.equal(a.state, 2);
  const updated = mergeLinkChanges(current, changes('next', [link(17, 'z'), link(1, 'x')], [9]));
  assert.deepEqual(updated.map(row => row.config.conn_name), ['x', 'z']);
  assert.deepEqual(mergeLinkChanges(updated, snapshot()), []);
  assert.throws(() => mergeLinkChanges([], changes('broken', [link(79, null)])), /基线/);
});

// 验证三个采集协议仅自动选中唯一连接，IEC104 优先可用连接，仍在列表中的选择优先。
test('刷新保持当前选择，移除后按协议选择可用项', () => {
  const links = [link(1, 'a', 3), link(2, 'b', 2), link(3, 'c')];
  assert.equal(nextSelection('c', links, false), 'c');
  assert.equal(nextSelection('c', links, true), 'c');
  assert.equal(nextSelection('丢失', links, false), null);
  assert.equal(nextSelection(null, links, true), 'b');
  assert.equal(nextSelection(null, [links[0]], true), null);
  assert.equal(nextSelection(null, [links[1]], false), 'b');
  assert.equal(nextSelection('b', [], true), null);
});

function fixture() {
  const pending = [];
  const results = [];
  const errors = [];
  const reader = createLinkReader(
    cursor => new Promise((resolve, reject) => pending.push({ cursor, resolve, reject })),
    links => results.push(links),
    error => errors.push(error),
  );
  return { reader, pending, results, errors };
}

// 验证定时器、前台激活和手动刷新不会压入多次读取，写入期间到达的旧列表不得复活删除行。
test('慢请求合并，连续写入只追加一轮写后读取', async () => {
  const { reader, pending, results, errors } = fixture();
  const initial = reader.refresh();
  assert.equal(reader.refresh(), initial);
  assert.equal(pending.length, 1);
  pending[0].resolve(snapshot(link(3, 'a'), link(4, 'b')));
  await initial;
  const old = reader.refresh();
  assert.equal(pending[1].cursor, 'base');
  reader.invalidate();
  assert.equal(reader.refresh(true), old);
  assert.equal(reader.refresh(true), old);
  assert.equal(pending.length, 2);
  pending[1].resolve(snapshot(link(3, '过期')));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(results.length, 1);
  assert.equal(pending.length, 3);
  assert.equal(pending[2].cursor, 'base');
  pending[2].resolve(changes('updated', [], [3]));
  await old;
  assert.deepEqual(results.at(-1), [link(4, 'b')]);
  assert.deepEqual(errors, []);
});

// 验证断线、重连及失去基线时必须重新首读，慢请求返回的错误不会污染新设备。
test('重连失效旧读，失败退避后恢复快照', async () => {
  const { reader, pending, results, errors } = fixture();
  const start = reader.refresh();
  pending[0].resolve(snapshot(link(3, 'a')));
  await start;
  const old = reader.refresh();
  reader.invalidate(true);
  reader.refresh(true);
  pending[1].reject(new Error('旧设备'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending[2].cursor, '');
  pending[2].resolve(snapshot(link(3, '新连接')));
  await old;
  assert.deepEqual(errors, []);
  const failed = reader.refresh();
  pending[3].reject(new Error('断线'));
  await failed;
  assert.equal(errors.at(-1).message, '断线');
  const recover = reader.refresh();
  assert.equal(pending[4].cursor, '');
  pending[4].resolve(snapshot());
  await recover;
  assert.deepEqual(results.at(-1), []);
  assert.equal(refreshDelay(3000, 0), 3000);
  assert.equal(refreshDelay(5000, 1), 10000);
  assert.equal(refreshDelay(3000, 9), 30000);
});
