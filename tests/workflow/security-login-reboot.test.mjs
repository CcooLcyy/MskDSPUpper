import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import * as loginState from '../../src/pages/SecurityAccess/login-state.ts';
import * as lockState from '../../src/pages/SecurityAccess/login-lockout.ts';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const filename = fileURLToPath(new URL('../../src/pages/SecurityAccess/SecurityLogin.tsx', import.meta.url));
const auth = (request, changes = {}) => ({
  ...request, state: 'authenticated', code: 'fixture', message: '认证完成',
  target_ip: '11.22.33.44', device_id: request.mode === 'remote' ? request.device_id : null,
  session_id: request.role === 1 ? 'admin-session' : 'secure-session', challenge_id: null,
  username: request.role === 1 ? 'admin' : 'secure', lock_seconds: null, device_version: 'fixture',
  steps: loginState.LOGIN_STAGES.map(stage => ({ ...stage, state: 'success', message: '' })), ...changes,
});
const deferred = () => { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const environments = new WeakSet();
const bound = {
  state: 'saved', message: '已同步本角色的登录凭据', device_id: 'dsp-a',
  binding: '9007199254740993', revision: '9007199254740994.7',
};

// 执行真实页面处理器，只替换渲染、共享会话及设备边界；不连接真实设备。
async function fixture(t, options = {}) {
  if (!environments.has(t)) {
    environments.add(t);
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = { setInterval: options.setInterval ?? (() => 1), clearInterval() {} };
    globalThis.document = { addEventListener() {}, removeEventListener() {} };
    t.after(() => { globalThis.window = previousWindow; globalThis.document = previousDocument; });
  }
  const fixtureWindow = globalThis.window;
  const fixtureDocument = globalThis.document;
  const slots = [];
  const effects = new Map();
  let cursor = 0;
  let pendingEffects = [];
  const target = options.target ?? { mode: 'direct', connectionRevision: 0 };
  let retained = options.loggedOut ? null : auth({ request_id: 'retained', mode: target.mode, device_id: target.deviceId, role: options.role ?? 2 });
  const listeners = new Set();
  const calls = [];
  const api = {
    getVerticalSecurityLoginCapabilities: async () => ({ direct_available: true, remote_available: true, password_change_available: true }),
    getVerticalSecurityCertificateProfile: async () => ({ configured: true, source: 'builtin' }),
    getVerticalSecurityLoginLocks: async () => options.locks ?? [],
    logoutVerticalSecurity: async id => { calls.push(['logout', id]); await options.logout?.(id); },
    loginVerticalSecurityOneClick: async request => { calls.push(['login', request]); return options.login ? options.login(request) : auth(request); },
    loginVerticalSecurityManual: async ({ password, ...request }) => {
      calls.push(['manual', request]);
      return options.manual ? options.manual(request, password) : auth(request);
    },
    getVerticalSecurityCredentialStatus: async request => options.status ? options.status(request) : bound,
    resetVerticalSecurityCredentials: async request => {
      calls.push(['reset', request]);
      return options.reset ? options.reset(request) : { ...bound, state: 'missing', message: '已清除原绑定', binding: null };
    },
    changeVerticalSecurityPassword: async ({ challenge_id, new_password }) => {
      calls.push(['change', challenge_id]);
      return options.change ? options.change(new_password) : { changed: true };
    },
    cancelVerticalSecurityLogin: async id => { calls.push(['cancel', id]); },
    runVerticalSecurityAdmin: async request => {
      calls.push(['admin', request]);
      return options.reboot ? options.reboot(request) : { message: '重启命令已发送，等待设备恢复后核实。', status: 'reboot_requested' };
    },
  };
  const session = {
    getRetainedLogin: () => retained,
    checkRetainedLogin: async () => retained,
    subscribeRetainedLoginInvalidation: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    clearRetainedLogin: (id, invalidated = false) => {
      if (retained?.session_id !== id) return;
      retained = null;
      for (const listener of listeners) listener(id, invalidated);
    },
    retainLogin: value => { retained = value; },
  };
  const react = {
    useState(initial) { const id = cursor++; if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial; return [slots[id], value => { slots[id] = typeof value === 'function' ? value(slots[id]) : value; }]; },
    useRef(initial) { const id = cursor++; return slots[id] ??= { current: initial }; },
    useEffect(effect, deps) {
      const id = cursor++;
      if (!effects.has(id) || deps.some((value, index) => value !== effects.get(id).deps[index])) pendingEffects.push({ id, effect, deps });
    },
    useLayoutEffect(effect, deps) { react.useEffect(effect, deps); },
  };
  const element = (type, props) => ({ type, props: props ?? {} });
  const widgets = Object.fromEntries(['Alert', 'Badge', 'Button', 'Card', 'Input', 'Modal', 'Select', 'Space', 'Tag'].map(name => [name, name]));
  widgets.Form = Object.assign('Form', { Item: 'FormItem' });
  widgets.Input = Object.assign('Input', { Password: 'InputPassword' });
  widgets.Space = Object.assign('Space', { Compact: 'SpaceCompact' });
  widgets.Typography = { Text: 'TypographyText' };
  const loaded = new Module(filename);
  loaded.require = name => {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx: element, jsxs: element, Fragment: 'Fragment' };
    if (name === 'antd') return widgets;
    if (name === '@ant-design/icons') return { FileOutlined: 'FileIcon', LoginOutlined: 'LoginIcon', LogoutOutlined: 'LogoutIcon' };
    if (name === '../../adapters') return { api };
    if (name === './login-state') return loginState;
    if (name === './login-lockout') return lockState;
    if (name === './login-session') return session;
    if (name === './access-state') return { reportLoginConnectionFailure() {} };
    if (name === './SecurityOperator') return { default: 'SecurityOperator' };
    if (name === './SecurityAdmin') return { default: 'SecurityAdmin' };
    if (name === './SecurityActivation') return { default: 'SecurityActivation' };
    return require(name);
  };
  loaded._compile(ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
  let tree;
  let props = { ...target, accessBusy: false, onLockChange() {} };
  const render = changes => {
    props = { ...props, ...changes }; cursor = 0; pendingEffects = [];
    tree = loaded.exports.default(props);
    for (const item of pendingEffects) { effects.get(item.id)?.cleanup?.(); effects.set(item.id, { ...item, cleanup: item.effect() }); }
    return tree;
  };
  const walk = node => Array.isArray(node) ? node.flatMap(walk) : node && typeof node === 'object' ? [node, ...walk(node.props?.children), ...walk(node.props?.extra)] : [];
  const nodes = () => walk(tree);
  const find = type => nodes().find(node => node.type === type);
  const label = name => nodes().find(node => node.props['aria-label'] === name)?.props;
  const button = name => nodes().find(node => node.type === 'Button' && [node.props.children].flat().includes(name))?.props;
  const input = (name, value) => { label(name).onChange({ target: { value } }); render(); };
  const settle = async () => { await new Promise(setImmediate); render(); };
  t.after(() => {
    const previousWindow = globalThis.window;
    const previousDocument = globalThis.document;
    globalThis.window = fixtureWindow; globalThis.document = fixtureDocument;
    try { for (const effect of effects.values()) effect.cleanup?.(); }
    finally { globalThis.window = previousWindow; globalThis.document = previousDocument; }
  });
  render(); await settle();
  return { calls, render, nodes, find, settle, label, button, input, auth, session, retained: () => retained,
    unmount: () => { for (const effect of effects.values()) effect.cleanup?.(); effects.clear(); },
  };
}

const enterManual = (f, value = 'fixture-input') => {
  f.button('手动输入密码').onClick(); f.render();
  assert.equal(f.button('使用密码登录').disabled, true);
  f.input('纵密密码', value);
};

test('凭据状态暂不可用时仍默认一键登录，直连请求不带密码、设备号或自动切号标记', async t => {
  const f = await fixture(t, { loggedOut: true, status: () => { throw Error('fixture-only'); } });
  assert.equal(f.label('纵密密码'), undefined);
  assert.ok(f.nodes().some(node => node.props.role === 'status' && node.props.className === 'security-login-sync-warning'));
  assert.ok(!f.nodes().some(node => String(node.props.children).includes('fixture-only')));
  assert.equal(f.button('登录纵密').disabled, false);
  assert.equal(f.button('已更换纵密').disabled, true);
  f.button('登录纵密').onClick(); await f.settle();
  assert.deepEqual(f.calls.map(([name]) => name), ['login']);
  assert.deepEqual(Object.keys(f.calls[0][1]).sort(), ['connection_revision', 'mode', 'request_id', 'role']);
  assert.ok(f.retained());
});

test('本机已验证时 HTTP 待传和平台中断只提示，登录和工作台不等待同步，恢复后只刷新状态', async t => {
  for (const state of ['secure_channel_required', 'pending', 'unavailable', 'saved']) {
    const local = { ...bound, state, local_verified: true, sync_pending: true, direct_delivery: 'stored',
      binding: null, revision: null, message: '平台待同步，仍可一键登录。' };
    let status = local;
    let refresh;
    const f = await fixture(t, { loggedOut: true, status: () => status });
    const sync = () => f.nodes().find(node => node.props.role === 'status')?.props;
    assert.equal(sync().className, 'security-login-sync-warning');
    assert.equal(sync().children, local.message);
    assert.match(f.label('DSP 采集凭据').children, /已收到当前角色.*系统管理员.*安全操作员.*暂停后验证/);
    assert.doesNotMatch(f.label('DSP 采集凭据').children, /已收到两个角色|另一.*未.*(登录|送达)/);
    assert.ok(f.nodes().some(node => node.props.children === '本机可一键登录'));
    assert.equal(f.button('已更换纵密').disabled, true);
    assert.equal(f.button('登录纵密').disabled, false);
    window.setInterval = callback => { refresh = callback; return 1; };
    f.button('登录纵密').onClick(); await f.settle(); await f.settle();
    const session = f.retained();
    assert.ok(session);
    assert.equal(f.find('SecurityAdmin').props.disabled, false);
    assert.equal(sync().className, 'security-login-sync-warning');
    assert.equal(f.nodes().some(node => node.type === 'Alert' && node.props.type === 'error'), false);
    status = { ...local, direct_delivery: 'applied' };
    await refresh(); await f.settle();
    assert.equal(sync().children, local.message);
    assert.match(f.label('DSP 采集凭据').children, /已收到两个角色.*退出纵密登录.*维护保护.*下一轮定时采集/);
    assert.doesNotMatch(f.label('DSP 采集凭据').children, /已恢复|采集成功/);
    status = { ...bound, local_verified: true, sync_pending: false, direct_delivery: 'applied' };
    await refresh(); await f.settle();
    assert.equal(sync().children, bound.message);
    assert.match(f.label('DSP 采集凭据').children, /已收到两个角色/);
    assert.notEqual(sync().className, 'security-login-sync-warning');
    assert.equal(f.retained(), session);
    assert.equal(f.find('SecurityAdmin').props.disabled, false);
    assert.deepEqual(f.calls.map(([name]) => name), ['login']);
    assert.deepEqual(Object.keys(f.calls[0][1]).sort(), ['connection_revision', 'mode', 'request_id', 'role']);
    f.unmount();
  }
});

test('直连分别登录两个角色时不复用前一个角色的回执，退出仅显示下一轮采集指引', async t => {
  const receipts = new Map();
  const previous = deferred();
  let holdNext = false;
  const verified = request => {
    receipts.set(request.role, request.role === 1 ? 'stored' : 'applied');
    return auth(request);
  };
  const f = await fixture(t, { loggedOut: true, login: verified, manual: verified, status: ({ role }) => {
    if (holdNext) { holdNext = false; return previous.promise; }
    return { ...bound, state: 'pending', message: '平台待同步', sync_pending: true,
      local_verified: receipts.has(role), direct_delivery: receipts.get(role) };
  } });
  f.button('登录纵密').onClick(); await f.settle(); await f.settle();
  assert.match(f.label('DSP 采集凭据').children, /已收到当前角色/);
  f.button('退出纵密登录').onClick(); await f.settle();
  f.label('纵密登录角色').onChange(2); f.render(); await f.settle();
  assert.equal(f.label('DSP 采集凭据'), undefined);
  enterManual(f);
  f.button('使用密码登录').onClick(); await f.settle(); await f.settle();
  assert.equal(f.find('SecurityOperator').props.disabled, false);
  assert.match(f.label('DSP 采集凭据').children, /已收到两个角色.*退出纵密登录/);
  holdNext = true;
  f.button('刷新状态').onClick(); f.render(); await f.settle();
  assert.equal(holdNext, false);
  assert.equal(f.button('退出纵密登录').disabled, false);
  f.button('退出纵密登录').onClick(); await f.settle(); await f.settle();
  assert.equal(f.retained(), null);
  assert.match(f.label('DSP 采集凭据').children, /已收到两个角色.*模块运维.*配置备份.*下一轮定时采集/);
  previous.resolve({ ...bound, direct_delivery: 'unsupported' }); await f.settle();
  assert.match(f.label('DSP 采集凭据').children, /已收到两个角色/);
  assert.doesNotMatch(f.label('DSP 采集凭据').children, /退出纵密登录|已恢复|采集成功/);
  assert.deepEqual(f.calls.map(([name]) => name), ['login', 'logout', 'manual', 'logout']);
});

test('平台已同步时独立跟进直连交接，异常只提示，不触发装置操作或阻止登录', async t => {
  let delivery = 'waiting';
  let refresh;
  const f = await fixture(t, { loggedOut: true, status: () => ({ ...bound, direct_delivery: delivery }),
    setInterval: callback => { refresh = callback; return 1; } });
  assert.match(f.label('DSP 采集凭据').children, /等待.*SSH/);
  for (const [state, message] of [
    ['sending', /正在.*SSH/],
    ['pending', /尚未确认接收/],
    ['unavailable', /模块运维.*设备维护凭据.*当前 DSP.*已保存.*SSH.*信任/],
    ['unsupported', /不支持直连同步.*更新下位机/],
    ['paused', /暂停.*管理员/],
    ['stale', /核对.*设备.*凭据/],
  ]) {
    delivery = state;
    if (['sending', 'pending', 'unavailable'].includes(state)) await refresh();
    else { f.button('刷新状态').onClick(); f.render(); }
    await f.settle();
    const direct = f.label('DSP 采集凭据');
    assert.match(direct.children, message);
    assert.doesNotMatch(direct.children, /自动恢复|已收到两个角色/);
    assert.ok(f.nodes().some(node => node.props.role === 'status' && node.props.children === bound.message));
    assert.equal(f.button('登录纵密').disabled, false);
    assert.equal(f.button('手动输入密码').disabled, false);
    assert.equal(f.button('已更换纵密').disabled, false);
  }
  assert.deepEqual(f.calls, []);
});

test('平台远程模式和未识别的直连结果都不展示 DSP 交接提示', async t => {
  for (const [mode, direct_delivery] of [['remote', 'applied'], ['direct', null], ['direct', '__proto__'], ['direct', 'fixture-only']]) {
    const f = await fixture(t, { loggedOut: true, target: { mode, deviceId: 'dsp-a', connectionRevision: 1 },
      status: () => ({ ...bound, direct_delivery }) });
    assert.equal(f.label('DSP 采集凭据'), undefined);
    assert.ok(!f.nodes().some(node => String(node.props.children).includes('fixture-only')));
    assert.ok(f.nodes().some(node => node.props.role === 'status' && node.props.children === bound.message));
    f.unmount();
  }
});

test('上一次状态查询迟迟未返回时可一键登录，旧状态不能覆盖当前会话', async t => {
  const pending = deferred();
  let first = true;
  const f = await fixture(t, { loggedOut: true, status: () => {
    if (!first) return bound;
    first = false;
    return pending.promise;
  } });
  assert.equal(f.button('登录纵密').disabled, false);
  f.button('登录纵密').onClick(); await f.settle(); await f.settle();
  assert.ok(f.find('SecurityAdmin'));
  pending.resolve({ ...bound, state: 'pending', message: '旧会话待传', sync_pending: true, direct_delivery: 'applied' });
  await f.settle();
  assert.equal(f.label('DSP 采集凭据'), undefined);
  assert.ok(f.nodes().some(node => node.props.role === 'status' && node.props.children === bound.message));
  assert.deepEqual(f.calls.map(([name]) => name), ['login']);
});

test('本机凭据准备失败与纵密实际拒绝分开显示，不自动重试', async t => {
  for (const code of ['credential_unavailable', 'credential_changed', 'credentials_rejected']) {
    const rejected = code === 'credentials_rejected';
    const f = await fixture(t, { loggedOut: true, login: request => auth(request, {
      state: 'failed', code, session_id: null, message: '测试反馈',
      steps: loginState.LOGIN_STAGES.map(stage => ({ ...stage, message: '测试反馈',
        state: stage.id === 'authenticate' ? 'failed'
          : stage.id === 'initialize' || code === 'credential_unavailable' ? 'pending' : 'success' })),
    }) });
    f.button('登录纵密').onClick(); await f.settle();
    const feedback = f.find('Alert').props;
    assert.equal(feedback.type, rejected ? 'error' : 'warning');
    assert.equal(feedback.title, rejected ? '纵密尚未登录' : '凭据核对未通过，未向纵密发送密码');
    assert.equal(f.nodes().some(node => node.type === 'Badge' && node.props.status === 'error'), rejected);
    assert.equal(f.nodes().some(node => node.type === 'span' && node.props.children === '未执行'), !rejected);
    assert.equal(f.retained(), null);
    assert.deepEqual(f.calls.map(([name]) => name), ['login']);
    f.unmount();
  }
});

test('装置账号锁定时本机已验证提示不覆盖锁定等待', async t => {
  const f = await fixture(t, {
    loggedOut: true, status: () => ({ ...bound, local_verified: true, sync_pending: true, direct_delivery: 'stored' }),
    locks: [{ mode: 'direct', device_id: null, username: 'admin', lock_seconds: 90 }],
  });
  assert.equal(f.nodes().some(node => node.props.children === '本机可一键登录'), false);
  assert.equal(f.label('DSP 采集凭据'), undefined);
  assert.equal(f.button('登录纵密').disabled, true);
  f.button('登录纵密').onClick(); await f.settle();
  assert.deepEqual(f.calls, []);
});

test('手动登录仅提交一次，输入随角色、收起、提交和失败清空，错误不回显输入', async t => {
  const pending = deferred();
  let received = false;
  const f = await fixture(t, { loggedOut: true, manual: (_request, value) => { received = value === 'fixture-input'; return pending.promise; } });
  enterManual(f);
  f.label('纵密登录角色').onChange(2); f.render();
  assert.equal(f.label('纵密密码').value, '');
  f.input('纵密密码', 'fixture-input');
  f.button('返回一键登录').onClick(); f.render();
  assert.equal(f.label('纵密密码'), undefined);
  enterManual(f);
  const submit = f.button('使用密码登录').onClick;
  submit(); submit(); f.render();
  assert.equal(received, true);
  assert.equal(f.label('纵密密码').value, '');
  assert.equal(f.calls[0][1].role, 2);
  assert.deepEqual(Object.keys(f.calls[0][1]).sort(), ['connection_revision', 'mode', 'request_id', 'role']);
  pending.reject(Error('fixture-input')); await f.settle();
  assert.equal(f.nodes().some(node => String(node.props.title).includes('fixture-input')), false);
  assert.equal(f.button('使用密码登录').disabled, true);
  assert.equal(f.retained(), null);
  assert.deepEqual(f.calls.map(([name]) => name), ['manual']);
});

test('手动登录绑定远程目标与连接版本，完整登录后才进入工作台，同步期间只刷新状态', async t => {
  let refresh;
  let synced = false;
  const queries = [];
  const target = { mode: 'remote', deviceId: 'dsp-a', connectionRevision: 7 };
  const f = await fixture(t, { loggedOut: true, target, status: request => {
    queries.push(request);
    return synced ? bound : { ...bound, state: 'pending', message: '等待同步' };
  } });
  window.setInterval = callback => { refresh = callback; return 1; };
  enterManual(f);
  f.button('使用密码登录').onClick(); await f.settle(); await f.settle();
  assert.ok(f.find('SecurityAdmin'));
  assert.equal('password' in f.retained(), false);
  assert.equal(f.button('已更换纵密'), undefined);
  assert.equal(f.calls[0][1].device_id, target.deviceId);
  assert.equal(f.calls[0][1].connection_revision, target.connectionRevision);
  assert.ok(queries.length >= 2);
  synced = true; await refresh(); await f.settle();
  assert.ok(f.nodes().some(node => node.props.children === bound.message));
  for (const query of queries) assert.deepEqual(query, { mode: 'remote', device_id: 'dsp-a', connection_revision: 7, role: 1 });
  assert.deepEqual(f.calls.map(([name]) => name), ['manual']);
  f.button('退出纵密登录').onClick(); await f.settle();
  assert.ok(f.button('登录纵密'));
  assert.equal(f.label('纵密密码'), undefined);
});

test('手动登录成功但无法核实平台版本时仍能操作，单独提示未记住本次密码', async t => {
  const notice = '本次未记住密码，原记录保留。';
  const f = await fixture(t, {
    loggedOut: true, manual: request => auth(request, { credential_notice: notice }),
  });
  enterManual(f);
  f.button('使用密码登录').onClick(); await f.settle();
  assert.ok(f.find('SecurityAdmin'));
  assert.ok(f.nodes().some(node => node.props.title === notice && node.props.type === 'warning'));
  assert.equal('password' in f.retained(), false);
  assert.deepEqual(f.calls.map(([name]) => name), ['manual']);
});

test('手动登录遇到锁定、初始化不完整或取消后迟到的结果，均不保留会话、不自动重试', async t => {
  for (const outcome of ['locked', 'incomplete', 'cancelled']) {
    const pending = deferred();
    const f = await fixture(t, { loggedOut: true, manual: () => pending.promise });
    enterManual(f); f.button('使用密码登录').onClick(); f.render();
    if (outcome === 'cancelled') { f.button('取消登录').onClick(); await f.settle(); }
    pending.resolve(auth(f.calls[0][1], outcome === 'locked'
      ? { state: 'failed', code: 'account_locked', session_id: null, lock_seconds: 60 }
      : outcome === 'incomplete' ? { steps: [] } : {}));
    await f.settle();
    assert.equal(f.retained(), null);
    assert.equal(f.label('纵密密码').value, '');
    assert.deepEqual(f.calls.map(([name]) => name), outcome === 'locked' ? ['manual'] : outcome === 'cancelled' ? ['manual', 'cancel', 'logout'] : ['manual', 'logout']);
    if (outcome === 'locked') {
      f.input('纵密密码', 'fixture-input');
      assert.equal(f.button('使用密码登录').disabled, true);
      f.button('返回一键登录').onClick(); f.render();
      assert.equal(f.button('登录纵密').disabled, true);
    }
    f.unmount();
  }
});

const changeRequired = (request, code) => auth(request, {
  state: 'password_change_required', code, session_id: null, challenge_id: 'change-fixture',
  steps: loginState.LOGIN_STAGES.map(stage => ({ ...stage, state: stage.id === 'initialize' ? 'pending' : 'success' })),
});

test('一键复用的密码过期时保留本次挑战，人工确认改密后切换手动输入且不自动登录', async t => {
  const f = await fixture(t, { loggedOut: true, login: request => changeRequired(request, 'password_expired') });
  f.button('登录纵密').onClick(); await f.settle();
  assert.equal(f.find('Modal').props.okText, '确认修改密码');
  assert.equal(f.retained(), null);
  f.input('纵密新密码', 'Fixture-1');
  f.input('确认纵密新密码', 'Fixture-1');
  f.find('Modal').props.onOk(); await f.settle();
  assert.deepEqual(f.calls.map(([name]) => name), ['login', 'change']);
  assert.equal(f.label('纵密密码').value, '');
  assert.equal(f.retained(), null);
  f.unmount();
});

test('手动初始或过期密码须二次确认，修改后由用户重新输入登录，不自动复用旧输入', async t => {
  for (const code of ['default_password', 'password_expired']) {
    const f = await fixture(t, { loggedOut: true, manual: request => changeRequired(request, code) });
    enterManual(f); f.button('使用密码登录').onClick(); await f.settle();
    assert.equal(f.find('Modal').props.okText, '确认修改密码');
    assert.equal(f.label('纵密密码').value, '');
    assert.equal(f.retained(), null);
    f.input('纵密新密码', 'Fixture-1');
    f.input('确认纵密新密码', 'Fixture-2');
    f.find('Modal').props.onOk(); f.render();
    assert.deepEqual(f.calls.map(([name]) => name), ['manual']);
    f.input('纵密新密码', 'Fixture-1');
    f.input('确认纵密新密码', 'Fixture-1');
    const confirm = f.find('Modal').props.onOk;
    confirm(); confirm(); await f.settle();
    assert.deepEqual(f.calls.slice(1), [['change', 'change-fixture']]);
    assert.equal(f.find('Modal'), undefined);
    assert.equal(f.label('纵密密码').value, '');
    assert.ok(f.nodes().some(node => String(node.props.title).includes('新密码重新登录')));
    f.unmount();
  }
});

test('手动改密取消或切换连接时仅关闭挑战，激活成功也必须重新登录', async t => {
  for (const outcome of ['cancel', 'switch', 'activate']) {
    const f = await fixture(t, { loggedOut: true, manual: request => outcome !== 'activate' ? changeRequired(request, 'password_expired') : auth(request, {
      state: 'activation_required', code: 'license_required', session_id: null, challenge_id: 'license-fixture',
      activation_serial: 'fixture', username: null, role: null,
      steps: loginState.LOGIN_STAGES.map(stage => ({ ...stage, state: ['connect', 'tls'].includes(stage.id) ? 'success' : 'pending' })),
    }) });
    enterManual(f); f.button('使用密码登录').onClick(); await f.settle();
    if (outcome === 'activate') f.find('SecurityActivation').props.onActivated();
    else {
      f.input('纵密新密码', 'Fixture-1');
      if (outcome === 'cancel') f.find('Modal').props.onCancel();
      else f.render({ connectionRevision: 2 });
    }
    await f.settle();
    assert.equal(f.find('Modal'), undefined);
    assert.equal(f.find('SecurityActivation'), undefined);
    assert.equal(f.retained(), null);
    assert.deepEqual(f.calls.slice(1), outcome === 'activate' ? [] : [['cancel', 'change-fixture']]);
    f.unmount();
  }
});

test('改密结果不明时清空输入和临时连接，不展示异常原文或再次提交密码', async t => {
  const f = await fixture(t, {
    loggedOut: true, manual: request => changeRequired(request, 'default_password'),
    change: () => { throw Error('fixture-transport-detail'); },
  });
  enterManual(f); f.button('使用密码登录').onClick(); await f.settle();
  f.input('纵密新密码', 'Fixture-1'); f.input('确认纵密新密码', 'Fixture-1');
  f.find('Modal').props.onOk(); await f.settle();
  assert.equal(f.find('Modal'), undefined);
  assert.equal(f.label('纵密密码').value, '');
  assert.equal(f.retained(), null);
  assert.deepEqual(f.calls.map(([name]) => name), ['manual', 'change', 'cancel']);
  assert.ok(f.nodes().some(node => String(node.props.title).includes('未确认改密结果')));
  assert.equal(f.nodes().some(node => String(node.props.title).includes('fixture-transport-detail')), false);
});

test('清除原绑定须明确确认，沿用已核对的目标、绑定与版本，不能重复提交', async t => {
  const f = await fixture(t, { loggedOut: true });
  enterManual(f);
  f.button('已更换纵密').onClick(); f.render();
  assert.equal(f.label('纵密密码').value, '');
  assert.equal(f.button('使用密码登录').disabled, true);
  f.find('Modal').props.onCancel(); f.render();
  assert.deepEqual(f.calls, []);
  f.button('已更换纵密').onClick(); f.render();
  const dialog = f.find('Modal').props;
  assert.equal(dialog.okText, '清除原绑定');
  dialog.onOk(); dialog.onOk(); await f.settle();
  assert.deepEqual(f.calls, [['reset', { mode: 'direct', connection_revision: 0, role: 1,
    binding: bound.binding, revision: bound.revision, expected_device_id: bound.device_id }]]);
  assert.equal(f.find('Modal'), undefined);
});

test('无可信目标或绑定时不可清除，角色与连接切换后拒绝迟到查询和旧确认', async t => {
  for (const invalid of [
    { binding: null }, { revision: '' }, { device_id: 'dsp-b' }, { state: 'unavailable' },
    { state: 'pending' }, { state: 'unbound' }, { state: 'secure_channel_required' }, { state: 'unknown' },
  ]) {
    const f = await fixture(t, { loggedOut: true, target: { mode: 'remote', deviceId: 'dsp-a', connectionRevision: 1 }, status: () => ({ ...bound, ...invalid }) });
    assert.equal(f.button('已更换纵密').disabled, true);
    f.unmount();
  }
  const pending = deferred();
  const f = await fixture(t, { loggedOut: true, status: request => request.role === 1 ? pending.promise : bound });
  f.label('纵密登录角色').onChange(2); f.render(); await f.settle();
  pending.resolve({ ...bound, binding: null }); await f.settle();
  assert.equal(f.button('已更换纵密').disabled, false);
  f.button('已更换纵密').onClick(); f.render();
  const confirm = f.find('Modal').props.onOk;
  f.render({ connectionRevision: 2 }); await f.settle(); confirm();
  assert.equal(f.find('Modal'), undefined);
  assert.deepEqual(f.calls, []);
});

test('四页完成回调前不切号；完成后依次退出操作员、认证管理员、发送一次重启并清理会话', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.calls, []);
  const complete = f.find('SecurityOperator').props.onAutoConfigured;
  await Promise.all([complete(), complete()]);
  f.render();
  assert.deepEqual(f.calls.map(call => call[0]), ['logout', 'login', 'admin', 'logout']);
  assert.equal(f.calls[0][1], 'secure-session');
  assert.equal(f.calls[1][1].role, 1);
  assert.equal(f.calls[1][1].restart_after_login, true);
  assert.deepEqual(f.calls[2][1], { session_id: 'admin-session', action: 'reboot_device' });
  assert.equal(f.retained(), null);
  assert.equal(f.find('SecurityAdmin'), undefined);
  assert.ok(f.nodes().some(node => node.props.title === '重启命令已发送，等待设备恢复后核实。'));
});

test('远程工作台使用登录目标生成配置，完成后认证同一目标的管理员', async t => {
  const target = { mode: 'remote', deviceId: 'dsp-a', deviceLabel: '远程 DSP A', connectionRevision: 27 };
  const f = await fixture(t, { target });
  const operator = f.find('SecurityOperator').props;
  for (const key of Object.keys(target)) assert.equal(operator[key], target[key]);
  assert.deepEqual(f.calls, []);
  await operator.onAutoConfigured();
  assert.deepEqual(f.calls.map(call => call[0]), ['logout', 'login', 'admin', 'logout']);
  const request = f.calls[1][1];
  assert.equal(request.mode, target.mode);
  assert.equal(request.device_id, target.deviceId);
  assert.equal(request.connection_revision, target.connectionRevision);
  assert.equal(request.role, 1);
  assert.deepEqual(f.calls[2][1], { session_id: 'admin-session', action: 'reboot_device' });
});

test('退出操作员失败保留原身份，不登录管理员或发送重启', async t => {
  const f = await fixture(t, { logout: () => { throw new Error('退出被拒绝'); } });
  await f.find('SecurityOperator').props.onAutoConfigured(); f.render();
  assert.deepEqual(f.calls, [['logout', 'secure-session']]);
  assert.equal(f.retained().session_id, 'secure-session');
  assert.ok(f.nodes().some(node => node.props.title === '退出被拒绝'));
});

test('管理员已有锁定等待时不尝试认证，不发送重启', async t => {
  const f = await fixture(t, { locks: [{ mode: 'direct', device_id: null, username: 'admin', lock_seconds: 90 }] });
  await f.find('SecurityOperator').props.onAutoConfigured(); f.render();
  assert.deepEqual(f.calls, [['logout', 'secure-session']]);
  assert.ok(f.nodes().some(node => String(node.props.title).includes('管理员账号仍在锁定')));
});

test('管理员身份、目标或初始化不匹配均不重启，拒绝带出错误会话', async t => {
  for (const changes of [{ role: 2, username: 'secure' }, { target_ip: '192.0.2.9' }, { steps: [] }]) {
    const f = await fixture(t, { login: request => auth(request, changes) });
    await f.find('SecurityOperator').props.onAutoConfigured(); f.render();
    assert.equal(f.calls.some(call => call[0] === 'admin'), false);
    assert.equal(f.retained(), null);
    assert.ok(f.calls.some(call => call[0] === 'logout' && call[1] === 'admin-session'));
    f.unmount();
  }
});

test('管理员认证失败、未知应答或锁定应答均不重启且不自动重试', async t => {
  for (const changes of [
    { state: 'failed', code: 'credentials_rejected', session_id: null },
    { state: 'unverified_response', session_id: null },
    { state: 'failed', code: 'account_locked', lock_seconds: 60, session_id: null },
  ]) {
    const f = await fixture(t, { login: request => auth(request, changes) });
    await f.find('SecurityOperator').props.onAutoConfigured(); await f.settle();
    assert.equal(f.calls.filter(call => call[0] === 'login').length, 1);
    assert.equal(f.calls.some(call => call[0] === 'admin'), false);
    f.unmount();
  }
});

test('切号认证中取消登录，迟到管理员认证仅清理不发送重启', async t => {
  const pending = deferred(); let request;
  const f = await fixture(t, { login: value => { request = value; return pending.promise; } });
  const operation = f.find('SecurityOperator').props.onAutoConfigured();
  await f.settle();
  const cancel = f.nodes().find(node => node.type === 'Button' && node.props.children === '取消登录');
  assert.ok(cancel);
  await cancel.props.onClick();
  pending.resolve(auth(request)); await operation; await f.settle();
  assert.equal(f.calls.filter(call => call[0] === 'cancel').length, 1);
  assert.equal(f.calls.some(call => call[0] === 'admin'), false);
  assert.ok(f.calls.some(call => call[0] === 'logout' && call[1] === 'admin-session'));
});

test('管理员认证网络异常停止重启，不自动重试认证', async t => {
  const f = await fixture(t, { login: () => { throw new Error('认证连接异常'); } });
  await f.find('SecurityOperator').props.onAutoConfigured(); await f.settle();
  assert.equal(f.calls.filter(call => call[0] === 'login').length, 1);
  assert.equal(f.calls.some(call => call[0] === 'admin'), false);
  assert.ok(f.nodes().some(node => String(node.props.title).includes('管理员登录失败')));
});

test('管理员认证完成并发送重启后不再提供取消登录，等待期间禁止重复回调', async t => {
  const pending = deferred();
  const f = await fixture(t, { reboot: () => pending.promise });
  const complete = f.find('SecurityOperator').props.onAutoConfigured;
  const operation = complete(); await f.settle();
  assert.equal(f.calls.filter(call => call[0] === 'admin').length, 1);
  assert.equal(f.nodes().some(node => node.type === 'Button' && node.props.children === '取消登录'), false);
  await complete();
  assert.equal(f.calls.filter(call => call[0] === 'admin').length, 1);
  pending.resolve({ message: '命令已发送，恢复后核实。', status: 'reboot_requested' });
  await operation;
});

test('切号等待退出时卸载页面，不启动管理员认证', async t => {
  const pending = deferred();
  const f = await fixture(t, { logout: id => id === 'secure-session' ? pending.promise : undefined });
  const operation = f.find('SecurityOperator').props.onAutoConfigured();
  f.unmount(); pending.resolve(); await operation;
  assert.deepEqual(f.calls, [['logout', 'secure-session']]);
});

test('管理员手动重启处理器防重复，失败后清理会话且不自动重试', async t => {
  const pending = deferred();
  const f = await fixture(t, { role: 1, reboot: () => pending.promise });
  const restart = f.find('SecurityAdmin').props.onRebootDevice;
  const operation = restart(); await restart();
  assert.deepEqual(f.calls, [['admin', { session_id: 'admin-session', action: 'reboot_device' }]]);
  pending.reject(new Error('发送结果未确认')); await operation; await f.settle();
  assert.equal(f.calls.filter(call => call[0] === 'admin').length, 1);
  assert.equal(f.retained(), null);
  assert.ok(f.nodes().some(node => node.props.title === '发送结果未确认'));
});
