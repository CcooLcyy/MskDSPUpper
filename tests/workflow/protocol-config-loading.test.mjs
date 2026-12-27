import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const iec104Source = readFileSync(new URL('../../src/pages/IEC104/index.tsx', import.meta.url), 'utf8');
const modbusSource = readFileSync(new URL('../../src/pages/ModbusRTU/index.tsx', import.meta.url), 'utf8');
const tcpSource = readFileSync(new URL('../../src/pages/ModbusTCP/index.tsx', import.meta.url), 'utf8');
const dlt645Source = readFileSync(new URL('../../src/pages/DLT645/index.tsx', import.meta.url), 'utf8');

// 验证点表 RPC 失败会显示明确错误，不会静默伪装成空配置。
test('protocol pages report point table loading failures', () => {
  assert.match(iec104Source, /加载 IEC104 点表失败/);
  assert.match(modbusSource, /加载 ModbusRTU 点表失败/);
  assert.match(tcpSource, /加载 ModbusTCP 点表失败/);
  assert.match(dlt645Source, /加载 DLT645 点表失败/);
});

test('四个协议只在连接与点表均已确认后开放点位编辑', () => {
  for (const page of [iec104Source, modbusSource, tcpSource, dlt645Source]) {
    assert.match(page, /usePointTableRead\(/);
    assert.match(page, /<ProtocolReadBoundary[\s\S]*?error=\{refreshError\}/);
    assert.match(page, /<ProtocolReadBoundary[\s\S]*?error=\{pointTableError\}/);
    assert.match(page, /!linksReady \|\| !pointTableReady/);
    assert.match(page, /usePointSource\(\{/);
    assert.match(page, /markPointTableFailure, readPoints,/);
  }
  const source = readFileSync(new URL('../../src/components/protocol/use-point-source.ts', import.meta.url), 'utf8');
  assert.match(source, /checkPointTable\(first, name, false\)/);
  assert.match(source, /checkPointTable\(table, owner.connName, true, base.first.page\?\.revision\)/);
  const validation = readFileSync(new URL('../../src/components/protocol/point-page.ts', import.meta.url), 'utf8');
  assert.match(validation, /if \(table\.conn_name !== name\) throw/);
});

test('未确认时不挂载空表或新增引导，有上次结果时显示重试并保留表格', () => {
  const source = readFileSync(new URL('../../src/components/protocol/ProtocolReadBoundary.tsx', import.meta.url), 'utf8');
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    require: name => name === 'react/jsx-runtime'
      ? { jsx, jsxs: jsx, Fragment: 'fragment' }
      : { default: 'read-state', __esModule: true },
  };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023 },
  }).outputText, context);
  const retry = () => {};
  const render = (loading, error, hasData, loadingText) => {
    const node = context.exports.default({ label: '点表', loading, loadingText, error, hasData, onRetry: retry, children: '表格' });
    return [node?.type === 'fragment' ? node.props.children : node].flat().filter(Boolean);
  };
  for (const [loading, error] of [[true, null], [false, '读取失败'], [true, '读取失败']]) {
    const output = render(loading, error, false);
    assert.equal(output.length, 1);
    assert.equal(output[0].type, 'read-state');
    assert.equal(output[0].props.onRetry, retry);
  }
  assert.deepEqual(render(false, null, false), ['表格']);
  const recovering = render(true, null, false, '正在恢复连接 101/134');
  assert.equal(recovering.length, 1);
  assert.equal(recovering[0].props.loadingText, '正在恢复连接 101/134');
  assert.match(modbusSource, /<ProtocolReadBoundary\s+label="Modbus RTU 连接列表"[^>]*loadingText=\{restoreMessage\}/);
  const stale = render(false, '刷新失败', true);
  assert.equal(stale[0].props.stale, true);
  assert.equal(stale[0].props.onRetry, retry);
  assert.equal(stale[1], '表格');
});

test('IEC104 导入先核对标签，旧设备完整读取，读取失败只能重试查询', () => {
  const start = iec104Source.indexOf('const refreshDataBusEndpointOptions');
  const read = iec104Source.slice(start, iec104Source.indexOf('  useEffect(', start));
  assert.match(read, /readDataCenterConnections\(/);
  assert.match(read, /if \(result.status === 'rejected'\) throw/);
  assert.match(read, /const connections = probe\.legacySnapshot/);
  assert.doesNotMatch(read.slice(read.indexOf('const results =')), /return \[\]|setDataBusEndpointOptions\(\[\]\)/);
  const submit = iec104Source.slice(iec104Source.indexOf('const handleImportPointsSubmit'));
  assert.match(submit, /if \(importPaged\)[\s\S]*?queryPointPage\(\{ endpointTags, offset, limit \}\)[\s\S]*?draftTags.has\(row.tag.trim\(\)\)[\s\S]*?if \(expected\.size\) throw[\s\S]*?await runSelectedLinkStopped/);
  assert.match(iec104Source, /onRetry=\{\(\) => void refreshDataBusEndpointOptions\(\)\}/);
  assert.match(iec104Source, /if \(!selectedConn \|\| importSubmitting \|\| importReadBlocked\) return/);
  assert.match(iec104Source, /disabled: importReadBlocked \|\| importSubmitting/);
});

test('IEC104 模拟值和 SOE 读取失败保留结果并提供只读重试', () => {
  const panel = readFileSync(new URL('../../src/pages/IEC104/SoeHistoryPanel.tsx', import.meta.url), 'utf8');
  assert.match(iec104Source, /onRetry=\{retrySimulationRead\}/);
  assert.match(iec104Source, /const simulationReadBlocked = pointWriteBlocked \|\| snapshotLoading \|\| !!snapshotError/);
  assert.match(panel, /if \(busyRef.current\) return/);
  assert.match(panel, /<ProtocolReadBoundary[\s\S]*?error=\{error\}[\s\S]*?hasData=\{rows.length > 0\}/);
  assert.match(panel, /requestIdRef.current \+= 1/);
});
