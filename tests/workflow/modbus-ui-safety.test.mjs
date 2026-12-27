import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const modbusSource = readFileSync(new URL('../../src/pages/ModbusRTU/index.tsx', import.meta.url), 'utf8');
const modbusRulesSource = readFileSync(new URL('../../src/pages/ModbusRTU/modbus-form-rules.ts', import.meta.url), 'utf8');
const mqttPanelSource = readFileSync(
  new URL('../../src/pages/ModbusRTU/components/MqttConfigPanel.tsx', import.meta.url),
  'utf8',
);
const browserAdapterSource = readFileSync(new URL('../../src/adapters/browser.ts', import.meta.url), 'utf8');

// 验证 MQTT UART 新建与缺省提交共用请求超时，编辑保留原值，字节和帧超时不变。
test('Modbus MQTT UART defaults match the module contract', () => {
  assert.match(modbusSource, /const DEFAULT_MQTT_UART_REQUEST_TIMEOUT_MS = 2000;/);
  assert.match(modbusSource, /request_timeout_ms:\s*DEFAULT_MQTT_UART_REQUEST_TIMEOUT_MS,/);
  assert.match(modbusSource, /request_timeout_ms:\s*c\.request_timeout_ms,/);
  assert.match(modbusSource, /request_timeout_ms:\s*values\.request_timeout_ms \?\? DEFAULT_MQTT_UART_REQUEST_TIMEOUT_MS,/);
  assert.match(modbusSource, /serial_byte_timeout_ms:\s*100/);
  assert.match(modbusSource, /serial_frame_timeout_ms:\s*100/);
});

// 验证切换连接时使用请求序号保护，旧点表响应不能覆盖当前连接。
test('Modbus point table loading ignores stale connection responses', () => {
  assert.match(modbusSource, /pointLoadRequestRef/);
  assert.match(modbusSource, /usePointSource\(\{[\s\S]*?request: pointLoadRequestRef/);
  const source = readFileSync(new URL('../../src/components/protocol/use-point-source.ts', import.meta.url), 'utf8');
  assert.match(source, /if \(id !== request\.current \|\| !owner\?\.isCurrent\(\)\) return/);
  assert.match(source, /pending.current !== job \|\| !owner.isCurrent\(\) \|\| base.id !== request.current/);
  assert.match(source, /if \(canAct && owner.isCurrent\(\) && request.current === job.id\) job.action\(\)/);
});

// 验证连接和点位保存具有显式提交状态，避免重复发送配置请求。
test('Modbus modal submissions expose busy state', () => {
  assert.match(modbusSource, /confirmLoading=\{linkSubmitting\}/);
  assert.match(modbusSource, /confirmLoading=\{pointSubmitting\}/);
});

test('Modbus 点表支持复制点位并递增地址', () => {
  assert.match(modbusSource, /const openCopyPoint = useCallback/);
  assert.match(modbusSource, /tag: point\.tag/);
  assert.match(modbusSource, /useEffect\(\(\) => \{[\s\S]*pointForm\.setFields\(\[\{ name: 'tag', errors: \['Tag 已存在'\] \}\]\)/);
  assert.match(modbusSource, /getNextDuplicatePointAddress\(point, points\)/);
  assert.match(modbusSource, /onCopy=\{\(index\) => openCopyPoint\(index\)\}/);
});

test('Modbus 点表允许 0x05 写单线圈和 0x06 BOOL 写单寄存器', () => {
  assert.match(modbusRulesSource, /WRITE_SINGLE_COIL:\s*6/);
  assert.match(modbusSource, /0x05 写单线圈/);
  assert.match(modbusSource, /getAllowedRegCountsForFunction\(value, nextType\)/);
  assert.match(modbusSource, /getAllowedRegCountsForFunction\(pointFunction, value\)/);
});

// 验证打开 Modbus 页面不会静默覆盖模块 MQTT 全局配置。
test('Modbus MQTT config is only written after explicit submit', () => {
  assert.doesNotMatch(mqttPanelSource, /syncDefaultConfig/);
  assert.doesNotMatch(mqttPanelSource, /void\s+syncDefaultConfig\(\)/);
  assert.match(mqttPanelSource, /await api\.modbusRtuUpdateConfig\(payload\)/);
});

// 验证浏览器开发 mock 与 Modbus protobuf 的停止/运行状态枚举一致。
test('browser Modbus mock uses the protocol link state enum', () => {
  assert.match(browserAdapterSource, /modbusRtuStartLink: async \(connName: string\) => setLinkState\(modbusLinks, connName, 2\)/);
  assert.match(browserAdapterSource, /modbusRtuStopLink: async \(connName: string\) => setLinkState\(modbusLinks, connName, 1\)/);
});
