import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLowerUpdateDeploymentController, getLowerUpdateTransferSummary } from '../../src/utils/lower-update-deployment.ts';
import { createLowerUpdateCredentialCoordinator, persistSuccessfulLowerUpdateConnection } from '../../src/utils/lower-update-connection.ts';

const expected = `sha256:${'a'.repeat(64)}`;
const previous = `sha256:${'b'.repeat(64)}`;
function input() {
  return {
    manifest: { schema_version: 1, product: 'mskdsp', channel: 'ci', platform_package_id: 'platform-pkg', platform: 'linux-x64', version: '0.4.0', package_version: '0.4.0', image_id: expected, published_at: '', source: { repository: '', ref: '', sha: '' }, asset: { name: 'package', url: '', size: 10, sha256: 'c'.repeat(64) }, checksum: { name: '', url: '' } },
    packageResult: { package_name: 'package', package_path: 'C:/package', downloaded_bytes: 10, sha256: 'c'.repeat(64) },
    connection: { upload_account: 'user@host:22', install_dir: '/home/user', auth: { method: 'password', password: 'ssh-secret' }, sudo_password: 'sudo-secret' },
    reuseSshPasswordForSudo: false, rememberPassword: true,
  };
}
function fixture(overrides = {}) {
  const calls = [];
  let queries = 0;
  const ops = {
    queryArchitecture: async request => { calls.push(['architecture', request]); return { os: 'Linux', architecture: 'x86_64', platform: 'linux-x64' }; },
    queryRuntime: async (request) => { calls.push(['query', request]); return { container_name: 'mskdsp', exists: true, running: true, image_id: queries++ === 0 ? previous : expected }; },
    upload: async (request, progress) => { calls.push(['upload', request]); progress({ percent: 50, uploaded_bytes: 5, total_bytes: 10, remote_path: '/home/user/package', stage: 'uploading', package_name: 'package' }); return { package_name: 'package', remote_path: '/home/user/package', uploaded_bytes: 10 }; },
    install: async (request) => { calls.push(['install', request]); return { success: true, already_current: false, exit_code: 0, stdout: '', stderr: '', command: 'install', remote_path: '/home/user/package', package_name: 'package' }; },
    cleanup: async (request) => { calls.push(['cleanup', request]); return { removed_files: 1, reclaimed_bytes: 123, remote_path: '/home/user/package' }; },
    prepareCollection: async request => { calls.push(['collection', request]); return true; },
    saveConnection: async (snapshot, revision) => { calls.push(['save', snapshot, revision]); },
    credentialRevision: () => 7,
    reconnectRuntime: async request => { calls.push(['reconnect', request]); return true; },
    sleep: async (duration) => { calls.push(['sleep', duration]); },
    log: (text) => { calls.push(['log', text]); },
    ...overrides,
  };
  return { controller: createLowerUpdateDeploymentController(ops), calls };
}

test('设备架构不匹配或探测失败时不查询镜像、不上传安装', async () => {
  for (const queryArchitecture of [
    async () => ({ os: 'Linux', architecture: 'aarch64', platform: 'linux-arm64' }),
    async () => { throw Error('架构探测超时 ssh-secret'); },
  ]) {
    const { controller, calls } = fixture({ queryArchitecture });
    await controller.start(input());
    assert.equal(controller.getSnapshot().task.stage, 'check_failed');
    assert.equal(calls.some(([name]) => ['query', 'upload', 'install'].includes(name)), false);
    assert.equal(JSON.stringify(controller.getSnapshot()).includes('ssh-secret'), false);
  }
  const mismatch = fixture({ queryArchitecture: async () => ({ os: 'Linux', architecture: 'aarch64', platform: 'linux-arm64' }) });
  await mismatch.controller.start(input());
  assert.match(mismatch.controller.getSnapshot().task.error, /linux-arm64.*linux-x64.*匹配/);
});

test('开始和每种安装重试先检测固定连接，上传携带包平台，重新确认不检测架构', async () => {
  for (const mode of ['retry', 'reupload', 'reinstall']) {
    const f = fixture();
    const value = input();
    await f.controller.start(value);
    assert.deepEqual(f.calls.filter(([name]) => ['architecture', 'query', 'upload', 'install'].includes(name)).map(([name]) => name), ['architecture', 'query', 'upload', 'install', 'query']);
    assert.equal(f.calls.find(([name]) => name === 'upload')[1].platform, 'linux-x64');
    value.connection.upload_account = 'changed@host:22';
    await f.controller.retry(mode);
    assert.equal(f.calls.filter(([name]) => name === 'architecture').length, 2);
    assert.equal(f.calls.filter(([name]) => name === 'architecture')[1][1].upload_account, 'user@host:22');
    await f.controller.retry('reverify');
    assert.equal(f.calls.filter(([name]) => name === 'architecture').length, 2);
    assert.equal(f.calls.filter(([name]) => name === 'collection').length, 1);
  }
});

test('已上传包重新安装仍拒绝后来不匹配的设备', async () => {
  let platform = 'linux-x64';
  const f = fixture({ queryArchitecture: async () => ({ os: 'Linux', architecture: platform === 'linux-x64' ? 'x86_64' : 'aarch64', platform }) });
  await f.controller.start(input());
  const before = f.calls.filter(([name]) => ['query', 'upload', 'install'].includes(name)).length;
  platform = 'linux-arm64';
  await f.controller.retry('reinstall');
  assert.equal(f.controller.getSnapshot().task.stage, 'check_failed');
  assert.equal(f.calls.filter(([name]) => ['query', 'upload', 'install'].includes(name)).length, before);
});

test('设备检测展示仅适用于同一连接认证和安装包', async () => {
  const f = fixture();
  await f.controller.start(input());
  assert.equal(f.controller.matchesArchitectureContext(input()), true);
  for (const change of [
    value => { value.connection.upload_account = 'other@host:22'; },
    value => { value.connection.auth.password = 'changed'; },
    value => { value.connection.auth = { method: 'certificate' }; },
    value => { value.connection.sudo_password = 'changed'; },
    value => { value.connection.remote_target = { endpoint: 'https://other', device_id: 'device' }; },
    value => { value.manifest.platform = 'linux-arm64'; },
    value => { value.manifest.asset.sha256 = 'd'.repeat(64); },
    value => { value.packageResult.package_path = 'C:/other'; },
  ]) {
    const value = input(); change(value);
    assert.equal(f.controller.matchesArchitectureContext(value), false);
  }
});

test('表单上下文变化清除检测结果，切回原输入不能复用，重试需重新检测', async () => {
  const f = fixture();
  await f.controller.start(input());
  assert.equal(f.controller.matchesArchitectureContext(input()), true);
  f.controller.clearArchitectureResult();
  assert.equal(f.controller.matchesArchitectureContext(input()), false);
  assert.equal(f.controller.getSnapshot().task.devicePlatform, undefined);
  assert.equal(f.controller.getSnapshot().task.deviceArchitecture, undefined);
  await f.controller.retry('retry');
  assert.equal(f.calls.filter(([name]) => name === 'architecture').length, 2);
  assert.equal(f.controller.matchesArchitectureContext(input()), true);
});

test('ARM64 本地导入包和证书连接同样在上传前检测，固定结果不受输入修改影响', async () => {
  let release;
  let reached;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { reached = resolve; });
  let request;
  const f = fixture({ queryArchitecture: async value => {
    request = value; reached(); await gate;
    return { os: 'Linux', architecture: 'arm64', platform: 'linux-arm64' };
  } });
  const value = input();
  value.manifest.platform = 'linux-arm64';
  value.manifest.local_import = true;
  value.connection.auth = { method: 'certificate' };
  const pending = f.controller.start(value);
  await started;
  assert.equal(f.controller.getSnapshot().task.status, '检查设备架构');
  assert.equal(f.controller.getSnapshot().task.devicePlatform, undefined);
  value.connection.upload_account = 'other@host:22';
  release(); await pending;
  assert.equal(request.upload_account, 'user@host:22');
  assert.deepEqual(request.auth, { method: 'certificate' });
  assert.equal(f.controller.getSnapshot().task.devicePlatform, 'linux-arm64');
  assert.equal(f.calls.find(([name]) => name === 'upload')[1].platform, 'linux-arm64');
  assert.equal(f.controller.matchesArchitectureContext(value), false);
  assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
  assert.equal(f.calls.some(([name]) => name === 'collection'), false);
  assert.match(f.controller.getSnapshot().task.collectionWarning, /平台安装包/);
});

test('缺少有效平台包 ID 的旧缓存不下发采集资料', async () => {
  for (const id of [undefined, ' ', 123]) {
    const f = fixture();
    const data = input();
    data.manifest.platform_package_id = id;
    await f.controller.start(data);
    assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
    assert.equal(f.calls.some(([name]) => name === 'collection'), false);
    assert.match(f.controller.getSnapshot().task.collectionWarning, /平台安装包/);
  }
});

// 验证更新完成先恢复业务连接，且传入连接目标不包含 SSH 或 sudo 凭据。
test('更新成功后先自动重连再显示最终结果', { timeout: 5000 }, async () => {
  let release;
  let reached;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { reached = resolve; });
  const f = fixture({ reconnectRuntime: async request => {
    f.calls.push(['reconnect', request]); reached(); await gate; return true;
  } });
  const pending = f.controller.start(input());
  await started;
  assert.equal(f.controller.getSnapshot().task.stage, 'reconnecting');
  assert.equal(f.controller.getSnapshot().isRunning, true);
  assert.equal(f.controller.getSnapshot().resultOpen, false);
  assert.equal(f.calls.some(([name]) => name === 'collection'), false);
  await assert.rejects(f.controller.start(input()), /已有下位机更新任务/);
  assert.deepEqual(f.calls.find(([name]) => name === 'reconnect')[1], { upload_account: 'user@host:22' });
  assert.ok(f.calls.findIndex(([name]) => name === 'reconnect') > f.calls.findIndex(([name]) => name === 'cleanup'));
  release(); await pending;
  assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
  assert.deepEqual(f.calls.filter(([name]) => name === 'collection').map(([, request]) => request),
    [f.calls.find(([name]) => name === 'install')[1]]);
  assert.equal(f.controller.getSnapshot().task.runtimeRefreshError, null);
  assert.match(f.controller.getSnapshot().task.runtimeRefreshMessage, /已.*刷新/);
});

test('采集准备未确认或异常不影响下发结果，不能泄漏原文、自动重试或随重连重放', async () => {
  for (const response of [false, '模拟敏感正文', new Error('模拟敏感正文 ssh-secret sudo-secret')]) {
    let attempts = 0;
    const f = fixture({ prepareCollection: async () => {
      attempts++;
      if (response instanceof Error) throw response;
      return response;
    } });
    await f.controller.start(input());
    const task = f.controller.getSnapshot().task;
    assert.equal(task.stage, 'succeeded');
    assert.equal(task.error, null);
    assert.match(task.collectionWarning, /纵密采集资料.*未确认.*配置备份/);
    assert.match(task.cleanupMessage, /已删除/);
    assert.match(task.runtimeRefreshMessage, /已自动恢复连接/);
    assert.doesNotMatch(JSON.stringify([task, f.calls.filter(([name]) => name === 'log')]), /模拟敏感正文|secret/);
    await f.controller.retry('reconnect');
    await f.controller.retry('reverify');
    assert.equal(attempts, 1);
    assert.equal(f.controller.getSnapshot().task.collectionWarning, undefined);
  }
});

test('同一构建主动下发仅为原目标准备采集资料，新任务独立处理', async () => {
  const f = fixture({ queryRuntime: async () => ({ exists: true, running: true, image_id: expected }) });
  const data = input();
  const first = f.controller.start(data);
  data.connection.upload_account = 'another@host:22';
  await first;
  await f.controller.start(data);
  assert.deepEqual(f.calls.filter(([name]) => name === 'collection').map(([, request]) => request),
    [input(), data].map(value => ({ ...value.connection, package_name: 'package', expected_image_id: expected })));
  assert.equal(f.calls.some(([name]) => ['install', 'cleanup', 'upload'].includes(name)), false);
});

test('同一任务再次执行安装也不能自动重复准备采集资料', async () => {
  let queries = 0;
  const f = fixture({ queryRuntime: async () => ({ exists: true, running: true, image_id: ++queries % 2 ? previous : expected }) });
  await f.controller.start(input());
  await f.controller.retry('reinstall');
  assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
  assert.equal(f.calls.filter(([name]) => name === 'install').length, 2);
  assert.equal(f.calls.filter(([name]) => name === 'collection').length, 1);
});

test('安装回执包名与原包不一致时禁止下发采集资料', async () => {
  const f = fixture({ install: async () => ({
    success: true, already_current: false, exit_code: 0, stdout: '', stderr: '',
    command: 'install', remote_path: '/home/user/other', package_name: 'other',
  }) });
  await f.controller.start(input());
  assert.equal(f.calls.some(([name]) => name === 'collection'), false);
});

test('准备采集资料期间仍占用部署任务，避免切换目标或重复提交', { timeout: 5000 }, async () => {
  let release;
  let reached;
  const gate = new Promise(resolve => { release = resolve; });
  const preparing = new Promise(resolve => { reached = resolve; });
  const f = fixture({ prepareCollection: async () => { reached(); await gate; return true; } });
  const pending = f.controller.start(input());
  await preparing;
  assert.equal(f.controller.getSnapshot().task.stage, 'preparing_collection');
  assert.equal(f.controller.getSnapshot().isRunning, true);
  await assert.rejects(f.controller.start(input()), /已有下位机更新任务/);
  release();
  await pending;
  assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
});

// 验证短暂重连故障自动重试，耗尽后仍保留更新成功，并允许单独恢复连接。
test('重连自动重试，失败不改判更新且单独重试不重新安装', async () => {
  let attempts = 0;
  let ready = false;
  const f = fixture({ reconnectRuntime: async () => { attempts += 1; if (!ready) throw Error('服务未就绪 ssh-secret'); return true; } });
  await f.controller.start(input());
  assert.equal(attempts, 6);
  assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
  assert.match(f.controller.getSnapshot().task.runtimeRefreshError, /服务未就绪/);
  assert.ok(!JSON.stringify(f.controller.getSnapshot()).includes('ssh-secret'));
  const previousCalls = f.calls.filter(([name]) => ['query', 'upload', 'install', 'cleanup'].includes(name)).length;
  ready = true;
  await f.controller.retry('reconnect');
  assert.equal(attempts, 7);
  assert.equal(f.controller.getSnapshot().task.runtimeRefreshError, null);
  assert.equal(f.calls.filter(([name]) => ['query', 'upload', 'install', 'cleanup'].includes(name)).length, previousCalls);
});

// 验证目标身份使用私有快照，不受页面修改和公共结果脱敏影响。
test('重连请求保留固定原始目标，公开结果仍脱敏', async () => {
  const f = fixture();
  const data = input();
  data.connection.auth.password = 'host';
  const pending = f.controller.start(data);
  data.connection.upload_account = 'user@other:22';
  await pending;
  assert.equal(f.calls.find(([name]) => name === 'reconnect')[1].upload_account, 'user@host:22');
  assert.equal(f.controller.getSnapshot().task.uploadAccount, 'user@[已隐藏]:22');
});

// 验证后台重连在服务第二次就绪后结束，不消耗剩余重试次数。
test('服务尚未就绪时自动等待并重连', async () => {
  let attempts = 0;
  const f = fixture({ reconnectRuntime: async () => { if (++attempts < 2) throw Error('未就绪'); return true; } });
  await f.controller.start(input());
  assert.equal(attempts, 2);
  assert.equal(f.controller.getSnapshot().task.runtimeRefreshError, null);
  assert.ok(f.calls.some(([name, duration]) => name === 'sleep' && duration === 3000));
});

// 验证更新其他目标时跳过当前连接，不把跳过误报为恢复成功或重试。
test('当前连接已切换时跳过自动重连', async () => {
  let attempts = 0;
  const f = fixture({ reconnectRuntime: async () => { attempts += 1; return false; } });
  await f.controller.start(input());
  assert.equal(attempts, 1);
  assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
  assert.equal(f.controller.getSnapshot().task.runtimeRefreshError, null);
  assert.match(f.controller.getSnapshot().task.runtimeRefreshMessage, /跳过/);
});

// 验证已是目标版本仍恢复业务连接；清理失败不会跳过恢复。
test('已是目标版本或历史包清理失败仍自动重连', async () => {
  for (const overrides of [
    { queryRuntime: async () => ({ exists: true, running: true, image_id: expected }) },
    { cleanup: async () => { throw Error('清理失败'); } },
  ]) {
    const f = fixture(overrides);
    await f.controller.start(input());
    assert.equal(f.calls.filter(([name]) => name === 'reconnect').length, 1);
    assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
  }
});

// 验证安装及镜像确认失败不得恢复业务连接，避免掩盖原有失败。
test('更新未确认成功时不执行成功后的业务重连', async () => {
  for (const overrides of [
    { install: async () => ({ success: false, exit_code: 1 }) },
    { queryRuntime: async () => ({ exists: true, running: true, image_id: previous }) },
  ]) {
    const f = fixture(overrides);
    await f.controller.start(input());
    assert.equal(f.calls.some(([name]) => name === 'reconnect'), false);
    assert.equal(f.calls.some(([name]) => name === 'collection'), false);
    await assert.rejects(f.controller.retry('reconnect'), /确认更新成功/);
  }
});

// 验证页面订阅撤销后流程仍执行，且输入修改不影响固定目标和凭据。
test('后台任务在页面卸载后继续，并复制私有输入', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { controller, calls } = fixture({ queryRuntime: async () => { await gate; return { exists: false, running: false, image_id: null, container_name: 'mskdsp' }; } });
  const original = input();
  let notifications = 0;
  const unsubscribe = controller.subscribe(() => { notifications += 1; });
  const pending = controller.start(original);
  assert.equal(controller.getSnapshot().isRunning, true);
  assert.equal(controller.getSnapshot().task.stage, 'checking');
  original.connection.auth.password = 'new-secret';
  original.connection.upload_account = 'other@host:22';
  original.manifest.asset.name = 'other';
  original.packageResult.package_path = 'C:/other';
  unsubscribe();
  const count = notifications;
  controller.closeDetails();
  release();
  await pending;
  assert.equal(notifications, count);
  assert.equal(controller.getSnapshot().task.stage, 'verify_failed');
  const request = calls.find(([name]) => name === 'upload')[1];
  assert.equal(request.upload_account, 'user@host:22');
  assert.equal(request.auth.password, 'ssh-secret');
  assert.equal(request.package_path, 'C:/package');
  assert.equal(controller.getSnapshot().resultOpen, true);
  assert.equal(JSON.stringify(controller.getSnapshot()).includes('secret'), false);
});

// 验证上传或安装中收起弹窗并撤销页面订阅，完成后仍显示一次全局结果。
test('上传和安装期间切页仍完成确认及清理', async () => {
  for (const pausedOperation of ['upload', 'install']) {
    let release;
    let started;
    const gate = new Promise((resolve) => { release = resolve; });
    const reachedOperation = new Promise((resolve) => { started = resolve; });
    const operations = {
      [pausedOperation]: async (request) => {
        started();
        await gate;
        return pausedOperation === 'upload'
          ? { package_name: request.package_name, remote_path: '/home/user/package', uploaded_bytes: 10 }
          : { package_name: request.package_name, remote_path: '/home/user/package', success: true, already_current: false, exit_code: 0, command: 'install', stdout: '', stderr: '' };
      },
    };
    const { controller, calls } = fixture(operations);
    const unsubscribe = controller.subscribe(() => {});
    const pending = controller.start(input());
    await reachedOperation;
    controller.closeDetails();
    unsubscribe();
    assert.equal(controller.getSnapshot().isRunning, true);
    assert.equal(controller.getSnapshot().detailOpen, false);
    release();
    await pending;
    assert.equal(controller.getSnapshot().task.stage, 'succeeded');
    assert.equal(controller.getSnapshot().resultOpen, true);
    assert.equal(calls.filter(([name]) => name === 'cleanup').length, 1);
  }
});

// 验证异步预检期间同步锁定任务，防止双击启动。
test('预检期间重复启动和重试被拒绝', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { controller } = fixture({ queryRuntime: async () => { await gate; return { exists: true, running: true, image_id: expected, container_name: 'mskdsp' }; } });
  const pending = controller.start(input());
  await assert.rejects(controller.start(input()), /已有下位机更新任务/);
  await assert.rejects(controller.retry('retry'), /已有下位机更新任务/);
  release();
  await pending;
});

// 验证完整流程顺序、一次结果提示和详情窗口互斥。
test('成功后跨页显示一次结果，详情与结果窗口互斥', async () => {
  const { controller, calls } = fixture();
  await controller.start(input());
  assert.equal(controller.getSnapshot().task.stage, 'succeeded');
  // 旧版进度和结果均不含传输方式，仍按全量展示。
  assert.deepEqual(getLowerUpdateTransferSummary(controller.getSnapshot().task), {
    mode: '全量', percent: 100, savedBytes: 0, savedPercent: 0,
  });
  assert.deepEqual(calls.filter(([name]) => ['query', 'upload', 'install', 'cleanup'].includes(name)).map(([name]) => name), ['query', 'upload', 'install', 'query', 'cleanup']);
  assert.equal(controller.getSnapshot().detailOpen, false);
  assert.equal(controller.getSnapshot().resultOpen, true);
  controller.dismissResult();
  const unsubscribe = controller.subscribe(() => {});
  unsubscribe();
  assert.equal(controller.getSnapshot().resultOpen, false);
  controller.openDetails();
  assert.equal(controller.getSnapshot().detailOpen, true);
  assert.equal(controller.getSnapshot().resultOpen, false);
  controller.closeDetails();
  assert.equal(controller.getSnapshot().task.stage, 'succeeded');
});

// 验证预检失败或已是最新时不上传、安装或清理。
test('预检失败及目标已是最新停止后续操作', async () => {
  for (const queryRuntime of [async () => { throw new Error('网络失败'); }, async () => ({ exists: true, running: true, image_id: expected, container_name: 'mskdsp' })]) {
    const { controller, calls } = fixture({ queryRuntime });
    await controller.start(input());
    assert.equal(calls.some(([name]) => ['upload', 'install', 'cleanup'].includes(name)), false);
    assert.equal(getLowerUpdateTransferSummary(controller.getSnapshot().task), null);
    assert.equal(controller.getSnapshot().resultOpen, true);
  }
});

// 增量流包含指令，上传百分比与整体部署进度分别按 100% 和 60% 计算。
for (const channel of ['ci', 'stable']) {
  test(`${channel} 按本轮流大小显示增量进度，重新确认镜像保留上传统计`, async () => {
    const data = input();
    data.manifest.channel = channel;
    data.manifest.platform = 'linux-arm64';
    const transfer = { package_name: 'package', remote_path: '/home/user/package', transfer_mode: 'delta', transfer_reason: '复用已有数据块 ssh-secret' };
    let uploading;
    const { controller, calls } = fixture({
      queryArchitecture: async () => ({ os: 'Linux', architecture: 'aarch64', platform: 'linux-arm64' }),
      upload: async (request, progress) => {
        calls.push(['upload', request]);
        progress({ ...transfer, uploaded_bytes: 2, total_bytes: 4, percent: 50, stage: 'uploading' });
        uploading = controller.getSnapshot().task;
        return { ...transfer, uploaded_bytes: 4 };
      },
    });
    await controller.start(data);
    assert.equal(uploading.progress, 30);
    assert.equal(uploading.packageBytes, 10);
    assert.equal(uploading.uploadedBytes, 2);
    assert.equal(uploading.totalBytes, 4);
    assert.equal(uploading.transferReason, '复用已有数据块 [已隐藏]');
    assert.deepEqual(getLowerUpdateTransferSummary(uploading), {
      mode: '增量', percent: 50, savedBytes: 6, savedPercent: 60,
    });
    await controller.retry('reverify');
    const task = controller.getSnapshot().task;
    assert.equal(task.stage, 'succeeded');
    assert.equal(task.uploadedBytes, 4);
    assert.equal(task.totalBytes, 4);
    assert.equal(task.uploadResult.transfer_mode, 'delta');
    assert.equal(task.uploadResult.transfer_reason, uploading.transferReason);
    assert.equal(getLowerUpdateTransferSummary(task).percent, 100);
    assert.equal(calls.filter(([name]) => name === 'upload').length, 1);
    assert.equal(JSON.stringify([task, calls.filter(([name]) => name === 'log')]).includes('ssh-secret'), false);
  });
}

test('同一上传流的回执缺少方式和原因时保留已收到的传输信息', async () => {
  const result = { package_name: 'package', remote_path: '/home/user/package', uploaded_bytes: 4 };
  const { controller } = fixture({ upload: async (_, progress) => {
    progress({ ...result, transfer_mode: 'delta', transfer_reason: '复用已有数据块', total_bytes: 4, percent: 100, stage: 'finished' });
    return result;
  } });
  await controller.start(input());
  const task = controller.getSnapshot().task;
  assert.equal(task.stage, 'succeeded');
  assert.equal(task.transferReason, '复用已有数据块');
  assert.equal(getLowerUpdateTransferSummary(task).mode, '增量');
});

test('重建失败回退全量时重置进度，缺少后续进度事件仍以最终结果为准', async () => {
  const base = { package_name: 'package', remote_path: '/home/user/package' };
  const full = { ...base, transfer_mode: 'full', transfer_reason: '重建失败，已回退全量上传' };
  for (const emitFallback of [true, false]) {
    let fallback;
    const { controller } = fixture({ upload: async (_, progress) => {
      progress({ ...base, transfer_mode: 'delta', transfer_reason: '复用已有数据块', uploaded_bytes: 4, total_bytes: 4, percent: 100, stage: 'uploading' });
      if (emitFallback) {
        progress({ ...full, uploaded_bytes: 0, total_bytes: 10, percent: 0, stage: 'started' });
        fallback = controller.getSnapshot().task;
      }
      return { ...full, uploaded_bytes: 10 };
    } });
    await controller.start(input());
    if (emitFallback) {
      assert.equal(fallback.progress, 0);
      assert.equal(fallback.uploadedBytes, 0);
      assert.equal(fallback.totalBytes, 10);
      assert.equal(fallback.transferReason, full.transfer_reason);
      assert.deepEqual(getLowerUpdateTransferSummary(fallback), {
        mode: '全量', percent: 0, savedBytes: 0, savedPercent: 0,
      });
    }
    const task = controller.getSnapshot().task;
    assert.equal(task.stage, 'succeeded');
    assert.equal(task.uploadedBytes, 10);
    assert.equal(task.totalBytes, 10);
    assert.equal(task.transferReason, full.transfer_reason);
    assert.deepEqual(getLowerUpdateTransferSummary(task), {
      mode: '全量', percent: 100, savedBytes: 0, savedPercent: 0,
    });
  }
});

test('重试上传清空上轮进度和原因，未收到进度事件时使用增量结果', async () => {
  const delta = { package_name: 'package', remote_path: '/home/user/package', transfer_mode: 'delta', transfer_reason: '复用已有数据块' };
  let attempts = 0;
  const { controller } = fixture({
    queryRuntime: async () => ({ exists: true, running: true, image_id: attempts < 2 ? previous : expected }),
    upload: async (_, progress) => {
      if (++attempts === 1) {
        progress({ ...delta, uploaded_bytes: 2, total_bytes: 4, percent: 50, stage: 'uploading' });
        throw Error('连接中断');
      }
      return { ...delta, uploaded_bytes: 4 };
    },
  });
  await controller.start(input());
  assert.equal(controller.getSnapshot().task.stage, 'upload_failed');
  for (const mode of ['retry', 'reupload']) {
    const pending = controller.retry(mode);
    const reset = controller.getSnapshot().task;
    assert.equal(reset.packageBytes, 10);
    assert.equal(reset.uploadedBytes, 0);
    assert.equal(reset.totalBytes, 0);
    assert.equal(reset.transferReason, undefined);
    assert.equal(getLowerUpdateTransferSummary(reset), null);
    await pending;
    const task = controller.getSnapshot().task;
    assert.equal(task.stage, 'succeeded');
    if (mode === 'retry') {
      assert.equal(task.uploadedBytes, 4);
      assert.equal(task.totalBytes, 4);
      assert.equal(task.transferReason, delta.transfer_reason);
      assert.equal(getLowerUpdateTransferSummary(task).mode, '增量');
    } else {
      assert.equal(task.alreadyCurrent, true);
      assert.equal(getLowerUpdateTransferSummary(task), null);
    }
  }
});

// 验证上传和安装失败不继续执行危险步骤。
test('上传和安装失败保留阶段并停止后续步骤', async () => {
  const first = fixture({ upload: async () => { throw new Error('上传失败'); } });
  await first.controller.start(input());
  assert.equal(first.controller.getSnapshot().task.stage, 'upload_failed');
  assert.equal(first.calls.some(([name]) => name === 'install'), false);
  const second = fixture({ install: async () => ({ success: false, already_current: false, exit_code: 1, stdout: '', stderr: '失败', command: 'install', remote_path: '/tmp/package', package_name: 'package' }) });
  await second.controller.start(input());
  assert.equal(second.controller.getSnapshot().task.stage, 'install_failed');
  assert.equal(second.calls.some(([name]) => name === 'cleanup'), false);
});

// 验证镜像不一致保留历史包，查询失败按六次与既有等待间隔执行。
test('镜像不一致和六次查询失败均保留历史包', async () => {
  const mismatch = fixture({ queryRuntime: async () => ({ exists: true, running: true, image_id: previous, container_name: 'mskdsp' }) });
  await mismatch.controller.start(input());
  assert.equal(mismatch.controller.getSnapshot().task.stage, 'image_mismatch');
  assert.equal(mismatch.calls.some(([name]) => name === 'cleanup'), false);
  assert.equal(mismatch.calls.some(([name]) => name === 'collection'), false);
  let count = 0;
  const failed = fixture({ queryRuntime: async () => { count += 1; if (count > 1) throw new Error('容器未恢复'); return { exists: true, running: true, image_id: previous, container_name: 'mskdsp' }; } });
  await failed.controller.start(input());
  assert.equal(count, 7);
  assert.equal(failed.controller.getSnapshot().task.stage, 'verify_failed');
  assert.deepEqual(failed.calls.filter(([name]) => name === 'sleep').map(([, duration]) => duration), [5000, 3000, 3000, 3000, 3000, 3000]);
  assert.equal(failed.calls.some(([name]) => name === 'cleanup'), false);
  assert.equal(failed.calls.some(([name]) => name === 'collection'), false);
});

test('仅重新确认先前未确认的运行镜像不触发采集资料写入', async () => {
  let image = previous;
  const f = fixture({ queryRuntime: async () => ({ exists: true, running: true, image_id: image }) });
  await f.controller.start(input());
  assert.equal(f.controller.getSnapshot().task.stage, 'image_mismatch');
  image = expected;
  await f.controller.retry('reverify');
  assert.equal(f.controller.getSnapshot().task.stage, 'succeeded');
  assert.equal(f.calls.some(([name]) => name === 'collection'), false);
});

// 验证清理失败不改变升级成功，重新确认时只执行验证和清理。
test('清理失败保持升级成功并允许重新确认后重试', async () => {
  let cleanupCount = 0;
  const { controller, calls } = fixture({ cleanup: async () => { cleanupCount += 1; if (cleanupCount === 1) throw new Error('清理失败'); return { removed_files: 2, reclaimed_bytes: 20, remote_path: '/tmp/package' }; } });
  await controller.start(input());
  assert.equal(controller.getSnapshot().task.stage, 'succeeded');
  assert.equal(controller.getSnapshot().task.cleanupError, '清理失败');
  await controller.retry('reverify');
  assert.equal(controller.getSnapshot().task.cleanupError, null);
  assert.equal(calls.filter(([name]) => name === 'upload').length, 1);
  assert.equal(calls.filter(([name]) => name === 'install').length, 1);
  assert.equal(controller.getSnapshot().resultOpen, true);
});

// 验证错误和安装输出不能向公共快照或日志泄露任务密码。
test('公共任务和日志脱敏密码', async () => {
  const { controller, calls } = fixture({ install: async () => { throw new Error('命令 ssh-secret sudo-secret'); } });
  await controller.start(input());
  const publicOutput = JSON.stringify([controller.getSnapshot(), calls.filter(([name]) => name === 'log')]);
  assert.equal(publicOutput.includes('ssh-secret'), false);
  assert.equal(publicOutput.includes('sudo-secret'), false);
});

// 验证包与清单不一致时在预检前阻止任务执行。
test('拒绝清单与包校验信息不匹配', async () => {
  const { controller, calls } = fixture();
  const value = input();
  value.packageResult.sha256 = 'wrong';
  await controller.start(value);
  assert.equal(controller.getSnapshot().task.stage, 'check_failed');
  assert.equal(calls.some(([name]) => name === 'query'), false);
});

// 验证连接信息保存暂时失败后重试成功，不在最终结果中保留过期警告。
test('连接信息后续保存成功清除过期警告', async () => {
  let saves = 0;
  const { controller } = fixture({ saveConnection: async () => {
    saves += 1;
    if (saves === 1) throw new Error('保存暂时失败');
  } });
  await controller.start(input());
  assert.equal(saves, 2);
  assert.equal(controller.getSnapshot().task.stage, 'succeeded');
  assert.equal(controller.getSnapshot().task.connectionWarning, null);
});

// 验证短密码脱敏只影响展示，不参与镜像摘要比较。
test('密码是摘要子串时仍正确比较原始镜像', async () => {
  const { controller } = fixture();
  const value = input();
  value.connection.auth.password = 'a';
  await controller.start(value);
  assert.equal(controller.getSnapshot().task.stage, 'succeeded');
  assert.match(controller.getSnapshot().task.actualImageId, /已隐藏/);
  const already = fixture({ queryRuntime: async () => ({ exists: true, running: true, image_id: expected, container_name: 'mskdsp' }) });
  await already.controller.start(value);
  assert.equal(already.controller.getSnapshot().task.alreadyCurrent, true);
});

// 验证取消记住凭据授权后，后台旧任务及其显式重试不能重新保存凭据。
test('凭据撤销代次跨页及重试仍保护旧任务保存', async () => {
  const coordinator = createLowerUpdateCredentialCoordinator();
  let saves = 0;
  const { controller } = fixture({
    credentialRevision: (account) => coordinator.revision(account),
    upload: async (request) => {
      coordinator.revoke(request.upload_account);
      return { package_name: 'package', remote_path: '/home/user/package', uploaded_bytes: 10 };
    },
    saveConnection: async (snapshot, revision) => coordinator.run(snapshot.settings.upload_account, () => persistSuccessfulLowerUpdateConnection(snapshot, {
      save: async () => { saves += 1; }, cache: () => {}, warn: () => {},
      canRemember: () => revision === coordinator.revision(snapshot.settings.upload_account),
    })),
  });
  await controller.start(input());
  await controller.retry('reupload');
  assert.equal(saves, 0);
});

// 验证重新上传和重新安装遇到已是最新仍保留可重新确认的成功安装上下文。
test('重新上传或安装预检跳过时保留成功记录', async () => {
  for (const mode of ['reupload', 'reinstall']) {
    const { controller, calls } = fixture();
    await controller.start(input());
    await controller.retry(mode);
    assert.equal(controller.getSnapshot().task.stage, 'succeeded');
    assert.equal(controller.getSnapshot().task.alreadyCurrent, true);
    assert.equal(controller.getSnapshot().task.installResult.success, true);
    assert.match(controller.getSnapshot().task.cleanupMessage, /未执行/);
    assert.equal(calls.filter(([name]) => name === 'install').length, 1);
    await controller.retry('reverify');
    assert.equal(calls.filter(([name]) => name === 'cleanup').length, 2);
  }
});

// 验证普通重试在目标镜像已一致时继续补齐失败的历史包清理。
test('普通重试可补齐成功安装后的清理失败', async () => {
  let count = 0;
  const { controller, calls } = fixture({ cleanup: async () => { if (++count === 1) throw new Error('清理失败'); return { removed_files: 1, reclaimed_bytes: 10, remote_path: '/home/user/package' }; } });
  await controller.start(input());
  await controller.retry('retry');
  assert.equal(controller.getSnapshot().task.cleanupError, null);
  assert.equal(count, 2);
  assert.equal(calls.filter(([name]) => name === 'install').length, 1);
});

// 验证非本任务包或路径的进度及上传完成后的迟到事件不会覆盖任务。
test('忽略其他上传进度及已结束上传的迟到事件', async () => {
  let delayedProgress;
  const { controller } = fixture({ upload: async (_request, progress) => {
    delayedProgress = progress;
    progress({ package_name: 'other', remote_path: '/home/user/package', percent: 90, uploaded_bytes: 9, total_bytes: 10, stage: 'uploading' });
    assert.equal(controller.getSnapshot().task.uploadedBytes, 0);
    progress({ package_name: 'package', remote_path: '/other/package', percent: 90, uploaded_bytes: 9, total_bytes: 10, stage: 'uploading' });
    assert.equal(controller.getSnapshot().task.uploadedBytes, 0);
    return { package_name: 'package', remote_path: '/home/user/package', uploaded_bytes: 10 };
  } });
  await controller.start(input());
  delayedProgress({ package_name: 'package', remote_path: '/home/user/package', percent: 10, uploaded_bytes: 1, total_bytes: 10, stage: 'uploading' });
  assert.equal(controller.getSnapshot().task.progress, 100);
  assert.equal(controller.getSnapshot().task.uploadedBytes, 10);
});
