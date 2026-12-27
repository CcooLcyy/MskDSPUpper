import assert from 'node:assert/strict';
import test from 'node:test';
import { createDataCenterQueries, collectDataCenterPages, createLegacyMonitor } from '../../src/services/data-center-queries.ts';

const connections = [1, 2, 3].map(conn_id => ({
  conn_id, module_name: 'RTU', conn_name: '电站' + conn_id, tag_count: 2,
}));

test('总览只查数量，目录请求只带筛选和窗口，分页异常不回退整表', async () => {
  const calls = [];
  const pages = createDataCenterQueries({}, async query => {
    calls.push(query);
    if (query.kind === 'routes') return { total: 9000, available: 9000, revision: 'a', routes: [] };
    if (query.kind === 'tags') return {
      total: 72, available: 122, revision: 'a', points: [{ ...connections[1], tag: '电压' }],
    };
    throw new Error('链路超时');
  });
  assert.equal(await pages.getRouteCount(), 9000);
  assert.equal(calls[0].limit, 0);
  assert.ok(!calls[0].hideInternal);
  const query = { offset: 71, limit: 10, connId: 2, search: ' 电 ' };
  const tags = await pages.queryTagPage(query);
  assert.deepEqual(tags.items, ['电压']);
  assert.equal(tags.total, 72);
  assert.deepEqual(calls[1].connIds, [2]);
  assert.equal(calls[1].offset, 71);
  assert.equal(calls[1].search, '电');
  const points = await pages.queryPointPage({ ...query, connIds: [1, 2] });
  assert.deepEqual(points.items, [{ connId: 2, moduleName: 'RTU', connName: '电站2', tag: '电压' }]);
  const empty = await pages.queryPointPage({ ...query, connIds: [] });
  assert.equal(empty.total, 0);
  assert.equal(calls.length, 3);
  await assert.rejects(pages.queryConnectionPage({ offset: 0, limit: 3 }), /链路超时/);
});

test('旧设备与离线工作区在完整目录中先查找再截取，跨连接同名点不能去重', async () => {
  const ids = [];
  const pages = createDataCenterQueries({
    dcListConnections: async () => connections,
    dcGetConnTags: async conn_id => {
      ids.push(conn_id);
      return { conn_id, tags: ['电压', '电流'] };
    },
  }, async () => null);
  const page = await pages.queryPointPage({ connIds: [3, 2], offset: 1, limit: 1, search: '电压' });
  assert.deepEqual(ids, [2, 3]);
  assert.equal(page.total, 2);
  assert.equal(page.items[0].connId, 3);
  const found = await pages.queryConnectionPage({ offset: 0, limit: 1, search: '电站3' });
  assert.equal(found.total, 1);
  assert.equal(found.items[0].conn_id, 3);
});

test('旧设备按模块去重，回显已有端点时按稳定连接名精确核对', async () => {
  const pages = createDataCenterQueries({ dcListConnections: async () => [...connections].reverse() }, async () => null);
  const page = await pages.queryModulePage({ offset: 0, limit: 1, search: 'rt' });
  assert.equal(page.total, 1);
  assert.equal(page.items[0].conn_id, 1);
  const found = await pages.queryConnectionPage({ offset: 0, limit: 1, connNames: ['电站2'] });
  assert.deepEqual(found.items, [connections[1]]);
});

test('旧设备候选点也按数字段排序，分窗切片前完成排序并保留前导零身份', async () => {
  const tags = ['U10', 'U2', 'U02', 'U0', 'U00', 'U9999999999999999999999'];
  const pages = createDataCenterQueries({
    dcListConnections: async () => [connections[0]],
    dcGetConnTags: async conn_id => ({ conn_id, tags }),
  }, async () => null);
  const query = { connId: 1, offset: 1, limit: 4 };
  const expected = ['U00', 'U2', 'U02', 'U10'];
  assert.deepEqual((await pages.queryTagPage(query)).items, expected);
  assert.deepEqual((await pages.queryPointPage(query)).items.map(row => row.tag), expected);
  assert.equal(tags[0], 'U10');
  const matched = await pages.queryPointPage({ offset: 0, limit: 1, endpointTags: ['　U2\t'] });
  assert.deepEqual(matched.items.map(row => row.tag), ['U2']);
  assert.equal(matched.total, 1);
});

test('旧设备路由按涉及的连接筛选，完整保留反向冲突并剔除无关连接', async () => {
  const rows = [[1, 2], [2, 1], [3, 2]].map(([src, dst]) => ({
    src: { ...connections[src - 1], tag: 'P' }, dst: { ...connections[dst - 1], tag: 'Q' },
  }));
  const pages = createDataCenterQueries({ dcListRoutes: async () => rows }, async () => null);
  const page = await pages.queryRoutePage({ connIds: [1], offset: 0, limit: 10 });
  assert.deepEqual(page.items, rows.slice(0, 2));
  assert.equal(page.available, 3);
  const inputs = await pages.queryRoutePage({ connIds: [1], endpointTags: ['Q'], offset: 0, limit: 10 });
  assert.deepEqual(inputs.items, [rows[1]]);
  const old = createDataCenterQueries({
    dcListRoutes: async () => [{ ...rows[1], dst: { ...rows[1].dst, conn_id: undefined } }],
  }, async () => null);
  const stable = await old.queryRoutePage({ connIds: [1], endpointTags: ['Q'], offset: 0, limit: 10, legacyOwners: [connections[0]] });
  assert.equal(stable.total, 1);
});

test('监视旧设备回退时按来源或目的筛选，单次快照切换窗口不重复下载', async () => {
  const ids = [];
  const legacy = createLegacyMonitor({
    dcListConnections: async () => connections,
    dcGetLatest: async id => {
      ids.push(id);
      return [{ src_conn_id: 1, dst_conn_id: id, src_tag: '电压', dst_tag: 'U' + id }];
    },
  });
  const source = await legacy.read({ offset: 1, limit: 1, eitherConnId: 1 });
  assert.equal(source.total, 3);
  assert.equal(source.items[0].destination.conn_id, 2);
  const destination = await legacy.read({ offset: 0, limit: 1, eitherConnId: 3, search: 'u3' });
  assert.equal(destination.total, 1);
  assert.equal(destination.items[0].source.conn_id, 1);
  assert.deepEqual(ids, [1, 2, 3]);
});

test('批量读取须核对每页长度、版本和总数，目标切换即停止，不提供残表', async () => {
  const values = Array.from({ length: 522 }, (_, i) => i);
  const read = async (offset, limit) => ({
    items: values.slice(offset, offset + limit), total: values.length, revision: 'a',
  });
  assert.deepEqual(await collectDataCenterPages(read), values);
  for (const change of [{ revision: 'b' }, { total: 523 }, { items: [] }]) {
    await assert.rejects(collectDataCenterPages(async (offset, limit) => ({
      ...await read(offset, limit), ...(offset ? change : {}),
    })), /版本|长度|总数/);
  }
  let current = true;
  await assert.rejects(collectDataCenterPages(async (...args) => {
    current = false;
    return read(...args);
  }, () => current), /已切换/);
});
