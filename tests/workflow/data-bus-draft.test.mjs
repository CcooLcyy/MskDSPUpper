import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createRouteDirectionDraft, hasDraftSelection, changeDraftConnection,
  getDraftPairs, removeDraftPair, buildDirectionRoutes, classifyDraftRoutes, indexExistingRoutes,
  filterTags, sortRouteTags, selectFilteredTags, matchSameNameTags,
  findInvalidConnectionGroups,
} from '../../src/pages/DataBus/route-draft.ts';
import { planIec104BatchRoutes, resolveIec104BatchTemplate } from '../../src/pages/DataBus/iec104-batch-routes.ts';
import { MAX_IOA } from '../../src/pages/IEC104/ioa-category.ts';

const connections = [1, 2, 3, 4].map((id) => ({ conn_id: id, module_name: 'ModbusTCP', conn_name: `设备${id}` }));
const group = (id, src = 1, dst = 2) => ({ ...createRouteDirectionDraft(id, src, dst), sourceTags: ['功率', '电压'], destinationTags: ['P', 'U'] });

// 多组各自持有点位与顺序，统一构造包含第三组，不限制两个方向。
test('多组草稿切换编辑后保持各组点位并统一生成路由', () => {
  const groups = [group(1), group(2, 3, 2), group(3, 4, 2)];
  const original = structuredClone(groups);
  const next = groups.map((draft) => draft.id === 2 ? changeDraftConnection(draft, 'destination', 4) : draft);
  assert.deepEqual(groups, original);
  assert.deepEqual(next[0], original[0]);
  assert.deepEqual(next[2], original[2]);
  assert.deepEqual(next[1].sourceTags, ['功率', '电压']);
  assert.equal(next.flatMap((draft) => buildDirectionRoutes(draft, connections)).length, 4);
  assert.equal(groups.flatMap((draft) => buildDirectionRoutes(draft, connections)).length, 6);
});

// 切换源连接只清空源标签及自定义源字段，另一侧及映射顺序保留。
test('更换源连接保留目标点位与自定义目标字段', () => {
  const draft = { ...group(1), mode: 'custom', customMappings: [{ id: 10, sourceTag: 'A', destinationTag: 'X' }, { id: 11, destinationTag: 'Y' }] };
  const next = changeDraftConnection(draft, 'source', 3);
  assert.equal(next.sourceConnId, 3);
  assert.deepEqual(next.sourceTags, []);
  assert.deepEqual(next.destinationTags, ['P', 'U']);
  assert.deepEqual(next.customMappings, [{ id: 10, destinationTag: 'X' }, { id: 11, destinationTag: 'Y' }]);
  assert.equal(next.mode, 'custom');
  assert.equal(draft.customMappings[0].sourceTag, 'A');
});

// 更换目标连接与源侧规则对称；同一连接不重置草稿。
test('更换目标连接保留源点位且相同连接不清空', () => {
  const draft = { ...group(1), customMappings: [{ id: 10, sourceTag: 'A', destinationTag: 'X' }] };
  const next = changeDraftConnection(draft, 'destination', 3);
  assert.deepEqual(next.sourceTags, draft.sourceTags);
  assert.deepEqual(next.destinationTags, []);
  assert.deepEqual(next.customMappings, [{ id: 10, sourceTag: 'A' }]);
  assert.equal(changeDraftConnection(draft, 'source', 1), draft);
  assert.equal(changeDraftConnection(draft, 'destination', 2), draft);
});

// 新建组可以从更换草稿派生，但原组内容必须保留。
test('保留旧组并新建时只在新组清空受影响侧', () => {
  const old = group(1);
  const next = { ...changeDraftConnection(old, 'source', 3), id: 2 };
  assert.deepEqual(old.sourceTags, ['功率', '电压']);
  assert.equal(old.sourceConnId, 1);
  assert.equal(next.sourceConnId, 3);
  assert.deepEqual(next.destinationTags, old.destinationTags);
  assert.ok(hasDraftSelection(next));
  assert.equal(hasDraftSelection(createRouteDirectionDraft(3, 1, 2)), false);
  assert.ok(hasDraftSelection({ ...createRouteDirectionDraft(3, 1, 2), customMappings: [{ id: 9, destinationTag: 'X' }] }));
});

// 配对删除同时移除两侧同序号，不能将剩余点位错位重配。
test('删除一对一配对及自定义映射保持其余绑定', () => {
  const draft = { ...group(1), customMappings: [{ id: 20, sourceTag: 'A', destinationTag: 'B' }] };
  const next = removeDraftPair(draft, 'ordered', 0);
  assert.deepEqual(next.sourceTags, ['电压']);
  assert.deepEqual(next.destinationTags, ['U']);
  assert.equal(getDraftPairs(next).length, 2);
  const noCustom = removeDraftPair(next, 'custom', 20);
  assert.equal(noCustom.customMappings.length, 1);
  assert.equal(getDraftPairs(noCustom).length, 1);
  assert.equal(draft.sourceTags.length, 2);
});

// 不完整配对仍在草稿预览内；连接缺失时不得生成空模块路由。
test('配对预览保留未配对项并排除未选择连接的路由', () => {
  const draft = { ...group(1), destinationTags: ['P'] };
  assert.equal(getDraftPairs(draft).length, 2);
  assert.equal(getDraftPairs(draft)[1].destinationTag, undefined);
  assert.equal(buildDirectionRoutes(draft, connections).length, 1);
  assert.deepEqual(buildDirectionRoutes({ ...draft, destinationConnId: null }, connections), []);
  assert.deepEqual(buildDirectionRoutes({ ...draft, sourceConnId: 999 }, connections), []);
});

// 切换模式不会让另一种模式的完整映射从最终提交中消失。
test('两种编辑模式的映射共同进入预览与提交', () => {
  const draft = { ...group(1), mode: 'custom', customMappings: [{ id: 20, sourceTag: 'A', destinationTag: 'X' }] };
  assert.deepEqual(getDraftPairs(draft).map((pair) => pair.kind), ['ordered', 'ordered', 'custom']);
  assert.deepEqual(buildDirectionRoutes(draft, connections).map((route) => [route.src.tag, route.dst.tag]), [['功率', 'P'], ['电压', 'U'], ['A', 'X']]);
  assert.deepEqual(buildDirectionRoutes({ ...draft, mode: 'ordered' }, connections), buildDirectionRoutes(draft, connections));
});

// 任一含点位的组缺少有效连接应阻止整批提交，空白组不阻塞其他组。
test('提交连接校验识别失效连接及缺选连接且忽略空白组', () => {
  const drafts = [group(1), group(2, 999, 2), group(3, 1, null), createRouteDirectionDraft(4, null, null)];
  assert.deepEqual(findInvalidConnectionGroups(drafts, connections).map((draft) => draft.id), [2, 3]);
  assert.deepEqual(findInvalidConnectionGroups([group(1)], connections), []);
  assert.deepEqual(findInvalidConnectionGroups([group(1)], connections.filter((conn) => conn.conn_id !== 1)).map((draft) => draft.id), [1]);
});

// 跨组重复只创建一次，反向路由需跨组及现有列表共同校验。
test('跨组去重与双向校验保留所属组信息', () => {
  const first = { ...group(1), sourceTags: ['A'], destinationTags: ['B'] };
  const duplicate = { ...first, id: 2 };
  const result = classifyDraftRoutes([first, duplicate], connections, []);
  assert.deepEqual(result.map((item) => [item.directionId, item.status]), [[1, 'ready'], [2, 'duplicate']]);
  const reverse = { ...group(3, 2, 1), sourceTags: ['B'], destinationTags: ['A'] };
  assert.deepEqual(classifyDraftRoutes([first, reverse], connections, []).map((item) => item.status), ['bidirectional', 'bidirectional']);
  const existing = buildDirectionRoutes(first, connections);
  assert.equal(classifyDraftRoutes([first], connections, existing)[0].status, 'existing');
  assert.equal(classifyDraftRoutes([reverse], connections, existing)[0].status, 'bidirectional');
  const { keys } = indexExistingRoutes(existing);
  for (const drafts of [[first], [reverse], [first, reverse], [first, duplicate], [group(4, 3, 4)]]) {
    assert.deepEqual(classifyDraftRoutes(drafts, connections, keys), classifyDraftRoutes(drafts, connections, existing));
  }
  assert.equal(keys.size, 1, '编辑多个草稿不得污染现有路由索引');
});

test('滚动与筛选复用路由标识，同名端点更换连接编号后仍匹配', () => {
  const [route] = buildDirectionRoutes(group(1), connections);
  let reads = 0;
  const watched = { get src() { reads++; return route.src; }, dst: route.dst };
  const { keys, rowKey } = indexExistingRoutes([watched]);
  const readsAfterIndex = reads;
  for (let i = 0; i < 100; i++) assert.ok(keys.has(rowKey(watched)));
  assert.equal(reads, readsAfterIndex);
  assert.equal(rowKey({ ...route, src: { ...route.src, conn_id: 99 } }), rowKey(watched));
  assert.notEqual(rowKey({ src: route.dst, dst: route.src }), rowKey(watched));
});

// 同一连接不同点可以转发，自环必须禁止；一对多不受误判。
test('自环与一对多使用端点身份判断', () => {
  const self = { ...group(1, 1, 1), sourceTags: ['A'], destinationTags: ['A'] };
  assert.equal(classifyDraftRoutes([self], connections, [])[0].status, 'self');
  const fanout = { ...createRouteDirectionDraft(2, 1, 2), customMappings: [{ id: 1, sourceTag: 'A', destinationTag: 'B' }, { id: 2, sourceTag: 'A', destinationTag: 'C' }] };
  assert.deepEqual(classifyDraftRoutes([fanout], connections, []).map((item) => item.status), ['ready', 'ready']);
});

// 搜索后的批量选择追加而非覆盖已有点位，不改变已选顺序。
test('搜索筛选批量选择保留已有选择顺序并去重', () => {
  const filtered = filterTags(['Power_A', '电压', 'power_B'], ' POWER ');
  assert.deepEqual(filtered, ['Power_A', 'power_B']);
  assert.deepEqual(selectFilteredTags(['电压', 'power_B'], filtered), ['电压', 'power_B', 'Power_A']);
  assert.deepEqual(filterTags(['A', 'B'], ''), ['A', 'B']);
});

// 候选列表按数字排序，全选保留已选点位的位置。
test('全选按标签数字顺序追加筛选结果', () => {
  const tags = ['1 功率', '10 功率', '11 电压', '2 功率'];
  const filtered = filterTags(sortRouteTags(tags), '功率');
  assert.deepEqual(filtered, ['1 功率', '2 功率', '10 功率']);
  assert.deepEqual(selectFilteredTags(['10 功率'], filtered), ['10 功率', '1 功率', '2 功率']);
  assert.deepEqual(tags, ['1 功率', '10 功率', '11 电压', '2 功率']);
});

// 同名匹配必须精确比较标签并按源目录顺序输出，不能依赖目标目录排序。
test('同名匹配精确生成配对预览且不修改输入', () => {
  const src = ['U', 'P', 'A', 'U'];
  const dst = ['P', 'U', 'a'];
  assert.deepEqual(matchSameNameTags(src, dst), { sourceTags: ['U', 'P'], destinationTags: ['U', 'P'] });
  assert.deepEqual(matchSameNameTags(['A'], ['a']), { sourceTags: [], destinationTags: [] });
  assert.deepEqual(src, ['U', 'P', 'A', 'U']);
});

test('104 批量创建成功且没有待处理映射时清除暂存草稿', () => {
  const page = readFileSync(new URL('../../src/pages/DataBus/index.tsx', import.meta.url), 'utf8');
  const batchStart = page.indexOf('const createIec104Batch');
  const batchEnd = page.indexOf('const draftRouteStatuses', batchStart);
  assert.ok(batchStart >= 0 && batchEnd > batchStart);
  const batch = page.slice(batchStart, batchEnd);
  assert.match(batch, /await api\.dcUpsertRoutes\(newRoutes, false\);[\s\S]*if \(!remaining\.some\(hasDraftSelection\)\) \{\s*clear\(routeDraftKey\);\s*setRouteModalOpen\(false\);\s*\}/);
});

const iec104 = { conn_id: 5, module_name: 'IEC104', conn_name: '调度上送' };
const baseIoa = 0x4001;
const batchOptions = (overrides = {}) => ({
  sourceTags: ['功率', '电压'],
  devices: [{ connection: connections[0], tags: ['功率', '电压'] }],
  destination: iec104,
  points: [{ tag: 'P1', ioa: baseIoa }, { tag: 'U1', ioa: baseIoa + 1 }],
  firstIoa: baseIoa,
  stride: 16,
  existingRoutes: [],
  ...overrides,
});

test('104 样板沿用逐行配对，乱序和跳号随步长或单台起始地址平移', () => {
  const { sourceTags } = batchOptions();
  const devices = connections.slice(0, 3).map((connection) => ({ connection, tags: sourceTags }));
  devices[2].startIoa = baseIoa + 40;
  const points = [0, 10, 40].flatMap((offset, index) => [
    { tag: `U${index + 1}`, ioa: baseIoa + offset },
    { tag: `其他${index + 1}`, ioa: baseIoa + offset + 1 },
    { tag: `P${index + 1}`, ioa: baseIoa + offset + 2 },
  ]);
  const template = resolveIec104BatchTemplate(sourceTags, ['P1', 'U1'], points);
  assert.equal(template.firstIoa, baseIoa);
  assert.equal(template.defaultStride, 3);
  const rows = planIec104BatchRoutes(batchOptions({
    devices, points, firstIoa: template.firstIoa, offsets: template.offsets, stride: 10,
  }));
  assert.deepEqual(rows.map(({ route, ioa }) => [route.src.tag, route.dst.tag, ioa]), [
    ['功率', 'P1', baseIoa + 2], ['电压', 'U1', baseIoa],
    ['功率', 'P2', baseIoa + 12], ['电压', 'U2', baseIoa + 10],
    ['功率', 'P3', baseIoa + 42], ['电压', 'U3', baseIoa + 40],
  ]);
});

test('104 样板仅在未选目标时使用连续地址，部分配对和无法唯一定位的目标须阻止创建', () => {
  const { sourceTags, points } = batchOptions();
  const targets = ['P1', 'U1'];
  const resolve = (table) => resolveIec104BatchTemplate(sourceTags, targets, table);
  assert.equal(resolveIec104BatchTemplate(sourceTags, [], points), null);
  for (const partial of [['P1'], [...targets, '其他']]) {
    assert.throws(() => resolveIec104BatchTemplate(sourceTags, partial, points), /配对/);
  }
  assert.throws(() => resolve(points.slice(1)), /P1/);
  assert.throws(() => resolve([...points, { tag: 'P1', ioa: baseIoa + 2 }]), /P1/);
  assert.throws(() => resolve([...points, { tag: '其他', ioa: baseIoa }]), /P1/);
  assert.throws(() => resolve([{ tag: 'P1', ioa: 0 }, points[1]]), /P1/);
});

test('104 批量按设备顺序和固定步长映射每台 11 个点位', () => {
  const sourceTags = Array.from({ length: 11 }, (_, index) => `采集点${index + 1}`);
  const devices = [connections[2], connections[0], connections[1]]
    .map((connection) => ({ connection: { ...connection, tag_count: 11 }, tags: [...sourceTags].reverse() }));
  const points = devices.flatMap((device, index) => sourceTags.map((sourceTag, offset) => ({
    tag: `${device.connection.conn_name}_${sourceTag}`,
    ioa: baseIoa + index * 16 + offset,
  }))).reverse();
  const rows = planIec104BatchRoutes(batchOptions({ sourceTags, devices, points, destination: { ...iec104, tag_count: 614 } }));

  assert.equal(rows.length, 33);
  assert.ok(rows.every((row) => row.status === 'ready'));
  assert.deepEqual([rows[0], rows[10], rows[11], rows[21], rows[22]].map(({ connId, ioa }) => [connId, ioa]), [
    [3, baseIoa], [3, baseIoa + 10], [1, baseIoa + 16], [1, baseIoa + 26], [2, baseIoa + 32],
  ]);
  assert.deepEqual(rows[11].route, {
    src: { ...connections[0], tag: '采集点1' },
    dst: { ...iec104, tag: '设备1_采集点1' },
  });
});

test('104 批量保留缺失点的 IOA，且显式设备基址只覆盖该设备', () => {
  const sourceTags = ['Power', '电压', '电流'];
  const devices = [
    { connection: connections[0], tags: sourceTags },
    { connection: connections[1], tags: ['power', '电压', '电流'], startIoa: baseIoa + 0x100 },
    { connection: connections[2], tags: sourceTags },
  ];
  const points = [0, 1, 2, 32, 33, 34, 0x100, 0x102]
    .map((offset) => ({ tag: `104点位${offset}`, ioa: baseIoa + offset }));
  const rows = planIec104BatchRoutes(batchOptions({ sourceTags, devices, points }));

  assert.deepEqual(rows.slice(3, 7).map(({ connId, ioa, status }) => [connId, ioa, status]), [
    [2, baseIoa + 0x100, 'missing-source'],
    [2, baseIoa + 0x101, 'missing-target'],
    [2, baseIoa + 0x102, 'ready'],
    [3, baseIoa + 32, 'ready'],
  ]);
  assert.equal(rows[5].route.dst.tag, '104点位258');
});

test('104 批量将重叠行和点表内重复地址或标签标为冲突', () => {
  const options = batchOptions({
    devices: [
      { connection: connections[0], tags: ['功率', '电压'] },
      { connection: connections[1], tags: ['电压'], startIoa: baseIoa + 1 },
    ],
    points: [{ tag: 'P1', ioa: baseIoa }, { tag: 'U1', ioa: baseIoa + 1 }, { tag: 'U2', ioa: baseIoa + 2 }],
  });
  assert.deepEqual(planIec104BatchRoutes(options).map(({ status }) => status), ['ready', 'conflict', 'conflict', 'ready']);

  const rows = planIec104BatchRoutes(batchOptions({
    points: [
      { tag: 'P1', ioa: baseIoa }, { tag: 'P2', ioa: baseIoa },
      { tag: 'U1', ioa: baseIoa + 1 }, { tag: 'U1', ioa: baseIoa + 2 },
    ],
  }));
  assert.deepEqual(rows.map(({ status }) => status), ['conflict', 'conflict']);
  assert.ok(rows.every(({ route }) => route === undefined));
});

test('104 批量跳过相同路由并保护不同来源和反向路由', () => {
  const alreadyMapped = {
    src: { ...connections[0], conn_id: 99, tag: '功率' },
    dst: { ...iec104, tag: 'P1' },
  };
  const otherSource = { src: { ...connections[1], tag: '功率' }, dst: alreadyMapped.dst };
  const reverse = { src: { ...iec104, tag: 'U1' }, dst: { ...connections[0], tag: '电压' } };
  const plan = (existingRoutes) => planIec104BatchRoutes(batchOptions({ existingRoutes }));

  assert.deepEqual(plan([alreadyMapped, alreadyMapped, reverse]).map(({ status }) => status), ['existing', 'conflict']);
  for (const routes of [[otherSource], [alreadyMapped, otherSource]]) {
    const rows = plan(routes);
    assert.deepEqual(rows.map(({ status }) => status), ['conflict', 'ready']);
    assert.equal(rows[0].route, undefined);
  }
});

test('104 批量禁止写入越界地址和无效步长生成的路由', () => {
  const options = batchOptions({ firstIoa: MAX_IOA, points: [{ tag: 'P1', ioa: MAX_IOA }] });
  const rows = planIec104BatchRoutes(options);
  assert.deepEqual(rows.map(({ ioa, status }) => [ioa, status]), [[MAX_IOA, 'ready'], [MAX_IOA + 1, 'conflict']]);
  for (const stride of [0, -1, 1.5, NaN]) {
    assert.ok(planIec104BatchRoutes({ ...options, stride }).every(({ route, status }) => route === undefined && status === 'conflict'));
  }
});
