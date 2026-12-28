import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const tauriSource = fs.readFileSync(path.join(repoRoot, 'src/adapters/tauri.ts'), 'utf8');
const adapterSource = fs.readFileSync(path.join(repoRoot, 'src/offline/adapter/workspace-api.ts'), 'utf8');

/** 从 tauri.ts 的 api 对象里提取全部接口名（含 `name,` 简写形式）。 */
function extractTauriApiMethods(source) {
  const declarationIndex = source.indexOf('export const api');

  assert.ok(declarationIndex >= 0, '未找到 tauri api 定义');

  // api 对象是该文件最后一段，声明之后的两个空格缩进成员即为接口名。
  const body = source.slice(declarationIndex);
  const names = new Set();

  for (const match of body.matchAll(/^ {2}([a-zA-Z0-9_]+)\s*[,:]/gm)) {
    names.add(match[1]);
  }

  return names;
}

/** 提取适配器的接口名清单（按方括号配对，避免被 `as const` 之类后缀误导）。 */
function extractStringArray(source, exportName) {
  const declarationIndex = source.indexOf(`const ${exportName}`);

  assert.ok(declarationIndex >= 0, `未找到接口清单: ${exportName}`);

  const openIndex = source.indexOf('[', declarationIndex);

  assert.ok(openIndex >= 0, `未找到 ${exportName} 的数组起始位置`);

  let depth = 0;
  let closeIndex = -1;

  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];

    if (char === '[') {
      depth += 1;
    } else if (char === ']') {
      depth -= 1;

      if (depth === 0) {
        closeIndex = index;
        break;
      }
    }
  }

  assert.ok(closeIndex > openIndex, `未找到 ${exportName} 的数组结束位置`);

  const body = source.slice(openIndex + 1, closeIndex);

  return new Set([...body.matchAll(/'([^']+)'|"([^"]+)"/g)].map((item) => item[1] ?? item[2]));
}

// 离线实现和明确拒绝均由工作区适配器处理。
function extractWorkspaceHandledMethods(source) {
  return new Set([
    ...extractStringArray(source, 'WORKSPACE_OVERRIDE_METHODS'),
    ...extractStringArray(source, 'UNSUPPORTED_METHODS'),
  ]);
}

// 每个 tauri 接口都需要离线处理或显式转发，漏掉的接口在离线模式下会直接打到设备。
test('workspace adapter covers every tauri api method', () => {
  const methods = extractTauriApiMethods(tauriSource);
  const handled = extractWorkspaceHandledMethods(adapterSource);
  const delegated = extractStringArray(adapterSource, 'DELEGATED_API_METHODS');

  assert.ok(methods.size > 100, `tauri 接口数量异常: ${methods.size}`);

  const missing = [...methods].filter((method) => !handled.has(method) && !delegated.has(method));

  assert.deepEqual(missing, [], `以下接口未声明离线处理或转发：${missing.join('、')}`);
});

// 离线处理与转发必须互斥，避免同一接口同时存在两套语义。
test('workspace adapter handled and delegated methods are disjoint', () => {
  const handled = extractWorkspaceHandledMethods(adapterSource);
  const delegated = extractStringArray(adapterSource, 'DELEGATED_API_METHODS');
  const both = [...handled].filter((method) => delegated.has(method));

  assert.deepEqual(both, [], `以下接口同时出现在两个清单里：${both.join('、')}`);
});

// 清单里不得出现 tauri 不存在的接口名（拼错会静默失效）。
test('workspace adapter lists only known tauri api methods', () => {
  const methods = extractTauriApiMethods(tauriSource);
  const handled = extractWorkspaceHandledMethods(adapterSource);
  const delegated = extractStringArray(adapterSource, 'DELEGATED_API_METHODS');
  const unknown = [...handled, ...delegated].filter((method) => !methods.has(method));

  assert.deepEqual(unknown, [], `以下接口在 tauri api 中不存在：${unknown.join('、')}`);
});

// 运行态控制与明确不支持的接口必须由离线适配器覆盖，不能被转发到设备。
test('runtime control and unsupported methods are overridden', () => {
  const overrides = extractStringArray(adapterSource, 'WORKSPACE_OVERRIDE_METHODS');
  const unsupported = extractStringArray(adapterSource, 'UNSUPPORTED_METHODS');
  assert.ok(unsupported.has('prepareLowerBackupCollection'), '离线工作区必须阻止下发纵密采集资料');
  assert.ok(unsupported.has('reconnectLowerUpdateRuntime'), '离线工作区必须明确拒绝业务连接恢复，避免连接真实下位机');
  assert.ok(unsupported.has('iec104SetCommunicationMode'), '离线只编辑配置，不允许在线切换 IEC104 通信模式');
  for (const method of ['agcSetRemoteOperation', 'avcSetRemoteOperation', 'executeAgvcSetpoint', 'modbusRtuWritePoint', 'listAlarms', 'acknowledgeAlarm']) {
    assert.ok(unsupported.has(method), `离线工作区必须明确拒绝 ${method}`);
  }
  const required = [
    'prepareLowerBackupCollection',
    'reconnectLowerUpdateRuntime',
    'iec104ListLinkChanges',
    'modbusRtuListLinkChanges',
    'modbusTcpListLinkChanges',
    'dlt645ListLinkChanges',
    'dcReadVisiblePoints',
    'startModule',
    'stopModule',
    'iec104StartLink',
    'iec104StopLink',
    'iec104SendTimeSync',
    'modbusRtuStartLink',
    'modbusRtuStopLink',
    'dlt645StartLink',
    'dlt645StopLink',
    'agcStartGroup',
    'agcStopGroup',
    'iec61850ListModels',
    'controlOrchestratorListSequences',
  ];

  for (const method of required) {
    assert.ok(overrides.has(method), `${method} 必须由离线适配器覆盖`);
  }
});

// 本地能力（设置、更新、纵密、.mskcfg 文件读写）必须转发真实实现，离线也要能用。
test('local capability methods are delegated to the real api', () => {
  const delegated = extractStringArray(adapterSource, 'DELEGATED_API_METHODS');
  assert.ok(delegated.has('submitLowerUpdateTask'), '独立宿主机更新任务应使用真实更新能力');
  assert.ok(delegated.has('preflightLowerUpdateTask'), '远程更新上传前应使用真实设备环境预检');
  assert.ok(delegated.has('getLowerUpdateTask'), '离线工作区也应能恢复查询已提交的宿主机任务');
  assert.ok(delegated.has('closeLowerUpdateTask'), '结束未受理任务应通过真实设备接口阻止迟到提交');
  const required = [
    'loadAppSettings',
    'saveAppSetting',
    'getRuntimePaths',
    'openRuntimeDirectory',
    'checkLowerUpdate',
    'downloadLowerUpdate',
    'getLowerUpdateCredentials',
    'saveLowerUpdateConnection',
    'clearLowerUpdateCredentials',
    'getVerticalSecurityStatus',
    'getVerticalSecurityNetwork',
    'configureVerticalSecurityAccessPath',
    'getVerticalSecurityLoginCapabilities',
    'getVerticalSecurityCertificateProfile',
    'useBuiltinVerticalSecurityCertificates',
    'configureVerticalSecurityCertificateProfile',
    'selectVerticalSecurityCertificate',
    'loginVerticalSecurity',
    'loginVerticalSecurityOneClick',
    'cancelVerticalSecurityLogin',
    'logoutVerticalSecurity',
    'isVerticalSecurityLoginActive',
    'changeVerticalSecurityPassword',
    'runVerticalSecurityOperator',
    'saveFullConfigExport',
    'loadFullConfigExport',
  ];

  for (const method of required) {
    assert.ok(delegated.has(method), `${method} 必须转发真实实现`);
  }
});
