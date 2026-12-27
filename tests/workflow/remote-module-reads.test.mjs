import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Module } from 'node:module';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as views from '../../src/components/data-bus/data-bus-view.ts';
import * as batchRoutes from '../../src/pages/DataBus/iec104-batch-routes.ts';
import * as routeDraft from '../../src/pages/DataBus/route-draft.ts';
import * as tags from '../../src/pages/DataBus/tag-directory.ts';
import * as dataCenterQueries from '../../src/services/data-center-queries.ts';
import * as calcRouting from '../../src/utils/calc-routing.ts';
import * as calcEditor from '../../src/pages/Calc/editor-model.ts';
import * as pointValue from '../../src/utils/control-point-value.ts';
import * as target from '../../src/utils/module-ops-connection.ts';
import * as runtimeRestart from '../../src/utils/runtime-restart.ts';
import * as connectionReads from '../../src/utils/data-center-reads.ts';
import * as confirmations from '../../src/utils/read-confirmations.ts';
import * as writePoint from '../../src/pages/ModbusRTU/write-point.ts';
import * as modbusRules from '../../src/pages/ModbusRTU/modbus-form-rules.ts';
import { createModbusEngineeringFields } from '../../src/pages/ModbusRTU/modbus-decimal.ts';

// 复用配置页及协议轮询用例的内存 TSX 夹具做法。保留页面真实处理器，只替换外部读取、组件和时钟。
function fixture(t, page, reads, search = '', component = {}) {
  const filename = fileURLToPath(new URL('../../src/pages/' + page + '/' + (component.file ?? 'index.tsx'), import.meta.url));
  const calls = [];
  const timers = new Set();
  const drafts = new Map();
  const messages = { error() {}, success() {}, warning() {}, info() {} };
  const api = new Proxy(reads, { get: (methods, key) => (...args) => {
    calls.push(key);
    return methods[key](...args);
  } });
  const slots = [];
  const effects = [];
  let cursor;
  let nodes;
  const changed = (slot, deps) => !slot || !deps || deps.some((dep, i) => !Object.is(dep, slot.deps[i]));
  const hooks = {
    useContext: () => null,
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useState(initial) {
      const slot = slots[cursor++] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useMemo(create, deps) {
      const id = cursor++;
      if (changed(slots[id], deps)) slots[id] = { deps, value: create() };
      return slots[id].value;
    },
    useCallback: (fn, deps) => hooks.useMemo(() => fn, deps),
    useLayoutEffect: (fn, deps) => hooks.useEffect(fn, deps),
    useEffect(fn, deps) {
      const id = cursor++;
      if (changed(slots[id], deps)) effects.push(() => {
        slots[id]?.cleanup?.();
        slots[id] = { deps, cleanup: fn() };
      });
    },
  };
  const jsx = (type, props) => ({ type, props });
  const dialogs = [];
  const modal = {
    confirm(options) {
      const dialog = { ...options, destroyed: false, destroy() { dialog.destroyed = true; } };
      dialogs.push(dialog);
      return dialog;
    },
  };
  const widgets = new Proxy({
    App: { useApp: () => ({ modal }) }, message: { useMessage: () => [messages, null] },
    Typography: { Text: 'Text', Title: 'Title' },
  }, { get: (widgets, name) => widgets[name] ?? name });
  const draft = { read: (key) => drafts.get(key), write: (key, value) => drafts.set(key, value), clear: (key) => drafts.delete(key) };
  const modules = {
    react: hooks, 'react/jsx-runtime': { jsx, jsxs: jsx }, antd: widgets,
    'react-router-dom': { useSearchParams: () => [new URLSearchParams(search)] },
    '../../adapters': { api }, '../../../adapters': { api },
    '../../offline/app-mode-context': { useAppMode: () => ({ can: () => true }) },
    '../../auth/platform-auth-api': { isPlatformDesktop: () => true },
    '../../drafts/config-drafts': { useConfigDraft: () => draft, useHasConfigDraft: () => drafts.size > 0 },
    '../../components/RemoteReadState': { default: 'RemoteReadState' },
    '../../components/interaction/use-pointer-reorder': { usePointerReorder: () => ({}) },
    '../../components/data-bus/data-bus-view': views, './route-draft': routeDraft, './tag-directory': tags,
    './iec104-batch-routes': batchRoutes, './Iec104BatchRouteModal': { Iec104BatchRouteModal: 'Iec104BatchRouteModal' },
    '../../utils/control-point-value': pointValue, '../../utils/module-ops-connection': target,
    '../../utils/data-center-reads': connectionReads,
    '../../utils/read-confirmations': confirmations,
    '../../utils/runtime-restart': runtimeRestart, './RouteTable': { default: 'RouteTable' },
    clock: {
      setTimeout: (fn) => { timers.add(fn); return fn; }, clearTimeout: (fn) => timers.delete(fn),
      addEventListener() {}, removeEventListener() {},
    },
    ...component.modules,
  };
  if (['DataBus', 'Calc', 'ControlOrchestrator'].includes(page)) {
    // 只替换设备入口，窗口调度、旧设备回退和数据总线操作沿用真实代码。
    const loadWindowModule = (path) => {
      const file = fileURLToPath(new URL('../../src/' + path, import.meta.url));
      const module = new Module(file);
      module.require = name => name === 'react' ? {
        ...hooks,
        useSyncExternalStore(subscribe, snapshot) {
          hooks.useEffect(() => subscribe(() => {}), [subscribe]);
          return snapshot();
        },
      } : modules[name] ?? {};
      const compiled = ts.transpileModule(readFileSync(file, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
      });
      module._compile('const window = require("clock"); const document = { ...window, visibilityState: "visible" };\n'
        + compiled.outputText, file);
      return module.exports;
    };
    modules['../../components/use-window-pages'] = loadWindowModule('components/use-window-pages.ts');
    modules['../../services/data-center-pages'] = {
      ...dataCenterQueries, ...dataCenterQueries.createDataCenterQueries(api, component.pageRead ?? (async () => null)),
    };
    modules['../../components/window-table'] = loadWindowModule('components/window-table.ts');
    modules['../../components/WindowSelect'] = { default: 'WindowSelect' };
    if (page !== 'DataBus') {
      const desktop = {};
      modules['../adapters'] = { api, resolveApiImplementation: () => component.invoke ? desktop : api };
      modules['../adapters/tauri'] = { api: desktop };
      modules['@tauri-apps/api/core'] = { invoke: component.invoke };
      modules['../utils/module-ops-connection'] = target;
      modules['./data-center-pages'] = modules['../../services/data-center-pages'];
      modules['../utils/calc-routing'] = modules['../../utils/calc-routing'] = calcRouting;
      modules['./editor-model'] = calcEditor;
      modules['../../services/config-pages'] = loadWindowModule('services/config-pages.ts');
    }
  }
  const loaded = new Module(filename);
  loaded.require = (name) => modules[name] ?? {};
  const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: false, jsx: ts.JsxEmit.ReactJSX },
  });
  const dataBusDocument = page === 'DataBus' ? 'const document = { ...window, visibilityState: "visible" };\n' : '';
  loaded._compile('const window = require("clock");\n' + dataBusDocument + outputText, filename);
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node?.props || (node.type === 'Modal' && !node.props.open)) return;
    nodes.push(node);
    walk(node.props.children);
    walk(node.props.extra);
    if (node.type === 'Modal' && typeof node.props.footer === 'function') {
      walk(node.props.footer(null, { OkBtn: 'OkBtn', CancelBtn: 'CancelBtn' }));
    }
  };
  const render = () => {
    cursor = 0;
    nodes = [];
    const tree = loaded.exports.default(component.props);
    walk(page === 'AlertsLogs' ? tree.type() : tree);
    effects.splice(0).forEach((run) => run());
  };
  const settle = async () => { render(); await setImmediate(); render(); await setImmediate(); render(); };
  const find = (type, label) => nodes.find((node) => node.type === type
    && (label === undefined || node.props.children === label || node.props.label === label))?.props;
  const poll = async () => {
    assert.equal(timers.size, 1);
    const [next] = timers;
    timers.delete(next);
    next();
    await settle();
  };
  t.after(() => slots.forEach((slot) => slot.cleanup?.()));
  render();
  const navigate = async (next) => { search = next; await settle(); };
  return { calls, find, settle, timers, poll, drafts, navigate, dialogs, messages };
}

const connections = Array.from({ length: 60 }, (_, index) => ({
  conn_id: index + 1, module_name: 'ModbusRTU', conn_name: '逆变器' + (index + 1),
}));

// 让真实弹窗处理输入、批量选择、二次确认和重试，替换平台访问和设备写入。
test('RTU 核对不下发，重复确认只发送一次，重试只发送所选失败项', async (t) => {
  const point = {
    ...modbusRules.createDefaultModbusPoint(1), tag: '加载速率', address: 20, function: 4,
    ...createModbusEngineeringFields({ scale: '0.1', offset: '0', deadband: '0' }),
  };
  const links = connections.slice(0, 3).map(({ conn_id, conn_name }) => ({
    conn_id, state: runtimeRestart.RUNNING_STATE, communication_state: 1,
    config: { conn_name, device_id: conn_id, serial_port: 'RS485-1', transport_type: 2, address_base: 1 },
  }));
  const owner = { connName: links[0].config.conn_name, isCurrent: () => true };
  const writes = [];
  const check = Promise.withResolvers();
  const ui = fixture(t, 'ModbusRTU', {
    getModbusRtuTemplateContext: async conn_name => {
      const link = links.find(row => row.config.conn_name === conn_name);
      if (link.conn_id === 2) await check.promise;
      return { link, table: { conn_name, points: [point], revision: '1' }, runtime_generation: '9' };
    },
    modbusRtuWritePoint: async ({ conn_id, engineering_value }) => {
      writes.push([conn_id, engineering_value]);
      return { status: ['accepted', 'rejected', 'unknown', 'accepted'][writes.length - 1], reason: '', request_id: '' };
    },
  }, '', {
    file: 'components/WritePointModal.tsx',
    props: { links, link: links[0], point, owner, ready: true, revision: target.getModuleOpsConnectionChange().revision },
    modules: {
      '../../../offline/app-mode-context': { useAppMode: () => ({ desktopRuntime: false }) },
      '../../../auth/platform-auth-context': { usePlatformAuth: () => ({ snapshot: {} }) },
      '../../../offline/mode': { getAppMode: () => 'online' },
      '../../../utils/data-center-reads': connectionReads, '../../../utils/module-ops-connection': target,
      '../../../utils/runtime-restart': runtimeRestart,
      '../modbus-form-rules': modbusRules, '../write-point': writePoint,
    },
  });
  await ui.settle();
  const action = () => ui.find('Modal').footer.props.children.at(-1).props;
  assert.equal(action().disabled, true);
  ui.find('Input').onChange({ target: { value: '100' } });
  ui.find('Segmented').onChange('批量设置');
  await ui.settle();
  const pendingTable = ui.find('Table');
  assert.equal(pendingTable.virtual, true);
  assert.ok(!pendingTable.loading);
  assert.equal(pendingTable.dataSource.length, 3);
  assert.equal(pendingTable.rowSelection.getCheckboxProps(pendingTable.dataSource[1]).disabled, true);
  assert.equal(action().disabled, true);
  assert.deepEqual(writes, []);
  check.resolve();
  await ui.settle();
  const selection = ui.find('Table').rowSelection;
  assert.deepEqual(selection.selectedRowKeys, [1]);
  selection.onChange([1, 2, 3]);
  await ui.settle();
  assert.equal(action().disabled, false);
  action().onClick();
  await ui.settle();
  assert.equal(ui.find('Modal').title, '核对写入');
  assert.deepEqual(writes, []);
  const confirm = action();
  confirm.onClick();
  confirm.onClick();
  await ui.settle();
  assert.deepEqual(writes, [[1, '100'], [2, '100'], [3, '100']]);
  const table = ui.find('Table');
  const retry = table.dataSource.map(row => table.columns.at(-1).render(null, row).props.children
    .find(child => child?.type === 'Button')?.props);
  assert.deepEqual(retry.map(Boolean), [false, true, false]);
  retry[1].onClick();
  await ui.settle();
  assert.equal(ui.find('Modal').title, '核对重试设备');
  assert.deepEqual(ui.find('Table').dataSource.map(row => row.link.conn_id), [2]);
  assert.equal(writes.length, 3);
  action().onClick();
  await ui.settle();
  assert.deepEqual(writes, [[1, '100'], [2, '100'], [3, '100'], [2, '100']]);
  assert.equal(ui.find('Table').dataSource.length, 3);
});

test('大站单次读取限制并发、保持顺序及部分失败，离开页面后停止派发后续连接', async () => {
  const pending = Promise.withResolvers();
  let count = 0;
  let current = true;
  const read = connectionReads.readDataCenterConnections(connections, async ({ conn_id }) => {
    count++;
    await pending.promise;
    return conn_id;
  }, () => current);
  assert.ok(count > 0 && count <= 8);
  const dispatched = count;
  current = false;
  pending.resolve();
  assert.equal(await read, null);
  assert.equal(count, dispatched);
  const results = await connectionReads.readDataCenterConnections(connections, async ({ conn_id }) => {
    if (conn_id === 2) throw new Error('连接 2 异常');
    return conn_id;
  }, () => true);
  assert.equal(results.length, 60);
  assert.equal(results[0].value, 1);
  assert.equal(results[1].status, 'rejected');
  assert.equal(results.at(-1).value, 60);
});

test('数据总线运行监视仅请求当前目的缓存窗口，刷新不枚举连接或下载路由', async (t) => {
  const requests = [];
  const ui = fixture(t, 'DataBus', {}, 'view=monitor', {
    pageRead: async query => {
      requests.push(query);
      return {
        total: 9000, available: 9000, revision: 'a', connections,
        updates: Array.from({ length: query.limit }, (_, i) => ({
          src_conn_id: 1, dst_conn_id: 2, src_tag: 'A' + i, dst_tag: 'B' + i,
        })),
      };
    },
  });
  await ui.settle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'monitor');
  assert.ok(requests[0].limit > 0 && requests[0].limit < 40);
  assert.equal(ui.find('Table').dataSource.length, requests[0].limit);
  await ui.poll();
  assert.equal(requests.length, 2);
  assert.deepEqual(ui.calls, []);
});

test('数据总线轮询等待整批结束，部分成功只展示当轮数据，全失败保留上次结果', async (t) => {
  const first = Promise.withResolvers();
  const methods = {
    dcListConnections: async () => connections.slice(0, 2),
    dcListRoutes: async () => [],
    dcGetLatest: async (id) => {
      if (id === 2) throw new Error('隧道中断');
      return first.promise;
    },
  };
  const ui = fixture(t, 'DataBus', methods, 'view=monitor');
  await ui.settle();
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.find('Table'), undefined);
  ui.find('Button', '刷新').onClick();
  ui.find('Switch').onChange(false);
  await ui.settle();
  ui.find('Switch').onChange(true);
  await ui.settle();
  assert.deepEqual(ui.calls, ['dcListConnections', 'dcGetLatest', 'dcGetLatest']);
  assert.equal(ui.timers.size, 0);
  first.resolve([{ src_tag: '电压', dst_tag: '并网点' }]);
  await ui.settle();
  assert.match(ui.find('RemoteReadState', '实时值').error, /逆变器2/);
  assert.equal(ui.find('Table').dataSource.length, 1);
  methods.dcGetLatest = async () => { throw new Error('远程连接中断'); };
  await ui.poll();
  assert.equal(ui.find('RemoteReadState', '实时值').stale, true);
  assert.equal(ui.find('Table').dataSource.length, 1);
  methods.dcGetLatest = async () => [];
  ui.find('RemoteReadState', '实时值').onRetry();
  await ui.settle();
  assert.deepEqual(ui.find('Table').dataSource, []);
  assert.equal(ui.calls.filter((key) => key === 'dcGetLatest').length, 6);
  assert.equal(ui.timers.size, 1);
});

test('监视和配置来回切换时等待上一批退出，取消队列并丢弃旧结果', async (t) => {
  const old = Promise.withResolvers();
  const latest = Promise.withResolvers();
  const requests = [];
  let previous = true;
  const ui = fixture(t, 'DataBus', {
    dcListConnections: async () => connections.slice(0, 12).map((item) => ({ ...item, tag_count: 0 })),
    dcListRoutes: async () => [],
    dcGetLatest: async (id) => {
      requests.push(id);
      return previous ? old.promise : latest.promise;
    },
  }, 'view=monitor');
  await ui.settle();
  const started = requests.length;
  assert.ok(started > 0 && started <= 8);
  for (let i = 0; i < 2; i++) {
    await ui.navigate('view=config');
    await ui.navigate('view=monitor');
    ui.find('Button', '刷新').onClick();
    await ui.settle();
    assert.equal(requests.length, started);
    assert.equal(ui.timers.size, 0);
  }
  previous = false;
  old.resolve([{ src_tag: '已离开的监视页' }]);
  await ui.settle();
  assert.equal(ui.find('Table'), undefined);
  assert.equal(requests.length, 2 * started);
  latest.resolve([{ src_tag: '当前页' }]);
  await ui.settle();
  assert.deepEqual(requests.slice(started), connections.slice(0, 12).map((item) => item.conn_id));
  assert.equal(ui.find('Table').dataSource.length, 12);
  assert.ok(ui.find('Table').dataSource.every((item) => item.src_tag === '当前页'));
  assert.equal(ui.timers.size, 1);
});

test('编排列表初读和刷新失败不能执行或删除，重读成功后恢复选择且不重放写操作', async (t) => {
  const first = Promise.withResolvers();
  const methods = { controlOrchestratorListSequences: () => first.promise };
  const ui = fixture(t, 'ControlOrchestrator', methods);
  assert.equal(ui.find('Button', '新建编排').disabled, true);
  assert.equal(ui.find('Table'), undefined);
  await ui.settle();
  first.resolve([{ sequence_name: '当前编排', steps: [] }]);
  await ui.settle();
  assert.equal(ui.find('Button', '执行').disabled, false);
  methods.controlOrchestratorListSequences = async () => { throw new Error('远程连接中断'); };
  ui.find('Button', '刷新').onClick();
  await ui.settle();
  assert.equal(ui.find('RemoteReadState', '控制编排').stale, true);
  assert.equal(ui.find('Button', '执行').disabled, true);
  assert.equal(ui.find('Button', '删除').disabled, true);
  methods.controlOrchestratorListSequences = async () => [];
  ui.find('RemoteReadState', '控制编排').onRetry();
  await ui.settle();
  assert.deepEqual(ui.find('Table').dataSource, []);
  assert.equal(ui.find('Button', '新建编排').disabled, false);
  assert.deepEqual(ui.calls, Array(3).fill('controlOrchestratorListSequences'));
});

test('手工执行前核对所选编排，确认后发现设备端已变化就中止下发', async t => {
  const sequence = { sequence_name: '已确认的编排', steps: [] };
  const ui = fixture(t, 'ControlOrchestrator', {
    controlOrchestratorListSequences: async () => [sequence],
    controlOrchestratorGetSequence: async () => ({ ...sequence, trigger: { ...connections[0], tag: '新触发源' } }),
  });
  await ui.settle();
  ui.find('Button', '执行').onClick();
  await ui.settle();
  ui.find('Modal').onOk();
  await ui.settle();
  assert.deepEqual(ui.calls, ['controlOrchestratorListSequences', 'controlOrchestratorGetSequence']);
  assert.equal(ui.find('Modal'), undefined);
  assert.equal(ui.find('Button', '执行').disabled, false);
});

test('编排新建仅核对模块目录，重试保留名称，未选择连接时不读取任意点名', async (t) => {
  const methods = {
    controlOrchestratorListSequences: async () => [],
    dcListConnections: async () => { throw new Error('连接目录暂时不可用'); },
    dcGetConnTags: async (id) => ({ conn_id: id, tags: ['功率'] }),
  };
  const ui = fixture(t, 'ControlOrchestrator', methods);
  await ui.settle();
  assert.deepEqual(ui.calls, ['controlOrchestratorListSequences']);
  ui.find('Button', '新建编排').onClick();
  await ui.settle();
  assert.equal(ui.find('Modal').okButtonProps.disabled, true);
  ui.find('Input').onChange({ target: { value: '保留的编排名称' } });
  await ui.settle();
  methods.dcListConnections = async () => [{ ...connections[0], tag_count: 0 }, connections[1]];
  ui.find('RemoteReadState', '连接和点名').onRetry();
  await ui.settle();
  assert.equal(ui.find('Modal').okButtonProps.disabled, false);
  assert.equal(ui.find('Input').value, '保留的编排名称');
  assert.deepEqual(ui.calls, ['controlOrchestratorListSequences', 'dcListConnections', 'dcListConnections']);
});

test('编排首屏仅读取一窗，打开编辑只核对本编排使用的端点', async t => {
  const queries = [];
  const sequence = { sequence_name: '当前编排', steps: [{
    source: { ...connections[0], tag: '功率' }, step_name: '设点', use_trigger_value: true, timeout_ms: 1000,
  }] };
  const ui = fixture(t, 'ControlOrchestrator', {}, '', {
    async invoke(method, query) {
      assert.equal(method, 'control_orchestrator_query_sequences');
      queries.push(query);
      return { items: Array.from({ length: query.limit }, (_, i) => i ? { ...sequence, sequence_name: '编排' + i } : sequence),
        total: 4000, revision: '1' };
    },
    async pageRead(query) {
      queries.push(query);
      const common = { total: 1, available: 1, revision: '1' };
      if (query.kind === 'tags') return { ...common, points: [{ ...connections[0], tag: '功率' }] };
      return { ...common, connections: [connections[0]] };
    },
  });
  await ui.settle();
  assert.equal(queries.length, 1);
  assert.ok(queries[0].limit > 0 && queries[0].limit < 25);
  assert.equal(ui.find('Table').dataSource.length, queries[0].limit);
  ui.find('Button', '编辑').onClick();
  await ui.settle();
  const tags = queries.filter(row => row.kind === 'tags');
  assert.equal(tags.length, 1);
  assert.deepEqual(tags[0].connIds, [connections[0].conn_id]);
  assert.deepEqual(tags[0].endpointTags, ['功率']);
  assert.equal(ui.calls.length, 0);
});

test('计算首屏先查一个组名，读取可见计算项及其输入输出路由，点目录和完整配置保持按需', async t => {
  const queries = [];
  const item = calcEditor.itemToConfig(calcEditor.defaultItem('负荷'));
  const ui = fixture(t, 'Calc', {}, '', {
    async invoke(method, query) {
      assert.equal(method, 'calc_query_groups');
      queries.push(query);
      if (!query.groupName) return { summaries: [{ group_name: '首组', item_count: 2000 }], revision: '1', total: 500 };
      const items = Array.from({ length: query.limit }, (_, i) => ({ ...item, item_name: '负荷' + i }));
      return { total: 2000, revision: '1', group: {
        config: { group_name: '首组', items }, conn_id: 19, state: 1, items: [],
      } };
    },
    async pageRead(query) {
      queries.push(query);
      assert.equal(query.kind, 'routes');
      return { routes: [], revision: '2', total: 0, available: 7000 };
    },
  });
  await ui.settle();
  assert.equal(queries.length, 3);
  assert.equal(queries[0].limit, 1);
  assert.equal(queries[1].groupName, '首组');
  assert.ok(queries[1].limit > 0 && queries[1].limit < 25);
  assert.equal(ui.find('Table').dataSource.length, queries[1].limit);
  assert.deepEqual(queries[2].connIds, [19]);
  assert.ok(queries[2].endpointTags.includes('负荷0/result'));
  assert.ok(queries[2].endpointTags.includes('负荷0/left_input'));
  assert.ok(!queries[2].endpointTags.includes('负荷999/result'));
  assert.equal(ui.calls.length, 0);
});

test('计算分组和路由必须同时读完，失败保留分组草稿且重试不保存', async (t) => {
  const methods = {
    calcListGroups: async () => [{ config: { group_name: '计算组', items: [] } }],
    dcListRoutes: async () => { throw new Error('路由不可用'); },
    dcListConnections: async () => [],
  };
  const ui = fixture(t, 'Calc', methods);
  assert.equal(ui.find('Button', '新建分组').disabled, true);
  await ui.settle();
  assert.equal(ui.find('Table'), undefined);
  assert.match(ui.find('RemoteReadState', '计算配置及路由').error, /路由不可用/);
  methods.dcListRoutes = async () => [];
  ui.find('RemoteReadState', '计算配置及路由').onRetry();
  await ui.settle();
  ui.find('Button', '新建分组').onClick();
  await ui.settle();
  ui.find('Input').onChange({ target: { value: '保留的名称' } });
  await ui.settle();
  ui.find('Button', '暂存并收起').onClick();
  await ui.settle();
  methods.dcListRoutes = async () => { throw new Error('刷新路由失败'); };
  ui.find('Button', '刷新').onClick();
  await ui.settle();
  assert.equal(ui.find('RemoteReadState', '计算配置及路由').stale, true);
  assert.equal(ui.find('Button', '启动分组').disabled, true);
  assert.equal(ui.drafts.get('calculation').group.name, '保留的名称');
  methods.dcListRoutes = async () => [];
  ui.find('RemoteReadState', '计算配置及路由').onRetry();
  await ui.settle();
  ui.find('Button', '继续编辑分组草稿').onClick();
  await ui.settle();
  assert.equal(ui.find('Input').value, '保留的名称');
  assert.deepEqual(ui.calls, Array(4).fill(['calcListGroups', 'dcListRoutes']).flat());
});

test('删除可见计算项前重读整组，保留未加载的其余计算项及原有顺序', async t => {
  const items = Array.from({ length: 50 }, (_, i) => calcEditor.itemToConfig(calcEditor.defaultItem('负荷' + i)));
  let config = { group_name: '计算组', items, trigger_mode: 1, period_ms: 1000 };
  const current = () => ({ state: 1, conn_id: 123, config, items: [] });
  const ui = fixture(t, 'Calc', {
    calcListGroups: async () => [current()],
    calcGetGroup: async () => current(),
    calcUpsertGroup: async next => { config = next; return current(); },
    dcListRoutes: async () => [],
  });
  await ui.settle();
  const table = ui.find('Table');
  assert.ok(table.dataSource.length < items.length);
  const actions = table.columns.find(column => column.key === 'actions').render(null, table.dataSource[0]);
  actions.props.children[1].props.onClick();
  await ui.dialogs.at(-1).onOk();
  await ui.settle();
  assert.equal(ui.calls.filter(name => name === 'calcUpsertGroup').length, 1);
  assert.deepEqual(config.items, items.slice(1));
});

test('计算分组停机回执丢失时只回读，界面状态过期时不能反向启动', async (t) => {
  let state = 2;
  const current = () => ({ state, config: { group_name: '计算组', items: [] } });
  const ui = fixture(t, 'Calc', {
    calcListGroups: async () => [current()],
    calcGetGroup: async () => current(),
    calcStopGroup: async () => { state = 1; throw new Error('回执丢失'); },
    dcListRoutes: async () => [],
  });
  await ui.settle();
  ui.find('Button', '停止分组').onClick();
  await ui.settle();
  assert.equal(ui.find('Button', '启动分组').disabled, false);
  state = 2;
  ui.find('Button', '启动分组').onClick();
  await ui.settle();
  assert.equal(ui.find('Button', '停止分组').disabled, false);
  assert.deepEqual(ui.calls.filter(name => /Stop|Start/.test(name)), ['calcStopGroup']);
});

test('计算分组重命名回执丢失时按连接编号恢复新组，恢复失败同时报告两项错误', async t => {
  let state = runtimeRestart.RUNNING_STATE;
  let config = { group_name: '原组', items: [], trigger_mode: 1, period_ms: 1000 };
  const current = () => ({ state, config, conn_id: 23, items: [] });
  const started = [];
  const errors = [];
  const ui = fixture(t, 'Calc', {
    calcListGroups: async () => [current()],
    calcGetGroup: async name => {
      assert.equal(name, config.group_name);
      return current();
    },
    calcStopGroup: async () => { state = 1; },
    calcUpsertGroup: async next => { config = next; return current(); },
    calcStartGroup: async name => {
      started.push(name);
      if (name === '新组') throw new Error('启动超时');
      state = runtimeRestart.RUNNING_STATE;
    },
    calcRenameGroup: async (_, name) => {
      config = { ...config, group_name: name };
      throw new Error('重命名回执丢失');
    },
    dcListRoutes: async () => [],
  });
  ui.messages.error = text => errors.push(text);
  await ui.settle();
  ui.find('Dropdown').menu.onClick({ key: 'edit' });
  await ui.settle();
  ui.find('Input').onChange({ target: { value: '新组' } });
  await ui.settle();
  ui.find('Modal').onOk();
  await ui.settle();
  assert.equal(ui.calls.filter(name => name === 'calcRenameGroup').length, 1);
  assert.deepEqual(started, ['原组', '新组']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /重命名回执丢失.*启动超时/);
});

test('跨页全部删除先确认总数，第二页版本变化中止整批且不写残表', async (t) => {
  const routes = Array.from({ length: 540 }, (_, index) => ({
    src: { ...connections[0], tag: 'U' + index }, dst: { ...connections[1], tag: 'A' + index },
  }));
  const requests = [];
  const ui = fixture(t, 'DataBus', {}, '', {
    pageRead: async query => {
      if (query.kind === 'connections') return { connections: [], total: 0, available: 0, revision: 'a' };
      assert.equal(query.kind, 'routes');
      assert.ok(query.hideInternal);
      requests.push(query);
      return {
        routes: routes.slice(query.offset, query.offset + query.limit),
        total: routes.length, available: routes.length, revision: query.offset >= 512 ? 'b' : 'a',
      };
    },
  });
  await ui.settle();
  assert.equal(requests.length, 1);
  assert.ok(ui.find('RouteTable').routes.length < 40);
  ui.find('Dropdown').menu.onClick({ key: 'delete-all' });
  assert.match(ui.dialogs[0].content, /540/);
  await ui.dialogs[0].onOk();
  await ui.settle();
  assert.ok(requests.some(query => query.offset === 512));
  assert.equal(ui.calls.includes('dcDeleteRoutes'), false);
});

test('路由加载失败不能展示新增第一条，重试只重读路由，空列表成功后开放新增', async (t) => {
  const methods = {
    dcListConnections: async () => [],
    dcListRoutes: async () => { throw new Error('远程读取失败'); },
  };
  const ui = fixture(t, 'DataBus', methods);
  await ui.settle();
  assert.equal(ui.find('Button', '新增路由').disabled, true);
  assert.equal(ui.find('Button', '新增第一条路由'), undefined);
  methods.dcListRoutes = async () => [];
  ui.find('RemoteReadState', '路由配置').onRetry();
  await ui.settle();
  assert.equal(ui.find('Button', '新增路由').disabled, false);
  assert.ok(ui.find('Button', '新增第一条路由'));
  assert.deepEqual(ui.calls, ['dcListConnections', 'dcListRoutes', 'dcListRoutes']);
});

test('恢复多组路由只核对所需标签，非当前组读取失败阻止整批创建，重试保留草稿且不会写入', async (t) => {
  const slow = Promise.withResolvers();
  const ids = [];
  const writes = [];
  const methods = {
    dcListConnections: async () => connections,
    dcListRoutes: async () => [],
    dcGetConnTags: async (id) => {
      ids.push(id);
      if (id === 4) return slow.promise;
      return { conn_id: id, tags: ['电压'] };
    },
    dcUpsertRoutes: async (routes) => { writes.push(routes); },
  };
  const ui = fixture(t, 'DataBus', methods);
  const directions = [
    { ...routeDraft.createRouteDirectionDraft(1, 1, 2), sourceTags: ['电压'], destinationTags: ['电压'] },
    { ...routeDraft.createRouteDirectionDraft(2, 3, 4), mode: 'custom',
      customMappings: [{ id: 1, sourceTag: '电压', destinationTag: '功率' }] },
    routeDraft.createRouteDirectionDraft(3, 5, 6),
  ];
  ui.drafts.set('routes', { activeId: 1, directions, initial: '[]', connections });
  await ui.settle();
  ui.find('Button', '继续编辑路由草稿').onClick();
  await ui.settle();
  assert.deepEqual(ids.toSorted((a, b) => a - b), [1, 2, 3, 4]);
  assert.equal(ui.find('Modal').okButtonProps.disabled, true);
  ui.find('Modal').onOk();
  await ui.settle();
  assert.equal(writes.length, 0);
  slow.reject(new Error('远程读取失败'));
  await ui.settle();
  assert.equal(ui.find('Modal').okButtonProps.disabled, true);
  ui.find('Modal').onOk();
  await ui.settle();
  assert.equal(writes.length, 0);
  methods.dcGetConnTags = async (id) => { ids.push(id); return { conn_id: id, tags: id === 4 ? ['功率'] : ['电压'] }; };
  ui.find('Button', '连接标签读取失败，重试').onClick();
  await ui.settle();
  assert.equal(ids.length, 5);
  assert.equal(ids.at(-1), 4);
  assert.equal(writes.length, 0);
  assert.deepEqual(ui.drafts.get('routes').directions, directions);
  assert.equal(ui.find('Modal').okButtonProps.disabled, false);
  ui.find('Modal').onOk();
  await ui.settle();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 2);
  assert.deepEqual(ids.slice(5).toSorted((a, b) => a - b), [1, 2, 3, 4]);
});

test('恢复草稿只请求用到的标签，提交前标签被移除则整批中止', async t => {
  const reads = [];
  const routeQueries = [];
  let changed = false;
  const ui = fixture(t, 'DataBus', {}, '', {
    async pageRead(query) {
      const data = { revision: changed ? 'b' : 'a', total: 0, available: 0 };
      if (query.kind === 'connections') {
        return { ...data, total: 2, available: 2, connections: connections.slice(0, 2) };
      }
      if (query.kind === 'routes') {
        if (query.connIds) routeQueries.push(query);
        return { ...data, routes: [] };
      }
      reads.push(query);
      const [id] = query.connIds;
      const points = changed && id === 2 ? [] : [{ ...connections[id - 1], tag: '电压' }];
      return { ...data, points, total: points.length, available: 3000 };
    },
  });
  const directions = [{ ...routeDraft.createRouteDirectionDraft(1, 1, 2), sourceTags: ['电压'], destinationTags: ['电压'] }];
  ui.drafts.set('routes', { activeId: 1, directions, initial: '[]', connections });
  await ui.settle();
  ui.find('Button', '继续编辑路由草稿').onClick();
  await ui.settle();
  assert.equal(ui.find('Modal').okButtonProps.disabled, false);
  changed = true;
  ui.find('Modal').onOk();
  await ui.settle();
  assert.equal(reads.length, 4);
  for (const read of reads) assert.deepEqual(read.endpointTags, ['电压']);
  assert.equal(routeQueries.length, 2);
  for (const query of routeQueries) {
    assert.deepEqual(query.connIds, [2]);
    assert.deepEqual(query.endpointTags, ['电压']);
  }
  assert.equal(ui.calls.includes('dcUpsertRoutes'), false);
  assert.deepEqual(ui.drafts.get('routes').directions, directions);
});

for (const pending of ['无', '同组自定义映射', '其他组', '样板缺源点']) {
  test(`104 样板沿用手动配对，成功后按剩余草稿决定是否关闭（${pending}）`, async (t) => {
    const destination = { conn_id: 3, module_name: 'IEC104', conn_name: '调度' };
    const devices = connections.slice(0, 2);
    const directory = [...devices, destination];
    let points = [
      { tag: 'U1', ioa: 16385 }, { tag: 'P1', ioa: 16387 },
      { tag: 'U2', ioa: 16395 }, { tag: 'P2', ioa: 16397 },
    ];
    const sample = { ...routeDraft.createRouteDirectionDraft(1, 1, 3),
      sourceTags: ['功率', '电压'], destinationTags: ['P1', 'U1'] };
    const directions = [sample];
    if (pending === '同组自定义映射') sample.customMappings = [{ id: 1, sourceTag: '电压' }];
    if (pending === '其他组') directions.push({ ...routeDraft.createRouteDirectionDraft(2, 2, 3), destinationTags: ['U2'] });
    const missing = pending === '样板缺源点';
    const tagsFor = (id) => missing && id === 1 ? ['电压'] : sample.sourceTags;
    let saved = [];
    const methods = {
      dcListConnections: async () => directory,
      dcListRoutes: async () => saved,
      dcGetConnTags: async (id) => ({ conn_id: id, tags: id === 3 ? points.map(p => p.tag) : tagsFor(id) }),
      iec104GetPointTable: async () => ({ conn_name: destination.conn_name, points }),
      dcUpsertRoutes: async (routes) => { saved = routes; },
    };
    const ui = fixture(t, 'DataBus', methods);
    ui.drafts.set('routes', { activeId: 1, directions, initial: '[]', connections: directory });
    await ui.settle();
    ui.find('Button', '继续编辑路由草稿').onClick();
    await ui.settle();
    const openBatch = async () => {
      ui.find('Button', '按样板批量映射').onClick();
      await ui.settle();
      return ui.find('Iec104BatchRouteModal');
    };
    if (pending === '无') {
      (await openBatch()).onCancel();
      await ui.settle();
      assert.ok(ui.find('Modal'));
      assert.deepEqual(ui.drafts.get('routes').directions, directions);
      assert.equal(ui.calls.includes('dcUpsertRoutes'), false);
    }
    await openBatch();
    const submit = () => {
      const batch = ui.find('Iec104BatchRouteModal');
      const { firstIoa, offsets } = batch.template;
      const stride = 10;
      const previewRows = batchRoutes.planIec104BatchRoutes({
        sourceTags: batch.sourceTags, offsets, destination, points: batch.points, firstIoa, stride,
        existingRoutes: batch.existingRoutes,
        devices: devices.map(connection => ({ connection, tags: tagsFor(connection.conn_id) })),
      });
      return batch.onCreate({ deviceIds: [1, 2], firstIoa, stride, startIoas: new Map(), previewRows });
    };
    if (pending === '无') {
      // 预览后样板与下一台设备的功率地址均变化，须按原目标重算并再次确认。
      points = points.map(point => point.tag.startsWith('P') ? { ...point, ioa: point.ioa + 1 } : point);
      await assert.rejects(submit(), /核对更新后的预览/);
      await ui.settle();
      assert.deepEqual(ui.find('Iec104BatchRouteModal').template.offsets, [3, 0]);
      assert.equal(ui.calls.includes('dcUpsertRoutes'), false);
      const save = methods.dcUpsertRoutes;
      methods.dcUpsertRoutes = async () => { throw new Error('写入失败'); };
      await assert.rejects(submit(), /写入失败/);
      await ui.settle();
      assert.ok(ui.find('Iec104BatchRouteModal'));
      assert.deepEqual(ui.drafts.get('routes').directions, directions);
      methods.dcUpsertRoutes = save;
    }
    await submit();
    await ui.settle();
    const expected = [
      [1, '功率', 'P1'], [1, '电压', 'U1'], [2, '功率', 'P2'], [2, '电压', 'U2'],
    ];
    assert.deepEqual(ui.find('RouteTable').routes.map(({ src, dst }) => [src.conn_id, src.tag, dst.tag]),
      missing ? expected.slice(1) : expected);
    assert.equal(ui.find('Iec104BatchRouteModal'), undefined);
    if (pending === '无') {
      assert.equal(ui.find('Modal'), undefined);
      assert.equal(ui.drafts.has('routes'), false);
    } else {
      assert.ok(ui.find('Modal'));
      assert.deepEqual(ui.drafts.get('routes').directions, [
        { ...sample, sourceTags: missing ? ['功率'] : [], destinationTags: missing ? ['P1'] : [] }, ...directions.slice(1),
      ]);
    }
  });
}

test('已成功读取但标签消失时保留原草稿并阻止误写', async (t) => {
  const ui = fixture(t, 'DataBus', {
    dcListConnections: async () => connections.slice(0, 2),
    dcListRoutes: async () => [],
    dcGetConnTags: async (id) => ({ conn_id: id, tags: ['电压'] }),
  });
  const directions = [{ ...routeDraft.createRouteDirectionDraft(1, 1, 2), sourceTags: ['电压'], destinationTags: ['旧标签'] }];
  ui.drafts.set('routes', { activeId: 1, directions, initial: '[]', connections });
  await ui.settle();
  ui.find('Button', '继续编辑路由草稿').onClick();
  await ui.settle();
  assert.equal(ui.find('Modal').okButtonProps.disabled, true);
  assert.match(ui.find('Alert').title, /旧标签/);
  ui.find('Modal').onOk();
  await ui.settle();
  assert.equal(ui.calls.includes('dcUpsertRoutes'), false);
  assert.deepEqual(ui.drafts.get('routes').directions, directions);
});

test('重新读取路由或切换目标后，旧的批量删除确认不能提交', async (t) => {
  const route = { src: { ...connections[0], tag: '电压' }, dst: { ...connections[1], tag: '电压' } };
  const ui = fixture(t, 'DataBus', {
    dcListConnections: async () => connections.slice(0, 2).map((conn) => ({ ...conn, tag_count: 0 })),
    dcListRoutes: async () => [route],
  });
  await ui.settle();
  ui.find('Dropdown').menu.onClick({ key: 'delete-all' });
  ui.find('Button', '刷新').onClick();
  await ui.settle();
  assert.equal(ui.dialogs[0].destroyed, true);
  await ui.dialogs[0].onOk();
  ui.find('Dropdown').menu.onClick({ key: 'delete-all' });
  target.notifyModuleOpsConnectionChange();
  await ui.dialogs[1].onOk();
  assert.equal(ui.calls.includes('dcDeleteRoutes'), false);
});

test('计算分组删除回执丢失后回读空列表，重复确认不会再删除', async (t) => {
  let groups = [{ state: 1, config: { group_name: '计算组', items: [] } }];
  const ui = fixture(t, 'Calc', {
    calcListGroups: async () => groups,
    dcListRoutes: async () => [],
    calcDeleteGroup: async () => { groups = []; throw new Error('已删除，回执丢失'); },
  });
  await ui.settle();
  ui.find('Dropdown').menu.onClick({ key: 'delete' });
  await ui.dialogs[0].onOk();
  await ui.dialogs[0].onOk();
  await ui.settle();
  assert.deepEqual(ui.calls, ['calcListGroups', 'dcListRoutes', 'calcDeleteGroup', 'calcListGroups']);
  assert.ok(ui.find('Text', '暂无计算分组，请先新建。'));
  assert.equal(ui.find('Dropdown'), undefined);
});

test('路由删除响应丢失且回读失败时锁定旧表，重试只读取，不重发删除', async (t) => {
  const route = { src: { ...connections[0], tag: '电压' }, dst: { ...connections[1], tag: '电压' } };
  const methods = {
    dcListConnections: async () => connections.slice(0, 2).map((conn) => ({ ...conn, tag_count: 0 })),
    dcListRoutes: async () => [route],
    dcDeleteRoutes: async () => { throw new Error('删除响应丢失'); },
  };
  const ui = fixture(t, 'DataBus', methods);
  await ui.settle();
  methods.dcListRoutes = async () => { throw new Error('路由暂时不可用'); };
  await ui.find('RouteTable').onDelete(route);
  await ui.settle();
  assert.equal(ui.find('RemoteReadState', '路由配置').stale, true);
  assert.equal(ui.find('RouteTable').readOnly, true);
  await ui.find('RouteTable').onDelete(route);
  methods.dcListRoutes = async () => [];
  ui.find('RemoteReadState', '路由配置').onRetry();
  await ui.settle();
  assert.ok(ui.find('Button', '新增第一条路由'));
  assert.deepEqual(ui.calls, ['dcListConnections', 'dcListRoutes', 'dcDeleteRoutes', 'dcListRoutes', 'dcListRoutes']);
});

test('告警在途不重叠，保持旧记录时禁止确认，恢复后才显示成功空态', async (t) => {
  const first = Promise.withResolvers();
  const methods = { listAlarms: () => first.promise };
  const ui = fixture(t, 'AlertsLogs', methods);
  await ui.settle();
  assert.equal(ui.find('Table'), undefined);
  assert.equal(ui.timers.size, 0);
  first.resolve({ alarms: [{ id: '1' }], target_revision: '7' });
  await ui.settle();
  methods.listAlarms = async () => { throw new Error('隧道中断'); };
  await ui.poll();
  assert.equal(ui.find('RemoteReadState', '告警日志').stale, true);
  const table = ui.find('Table');
  assert.equal(table.columns.at(-1).render(null, table.dataSource[0]).props.disabled, true);
  methods.listAlarms = async () => ({ alarms: [], target_revision: '7' });
  ui.find('RemoteReadState', '告警日志').onRetry();
  await ui.settle();
  assert.deepEqual(ui.find('Table').dataSource, []);
  assert.deepEqual(ui.calls, ['listAlarms', 'listAlarms', 'listAlarms']);
});

test('告警目标变更后移除所有旧行，停止定时轮询，手动重读不带旧版本', async (t) => {
  const revisions = [];
  const ui = fixture(t, 'AlertsLogs', {
    listAlarms: async (_, revision) => {
      revisions.push(revision);
      if (revision === '7') throw { code: 'target_changed', message: '目标已切换' };
      return { alarms: [{ id: String(revisions.length) }], target_revision: '7' };
    },
  });
  await ui.settle();
  await ui.poll();
  assert.equal(ui.find('Table'), undefined);
  assert.equal(ui.timers.size, 0);
  ui.find('RemoteReadState', '告警日志').onRetry();
  await ui.settle();
  assert.equal(ui.find('Table').dataSource[0].id, '3');
  assert.deepEqual(revisions, [null, '7', null]);
});
