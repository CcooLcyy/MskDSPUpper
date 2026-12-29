import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildRoutePlan as planForTags, filterRoutePoint, readMissingRouteValues,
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

test('勾选多个目标只新增空缺路由，按目标 Tag 配对，保留原有来源和非上送点', () => {
  const targets = [free, bound, alarm, command, fixed];
  const sources = new Map([[free.tag, source(2)]]);
  const plan = buildRoutePlan({ targets, sources }, [...targets].reverse(), incoming);
  assert.deepEqual(plan.changes, [{ point: free, source: source(2) }]);
  assert.equal(plan.protectedCount, 4);
  assert.equal(plan.pending, 0);
  assert.equal(plan.error, undefined);
  assert.equal(buildRoutePlan({ targets, sources: new Map() }, targets, incoming).pending, 1);
  assert.ok(buildRoutePlan({ targets, sources }, targets.slice(1), incoming).error);
  assert.ok(buildRoutePlan({ targets, sources }, [{ ...free, ioa: 16666 }, ...targets.slice(1)], incoming).error);
});

test('只有明确指定原路由的单点编辑才能换源，新增过程中已有来源及多来源变化均需重新核对', () => {
  const previous = route(bound.tag, 1);
  const draft = { targets: [bound], sources: new Map([[bound.tag, source(2)]]) };
  assert.ok(buildRoutePlan(draft, [bound], incoming).error);
  const edit = { ...draft, previous };
  assert.deepEqual(buildRoutePlan(edit, [bound], incoming).changes, [{ point: bound, source: source(2), previous }]);
  assert.ok(buildRoutePlan({ ...edit, sources: new Map([[bound.tag, source(1)]]) }, [bound], incoming).error);
  assert.ok(buildRoutePlan(edit, [bound], new Map()).error);
  assert.ok(buildRoutePlan(edit, [bound], new Map([[bound.tag, [previous, route(bound.tag, 3)]]])).error);
  assert.ok(buildRoutePlan(edit, [bound], new Map([[bound.tag, [route(bound.tag, 4)]]])).error);
});
