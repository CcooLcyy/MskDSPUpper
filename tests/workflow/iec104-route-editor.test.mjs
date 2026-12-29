import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Module } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as pointPage from '../../src/components/protocol/point-page.ts';
import { isRoutablePoint } from '../../src/pages/IEC104/point-route-service.ts';
import * as workspace from '../../src/pages/IEC104/route-workspace.ts';
import * as session from '../../src/utils/module-ops-connection.ts';
import * as restart from '../../src/utils/runtime-restart.ts';

const first = { tag: '一号有功', ioa: 16409, point_type: 1, business_type: 2 };
const second = { ...first, tag: '二号有功', ioa: 16410 };
const source = n => ({ module_name: 'ModbusRTU', conn_name: 'NB' + n, conn_id: n, tag: '有功' });
const previous = { src: source(1), dst: { module_name: 'IEC104', conn_name: '调度', conn_id: 7, tag: first.tag } };

// 沿用协议轮询和远程页面的内存夹具。手动推进渲染、完整点表到达和设备回执，使用真实草稿库、归属保护和配对计划。
function fixture() {
  const slots = [], writes = [], events = [];
  const context = { scope: 'DSP-01' };
  let cursor;
  const react = {
    useRef(initial) { return slots[cursor++] ??= { current: initial }; },
    useState(initial) {
      const cell = react.useRef(initial);
      return [cell.current, value => { cell.current = typeof value === 'function' ? value(cell.current) : value; }];
    },
    useCallback: fn => fn, useMemo: create => create(), useLayoutEffect: fn => fn(),
    createContext: value => value, useContext: () => context,
  };
  function load(path, imports = {}) {
    const file = fileURLToPath(new URL('../../src/' + path + '.ts', import.meta.url));
    const mod = new Module(file);
    mod.require = name => name === 'react' ? react : imports[name];
    mod._compile(ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText, file);
    return mod.exports;
  }
  const drafts = load('drafts/config-drafts');
  context.store = drafts.createConfigDraftStore();
  const owner = load('components/protocol/point-table-owner');
  const { useRouteEditor } = load('pages/IEC104/use-route-editor', {
    '../../components/protocol/point-table-owner': owner,
    '../../components/protocol/use-point-source': load('components/protocol/use-point-source', {
      './point-page.ts': pointPage, './point-table-owner': owner,
    }),
    '../../drafts/config-drafts': drafts, '../../utils/module-ops-connection': session,
    '../../utils/runtime-restart': restart, './route-workspace': workspace,
    './point-routes': { isRoutablePoint, savePointRoutes(target, changes, current) {
      const pending = Promise.withResolvers();
      writes.push({ target, changes, current, ...pending });
      return pending.promise;
    } },
  });
  const options = {
    key: '调度', points: [first, second], selected: [first.tag, second.tag], index: new Map(),
    writable: true, complete: action => action(),
    onHint: text => events.push(text), onWriting: value => events.push(value),
    onSaved: (count, modified) => events.push([count, modified]), onRefresh: () => events.push('刷新'),
  };
  const connect = connId => {
    const target = { connName: '调度', connId, isCurrent: () => options.owner === target };
    options.owner = target;
  };
  connect(7);
  const render = () => { cursor = 0; return useRouteEditor(options); };
  return { options, connect, render, writes, events };
}

test('跨页勾选补齐后按原目标回填，收起再打开保留配对，核对前不写入，重复确认只提交一次', async () => {
  const { options, render, writes, events } = fixture();
  let complete;
  options.complete = action => { complete = action; };
  options.points = [];
  render().begin();
  assert.equal(render().draft, null);
  options.points = [second, first];
  options.complete = action => action();
  render();
  complete();
  assert.deepEqual(render().draft.targets, [first, second]);
  render().choose(second.tag, source(2));
  assert.equal(render().canSubmit, false);
  render().close(false);
  options.selected = [first.tag];
  render().begin(previous);
  assert.match(events.shift(), /草稿/);
  assert.equal(render().draft, null);
  render().begin();
  assert.deepEqual(render().draft.sources.get(second.tag), source(2));
  render().choose(first.tag, source(1));
  assert.equal(render().canSubmit, true);
  const beforeReview = render().submit();
  assert.equal(writes.length, 0);
  await beforeReview;
  render().setReview(true);
  assert.equal(writes.length, 0);
  const submitting = render().submit();
  const duplicate = render().submit();
  render().close(true);
  assert.ok(render().retained);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].target, options.owner);
  assert.deepEqual(writes[0].changes, [{ point: first, source: source(1) }, { point: second, source: source(2) }]);
  writes[0].resolve();
  await Promise.all([submitting, duplicate]);
  assert.deepEqual(events, [true, [2, false], false, '刷新']);
  assert.equal(render().retained, undefined);
  assert.equal(render().draft, null);
});

test('批量沿用连接只补空白行，保留已选来源和原路由，不复制标签也不能提前提交', () => {
  const { options, render } = fixture();
  const third = { ...first, tag: '三号有功', ioa: 16411 };
  const fourth = { ...first, tag: '四号有功', ioa: 16412 };
  const fixed = { ...first, tag: '固定', ioa: 16413, fixed_value_enabled: true };
  options.points = [first, second, third, fourth, fixed];
  options.selected = options.points.map(p => p.tag);
  options.index.set(first.tag, [previous]);
  render().begin();
  render().choose(second.tag, source(2));
  render().choose(third.tag, source(3));
  assert.equal(render().plan.unassigned, 1);
  render().choose(second.tag, source(2), true);
  assert.equal(render().canSubmit, false);
  assert.equal(render().plan.unassigned, 0);
  assert.equal(render().plan.pending, 1);
  render().close(false);
  render().begin();
  assert.deepEqual([...render().draft.sources], [
    [second.tag, source(2)], [third.tag, source(3)],
    [fourth.tag, { module_name: 'ModbusRTU', conn_name: 'NB2', conn_id: 2 }],
  ]);
  render().choose(fourth.tag, { ...source(2), tag: '总有功' });
  assert.equal(render().canSubmit, true);
  assert.equal(render().plan.changes.length, 3);
  assert.equal(render().plan.protectedCount, 2);
});

test('单点换源回执失败只刷新核对，保留原路由与新来源，重新确认后才允许再次提交', async () => {
  const { options, render, writes, events } = fixture();
  options.index.set(first.tag, [previous]);
  render().setDetail(first);
  render().begin(previous);
  render().choose(first.tag, source(2));
  render().setReview(true);
  const saving = render().submit();
  writes[0].reject(new Error('回执超时'));
  await saving;
  assert.match(render().failure, /回执超时/);
  assert.equal(render().review, false);
  assert.equal(render().retained, render().draft);
  assert.deepEqual(render().plan.changes, [{ point: first, source: source(2), previous }]);
  const unconfirmed = render().submit();
  assert.equal(writes.length, 1);
  await unconfirmed;
  assert.deepEqual(events, [true, false, '刷新']);
  render().setReview(true);
  const retry = render().submit();
  writes[1].resolve();
  await retry;
  assert.deepEqual(events.slice(3), [true, [1, true], false, '刷新']);
  assert.equal(render().failure, '');
});

test('补读完整点表时关闭路由详情，不再打开换源编辑器', () => {
  const { options, render } = fixture();
  let complete;
  options.complete = action => { complete = action; };
  render().setDetail(first);
  render().begin(previous);
  render().setDetail(null);
  render();
  complete();
  assert.equal(render().draft, null);
});

test('同名连接重建时旧草稿只能核对或放弃，不能沿用原编号提交', async () => {
  const { render, connect, writes } = fixture();
  render().begin();
  render().choose(first.tag, source(1));
  render().choose(second.tag, source(2));
  connect(9);
  assert.equal(render().draft, null);
  render().begin();
  assert.match(render().error, /连接编号/);
  render().setReview(true);
  const blocked = render().submit();
  assert.equal(writes.length, 0);
  await blocked;
  render().close(true);
  assert.equal(render().retained, undefined);
});

test('保存中切换设备或重连后，迟到回执不通知成功、不刷新新目标、不清除暂存草稿', async () => {
  for (const change of ['设备', '重连']) {
    const { options, render, connect, writes, events } = fixture();
    options.selected = [first.tag];
    render().begin();
    render().choose(first.tag, source(1));
    render().setReview(true);
    const saving = render().submit();
    assert.equal(writes[0].current(), true);
    if (change === '设备') session.notifyModuleOpsConnectionChange();
    else connect(7);
    assert.equal(writes[0].current(), false);
    writes[0].resolve();
    await saving;
    assert.deepEqual(events, [true, false]);
    assert.deepEqual(render().retained.sources.get(first.tag), source(1));
  }
});
