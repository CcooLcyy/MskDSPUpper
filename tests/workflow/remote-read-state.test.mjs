import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 与表格用例同样在内存里加载实际组件，检查两种布局的可见文本与重读入口。
const require = createRequire(import.meta.url);
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');
const filename = fileURLToPath(new URL('../../src/components/RemoteReadState.tsx', import.meta.url));
const component = new Module(filename);
component.filename = filename;
component.require = require;
component._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText, filename);

for (const compact of [false, true]) {
  const render = props => renderToStaticMarkup(React.createElement(component.exports.default, {
    label: '控制组', loading: false, compact, ...props,
  }));

  test(`远程读取状态（紧凑 ${compact}）区分等待读取、失败、保留旧值和成功`, () => {
    const pending = render({ loading: true });
    assert.match(pending, /正在读取控制组/);
    assert.doesNotMatch(pending, /暂无|新增|重试/);
    const restoring = render({ loading: true, loadingText: '正在恢复连接 101/134' });
    assert.match(restoring, /正在恢复连接 101\/134/);
    assert.doesNotMatch(restoring, /正在读取|暂无|新增|<button/);
    const failed = render({ error: '连接中断', onRetry() {} });
    assert.match(failed, /控制组读取失败/);
    assert.match(failed, /连接中断/);
    assert.match(failed, /<button/);
    assert.doesNotMatch(failed, /暂无|新增|上次读取/);
    const stale = render({ error: '超时', stale: true });
    assert.match(stale, /上次读取/);
    assert.doesNotMatch(stale, /<button/);
    assert.equal(render({ error: null }), '');
  });
}
