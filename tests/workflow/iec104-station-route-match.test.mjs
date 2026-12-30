import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkMatchedSources, createStationMatch, parseDeviceOrder, planStationMatch, referenceFields,
  refreshStationMatch, sectionOffsets, stationCatalog, stationRanges,
} from '../../src/pages/IEC104/station-route-match.ts';

const connection = (id, name = '采集 ' + id) => ({ module_name: 'ModbusRTU', conn_name: name, conn_id: id });
const device = (id, group, tag = '运行') => ({
  connection: connection(id), origin: group && { kind: 'template', groupKey: group, label: '同名机型' },
  points: [
    { tag, fieldKey: group && 'state', readable: true, signature: tag + '-只读' },
    { tag: '功率', fieldKey: group && 'power', readable: true, signature: '功率-只读' },
    { tag: '开机', fieldKey: 'command', readable: false, signature: '写入' },
  ],
});
const point = (ioa, business_type = 1) => ({
  tag: '站内点-' + ioa, ioa, point_type: business_type === 1 ? 2 : 1, business_type,
});
const draft = targets => ({ targets, rows: new Map() });
const route = (ioa, id = 52, tag = '运行') => ({
  src: { ...connection(id), tag }, dst: { module_name: 'IEC104', conn_id: 800, conn_name: '上送', tag: point(ioa).tag },
});
function mapFirst(match, kind, first, stride, option = 0) {
  const section = match.sections[kind];
  Object.assign(section, { first, stride });
  for (const group of stationCatalog(match).groups) {
    section.fields.set(group.key, new Map([[0, group.options[option].value]]));
  }
  return section;
}

test('粘贴按输入逐行对应，数字不重排，重名需明确模块，缺失、重复或拼写不同不猜测', () => {
  const rows = [connection(20, '机十'), connection(1, '机一'), { ...connection(2, '机一'), module_name: 'ModbusTCP' }];
  const parse = text => parseDeviceOrder(text, rows).map(row => row.conn_id);
  assert.deepEqual(parse('机十\r\nModbusTCP\t机一\nModbusRTU\t机一\n'), [20, 2, 1]);
  assert.throws(() => parse('机一'), /第 1 行/);
  assert.throws(() => parse('机十\n机十'), /重复/);
  assert.throws(() => parse('机十\n\nModbusTCP\t机一'), /第 2 行/);
  assert.throws(() => parse('机10'), /未找到/);
});

test('134 台混排设备按稳定来源分组，遥信遥测独立，固定点、空洞、漏选或缺源不影响后一台地址', () => {
  const devices = Array.from({ length: 134 }, (_, i) => device(i + 1, i % 3 === 1 ? 'B' : 'A', '现场状态' + i));
  devices[17].points[0].fieldKey = undefined;
  const match = createStationMatch(devices);
  assert.equal(stationCatalog(match).groups.length, 2);
  mapFirst(match, 1, 100, 3);
  mapFirst(match, 2, 17000, 7, 1);
  const points = devices.flatMap((_, i) => [point(100 + i * 3), point(17000 + i * 7, 2)])
    .filter(p => p.ioa !== 106).reverse();
  points.find(p => p.ioa === 103).fixed_value_enabled = true;
  const scope = draft(points.filter(p => p.ioa !== 109));
  const { proposals, rows, error } = planStationMatch(match, scope, points, new Map());
  assert.equal(error, undefined);
  assert.equal(proposals.length, 268 - 4);
  const get = ioa => proposals.find(p => p.point.ioa === ioa)?.source;
  assert.equal(get(112).tag, '现场状态4');
  assert.equal(get(112).conn_id, 5);
  assert.equal(get(100 + 133 * 3).conn_id, 134);
  assert.equal(get(17000 + 133 * 7).tag, '功率');
  assert.equal(get(17000 + 17 * 7).conn_id, 18);
  assert.deepEqual(rows.filter(r => !r.proposal).map(r => r.reason), ['固定上报', '缺少目标点', '未勾选', '缺少来源点']);
});

test('未分组占位，手动分组仅使用指定的完整标签，写点和通信状态不会从名称推导', () => {
  const devices = [device(3), device(2, undefined, '运行状态'), device(1)];
  devices[0].communicationTag = '__communication_state';
  const match = createStationMatch(devices);
  assert.equal(stationCatalog(match).groups.length, 0);
  match.manual = new Map([[3, '手动甲'], [2, '手动甲']]);
  assert.deepEqual(stationCatalog(match).groups[0].options.map(o => o.label), ['运行', '功率', '通信状态（系统）', '运行状态']);
  const section = mapFirst(match, 1, 1, 1);
  const points = [point(1), point(2), point(3)];
  const plan = () => planStationMatch(match, draft(points), points, new Map());
  assert.deepEqual(plan().rows.map(r => r.reason), ['新增', '缺少来源点', '未分组']);
  const group = stationCatalog(match).groups[0];
  section.fields.get(group.key).set(0, group.options[2].value);
  assert.equal(plan().proposals[0].source.tag, '__communication_state');
  assert.equal(plan().proposals.length, 1);
});

test('引用样机只引用该机已有的单来源，默认保留旧值，开启替换仍保护手动、多来源、内部来源', () => {
  const match = createStationMatch([device(5, 'A'), device(2, 'A'), device(9, 'A')]);
  const section = mapFirst(match, 1, 1, 2);
  const points = Array.from({ length: 6 }, (_, i) => point(i + 1));
  const scope = draft(points);
  scope.rows.set(point(4).tag, { before: [], after: [], kind: 'manual' });
  const internal = route(6);
  Object.assign(internal.src, { module_name: 'ControlOrchestrator', conn_name: 'control-orchestrator' });
  const incoming = new Map([
    [point(1).tag, [route(1, 5)]], [point(2).tag, [route(2, 5, '功率')]], [point(3).tag, [route(3)]],
    [point(5).tag, [route(5), route(5, 1)]], [point(6).tag, [internal]],
  ]);
  const from = pos => referenceFields(match, 1, pos, points, incoming);
  assert.deepEqual([...from(1)], []);
  assert.deepEqual([...from(2)], []);
  assert.equal(from(0).size, 2);
  section.fields.set('A', from(0));
  const plan = () => planStationMatch(match, scope, points, incoming);
  assert.equal(plan().proposals.length, 0);
  section.replace = true;
  assert.deepEqual(plan().rows.map(row => row.reason), ['来源相同', '来源相同', '替换', '已逐点编辑', '多个来源', '受保护来源']);
  assert.equal(plan().proposals[0].source.conn_id, 2);
  assert.deepEqual(plan().proposals[0].before, [route(3)]);
});

test('按位置单独指定不连续起点，不允许区间重叠、越界或错误类型，不展开地址空洞', () => {
  const match = createStationMatch([device(1, 'A'), device(2, 'A')]);
  const section = mapFirst(match, 1, 10, 4);
  section.starts.set(1, 12);
  assert.match(stationRanges(match, 1).error, /重叠/);
  section.starts.set(1, 0xffffff);
  assert.match(stationRanges(match, 1).error, /范围/);
  section.starts.set(1, 11000000);
  section.stride = 4000000;
  const points = [point(10, 2), point(11000000)];
  const plan = planStationMatch(match, draft(points), points, new Map());
  assert.equal(plan.rows.length, 2);
  assert.equal(plan.proposals[0].source.conn_id, 2);
  assert.match(plan.rows[0].reason, /类型/);
  assert.match(planStationMatch(match, draft(points), points.concat(point(10)), new Map()).error, /重复/);
});

test('保存前重新核对已匹配的连接、分组和实际点配置，拒绝同名改表或变更来源', () => {
  const match = createStationMatch([device(3, 'A')]);
  mapFirst(match, 1, 1, 1);
  const points = [point(1)];
  const edits = planStationMatch(match, draft(points), points, new Map()).proposals
    .map(({ point, before, source }) => ({ point, before, after: [source] }));
  checkMatchedSources(match, edits, [device(3, 'A')]);
  const changed = device(3, 'A');
  changed.points[0].signature = '新定义';
  const missing = device(3, 'A');
  missing.points.splice(0, 1);
  const changedDevice = { ...device(3, 'A'), linkSignature: '采集地址已修改' };
  for (const next of [device(3, 'B'), device(8, 'A'), device(3, 'A', '改名'), changed, missing, changedDevice]) {
    assert.throws(() => checkMatchedSources(match, edits, [next]), /重新匹配/);
  }
});

test('按机型分别占用 5 和 7 个地址，第一台首项为空，B 组第七点不会挤占下一台 A 组', () => {
  const match = createStationMatch([device(1, 'A'), device(2, 'B'), device(3, 'A')]);
  const section = mapFirst(match, 2, 16385, 5, 1);
  section.widths.set('B', 7);
  section.fields.get('B').set(6, section.fields.get('B').get(0));
  const points = [point(16386, 2), point(16390, 2), point(16396, 2), point(16397, 2)];
  assert.deepEqual(stationRanges(match, 2).starts, [16385, 16390, 16397]);
  assert.deepEqual(sectionOffsets(match, 2, points), [0, 1, 6]);
  const scope = draft(points);
  const plan = () => planStationMatch(match, scope, points, new Map());
  assert.deepEqual(plan().proposals.map(p => [p.point.ioa, p.source.conn_id]), [[16390, 2], [16396, 2], [16397, 3]]);
  scope.excluded = new Set([point(16396).tag]);
  assert.equal(plan().rows.find(r => r.ioa === 16396).reason, '已逐点撤销');
  section.widths.set('B', 6);
  assert.match(plan().error, /超出/);
});

test('重读设备时不沿用已改定义的同名来源，保留未改字段，换设备后重新输入', () => {
  const match = createStationMatch([device(8), device(9)]);
  match.manual = new Map([[8, '甲'], [9, '甲']]);
  mapFirst(match, 1, 1, 2);
  mapFirst(match, 2, 16500, 7, 1);
  const updated = device(9);
  updated.points[0].signature = '同标签改配置';
  const next = refreshStationMatch(match, [updated, device(8)]);
  assert.equal(next.sections[1].fields.size, 0);
  assert.equal(next.sections[2].fields.size, 1);
  assert.equal(match.sections[1].fields.size, 1);
  assert.equal(refreshStationMatch(match, [device(8), device(20)]).sections[2].first, undefined);
});

test('同名来源字段有明确区分，读不到唯一来源时不借用相邻机的同名字段', () => {
  const left = device(1, 'A'), right = device(2, 'A');
  right.points[0].fieldKey = 'new-state';
  const match = createStationMatch([left, right]);
  const { options } = stationCatalog(match).groups[0];
  assert.notEqual(options[0].label, options[2].label);
  mapFirst(match, 1, 1, 1);
  const points = [point(1), point(2)];
  assert.deepEqual(planStationMatch(match, draft(points), points, new Map()).rows.map(r => r.reason), ['新增', '缺少来源点']);
});
