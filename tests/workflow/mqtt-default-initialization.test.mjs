import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { confirmedMqttConfig, initializeMqttConfig } from '../../src/utils/mqtt-initialization.ts';

const modbusPanel = readFileSync(
  new URL('../../src/pages/ModbusRTU/components/MqttConfigPanel.tsx', import.meta.url),
  'utf8',
);
const dlt645Panel = readFileSync(
  new URL('../../src/pages/DLT645/components/MqttConfigPanel.tsx', import.meta.url),
  'utf8',
);
const mqttInitializer = readFileSync(
  new URL('../../src/utils/mqtt-initialization.ts', import.meta.url),
  'utf8',
);
const tauriAdapter = readFileSync(new URL('../../src/adapters/tauri.ts', import.meta.url), 'utf8');
const browserAdapter = readFileSync(new URL('../../src/adapters/browser.ts', import.meta.url), 'utf8');

// 验证 MQTT 初始化先查询模块端状态，而不是直接覆盖已有配置。
test('Modbus and DLT645 panels use conditional MQTT initialization', () => {
  assert.match(modbusPanel, /initializeMqttConfig/);
  assert.match(modbusPanel, /getConfig:\s*api\.modbusRtuGetConfig/);
  assert.doesNotMatch(modbusPanel, /syncDefaultConfig/);
  assert.match(dlt645Panel, /initializeMqttConfig/);
  assert.match(dlt645Panel, /getConfig:\s*api\.dlt645GetConfig/);
  assert.doesNotMatch(dlt645Panel, /syncDefaultConfig/);
});

// 验证模块地址未就绪或请求暂时失败时会有限重试，并保留中文诊断信息。
test('MQTT initialization retries transient failures with a bounded policy', () => {
  assert.match(mqttInitializer, /maxAttempts/);
  assert.match(mqttInitializer, /retryDelayMs/);
  assert.match(mqttInitializer, /初始化 MQTT 默认配置失败/);
});

// 验证 Tauri 与浏览器适配器都暴露 MQTT 配置查询能力。
test('MQTT config query is available in both adapters', () => {
  assert.match(tauriAdapter, /modbusRtuGetConfig/);
  assert.match(tauriAdapter, /dlt645GetConfig/);
  assert.match(browserAdapter, /modbusRtuGetConfig/);
  assert.match(browserAdapter, /dlt645GetConfig/);
});

// 验证现有 Modbus 页面安全约束仍保留：默认值只在初始化流程确认缺失后下发。
test('Modbus MQTT defaults are still submitted through the explicit update API', () => {
  assert.match(modbusPanel, /await api\.modbusRtuUpdateConfig\(payload\)/);
  assert.match(modbusPanel, /saveStoredMqttConfig/);
});

function initialization(overrides) {
  return initializeMqttConfig({
    defaultConfig: { host: '默认配置' }, storedConfig: null,
    maxAttempts: 3, sleep: async () => {},
    getConfig: async () => ({ configured: false, mqtt: null }),
    updateConfig: async () => assert.fail('不应向设备写入配置'),
    ...overrides,
  });
}

test('MQTT 读取失败、错误响应或切页取消均不会用默认值写入设备', async () => {
  for (const getConfig of [
    async () => { throw new Error('连接中断'); },
    async () => ({ configured: true, mqtt: null }),
    async () => ({}),
  ]) {
    await assert.rejects(initialization({ getConfig }), /初始化 MQTT 默认配置失败/);
  }
  let left = false;
  const cancelled = await initialization({
    refreshRuntime: async () => { left = true; },
    isCancelled: () => left,
    getConfig: async () => assert.fail('已离开页面，不能再读取下一台设备'),
  });
  assert.equal(cancelled.cancelled, true);
  const stale = await initialization({ isWriteBlocked: () => true });
  assert.equal(stale.missing, true);
});

test('MQTT 确认缺失后只写一次，写入失败不重放，手动重读不会补写', async () => {
  const writeGuard = { unconfirmed: false };
  let writes = 0;
  let reads = 0;
  await assert.rejects(initialization({
    writeGuard,
    getConfig: async () => {
      if (++reads === 1) throw new Error('瞬时读取失败');
      return { configured: false, mqtt: null };
    },
    updateConfig: async () => { writes++; throw new Error('未收到写入结果'); },
  }), /未收到写入结果/);
  assert.equal(reads, 2);
  assert.equal(writes, 1);
  // 切走再切回同一设备的页面，旧写入回执未知时仍只读。
  assert.equal((await initialization({ writeGuard })).missing, true);
  const missing = await initialization({ readOnly: true });
  assert.equal(missing.initialized, false);
  assert.equal(missing.missing, true);
  const saved = { host: '模块端配置' };
  const loaded = await initialization({ writeGuard, readOnly: true, getConfig: async () => ({ configured: true, mqtt: saved }) });
  assert.deepEqual(loaded.config, saved);
  assert.equal(writeGuard.unconfirmed, false);
  const initial = await initialization({ writeGuard, updateConfig: async () => { writes++; return { ok: true, message: '' }; } });
  assert.equal(initial.initialized, true);
  assert.equal(writes, 2);
});

test('获取远程配置时只将明确未配置识别为空，格式错误阻止导出', () => {
  assert.equal(confirmedMqttConfig({ configured: false, mqtt: null }), null);
  assert.throws(() => confirmedMqttConfig({ configured: true, mqtt: null }), /未提供/);
  assert.throws(() => confirmedMqttConfig({}), /配置状态/);
});

test('平台远程初始化不使用其他设备的缓存，不叠加重试，缺失时只提供待确认的默认值', async () => {
  const platformRemote = true;
  const storedConfig = { host: '上一台设备', password: 'fixture' };
  const result = await initialization({ platformRemote, storedConfig });
  assert.deepEqual(result, { config: { host: '默认配置' }, initialized: false, missing: true });
  let reads = 0;
  await assert.rejects(initialization({ platformRemote, storedConfig, getConfig: async () => {
    reads++;
    throw new Error('服务未授权');
  } }), /服务未授权/);
  assert.equal(reads, 1);
  const saved = { host: '当前设备' };
  const loaded = await initialization({ platformRemote, storedConfig, getConfig: async () => ({ configured: true, mqtt: saved }) });
  assert.equal(loaded.config, saved);
});

test('MQTT 模块明确拒绝写入时不计为初始化成功，也不自动重发', async () => {
  const writeGuard = { unconfirmed: false };
  let writes = 0;
  const updateConfig = async () => { writes++; return { ok: false, message: '模块拒绝写入' }; };
  await assert.rejects(initialization({ updateConfig: async () => undefined }), /模块未确认 MQTT 配置已保存/);
  await assert.rejects(initialization({ writeGuard, updateConfig }), /模块拒绝写入/);
  assert.equal((await initialization({ writeGuard, updateConfig })).missing, true);
  assert.equal(writes, 1);
});
