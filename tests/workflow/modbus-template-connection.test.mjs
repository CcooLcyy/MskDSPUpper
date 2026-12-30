import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as api from '../../src/features/modbus-templates/bindings.ts';
import { buildCopyBindings, resolveRouteOrigins } from '../../src/features/modbus-templates/route-origin-core.ts';
import { createEmptyWorkspace } from '../../src/offline/workspace/types.ts';
import { parseWorkspace, serializeWorkspace } from '../../src/offline/workspace/serialize.ts';
import { createWorkspaceApi, copyWorkspaceModbusLink } from '../../src/offline/adapter/workspace-api.ts';
import { createWorkspace, closeWorkspace } from '../../src/offline/workspace/store.ts';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/modbus-templates/aiswei-inverter-v2-1-5.json', import.meta.url), 'utf8'));
const template = { ...fixture, points: fixture.points.slice(0, 4).map((p, i) => ({ ...p, id: `p${i}`, tag: `点${i}`, address: 100 + i * 10, condition: '' })) };
const make = (id, ids, prefix = '', revision = '1') => api.createApplication({ platformId: 'one', templateId: 'db', revision, template, addressBase: 1, prefix, selectedIds: ids, existingPoints: [], applicationId: id });
const options = (apps, current, latest = template, revision = '2') => ({ bindings: { schema_version: 1, applications: apps }, current, latest, revision, platformId: 'one', templateId: 'db', addressBase: 1 });
const choose = (o, predicate) => api.planConnectionTemplateChanges(o).rows.filter(predicate).map(r => r.id);

const sourceTable = (id, name, points, applications = [], moduleName = 'ModbusRTU') => ({
  connection: { conn_id: id, conn_name: name, module_name: moduleName }, addressBase: 1,
  table: { conn_name: name, points, template_bindings_json: applications.length ? JSON.stringify({ schema_version: 1, applications }) : '' },
});
const copyTable = (source, id, name) => {
  const next = sourceTable(id, name, structuredClone(source.table.points), [], source.connection.module_name);
  next.table.template_bindings_json = buildCopyBindings(source);
  return next;
};

test('核对相同采集配置允许属性顺序不同，但区分实际的串口和从机地址', () => {
  const signature = api.modbusLinkSignature;
  const original = { serial: { device: 'COM2', baud_rate: 9600 }, device_id: 4 };
  assert.equal(signature(original), signature({ device_id: 4, serial: { baud_rate: 9600, device: 'COM2' } }));
  assert.notEqual(signature(original), signature({ ...original, device_id: 5 }));
  assert.notEqual(signature(original), signature({ ...original, serial: { device: 'COM3', baud_rate: 9600 } }));
});

// 同平台模板以源点 ID 相认，保留现场标签和顺序，其他平台及不同模板不能参与。
test('路由来源按唯一模板记录识别，现场改名和无对应字段互不牵连', () => {
  const a = make('a', ['p0', 'p1']);
  const b = make('b', ['p0', 'p1'], 'B_', '3');
  b.application.mappings[0].target_tag = '现场改名';
  b.points[0] = { ...b.points[0], tag: '现场改名' };
  b.points[1] = { ...b.points[1], address: 777 };
  const first = sourceTable(1, '甲', a.points, [a.application]);
  const second = sourceTable(2, '乙', [...b.points].reverse(), [b.application], 'ModbusTCP');
  const other = sourceTable(3, '丙', a.points, [{ ...a.application, platform_id: 'two' }]);
  const [owner, renamed, elsewhere] = resolveRouteOrigins([first, second, other]);
  assert.equal(owner.origin.kind, 'template');
  assert.equal(owner.origin.groupKey, renamed.origin.groupKey);
  assert.notEqual(owner.origin.groupKey, elsewhere.origin.groupKey);
  assert.deepEqual(renamed.points.map(p => p.tag), ['B_点1', '现场改名']);
  assert.equal(renamed.points[1].fieldKey, 'p0');
  assert.equal(renamed.points[0].fieldKey, undefined);
  assert.ok(renamed.warning);
  assert.equal(buildCopyBindings(first), first.table.template_bindings_json);
});

// 同一连接若有多种模板、重复源字段、无效记录或连接地址基准不符，不自动认领。
test('路由来源只接受可靠的模板对应', () => {
  const a = make('a', ['p0'], '甲_');
  const b = make('b', ['p0'], '乙_');
  const repeated = sourceTable(1, '甲', [...a.points, ...b.points], [a.application, b.application]);
  const mixed = sourceTable(2, '乙', [...a.points, ...b.points], [a.application, { ...b.application, template_id: 'other' }]);
  const bad = sourceTable(3, '丙', a.points);
  bad.table.template_bindings_json = '{"schema_version":2}';
  const wrongBase = { ...sourceTable(4, '丁', a.points, [a.application]), addressBase: 2 };
  for (const device of resolveRouteOrigins([repeated, mixed, bad, wrongBase])) {
    assert.equal(device.origin, undefined);
    assert.ok(device.warning);
    assert.ok(device.points.every(p => !p.fieldKey));
  }
});

// 手工首台不写入任何元数据，复制记录仅跟随副本，复制的复制不嵌套旧记录。
for (const protocol of ['ModbusRTU', 'ModbusTCP']) {
  test(protocol + ' 手工连接按明确复制来源归组，缺项、改点及写点不挪动其他字段', () => {
    const { points } = make('sample', ['p0', 'p1', 'p2']);
    points.push({ ...points[0], tag: '写点', function: 4 });
    const first = sourceTable(7, '手工首台', points, [], protocol);
    const second = copyTable(first, 8, '不按编号命名');
    const third = copyTable(second, 9, '独立命名');
    const unrelated = sourceTable(10, '手工首台_copy', points, [], protocol);
    assert.equal(first.table.template_bindings_json, '');
    assert.equal(second.table.template_bindings_json, third.table.template_bindings_json);
    assert.deepEqual(api.parseTemplateBindings(second.table.template_bindings_json).applications, []);
    third.table.points.splice(1, 1);
    third.table.points[0].scale_decimal = '0.12345678901234567891';
    const [c, a, b, x] = resolveRouteOrigins([third, first, second, unrelated]);
    assert.equal(a.origin.kind, 'copy');
    assert.equal(a.origin.groupKey, b.origin.groupKey);
    assert.equal(a.origin.groupKey, c.origin.groupKey);
    assert.equal(x.origin, undefined);
    assert.equal(c.points[0].fieldKey, undefined);
    assert.ok(c.points[1].fieldKey);
    assert.equal(c.points[1].fieldKey, a.points[2].fieldKey);
    assert.equal(c.points[2].readable, false);
    assert.equal(c.points[2].fieldKey, undefined);
    const rebuilt = sourceTable(99, '手工首台', points, [], protocol);
    assert.equal(resolveRouteOrigins([rebuilt, second])[0].origin, undefined);
  });
}

// 副本另存后仍能关联首台，之后添加平台点时只将明确应用的点认作模板字段。
test('复制记录可随工作区保存，不占用平台模板或自动认领手工点', () => {
  const first = sourceTable(1, '甲', make('a', ['p0']).points);
  const copy = copyTable(first, 2, '乙');
  const workspace = createEmptyWorkspace('测试工作区', '2026-01-01T00:00:00.000Z');
  workspace.conn_ids = { map: { 'ModbusRTU\u0000甲': 1, 'ModbusRTU\u0000乙': 2 }, next_conn_id: 3 };
  workspace.config.modbus_rtu.links = [first, copy].map(s => ({
    link: { config: { conn_name: s.connection.conn_name, address_base: s.addressBase } },
    point_table: { ...s.table, replace: true },
  }));
  const restored = parseWorkspace(serializeWorkspace(workspace));
  const entries = [first, copy].map((s, i) => ({ ...s, table: restored.config.modbus_rtu.links[i].point_table }));
  const [a, b] = resolveRouteOrigins(entries);
  assert.equal(a.origin.groupKey, b.origin.groupKey);
  const raw = entries[1].table.template_bindings_json;
  const o = { ...options([], copy.table.points), bindings: api.parseTemplateBindings(raw) };
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds: choose(o, r => r.source_point_id === 'p1') });
  assert.equal(result.bindings.applications.length, 1);
  assert.deepEqual(result.bindings.copy_origin, JSON.parse(raw).copy_origin);
  const [updated] = resolveRouteOrigins([{ ...copy, table: {
    ...copy.table, points: result.points, template_bindings_json: JSON.stringify(result.bindings),
  } }]);
  assert.equal(updated.origin.kind, 'template');
  assert.equal(updated.points.find(p => p.tag === '点1').fieldKey, 'p1');
  assert.equal(updated.points.find(p => p.tag === '点0').fieldKey, undefined);
});

for (const [module_name, prefix] of [['ModbusRTU', 'modbusRtu'], ['ModbusTCP', 'modbusTcp']]) {
  test(module_name + ' 离线手工录入再复制两次，保留实际工作区点表和同一首台，错误编号不留空副本', async t => {
    createWorkspace('复制路由来源');
    t.after(() => closeWorkspace());
    const port = createWorkspaceApi();
    const first = await port[prefix + 'UpsertLink']({ conn_name: '首台', address_base: 1 }, true);
    const { points } = make('source', ['p0', 'p1']);
    await port[prefix + 'UpsertPointTable']('首台', points, true);
    const owner = { module_name, conn_name: '首台', conn_id: first.conn_id };
    assert.throws(() => copyWorkspaceModbusLink({ ...owner, conn_id: 9000 }, '未完成'), /变化/);
    copyWorkspaceModbusLink(owner, '副本');
    const second = await port[prefix + 'GetLink']('副本');
    copyWorkspaceModbusLink({ ...owner, conn_name: '副本', conn_id: second.conn_id }, '再次复制');
    const links = await port[prefix + 'ListLinks']();
    assert.equal(links.length, 3);
    const tables = await Promise.all(links.map(async ({ config, conn_id }) => ({
      connection: { module_name, conn_name: config.conn_name, conn_id }, addressBase: config.address_base,
      table: await port[prefix + 'GetPointTable'](config.conn_name),
    })));
    const origins = resolveRouteOrigins(tables);
    assert.equal(origins[0].origin.kind, 'copy');
    assert.equal(new Set(origins.map(row => row.origin.groupKey)).size, 1);
    assert.equal(new Set(origins.map(row => row.connection.conn_id)).size, 3);
    for (const item of origins) assert.deepEqual(item.points.map(p => p.tag), ['点0', '点1']);
  });
}

// 不同时间复制了不同的点表时，同一字段序号不能作为自动对应依据。
test('冲突、损坏或过期的复制来源回退手动分组', () => {
  const { points } = make('a', ['p0', 'p1']);
  const first = sourceTable(1, '首台', points);
  const before = copyTable(first, 2, '早期副本');
  first.table.points.reverse();
  const after = copyTable(first, 3, '后期副本');
  for (const row of resolveRouteOrigins([first, before, after])) {
    assert.equal(row.origin, undefined);
    assert.match(row.warning, /不同版本/);
    assert.ok(row.points.every(p => !p.fieldKey));
  }
  const broken = structuredClone(before);
  const raw = JSON.parse(broken.table.template_bindings_json);
  raw.copy_origin.fields[0] = raw.copy_origin.fields[1];
  broken.table.template_bindings_json = JSON.stringify(raw);
  const [a, b] = resolveRouteOrigins([first, broken]);
  assert.equal(a.origin, undefined);
  assert.equal(b.origin, undefined);
  assert.match(b.warning, /复制来源记录无效/);
  const [changed] = resolveRouteOrigins([{ ...before, addressBase: 2 }]);
  assert.equal(changed.origin, undefined);
  assert.notEqual(changed.points[0].signature, b.points[0].signature);
});

// 不能使用失败、重复 Tag 或跨目标的点表快照。
test('路由来源拒绝重复或不完整的连接点表', () => {
  const { points } = make('a', ['p0']);
  const duplicate = sourceTable(1, '甲', [...points, ...points]);
  const wrong = sourceTable(2, '乙', points);
  wrong.table.conn_name = '同名旧连接';
  const broken = sourceTable(3, '丙', points);
  broken.table.page = { revision: '1', offset: 0, point_count: 2, block_count: 0, total: 2, unfiltered_total: 2 };
  const stale = sourceTable(4, '丁', points);
  stale.table.revision = '2';
  stale.table.page = { ...broken.table.page, point_count: 1, total: 1, unfiltered_total: 1 };
  for (const row of resolveRouteOrigins([duplicate, wrong, broken, stale])) {
    assert.deepEqual(row.points, []);
    assert.ok(row.warning);
  }
});

// 验证首次应用不加前缀且全部等待用户手选。
test('连接首次应用与补加共用无前缀入口', () => {
  const o = options([], []);
  const rows = api.planConnectionTemplateChanges(o).rows;
  assert.ok(rows.every(r => r.kind === 'added' && !r.selected));
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds: [rows[0].id] });
  assert.equal(result.points[0].tag, '点0');
  assert.equal(result.bindings.applications[0].prefix, '');
});

// 验证分散于历史记录的点均被识别，局部接受只更新对应来源。
test('多条版本记录统一比较并保留跳过的逐点基线', () => {
  const a = make('a', ['p0']);
  const b = make('b', ['p1'], '', '2');
  const latest = { ...template, points: template.points.map(p => ({ ...p, scale: '2' })) };
  const o = options([a.application, b.application], [...a.points, ...b.points], latest, '3');
  const rows = api.planConnectionTemplateChanges(o).rows;
  assert.equal(rows.filter(r => r.kind === 'modified').length, 2);
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds: [rows.find(r => r.current?.tag === '点1').id] });
  assert.deepEqual(result.bindings.applications[0], a.application);
  assert.equal(result.bindings.applications[1].mappings[0].source_revision, '3');
  assert.doesNotThrow(() => api.parseTemplateBindings(JSON.stringify(result.bindings)));
});

// 验证历史重复源点具有独立行身份，不会静默丢弃任何映射。
test('同源点分属不同旧记录仍独立维护且新点不继承前缀', () => {
  const a = make('a', ['p0'], 'A_');
  const b = make('b', ['p0'], 'B_');
  const o = options([a.application, b.application], [...a.points, ...b.points]);
  const rows = api.planConnectionTemplateChanges(o).rows;
  assert.equal(rows.filter(r => r.kind === 'applied').length, 2);
  assert.equal(new Set(rows.map(r => r.id)).size, rows.length);
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds: choose(o, r => r.next?.tag === '点1') });
  assert.ok(result.points.some(p => p.tag === 'A_点0'));
  assert.ok(result.points.some(p => p.tag === 'B_点0'));
  assert.ok(result.points.some(p => p.tag === '点1'));
  assert.equal(result.bindings.applications.length, 3);
});

// 验证现场重命名映射保留，而平台明确改名呈现待接受差异。
test('旧前缀和现场重命名不被自动改名，平台改名有预览', () => {
  const a = make('a', ['p0'], 'A_');
  a.application.mappings[0].target_tag = '现场标签';
  const current = a.points.map(p => ({ ...p, tag: '现场标签' }));
  const o = options([a.application], current);
  assert.equal(api.planConnectionTemplateChanges(o).rows.find(r => r.current).kind, 'applied');
  const changed = { ...template, points: template.points.map(p => p.id === 'p0' ? { ...p, tag: '平台新标签' } : p) };
  const row = api.planConnectionTemplateChanges({ ...o, latest: changed }).rows.find(r => r.current);
  assert.equal(row.kind, 'conflict');
  assert.equal(row.next.tag, '平台新标签');
});

// 验证旧版本和不同地址基准仍阻断，不能通过记录聚合绕过保护。
test('所有历史记录都执行版本与地址基准保护', () => {
  const a = make('a', ['p0']);
  const b = make('b', ['p1'], '', '4');
  assert.throws(() => api.planConnectionTemplateChanges(options([a.application, b.application], [...a.points, ...b.points])), /旧于/);
  assert.throws(() => api.planConnectionTemplateChanges({ ...options([a.application], a.points), addressBase: 2 }), /地址基准/);
});

// 验证增改删组合检查先释放被替换点，不受应用记录顺序影响。
test('跨旧记录混合更新删除和补点保留未选配置', () => {
  const a = make('a', ['p0']);
  const b = make('b', ['p1']);
  const latest = { ...template, points: template.points.filter(p => p.id !== 'p1').map(p => p.id === 'p0' ? { ...p, scale: '2' } : p) };
  const o = options([a.application, b.application], [...a.points, ...b.points], latest);
  const selectedIds = choose(o, r => r.kind !== 'applied' && r.next?.tag !== '点3');
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds });
  assert.deepEqual(result.points.map(p => p.tag).sort(), ['点0', '点2']);
  assert.ok(result.bindings.applications.some(app => app.mappings.some(m => m.source_point_id === 'p2')));
  assert.doesNotThrow(() => api.parseTemplateBindings(JSON.stringify(result.bindings)));
});

// 验证现场已有同源点时不重复显示补回旧副本，且保留历史来源不丢失。
test('同源残留旧映射与现存映射只产生一个现场候选', () => {
  const a = make('a', ['p0'], '旧_');
  const b = make('b', ['p0']);
  const o = options([a.application, b.application], b.points);
  const rows = api.planConnectionTemplateChanges(o).rows;
  assert.equal(rows.filter(r => r.source_point_id === 'p0').length, 1);
  assert.equal(rows.find(r => r.source_point_id === 'p0').kind, 'applied');
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds: choose(o, r => r.next?.tag === '点1') });
  assert.deepEqual(result.bindings.applications[0], a.application);
});

// 验证跨模板残留映射先显示重新添加，再原子迁移本次选中的来源。
test('跨模板来源迁移有重新添加预览且只迁移所选点', () => {
  const a = make('a', ['p0', 'p1']);
  a.application.template_id = 'other';
  const o = options([a.application], []);
  const row = api.planConnectionTemplateChanges(o).rows.find(r => r.source_point_id === 'p0');
  assert.equal(row.kind, 'readded');
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds: [row.id] });
  assert.equal(result.transfers.length, 1);
  assert.equal(result.transfers[0].source_point_id, 'p0');
  assert.deepEqual(result.bindings.applications[0].mappings.map(m => m.source_point_id), ['p1']);
  assert.ok(result.bindings.applications[0].excluded_source_ids.includes('p0'));
});

// 验证一次接受跨记录地址交换时先释放旧点，避免按顺序校验误报冲突。
test('跨应用地址交换可在同一次选择中通过', () => {
  const a = make('a', ['p0']);
  const b = make('b', ['p1']);
  const latest = { ...template, points: template.points.map(p => p.id === 'p0' ? { ...p, address: 110 } : p.id === 'p1' ? { ...p, address: 100 } : p) };
  const o = options([a.application, b.application], [...a.points, ...b.points], latest);
  const selectedIds = choose(o, r => r.kind === 'modified');
  const preview = api.planConnectionTemplateChanges({ ...o, selectedIds });
  assert.ok(preview.rows.filter(r => selectedIds.includes(r.id)).every(r => !r.blocked));
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds });
  assert.equal(result.points.find(p => p.tag === '点0').address, 110);
  assert.equal(result.points.find(p => p.tag === '点1').address, 100);
});

// 验证初次排除点不阻止仅版本修订确认，真正后续新增点仍阻止完整版本推进。
test('初次排除点允许确认版本且无关记录形状保持不变', () => {
  const a = make('a', ['p0']);
  const unrelated = make('other', ['p1']);
  unrelated.application.platform_id = 'another';
  delete unrelated.application.excluded_source_ids;
  const o = options([a.application, unrelated.application], [...a.points, ...unrelated.points]);
  assert.equal(api.planConnectionTemplateChanges(o).acknowledgeOnly, true);
  const result = api.applyConnectionTemplateChanges(o);
  assert.equal(result.bindings.applications[0].revision, '2');
  assert.deepEqual(result.bindings.applications[1], unrelated.application);
  assert.deepEqual(result.points, o.current);
  const newer = { ...template, points: [...template.points, { ...template.points[0], id: 'new', tag: '新点', address: 800 }] };
  const withNew = { ...o, latest: newer };
  assert.equal(api.planConnectionTemplateChanges(withNew).acknowledgeOnly, false);
  assert.throws(() => api.applyConnectionTemplateChanges(withNew), /选择/);
});

// 验证两条历史同源映射改为同一平台标签时展示冲突，不让整个列表因重复标签消失。
test('重复历史源点同时改名时保持可取消的冲突预览', () => {
  const a = make('a', ['p0'], 'A_');
  const b = make('b', ['p0'], 'B_');
  const latest = { ...template, points: template.points.map(p => p.id === 'p0' ? { ...p, tag: '平台新标签' } : p) };
  const o = options([a.application, b.application], [...a.points, ...b.points], latest);
  const selectedIds = choose(o, r => r.source_point_id === 'p0');
  const plan = api.planConnectionTemplateChanges({ ...o, selectedIds });
  assert.ok(plan.rows.filter(r => selectedIds.includes(r.id)).every(r => r.blocked));
  assert.throws(() => api.applyConnectionTemplateChanges({ ...o, selectedIds }), /冲突/);
});
