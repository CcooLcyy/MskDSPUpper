import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dashboardCounts, loadDashboardAfterRunningModules } from '../../src/utils/dashboard-loading.ts';

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, resolve, reject };
};

// 验证运行模块地址尚未刷新时，不会提前请求依赖模块地址的配置。
test('dashboard waits for running module addresses before loading module configuration', async () => {
  const runningModules = deferred();
  const calls = [];
  const loadPromise = loadDashboardAfterRunningModules({
    getModuleInfo: async () => [],
    getRunningModuleInfo: () => runningModules.promise,
    listIec104Links: async () => calls.push('IEC104'),
    listModbusLinks: async () => calls.push('ModbusRTU'),
    listModbusTcpLinks: async () => calls.push('ModbusTCP'),
    listDlt645Links: async () => calls.push('DLT645'),
    listAgcGroups: async () => calls.push('AGC'),
    listRoutes: async () => calls.push('DataCenter'),
  });

  await Promise.resolve();
  assert.deepEqual(calls, []);

  runningModules.resolve([]);
  const result = await loadPromise;

  assert.deepEqual(calls.sort(), ['AGC', 'DLT645', 'DataCenter', 'IEC104', 'ModbusRTU', 'ModbusTCP'].sort());
  assert.equal(result.runningModules.status, 'fulfilled');
});

// 验证运行模块地址刷新失败时跳过所有模块配置请求，并保留失败结果供页面提示。
test('dashboard skips module configuration when running module refresh fails', async () => {
  const calls = [];
  const refreshError = new Error('ModuleManager 不可用');
  const result = await loadDashboardAfterRunningModules({
    getModuleInfo: async () => [],
    getRunningModuleInfo: async () => {
      throw refreshError;
    },
    listIec104Links: async () => calls.push('IEC104'),
    listModbusLinks: async () => calls.push('ModbusRTU'),
    listModbusTcpLinks: async () => calls.push('ModbusTCP'),
    listDlt645Links: async () => calls.push('DLT645'),
    listAgcGroups: async () => calls.push('AGC'),
    listRoutes: async () => calls.push('DataCenter'),
  });

  assert.deepEqual(calls, []);
  assert.equal(result.runningModules.status, 'rejected');
  assert.equal(result.iec104Links.status, 'rejected');
  assert.equal(result.modbusLinks.status, 'rejected');
  assert.equal(result.modbusTcpLinks.status, 'rejected');
  assert.deepEqual(dashboardCounts(result), {
    moduleCount: 0, runningModuleCount: null, protocolLinkCount: null, agcGroupCount: null, routeCount: null,
  });
});

// 验证地址刷新完成后各配置分区仍并发加载，单个失败不会阻断其余结果。
test('dashboard keeps partial configuration results after address refresh', async () => {
  const result = await loadDashboardAfterRunningModules({
    getModuleInfo: async () => [{ module_name: 'ModuleManager' }],
    getRunningModuleInfo: async () => [{ module_name: 'ModbusRTU' }],
    listIec104Links: async () => {
      throw new Error('IEC104 不可用');
    },
    listModbusLinks: async () => [{ conn_name: 'meter-1' }],
    listModbusTcpLinks: async () => [{ conn_name: 'pcs-1' }],
    listDlt645Links: async () => [],
    listAgcGroups: async () => [],
    listRoutes: async () => [{ src: {}, dst: {} }],
  });

  assert.equal(result.iec104Links.status, 'rejected');
  assert.equal(result.modbusLinks.status, 'fulfilled');
  assert.equal(result.routes.status, 'fulfilled');
  assert.deepEqual(dashboardCounts(result), {
    moduleCount: 1, runningModuleCount: 1, protocolLinkCount: null, agcGroupCount: 0, routeCount: 1,
  });
  const recovered = { ...result, iec104Links: { status: 'fulfilled', value: [] } };
  assert.equal(dashboardCounts(recovered).protocolLinkCount, 2);
  assert.deepEqual(dashboardCounts(), {
    moduleCount: null, runningModuleCount: null, protocolLinkCount: null, agcGroupCount: null, routeCount: null,
  });
});

test('总览直接接收服务端计数，成功零值和局部失败可区分', async () => {
  const result = await loadDashboardAfterRunningModules({
    getRunningModuleInfo: async () => [], getModuleInfo: async () => [],
    listIec104Links: async () => 0, listModbusLinks: async () => 2,
    listModbusTcpLinks: async () => 3, listDlt645Links: async () => 4,
    listAgcGroups: async () => 0, listRoutes: async () => 10000,
  });
  assert.equal(dashboardCounts(result).protocolLinkCount, 9);
  assert.equal(dashboardCounts(result).routeCount, 10000);
  assert.equal(dashboardCounts(result).agcGroupCount, 0);
});

test('总览优先给出就绪指标，较慢的统计完整返回前保持未知', async () => {
  const slow = deferred();
  const fast = deferred();
  const snapshots = [];
  const result = loadDashboardAfterRunningModules({
    getRunningModuleInfo: async () => [{}], getModuleInfo: async () => [{}, {}],
    listIec104Links: () => slow.promise, listModbusLinks: async () => 2,
    listModbusTcpLinks: async () => 3, listDlt645Links: async () => 4,
    listAgcGroups: async () => 0, listRoutes: async () => 10000,
  }, { onProgress(snapshot, key) {
    const counts = dashboardCounts(snapshot);
    snapshots.push([key, counts]);
    if (counts.routeCount !== null && counts.agcGroupCount !== null) fast.resolve(counts);
  } });
  const first = await fast.promise;
  assert.equal(snapshots[0][0], 'runningModules');
  assert.equal(snapshots[0][1].runningModuleCount, 1);
  assert.equal(first.protocolLinkCount, null);
  assert.equal(first.agcGroupCount, 0);
  assert.equal(first.routeCount, 10000);
  slow.resolve(1);
  assert.equal(dashboardCounts(await result).protocolLinkCount, 10);
});

test('总览等待模块地址时已换设备，不发起旧目标后续读取', async () => {
  const running = deferred();
  const calls = [];
  let current = true;
  const read = async () => { calls.push('read'); return []; };
  const result = loadDashboardAfterRunningModules({
    getRunningModuleInfo: () => running.promise, getModuleInfo: read,
    listIec104Links: read, listModbusLinks: read, listModbusTcpLinks: read,
    listDlt645Links: read, listAgcGroups: read, listRoutes: read,
  }, { isCurrent: () => current, onProgress: () => calls.push('render') });
  current = false;
  running.resolve([]);
  await assert.rejects(result, /目标已变化/);
  assert.deepEqual(calls, []);
});
