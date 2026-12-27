import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/').replace(/\/$/, '');
const output = process.env.MODULE_OPS_UI_OUTPUT || await fs.mkdtemp(path.join(os.tmpdir(), 'mskdsp-module-ops-ui-'));
await fs.mkdir(output, { recursive: true });
const { createServer } = await import(pathToFileURL(root + '/node_modules/vite/dist/node/index.js'));
const { default: react } = await import(pathToFileURL(root + '/node_modules/@vitejs/plugin-react/dist/index.js'));
// 复用已有 Playwright 与浏览器，不向产品添加测试运行时依赖。
const { chromium } = await (process.env.MSKDSP_PLAYWRIGHT_MODULE
  ? import(pathToFileURL(process.env.MSKDSP_PLAYWRIGHT_MODULE)) : import('playwright'));
let component = root + '/src/pages/ModuleOps/index.tsx';
if (process.env.MODULE_OPS_UI_BASELINE) {
  const source = execFileSync('git', ['show', process.env.MODULE_OPS_UI_BASELINE + ':src/pages/ModuleOps/index.tsx'], { cwd: root, encoding: 'utf8' });
  component = path.join(output, 'baseline.tsx').replaceAll('\\', '/');
  await fs.writeFile(component, source.replace(/(['"])(\.{1,2}\/[^'"]+)\1/g, (_match, _quote, relative) => {
    const base = path.resolve(root + '/src/pages/ModuleOps', relative).replaceAll('\\', '/');
    const target = path.extname(base) ? base : [base + '.ts', base + '.tsx', base + '/index.ts'].find(existsSync);
    return JSON.stringify('/@fs/' + target);
  }));
}
const entry = path.join(output, 'entry.tsx');
const mockAdapter = path.join(output, 'adapter.ts').replaceAll('\\', '/');
await fs.writeFile(mockAdapter, `import {invoke} from '@tauri-apps/api/core';
export const resolveApiImplementation=()=>api;
export const api={setManagerAddr:(addr,forceReconnect)=>invoke('set_manager_addr',{addr,forceReconnect}),
getModuleInfo:()=>invoke('get_module_info'),getRunningModuleInfo:()=>invoke('get_running_module_info'),
saveAppSetting:(key,value)=>invoke('save_app_setting',{key,value}),
startModule:moduleInfo=>invoke('start_module',{moduleInfo}),stopModule:moduleInfo=>invoke('stop_module',{moduleInfo})};`);
await fs.writeFile(entry, `import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {MemoryRouter} from 'react-router-dom';
import ModuleOps from ${JSON.stringify('/@fs/' + component)};
import {ConfigBackupMonitor} from ${JSON.stringify('/@fs/' + root + '/src/components/remote/ConfigBackupMonitor.tsx')};
import {FieldRelayMonitor} from ${JSON.stringify('/@fs/' + root + '/src/components/remote/FieldRelayMonitor.tsx')};
import {Iec104FrameMonitorSession} from ${JSON.stringify('/@fs/' + root + '/src/components/remote/Iec104FrameMonitorSession.tsx')};
import {AppModeContext} from ${JSON.stringify('/@fs/' + root + '/src/offline/app-mode-context.ts')};
import {PlatformAuthContext} from ${JSON.stringify('/@fs/' + root + '/src/auth/platform-auth-context.ts')};
const context={mode:'online',desktopRuntime:true,can:(capability:string)=>['module.ops','runtime.control'].includes(capability)};
function Fixture(){
  const [shown,setShown]=useState(true);
  const [owner,setOwner]=useState('fixture');
  const [mode,setMode]=useState('online');
  const [endpoint,setEndpoint]=useState('http://60.208.15.90:50000');
  const [expires,setExpires]=useState(100);
  const [endingSession,setEndingSession]=useState(false);
  const platformAuth = { snapshot: { phase: 'authenticated', owner, endingSession, settings: { grpc_endpoint: endpoint }, status: {username:owner, connection_state:'online', expires_at:expires} } };
  return <PlatformAuthContext.Provider value={platformAuth as any}><AppModeContext.Provider value={{...context,mode} as any}>
    <ConfigBackupMonitor />
    <FieldRelayMonitor />
    <Iec104FrameMonitorSession />
    <button onClick={()=>setShown(false)}>卸载测试页面</button>
    <button onClick={()=>setMode('offline')}>测试进入离线工作区</button>
    <button onClick={()=>setMode('online')}>测试切回在线</button>
    <button onClick={()=>setExpires(value=>value+1)}>测试更新登录期限</button>
    <button onClick={()=>setEndingSession(true)}>测试退出登录</button>
    <button onClick={()=>setOwner(value=>value==='fixture'?'another':'fixture')}>测试切换账号</button>
    <button onClick={()=>setEndpoint('http://other:50000')}>测试切换平台</button>
    {shown&&<ModuleOps/>}
  </AppModeContext.Provider></PlatformAuthContext.Provider>;
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><MemoryRouter><Fixture/></MemoryRouter></React.StrictMode>);
`);
const aliases = {};
for (const name of ['react-dom', 'react', 'react-router-dom', 'antd', '@tauri-apps/api', '@xterm/xterm', '@xterm/addon-fit']) aliases[name] = root + '/node_modules/' + name;
const server = await createServer({ configFile: false, root, plugins: [react(), {
  name: 'module-ops-api-fixture', enforce: 'pre', resolveId(id, importer) {
    const resolved = id.startsWith('.') && importer ? path.resolve(path.dirname(importer), id).replaceAll('\\', '/') : id.replace(/^\/@fs\//, '');
    if ([root + '/src/adapters', root + '/src/adapters/index.ts'].includes(resolved)) return mockAdapter;
  },
}, {
  name: 'module-ops-regression', configureServer(server) {
    server.middlewares.use('/__module-ops-regression', (_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><head><meta charset="utf-8"><script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></head><body><div id="root"></div><script type="module" src=${JSON.stringify('/@fs/' + entry.replaceAll('\\', '/'))}></script></body></html>`);
    });
  },
}], resolve: { alias: aliases }, server: { host: '127.0.0.1', port: 0, fs: { allow: [root, output] } }, logLevel: 'error' });
await server.listen();
let browser;
let page;
const results = [];
const pageErrors = [];
try {
  browser = await chromium.launch({ headless: true, args: ['--disable-gpu', '--no-proxy-server'], ...(process.env.MSKDSP_BROWSER_EXECUTABLE ? { executablePath: process.env.MSKDSP_BROWSER_EXECUTABLE } : {}) });
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    const state = window.__moduleOpsMock = {
      mode: 'success', name: '初始模块', pending: [], calls: [], addresses: [], remote: false, directId: '',
      lookups: [], replies: [], backupQueries: [], deviceQueries: [], directoryQueries: [], frameSwitches: [],
      relaySwitches: [], relayState: 'relaying', platformWrites: [], revision: 1,
      coverage: { schema_version: 2, address_state: 'ready', device_state: 'ready' },
      devices: [
        { device_id: 'fixture-device', display_name: '测试远程设备', device_sn: '00042-X', online: true, allow_grpc: true, allow_ssh: false, services: ['ModuleManager'] },
        { device_id: 'fixture-offline', display_name: '离线设备', device_sn: '', online: false, allow_grpc: true, allow_ssh: false, services: [] },
      ],
    };
    // 按编号搜索后，已注销设备和它最早的备份都在各自的第二页。
    const sources = [
      { ...state.devices[1], backup_count: 1, retired: false },
      ...Array.from({ length: 20 }, (_, i) => ({
        device_id: 'source-' + i, display_name: '同站设备', device_sn: '001-' + String(i + 1).padStart(2, '0'),
        backup_count: 1, retired: false,
      })),
      { device_id: 'retired', device_sn: '001', display_name: '原机', backup_count: 21, retired: true },
    ].map((device, i) => ({ ...device, last_backup_at_ms: 1730000000000 - i * 1000 }));
    const info = () => ({ module_name: state.name, version: { version: '0.0.1' }, lib_name: 'fixture.so', dependencies: [], outer_grpc_server: '192.0.2.1:17001', inner_grpc_server: '' });
    let next = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => ++next, unregisterCallback: () => {},
      invoke: async (command, args) => {
        state.calls.push(command);
        if (command === 'set_config_backup_monitor') state.monitor = args.enabled;
        if (command === 'set_field_relay_monitor') state.relaySwitches.push(args.enabled);
        if (command === 'get_field_relay_status') return {
          state: state.directId ? state.relayState : 'unregistered', device_id: state.directId,
          manager_address: state.addresses.at(-1), connection_generation: state.relayGeneration ?? '1', message: '',
          config_revision: state.relayRevision ?? String(state.revision),
        };
        if (command === 'set_iec104_frame_monitor_enabled') state.frameSwitches.push(args.enabled);
        if (command === 'remote_connection_status') return {
          remote: state.remote, device_id: state.remote ? state.selected : null, active: state.remote,
          endpoint: state.remote ? 'http://60.208.15.90:50000' : null,
          manager_addr: state.addresses.at(-1) ?? '127.0.0.1:17000',
        };
        if (command === 'remote_select_device') { state.remote = true; state.selected = args.deviceId; }
        if (command === 'remote_use_direct') state.remote = false;
        if (command === 'set_manager_addr') state.addresses.push(args.addr);
        if (command === 'list_config_backup_devices') {
          state.deviceQueries.push(args.query);
          const { exclude_device_id, search, offset } = args.query;
          const matches = sources.filter(d => d.device_id !== exclude_device_id
            && [d.device_id, d.device_sn, d.display_name].some(value => value.toLowerCase().includes(search.toLowerCase())));
          return { devices: matches.slice(offset, offset + 20), has_more: matches.length > offset + 20 };
        }
        if (command === 'list_config_backups') {
          state.backupQueries.push(args.query);
          const { device_id, offset } = args.query;
          const source = sources.find(d => d.device_id === device_id);
          if (!source) return { records: state.backedUp && device_id === 'fixture-device' ? [{
            ...state.devices[0], ...state.coverage, snapshot_id: 'own', created_at_ms: 1730000000000, via: 'direct',
            byte_count: 2345, section_count: 6, retired: false,
          }] : [], has_more: false };
          const { backup_count, last_backup_at_ms, ...identity } = source;
          const records = Array.from({ length: backup_count }, (_, i) => ({
            ...identity, ...state.coverage, snapshot_id: device_id + '-' + i, created_at_ms: last_backup_at_ms - i * 1000,
            via: source.retired ? 'relay' : 'direct', byte_count: 2345, section_count: 6,
          }));
          const result = { records: records.slice(offset, offset + 20), has_more: records.length > offset + 20 };
          if (state.delaySource === device_id) return new Promise(resolve => { state.finishSource = () => resolve(result); });
          return result;
        }
        if (command === 'get_config_backup_target' && state.restarting) {
          state.restarting = false;
          throw '目标下位机暂未就绪';
        }
        if (command === 'get_config_backup_target') return {
          ...(state.targetCoverage ?? state.coverage),
          key: { device_id: state.targetId ?? 'fixture-device', generation: state.generation ?? '12',
            remote: state.remote, revision: '1', session: '2' },
          has_backup: Boolean(state.backedUp || state.confirmation),
          synchronized: state.synchronized ?? Boolean(state.backedUp || state.confirmation),
          last_request_id: state.lastId ?? state.confirmation?.request_id,
          last_backup_at_ms: state.backedUp ? 1730000000000 : null, last_via: state.backedUp ? 'direct' : null,
        };
        if (command === 'preview_config_restore') {
          state.preview = args.selection;
          const { include_dispatch, include_vertical } = args.selection;
          return { ...state.coverage, include_dispatch, include_vertical,
            request_id: (include_dispatch || include_vertical ? 'f' : 'e').repeat(32),
            source_sn: args.selection.source_device_id === 'retired' ? '001' : '00042-X', target_sn: '00042-X',
            changes: ['控制组已变更'], network_changed: true };
        }
        if (command === 'apply_config_restore') {
          state.confirmation = args.confirmation;
          if (state.rejectBeforeWrite) throw '恢复请求已被拒绝，请重新预演';
          return { request_id: state.confirmation.request_id, state: state.applyState ?? 'uncertain', extension: state.extension };
        }
        if (command === 'get_config_restore_result') {
          state.lookups.push(args);
          if (state.waitLookup) return new Promise(resolve => {
            state.finishLookup = () => resolve({ request_id: args.requestId, state: 'rolled_back' });
          });
          return { request_id: args.requestId, state: state.replies.shift() ?? 'applied', extension: state.extension };
        }
        if (command === 'remote_list_devices') {
          state.directoryQueries.push(args);
          if (state.delayDirectory) {
            const previous = state.devices;
            return new Promise(resolve => { state.finishDirectory = () => resolve(previous); });
          }
          if (state.failDirectory) throw new Error('无设备列表权限');
          if (args?.deviceId) return state.devices.filter(row => row.device_id === args.deviceId);
          if (!args?.window) throw new Error('未按范围查询授权设备');
          const { offset, limit, search } = args.window;
          const rows = state.devices.filter(row => [row.device_id, row.display_name, row.device_sn]
            .some(value => value.toLowerCase().includes(search.toLowerCase())));
          return { items: rows.slice(offset, offset + limit), total: rows.length, revision: 'fixture-v1' };
        }
        if (command === 'get_lower_platform_access_config' || command === 'set_lower_platform_access_config') {
          if (command === 'set_lower_platform_access_config') {
            state.platformWrites.push({ network: 'network_config' in args.request, id: args.request.device_id, enabled: args.request.enabled });
            state.directId = args.request.device_id;
            state.revision += 1;
            if (args.request.network_config) state.network = args.request.network_config;
          }
          return {
            device_id: state.directId, platform_target: '60.208.15.90:50000', enabled: Boolean(state.directId), online: false,
            manager_address: state.addresses.at(-1), connection_generation: '1', revision: String(state.revision),
            token_configured: Boolean(state.directId), ssh_enabled: true, ssh_port: 10022, last_error: '',
            device_architecture: 'arm64', network_config: state.network ?? { interface_name: '', gateway: '', dns_servers: [] },
            network_applied: Boolean(state.network),
          };
        }
        if (command === 'get_running_module_info') {
          if (state.mode === 'pending') return new Promise((resolve, reject) => state.pending.push({ resolve, reject, value: [info()] }));
          return [info()];
        }
        if (command === 'get_module_info') return [info()];
        return null;
      },
    };
  });
  const open = async () => {
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__module-ops-regression`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.getByText('初始模块', { exact: true }).waitFor();
  };
  const connect = () => page.getByRole('button', { name: /^连\s*接$/, exact: true });
  const startPending = async () => {
    await page.evaluate(() => { window.__moduleOpsMock.mode = 'pending'; });
    await connect().click();
    await page.waitForFunction(() => window.__moduleOpsMock.pending.length === 1);
  };
  const settle = async (reject = false) => {
    await page.evaluate(async reject => {
      const pending = window.__moduleOpsMock.pending[0];
      if (reject) pending.reject('已放弃的旧请求失败'); else pending.resolve(pending.value);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, reject);
  };
  await open();
  await startPending();
  // 误点连接不能遮罩列表，也不能封锁地址及连接方式。
  assert.equal(await page.locator('.ant-table-wrapper .ant-spin-spinning').count(), 0, '连接等待不应遮罩模块列表');
  await page.getByRole('button', { name: /正在连接/ }).waitFor();
  assert.equal(await page.getByLabel('ModuleManager 地址', { exact: true }).isEnabled(), true);
  assert.equal(await page.getByRole('radio', { name: '平台远程', exact: true }).isEnabled(), true);
  await page.screenshot({ path: path.join(output, 'connecting.png'), fullPage: true });
  results.push('连接等待无遮罩，地址和平台切换保持可操作');
  // 不可达请求约五秒自行结束，旧数据必须标记过期且禁止启停。
  await page.getByRole('alert').filter({ hasText: /无法连接或读取模块列表/ }).waitFor({ timeout: 7000 });
  await page.getByText('上次读取，当前未连接', { exact: true }).waitFor();
  assert.equal(await page.getByText('初始模块', { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: /停\s*止/ }).isDisabled(), true);
  await settle(true);
  assert.equal(await page.locator('.ant-message').filter({ hasText: /已放弃的旧请求失败/ }).count(), 0);
  await page.screenshot({ path: path.join(output, 'timeout.png'), fullPage: true });
  results.push('超时结束等待，保留并标记旧数据，禁用模块启停，迟到失败无弹窗');
  const drawer = page.locator('.config-backup-drawer');
  const viewBackups = drawer.getByRole('button', { name: '查看备份', exact: true });
  const chooseSource = text => drawer.getByRole('row').filter({ hasText: text })
    .getByRole('button', { name: '查看备份', exact: true }).click();
  const changeSource = drawer.getByRole('button', { name: '更换原设备', exact: true });
  const preview = drawer.getByRole('button', { name: /^预\s*演$/ });
  const nextPage = drawer.getByRole('button', { name: '下一页', exact: true });
  const lastDeviceQuery = () => page.evaluate(() => window.__moduleOpsMock.deviceQueries.at(-1));
  const lastBackupQuery = () => page.evaluate(() => window.__moduleOpsMock.backupQueries.at(-1));
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText(/重连同一台下位机/).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.length), 0);
  await viewBackups.first().waitFor();
  assert.deepEqual(await lastDeviceQuery(), { exclude_device_id: '', search: '', offset: 0 });
  assert.equal(await lastBackupQuery(), undefined, '未连接时也应先选择来源设备');
  await chooseSource('离线设备');
  await drawer.getByRole('row').filter({ hasText: '下位机直传' }).waitFor();
  assert.deepEqual(await lastBackupQuery(), { device_id: 'fixture-offline', search: '', offset: 0 });
  assert.equal(await preview.isDisabled(), true);
  results.push('未连接目标时按原设备浏览离线设备的历史，禁止预演');
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.__moduleOpsMock.mode = 'success'; window.__moduleOpsMock.name = '重连成功模块'; });
  await connect().click();
  await page.getByText('重连成功模块', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /停\s*止/ }).isEnabled(), true);
  assert.equal(await page.getByRole('alert').filter({ hasText: /无法连接或读取模块列表/ }).count(), 0);
  results.push('主动重试成功后恢复最新数据和模块操作');

  await open();
  await startPending();
  await page.getByLabel('ModuleManager 地址', { exact: true }).fill('192.0.2.2:17000');
  assert.equal(await page.getByRole('button', { name: /正在连接/ }).count(), 0);
  await page.evaluate(() => { window.__moduleOpsMock.mode = 'success'; window.__moduleOpsMock.name = '新地址模块'; });
  await connect().click();
  await page.getByText('新地址模块', { exact: true }).waitFor();
  const reads = await page.evaluate(() => window.__moduleOpsMock.calls.filter(command => command === 'get_module_info').length);
  await settle();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(command => command === 'get_module_info').length), reads, '旧请求成功后不能继续读取模块列表');
  assert.equal(await page.getByText('新地址模块', { exact: true }).isVisible(), true);
  results.push('修改地址立即结束等待，旧成功不覆盖新请求');

  await open();
  await startPending();
  await page.getByText('平台远程', { exact: true }).click();
  await page.getByRole('button', { name: '连接所选设备', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /正在连接/ }).count(), 0);
  await settle(true);
  assert.equal(await page.getByRole('alert').filter({ hasText: /已放弃的旧请求失败/ }).count(), 0);
  assert.equal(await page.locator('.ant-message').filter({ hasText: /已放弃的旧请求失败/ }).count(), 0);
  results.push('切平台立即结束旧等待，迟到失败无提示');

  await open();
  await page.getByLabel('ModuleManager 地址', { exact: true }).fill('192.0.2.3:17000');
  await page.evaluate(() => { window.__moduleOpsMock.name = '刷新输入地址模块'; });
  await page.getByRole('button', { name: /刷新模块/ }).click();
  await page.getByText('刷新输入地址模块', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.addresses.at(-1)), '192.0.2.3:17000');
  results.push('手动刷新应用当前输入地址');

  await open();
  const directSummary = page.locator('.device-platform-access-summary');
  await directSummary.getByText('待备案或补充凭据', { exact: true }).waitFor();
  await page.getByRole('button', { name: '平台配置', exact: true }).click();
  await page.getByRole('switch', { name: '启用设备平台接入', exact: true }).click();
  await page.getByLabel('平台设备 ID', { exact: true }).fill('fixture-device');
  await page.getByLabel('新设备令牌', { exact: true }).fill('fixture-only');
  await page.getByRole('button', { name: '保存平台参数', exact: true }).click();
  await page.getByText('平台参数已持久保存', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.platformWrites), [{ network: false, id: 'fixture-device', enabled: true }]);
  await page.keyboard.press('Escape');
  await directSummary.getByText('本机中继', { exact: true }).waitFor();
  await page.evaluate(() => { window.__moduleOpsMock.relayGeneration = '0'; });
  await directSummary.getByText('本机中继', { exact: true }).waitFor({ state: 'hidden' });
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { relayGeneration: '1', relayState: 'other_relay' }); });
  await directSummary.getByText('其他电脑中继', { exact: true }).waitFor();
  await page.evaluate(() => { window.__moduleOpsMock.relayRevision = '1'; });
  await directSummary.getByText('其他电脑中继', { exact: true }).waitFor({ state: 'hidden' });
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { relayRevision: '2', relayState: 'direct' }); });
  await directSummary.getByText('远程模块在线', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.platformWrites.length), 1);
  await page.getByRole('button', { name: '平台配置', exact: true }).click();
  await page.getByRole('button', { name: '保存并应用 684 出口', exact: true }).click();
  await page.getByText('配置已持久保存并应用', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.network), {
    interface_name: 'eth0.102', gateway: '192.168.2.1', dns_servers: [],
  });
  results.push('无模块备案仅保存身份，显示本机中继，拒绝旧连接状态，自动展示远程模块恢复');

  await open();
  await directSummary.getByText('未配置设备 ID', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.includes('remote_list_devices')), false);
  await page.evaluate(() => { window.__moduleOpsMock.directId = 'fixture-offline'; });
  await directSummary.getByText('离线设备 · 编号待补录', { exact: true }).waitFor();
  await page.getByRole('button', { name: '平台配置', exact: true }).click();
  await page.getByLabel('平台设备 ID', { exact: true }).fill('fixture-device');
  await page.keyboard.press('Escape');
  await page.getByLabel('平台设备 ID', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await directSummary.getByText('离线设备 · 编号待补录', { exact: true }).count(), 1);
  await page.evaluate(() => { window.__moduleOpsMock.directId = 'fixture-device'; });
  await directSummary.getByText('测试远程设备 · 00042-X', { exact: true }).waitFor();
  await page.evaluate(() => { window.__moduleOpsMock.devices = []; });
  await page.getByRole('button', { name: '刷新模块', exact: true }).click();
  await directSummary.getByText('未找到授权设备', { exact: true }).waitFor();
  assert.equal(await directSummary.getByText(/00042-X/).count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.some(name => ['remote_select_device', 'set_lower_platform_access_config'].includes(name))), false);
  results.push('直连依照设备回读自动识别，支持离线设备和同地址换机，不按草稿匹配或切换连接');

  await open();
  await directSummary.getByText('未配置设备 ID', { exact: true }).waitFor();
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { directId: 'fixture-device', delayDirectory: true }); });
  await page.waitForFunction(() => Boolean(window.__moduleOpsMock.finishDirectory));
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { delayDirectory: false, failDirectory: true }); });
  await page.getByRole('button', { name: '测试切换账号' }).click();
  await directSummary.getByText('平台设备身份未核实', { exact: true }).waitFor();
  await page.evaluate(async () => { window.__moduleOpsMock.finishDirectory(); await new Promise(requestAnimationFrame); });
  assert.equal(await directSummary.getByText(/00042-X/).count(), 0);
  const directoryReads = () => page.evaluate(() => window.__moduleOpsMock.calls.filter(name => name === 'remote_list_devices').length);
  const beforeSwitch = await directoryReads();
  await page.getByRole('button', { name: '测试切换平台' }).click();
  await directSummary.getByText('登录平台与设备接入平台不同', { exact: true }).waitFor();
  assert.equal(await directoryReads(), beforeSwitch);
  results.push('直连切换账号丢弃旧授权列表，跨平台不查询他方目录');

  await open();
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    mock.devices = Array.from({ length: 3000 }, (_, index) => ({
      ...mock.devices[0], device_id: 'device-' + index, device_sn: 'SN-' + index, display_name: '同名远程设备',
    }));
  });
  await page.getByText('平台远程', { exact: true }).click();
  await page.getByLabel('平台远程设备', { exact: true }).click();
  const options = page.getByRole('listbox', { name: '授权设备' });
  await options.getByText('SN-0', { exact: true }).waitFor();
  await options.evaluate(list => {
    list.scrollTop = list.scrollHeight / 2;
    list.dispatchEvent(new Event('scroll'));
    list.scrollTop = list.scrollHeight;
    list.dispatchEvent(new Event('scroll'));
  });
  await options.getByText('SN-2999', { exact: true }).waitFor();
  const windows = await page.evaluate(() => window.__moduleOpsMock.directoryQueries.map(row => row.window).filter(Boolean));
  assert.ok(windows.every(row => row.limit <= 32 && (row.offset < 32 || row.offset >= 2968)));
  assert.ok(await options.getByRole('option').count() <= 32);
  await page.locator('.module-ops-device-select input').fill('SN-1871');
  await options.getByText('SN-1871', { exact: true }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.directoryQueries.some(row => row.deviceId === 'device-1871'));
  await page.getByRole('button', { name: '连接所选设备', exact: true }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.selected === 'device-1871');
  results.push('远程设备仅加载视口，快速跳到底部跳过中间范围，跨窗口全局搜索后按 ID 核对并连接');

  await open();
  await page.evaluate(() => { window.__moduleOpsMock.devices[0].via_relay = true; });
  await page.getByText('平台远程', { exact: true }).click();
  await page.getByLabel('平台远程设备', { exact: true }).click();
  const search = page.locator('.module-ops-device-select input');
  for (const term of ['测试远程', 'fixture-device', '00042-x']) {
    await search.fill(term);
    await page.locator('.ant-select-item-option').filter({ hasText: '00042-X' }).waitFor();
    assert.equal(await page.locator('.ant-select-item-option').filter({ hasText: '离线设备' }).count(), 0);
  }
  await page.getByText('测试远程设备', { exact: true }).click();
  await page.getByRole('button', { name: '连接所选设备', exact: true }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.calls.includes('remote_select_device'));
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.selected), 'fixture-device');
  await page.locator('.module-ops-connection-actions').getByText(/测试远程设备 · 00042-X/).waitFor();
  await page.locator('.module-ops-connection-actions').getByText(/上位机中继/).waitFor();
  results.push('按名称、铭牌编号和完整 ID 搜索，连接仍使用原设备 ID');
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText(/尚无首份备份/).first().waitFor();
  await drawer.getByText('本机备份', { exact: true }).waitFor();
  await page.waitForFunction(() => window.__moduleOpsMock.backupQueries.length > 0);
  assert.deepEqual(await lastBackupQuery(), { device_id: 'fixture-device', search: '', offset: 0 });
  assert.equal(await lastDeviceQuery(), undefined);
  assert.equal(await preview.count(), 0);
  await drawer.getByText('换机恢复', { exact: true }).click();
  await viewBackups.first().waitFor();
  assert.deepEqual(await lastDeviceQuery(), { exclude_device_id: 'fixture-device', search: '', offset: 0 });
  assert.equal(await viewBackups.count(), 20);
  assert.equal(await preview.count(), 0, '设备列表不能直接恢复某个版本');
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.backupQueries.every(q => q.device_id === 'fixture-device')), true);

  // 同名设备以 ID 区分。切走后再返回的旧历史不能替换当前列表。
  await page.evaluate(() => { window.__moduleOpsMock.delaySource = 'source-1'; });
  await chooseSource('001-02');
  await page.waitForFunction(() => !!window.__moduleOpsMock.finishSource);
  assert.deepEqual(await lastBackupQuery(), { device_id: 'source-1', search: '', offset: 0 });
  await changeSource.click();
  await viewBackups.first().waitFor();
  const sourceSearch = drawer.getByPlaceholder('搜索名称、铭牌编号或设备 ID');
  await sourceSearch.fill('001');
  await sourceSearch.press('Enter');
  await page.waitForFunction(() => window.__moduleOpsMock.deviceQueries.at(-1)?.search === '001');
  await drawer.getByRole('row').filter({ hasText: '001-20' }).waitFor();
  assert.equal(await drawer.getByRole('row').filter({ hasText: '同站设备' }).count(), 20);
  await nextPage.click();
  const retired = drawer.getByRole('row').filter({ hasText: '已注销' });
  await retired.waitFor();
  assert.equal(await viewBackups.count(), 1);
  assert.match(await retired.innerText(), /21\s*份/);
  assert.deepEqual(await lastDeviceQuery(), { exclude_device_id: 'fixture-device', search: '001', offset: 20 });
  await chooseSource('已注销');
  const latest = drawer.getByText('最新', { exact: true });
  await latest.waitFor();
  assert.deepEqual(await lastBackupQuery(), { device_id: 'retired', search: '', offset: 0 });
  await page.evaluate(async () => {
    window.__moduleOpsMock.finishSource();
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  const relayRows = drawer.getByRole('row').filter({ hasText: '上位机代传' });
  assert.equal(await relayRows.count(), 20);
  assert.equal(await preview.count(), 20);
  assert.equal(await latest.count(), 1);
  assert.equal(await relayRows.first().getByText('最新', { exact: true }).count(), 1);
  await changeSource.click();
  await retired.waitFor();
  assert.equal(await sourceSearch.inputValue(), '001');
  assert.deepEqual(await lastDeviceQuery(), { exclude_device_id: 'fixture-device', search: '001', offset: 20 });
  await chooseSource('已注销');
  await latest.waitFor();
  await nextPage.click();
  await page.waitForFunction(() => window.__moduleOpsMock.backupQueries.at(-1)?.offset === 20);
  await preview.waitFor();
  assert.equal(await latest.count(), 0);
  assert.deepEqual(await lastBackupQuery(), { device_id: 'retired', search: '', offset: 20 });
  assert.equal(await nextPage.isDisabled(), true);
  await preview.click();
  await drawer.getByText('换机恢复预演', { exact: true }).waitFor();
  const selection = await page.evaluate(() => window.__moduleOpsMock.preview);
  assert.equal(selection.source_device_id, 'retired');
  assert.equal(selection.snapshot_id, 'retired-20');
  assert.equal(selection.target.device_id, 'fixture-device');
  assert.equal(selection.include_dispatch, false);
  assert.equal(selection.include_vertical, false);
  const dispatch = drawer.getByRole('checkbox', { name: /恢复调度专网/ });
  const vertical = drawer.getByRole('checkbox', { name: /覆盖纵密装置配置/ });
  const replace = drawer.getByRole('checkbox', { name: /确认换机/ });
  const apply = drawer.getByRole('button', { name: '确认恢复', exact: true });
  const update = drawer.getByRole('button', { name: '更新预演', exact: true });
  assert.equal(await dispatch.isChecked(), false);
  assert.equal(await vertical.isChecked(), false);
  await replace.check();
  await dispatch.check();
  await vertical.check();
  assert.equal(await apply.isDisabled(), true);
  await update.click();
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.preview),
    { ...selection, include_dispatch: true, include_vertical: true });
  assert.equal(await replace.isChecked(), false);
  assert.equal(await apply.isDisabled(), true);
  results.push('远程换机两个范围默认关闭，改动后必须更新预演并重新确认铭牌');
  await drawer.getByRole('button', { name: '取消预演' }).click();
  await preview.waitFor();
  assert.equal(await latest.count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.confirmation), undefined);
  await preview.click();
  results.push('换机按设备汇总，同名设备按 ID 取历史，设备和版本分别分页，保留搜索及页码，丢弃旧历史');
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.preview), selection, '取消预演后应保留所选设备和当前版本页');
  await drawer.getByText(/采集、调节和远程连接将短时中断/).waitFor();
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await drawer.getByRole('checkbox', { name: /恢复网络/ }).count(), 0);
  await drawer.getByRole('checkbox', { name: /确认换机/ }).check();
  await apply.click();
  await page.waitForFunction(() => !!window.__moduleOpsMock.confirmation);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'e'.repeat(32), confirmed: true, confirm_replacement: true, include_network: false,
    include_dispatch: false, include_vertical: false,
  });
  await drawer.getByText(/回执未确认/).first().waitFor();
  await drawer.getByText(/本次恢复.*已应用/).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups[0].requestId), 'e'.repeat(32));
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.__moduleOpsMock.restarting = true; });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  const requestId = drawer.getByLabel('恢复请求 ID', { exact: true });
  await drawer.getByText(/目标下位机暂未就绪/).waitFor();
  await drawer.getByText(/上次恢复.*已应用/).waitFor();
  const dspOnly = drawer.getByRole('alert').filter({ hasText: '仅能确认 DSP 业务' });
  await dspOnly.waitFor();
  assert.equal(await dspOnly.evaluate(alert => alert.classList.contains('ant-alert-success')), false);
  assert.equal(await requestId.isVisible(), false);
  const copyId = drawer.getByText(/恢复请求 ID · e{32}/);
  assert.equal(await copyId.isVisible(), false);
  await drawer.getByText('查询详情', { exact: true }).click();
  await copyId.locator('.ant-typography-copy').waitFor();
  await requestId.waitFor();
  assert.equal(await requestId.inputValue(), 'e'.repeat(32));
  await requestId.fill('a'.repeat(32));
  await drawer.getByRole('button', { name: '查询结果', exact: true }).click();
  await drawer.getByText(/手动查询.*已应用/).waitFor();
  await dspOnly.waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.at(-1).requestId), 'a'.repeat(32));
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 1);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('按铭牌编号选原设备，换机需要额外确认，普通网络始终保留，回执未知时仅查结果');
  await page.getByText('直连', { exact: true }).click();
  await page.evaluate(() => { window.__moduleOpsMock.mode = 'pending'; });
  await page.getByRole('button', { name: '切换至直连', exact: true }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.pending.length === 1);
  assert.equal(await page.getByRole('radio', { name: '平台远程', exact: true }).isEnabled(), true);
  await page.getByText('平台远程', { exact: true }).click();
  await settle(true);
  assert.equal(await page.getByRole('alert').filter({ hasText: /已放弃的旧请求失败/ }).count(), 0);
  results.push('从远程返回直连读取时不锁住连接方式，切走后旧失败无提示');

  await open();
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    mock.directId = 'fixture-device';
    mock.devices[0].online = false;
    Object.assign(mock, { backedUp: true, lastId: 'd'.repeat(32), replies: ['not_found'], applyState: 'not_accepted' });
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText('下位机未连平台 · 上位机自动代传', { exact: true }).waitFor();
  await drawer.getByText(/最近备份.*下位机直传/).waitFor();
  await drawer.getByRole('row').filter({ hasText: /下位机直传/ }).waitFor();
  await drawer.getByText(/上次恢复.*未找到接收记录/).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.length), 1);
  assert.equal(await requestId.isVisible(), false);
  await drawer.getByRole('button', { name: '重新预演', exact: true }).click();
  await drawer.getByText('原机恢复预演', { exact: true }).waitFor();
  assert.equal(await drawer.getByRole('checkbox', { name: /同时恢复网络/ }).count(), 0);
  assert.equal(await dispatch.isChecked(), false);
  await dispatch.check();
  assert.equal(await vertical.isChecked(), false);
  assert.equal(await apply.isDisabled(), true);
  await update.click();
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  await apply.click();
  await drawer.getByText(/本次恢复.*明确未受理/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'f'.repeat(32), confirmed: true, confirm_replacement: false, include_network: false,
    include_dispatch: true, include_vertical: false,
  });
  assert.equal(await drawer.getByRole('button', { name: '重新预演', exact: true }).isEnabled(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.length), 1);
  await page.evaluate(() => {
    Object.assign(window.__moduleOpsMock, { applyState: 'pending', replies: ['rolled_back'] });
  });
  await drawer.getByRole('button', { name: '重新预演', exact: true }).click();
  assert.equal(await dispatch.isChecked(), false);
  assert.equal(await vertical.isChecked(), false);
  await apply.click();
  await drawer.getByText(/本次恢复.*已受理，待应用/).waitFor();
  assert.equal(await drawer.getByRole('button', { name: /预\s*演/ }).isDisabled(), true);
  await page.evaluate(() => { window.__moduleOpsMock.generation = '13'; });
  await drawer.getByText(/本次恢复.*已回滚/).waitFor();
  await drawer.getByRole('button', { name: /预\s*演/ }).click();
  await drawer.getByText('原机恢复预演', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.preview.target.generation), '13');
  await drawer.getByRole('button', { name: '取消预演' }).click();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 2);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('离线直连显示自动代传，历史直传路径不变，缺失的旧记录和明确未受理允许重新预演');

  await page.evaluate(() => { window.__moduleOpsMock.waitLookup = true; });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__moduleOpsMock.finishLookup));
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    Object.assign(mock, { waitLookup: false, lastId: 'b'.repeat(32), failDirectory: true });
    Array.from(document.querySelectorAll('button')).find(button => button.textContent === '测试切换账号').click();
  });
  await drawer.getByText(/上次恢复.*已应用/).waitFor();
  await page.evaluate(async () => { window.__moduleOpsMock.finishLookup(); await new Promise(requestAnimationFrame); });
  assert.equal(await drawer.getByText(/已回滚/).count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.at(-1).requestId), 'b'.repeat(32));
  await drawer.getByRole('button', { name: /预\s*演/ }).click();
  await drawer.getByText('原机恢复预演', { exact: true }).waitFor();
  assert.equal(await drawer.getByText(/上位机自动代传/).count(), 0);
  await drawer.getByRole('button', { name: '取消预演' }).click();
  await page.evaluate(() => { window.__moduleOpsMock.replies = ['pending', 'not_found', 'applied']; });
  await drawer.getByText('查询详情', { exact: true }).click();
  await drawer.getByRole('button', { name: '查询结果' }).click();
  await drawer.getByText(/手动查询.*已受理/).waitFor();
  await drawer.getByRole('button', { name: '复查结果' }).click();
  await drawer.getByText(/下位机曾确认受理/).waitFor();
  assert.equal(await drawer.getByRole('button', { name: /预\s*演/ }).isDisabled(), true);
  await page.evaluate(() => { window.__moduleOpsMock.targetId = 'other-device'; });
  await drawer.getByRole('button', { name: '复查结果' }).click();
  await drawer.getByText(/设备已切换/).waitFor();
  assert.equal(await drawer.getByText(/手动查询.*已应用/).count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 2);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('账号切换只查新账号对应记录，忽略前一个账号的迟到结果，不重复恢复');

  await open();
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    Object.assign(mock, {
      backedUp: true, applyState: 'applied', targetCoverage: { ...mock.coverage, address_state: 'error' },
      extension: { state: 'incomplete', message: '纵密装置未完成回读核对' },
    });
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText(/六个地址读取失败/).first().waitFor();
  await drawer.getByRole('row').filter({ hasText: /纵密配置已读取/ }).waitFor();
  assert.equal(await drawer.getByText('当前配置已备份', { exact: true }).count(), 0);
  await preview.click();
  assert.equal(await dispatch.isDisabled(), true);
  assert.equal(await vertical.isEnabled(), true);
  await vertical.check();
  await update.click();
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  await apply.click();
  const incomplete = drawer.getByRole('alert').filter({ hasText: '纵密装置未完成回读核对' });
  await incomplete.waitFor();
  assert.match(await incomplete.innerText(), /DSP.*已应用/);
  assert.match(await incomplete.innerText(), /附加配置未完成/);
  assert.equal(await incomplete.evaluate(alert => alert.classList.contains('ant-alert-success')), false);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'f'.repeat(32), confirmed: true, confirm_replacement: false, include_network: false,
    include_dispatch: false, include_vertical: true,
  });
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('读取六个地址失败仅限制调度，DSP 已应用但附加配置未完成时不能显示整体成功');

  await open();
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    mock.backedUp = true;
    mock.coverage.device_state = 'unconfigured';
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText('DSP 业务已备份 · 附加配置未采集完整', { exact: true }).waitFor();
  await drawer.getByText(/目标采集情况.*六个地址已读取.*纵密采集尚未就绪/).waitFor();
  await drawer.getByText(/自动准备采集资料.*无需.*登录/).waitFor();
  assert.equal(await drawer.getByText(/单独授权|重新授权|登录纵密后/).count(), 0);
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    mock.targetCoverage = { ...mock.coverage, device_state: 'ready' };
    mock.synchronized = false;
  });
  await drawer.getByRole('button', { name: '刷新状态和历史' }).click();
  await drawer.getByText(/目标采集情况.*纵密配置已读取/).waitFor();
  await drawer.getByRole('row').filter({ hasText: /六个地址已读取.*纵密采集尚未就绪/ }).waitFor();
  await preview.click();
  await drawer.getByText(/来源采集情况.*纵密采集尚未就绪/).waitFor();
  assert.equal(await dispatch.isEnabled(), true);
  assert.equal(await vertical.isDisabled(), true);
  assert.equal(await apply.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.confirmation), undefined);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('首次采集无需用户登录，目标就绪后旧备份仍不允许纵密覆盖，调度和业务可选');

  await open();
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    Object.assign(mock, {
      backedUp: true, rejectBeforeWrite: true, targetCoverage: { ...mock.coverage, device_state: 'unauthorized' },
      coverage: { schema_version: 1, address_state: '', device_state: '' },
    });
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByRole('row').filter({ hasText: '旧版仅支持 DSP 业务恢复' }).waitFor();
  await drawer.getByText(/目标采集情况.*纵密采集认证暂停/).waitFor();
  await drawer.getByText(/核对.*账号.*证书.*避免反复登录/).waitFor();
  assert.equal(await drawer.getByText(/重新授权|等待下次采集/).count(), 0);
  await preview.click();
  assert.equal(await dispatch.isDisabled(), true);
  assert.equal(await vertical.isDisabled(), true);
  assert.equal(await apply.isEnabled(), true);
  await apply.click();
  await drawer.getByText(/恢复请求已被拒绝/).waitFor();
  assert.equal(await drawer.getByText(/回执未确认/).count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.length), 0);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('旧版备份可恢复业务，明确拒绝时不把请求当成结果未知');

  await open();
  await startPending();
  const frameSwitches = () => page.evaluate(() => window.__moduleOpsMock.frameSwitches);
  const beforeUnmount = await frameSwitches();
  assert.equal(beforeUnmount.at(-1), true, '无需打开报文日志即可启用监看');
  await page.getByRole('button', { name: '卸载测试页面', exact: true }).click();
  await settle(true);
  assert.equal(await page.locator('.module-ops-page').count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.monitor), true);
  const relaySwitches = () => page.evaluate(() => window.__moduleOpsMock.relaySwitches);
  const beforeRelay = await relaySwitches();
  assert.equal(beforeRelay.at(-1), true, '离开模块运维不应停止自动中继');
  await page.getByRole('button', { name: '测试更新登录期限' }).click();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.deepEqual(await frameSwitches(), beforeUnmount, '离开模块运维和刷新登录期限不应重建报文监看');
  await page.getByRole('button', { name: '测试进入离线工作区' }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.monitor === false);
  await page.waitForFunction(() => window.__moduleOpsMock.relaySwitches.at(-1) === false);
  await page.waitForFunction(() => window.__moduleOpsMock.frameSwitches.at(-1) === false);
  await page.getByRole('button', { name: '测试切回在线' }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.frameSwitches.at(-1) === true);
  await page.waitForFunction(() => window.__moduleOpsMock.relaySwitches.at(-1) === true);
  await page.getByRole('button', { name: '测试退出登录' }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.frameSwitches.at(-1) === false);
  await page.waitForFunction(() => window.__moduleOpsMock.relaySwitches.at(-1) === false);
  assert.deepEqual((await relaySwitches()).slice(beforeRelay.length), [false, true, false]);
  assert.deepEqual((await frameSwitches()).slice(beforeUnmount.length), [false, true, false]);
  results.push('报文监看与页面无关，离线时关闭，切回在线恢复，退出登录再次关闭');
  assert.equal(await page.locator('.ant-message').count(), 0);
  assert.deepEqual(pageErrors, [], '页面不应存在未捕获异常');
  results.push('离开页面结束等待，迟到失败不弹消息或抛异常');
  const report = { results, pageErrors, output };
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
  const report = { results, pageErrors, error: String(error), output };
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally { await browser?.close(); await server.close(); }
