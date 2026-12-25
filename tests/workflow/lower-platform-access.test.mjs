import test from 'node:test';
import assert from 'node:assert/strict';
import * as access from '../../src/utils/lower-platform-access.ts';
const { createPlatformAccessController, platformAccessRequest } = access;

const status = (patch = {}) => ({ enabled: true, platform_target: '60.208.15.90:50000', device_id: 'field-1', token_configured: true,
  ssh_enabled: true, ssh_port: 22, revision: '9007199254740993', online: false, last_error: '',
  connection_generation: '4', manager_address: '192.0.2.1:17000', device_architecture: 'arm64', ...patch });
const form = (patch = {}) => ({ enabled: true, device_id: 'field-1', device_token: '', clear_device_token: false,
  ssh_enabled: true, ssh_port: 22, ...patch });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('factory settings preserve existing token and exact revision without an editable platform address', () => {
  const request = platformAccessRequest(status(), form());
  assert.equal(request.device_token, '');
  assert.equal(request.expected_revision, '9007199254740993');
  assert.equal(request.connection_generation, '4');
  assert.equal(request.manager_address, '192.0.2.1:17000');
  assert.equal('platform_target' in request, false);
  assert.equal(platformAccessRequest(status(), form({ ssh_port: 0 })).ssh_port, 10022);
});
test('identity change and token clearing obey lower device rules', () => {
  assert.throws(() => platformAccessRequest(status(), form({ device_id: 'other' })), /新令牌|清除/);
  assert.throws(() => platformAccessRequest(status(), form({ clear_device_token: true })), /关闭/);
  assert.throws(() => platformAccessRequest(status(), form({ device_token: 'secret', clear_device_token: true })), /同时/);
  assert.throws(() => platformAccessRequest(status(), form({ device_token: 'bad\nsecret' })), /ASCII/);
  assert.throws(() => platformAccessRequest(status(), form({ ssh_port: 65536 })), /端口/);
  assert.throws(() => platformAccessRequest(status(), form({ ssh_port: Number.NaN })), /端口/);
  assert.throws(() => platformAccessRequest(status({ token_configured: false }), form()), /令牌/);
  assert.throws(() => platformAccessRequest(status(), form({ device_id: '' })), /设备 ID/);
  assert.equal(platformAccessRequest(status(), form({ enabled: false, device_id: 'other', clear_device_token: true })).clear_device_token, true);
});
test('save clears the new credential and exposes persistence separately from online status', async () => {
  let captured;
  const controller = createPlatformAccessController({ read: async () => status(), save: async request => { captured = request; return status({ revision: '9007199254740994' }); } });
  await controller.read(); controller.update({ device_token: 'new-secret' }); await controller.save();
  assert.equal(captured.device_token, 'new-secret');
  assert.equal(controller.getSnapshot().form.device_token, '');
  assert.equal(controller.getSnapshot().saved, true);
  assert.equal(controller.getSnapshot().status.online, false);
});
test('device switch ignores pending read and save responses and discards credentials', async () => {
  const pendingRead = deferred(); const pendingSave = deferred();
  let read = () => pendingRead.promise;
  const controller = createPlatformAccessController({ read: () => read(), save: () => pendingSave.promise });
  const oldRead = controller.read(); controller.reset();
  pendingRead.resolve(status()); await oldRead;
  assert.equal(controller.getSnapshot().status, null);
  read = async () => status(); await controller.read(); controller.update({ device_token: 'old-secret' });
  const oldSave = controller.save(); controller.reset(); pendingSave.resolve(status()); await oldSave;
  assert.equal(controller.getSnapshot().status, null); assert.equal(controller.getSnapshot().form.device_token, '');
});
test('revision conflict requires explicit reread and never retries an overwrite', async () => {
  let saves = 0;
  const controller = createPlatformAccessController({ read: async () => status(), save: async () => { saves += 1; throw { kind: 'revision_conflict', message: '配置已变化，请重新读取' }; } });
  await controller.read(); await controller.save(); await controller.save();
  assert.equal(saves, 1); assert.equal(controller.getSnapshot().needsReload, true);
  assert.match(controller.getSnapshot().error, /重新读取/);
});
test('runtime refresh never overwrites an edited credential or applies a stale request after reset', async () => {
  let current = status(); const controller = createPlatformAccessController({ read: async () => current, save: async () => status() });
  await controller.read(); controller.update({ device_token: 'draft-secret', ssh_port: 10022 });
  current = status({ online: true }); await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().status.online, true); assert.equal(controller.getSnapshot().form.device_token, 'draft-secret');
  assert.equal(controller.getSnapshot().form.ssh_port, 10022);
  current = status({ revision: '9007199254740994' }); await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().needsReload, true);
});

test('直连身份只取设备回读，同地址同修订换机时不沿用旧草稿', async () => {
  let current = status();
  const controller = createPlatformAccessController({ read: async () => current });
  await controller.read();
  controller.update({ device_id: 'draft', device_token: 'draft-secret' });
  await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().status.device_id, 'field-1');
  assert.equal(controller.getSnapshot().form.device_id, 'draft');
  current = status({ device_id: 'replacement' });
  await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().status.device_id, 'replacement');
  assert.equal(controller.getSnapshot().form.device_id, 'replacement');
  assert.equal(controller.getSnapshot().form.device_token, '');
  assert.equal(controller.getSnapshot().saved, false);
});

test('设备接入状态读取失败时不再确认上一次的身份，恢复后重新识别', async () => {
  let available = true;
  const controller = createPlatformAccessController({ read: async () => {
    if (!available) throw { kind: 'unavailable', message: '无法连接' };
    return status();
  } });
  await controller.read();
  assert.equal(controller.getSnapshot().statusCurrent, true);
  available = false;
  await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().statusCurrent, false);
  available = true;
  await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().statusCurrent, true);
  assert.equal(controller.getSnapshot().error, null);
});

const preset = () => ({ interface_name: 'eth0.102', gateway: '192.168.2.1', dns_servers: [] });
const legacyNetwork = () => ({ interface_name: 'eth0.105', gateway: '192.168.5.1', dns_servers: ['8.8.8.8'] });

test('仅保存平台参数时保留网络，出口不可用也能备案且刷新不会撤销保存回执', async () => {
  for (const device_architecture of ['arm64', 'x64']) {
    let current = status({ device_architecture, enabled: false, device_id: '', token_configured: false,
      network_config: legacyNetwork(), network_applied: false, network_error: '普通出口不可用' });
    let request;
    const controller = createPlatformAccessController({
      read: async () => current,
      save: async value => {
        request = value;
        current = { ...current, enabled: true, device_id: value.device_id, token_configured: true, revision: '9007199254740994' };
        return current;
      },
    });
    await controller.read();
    controller.update({ enabled: true, device_id: 'registered', device_token: 'once-only' });
    await controller.save('platform');
    assert.equal('network_config' in request, false);
    assert.equal(request.expected_revision, '9007199254740993');
    assert.equal(request.device_id, 'registered');
    assert.equal(request.device_token, 'once-only');
    assert.equal(controller.getSnapshot().form.device_token, '');
    assert.equal(controller.getSnapshot().savedWithNetwork, false);
    await controller.refreshRuntime();
    assert.equal(controller.getSnapshot().saved, true);
    assert.deepEqual(controller.getSnapshot().status.network_config, legacyNetwork());
  }
});

test('仅保存平台参数仍核验设备身份、令牌状态、修订和当前连接', async () => {
  const initial = status({ network_config: preset() });
  for (const patch of [{ device_id: 'other' }, { token_configured: false }, { enabled: false },
    { revision: '9007199254740992' }, { ssh_port: 2222 }, { ssh_enabled: false }, { platform_target: 'other:50000' },
    { network_config: legacyNetwork() },
    { manager_address: 'other:17000' }, { connection_generation: '5' }, { device_architecture: 'x64' }]) {
    const controller = createPlatformAccessController({ read: async () => initial, save: async () => ({ ...initial, ...patch }) });
    await controller.read();
    await controller.save('platform');
    assert.equal(controller.getSnapshot().saved, false);
    assert.equal(controller.getSnapshot().needsReload, true);
  }
  assert.throws(() => platformAccessRequest(initial, form({ device_id: 'new-id' }), 'platform'), /新令牌/);
  const controller = createPlatformAccessController({
    read: async () => initial,
    save: async request => ({ ...initial, device_id: request.device_id }),
  });
  await controller.read();
  await controller.save('platform');
  assert.equal(controller.getSnapshot().saved, true, '重复保存相同配置可以沿用原修订');
  controller.update({ device_id: 'new-id', device_token: 'fixture' });
  await controller.save('platform');
  assert.equal(controller.getSnapshot().needsReload, true, '变更身份却仍回读旧修订时不能宣布成功');
});

test('supported devices always submit the fixed 102 preset with existing DNS regardless of prior config', () => {
  for (const previous of [legacyNetwork(), { interface_name: '', gateway: '', dns_servers: [] }, preset()]) {
    const request = platformAccessRequest(status({ network_config: previous }), form({ enabled: false }));
    assert.deepEqual(request.network_config, preset());
    assert.equal('network_mode' in request, false);
  }
  const mutated = platformAccessRequest(status({ network_config: preset() }), form());
  mutated.network_config.dns_servers.push('9.9.9.9');
  mutated.network_config.gateway = '192.168.2.2';
  assert.deepEqual(platformAccessRequest(status({ network_config: preset() }), form()).network_config, preset());
  assert.equal('network_config' in platformAccessRequest(status(), form()), false);
  assert.equal('network_config' in platformAccessRequest(status({ network_config: null }), form()), false);
});

test('fixed exit is applied only when returned config matches and runtime apply succeeded', () => {
  const applied = status({ network_config: preset(), network_applied: true, network_error: '' });
  assert.equal(access.isOrdinaryNetworkPresetApplied(applied), true);
  for (const patch of [{ network_config: legacyNetwork() }, { network_config: { interface_name: '', gateway: '', dns_servers: [] } },
    { network_config: { ...preset(), dns_servers: ['192.168.2.1'] } }, { network_applied: false }, { network_error: '网络应用失败' }, { network_config: null }]) {
    assert.equal(access.isOrdinaryNetworkPresetApplied({ ...applied, ...patch }), false);
  }
});

test('readback does not create editable network drafts and failed apply preserves platform drafts', async () => {
  let current = status({ network_config: legacyNetwork(), network_applied: true, network_error: '' });
  const controller = createPlatformAccessController({ read: async () => current, save: async () => ({ ...current, network_applied: false, network_error: '网络应用失败', revision: '9007199254740994' }) });
  await controller.read();
  assert.equal('network_config' in controller.getSnapshot().form, false);
  assert.equal('network_mode' in controller.getSnapshot().form, false);
  controller.update({ device_token: 'draft-secret', ssh_port: 10022 });
  current = { ...current, online: true }; await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().form.device_token, 'draft-secret');
  await controller.save();
  assert.equal(controller.getSnapshot().saved, false);
  assert.equal(controller.getSnapshot().form.device_token, 'draft-secret');
  assert.equal(controller.getSnapshot().needsReload, true);
});

test('network RPC failure retains platform draft and requires reread without automatic retry', async () => {
  let writes = 0;
  const controller = createPlatformAccessController({
    read: async () => status({ network_config: preset(), network_applied: true }),
    save: async () => { writes += 1; throw { kind: 'network_apply_failed', message: '网络应用失败，请重新读取' }; },
  });
  await controller.read(); controller.update({ ssh_port: 10022 });
  await controller.save(); await controller.save();
  assert.equal(writes, 1);
  assert.equal(controller.getSnapshot().needsReload, true);
  assert.equal(controller.getSnapshot().saved, false);
  assert.equal(controller.getSnapshot().form.ssh_port, 10022);
});

test('save cannot report success if a supported device returns another config or drops network acknowledgement', async () => {
  for (const returned of [legacyNetwork(), { interface_name: '', gateway: '', dns_servers: [] }, null]) {
    const controller = createPlatformAccessController({ read: async () => status({ network_config: preset(), network_applied: true }),
      save: async () => status({ network_config: returned, network_applied: true, network_error: '' }) });
    await controller.read(); await controller.save();
    assert.equal(controller.getSnapshot().saved, false);
    assert.equal(controller.getSnapshot().needsReload, true);
  }
});

test('runtime mismatch removes earlier success and matching acknowledgement shows successful preset save', async () => {
  let current = status({ network_config: preset(), network_applied: true, network_error: '' });
  const controller = createPlatformAccessController({ read: async () => current, save: async () => current });
  await controller.read(); await controller.save();
  assert.equal(controller.getSnapshot().saved, true);
  current = { ...current, network_config: legacyNetwork() }; await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().saved, false);
});

test('a revised device config shows its pending preset state without overwriting the platform draft', async () => {
  let current = status({ network_config: preset(), network_applied: true, network_error: '' });
  const controller = createPlatformAccessController({ read: async () => current, save: async () => current });
  await controller.read(); await controller.save();
  controller.update({ ssh_port: 10022 });
  current = { ...current, revision: '9007199254740994', network_config: legacyNetwork() };
  await controller.refreshRuntime();
  assert.equal(access.isOrdinaryNetworkPresetApplied(controller.getSnapshot().status), false);
  assert.equal(controller.getSnapshot().needsReload, true);
  assert.equal(controller.getSnapshot().form.ssh_port, 10022);
});

const unmanaged = () => ({ interface_name: '', gateway: '', dns_servers: [] });
test('x64 aliases explicitly clear DSP network state instead of submitting 684 settings', async () => {
  for (const device_architecture of ['x64', 'x86_64', 'amd64']) {
    const initial = status({ device_architecture, network_config: preset(), network_applied: false });
    let captured;
    const controller = createPlatformAccessController({ read: async () => initial,
      save: async request => { captured = request; return { ...initial, network_config: unmanaged(), network_applied: true }; } });
    await controller.read(); await controller.save();
    assert.deepEqual(captured.network_config, unmanaged());
    assert.equal(controller.getSnapshot().saved, true);
    assert.equal(access.isOrdinaryNetworkApplied(controller.getSnapshot().status), true);
    assert.equal(access.isOrdinaryNetworkPresetApplied(controller.getSnapshot().status), false);
  }
});
test('unknown architecture or old network capability sends platform settings only', () => {
  for (const device_architecture of [undefined, '', 'riscv64']) {
    assert.equal('network_config' in platformAccessRequest(status({ device_architecture, network_config: preset() }), form()), false);
  }
  for (const device_architecture of ['arm64', 'aarch64', 'x64']) {
    assert.equal('network_config' in platformAccessRequest(status({ device_architecture, network_config: null }), form()), false);
  }
  assert.deepEqual(platformAccessRequest(status({ device_architecture: 'aarch64', network_config: unmanaged() }), form()).network_config, preset());
});
test('x64 save rejects 684 acknowledgement, missing acknowledgement, apply errors and changed architecture', async () => {
  const initial = status({ device_architecture: 'x64', network_config: unmanaged(), network_applied: true });
  for (const patch of [{ network_config: preset() }, { network_config: null }, { network_applied: false },
    { network_error: '清理失败' }, { device_architecture: 'arm64' }, { device_architecture: undefined }]) {
    const controller = createPlatformAccessController({ read: async () => initial, save: async () => ({ ...initial, ...patch }) });
    await controller.read(); await controller.save();
    assert.equal(controller.getSnapshot().saved, false);
    assert.equal(controller.getSnapshot().needsReload, true);
  }
});
test('same revision architecture changes invalidate saved status and preserve drafts until reread', async () => {
  let current = status({ network_config: preset(), network_applied: true });
  const controller = createPlatformAccessController({ read: async () => current, save: async () => current });
  await controller.read(); await controller.save();
  assert.equal(controller.getSnapshot().saved, true);
  controller.update({ device_token: 'draft-secret' });
  current = { ...current, device_architecture: 'x64', network_config: unmanaged() };
  await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().needsReload, true);
  assert.equal(controller.getSnapshot().saved, false);
  assert.equal(controller.getSnapshot().form.device_token, 'draft-secret');
  await controller.read(); await controller.save();
  assert.equal(controller.getSnapshot().saved, true);
});
test('platform-only save must not accept a newly changed architecture or connection', async () => {
  for (const patch of [{ device_architecture: 'arm64' }, { connection_generation: '5' }, { manager_address: 'other:17000' }]) {
    const initial = status({ device_architecture: undefined, network_config: preset() });
    const controller = createPlatformAccessController({ read: async () => initial, save: async () => ({ ...initial, ...patch }) });
    await controller.read(); await controller.save();
    assert.equal(controller.getSnapshot().saved, false);
    assert.equal(controller.getSnapshot().needsReload, true);
  }
});
test('unknown and legacy devices can save platform parameters without network acknowledgement', async () => {
  for (const patch of [{ device_architecture: undefined, network_config: preset() },
    { device_architecture: 'riscv64', network_config: preset() }, { device_architecture: 'x64', network_config: null },
    { device_architecture: 'arm64', network_config: undefined }]) {
    const initial = status(patch);
    let captured;
    const controller = createPlatformAccessController({ read: async () => initial,
      save: async request => { captured = request; return initial; } });
    await controller.read(); await controller.save();
    assert.equal('network_config' in captured, false);
    assert.equal('device_architecture' in captured, false);
    assert.equal(controller.getSnapshot().saved, true);
  }
});
test('x64 runtime drift clears success while architecture aliases remain equivalent', async () => {
  let current = status({ device_architecture: 'x64', network_config: unmanaged(), network_applied: true });
  const controller = createPlatformAccessController({ read: async () => current, save: async () => current });
  await controller.read(); await controller.save();
  current = { ...current, device_architecture: 'x86_64' };
  await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().saved, true);
  assert.equal(controller.getSnapshot().needsReload, false);
  current = { ...current, network_config: preset() };
  await controller.refreshRuntime();
  assert.equal(controller.getSnapshot().saved, false);
});

test('SSH 默认开启且端口为 10022，重置后恢复默认值', () => {
  const controller = createPlatformAccessController({ read: async () => status(), save: async () => status() });
  assert.equal(controller.getSnapshot().form.ssh_enabled, true);
  assert.equal(controller.getSnapshot().form.ssh_port, 10022);
  controller.update({ ssh_enabled: false, ssh_port: 2222 });
  controller.reset();
  assert.equal(controller.getSnapshot().form.ssh_enabled, true);
  assert.equal(controller.getSnapshot().form.ssh_port, 10022);
});

test('SSH 读取保留显式配置，缺省端口回退到 10022', async () => {
  for (const port of [22, 2222, 0]) {
    const controller = createPlatformAccessController({ read: async () => status({ ssh_enabled: false, ssh_port: port }), save: async () => status() });
    await controller.read();
    const draft = controller.getSnapshot().form;
    assert.equal(draft.ssh_enabled, false);
    assert.equal(draft.ssh_port, port || 10022);
    assert.equal(platformAccessRequest(status(), draft).ssh_enabled, false);
    assert.equal(platformAccessRequest(status(), draft).ssh_port, port || 10022);
  }
});
