import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildRoutePlan as planForTags, filterDraftTargets, filterRoutePoint, readMissingRouteValues,
} from '../../src/pages/IEC104/route-workspace.ts';

const buildRoutePlan = (draft, points, index) => planForTags(draft, new Map(points.map(p => [p.tag, p])), index);

const point = (tag, ioa, business_type = 2) => ({
  tag, ioa, business_type, point_type: business_type === 1 ? 2 : 1, fixed_value_enabled: false,
});
const source = (n) => ({ module_name: 'ModbusRTU', conn_name: 'NB' + n, tag: '有功功率', conn_id: n });
const route = (tag, n) => ({ src: source(n), dst: { module_name: 'IEC104', conn_name: '调度', tag, conn_id: 10 } });
const free = point('二号有功', 16410);
const bound = point('一号有功', 16409);
const alarm = point('告警', 1, 1);
const command = point('遥调', 25089, 3);
const fixed = { ...point('固定上报', 16411), fixed_value_enabled: true, fixed_value: 0 };
const incoming = new Map([[bound.tag, [route(bound.tag, 1)]], [alarm.tag, [route(alarm.tag, 1), route(alarm.tag, 2)]]]);

test('按入向路由筛选，未读取、固定值、命令点不算缺来源，多来源仍算已配', () => {
  const all = [free, bound, alarm, fixed, command];
  const select = (filter, index, missing) => all.filter(p => filterRoutePoint(p, filter, index, missing));
  assert.deepEqual(select(undefined, undefined), all);
  assert.deepEqual(select('unbound', undefined), []);
  assert.deepEqual(select('unbound', incoming), [free]);
  assert.deepEqual(select('bound', incoming), [bound, alarm]);
  assert.deepEqual(select('multiple', incoming), [alarm]);
  assert.deepEqual(select('missing', incoming), []);
  assert.deepEqual(select('missing', incoming, new Set([free.tag, bound.tag, fixed.tag])), [bound]);
});

test('已配无值只查绑定的目标，分批读取保留零、false 和品质异常但有值的点', async () => {
  const rows = Array.from({ length: 600 }, (_, i) => point('P' + i, 16420 + i));
  const index = new Map(rows.map(p => [p.tag, [route(p.tag, 1)]]));
  let batches = 0;
  const result = await readMissingRouteValues(10, [...rows, free, fixed, command], index, async (id, tags) => {
    assert.equal(id, 10);
    assert.ok(tags.length > 0 && tags.length <= 512 && tags.every(t => index.has(t)));
    batches++;
    return tags.filter(tag => tag !== 'P500').map(tag => ({
      dst_conn_id: id, dst_tag: tag, value: tag === 'P4' ? null : tag === 'P2'
        ? { type: 'Bool', value: false } : { type: 'Double', value: 0 }, quality: 2,
    }));
  }, () => true);
  assert.ok(batches > 1);
  assert.deepEqual([...result].sort(), ['P4', 'P500']);
  assert.deepEqual(await readMissingRouteValues(10, [free], index, () => assert.fail('不能查空标签'), () => true), new Set());
});

test('查询失败、串连接和已取消请求都不能把未读点标为无值', async () => {
  const read = (call, current = () => true) => readMissingRouteValues(10, [bound], incoming, call, current);
  await assert.rejects(read(async () => { throw Error('读取失败'); }), /读取失败/);
  await assert.rejects(read(async () => [{ dst_conn_id: 99, dst_tag: bound.tag }]), /不匹配/);
  let active = true;
  assert.equal(await read(async () => { active = false; return []; }, () => active), null);
});

const edit = (tag, after, before = incoming.get(tag) ?? []) => [tag, { before, after, kind: 'manual' }];
const scope = (targets, ...edits) => ({ targets, rows: new Map(edits) });

test('全选可只改部分点，未填和仅沿用连接的点不计入写入，目标仍按 Tag 与完整配置核对', () => {
  const targets = [free, bound, alarm, command, fixed];
  const draft = scope(targets, edit(free.tag, [source(2)]));
  const plan = buildRoutePlan(draft, [...targets].reverse(), incoming);
  assert.deepEqual(plan.changes, [{ point: free, before: [], after: [source(2)] }]);
  assert.equal(plan.protectedCount, 2);
  assert.equal(plan.unchanged, 4);
  assert.equal(plan.pending, 0);
  assert.equal(plan.error, undefined);
  assert.equal(buildRoutePlan(scope(targets), targets, incoming).unassigned, 1);
  assert.ok(buildRoutePlan(draft, targets.slice(1), incoming).error);
  assert.ok(buildRoutePlan(draft, [{ ...free, ioa: 16666 }, ...targets.slice(1)], incoming).error);
  const other = point('留空', 16412);
  const partial = scope([other, bound], edit(bound.tag, [source(2)]));
  const result = buildRoutePlan(partial, [other, bound], incoming);
  assert.equal(result.unassigned, 1);
  assert.equal(result.pending, 0);
  assert.equal(result.changes.length, 1);
});

test('同批次修改、移除、添加和多来源保留逐点独立，单纯调整顺序无差异', () => {
  const targets = [bound, alarm, free];
  const draft = scope(targets, edit(bound.tag, []), edit(alarm.tag, [source(2), source(3)]), edit(free.tag, [source(1)]));
  assert.deepEqual(buildRoutePlan(draft, targets, incoming).changes, [
    { point: bound, before: incoming.get(bound.tag), after: [] },
    { point: alarm, before: incoming.get(alarm.tag), after: [source(2), source(3)] },
    { point: free, before: [], after: [source(1)] },
  ]);
  const reorder = scope([alarm], edit(alarm.tag, [source(2), source(1)]));
  assert.deepEqual(buildRoutePlan(reorder, targets, incoming).changes, []);
  const duplicate = scope([alarm], edit(alarm.tag, [source(1), source(1)]));
  assert.match(buildRoutePlan(duplicate, targets, incoming).error, /重复/);
});

test('恢复草稿按完整旧来源集合核对，不把并发修改、同名连接重建当成允许覆盖的新基线', () => {
  const draft = scope([bound], edit(bound.tag, [source(2)]));
  for (const links of [[], [route(bound.tag, 4)], [route(bound.tag, 1), route(bound.tag, 3)],
    [{ ...route(bound.tag, 1), src: { ...source(1), conn_id: 91 } }]]) {
    assert.ok(buildRoutePlan(draft, [bound], new Map([[bound.tag, links]])).error);
  }
  const restored = buildRoutePlan(draft, [bound], new Map([[bound.tag, [route(bound.tag, 2)]]]));
  assert.equal(restored.changes.length, 0);
  assert.equal(restored.confirmed, 1);
  assert.ok(buildRoutePlan(scope([fixed], edit(fixed.tag, [source(1)])), [fixed], incoming).error);
  assert.ok(buildRoutePlan(scope([bound], edit(bound.tag, [source(2)], [])), [bound], incoming).error);
});

test('编辑中按目标、原来源、新来源及冲突定位，不缩小匹配或实际核对范围', () => {
  const targets = [free, bound, alarm, command];
  const draft = scope(targets, edit(free.tag, [source(4)]), edit(bound.tag, [source(3)], []));
  const result = buildRoutePlan(draft, targets, incoming);
  const filter = (query, kind = 'all') => filterDraftTargets(draft, incoming, result.conflicts, query, kind);
  assert.deepEqual(filter('16410'), [free]);
  assert.deepEqual(filter('nb4'), [free]);
  assert.deepEqual(filter('NB3'), [bound]);
  assert.deepEqual(filter('', 'multiple'), [alarm]);
  assert.deepEqual(filter('', 'attention'), [bound]);
  assert.deepEqual(filter('有功', 'edited'), [free, bound]);
  assert.equal(draft.targets.length, 4);
  assert.equal(result.changes.length, 1);
});
