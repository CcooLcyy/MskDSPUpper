import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import * as moduleOpsConnection from '../../src/utils/module-ops-connection.ts';
import * as execution from '../../src/utils/vertical-security-execution.ts';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const filename = fileURLToPath(new URL('../../src/pages/SecurityConfig/index.tsx', import.meta.url));
const steps = ['precheck', 'forwarding', 'local_security', 'ppp_policy', 'local_rtu', 'ppp0_wait', 'remote_security_route', 'dnat', 'snat', 'conntrack', 'save_config'];
const businessAddresses = { localRtuAddress: '30.19.80.177', localSecurityAddress: '30.19.80.189', localGatewayAddress: '30.19.80.190', remoteRtuAddress: '30.19.0.1', remoteSecurityAddress: '30.19.0.250', remoteGatewayAddress: '30.19.0.254' };
const scriptAddresses = { ...businessAddresses, device: 'MskDSP' };
const deploymentResult = { success: true, service_name: 'fixture.service', remote_path: '/usr/local/libexec/mskdsp-vertical-security', exit_code: 0 };
const snapshot = changes => ({ service_name: 'fixture.service', active_state: 'active', sub_state: 'running', result: 'success', exit_code: 0, restart_count: 0,
  steps: steps.map(step_id => ({ step_id, name: step_id, state: step_id === 'ppp0_wait' ? 'waiting' : 'success', updated_at: 100, message: '' })), ...changes });
const tick = () => new Promise(setImmediate);
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

const directConnection = (managerAddr = '192.0.2.20:17000') => ({
  target: { mode: 'direct', manager_addr: managerAddr },
  profile: { ssh_account: 'operator@192.0.2.20:10022', auth_method: 'password', reuse_ssh_password_for_sudo: true },
  request: { upload_account: 'operator@192.0.2.20:10022', auth: { method: 'password', password: 'fixture-ssh' }, sudo_password: 'fixture-ssh' },
});

const platformConnection = (deviceId, name, changes = {}) => {
  const remoteTarget = { device_id: deviceId, endpoint: 'https://platform.fixture.example' };
  return {
    target: { mode: 'remote', ...remoteTarget },
    profile: { ssh_account: 'operator', auth_method: 'password', reuse_ssh_password_for_sudo: false },
    request: {
      upload_account: 'operator@remote:22', auth: { method: 'password', password: 'fixture-platform-ssh' },
      sudo_password: 'fixture-platform-sudo', remote_target: remoteTarget,
    },
    devices: [{ device_id: deviceId, display_name: name, online: true, allow_ssh: true, services: ['ssh'], ...changes }],
  };
};

// 执行真实配置页处理器，替换设备、Form 和定时器。
async function fixture(t, options = {}) {
  const oldStorage = globalThis.localStorage;
  const data = new Map();
  const writes = [];
  globalThis.localStorage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { writes.push([key, value]); data.set(key, value); },
    removeItem: key => { data.delete(key); },
  };
  let moduleOps = options.moduleOps ?? directConnection();
  const calls = [];
  const notices = [];
  const timers = new Map();
  let timerId = 0;
  const slots = [];
  const effects = new Map();
  let pendingEffects = [];
  let cursor = 0;
  let tree;
  const fields = {};
  const form = {
    setFieldsValue: values => Object.assign(fields, values),
    resetFields: () => { for (const key of Object.keys(fields)) delete fields[key]; },
    validateFields: async keys => {
      calls.push(['validate', keys]);
      return Object.fromEntries(keys.map(key => [key, fields[key]]));
    },
  };
  const messages = Object.fromEntries(['info', 'success', 'warning', 'error'].map(kind => [kind, value => notices.push([kind, value])]));
  const api = {
    getVerticalSecurityStatus: async request => { calls.push(['status', request]); return options.status ? options.status(request) : snapshot(); },
  };
  const react = {
    useState(initial) { const id = cursor++; if (!(id in slots)) slots[id] = typeof initial === 'function' ? initial() : initial; return [slots[id], value => { slots[id] = typeof value === 'function' ? value(slots[id]) : value; }]; },
    useSyncExternalStore(_subscribe, getSnapshot) { cursor++; return getSnapshot(); },
    useRef(initial) { const id = cursor++; return slots[id] ??= { current: initial }; },
    useMemo(callback, deps) { const id = cursor++; if (!slots[id] || deps.some((value, index) => value !== slots[id].deps[index])) slots[id] = { deps, value: callback() }; return slots[id].value; },
    useEffect(effect, deps) { const id = cursor++; if (!effects.has(id) || deps.some((value, index) => value !== effects.get(id).deps[index])) pendingEffects.push({ id, deps, effect }); },
  };
  react.default = react;
  const element = (type, props) => ({ type, props: props ?? {} });
  const Form = Object.assign(function Form() {}, { Item: 'FormItem', useForm: () => [form] });
  const widgets = Object.fromEntries(['Alert', 'Button', 'Card', 'Input', 'Modal', 'Segmented', 'Select', 'Space', 'Switch', 'Tag'].map(name => [name, name]));
  Object.assign(widgets, { Form, message: { useMessage: () => [messages, null] } });
  const loaded = new Module(filename);
  loaded.require = name => {
    if (name === '__test_timers') return { setTimeout: callback => { const id = ++timerId; timers.set(id, callback); return id; }, clearTimeout: id => timers.delete(id) };
    if (name === '@tauri-apps/api/core') return { invoke: async (command, args) => {
      if (command === 'read_module_ops_vertical_security_network') {
        calls.push(['read', args.target]);
        assert.deepEqual(args, { target: moduleOps.target });
        return options.read ? options.read(args.target) : { state: 'missing' };
      }
      calls.push(['ipc', command]);
      if (command === 'remote_list_devices') return options.devices ? options.devices() : moduleOps.devices;
      throw new Error('未预期的模块运维命令 ' + command);
    } };
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx: element, jsxs: element, Fragment: 'Fragment' };
    if (name === 'react-router-dom') return { Link: 'Link' };
    if (name === 'antd') return widgets;
    if (name === '@ant-design/icons') return Object.fromEntries(['CheckCircleFilled', 'ClockCircleOutlined', 'CloseCircleFilled', 'FileTextOutlined', 'LoadingOutlined', 'MinusCircleOutlined', 'PlayCircleOutlined'].map(key => [key, key]));
    if (name === '../../adapters') return { api };
    if (name === '../../auth/platform-auth-api') return { isPlatformDesktop: () => options.desktop !== false };
    if (name === '../../utils/module-ops-connection') return moduleOpsConnection;
    if (name === '../../utils/module-ops-maintenance') return {
      getModuleOpsMaintenance: async () => {
        calls.push(['summary']);
        return { target: moduleOps.target, profile: moduleOps.profile };
      },
      resolveModuleOpsMaintenance: async target => {
        calls.push(['resolve', target]);
        assert.deepEqual(target, moduleOps.target);
        return options.resolve ? options.resolve(target) : moduleOps.request;
      },
    };
    if (name === '../../utils/vertical-security-execution') return execution;
    if (name === '../../utils/vertical-security-script') return {
      isValidIpv4Address: value => typeof value === 'string' && value.split('.').length === 4,
      buildVerticalSecurityScript: values => { calls.push(['preview', values]); return '# fixture script'; },
      deployVerticalSecurityScript: async (...args) => {
        calls.push(['deploy', ...args]);
        return typeof options.deploy === 'function' ? options.deploy(...args) : options.deploy ?? deploymentResult;
      },
    };
    if (name.endsWith('.css')) return {};
    return require(name);
  };
  loaded._compile('const {setTimeout, clearTimeout} = require("__test_timers");\n' + ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
  const walk = node => Array.isArray(node) ? node.flatMap(walk) : node && typeof node === 'object' ? [node, ...walk(node.props?.children)] : [];
  const nodes = () => walk(tree);
  const formNode = () => nodes().find(node => node.type === Form);
  const render = () => {
    cursor = 0; pendingEffects = []; tree = loaded.exports.default();
    for (const effect of pendingEffects) { effects.get(effect.id)?.cleanup?.(); effects.set(effect.id, { ...effect, cleanup: effect.effect() }); }
  };
  const settle = async () => { await tick(); render(); await tick(); render(); };
  const unmount = () => { for (const effect of effects.values()) effect.cleanup?.(); effects.clear(); };
  t.after(() => { unmount(); globalThis.localStorage = oldStorage; });
  render(); await settle();
  const submit = () => {
    Object.assign(fields, businessAddresses);
    return formNode().props.onFinish({ ...fields });
  };
  return { calls, notices, writes, timers, nodes, fields, settle, submit, unmount,
    apply: async () => { await submit(); await settle(); },
    edit: async values => {
      Object.assign(fields, values);
      formNode().props.onValuesChange(values, { ...fields });
      await settle();
    },
    reset: async () => {
      nodes().find(node => node.type === 'Button' && node.props.children === '重置').props.onClick();
      await settle();
    },
    preview: async (values = businessAddresses) => {
      Object.assign(fields, values);
      await nodes().find(node => node.type === 'Button' && node.props.children === '配置预览').props.onClick();
      await settle();
    },
    submitButton: () => nodes().find(node => node.type === 'Button' && node.props.htmlType === 'submit'),
    changeModuleConnection: async next => {
      await moduleOpsConnection.changeModuleOpsConnection(async () => { moduleOps = next; });
      await settle();
    },
    poll: async () => { const entry = timers.entries().next().value; assert.ok(entry, '应保留后续状态查询'); timers.delete(entry[0]); await entry[1](); await settle(); },
  };
}

test('直连部署复用模块运维凭据，PPP 等待和轮询期间不写本地缓存', async t => {
  const moduleOps = directConnection();
  const f = await fixture(t, { moduleOps });
  assert.ok(f.nodes().some(node => node.props.children === '直连 DSP · 192.0.2.20:17000'));
  assert.deepEqual(f.nodes().filter(node => node.type === 'FormItem').map(node => node.props.name), Object.keys(businessAddresses));
  assert.equal(f.submitButton().props.disabled, false);
  assert.deepEqual(f.calls, [['summary'], ['read', moduleOps.target]]);

  await f.apply();
  assert.deepEqual(f.calls, [
    ['summary'],
    ['read', moduleOps.target],
    ['resolve', moduleOps.target],
    ['deploy', scriptAddresses, {
      uploadAccount: moduleOps.request.upload_account, auth: moduleOps.request.auth,
      sudoPassword: moduleOps.request.sudo_password, installDir: '', managerAddr: moduleOps.target.manager_addr,
    }],
    ['status', moduleOps.request],
  ]);
  assert.ok(f.nodes().some(node => node.props.message === '脚本已部署，等待 PPP 地址'));
  assert.equal(f.nodes().some(node => node.props.message === 'DSP 网络配置全部执行完成'), false);
  await f.poll();
  assert.deepEqual(f.calls.at(-1), ['status', moduleOps.request]);
  assert.deepEqual(f.writes, []);
  assert.equal(f.notices.some(([kind, text]) => kind === 'success' && text === '纵密配置全部步骤执行完成'), false);
});

test('缺少维护凭据时提示前往模块运维，仍可仅用业务地址预览脚本', async t => {
  const f = await fixture(t, { moduleOps: { ...directConnection(), profile: null } });
  const alert = f.nodes().find(node => node.props.message === '当前 DSP 尚未配置设备维护凭据');
  assert.equal(alert?.props.action.type, 'Link');
  assert.deepEqual(alert.props.action.props, { to: '/module-ops', children: '前往模块运维' });
  assert.equal(f.submitButton().props.disabled, true);

  await f.preview();
  assert.ok(f.nodes().some(node => node.type === 'Modal' && node.props.open));
  assert.ok(f.nodes().some(node => node.type === 'pre' && node.props.children === '# fixture script'));
  await f.apply();
  assert.deepEqual(f.calls, [['summary'], ['validate', Object.keys(businessAddresses)], ['preview', scriptAddresses]]);
  assert.ok(f.notices.some(([kind, text]) => kind === 'error' && text.includes('配置当前 DSP 的设备维护凭据')));
});

test('浏览器中可预览脚本，应用禁用且不读取运维凭据', async t => {
  const f = await fixture(t, { desktop: false });
  assert.equal(f.submitButton().props.disabled, true);
  await f.preview();
  assert.ok(f.nodes().some(node => node.type === 'Modal' && node.props.open));
  assert.deepEqual(f.calls, [['validate', Object.keys(businessAddresses)], ['preview', scriptAddresses]]);
});

test('读取已保存的六个地址并回填，可直接预览且没有自动部署', async t => {
  const moduleOps = directConnection();
  const f = await fixture(t, { moduleOps, read: () => ({ state: 'configured', addresses: scriptAddresses }) });

  assert.ok(f.nodes().some(node => node.props.message === '已读取 DSP 业务地址'));
  assert.deepEqual(f.fields, businessAddresses);
  assert.deepEqual(f.calls, [['summary'], ['read', moduleOps.target]]);
  assert.deepEqual(f.writes, []);
  assert.equal(f.timers.size, 0);

  await f.preview({});
  assert.deepEqual(f.calls.slice(2), [['validate', Object.keys(businessAddresses)], ['preview', scriptAddresses]]);
});

for (const [action, expectedAddresses] of [
  ['编辑', { localRtuAddress: '192.0.2.99' }],
  ['重置', {}],
]) {
  test('回读期间手动' + action + '地址，迟到的结果不修改当前输入', async t => {
    const pending = deferred();
    const f = await fixture(t, { read: () => pending.promise });
    assert.ok(f.nodes().some(node => node.props.message === '正在读取 DSP 已保存的业务地址'));

    if (action === '编辑') await f.edit(expectedAddresses);
    else await f.reset();

    pending.resolve({ state: 'configured', addresses: scriptAddresses });
    await f.settle();
    assert.ok(f.nodes().some(node => node.props.message === '已读取 DSP 业务地址，保留当前编辑内容'));
    assert.deepEqual(f.fields, expectedAddresses);
    assert.deepEqual(f.calls.map(([kind]) => kind), ['summary', 'read']);
  });
}

test('切换目标后清除旧目标输入，并忽略旧目标迟到的回读结果', async t => {
  const oldRead = deferred();
  const nextRead = deferred();
  const original = directConnection();
  const next = directConnection('192.0.2.30:17000');
  const nextAddresses = { ...businessAddresses, remoteRtuAddress: '192.0.2.101' };
  const f = await fixture(t, {
    moduleOps: original,
    read: target => target.manager_addr === original.target.manager_addr ? oldRead.promise : nextRead.promise,
  });

  await f.edit({ localRtuAddress: '192.0.2.99' });
  await f.changeModuleConnection(next);
  assert.deepEqual(f.fields, {});
  assert.ok(f.nodes().some(node => node.props.message === '正在读取 DSP 已保存的业务地址'));
  assert.deepEqual(f.calls, [['summary'], ['read', original.target], ['summary'], ['read', next.target]]);

  nextRead.resolve({ state: 'configured', addresses: { ...nextAddresses, device: 'MskDSP' } });
  await f.settle();
  assert.deepEqual(f.fields, nextAddresses);

  oldRead.resolve({ state: 'configured', addresses: scriptAddresses });
  await f.settle();
  assert.deepEqual(f.fields, nextAddresses);
  assert.ok(f.nodes().some(node => node.props.message === '已读取 DSP 业务地址'));
  assert.equal(f.calls.length, 4);
});

for (const [message, read, description] of [
  ['当前 DSP 尚未配置纵密网络', () => ({ state: 'missing' })],
  ['当前 DSP 纵密网络配置不完整', () => ({ state: 'incomplete', missing_file: 'service' }), '设备缺少纵密 systemd 服务文件。'],
  ['当前 DSP 纵密网络配置不完整', () => ({ state: 'incomplete', missing_file: 'script' }), '设备缺少纵密网络配置脚本。'],
  ['读取 DSP 业务地址失败', () => Promise.reject('SSH 连接失败（fixture）'), 'SSH 连接失败（fixture）'],
]) {
  test(`回读提示“${description ?? message}”时仍可手动录入并预览`, async t => {
    const f = await fixture(t, { read });
    const alert = f.nodes().find(node => node.props.message === message);
    assert.ok(alert);
    assert.equal(alert.props.description, description);
    assert.deepEqual(f.fields, {});
    assert.equal(f.submitButton().props.disabled, false);
    await f.edit(businessAddresses);
    await f.preview({});
    assert.deepEqual(f.calls.map(([kind]) => kind), ['summary', 'read', 'validate', 'preview']);
    assert.deepEqual(f.calls.at(-1), ['preview', scriptAddresses]);
  });
}

test('平台设备目录读取失败可以重读，恢复后只回读当前设备且不下发', async t => {
  const moduleOps = platformConnection('fixture-a', '平台设备 A');
  let failed = true;
  const f = await fixture(t, { moduleOps, devices: () => {
    if (failed) throw new Error('平台连接中断');
    return moduleOps.devices;
  } });
  assert.equal(f.submitButton().props.disabled, true);
  failed = false;
  f.nodes().find(node => node.type === 'Button' && node.props.children === '重新读取连接').props.onClick();
  await f.settle();
  assert.equal(f.submitButton().props.disabled, false);
  assert.deepEqual(f.calls, [
    ['summary'], ['ipc', 'remote_list_devices'], ['summary'], ['ipc', 'remote_list_devices'],
    ['read', moduleOps.target],
  ]);
});

test('部署成功但状态没有运行步骤时仍显示正在执行', async t => {
  const f = await fixture(t, { status: () => snapshot({ steps: [] }) });
  await f.apply();
  assert.ok(f.nodes().some(node => node.props.message === '脚本已部署，正在配置 DSP 业务网络'));
  assert.equal(f.nodes().some(node => node.props.message === 'DSP 网络配置全部执行完成'), false);
});

test('部署失败没有成功状态卡或运行轮询', async t => {
  const f = await fixture(t, { deploy: { success: false, stderr: '安装失败', exit_code: 1 } });
  await f.apply();
  assert.equal(f.calls.some(call => call[0] === 'status'), false);
  assert.equal(f.timers.size, 0);
  assert.equal(f.nodes().some(node => node.props.className === 'security-config-deploy-result'), false);
  assert.ok(f.notices.some(([kind, text]) => kind === 'error' && text.includes('安装失败')));
});

test('新 PPP 成功与旧保存记录仍显示执行中，所有本轮步骤完成后才显示完成并停止轮询', async t => {
  let savedAt = 100;
  const f = await fixture(t, { status: () => snapshot({ steps: steps.map(step_id => ({ step_id, name: step_id, state: 'success', updated_at: step_id === 'save_config' ? savedAt : 200, message: '' })) }) });
  await f.apply();
  assert.ok(f.nodes().some(node => node.props.message === '脚本已部署，正在配置 DSP 业务网络'));
  assert.equal(f.notices.some(([kind, text]) => kind === 'success' && text === '纵密配置全部步骤执行完成'), false);
  savedAt = 200; await f.poll();
  assert.ok(f.nodes().some(node => node.props.message === 'DSP 网络配置全部执行完成'));
  assert.equal(f.timers.size, 0);
  assert.ok(f.notices.some(([kind, text]) => kind === 'success' && text === '纵密配置全部步骤执行完成'));
});

test('等待 PPP 后状态查询失败显示状态未确认并继续轮询', async t => {
  let fail = false;
  const f = await fixture(t, { status: () => { if (fail) throw new Error('查询失败'); return snapshot(); } });
  await f.apply(); fail = true; await f.poll();
  assert.ok(f.nodes().some(node => node.props.message === '脚本已部署，当前执行状态未确认'));
  assert.equal(f.nodes().some(node => node.props.message === 'DSP 网络配置全部执行完成'), false);
  assert.equal(f.timers.size, 1);
});

test('读取维护凭据期间切换运维目标会阻止原提交部署', async t => {
  const pending = deferred();
  const original = directConnection();
  const next = { ...directConnection('192.0.2.30:17000'), profile: null };
  const f = await fixture(t, { moduleOps: original, resolve: () => pending.promise });
  const operation = f.submit();
  assert.deepEqual(f.calls.at(-1), ['resolve', original.target]);
  await f.changeModuleConnection(next);
  assert.ok(f.nodes().some(node => node.props.children === '直连 DSP · 192.0.2.30:17000'));

  pending.resolve(original.request);
  await operation;
  await f.settle();
  assert.deepEqual(f.calls, [['summary'], ['read', original.target], ['resolve', original.target], ['summary']]);
  assert.equal(f.timers.size, 0);
  assert.equal(f.submitButton().props.disabled, true);
  assert.ok(f.notices.some(([kind, text]) => kind === 'error' && text.includes('模块运维的设备连接已变化')));
});

test('部署未返回时卸载，旧部署成功不发状态查询或成功通知', async t => {
  const pending = deferred();
  const f = await fixture(t, { deploy: () => pending.promise });
  const operation = f.submit();
  await tick();
  assert.equal(f.calls.at(-1)[0], 'deploy');
  f.unmount();
  pending.resolve(deploymentResult);
  await operation;
  assert.equal(f.calls.some(call => call[0] === 'status'), false);
  assert.equal(f.timers.size, 0);
  assert.equal(f.notices.some(([kind]) => kind === 'success'), false);
});

test('平台远程部署后切换运维连接，查询继续使用本次部署的原设备凭据', async t => {
  const initial = platformConnection('fixture-a', '平台设备 A');
  const next = platformConnection('fixture-b', '平台设备 B');
  const pending = deferred();
  const f = await fixture(t, { moduleOps: initial, deploy: () => pending.promise });
  assert.ok(f.nodes().some(node => node.props.children === '平台远程 · 平台设备 A'));
  assert.ok(f.nodes().some(node => node.props.children === '连接和设备维护凭据跟随「模块运维」'));
  assert.equal(f.nodes().some(node => node.type === 'Select' || node.type === 'Segmented'), false);
  assert.deepEqual(f.nodes().filter(node => node.type === 'FormItem').map(node => node.props.name), Object.keys(businessAddresses));
  assert.equal(f.submitButton().props.disabled, false);

  const operation = f.submit();
  await tick();
  assert.deepEqual(f.calls, [
    ['summary'],
    ['ipc', 'remote_list_devices'],
    ['read', initial.target],
    ['resolve', initial.target],
    ['deploy', scriptAddresses, {
      uploadAccount: initial.request.upload_account, auth: initial.request.auth,
      sudoPassword: initial.request.sudo_password, installDir: '', remoteTarget: initial.request.remote_target,
    }],
  ]);

  await f.changeModuleConnection(next);
  assert.ok(f.nodes().some(node => node.props.children === '平台远程 · 平台设备 B'));
  pending.resolve(deploymentResult);
  await operation;
  await f.settle();
  await f.poll();
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'status'), [
    ['status', initial.request], ['status', initial.request],
  ]);
  const resultAlert = f.nodes().find(node => node.props.className === 'security-config-deploy-result');
  assert.match(resultAlert?.props.description, /平台设备：平台设备 A。/);
  assert.deepEqual(f.writes, []);
});

for (const [reason, changes, hint] of [
  ['离线', { online: false }, '平台设备离线或连接已失效，请在模块运维重新连接。'],
  ['无 SSH 权限', { allow_ssh: false }, '当前平台设备未开放或未授权 SSH。'],
]) {
  test('平台设备' + reason + '时禁用应用且不读取维护凭据', async t => {
    const f = await fixture(t, { moduleOps: platformConnection('fixture-a', '平台设备 A', changes) });
    const alert = f.nodes().find(node => node.props.message === hint);
    assert.equal(alert?.props.action.props.to, '/module-ops');
    assert.equal(f.submitButton().props.disabled, true);
    await f.apply();
    assert.ok(f.notices.some(([kind, text]) => kind === 'error' && text.includes('请先在模块运维确认当前连接')));
    assert.deepEqual(f.calls, [['summary'], ['ipc', 'remote_list_devices']]);
  });
}
