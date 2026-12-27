import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locateLocalPoint, comparePointTags, compactPointRows, locatePointRow, pointRowOffset, pendingKey, pointKey, pointTag, latestPointPage, checkPointTable, initialPointQuery, pointPageSlice } from '../../src/components/protocol/point-page.ts';

const table = {
  conn_name: 'A', points: [{ tag: 'P' }, { tag: 'Q' }], blocks: [{ block_di: 'DI' }],
  page: { revision: 'r1', offset: 0, total: 2, unfiltered_total: 2, point_count: 2, block_count: 1 },
};

test('连接名、版本、单点数量、数据块数量不一致时不能把结果作为编辑基线', () => {
  assert.doesNotThrow(() => checkPointTable(table, 'A', true, 'r1'));
  assert.throws(() => checkPointTable(table, 'B', true, 'r1'), /连接/);
  assert.throws(() => checkPointTable(table, 'A', true, 'r2'), /变化/);
  assert.throws(() => checkPointTable({ ...table, points: table.points.slice(0, 1) }, 'A', true), /完整/);
  assert.throws(() => checkPointTable({ ...table, blocks: [] }, 'A', true), /完整/);
  assert.throws(() => checkPointTable({ ...table, page: { ...table.page, total: 1 } }, 'A', true), /完整/);
  const legacy = { conn_name: 'A', points: table.points };
  assert.doesNotThrow(() => checkPointTable(legacy, 'A', true));
  assert.throws(() => checkPointTable(legacy, 'A', true, 'r1'), /变化/);
});

test('首读受限，点表与数据块分开查询，旧设备完整结果不能当作中间页', () => {
  assert.ok(initialPointQuery.limit > 0 && initialPointQuery.limit <= 32);
  assert.equal(initialPointQuery.offset, 0);
  assert.deepEqual(pointPageSlice(table, 0, false).items, table.points);
  const blocks = { ...table, page: { ...table.page, total: 1, unfiltered_total: 1 } };
  assert.deepEqual(pointPageSlice(blocks, 0, true).items, table.blocks);
  assert.throws(() => pointPageSlice(table, 10, false), /偏移/);
  assert.throws(() => pointPageSlice(table, 0, true), /数量/);
  assert.throws(() => pointPageSlice({ ...table, points: [] }, 0, false, 24), /数量/);
  assert.throws(() => pointPageSlice(table, 0, false, 1), /数量/);
  assert.throws(() => pointPageSlice({ ...table, page: undefined }, 0, false), /分页/);
});

test('慢链路连续筛选最多保留一次在途和一次最新读取', async () => {
  const calls = [];
  const read = latestPointPage(query => new Promise(resolve => calls.push({ query, resolve })));
  const first = read('A');
  const old = read('B');
  const last = read('C');
  const discarded = assert.rejects(old, /更新/);
  assert.equal(calls.length, 1);
  calls[0].resolve(1);
  assert.equal(await first, 1);
  await discarded;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].query, 'C');
  calls[1].resolve(3);
  assert.equal(await last, 3);
});

test('业务行键和占位行键在虚拟表中转成字符串后也不冲突', () => {
  for (const tag of ['-1', '1', 'pending:0', 'row:A', ' A ']) {
    assert.equal(pointTag(pointKey(tag)), tag);
    assert.notEqual(String(pendingKey(0)), String(pointKey(tag)));
  }
  assert.equal(pointTag(pendingKey(0)), undefined);
});

test('万行点表只分配缓冲内的真实记录和连续缺口，不为每个未读点创建对象', () => {
  const page = new Map([[9880, 'P'], [9881, 'Q'], [9879, 'R'], [9900, 'S']]);
  const rows = compactPointRows(page, 10000, (index, count) => [index, count]);
  assert.deepEqual(rows, [[0, 9879], 'R', 'P', 'Q', [9882, 18], 'S', [9901, 99]]);
  assert.deepEqual(compactPointRows(new Map(), 0, () => null), []);
});

test('预取导致上方占位行换成变高内容时，按原业务行和行内偏移还原视口', () => {
  const before = [{ first: 0, count: 100, y: 0, height: 4000 }, { first: 100, count: 1, y: 4000, height: 84 }];
  const after = [
    { first: 0, count: 99, y: 0, height: 3960 },
    { first: 99, count: 1, y: 3960, height: 65 },
    { first: 100, count: 1, y: 4025, height: 84 },
  ];
  const anchor = locatePointRow(before, 4038);
  assert.deepEqual(anchor, { index: 100, within: 38 });
  assert.equal(pointRowOffset(after, anchor), 4063);
  assert.deepEqual(locatePointRow(before, 3905), { index: 97, within: 25 });
  assert.deepEqual(locatePointRow(before, 9999), { index: 100, within: 83 });
});

test('完整点表替换分窗后按标签或数据块定位，清除排序与设备的标签顺序一致', () => {
  const local = [{ tag: '末尾' }, { tag: 'A' }, { tag: 'B' }];
  assert.equal(locateLocalPoint(local, { tag: 'B' }), 2);
  assert.equal(locateLocalPoint(local, undefined), -1);
  assert.equal(locateLocalPoint(local, { tag: '未知' }), -1);
  assert.equal(locateLocalPoint([{ block_di: 'DI1' }, { block_di: 'DI2' }], { block_di: 'DI2' }), 1);
  assert.deepEqual(local.sort(comparePointTags).map(row => row.tag), ['A', 'B', '末尾']);
  assert.deepEqual([{ tag: '𠮷' }, { tag: 'Ａ' }].sort(comparePointTags).map(row => row.tag), ['Ａ', '𠮷']);
});
