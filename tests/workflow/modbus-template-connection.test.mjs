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

function readKeys(...tables) {
  return resolveRouteOrigins(tables).map(device => {
    assert.equal(typeof device.readTableKey, 'string');
    assert.ok(device.readTableKey.length, device.connection.conn_name);
    assert.ok(!device.unavailable);
    return device.readTableKey;
  });
}

// 平台点被手工换算或改名后仍是可读点，读取配置一致即可跨协议、跨来源分组。
test('按实际读取点全集分组，保留各自原顺序和未关联模板的手工点', () => {
  const a = make('a', ['p0', 'p1']);
  a.application.mappings[0].target_tag = '交流有功功率';
  a.application.mappings[1].target_tag = '交流无功功率';
  const points = [
    { ...a.points[0], tag: '交流有功功率', scale_decimal: '0.001', scale: 0.001 },
    { ...a.points[1], tag: '交流无功功率', deadband_decimal: '0.05', deadband: 0.05 },
    { ...a.points[1], tag: '手工补点', address: 777 },
  ];
  const first = sourceTable(1, '甲', points, [a.application]);
  const next = sourceTable(2, '乙', [...points].reverse(), [], 'ModbusTCP');
  first.linkSignature = api.modbusLinkSignature({ device_id: 1, poll_interval_ms: 1000 });
  next.linkSignature = api.modbusLinkSignature({ tcp: { unit_id: 2 }, poll_interval_ms: 5000 });
  const other = sourceTable(3, '丙', points, [{ ...a.application, platform_id: 'two', template_id: 'another' }]);
  const [owner, reversed, elsewhere] = resolveRouteOrigins([first, next, other]);
  assert.ok(owner.readTableKey);
  assert.equal(owner.readTableKey, reversed.readTableKey);
  assert.equal(owner.readTableKey, elsewhere.readTableKey);
  assert.deepEqual(reversed.points.map(p => p.tag), ['手工补点', '交流无功功率', '交流有功功率']);
  assert.deepEqual(owner.points.filter(p => p.readable).map(p => p.tag), points.map(p => p.tag));
  assert.equal(owner.points[0].signature, reversed.points[2].signature);
  assert.equal(buildCopyBindings(first), first.table.template_bindings_json);
});

test('读取点顺序可以改变，同一组标签与地址交换对应关系时须分组', () => {
  const { points: [p] } = make('a', ['p1']);
  const q = { ...p, address: p.address + 1, tag: '另一个点' };
  const [original, reordered, swapped] = readKeys(
    sourceTable(1, '甲', [p, q]), sourceTable(2, '乙', [q, p]),
    sourceTable(3, '丙', [{ ...p, tag: q.tag }, { ...q, tag: p.tag }]),
  );
  assert.equal(reordered, original);
  assert.notEqual(swapped, original);
});

test('混合模板、旧记录重复来源和损坏的绑定不限制读取点分组', () => {
  const a = make('a', ['p0'], '甲_');
  const b = make('b', ['p0'], '乙_');
  const points = [...a.points, { ...b.points[0], address: 110 }];
  const repeated = sourceTable(1, '甲', points, [a.application, b.application]);
  const mixed = sourceTable(2, '乙', points, [a.application, { ...b.application, template_id: 'other' }]);
  const bad = sourceTable(3, '丙', points);
  bad.table.template_bindings_json = '{"schema_version":2}';
  const invalid = sourceTable(4, '丁', points);
  invalid.table.template_bindings_json = '{';
  assert.equal(new Set(readKeys(repeated, mixed, bad, invalid, sourceTable(5, '戊', points))).size, 1);
});

test('同一模板任一读点不同即分开，逐项核对读点定义及 Decimal20 末位', () => {
  const sample = make('a', ['p0', 'p1']);
  const point = { ...sample.points[0], scale_decimal: '0.12345678901234567891' };
  const rows = (id, changes = {}) => sourceTable(id, '采集' + id, [sample.points[1], { ...point, ...changes }], [sample.application]);
  const first = rows(1);
  const variants = {
    tag: '点0改名', function: 2, address: 101, data_type: 5, word_order: 2, byte_order: 2,
    scale_decimal: '0.12345678901234567892', offset_decimal: '1e-20', deadband_decimal: '1e-20',
  };
  const [base, ...keys] = readKeys(first, ...Object.entries(variants).map(([field, value], i) => rows(i + 2, { [field]: value })));
  keys.forEach((value, index) => assert.notEqual(value, base, Object.keys(variants)[index]));
  const [equivalent, subset, changedBase] = readKeys(
    rows(20, { scale_decimal: '12345678901234567891e-20', offset_decimal: '0.0', deadband_decimal: '0.000' }),
    sourceTable(21, '少一个读点', [point], [sample.application]), { ...rows(22), addressBase: 2 },
  );
  assert.equal(equivalent, base);
  assert.notEqual(subset, base);
  assert.notEqual(changedBase, base);
});

test('同址 BOOL 读点按寄存器数量、位索引和枚举值区分，线圈读取也计入分组', () => {
  const { points: [numeric] } = make('a', ['p1']);
  const bit = { ...numeric, data_type: 1, tag: '运行', reg_count: 1, bit_index: 0, enum_value: null };
  const variants = [
    bit, { ...bit, reg_count: 2 }, { ...bit, bit_index: 1 },
    { ...bit, bit_index: null, enum_value: 0 }, { ...bit, bit_index: null, enum_value: 1 },
  ];
  const keys = readKeys(...variants.map((p, i) => sourceTable(i + 1, '设备' + i, [p])));
  assert.equal(new Set(keys).size, variants.length);
  const coil = { ...bit, function: 1, bit_index: null };
  const [coilOnly, withCoil] = resolveRouteOrigins([
    sourceTable(10, '线圈', [coil]), sourceTable(11, '混合', [bit, { ...coil, tag: '使能' }]),
  ]);
  assert.ok(coilOnly.points[0].readable);
  assert.ok(coilOnly.readTableKey);
  assert.ok(withCoil.readTableKey);
  assert.notEqual(withCoil.readTableKey, keys[0]);
});

test('单写、多写及线圈写均不参与分组，空表与仅写点表无读取点标识', () => {
  const { points: [multi, single] } = make('a', ['p0', 'p1']);
  const writes = [
    { ...single, tag: '单写', function: 4 },
    { ...multi, tag: '多写', function: 5 },
    { ...single, tag: '写线圈', function: 6, data_type: 1 },
  ];
  const [plain, withWrites, changed] = readKeys(
    sourceTable(1, '只读', [multi]), sourceTable(2, '读写', [...writes, multi]),
    sourceTable(3, '写点不同', [multi, { ...writes[0], tag: '另一个写点', address: 800 }]),
  );
  assert.equal(withWrites, plain);
  assert.equal(changed, plain);
  const [empty, writeOnly] = resolveRouteOrigins([sourceTable(4, '空表', []), sourceTable(5, '只写', writes)]);
  assert.equal(empty.readTableKey, undefined);
  assert.equal(writeOnly.readTableKey, undefined);
  assert.deepEqual(writeOnly.points.map(p => p.readable), [false, false, false]);
});

test('AGC 绑定只核对数值写寄存器，非法写点不影响读取分组，修改写地址改变绑定定义', () => {
  const { points: [read] } = make('a', ['p0']);
  const write = { ...read, tag: '单写', function: 4, data_type: 2, reg_count: 1 };
  const points = [read, write, { ...write, tag: '多写', function: 5, data_type: 5, reg_count: 2 },
    { ...write, tag: '布尔', data_type: 1 }, { ...write, tag: '线圈', function: 6, data_type: 1 },
    { ...write, tag: '数量错误', reg_count: 2 }, { ...write, tag: '倍率错误', scale_decimal: 'abc' }];
  const [first, second] = resolveRouteOrigins([
    sourceTable(1, '甲', points), sourceTable(2, '乙', [read, { ...write, address: write.address + 1 }]),
  ]);
  assert.ok(first.readTableKey);
  assert.equal(first.readTableKey, second.readTableKey);
  assert.deepEqual(first.points.map(p => !!p.writeSignature), [false, true, true, false, false, false, false]);
  assert.notEqual(first.points[1].writeSignature, second.points[1].writeSignature);
});

// 手工首台不写入任何元数据，复制记录仅跟随副本，复制的复制不嵌套旧记录。
for (const protocol of ['ModbusRTU', 'ModbusTCP']) {
  test(protocol + ' 保留首台复制记录，副本缺少或修改读点后按实际配置另分组', () => {
    const { points } = make('sample', ['p0', 'p1', 'p2']);
    points.push({ ...points[1], tag: '写点', function: 4 });
    const first = sourceTable(7, '手工首台', points, [], protocol);
    const second = copyTable(first, 8, '不按编号命名');
    const third = copyTable(second, 9, '独立命名');
    const unrelated = sourceTable(10, '手工首台_copy', points, [], protocol);
    assert.equal(first.table.template_bindings_json, '');
    assert.equal(second.table.template_bindings_json, third.table.template_bindings_json);
    const bindings = api.parseTemplateBindings(second.table.template_bindings_json);
    assert.deepEqual(bindings.applications, []);
    assert.deepEqual(bindings.copy_origin.root, first.connection);
    third.table.points.splice(1, 1);
    third.table.points[0].scale_decimal = '0.12345678901234567891';
    const [c, a, b, x] = resolveRouteOrigins([third, first, second, unrelated]);
    assert.ok(a.readTableKey && c.readTableKey);
    assert.equal(a.readTableKey, b.readTableKey);
    assert.equal(a.readTableKey, x.readTableKey);
    assert.notEqual(a.readTableKey, c.readTableKey);
    assert.notEqual(c.points[0].signature, a.points[0].signature);
    assert.equal(c.points[1].signature, a.points[2].signature);
    assert.equal(c.points[2].readable, false);
    const rebuilt = sourceTable(99, '手工首台', points, [], protocol);
    const [replacement] = resolveRouteOrigins([rebuilt, second]);
    assert.equal(replacement.readTableKey, a.readTableKey);
    assert.equal(replacement.connection.conn_id, 99);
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
  assert.ok(a.readTableKey);
  assert.equal(a.readTableKey, b.readTableKey);
  const raw = entries[1].table.template_bindings_json;
  assert.equal(raw, copy.table.template_bindings_json);
  const o = { ...options([], copy.table.points), bindings: api.parseTemplateBindings(raw) };
  const result = api.applyConnectionTemplateChanges({ ...o, selectedIds: choose(o, r => r.source_point_id === 'p1') });
  assert.equal(result.bindings.applications.length, 1);
  assert.deepEqual(result.bindings.copy_origin, JSON.parse(raw).copy_origin);
  const [updated] = resolveRouteOrigins([{ ...copy, table: {
    ...copy.table, points: result.points, template_bindings_json: JSON.stringify(result.bindings),
  } }]);
  assert.deepEqual(result.bindings.applications[0].mappings.map(m => [m.target_tag, m.source_point_id]), [['点1', 'p1']]);
  assert.deepEqual(updated.points.filter(p => p.readable).map(p => p.tag), ['点0', '点1']);
  assert.ok(updated.readTableKey);
  assert.notEqual(updated.readTableKey, a.readTableKey);
  assert.equal(updated.readTableKey, readKeys(sourceTable(3, '全手工', result.points))[0]);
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
    const byName = new Map(tables.map(({ table }) => [table.conn_name, table.template_bindings_json]));
    assert.ok(!byName.get('首台'));
    assert.deepEqual(api.parseTemplateBindings(byName.get('副本')).copy_origin.root, owner);
    assert.equal(byName.get('副本'), byName.get('再次复制'));
    assert.ok(origins[0].readTableKey);
    assert.equal(new Set(origins.map(row => row.readTableKey)).size, 1);
    assert.equal(new Set(origins.map(row => row.connection.conn_id)).size, 3);
    for (const item of origins) assert.deepEqual(item.points.map(p => p.tag), ['点0', '点1']);
  });
}

// 旧副本记录里的顺序或字段冲突不改变实际读取点表。
test('不同批次、损坏或过期的复制记录不影响分组，地址基准仍须相同', () => {
  const { points } = make('a', ['p0', 'p1']);
  const first = sourceTable(1, '首台', points);
  const before = copyTable(first, 2, '早期副本');
  first.table.points.reverse();
  const after = copyTable(first, 3, '后期副本');
  assert.notEqual(before.table.template_bindings_json, after.table.template_bindings_json);
  assert.equal(new Set(readKeys(first, before, after)).size, 1);
  const broken = structuredClone(before);
  const raw = JSON.parse(broken.table.template_bindings_json);
  raw.copy_origin.fields[0] = raw.copy_origin.fields[1];
  broken.table.template_bindings_json = JSON.stringify(raw);
  const [a, b] = resolveRouteOrigins([first, broken]);
  assert.ok(a.readTableKey);
  assert.equal(a.readTableKey, b.readTableKey);
  const [changed] = resolveRouteOrigins([{ ...before, addressBase: 2 }]);
  assert.ok(changed.readTableKey);
  assert.notEqual(changed.readTableKey, b.readTableKey);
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
  const blank = sourceTable(5, '空标签', [{ ...points[0], tag: ' ' }]);
  const badBase = { ...sourceTable(6, '无效基准', points), addressBase: 99 };
  for (const row of resolveRouteOrigins([duplicate, wrong, broken, stale, blank, badBase])) {
    assert.equal(row.readTableKey, undefined);
    assert.equal(row.unavailable, true);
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
