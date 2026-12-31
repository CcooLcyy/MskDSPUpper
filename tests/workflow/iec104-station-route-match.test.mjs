import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveRouteOrigins } from '../../src/features/modbus-templates/route-origin-core.ts';
import { matchAgcEchoes } from '../../src/pages/IEC104/agc-echo-match.ts';
import {
  AGC_ECHO_FIELD, applyStationEcho, checkMatchedSources, createStationMatch, parseDeviceOrder, planStationMatch, referenceFields,
  refreshStationMatch, sectionOffsets, stationCatalog, stationEchoScope, stationRanges,
} from '../../src/pages/IEC104/station-route-match.ts';

const connection = (id, name = '采集 ' + id) => ({ module_name: 'ModbusRTU', conn_name: name, conn_id: id });
const device = (id, group, tag = '运行') => ({
  connection: connection(id), readTableKey: group,
  points: [
    { tag, readable: true, signature: tag + '-只读' },
    { tag: '功率', readable: true, signature: '功率-只读' },
    { tag: '开机', readable: false, signature: '写入' },
  ],
});
const inverterTags = [
  '交流有功功率', '交流无功功率', 'A-B线电压/A相电压', 'A相电流', '功率因数', '额定有功功率', '有功调节设定值',
];
function inverter(id, start = 5000, scale = '0.001') {
  const points = inverterTags.map((tag, i) => ({
    tag, address: start + i * 2, function: 3, data_type: 5, reg_count: 2, word_order: 1, byte_order: 1,
    scale_decimal: i === 0 ? scale : '1', offset_decimal: '0', deadband_decimal: '0',
  }));
  // 不同设备的读取点顺序和写入点配置不同。
  if (id % 2 === 0) points.reverse();
  points.push({ ...points[0], tag: '调节命令', address: 8000 + id, function: 5 });
  return { connection: connection(id), addressBase: 1, table: { conn_name: connection(id).conn_name, points } };
}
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
    const source = typeof option === 'string' ? group.options.find(o => o.label === option) : group.options[option];
    assert.ok(source, group.title + ' 缺少来源 ' + option);
    section.fields.set(group.key, new Map([[0, source.value]]));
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

test('134 台设备按实际读取点分为 63 和 71 台，遥信遥测独立，固定点、空洞、漏选或缺源不挤占后续位置', () => {
  const tables = Array.from({ length: 134 }, (_, i) => inverter(i + 1, i % 2 === 0 && i < 126 ? 5000 : 6000));
  const devices = resolveRouteOrigins(tables);
  devices.forEach((d, i) => { if (i !== 17) d.communicationTag = '__communication_state'; });
  const match = createStationMatch(devices);
  const { groups } = stationCatalog(match);
  assert.deepEqual(groups.map(g => g.positions.length), [63, 71]);
  assert.notEqual(groups[0].title, groups[1].title);
  assert.deepEqual(groups[0].options.map(o => o.label), [...inverterTags, '通信状态（系统）']);
  assert.deepEqual(groups[1].options.map(o => o.label), [...inverterTags].reverse().concat('通信状态（系统）'));
  mapFirst(match, 1, 100, 3, '通信状态（系统）');
  mapFirst(match, 2, 17000, 7, '交流有功功率');
  const points = devices.flatMap((_, i) => [point(100 + i * 3), point(17000 + i * 7, 2)])
    .filter(p => p.ioa !== 106).reverse();
  points.find(p => p.ioa === 103).fixed_value_enabled = true;
  const scope = draft(points.filter(p => p.ioa !== 109));
  const { proposals, rows, error } = planStationMatch(match, scope, points, new Map());
  assert.equal(error, undefined);
  assert.equal(proposals.length, 268 - 4);
  const get = ioa => proposals.find(p => p.point.ioa === ioa)?.source;
  assert.equal(get(112).tag, '__communication_state');
  assert.equal(get(112).conn_id, 5);
  assert.equal(get(100 + 133 * 3).conn_id, 134);
  assert.equal(get(17000 + 133 * 7).tag, '交流有功功率');
  assert.equal(get(17000 + 132 * 7).tag, '交流有功功率');
  assert.equal(get(17000 + 17 * 7).conn_id, 18);
  assert.deepEqual(rows.filter(r => !r.proposal).map(r => r.reason), ['固定上报', '缺少目标点', '未勾选', '缺少来源点']);
});

test('未分组占位，手动分组仅使用指定的完整标签，写点和通信状态不会从名称推导', () => {
  const devices = [device(3, 'A'), device(2, 'B', '运行状态'), { connection: connection(1), points: [] }];
  devices[0].communicationTag = '__communication_state';
  const match = createStationMatch(devices);
  assert.equal(stationCatalog(match).groups.length, 2);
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

test('按分组分别占用 5 和 7 个地址，第一台首项为空，B 组第七点不会挤占下一台 A 组', () => {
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

test('现场读点和系统通信状态显示名相同时仍可区分，未注册的设备不借用相邻设备的通信状态', () => {
  const left = device(1, 'A', '通信状态（系统）'), right = device(2, 'A', '通信状态（系统）');
  left.communicationTag = '__communication_state';
  const match = createStationMatch([left, right]);
  const { options } = stationCatalog(match).groups[0];
  assert.notEqual(options[0].label, options[2].label);
  mapFirst(match, 1, 1, 1, 2);
  const points = [point(1), point(2)];
  const plan = planStationMatch(match, draft(points), points, new Map());
  assert.deepEqual(plan.rows.map(r => r.reason), ['新增', '缺少来源点']);
  assert.equal(plan.proposals[0].source.tag, '__communication_state');
});

test('63 台中的 3 台独立修改成同样的倍率后另成一组，保留原 IOA 和其余 60 台的来源', () => {
  const original = resolveRouteOrigins(Array.from({ length: 63 }, (_, i) => inverter(i + 1)));
  const match = createStationMatch(original);
  const section = mapFirst(match, 2, 16391, 5, '有功调节设定值');
  section.widths.set(original[0].readTableKey, 7);
  const altered = resolveRouteOrigins(original.map((_, i) => inverter(i + 1, 5000, i < 3 ? '0.01' : '0.001')));
  const next = refreshStationMatch(match, altered);
  const { groups } = stationCatalog(next);
  assert.deepEqual(groups.map(g => g.positions.length), [3, 60]);
  assert.equal(next.sections[2].fields.has(groups[0].key), false);
  assert.equal(next.sections[2].fields.get(groups[1].key).size, 1);
  assert.deepEqual(stationRanges(next, 2).starts, stationRanges(match, 2).starts);
  const merged = refreshStationMatch(next, original);
  assert.equal(stationCatalog(merged).groups.length, 1);
  assert.equal(merged.sections[2].fields.size, 0);
  const different = resolveRouteOrigins(['0.01', '0.1', '1'].map((scale, i) => inverter(i + 1, 5000, scale)));
  assert.deepEqual(stationCatalog(createStationMatch(different)).groups.map(g => g.positions.length), [1, 1, 1]);
});

test('合并不同占用数的组时，不把后续设备的旧选择套到已偏移的 IOA，未偏移的分区保留', () => {
  const match = createStationMatch([device(1, 'A'), device(2, 'B'), device(3, 'C')]);
  mapFirst(match, 1, 1, 1);
  mapFirst(match, 2, 16385, 5, 1).widths.set('B', 7);
  const merged = refreshStationMatch(match, [device(1, 'A'), device(2, 'A'), device(3, 'C')]);
  assert.equal(stationRanges(match, 2).starts[2], 16397);
  assert.equal(stationRanges(merged, 2).starts[2], 16395);
  assert.deepEqual([...merged.sections[1].fields.keys()], ['C']);
  assert.equal(merged.sections[2].fields.size, 0);
});

test('手动分组和恢复自动分组都保留每台地址占用数，不给并入的设备套用原组选择', () => {
  const devices = resolveRouteOrigins([inverter(1), inverter(2), inverter(3)]);
  const match = createStationMatch(devices);
  mapFirst(match, 2, 16391, 5, '交流有功功率').widths.set(devices[0].readTableKey, 7);
  const manual = refreshStationMatch(match, devices, new Map([[2, '独立处理']]));
  assert.deepEqual(stationCatalog(manual).groups.map(g => g.positions), [[0, 2], [1]]);
  assert.deepEqual(stationRanges(manual, 2).starts, [16391, 16398, 16405]);
  assert.deepEqual([...manual.sections[2].fields.keys()], [devices[0].readTableKey]);
  const restored = refreshStationMatch(manual, devices, new Map());
  assert.equal(stationCatalog(restored).groups.length, 1);
  assert.deepEqual(stationRanges(restored, 2).starts, [16391, 16398, 16405]);
  assert.equal(restored.sections[2].fields.size, 0);
});

test('保存前复核整组读取点，改写入点不影响，未选择的读取点定义变化也需重新匹配', () => {
  const table = inverter(1);
  const match = createStationMatch(resolveRouteOrigins([table]));
  const points = [point(16391, 2)];
  mapFirst(match, 2, 16391, 7, '交流无功功率');
  const edits = planStationMatch(match, draft(points), points, new Map()).proposals
    .map(({ point, before, source }) => ({ point, before, after: [source] }));
  assert.equal(edits.length, 1);
  table.table.points.at(-1).address += 1;
  table.table.points.reverse();
  checkMatchedSources(match, edits, resolveRouteOrigins([table]));
  const altered = resolveRouteOrigins([inverter(1, 5000, '0.01')]);
  assert.throws(() => checkMatchedSources(match, edits, altered), /重新匹配/);
});

function memberEcho(id, delta = false) {
  return {
    source: { module_name: 'AGC', conn_name: '总控', conn_id: 901, tag: 'AGC单机命令回显/设点-' + id },
    memberName: '成员-' + id, writeTag: '调节命令', delta, signature: '绑定-' + id,
  };
}

test('一次匹配 134 台第七点的独立回显，不按成员次序、不改前六个采集来源或遥信', () => {
  const tables = Array.from({ length: 134 }, (_, i) => inverter(134 - i, i < 63 ? 5000 : 6000));
  const devices = resolveRouteOrigins(tables);
  const initial = createStationMatch(devices);
  const original = mapFirst(initial, 2, 16391, 7);
  for (const fields of original.fields.values()) {
    inverterTags.slice(0, 6).forEach((tag, offset) => fields.set(offset, 'tag:' + tag));
  }
  const members = [];
  const routes = [];
  const tags = [];
  for (const { connection } of [...devices].reverse()) {
    const id = connection.conn_id;
    const { memberName, source, writeTag } = memberEcho(id);
    const tag = '设点-' + id;
    members.push({ member_name: memberName, controllable: true, p_set: { signal: { tag }, mode: id === 1 ? 2 : 1 } });
    const src = { ...source, tag };
    routes.push({ src, dst: { ...connection, tag: writeTag } });
    tags.push(src, source);
  }
  const groups = [{ conn_id: 901, config: { group_name: '总控', members } }];
  const directory = matchAgcEchoes(devices, groups, routes, tags);
  const scope = stationEchoScope(initial, 6);
  assert.equal(scope.devices.length, 134);
  assert.equal(scope.conflicts, 0);
  const { match } = applyStationEcho(initial, scope, directory);
  assert.equal(match.sections[1], initial.sections[1]);
  assert.deepEqual([...initial.sections[2].fields.values()].map(f => f.size), [6, 6]);
  const points = Array.from({ length: 938 }, (_, i) => point(16391 + i, 2));
  const plan = planStationMatch(match, draft(points), points, new Map());
  assert.equal(plan.error, undefined);
  assert.equal(plan.proposals.length, 938);
  assert.equal(plan.rows.filter(r => r.echo).length, 134);
  for (const [i, proposal] of plan.proposals.entries()) {
    const id = 134 - Math.floor(i / 7);
    assert.equal(proposal.point.ioa, 16391 + i);
    if (i % 7 === 6) assert.deepEqual(proposal.source, memberEcho(id).source);
    else {
      assert.equal(proposal.source.conn_id, id);
      assert.equal(proposal.source.tag, inverterTags[i % 7]);
    }
  }
  assert.equal(plan.rows.at(-1).ioa, 17328);
  assert.equal(plan.rows.at(-1).echo.delta, true);
  const edits = plan.proposals.map(({ point, source, before }) => ({ point, before, after: [source] }));
  checkMatchedSources(match, edits, [...devices].reverse(), directory);
  tables[0].table.points.at(-1).address += 1;
  const changed = resolveRouteOrigins(tables);
  const rebound = matchAgcEchoes(changed, groups, routes, tags);
  assert.throws(() => checkMatchedSources(match, edits, changed, rebound), /重新匹配/);
});

test('回显按组配置，不占该地址的组跳过，缺失的绑定不后移，逐点编辑和已有来源受保护', () => {
  const devices = [device(7, '短'), ...[6, 5, 4, 3, 2, 1].map(id => device(id, '长'))];
  const initial = createStationMatch(devices);
  const section = mapFirst(initial, 2, 16391, 2);
  section.widths.set('短', 1);
  const scope = stationEchoScope(initial, 1);
  assert.deepEqual(scope.devices.map(d => d.connection.conn_id), [6, 5, 4, 3, 2, 1]);
  const directory = new Map(scope.devices.map(({ connection: c }) => [c.conn_id, memberEcho(c.conn_id)]));
  directory.set(6, { reason: '设点绑定不唯一' });
  const { match } = applyStationEcho(initial, scope, directory);
  const points = Array.from({ length: 13 }, (_, i) => point(16391 + i, 2));
  const index = new Map([
    [point(16395).tag, [route(16395)]],
    [point(16397).tag, [route(16397), route(16397, 53)]],
  ]);
  const selected = draft(points);
  selected.rows.set(point(16399).tag, { kind: 'manual' });
  selected.excluded = new Set([point(16401).tag]);
  const plan = () => planStationMatch(match, selected, points, index).rows.filter(r => r.echo);
  assert.deepEqual(plan().map(r => r.reason), ['设点绑定不唯一', '保留已有来源', '多个来源', '已逐点编辑', '已逐点撤销', '新增']);
  assert.equal(plan().at(-1).proposal.source.tag, memberEcho(1).source.tag);
  match.sections[2].replace = true;
  assert.deepEqual(plan().map(r => r.reason), ['设点绑定不唯一', '替换', '多个来源', '已逐点编辑', '已逐点撤销', '新增']);
  const short = stationEchoScope(match, 0, '短');
  assert.equal(short.conflicts, 1);
  const { match: both } = applyStationEcho(match, short, new Map([[7, memberEcho(7)]]));
  assert.equal(both.sections[2].fields.get('短').get(0), AGC_ECHO_FIELD);
  assert.equal(both.sections[2].fields.get('长').get(1), AGC_ECHO_FIELD);
  assert.deepEqual(planStationMatch(both, selected, points, index).rows.at(-1).proposal.source, memberEcho(1).source);
  assert.equal(refreshStationMatch(both, devices).sections[2].fields.get('长').has(1), false);
});

test('保存回显前对照原设备、IOA、写点和 AGC 绑定，旧设备或绑定变化不能退回设点', () => {
  const devices = [device(5, '同组'), device(7, '同组')];
  const initial = createStationMatch(devices);
  Object.assign(initial.sections[2], { first: 16400, stride: 1 });
  const directory = new Map([[5, memberEcho(5)], [7, memberEcho(7)]]);
  const { match } = applyStationEcho(initial, stationEchoScope(initial, 0), directory);
  const edits = [{ point: point(16400, 2), before: [], after: [memberEcho(5).source] }];
  const verify = (next, latest = devices) => checkMatchedSources(match, edits, latest, next);
  verify(directory);
  verify(new Map([[5, memberEcho(5)]]));
  assert.throws(() => verify(undefined), /重新匹配/);
  assert.throws(() => verify(new Map([[5, { reason: '未登记' }]])), /重新匹配/);
  assert.throws(() => verify(new Map([[5, { ...memberEcho(5), signature: '写地址改变' }]])), /重新匹配/);
  assert.throws(() => verify(directory, [{ ...devices[0], linkSignature: '新串口' }, devices[1]]), /重新匹配/);
  edits[0].after = [memberEcho(7).source];
  assert.throws(() => verify(directory), /重新匹配/);
  edits[0].after = [{ ...memberEcho(5).source, tag: '设点-5' }];
  assert.throws(() => verify(directory), /重新匹配/);
  const points = [point(16400, 2), point(16401, 2)];
  const missing = planStationMatch({ ...match, agcEcho: undefined }, draft(points), points, new Map());
  assert.equal(missing.proposals.length, 0);
  assert.match(missing.rows[0].reason, /重新匹配/);
});

test('分组独立保留原选择，整组没找到回显时不清除寄存器或上次匹配', () => {
  const initial = createStationMatch([device(1, 'A'), device(2, 'B')]);
  mapFirst(initial, 2, 16400, 2, '功率');
  const directory = new Map([[1, memberEcho(1)], [2, { reason: '缺少独立回显' }]]);
  const { match, warnings } = applyStationEcho(initial, stationEchoScope(initial, 0), directory);
  assert.equal(match.sections[2].fields.get('A').get(0), AGC_ECHO_FIELD);
  assert.equal(match.sections[2].fields.get('B').get(0), 'tag:功率');
  assert.match(warnings.join(''), /缺少独立回显/);
  const retry = applyStationEcho(match, stationEchoScope(match, 0, 'A'), new Map([[1, { reason: '没有控制路由' }]]));
  assert.equal(retry.match, match);
  assert.match(retry.warnings.join(''), /没有控制路由/);
  const moved = applyStationEcho(match, stationEchoScope(match, 1, 'A'), directory);
  assert.deepEqual([...moved.match.sections[2].fields.get('A')], [[1, AGC_ECHO_FIELD]]);
  assert.equal(match.sections[2].fields.get('A').get(0), AGC_ECHO_FIELD);
});
