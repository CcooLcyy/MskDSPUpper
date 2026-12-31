import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createModuleActionScope, createModuleOpsRequestScope, moduleActionKey, verifyModuleSession,
} from '../../src/utils/module-ops-request.ts';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

// 验证旧请求成功晚于新请求时不能作为有效结果返回。
test('new request abandons old success without clearing new request', async () => {
  const scope = createModuleOpsRequestScope();
  const old = deferred();
  const pending = scope.run(() => old.promise);
  const next = scope.run(async () => '新列表');
  old.resolve('旧列表');
  assert.deepEqual(await pending, { current: false });
  assert.deepEqual(await next, { current: true, value: '新列表' });
});

// 验证地址、模式切换或离开页面可以立刻结束等待，且旧失败不冒泡。
test('cancel releases a hanging request and ignores its later rejection', async () => {
  const scope = createModuleOpsRequestScope();
  const old = deferred();
  const pending = scope.run(() => old.promise);
  scope.cancel();
  assert.deepEqual(await pending, { current: false });
  old.reject(new Error('旧失败'));
  await Promise.resolve();
  assert.deepEqual(await scope.run(async () => '恢复'), { current: true, value: '恢复' });
});

// 验证整次操作只有一个超时预算，超时后旧结果失效且可以重试。
test('direct operation times out and can recover', async () => {
  const scope = createModuleOpsRequestScope();
  const old = deferred();
  await assert.rejects(scope.run(() => old.promise, 10), /无法连接.*超时/);
  old.resolve('迟到列表');
  assert.deepEqual(await scope.run(async () => '重试成功'), { current: true, value: '重试成功' });
});

// 验证取消信号阻止旧连接继续调用后续读取步骤。
test('cancel prevents the next stage of an old operation', async () => {
  const scope = createModuleOpsRequestScope();
  const old = deferred();
  let reads = 0;
  const pending = scope.run(async signal => {
    await old.promise;
    signal.throwIfAborted();
    reads += 1;
  });
  scope.cancel();
  old.resolve();
  await pending;
  await Promise.resolve();
  assert.equal(reads, 0);
});

// 验证现场超时预算不会自动应用到平台远程请求。
test('remote operation retains its own timeout policy', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const scope = createModuleOpsRequestScope();
  const remote = deferred();
  const pending = scope.run(() => remote.promise);
  context.mock.timers.tick(6000);
  remote.resolve('远程列表');
  assert.deepEqual(await pending, { current: true, value: '远程列表' });
});

const direct = { remote: false, address: '192.0.2.1:17000' };
const status = {
  remote: false, manager_addr: direct.address, runtime_generation: '9007199254740993',
  active: false, endpoint: null, device_id: null,
};

// 直连的 active 恒为 false。列表归属由实际地址与字符串代次共同确定。
test('a direct list must belong to the requested address and one generation', () => {
  const generation = verifyModuleSession(direct, status);
  assert.equal(generation, '9007199254740993');
  assert.equal(verifyModuleSession(direct, status, generation), generation);
  assert.throws(() => verifyModuleSession({ ...direct, address: '192.0.2.2:17000' }, status), /设备连接/);
  for (const value of [undefined, '', 12, '9007199254740992']) {
    assert.throws(() => verifyModuleSession(direct, { ...status, runtime_generation: value }, generation), /设备连接/);
  }
  assert.throws(() => verifyModuleSession(direct, { ...status, runtime_generation: undefined }), /设备连接/);
});

// 跨平台的同名设备、失效隧道、保留在后台的直连地址都不能替代已选择的远程 DSP。
test('a remote list requires its original active platform and device', () => {
  const remote = { remote: true, endpoint: 'https://platform.example', deviceId: 'device-1' };
  const live = { ...status, remote: true, active: true, endpoint: remote.endpoint, device_id: remote.deviceId };
  assert.equal(verifyModuleSession(remote, live), status.runtime_generation);
  assert.throws(() => verifyModuleSession(direct, live), /设备连接/);
  for (const change of [{ remote: false }, { active: false }, { endpoint: 'https://other.example' }, { device_id: 'device-2' }]) {
    assert.throws(() => verifyModuleSession(remote, { ...live, ...change }), /设备连接/);
  }
});

// 只锁同一设备上的同一模块。回执和回读之间切页也不能重复执行。
test('module actions stay exclusive through the active page readback', async () => {
  const scope = createModuleActionScope();
  const receipt = deferred();
  const reading = deferred();
  const readback = deferred();
  const key = moduleActionKey(direct, 'AGC');
  const calls = [];
  const duplicate = () => scope.run({ ...direct }, 'AGC', async () => { calls.push('重复'); });
  const unsubscribe = scope.subscribe(() => {});
  const first = scope.run(direct, 'AGC', async () => { calls.push('启动'); await receipt.promise; });
  await duplicate();
  await scope.run(direct, 'AVC', async () => { calls.push('其他模块'); });
  await scope.run({ ...direct, address: '192.0.2.2:17000' }, 'AGC', async () => { calls.push('其他设备'); });
  unsubscribe();
  const stop = scope.subscribe(async (keys, target) => {
    if (!target) return;
    assert.deepEqual(target, direct);
    assert.ok(keys.has(key));
    reading.resolve();
    await readback.promise;
  });
  assert.ok(scope.snapshot().has(key));
  receipt.resolve();
  await reading.promise;
  await duplicate();
  assert.deepEqual(calls, ['启动', '其他模块', '其他设备']);
  readback.resolve();
  await first;
  stop();
  assert.equal(scope.snapshot().size, 0);
  await scope.run(direct, 'AGC', async () => { calls.push('停止'); });
  assert.equal(calls.at(-1), '停止');
});

test('a lost receipt triggers a status read without resending the command', async () => {
  const scope = createModuleActionScope();
  const calls = [];
  const stop = scope.subscribe((_, target) => { if (target) calls.push('核对'); });
  await assert.rejects(scope.run(direct, 'AGC', async () => {
    calls.push('停止');
    throw new Error('未确认');
  }), /未确认/);
  stop();
  assert.deepEqual(calls, ['停止', '核对']);
  assert.equal(scope.snapshot().size, 0);
});
