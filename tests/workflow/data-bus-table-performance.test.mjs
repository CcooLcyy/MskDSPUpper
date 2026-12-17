import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const antd = require('antd');
const ts = require('typescript');
const filename = fileURLToPath(new URL('../../src/pages/DataBus/RouteTable.tsx', import.meta.url));
const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
});

const makeRoutes = (count) => Array.from({ length: count }, (_, index) => ({
  src: { module_name: 'AGC', conn_name: '控制组1', conn_id: 118, tag: `功率${index}` },
  dst: { module_name: 'IEC104', conn_name: '调度上送', conn_id: 4, tag: `上送${index}` },
}));
const rowKey = ({ src, dst }) => `${src.tag}-${dst.tag}`;

// 沿用 IEC104 点表测试的内存加载方式，用 AntD 的 columnTitle 取得真实表头全选事件。
function render(routes, overrides = {}) {
  let table;
  let selectAll;
  function ObservedTable(props) {
    table = props;
    return React.createElement(antd.Table, {
      ...props,
      rowSelection: {
        ...props.rowSelection,
        columnTitle(checkbox) {
          selectAll = checkbox.props.onChange;
          return checkbox;
        },
      },
    });
  }
  const loaded = new Module(filename);
  loaded.require = (name) => {
    if (name.endsWith('.css')) return {};
    if (name === 'antd') return { ...antd, Table: ObservedTable };
    return require(name);
  };
  loaded._compile(compiled.outputText, filename);
  const RouteTable = loaded.exports.default;
  const html = renderToStaticMarkup(React.createElement(RouteTable, {
    routes, rowKey, selectedRowKeys: [],
    onSelectionChange: () => {}, onDelete: async () => {}, onClearFilters: () => {},
    ...overrides,
  }));
  return { html, table, selectAll };
}

test('数据总线 1088 条路由仅渲染视口内的行，保留长端点名称和连接编号', () => {
  const routes = makeRoutes(1088);
  routes[0].dst.conn_name = '调度上送'.repeat(12);
  const { html } = render(routes);
  const mountedRows = (html.match(/data-row-key=/g) ?? []).length;
  assert.ok(mountedRows > 0 && mountedRows < 40, `首屏渲染了 ${mountedRows} 行`);
  assert.ok(html.includes(`data-row-key="${rowKey(routes[0])}"`));
  assert.ok(!html.includes(rowKey(routes.at(-1))));
  assert.ok(html.includes(routes[0].dst.conn_name));
  assert.match(html, /conn_id 118/);
  assert.match(html, /已配置/);
});

test('路由全选包含筛选结果中未挂载的行，并支持取消全选', () => {
  const filtered = makeRoutes(1088).filter((_, index) => index % 2 === 1);
  let selectedRowKeys = [];
  const onSelectionChange = (keys) => { selectedRowKeys = keys; };
  render(filtered, { onSelectionChange }).selectAll();
  assert.deepEqual(selectedRowKeys, filtered.map(rowKey));
  const selected = render(filtered, { selectedRowKeys, onSelectionChange });
  assert.match(selected.html, /ant-checkbox-checked/);
  selected.selectAll();
  assert.deepEqual(selectedRowKeys, []);
});

test('路由单行删除须确认并传回原始路由，空结果可清空筛选', async () => {
  const routes = makeRoutes(3);
  const deleted = [];
  const { table } = render(routes, { onDelete: async (route) => { deleted.push(route); } });
  const action = table.columns.find((column) => column.key === 'action');
  const confirm = action.render(null, table.dataSource[1], 1);
  assert.equal(confirm.type, antd.Popconfirm);
  assert.deepEqual(deleted, []);
  await confirm.props.onConfirm();
  assert.deepEqual(deleted, [routes[1]]);

  let cleared = false;
  const empty = render([], { onClearFilters: () => { cleared = true; } });
  assert.match(empty.html, /没有符合条件的路由/);
  empty.table.locale.emptyText.props.children.props.onClick();
  assert.equal(cleared, true);
});

test('读取失败时保留虚拟表格，禁止从旧快照确认单行删除', async () => {
  const routes = makeRoutes(2);
  const { table } = render(routes, { readOnly: true, onDelete: () => assert.fail('旧快照不能删除') });
  const action = table.columns.find((column) => column.key === 'action');
  const confirm = action.render(null, table.dataSource[0], 0);
  assert.equal(confirm.props.disabled, true);
  assert.equal(confirm.props.children.props.disabled, true);
  await confirm.props.onConfirm();
});
