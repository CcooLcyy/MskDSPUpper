import assert from 'node:assert/strict';
import test from 'node:test';
import { createDataCenterQueries } from '../../src/services/data-center-queries.ts';
import { canChangeSource, createPointRouteService, isRoutablePoint } from '../../src/pages/IEC104/point-route-service.ts';

const target = { connName: '调度', connId: 7 };
const owner = { conn_id: 7, module_name: 'IEC104', conn_name: '调度' };
const source = { conn_id: 2, module_name: 'ModbusRTU', conn_name: '逆变器', tag: 'P' };
const point = { tag: '有功', ioa: 16385, point_type: 1, business_type: 2, scale_decimal: '0.12345678901234567890' };
const signal = { tag: '并网', ioa: 1, point_type: 2, business_type: 1 };
const route = { src: source, dst: { ...owner, tag: point.tag } };
const previous = { src: { ...source, conn_id: 3, conn_name: '旧设备', tag: '旧值' }, dst: route.dst };
const internal = { src: { module_name: 'ControlOrchestrator', conn_name: 'control-orchestrator', tag: '内部点' }, dst: route.dst };

// 复用旧设备/工作区的查询实现。仅提供读取、追加和定向删除接口，额外操作会直接失败。
function fixture(routes = [], destination = target) {
  const state = {
    points: [point, signal], routes: [...routes], writes: [], current: true,
    link: { conn_id: owner.conn_id, state: 2, runtime_generation: destination.runtimeGeneration,
      config: { conn_name: owner.conn_name, station_role: 0, role: 1 } },
    connections: [owner, source, { ...previous.src, tag_count: 0 }], sourceTags: ['P', '并网状态'],
  };
  const current = () => state.current;
  const api = {
    iec104GetLink: async () => state.link,
    iec104GetPointTable: async () => ({ conn_name: target.connName, points: state.points }),
    dcListConnections: async () => state.connections,
    dcGetConnTags: async conn_id => ({
      conn_id, tags: conn_id === owner.conn_id ? state.points.map(row => row.tag) : conn_id === source.conn_id ? state.sourceTags : [],
    }),
    dcListRoutes: async () => state.routes,
    dcUpsertRoutes: async (rows, replace) => {
      state.writes.push(['追加', rows, replace]);
      state.routes.push(...rows);
      state.afterAdd?.();
    },
    dcDeleteRoutes: async rows => {
      state.writes.push(['删除', rows]);
      state.routes = state.routes.filter(row => !rows.includes(row));
      state.afterDelete?.();
    },
  };
  const pages = createDataCenterQueries(api, async query => state.page?.(query) ?? null, current);
  const service = createPointRouteService(api, pages);
  return Object.assign(state, {
    api,
    read: tags => service.readPointRoutes(destination, current, tags),
    save: (changes = [{ point, source }]) => service.savePointRoutes(destination, changes, current),
    change: () => service.savePointRoutes(destination, [{ point, source, previous }], current),
    edit: edits => service.saveRouteEdits(destination, edits, current),
  });
}

test('从站已有点仅允许有效遥测遥信，旧点按 IOA 识别，固定值及控制点不参与', () => {
  assert.ok(isRoutablePoint({ ...signal, business_type: 0 }));
  assert.ok(isRoutablePoint(point));
  for (const invalid of [{ fixed_value_enabled: true, fixed_value: 0 }, { business_type: 3 },
    { business_type: 4 }, { business_type: 5 }, { business_type: 0, ioa: 30000 }, { point_type: 2 }]) {
    assert.equal(isRoutablePoint({ ...point, ...invalid }), false);
  }
  assert.equal(canChangeSource(internal), false);
});

test('按实际目标与原始标签索引，包含内部和多条入向，排除同名其他站及反向路由', async () => {
  const stable = { src: previous.src, dst: { ...route.dst, conn_id: undefined } };
  const other = { src: source, dst: { ...route.dst, conn_name: '其他站', conn_id: 8 } };
  const state = fixture([stable, internal, other, { src: route.dst, dst: source }, { src: source, dst: { ...owner, tag: '有功 ' } }]);
  assert.deepEqual(await state.read(['有功']), new Map([['有功', [stable, internal]]]));
  assert.equal((await state.read()).size, 2);
  state.api.dcListRoutes = async () => { throw new Error('路由读取超时'); };
  assert.equal((await state.read([])).size, 0);
  await assert.rejects(state.read(), /路由读取超时/);
});

test('路由查询只带所需连接和点名，分窗收齐后才判断已配置', async () => {
  const state = fixture();
  const tags = Array.from({ length: 513 }, (_, i) => '点' + i);
  const rows = tags.map(tag => ({ src: source, dst: { ...owner, tag } }));
  const offsets = [];
  state.page = query => {
    if (query.kind !== 'routes') return null;
    assert.deepEqual(query.connIds, [target.connId]);
    assert.deepEqual(query.endpointTags, tags);
    offsets.push(query.offset);
    return { revision: 'a', total: rows.length, available: rows.length,
      routes: rows.slice(query.offset, query.offset + query.limit) };
  };
  assert.equal((await state.read(tags)).size, 513);
  assert.deepEqual(offsets, [0, 512]);
});

test('仅增量追加并回读勾选点，未勾选的路由原样保留', async () => {
  const other = { src: source, dst: { ...owner, tag: '原有点' } };
  const state = fixture([other]);
  const second = { src: { ...source, tag: '并网状态' }, dst: { ...owner, tag: signal.tag } };
  const saved = await state.save([{ point, source }, { point: signal, source: second.src }]);
  assert.deepEqual(state.writes, [['追加', [route, second], false]]);
  assert.deepEqual(state.routes, [other, route, second]);
  assert.deepEqual(saved, new Map([[point.tag, [route]], [signal.tag, [second]]]));
});

test('仅显式单条换源可以删除原绑定，即使旧源标签不再存在也只删该原路由', async () => {
  const unrelated = { src: previous.src, dst: { ...owner, tag: signal.tag } };
  const state = fixture([previous, unrelated]);
  await state.change();
  assert.deepEqual(state.writes, [['追加', [route], false], ['删除', [previous]]]);
  assert.deepEqual(state.routes, [unrelated, route]);
});

test('旧表按 IOA 推断的业务类型与显式类型相同，稳定名称可识别无运行编号的旧路由', async () => {
  const legacy = { src: { ...previous.src, conn_id: undefined }, dst: { ...route.dst, conn_id: undefined } };
  const state = fixture([legacy]);
  state.points = [{ ...point, business_type: 0 }];
  const saved = await state.save([{ point, source, previous: legacy }]);
  assert.deepEqual(saved.get(point.tag), [route]);
  assert.deepEqual(state.writes, [['追加', [route], false], ['删除', [legacy]]]);
});

test('旧来源的稳定连接必须仍可定位，空标签表允许修改，失联或同名重建不追加新路由', async () => {
  for (const old of [[], [{ ...previous.src, conn_id: 11 }]]) {
    const state = fixture([previous]);
    state.connections = [owner, source, ...old];
    await assert.rejects(state.change(), /原来源/);
    assert.deepEqual(state.writes, []);
  }
});

test('大表按每组最多 512 个选中 Tag 复核，不拼接不同版本的 104 点表', async () => {
  const rows = Array.from({ length: 513 }, (_, i) => ({ ...point, tag: '点' + i, ioa: point.ioa + i }));
  const changes = rows.map(point => ({ point, source }));
  for (const differentRevision of [true, false]) {
    const state = fixture();
    state.points = rows;
    const sizes = [];
    const offsets = { tags: [], routes: [] };
    const registered = [source, ...rows.map(({ tag }) => ({ ...owner, tag }))];
    state.page = ({ kind, offset, limit, endpointTags }) => {
      assert.ok(limit > 0 && limit <= 512);
      assert.equal(endpointTags.length, kind === 'tags' ? registered.length : rows.length);
      offsets[kind].push(offset);
      const items = kind === 'tags' ? registered : state.routes;
      return { revision: 'dc-' + state.writes.length, total: items.length, available: items.length,
        [kind === 'tags' ? 'points' : 'routes']: items.slice(offset, offset + limit) };
    };
    state.api.iec104GetPointTable = async (conn_name, { tags, offset, limit }) => {
      assert.equal(offset, 0);
      assert.equal(limit, tags.length);
      sizes.push(tags.length);
      const selection = new Set(tags);
      return { conn_name, points: rows.filter(item => selection.has(item.tag)),
        page: { revision: differentRevision && sizes.length === 2 ? 'b' : 'a',
          offset, total: tags.length, unfiltered_total: 8000, point_count: 8000, block_count: 0 } };
    };
    if (differentRevision) {
      await assert.rejects(state.save(changes), /点表已变化/);
      assert.deepEqual(state.writes, []);
    } else {
      assert.equal((await state.save(changes)).size, rows.length);
      assert.equal(state.writes.length, 1);
      assert.deepEqual(offsets, { tags: [0, 512], routes: [0, 0, 512] });
    }
    assert.deepEqual(sizes, [512, 1]);
  }
});

test('老设备只支持普通分页时，完整回读同一版本，能找到首屏之外的目标', async () => {
  const state = fixture();
  const queries = [];
  state.api.iec104GetPointTable = async (conn_name, query) => {
    queries.push(query);
    return { conn_name, points: query ? [signal] : [signal, point],
      page: { revision: 'r', offset: 0, total: 2, unfiltered_total: 2, point_count: 2, block_count: 0 } };
  };
  await state.save();
  assert.deepEqual(queries, [{ tags: [point.tag], offset: 0, limit: 1 }, undefined]);
});

test('保存前发现身份、角色、工程量、点名或路由冲突时整批拒绝写入', async () => {
  for (const prepare of [
    state => { state.link.conn_id++; }, state => { state.link.config.station_role = 1; },
    state => { state.link.state = 3; },
    state => { state.points = [{ ...point, ioa: point.ioa + 1 }]; },
    state => { state.points = [{ ...point, business_type: 3 }]; },
    state => { state.points = [{ ...point, business_type: 1, point_type: 2 }]; },
    state => { state.points = [{ ...point, scale_decimal: '0.12345678901234567891' }]; },
    state => { state.points = [{ ...point, fixed_value_enabled: true }]; },
    state => { state.points = [signal]; }, state => { state.sourceTags = ['P ']; },
    state => { state.connections = [owner, { ...source, conn_id: 9 }]; },
    state => { state.routes = [route]; }, state => { state.routes = [internal]; },
    state => { state.routes = [{ src: route.dst, dst: source }]; },
  ]) {
    const state = fixture();
    prepare(state);
    await assert.rejects(state.save());
    assert.deepEqual(state.writes, []);
  }
});

test('同名同编号也核对设备会话，缺少原会话或已重连都不能写入', async () => {
  const destination = { ...target, runtimeGeneration: '10' };
  for (const generation of [undefined, '11']) {
    const state = fixture([], destination);
    state.link.runtime_generation = generation;
    await assert.rejects(state.save(), /会话/);
    assert.deepEqual(state.writes, []);
  }
  const state = fixture([], destination);
  state.link.state = 1;
  await state.save();
  assert.deepEqual(state.writes, [['追加', [route], false]]);
});

test('换源追加后重新核对站点角色、待删除状态和会话，失效后不删除旧路由', async () => {
  for (const update of [
    link => { link.state = 3; },
    link => { link.config.station_role = 1; },
    link => { link.runtime_generation = '11'; },
  ]) {
    const state = fixture([previous], { ...target, runtimeGeneration: '10' });
    state.afterAdd = () => update(state.link);
    await assert.rejects(state.change(), /未删除原路由.*重新读取/);
    assert.deepEqual(state.writes, [['追加', [route], false]]);
  }
});

test('写后回读遇到同名设备的新会话，不能把新设备的路由当作原提交成功', async () => {
  const state = fixture([], { ...target, runtimeGeneration: '10' });
  state.afterAdd = () => { state.link.runtime_generation = '11'; };
  await assert.rejects(state.save(), /结果未确认.*会话/);
  assert.equal(state.writes.length, 1);
});

test('不可通过冒用旧路由、已有来源、重复目标或混合批次触发删除', async () => {
  for (const [routes, changes] of [
    [[route], [{ point, source, previous: route }]],
    [[previous, internal], [{ point, source, previous }]],
    [[internal], [{ point, source, previous: internal }]],
    [[route], [{ point, source, previous }]],
    [[previous], [{ point, source, previous }, { point: signal, source }]],
    [[], [{ point, source }, { point, source }]],
    [[], [{ point, source: { ...internal.src, conn_id: 3 } }]],
  ]) {
    const state = fixture(routes);
    await assert.rejects(state.save(changes));
    assert.deepEqual(state.writes, []);
  }
});

test('换源时追加结果不明、第三方改动或回读错误都不继续删旧', async () => {
  for (const afterAdd of [
    () => { throw new Error('追加超时'); },
    state => { state.routes.push(internal); },
    state => { state.routes.push({ src: route.dst, dst: route.src }); },
    state => { state.routes = [route]; },
    state => { state.api.dcListRoutes = async () => { throw new Error('读取超时'); }; },
  ]) {
    const state = fixture([previous]);
    state.afterAdd = () => afterAdd(state);
    await assert.rejects(state.change(), /重新读取|刷新/);
    assert.deepEqual(state.writes, [['追加', [route], false]]);
  }
});

test('换源追加后切换会话，中断后续回读和旧路由删除', async () => {
  const state = fixture([previous]);
  let lateReads = 0;
  state.afterAdd = () => {
    state.current = false;
    state.api.dcListRoutes = async () => { lateReads++; return state.routes; };
  };
  await assert.rejects(state.change(), /未删除原路由.*重新读取/);
  assert.equal(lateReads, 0);
  assert.deepEqual(state.writes, [['追加', [route], false]]);
});

test('未读回目标唯一新来源或删除回执丢失时不报告成功，也不重复下发', async () => {
  for (const afterDelete of [state => state.routes.push(previous), () => { throw new Error('删除超时'); }]) {
    const state = fixture([previous]);
    state.afterDelete = () => afterDelete(state);
    await assert.rejects(state.change(), /重新读取|刷新/);
    assert.deepEqual(state.writes, [['追加', [route], false], ['删除', [previous]]]);
  }
  const state = fixture();
  state.afterAdd = () => { state.routes = []; };
  await assert.rejects(state.save(), /重新读取|刷新/);
  assert.equal(state.writes.length, 1);
});

test('批量编辑只保存变化的点，空白、未选、仅调换来源顺序都不写入', async () => {
  const state = fixture([route, previous]);
  const empty = { point: signal, before: [], after: [] };
  const unchanged = { point, before: [previous, route], after: [source, previous.src] };
  state.api.iec104GetLink = async () => { throw new Error('没有变更时不应发请求'); };
  assert.deepEqual(await state.edit([unchanged, empty]), new Map());
  assert.deepEqual(state.writes, []);

  const mixed = fixture([route, previous]);
  const added = { src: { ...source, tag: '并网状态' }, dst: { ...owner, tag: signal.tag } };
  await mixed.edit([unchanged, { ...empty, after: [added.src] }]);
  assert.deepEqual(mixed.writes, [['追加', [added], false]]);
  assert.deepEqual(mixed.routes, [route, previous, added]);
});

test('两点同时换源，只删除各自被换掉的来源，保留内部和其他来源，顺序不影响核对', async () => {
  const oldSignal = { src: previous.src, dst: { ...owner, tag: signal.tag } };
  const newSignal = { src: { ...source, tag: '并网状态' }, dst: oldSignal.dst };
  const other = { src: { ...source, tag: '并网状态' }, dst: route.dst };
  const state = fixture([previous, oldSignal, internal, other]);
  state.afterAdd = () => state.routes.reverse();
  const saved = await state.edit([
    { point, before: [internal, other, previous], after: [other.src, source, internal.src] },
    { point: signal, before: [oldSignal], after: [newSignal.src] },
  ]);
  assert.deepEqual(state.writes, [['追加', [route, newSignal], false], ['删除', [previous, oldSignal]]]);
  assert.deepEqual(saved.get(point.tag), [route, other, internal]);
  assert.deepEqual(saved.get(signal.tag), [newSignal]);
});

test('可在已有点追加另一来源或明确移除一个到全部来源，定向删除不影响其他目标', async () => {
  const other = { src: source, dst: { ...owner, tag: signal.tag } };
  const state = fixture([previous, other]);
  await state.edit([{ point, before: [previous], after: [previous.src, source] }]);
  const pair = state.routes.filter(r => r.dst.tag === point.tag);
  await state.edit([{ point, before: pair, after: [source] }]);
  const saved = await state.edit([{ point, before: [route], after: [] }]);
  assert.equal(saved.has(point.tag), false);
  assert.deepEqual(state.writes, [['追加', [route], false], ['删除', [previous]], ['删除', [route]]]);
  assert.deepEqual(state.routes, [other]);
});

test('旧路由快照不完整、隐含重复、来源身份不明、内部或固定点被改动时不提交整批', async () => {
  const specific = { point, before: [previous], after: [source] };
  for (const [initial, edit] of [
    [[previous, route], specific],
    [[previous], { ...specific, before: [previous, previous] }],
    [[previous], { ...specific, after: [source, source] }],
    [[previous], { ...specific, after: [{ ...previous.src, conn_id: 10 }] }],
    [[internal], { point, before: [internal], after: [] }],
    [[previous], { ...specific, after: [{ ...internal.src, conn_id: 9 }] }],
    [[previous], { ...specific, point: { ...point, fixed_value_enabled: true }, after: [] }],
    [[previous], { ...specific, point: { ...point, business_type: 3 }, after: [] }],
    [[previous], { ...specific, before: [{ src: previous.src, dst: { ...owner, tag: signal.tag } }] }],
    [[previous, { src: route.dst, dst: source }], specific],
  ]) {
    const state = fixture(initial);
    await assert.rejects(state.edit([edit, { point: signal, before: [], after: [source] }]));
    assert.deepEqual(state.writes, []);
  }
});

test('一个点提交新增，另一点仅移除。任何点发生并发变化或回读异常都不能继续删旧', async () => {
  const oldSignal = { src: previous.src, dst: { ...owner, tag: signal.tag } };
  for (const after of [
    state => { state.routes.push(internal); },
    state => { state.routes = [oldSignal]; },
    state => { state.routes = [route]; },
    state => { state.points = [point, { ...signal, fixed_value_enabled: true }]; },
    state => { state.connections = [owner, source, { ...previous.src, conn_id: 99 }]; },
    state => { state.sourceTags = []; },
  ]) {
    const state = fixture([oldSignal]);
    state.afterAdd = () => after(state);
    await assert.rejects(state.edit([
      { point, before: [], after: [source] },
      { point: signal, before: [oldSignal], after: [] },
    ]), /未删除原路由.*重新读取/);
    assert.deepEqual(state.writes, [['追加', [route], false]]);
  }
});

test('旧来源没有运行编号时，确认后同名连接被重建也不能删旧或改写用户草稿', async () => {
  const old = { src: { ...previous.src, conn_id: undefined }, dst: previous.dst };
  const state = fixture([old]);
  state.afterAdd = () => { state.connections = [owner, source, { ...previous.src, conn_id: 15 }]; };
  await assert.rejects(state.edit([{ point, before: [old], after: [source] }]), /未删除原路由.*原来源连接/);
  assert.equal(old.src.conn_id, undefined);
  assert.deepEqual(state.writes, [['追加', [route], false]]);
});

test('删除回执丢失时列出已回执与待核实数量，不声称旧来源仍在也不重放', async () => {
  const state = fixture([previous]);
  state.afterDelete = () => { throw new Error('删除超时'); };
  await assert.rejects(state.edit([{ point, before: [previous], after: [source] }]), error => {
    assert.match(error.message, /删除 1 条路由结果未确认.*新增 1 条、删除 0 条，未发送 0 条.*重新读取/);
    assert.doesNotMatch(error.message, /未删除原路由/);
    return true;
  });
  assert.deepEqual(state.writes, [['追加', [route], false], ['删除', [previous]]]);
});

test('大量路由先预检全部点位。追加中途回执不明时保留全部旧来源，不再发送下一批', async () => {
  const changes = Array.from({ length: 2200 }, (_, i) => {
    const p = { ...point, tag: '目标 ' + i, ioa: point.ioa + i };
    return { point: p, before: [{ ...previous, dst: { ...owner, tag: p.tag } }], after: [source] };
  });
  const olds = changes.flatMap(row => row.before);
  const state = fixture(olds);
  state.points = changes.map(row => row.point);
  state.routes.pop();
  await assert.rejects(state.edit(changes), /变化/);
  assert.deepEqual(state.writes, []);
  state.routes = [...olds];
  state.afterAdd = () => {
    if (state.writes.length === 2) throw new Error('写入超时');
  };
  await assert.rejects(state.edit(changes), /未确认.*未删除原路由.*重新读取/);
  assert.deepEqual(state.writes.map(([kind]) => kind), ['追加', '追加']);
  assert.deepEqual(state.routes.slice(0, olds.length), olds);

  const complete = fixture(olds);
  complete.points = state.points;
  const saved = await complete.edit(changes);
  assert.equal(saved.size, changes.length);
  const split = complete.writes.findIndex(([kind]) => kind === '删除');
  assert.ok(split >= 2);
  assert.ok(complete.writes.slice(split).every(([kind]) => kind === '删除'));
  assert.deepEqual(complete.routes.map(row => row.dst.tag), state.points.map(p => p.tag));
  assert.ok(complete.routes.every(row => row.src.conn_id === source.conn_id));
});
