import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Module } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// 复用监视页的内存组件夹具思路，仅替换窗口数据。真实调度和跳转由 window-pages.test.mjs 覆盖。
function render(props) {
  const filename = fileURLToPath(new URL('../../src/components/WindowSelect.tsx', import.meta.url));
  const state = [];
  const options = new Map([[1720, { tag: '电压', connId: 7 }], [1721, { tag: '电压', connId: 9 }]]);
  const jsx = (type, props) => ({ type, props });
  let request;
  let cursor;
  const hook = {
    useState(value) {
      const index = cursor++;
      state[index] ??= value;
      return [state[index], next => { state[index] = next; }];
    },
    useId: () => 'picker',
    useMemo: fn => fn(),
    useRef: () => ({ current: null }),
    useCallback: fn => fn, useEffect() {}, useLayoutEffect() {},
  };
  const module = new Module(filename);
  module.require = name => ({
    react: hook, 'react/jsx-runtime': { jsx, jsxs: jsx },
    antd: { Popover: 'Popover', Button: 'Button', Input: 'Input', Typography: { Text: 'Text' } },
    './use-window-pages': { useWindowPages(args) {
      request = args;
      return { total: 12000, items: options, ready: true, show() {} };
    } },
  })[name] ?? {};
  module._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, filename);
  let nodes;
  const walk = node => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node?.props) return;
    nodes.push(node);
    walk(node.props.children);
    if (node.props.open) walk(node.props.content);
  };
  const draw = () => {
    nodes = [];
    cursor = 0;
    walk(module.exports.default({
      read: async () => assert.fail('关闭时不得取数'),
      getValue: row => row.connId + '/' + row.tag, getLabel: row => row.tag + row.connId, ...props,
    }));
  };
  const popup = () => nodes.find(node => node.type === 'Popover').props;
  const trigger = () => nodes.find(node => node.props.role === 'combobox').props;
  const expectOpen = open => {
    draw();
    assert.equal(popup().open, open);
    assert.equal(trigger()['aria-expanded'], open);
    assert.equal(request.enabled, open, '只在展开时读取候选项');
  };
  const open = () => {
    expectOpen(false);
    assert.equal(popup().trigger, 'click');
    // Ant Design 不会为无标题、无内容的弹层转发打开事件。
    assert.ok(popup().content, '首次点击前就要有弹层内容');
    popup().onOpenChange(true);
    expectOpen(true);
    assert.ok(nodes.some(node => node.props.role === 'listbox'));
    return nodes.filter(node => node.props.role === 'option');
  };
  return { open, expectOpen, trigger };
}

test('分页单选首次展开可选连接，选择后停止取数且可以重新打开', () => {
  const changes = [];
  const picker = render({ placeholder: '全部源连接', getValue: row => row.connId, onChange: id => changes.push(id) });
  const options = picker.open();
  assert.deepEqual(changes, []);
  options[0].props.onClick();
  assert.deepEqual(changes, [7]);
  picker.expectOpen(false);
  assert.equal(picker.open().length, 2);
  assert.deepEqual(changes, [7]);
});

test('没有选择连接时，点位下拉禁用且不取数', () => {
  const picker = render({ disabled: true, placeholder: '请先选择连接', onChange: () => assert.fail('不能改动绑定') });
  picker.expectOpen(false);
  assert.equal(picker.trigger().disabled, true);
});

test('跨连接同名点只渲染已加载行，选择保留窗口外的多选值', () => {
  const changes = [];
  const picker = render({ mode: 'multiple', value: ['3/电流', '7/电压'], onChange: (...args) => changes.push(args) });
  const options = picker.open();
  assert.equal(options.length, 2);
  options[1].props.onClick();
  assert.deepEqual(changes[0], [['3/电流', '7/电压', '9/电压'], { connId: 9, tag: '电压' }]);
  options[0].props.onClick();
  assert.deepEqual(changes[1][0], ['3/电流']);
  picker.expectOpen(true);
});
