import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const listSource = readFileSync(new URL('../../src/components/protocol/ProtocolConnectionList.tsx', import.meta.url), 'utf8');
const iec104Source = readFileSync(new URL('../../src/pages/IEC104/index.tsx', import.meta.url), 'utf8');
const iec104ConnectionPickerSource = readFileSync(new URL('../../src/pages/IEC104/ConnectionPicker.tsx', import.meta.url), 'utf8');
const iec61850Source = readFileSync(new URL('../../src/pages/IEC61850/index.tsx', import.meta.url), 'utf8');
const modbusSource = readFileSync(new URL('../../src/pages/ModbusRTU/index.tsx', import.meta.url), 'utf8');
const dlt645Source = readFileSync(new URL('../../src/pages/DLT645/index.tsx', import.meta.url), 'utf8');
const typesSource = readFileSync(new URL('../../src/adapters/types.ts', import.meta.url), 'utf8');
const refreshSource = readFileSync(new URL('../../src/components/protocol/use-protocol-links.ts', import.meta.url), 'utf8');

// 验证公共连接列表支持独立于功能运行状态的通信状态点和悬浮提示。
test('协议连接列表使用独立通信状态颜色', () => {
  assert.match(listSource, /getConnectionStateColor\?:/);
  assert.match(listSource, /getConnectionStateLabel\?:/);
  assert.match(listSource, /getConnectionStateColor\?\.\(item\)/);
  assert.match(listSource, /getConnectionStateLabel\?\.\(item\) \?\? getStateLabel\?\.\(item\)/);
  assert.match(listSource, /aria-label=\{stateLabel\}/);
  assert.match(listSource, /display: 'inline-block'/);
});

// 验证 IEC104 页面按 TCP 会话状态显示连接点，并及时、串行地刷新状态。
test('IEC104 页面按 TCP 状态显示连接点并自动刷新', () => {
  assert.match(typesSource, /connection_state: number/);
  assert.match(iec104Source, /CONNECTION_STATE_COLOR_MAP/);
  assert.match(iec104Source, /3: '#4caf50'/);
  assert.match(iec104Source, /2: '#faad14'/);
  assert.match(iec104Source, /1: '#f5222d'/);
  assert.match(iec104Source, /0: '#8c8c8c'/);
  assert.match(iec104Source, /getConnectionStateColor=\{\(item\) => CONNECTION_STATE_COLOR_MAP\[item\.connection_state\]/);
  assert.match(iec104Source, /getConnectionStateLabel=\{\(item\) => CONNECTION_STATE_LABEL_MAP\[item\.connection_state\]/);
  assert.match(iec104Source, /getStateLabel=\{\(item\) => STATE_MAP\[item\.state\]\?\.label/);
  assert.match(iec104Source, /useProtocolLinks\(\s*readLinkChanges, 3000, setSelectedConn, writing, true/);
  assert.match(refreshSource, /createLinkReader\(/);
  assert.match(refreshSource, /window\.setTimeout\(refreshWhenActive, refreshDelay\(intervalMs, failures\)\)/);
  assert.match(refreshSource, /window\.addEventListener\('focus', refreshWhenActive\)/);
  assert.match(refreshSource, /document\.addEventListener\('visibilitychange', refreshWhenVisible\)/);
  assert.match(refreshSource, /setLinks\(\(current\) => current\.map\(\(link\) => \(\{ \.\.\.link, connection_state: 0 \}\)\)\)/);
  assert.match(iec104Source, /连接功能已启动/);
});

test('IEC104 点表和连接选择器使用带 TCP 状态说明的状态点', () => {
  assert.match(iec104Source, /const getConnectionStateColor = [^;]+CONNECTION_STATE_COLOR_MAP\[[^\]]*link\.connection_state\]/);
  assert.match(iec104Source, /const getConnectionStateLabel = [^;]+CONNECTION_STATE_LABEL_MAP\[link\.connection_state\]/);
  assert.match(iec104Source, /<Iec104ConnectionStatusDot\s+color=\{getConnectionStateColor\(selectedLink\)\}\s+label=\{getConnectionStateLabel\(selectedLink\)\}\s*\/>/);
  assert.match(iec104ConnectionPickerSource, /<Iec104ConnectionStatusDot color=\{getConnectionStateColor\(link\)\} label=\{getConnectionStateLabel\(link\)\}/);
  assert.match(iec104ConnectionPickerSource, /<Tooltip title=\{label\}>\s*<span[^>]*role="img"\s+aria-label=\{label\}/);
});

test('IEC104 通过切换连接按钮打开选择器，只有选择连接才切换点表', () => {
  assert.match(iec104Source, /\[connectionPickerOpen, setConnectionPickerOpen\] = useState\(false\)/);
  assert.match(iec104Source, /onClick=\{\(\) => \{\s*setConnectionDetailsOpen\(false\);\s*setPointDeleteConfirmMode\(null\);\s*setConnectionPickerOpen\(true\);\s*\}\}>\s*切换连接\s*<\/Button>/);
  const picker = iec104Source.match(/<Iec104ConnectionPicker\b[\s\S]*?\/>/)?.[0];
  assert.ok(picker, '点表必须接入连接选择器');
  assert.match(picker, /open=\{currentView === 'config' && connectionPickerOpen\}/);
  assert.match(picker, /selectedConn=\{selectedConn\}/);
  assert.match(picker, /onSelect=\{handleSelectConnection\}/);
  assert.match(picker, /onClose=\{\(\) => setConnectionPickerOpen\(false\)\}/);
  const selectConnection = iec104Source.match(/const handleSelectConnection = useCallback\([\s\S]*?\n  \},/)?.[0];
  assert.ok(selectConnection, '缺少切换连接处理器');
  assert.match(selectConnection, /setSelectedConn\(connName\);\s*setConnectionPickerOpen\(false\);/);
  assert.match(iec104ConnectionPickerSource, /onClick=\{\(\) => onSelect\(name\)\}/);
  assert.match(iec104ConnectionPickerSource, /onCancel=\{onClose\}/);
  assert.match(iec104ConnectionPickerSource, /onClick=\{onClose\}>\s*返回点表\s*<\/Button>/);
});

// 验证 IEC61850 页面依据任一已连接 MMS 通道显示绿色状态点。
test('IEC61850 页面按 MMS 通道状态显示通信状态点', () => {
  assert.match(iec61850Source, /CHANNEL_STATE_CONNECTED = 4/);
  assert.match(iec61850Source, /some\(\(channel\) => channel\.state === CHANNEL_STATE_CONNECTED\)/);
  assert.match(iec61850Source, /getIedConnectionState/);
});

// 验证 ModbusRTU 与 DLT645 运行中的状态点按最近一轮现场抄读健康状态显示，并保持三秒刷新。
test('ModbusRTU 与 DLT645 使用通信健康状态点并每三秒刷新', () => {
  for (const source of [modbusSource, dlt645Source]) {
    assert.match(source, /communication_state/);
    assert.match(source, /getConnectionStateColor=\{\(item\) => item\.state === 2/);
    assert.match(source, /getConnectionStateLabel=\{\(item\) => item\.state === 2/);
    assert.match(source, /useProtocolLinks\(\s*readLinkChanges, 3000, setSelectedConn, writing/);
  }
  assert.match(modbusSource, /0: '等待首轮抄读'/);
  assert.match(modbusSource, /2: '本轮无有效数据'/);
  assert.match(dlt645Source, /0: '等待首轮抄读'/);
  assert.match(dlt645Source, /2: '本轮无有效数据'/);
});
