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
  // 页面与连接栏共用目标选择接口，对比历史实现时两者取自同一版本。
  const baselineSource = (file, panel) => {
    const source = execFileSync('git', ['show', process.env.MODULE_OPS_UI_BASELINE + ':' + file], { cwd: root, encoding: 'utf8' });
    return source.replace(/(['"])(\.{1,2}\/[^'"]+)\1/g, (_match, _quote, relative) => {
      const base = path.resolve(root, path.dirname(file), relative).replaceAll('\\', '/');
      if (panel && base === root + '/src/components/remote/RemoteAccessPanel') return JSON.stringify('/@fs/' + panel);
      const target = path.extname(base) ? base : [base + '.ts', base + '.tsx', base + '/index.ts'].find(existsSync);
      return JSON.stringify('/@fs/' + target);
    });
  };
  const panel = path.join(output, 'baseline-panel.tsx').replaceAll('\\', '/');
  component = path.join(output, 'baseline.tsx').replaceAll('\\', '/');
  await fs.writeFile(panel, baselineSource('src/components/remote/RemoteAccessPanel.tsx'));
  await fs.writeFile(component, baselineSource('src/pages/ModuleOps/index.tsx', panel));
}
const entry = path.join(output, 'entry.tsx');
const mockAdapter = path.join(output, 'adapter.ts').replaceAll('\\', '/');
await fs.writeFile(mockAdapter, `import {invoke} from '@tauri-apps/api/core';
export const resolveApiImplementation=()=>api;
export const api={setManagerAddr:(addr,forceReconnect)=>invoke('set_manager_addr',{addr,forceReconnect}),
getModuleInfo:()=>invoke('get_module_info'),getRunningModuleInfo:()=>invoke('get_running_module_info'),
saveAppSetting:(key,value)=>invoke('save_app_setting',{key,value}),
startModule:(moduleInfo,expectedGeneration)=>invoke('start_module',{moduleInfo,expectedGeneration}),
stopModule:(moduleInfo,expectedGeneration)=>invoke('stop_module',{moduleInfo,expectedGeneration})};`);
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
    {!shown&&<button onClick={()=>setShown(true)}>重挂测试页面</button>}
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
      // 模拟 Rust 的 u64 字符串，保证经过 JS Number 转换而丢失精度时能被发现。
      runtimeGeneration: '9007199254740993', running: true, savedAddresses: [], moduleReads: [], moduleActions: [],
      lookups: [], replies: [], progressQueries: [], backupQueries: [], deviceQueries: [], directoryQueries: [], frameSwitches: [],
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
    const currentAddress = () => state.addresses.at(-1) ?? '127.0.0.1:17000';
    state.nextSession = () => { state.runtimeGeneration = String(BigInt(state.runtimeGeneration) + 1n); };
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
          manager_addr: currentAddress(), runtime_generation: state.runtimeGeneration,
        };
        if (command === 'remote_select_device') {
          state.nextSession();
          state.remote = true;
          state.selected = args.deviceId;
        }
        if (command === 'remote_use_direct') {
          state.nextSession();
          state.remote = false;
          state.addresses.push(args.address);
        }
        if (command === 'save_app_setting' && args.key === 'mskdsp_manager_addr') {
          state.savedAddresses.push(args.value);
          if (args.value === state.failSaveAddress) throw new Error('模拟直连地址保存失败');
        }
        if (command === 'set_manager_addr') {
          if (args.forceReconnect || args.addr !== currentAddress()) state.nextSession();
          state.addresses.push(args.addr);
        }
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
          const { include_business, include_dispatch, include_vertical, business_mask } = args.selection;
          if (!(include_business || include_dispatch || include_vertical)) throw '不能预演空范围';
          if (state.previewError) throw state.previewError;
          return { ...state.coverage, include_business, include_dispatch, include_vertical,
            business_mask: state.previewBusinessMask ?? business_mask,
            request_id: (include_dispatch || include_vertical ? 'f' : 'e').repeat(32),
            source_sn: args.selection.source_device_id === 'retired' ? '001' : '00042-X', target_sn: '00042-X',
            changes: include_business ? [business_mask & 128 ? '控制组已变更' : '连接已变更'] : [],
            dispatch_changes: include_dispatch ? ['调度专网将更新本端地址'] : [],
            vertical_changes: include_vertical ? ['纵密路由表将整表替换'] : [],
            warnings: state.warnings ?? [], network_changed: include_dispatch };
        }
        if (command === 'apply_config_restore') {
          state.confirmation = args.confirmation;
          if (state.rejectBeforeWrite) throw '恢复请求已被拒绝，请重新预演';
          const { include_business, include_dispatch, include_vertical, business_mask } = state.confirmation;
          const mask = (include_business ? 1 : 0) | (include_dispatch ? 2 : 0) | (include_vertical ? 4 : 0) | business_mask;
          const response = { request_id: state.confirmation.request_id, state: state.applyState ?? 'uncertain',
            extension: state.extension, scope_mask: state.scopeMask ?? mask, pending_seen: state.pendingSeen,
            sections: state.sections, notes: state.notes };
          if (state.waitApply) return new Promise(resolve => { state.finishApply = () => resolve(response); });
          return response;
        }
        if (command === 'get_config_restore_progress') {
          state.progressQueries.push(args);
          if (state.delayProgress) return new Promise(resolve => { state.finishProgress = () => resolve(state.lateProgress); });
          return state.progress ?? null;
        }
        if (command === 'get_config_restore_result') {
          state.lookups.push(args);
          const result = { request_id: args.requestId, state: state.replies.shift() ?? 'applied', extension: state.extension,
            scope_mask: state.lookupMask, pending_seen: state.lookupAccepted, sections: state.lookupSections };
          if (state.waitLookup) return new Promise(resolve => {
            state.finishLookup = () => { state.finishLookup = undefined; resolve(result); };
          });
          return result;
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
        if (command === 'get_running_module_info' || command === 'get_module_info') {
          state.moduleReads.push({ command, address: currentAddress(), generation: state.runtimeGeneration });
          if (command === 'get_module_info') return [info()];
          const value = state.running ? [info()] : [];
          if (state.mode === 'pending') return new Promise((resolve, reject) => state.pending.push({ resolve, reject, value }));
          return value;
        }
        if (command === 'start_module' || command === 'stop_module') {
          state.moduleActions.push({ command, name: args.moduleInfo.module_name, expectedGeneration: args.expectedGeneration });
          if (args.expectedGeneration !== state.runtimeGeneration) throw new Error('模块操作的连接已变更');
          if (state.deferModuleAction) return new Promise((resolve, reject) => {
            state.finishModuleAction = error => {
              delete state.finishModuleAction;
              if (error) reject(error); else resolve();
            };
          });
        }
        return null;
      },
    };
  });
  const open = async () => {
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/__module-ops-regression`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.getByText('初始模块', { exact: true }).waitFor();
  };
  const connect = () => page.getByRole('button', { name: /^连\s*接$/, exact: true });
  const managerAddress = page.getByLabel('ModuleManager 地址', { exact: true });
  const moduleCard = page.locator('.module-ops-list-card');
  const moduleStart = moduleCard.getByRole('button', { name: /启动模块/ });
  const moduleStop = moduleCard.getByRole('button', { name: /停止模块/ });
  const stopDialog = page.getByRole('dialog', { name: /停止模块/ });
  const moduleAlert = page.getByRole('alert').filter({ hasText: '模块列表读取失败' });
  const refreshModules = page.getByRole('button', { name: /刷新模块/ });
  const moduleActions = () => page.evaluate(() => window.__moduleOpsMock.moduleActions);
  const runtimeGeneration = () => page.evaluate(() => window.__moduleOpsMock.runtimeGeneration);
  const initialAddress = '127.0.0.1:17000';
  const startPending = async () => {
    await page.evaluate(() => { window.__moduleOpsMock.mode = 'pending'; });
    await connect().click();
    await page.waitForFunction(() => window.__moduleOpsMock.pending.length === 1);
  };
  const settle = async (reject = false, reason = '已放弃的旧请求失败') => {
    await page.evaluate(async ({ reject, reason }) => {
      const pending = window.__moduleOpsMock.pending[0];
      if (reject) pending.reject(reason); else pending.resolve(pending.value);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, { reject, reason });
  };
  const finishModuleAction = async error => {
    await page.evaluate(async error => {
      window.__moduleOpsMock.finishModuleAction(error);
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }, error);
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
  await moduleAlert.filter({ hasText: '无法连接：现场连接或读取超时，请检查地址和网络后重试' }).waitFor({ timeout: 7000 });
  await moduleCard.getByText('上次读取，当前未连接', { exact: true }).waitFor();
  await moduleCard.getByText('上次读取自直连设备 ' + initialAddress).waitFor();
  assert.equal(await page.getByText('初始模块', { exact: true }).isVisible(), true);
  assert.equal(await moduleStop.isDisabled(), true);
  await settle(true);
  assert.equal(await page.locator('.ant-message').filter({ hasText: /已放弃的旧请求失败/ }).count(), 0);
  await page.screenshot({ path: path.join(output, 'timeout.png'), fullPage: true });
  results.push('超时结束等待，保留并标记旧数据，禁用模块启停，迟到失败无弹窗');
  const drawer = page.locator('.config-backup-drawer');
  const restoreTarget = drawer.locator('.ant-drawer-body > .restore-target');
  const restorePanel = drawer.locator('.ant-drawer-body > .restore-panel');
  const viewBackups = drawer.getByRole('button', { name: '查看备份', exact: true });
  const chooseSource = text => drawer.getByRole('row').filter({ hasText: text })
    .getByRole('button', { name: '查看备份', exact: true }).click();
  const changeSource = drawer.getByRole('button', { name: '更换原设备', exact: true });
  const chooseScope = drawer.getByRole('button', { name: '选择范围', exact: true });
  const preview = drawer.getByRole('button', { name: /^预\s*演$/ });
  const business = drawer.getByRole('checkbox', { name: 'DSP 业务配置', exact: true });
  const businessOption = name => drawer.getByRole('checkbox', { name, exact: true });
  const rtu = businessOption('Modbus RTU');
  const agc = businessOption('AGC');
  const routes = businessOption('数据路由');
  const startup = businessOption('恢复模块自启动配置');
  const relatedRoutes = drawer.getByRole('radio', { name: '仅相关路由', exact: true });
  const allRoutes = drawer.getByRole('radio', { name: '全部路由', exact: true });
  const dispatch = drawer.getByRole('checkbox', { name: '调度专网', exact: true });
  const vertical = drawer.getByRole('checkbox', { name: '纵密装置配置', exact: true });
  const allAvailable = drawer.getByRole('button', { name: '全选可用项', exact: true });
  const clearScope = drawer.getByRole('button', { name: '取消全选', exact: true });
  const replace = drawer.getByRole('checkbox', { name: /确认换机/ });
  const apply = drawer.getByRole('button', { name: '确认恢复', exact: true });
  const update = drawer.getByRole('button', { name: '更新预演', exact: true });
  const openBusiness = async () => {
    await chooseScope.click();
    await business.check();
    await preview.click();
    await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  };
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
  assert.equal(await chooseScope.isDisabled(), true);
  assert.equal(await preview.count(), 0);
  results.push('未连接目标时按原设备浏览离线设备的历史，禁止预演');
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  await page.evaluate(() => { window.__moduleOpsMock.mode = 'success'; window.__moduleOpsMock.name = '重连成功模块'; });
  await connect().click();
  await page.getByText('重连成功模块', { exact: true }).waitFor();
  assert.equal(await moduleStop.isEnabled(), true);
  assert.equal(await moduleAlert.count(), 0);
  results.push('主动重试成功后恢复最新数据和模块操作');

  await open();
  await startPending();
  await managerAddress.fill('192.0.2.2:17000');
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
  assert.equal(await refreshModules.isDisabled(), true, '仅切到平台面板不能刷新仍在生效的直连地址');
  assert.equal(await page.getByRole('button', { name: /正在连接/ }).count(), 0);
  await settle(true);
  assert.equal(await page.getByRole('alert').filter({ hasText: /已放弃的旧请求失败/ }).count(), 0);
  assert.equal(await page.locator('.ant-message').filter({ hasText: /已放弃的旧请求失败/ }).count(), 0);
  results.push('切平台立即结束旧等待，迟到失败无提示');

  await open();
  await managerAddress.fill('192.0.2.3:17000');
  await page.evaluate(() => { window.__moduleOpsMock.name = '刷新输入地址模块'; });
  await refreshModules.click();
  await page.getByText('刷新输入地址模块', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.addresses.at(-1)), '192.0.2.3:17000');
  results.push('手动刷新应用当前输入地址');

  await open();
  const newAddress = '192.0.2.4:17000';
  const initialGeneration = await runtimeGeneration();
  await moduleCard.getByText('当前直连设备 ' + initialAddress).waitFor();
  await page.evaluate(address => {
    Object.assign(window.__moduleOpsMock, { failSaveAddress: address, savedAddresses: [], moduleReads: [], name: '重连地址模块' });
  }, newAddress);
  await managerAddress.fill(newAddress);
  await page.getByText('待连接地址', { exact: true }).waitFor();
  await page.locator('.module-ops-connection-actions').getByText('当前直连地址 ' + initialAddress, { exact: true }).waitFor();
  await connect().click();
  const saveError = page.getByRole('alert').filter({ hasText: '直连失败' }).filter({ hasText: '模拟直连地址保存失败' });
  await saveError.waitFor();
  assert.ok((await saveError.innerText()).includes(newAddress));
  assert.equal(await managerAddress.inputValue(), newAddress);
  assert.equal(await moduleCard.getByText('初始模块', { exact: true }).count(), 0);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.savedAddresses), [newAddress]);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.moduleReads), [], '保存失败后不得沿用旧地址读取');
  assert.equal(await runtimeGeneration(), initialGeneration);
  assert.equal(await saveError.getByRole('button', { name: /重新读取/ }).count(), 0);
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { failSaveAddress: null, mode: 'pending' }); });
  await saveError.getByRole('button', { name: /重新连接/ }).click();
  await page.waitForFunction(() => window.__moduleOpsMock.pending.length === 1);
  const newGeneration = await runtimeGeneration();
  assert.notEqual(newGeneration, initialGeneration);
  const runningRead = { command: 'get_running_module_info', address: newAddress, generation: newGeneration };
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.moduleReads), [runningRead]);
  await settle(true, '模拟运行状态读取失败');
  await moduleAlert.filter({ hasText: '模拟运行状态读取失败' }).waitFor();
  const appliedAddresses = await page.evaluate(() => window.__moduleOpsMock.addresses);
  assert.equal(appliedAddresses.at(-1), newAddress);
  await page.evaluate(() => { window.__moduleOpsMock.mode = 'success'; });
  await moduleAlert.getByRole('button', { name: /重新读取/ }).click();
  await moduleCard.getByText('重连地址模块', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.savedAddresses), [newAddress, newAddress]);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.addresses), appliedAddresses, '重新读取不应再次应用地址');
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.moduleReads), [
    runningRead, runningRead, { ...runningRead, command: 'get_module_info' },
  ]);
  await moduleCard.getByText('当前直连设备 ' + newAddress).waitFor();
  assert.equal((await moduleCard.innerText()).includes(initialAddress), false);
  assert.equal(await moduleStop.isEnabled(), true);
  results.push('保存新地址失败后重新连接到新地址，随后读取失败仅重读该连接，列表标明实际地址');

  await open();
  await startPending();
  // 地址不变，第一次读取尚未返回时已切到另一个运行会话。
  await page.evaluate(() => {
    const state = window.__moduleOpsMock;
    state.nextSession();
    state.name = '其他会话模块';
  });
  await settle();
  await moduleAlert.filter({ hasText: '设备连接已变化或失效' }).waitFor();
  assert.equal(await moduleCard.getByText('其他会话模块', { exact: true }).count(), 0);
  assert.equal(await moduleCard.locator('button:enabled').filter({ hasText: /启动模块|停止模块/ }).count(), 0);
  assert.deepEqual(await moduleActions(), []);
  results.push('两次读取间同地址切换会话，不展示混合结果或解锁启停');

  await open();
  await moduleStop.click();
  await stopDialog.locator('button:focus').filter({ hasText: /取\s*消/ }).waitFor();
  await page.keyboard.press('Enter');
  await stopDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(await moduleActions(), [], '默认回车应取消停止');
  await moduleStop.click();
  await stopDialog.waitFor();
  await page.evaluate(() => window.__moduleOpsMock.nextSession());
  await stopDialog.getByRole('button', { name: '停止模块', exact: true }).click();
  await moduleAlert.filter({ hasText: '设备连接已变化或失效' }).waitFor();
  assert.deepEqual(await moduleActions(), [], '打开确认框后换代应在调用启停接口之前拦截');
  assert.equal(await moduleStop.isDisabled(), true);
  results.push('停止确认默认回车取消，确认期间同址重连不会发出旧命令');

  await open();
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { running: false, deferModuleAction: true }); });
  await refreshModules.click();
  await moduleStart.waitFor();
  const expectedGeneration = await runtimeGeneration();
  const startCommand = { command: 'start_module', name: '初始模块', expectedGeneration };
  // 同一帧连续触发两次，再覆盖 IPC 返回后、回读尚未开始和回读未完成的两个阶段。
  await moduleStart.evaluate(button => { button.click(); button.click(); });
  await page.waitForFunction(() => Boolean(window.__moduleOpsMock.finishModuleAction));
  assert.equal(await moduleStart.isDisabled(), true);
  assert.deepEqual(await moduleActions(), [startCommand]);
  await page.getByRole('button', { name: '卸载测试页面' }).click();
  await moduleCard.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '重挂测试页面' }).click();
  await moduleStart.waitFor();
  assert.equal(await runtimeGeneration(), expectedGeneration);
  assert.equal(await moduleStart.isDisabled(), true, '回执返回前切页再回来，不能重复启动同一设备的同一模块');
  await moduleStart.evaluate(button => button.click());
  assert.deepEqual(await moduleActions(), [startCommand]);
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { running: true, mode: 'pending' }); });
  await finishModuleAction();
  assert.equal(await moduleStart.isDisabled(), true, '收到启动回执后等待回读时仍须锁定启停');
  await moduleStart.evaluate(button => button.click());
  await page.waitForFunction(() => window.__moduleOpsMock.pending.length === 1);
  assert.equal(await moduleStart.isDisabled(), true);
  await moduleStart.evaluate(button => button.click());
  assert.deepEqual(await moduleActions(), [startCommand]);
  await page.evaluate(() => { window.__moduleOpsMock.mode = 'success'; });
  await settle();
  await moduleStop.waitFor();
  assert.equal(await moduleStop.isEnabled(), true);
  assert.deepEqual(await moduleActions(), [startCommand]);
  results.push('快速重复启动、切页返回和等待回读期间只提交一次，携带原始连接代次字符串');

  await moduleStop.click();
  await stopDialog.locator('button:focus').filter({ hasText: /取\s*消/ }).waitFor();
  const stopText = await stopDialog.innerText();
  assert.ok(stopText.includes(initialAddress) && stopText.includes('初始模块'));
  assert.match(stopText, /依赖|级联/);
  assert.deepEqual(await moduleActions(), [startCommand], '确认停止前不得发送命令');
  await stopDialog.getByRole('button', { name: '停止模块', exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__moduleOpsMock.finishModuleAction));
  await stopDialog.waitFor({ state: 'hidden' });
  const stopCommand = { command: 'stop_module', name: '初始模块', expectedGeneration };
  assert.deepEqual(await moduleActions(), [startCommand, stopCommand]);
  await managerAddress.fill(newAddress);
  await page.evaluate(() => { window.__moduleOpsMock.name = '切换后的模块'; });
  await connect().click();
  await moduleCard.getByText('切换后的模块', { exact: true }).waitFor();
  assert.notEqual(await runtimeGeneration(), expectedGeneration);
  const readsAfterSwitch = await page.evaluate(() => window.__moduleOpsMock.moduleReads.length);
  await finishModuleAction('旧连接停止命令失败');
  assert.equal(await page.getByText(/旧连接停止命令失败/).count(), 0);
  assert.equal(await moduleAlert.count(), 0);
  assert.equal(await moduleCard.getByText('切换后的模块', { exact: true }).isVisible(), true);
  assert.equal(await moduleStop.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.moduleReads.length), readsAfterSwitch);
  assert.deepEqual(await moduleActions(), [startCommand, stopCommand]);
  results.push('停止确认标明设备、模块及影响且默认取消，切换设备后旧命令失败不干扰新列表');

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
  await moduleCard.getByText('当前远程设备 fixture-device').waitFor();
  results.push('按名称、铭牌编号和完整 ID 搜索，连接仍使用原设备 ID');
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText(/尚无首份备份/).first().waitFor();
  await drawer.getByText('本机备份', { exact: true }).waitFor();
  await page.waitForFunction(() => window.__moduleOpsMock.backupQueries.length > 0);
  assert.deepEqual(await lastBackupQuery(), { device_id: 'fixture-device', search: '', offset: 0 });
  assert.equal(await lastDeviceQuery(), undefined);
  assert.equal(await chooseScope.count(), 0);
  await drawer.getByText('换机恢复', { exact: true }).click();
  await viewBackups.first().waitFor();
  assert.deepEqual(await lastDeviceQuery(), { exclude_device_id: 'fixture-device', search: '', offset: 0 });
  assert.equal(await viewBackups.count(), 20);
  assert.equal(await chooseScope.count(), 0, '设备列表不能直接恢复某个版本');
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
  assert.equal(await chooseScope.count(), 20);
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
  await chooseScope.waitFor();
  assert.equal(await latest.count(), 0);
  assert.deepEqual(await lastBackupQuery(), { device_id: 'retired', search: '', offset: 20 });
  assert.equal(await nextPage.isDisabled(), true);
  await chooseScope.click();
  for (const option of [business, dispatch, vertical]) assert.equal(await option.isChecked(), false);
  await drawer.getByText(/IEC104、Modbus 点表和连接/).waitFor();
  assert.equal(await preview.isDisabled(), true);
  await allAvailable.click();
  for (const option of [business, dispatch, vertical]) assert.equal(await option.isChecked(), true);
  for (const name of ['IEC104', 'Modbus RTU', 'Modbus TCP', 'DLT645', 'AGC', 'AVC', '数值计算', '控制编排', '数据路由']) {
    assert.equal(await businessOption(name).isChecked(), true);
  }
  assert.equal(await allRoutes.isChecked(), true);
  await clearScope.click();
  assert.equal(await preview.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.includes('preview_config_restore')), false);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.confirmation), undefined);
  await business.check();
  await preview.click();
  await drawer.getByText('换机恢复预演', { exact: true }).waitFor();
  const selection = await page.evaluate(() => window.__moduleOpsMock.preview);
  assert.equal(selection.source_device_id, 'retired');
  assert.equal(selection.snapshot_id, 'retired-20');
  assert.equal(selection.target.device_id, 'fixture-device');
  assert.equal(selection.include_business, true);
  assert.equal(selection.business_mask, 4088);
  assert.equal(selection.include_dispatch, false);
  assert.equal(selection.include_vertical, false);
  assert.equal(await dispatch.isChecked(), false);
  assert.equal(await vertical.isChecked(), false);
  await replace.check();
  await rtu.uncheck();
  assert.equal(await apply.count(), 0);
  assert.equal(await replace.count(), 0);
  assert.equal(await relatedRoutes.isChecked(), true);
  await rtu.check();
  assert.equal(await allRoutes.isChecked(), true);
  await update.click();
  await drawer.getByText('换机恢复预演', { exact: true }).waitFor();
  assert.equal(await replace.isChecked(), false);
  await replace.check();
  await dispatch.check();
  await dispatch.uncheck();
  assert.equal(await apply.count(), 0, '即使勾选改回原值也须重新预演');
  assert.equal(await drawer.getByText('控制组已变更', { exact: true }).count(), 0);
  await dispatch.check();
  await vertical.check();
  assert.equal(await apply.count(), 0);
  // 仅接管下一次十分钟预演有效期，不快进连接、备份或回执的定时轮询。
  await page.evaluate(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      const id = schedule(callback, delay, ...args);
      if (delay === 600000) {
        window.setTimeout = schedule;
        window.__moduleOpsMock.expirePreview = () => { clearTimeout(id); callback(...args); };
      }
      return id;
    };
  });
  await update.click();
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  await drawer.getByText('调度专网将更新本端地址', { exact: true }).waitFor();
  await drawer.getByText('纵密路由表将整表替换', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.preview),
    { ...selection, include_dispatch: true, include_vertical: true });
  assert.equal(await replace.isChecked(), false);
  assert.equal(await apply.isDisabled(), true);
  await replace.check();
  await page.waitForFunction(() => !!window.__moduleOpsMock.expirePreview);
  await page.evaluate(() => window.__moduleOpsMock.expirePreview());
  await drawer.getByText(/预演已过期/).waitFor();
  assert.equal(await apply.count(), 0);
  assert.equal(await replace.count(), 0);
  await update.click();
  await drawer.getByText('换机恢复预演', { exact: true }).waitFor();
  assert.equal(await replace.isChecked(), false);
  assert.equal(await apply.isDisabled(), true);
  results.push('远程换机三项默认全不选，选择版本和全选不触发预演，改动或过期后须更新预演并重新确认铭牌');
  await drawer.getByRole('button', { name: '取消预演' }).click();
  await chooseScope.waitFor();
  assert.equal(await latest.count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.confirmation), undefined);
  await openBusiness();
  results.push('换机按设备汇总，同名设备按 ID 取历史，设备和版本分别分页，保留搜索及页码，丢弃旧历史');
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.preview), selection, '取消预演后应保留所选设备和当前版本页');
  await drawer.getByText(/采集、调节和远程连接将短时中断/).waitFor();
  await drawer.getByText(/链路和控制组可能自动运行/).waitFor();
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await drawer.getByRole('checkbox', { name: /恢复网络/ }).count(), 0);
  await drawer.getByRole('checkbox', { name: /确认换机/ }).check();
  await page.evaluate(() => { window.__moduleOpsMock.lookupMask = 4089; });
  await apply.click();
  await page.waitForFunction(() => !!window.__moduleOpsMock.confirmation);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'e'.repeat(32), confirmed: true, confirm_replacement: true, include_network: false,
    include_business: true, include_dispatch: false, include_vertical: false, business_mask: 4088,
  });
  await drawer.getByText(/回执未确认/).first().waitFor();
  await drawer.getByText(/本次恢复.*已应用/).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups[0].requestId), 'e'.repeat(32));
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { restarting: true, lookupMask: 0 }); });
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
  await page.evaluate(() => {
    window.__moduleOpsMock.extension = { state: 'incomplete', message: '旧版装置写回未确认' };
  });
  await drawer.getByRole('button', { name: '复查结果' }).click();
  const legacyPartial = drawer.getByRole('alert').filter({ hasText: '旧版装置写回未确认' });
  await legacyPartial.waitFor();
  assert.match(await legacyPartial.innerText(), /附加配置未完成/);
  assert.equal(await legacyPartial.evaluate(alert => alert.classList.contains('ant-alert-success')), false);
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
  await chooseScope.click();
  assert.equal(await drawer.getByRole('checkbox', { name: /同时恢复网络/ }).count(), 0);
  assert.equal(await business.isChecked(), false);
  assert.equal(await dispatch.isChecked(), false);
  await dispatch.check();
  assert.equal(await vertical.isChecked(), false);
  assert.equal(await apply.count(), 0);
  await preview.click();
  await drawer.getByText('原机恢复预演', { exact: true }).waitFor();
  await drawer.getByText('调度专网将更新本端地址', { exact: true }).waitFor();
  await drawer.getByText(/重启 DSP 应用/).first().waitFor();
  assert.equal(await drawer.getByText('控制组已变更', { exact: true }).count(), 0);
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.confirmation), undefined, '预演后的默认回车不得恢复');
  await apply.click();
  await drawer.getByText(/本次恢复.*明确未受理/).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'f'.repeat(32), confirmed: true, confirm_replacement: false, include_network: false,
    include_business: false, include_dispatch: true, include_vertical: false, business_mask: 0,
  });
  assert.equal(await chooseScope.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.length), 1);
  await page.evaluate(() => {
    Object.assign(window.__moduleOpsMock, { applyState: 'pending', replies: ['rolled_back'], lookupMask: 4089, waitLookup: true });
  });
  await page.setViewportSize({ width: 820, height: 560 });
  await openBusiness();
  assert.equal(await dispatch.isChecked(), false);
  assert.equal(await vertical.isChecked(), false);
  await apply.click();
  const pendingTitle = restorePanel.getByText(/本次恢复.*已受理，待应用/);
  await pendingTitle.waitFor();
  assert.equal(await chooseScope.isDisabled(), true);
  await page.evaluate(() => { window.__moduleOpsMock.generation = '13'; });
  const targetBeforeScroll = await restoreTarget.boundingBox();
  assert.ok(await pendingTitle.evaluate(title => {
    const panel = title.closest('.restore-panel');
    panel.scrollTop = panel.scrollHeight;
    return panel.scrollTop > 0 && title.getBoundingClientRect().top < panel.getBoundingClientRect().top;
  }), '等待回执时可以将正文滚到末尾，使结果标题离开视口');
  assert.deepEqual(await restoreTarget.boundingBox(), targetBeforeScroll, '正文滚动时恢复目标保持固定');
  // 先确认手动滚动的位置，再放行同一请求的终态，避免依赖查询延时。
  await page.waitForFunction(() => Boolean(window.__moduleOpsMock.finishLookup));
  await page.evaluate(() => {
    window.__moduleOpsMock.waitLookup = false;
    window.__moduleOpsMock.finishLookup();
  });
  const rollbackResult = restorePanel.getByRole('alert').filter({ hasText: '本次恢复执行结果' });
  await rollbackResult.getByText(/本次恢复执行结果.*已回滚/).waitFor();
  await restoreTarget.getByText('当前备份状态', { exact: true }).waitFor();
  const targetBox = await restoreTarget.boundingBox();
  const panelBox = await restorePanel.boundingBox();
  const resultBox = await rollbackResult.boundingBox();
  assert.ok(targetBox.y >= 0 && targetBox.y + targetBox.height <= panelBox.y && panelBox.y + panelBox.height <= page.viewportSize().height,
    '正文视口位于固定目标栏下方，底部不超出窗口');
  assert.ok(resultBox.y >= panelBox.y && resultBox.y + resultBox.height <= panelBox.y + panelBox.height,
    '同一请求从待应用变为已回滚后，自动显示完整的恢复执行结果');
  results.push('恢复目标保持固定，滚动浏览期间收到终态回执后完整展示恢复执行结果');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openBusiness();
  await drawer.getByText('原机恢复预演', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.preview.target.generation), '13');
  await drawer.getByRole('button', { name: '取消预演' }).click();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 2);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('离线直连显示自动代传，历史直传路径不变，缺失的旧记录和明确未受理允许重新预演');

  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { waitLookup: true, replies: ['rolled_back'], lookupMask: 0 }); });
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
  await openBusiness();
  await drawer.getByText('原机恢复预演', { exact: true }).waitFor();
  assert.equal(await drawer.getByText(/上位机自动代传/).count(), 0);
  await drawer.getByRole('button', { name: '取消预演' }).click();
  await page.evaluate(() => { window.__moduleOpsMock.replies = ['pending', 'not_found', 'applied']; });
  await drawer.getByText('查询详情', { exact: true }).click();
  await drawer.getByRole('button', { name: '查询结果' }).click();
  await drawer.getByText(/手动查询.*已受理/).waitFor();
  await drawer.getByRole('button', { name: '复查结果' }).click();
  await drawer.getByText(/下位机曾确认受理/).waitFor();
  assert.equal(await chooseScope.isDisabled(), true);
  assert.equal(await requestId.isDisabled(), true);
  assert.equal(await requestId.inputValue(), 'b'.repeat(32));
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
      scopeMask: 4093, extension: { state: 'completed', message: '旧版合并提示' },
      sections: { business: { state: 'completed', message: '业务已回读' },
        vertical: { state: 'incomplete', message: '纵密装置未完成回读核对' } },
    });
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText(/六个地址读取失败/).first().waitFor();
  await drawer.getByRole('row').filter({ hasText: /纵密配置已读取/ }).waitFor();
  assert.equal(await drawer.getByText('当前配置已备份', { exact: true }).count(), 0);
  await chooseScope.click();
  assert.equal(await dispatch.isDisabled(), true);
  assert.equal(await vertical.isEnabled(), true);
  await allAvailable.click();
  assert.equal(await business.isChecked(), true);
  assert.equal(await dispatch.isChecked(), false);
  assert.equal(await vertical.isChecked(), true);
  await preview.click();
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  await apply.click();
  const incomplete = drawer.getByRole('alert').filter({ hasText: '纵密装置未完成回读核对' });
  await incomplete.waitFor();
  assert.match(await incomplete.innerText(), /DSP.*已应用/);
  assert.match(await incomplete.innerText(), /业务已回读/);
  assert.match(await incomplete.innerText(), /纵密装置配置.*未完成/);
  assert.doesNotMatch(await incomplete.innerText(), /旧版合并提示|调度专网/);
  assert.equal(await incomplete.evaluate(alert => alert.classList.contains('ant-alert-success')), false);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'f'.repeat(32), confirmed: true, confirm_replacement: false, include_network: false,
    include_business: true, include_dispatch: false, include_vertical: true, business_mask: 4088,
  });
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('读取六个地址失败仅限制调度，全选跳过不可用项。分项覆盖旧版提示，业务已应用但纵密未完成不能显示整体成功');

  await open();
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    mock.backedUp = true;
    mock.coverage.device_state = 'unconfigured';
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText('DSP 业务已备份 · 采集不完整', { exact: true }).waitFor();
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
  await chooseScope.click();
  await drawer.getByText(/来源采集情况.*纵密采集尚未就绪/).waitFor();
  assert.equal(await dispatch.isEnabled(), true);
  assert.equal(await vertical.isDisabled(), true);
  await business.check();
  await preview.click();
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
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
  await chooseScope.click();
  assert.equal(await dispatch.isDisabled(), true);
  assert.equal(await vertical.isDisabled(), true);
  assert.equal(await business.isChecked(), false);
  await allAvailable.click();
  assert.equal(await business.isChecked(), true);
  await preview.click();
  await drawer.getByText('控制组已变更', { exact: true }).waitFor();
  assert.equal(await apply.isEnabled(), true);
  await apply.click();
  await drawer.getByText(/恢复请求已被拒绝/).waitFor();
  assert.equal(await drawer.getByText(/回执未确认/).count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.length), 0);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('旧版备份可恢复业务，明确拒绝时不把请求当成结果未知');

  await open();
  await page.evaluate(() => {
    Object.assign(window.__moduleOpsMock, { backedUp: true, applyState: 'applied', waitApply: true });
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await chooseScope.click();
  await drawer.locator('summary').filter({ hasText: '高级选项' }).press('Enter');
  assert.equal(await startup.isDisabled(), true);
  await rtu.press('Space');
  assert.equal(await rtu.isChecked(), true);
  assert.equal(await business.evaluate(input => input.indeterminate), true);
  assert.equal(await startup.isChecked(), false);
  assert.equal(await businessOption('Modbus TCP').isChecked(), false);
  await page.evaluate(() => { window.__moduleOpsMock.previewBusinessMask = 0; });
  await preview.click();
  await drawer.getByText(/预演结果与所选范围/).waitFor();
  assert.equal(await apply.count(), 0, '旧端丢失分项不能确认');
  await page.evaluate(() => {
    Object.assign(window.__moduleOpsMock, { previewBusinessMask: undefined,
      previewError: '恢复冲突：Modbus RTU 连接 01 缺少 AGC 使用的反馈点' });
  });
  await preview.click();
  await drawer.getByText(/恢复冲突：Modbus RTU 连接 01/).waitFor();
  assert.equal(await apply.count(), 0);
  assert.equal(await rtu.isChecked(), true);
  await page.evaluate(() => { window.__moduleOpsMock.previewError = undefined; });
  await preview.click();
  const changes = drawer.getByRole('region', { name: '预演差异' });
  await changes.getByText('连接已变更', { exact: true }).waitFor();
  assert.match(await changes.innerText(), /Modbus RTU/);
  assert.doesNotMatch(await changes.innerText(), /IEC104|Modbus TCP|AGC|数据路由/);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.preview.business_mask), 16);
  await startup.check();
  assert.equal(await apply.count(), 0);
  await rtu.uncheck();
  assert.equal(await startup.isDisabled(), true);
  assert.equal(await startup.isChecked(), false);
  assert.equal(await update.isDisabled(), true);
  await routes.check();
  assert.equal(await allRoutes.isChecked(), true);
  assert.equal(await relatedRoutes.isDisabled(), true);
  await agc.check();
  await rtu.check();
  assert.equal(await relatedRoutes.isChecked(), true);
  await update.click();
  await changes.getByText('控制组已变更', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.preview.business_mask), 16 | 128 | 2048 | 8192);
  await relatedRoutes.press('ArrowRight');
  assert.equal(await allRoutes.isChecked(), true);
  assert.equal(await apply.count(), 0);
  await relatedRoutes.check();
  assert.equal(await apply.count(), 0);
  await startup.check();
  const businessGroup = drawer.getByRole('group', { name: 'DSP 业务子项' });
  for (const [width, columns] of [[820, 3], [500, 2], [350, 1], [820, 3]]) {
    await page.setViewportSize({ width, height: 560 });
    for (const option of [rtu, agc, routes, relatedRoutes, startup]) assert.equal(await option.isChecked(), true);
    assert.equal(await businessGroup.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length), columns);
    assert.equal(await drawer.locator('.ant-drawer-body').evaluate(node => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await restorePanel.evaluate(node => node.scrollWidth <= node.clientWidth), true, '恢复正文不应横向溢出');
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'preview_config_restore').length), 4);
  await update.click();
  await changes.getByText('控制组已变更', { exact: true }).waitFor();
  const selectedBusiness = 16 | 128 | 2048 | 4096 | 8192;
  assert.match(await changes.innerText(), /Modbus RTU、AGC、数据路由.*仅相关路由.*同步所选模块自启/);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.preview.business_mask), selectedBusiness);
  await apply.click();
  const progress = drawer.getByRole('status').filter({ hasText: '恢复进度' });
  await progress.waitFor();
  assert.match(await progress.innerText(), /Modbus RTU、AGC、数据路由.*仅相关路由.*同步所选模块自启/);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'e'.repeat(32), confirmed: true, confirm_replacement: false, include_network: false,
    include_business: true, include_dispatch: false, include_vertical: false, business_mask: selectedBusiness,
  });
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    mock.targetCoverage = { ...mock.coverage, device_state: 'unconfigured' };
    mock.finishApply();
  });
  const partialResult = drawer.getByRole('alert').filter({ hasText: /本次恢复.*已应用/ });
  await partialResult.waitFor();
  await restoreTarget.getByText('DSP 业务已备份 · 采集不完整', { exact: true }).waitFor();
  assert.equal(await partialResult.evaluate(alert => alert.classList.contains('ant-alert-success')), true,
    '目标纵密采集不完整时，单独恢复的业务项仍按本次回执显示执行结果');
  assert.match(await partialResult.innerText(), /Modbus RTU、AGC、数据路由.*仅相关路由.*同步所选模块自启/);
  assert.doesNotMatch(await partialResult.innerText(), /Modbus TCP|IEC104|调度专网|纵密装置/);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 1);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('单选 RTU 不扩大范围，旧端和引用冲突不能确认，路由与模块自启贯穿预演、进度和结果，窄窗保留选择');

  await open();
  await page.evaluate(() => {
    const mock = window.__moduleOpsMock;
    mock.devices[0].via_relay = true;
    Object.assign(mock, {
      backedUp: true, warnings: ['专网与纵密的地址不匹配，请核对现场。'],
      waitApply: true, applyState: 'authorized', scopeMask: 4,
      progress: { vertical: { state: 'running', message: '正在核对纵密路由表' } },
      lateProgress: { vertical: { state: 'failed', message: '过期的进度' } },
      sections: { vertical: { state: 'completed', message: '纵密四表已回读' } },
      notes: ['维护保护结束后等待定时采集。'],
    });
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await drawer.getByText(/上位机中继/).first().waitFor();
  assert.equal(await drawer.getByText('下位机已连接平台', { exact: true }).count(), 0);
  await chooseScope.click();
  await vertical.check();
  await page.setViewportSize({ width: 820, height: 560 });
  assert.equal(await vertical.isChecked(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.preview), undefined);
  await preview.click();
  await drawer.getByText('纵密路由表将整表替换', { exact: true }).waitFor();
  await drawer.getByText(/地址不匹配，请核对现场/).waitFor();
  await drawer.getByText(/不会重启 DSP 应用/).first().waitFor();
  assert.equal(await drawer.getByText('控制组已变更', { exact: true }).count(), 0);
  assert.equal(await drawer.getByText('调度专网将更新本端地址', { exact: true }).count(), 0);
  assert.equal(await drawer.getByText(/采集、调节和远程连接将短时中断/).count(), 0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.equal(await vertical.isChecked(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'preview_config_restore').length), 1);
  await apply.click();
  await drawer.getByText(/正在核对纵密路由表/).waitFor();
  assert.equal(await apply.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.lookups.length), 0);
  assert.deepEqual(await page.evaluate(() => window.__moduleOpsMock.confirmation), {
    request_id: 'f'.repeat(32), confirmed: true, confirm_replacement: false, include_network: false,
    include_business: false, include_dispatch: false, include_vertical: true, business_mask: 0,
  });
  const progressQuery = await page.evaluate(() => window.__moduleOpsMock.progressQueries[0]);
  assert.equal(progressQuery.requestId, 'f'.repeat(32));
  assert.deepEqual(progressQuery.target, await page.evaluate(() => window.__moduleOpsMock.preview.target));
  await page.evaluate(() => { window.__moduleOpsMock.delayProgress = true; });
  await page.waitForFunction(() => !!window.__moduleOpsMock.finishProgress);
  await page.evaluate(() => {
    window.__moduleOpsMock.restarting = true;
    window.__moduleOpsMock.finishApply();
  });
  const verticalResult = drawer.getByRole('alert').filter({ hasText: '纵密四表已回读' });
  await verticalResult.waitFor();
  await restoreTarget.getByText('刷新失败', { exact: true }).waitFor();
  assert.equal(await restoreTarget.getByText('当前配置已备份', { exact: true }).count(), 0);
  await restorePanel.getByRole('alert').filter({ hasText: '刷新当前备份状态失败' })
    .getByText('目标下位机暂未就绪', { exact: true }).waitFor();
  assert.match(await verticalResult.innerText(), /已授权/);
  assert.match(await verticalResult.innerText(), /维护保护结束后等待定时采集/);
  assert.doesNotMatch(await verticalResult.innerText(), /DSP 业务配置|调度专网/);
  await page.evaluate(async () => { window.__moduleOpsMock.finishProgress(); await new Promise(requestAnimationFrame); });
  assert.equal(await drawer.getByText(/过期的进度/).count(), 0);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 1);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  await page.evaluate(() => { Object.assign(window.__moduleOpsMock, { lookupMask: 4, replies: ['authorized'] }); });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  const missingWrite = drawer.getByRole('alert').filter({ hasText: /上次恢复.*已授权/ });
  await missingWrite.waitFor();
  assert.match(await missingWrite.innerText(), /纵密装置配置.*待核实/);
  assert.equal(await missingWrite.evaluate(alert => alert.classList.contains('ant-alert-success')), false);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 1);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('仅纵密不重启 DSP，窄窗保留范围，进度只查当前请求，授权不能替代纵密回读，迟到进度不覆盖结果');

  await open();
  await page.evaluate(() => {
    Object.assign(window.__moduleOpsMock, {
      backedUp: true, applyState: 'not_found', scopeMask: 2, pendingSeen: true,
      lookupMask: 2, replies: ['applied'], lookupSections: { dispatch: { state: 'completed', message: '已核对拨号和六地址脚本' } },
    });
  });
  await page.getByRole('button', { name: '配置备份', exact: true }).click();
  await chooseScope.click();
  await dispatch.check();
  await preview.click();
  await apply.click();
  await drawer.getByText(/下位机曾确认受理/).waitFor();
  assert.equal(await chooseScope.isDisabled(), true);
  await drawer.getByRole('button', { name: '复查结果' }).click();
  const dispatchResult = drawer.getByRole('alert').filter({ hasText: /已核对拨号和六地址脚本/ });
  await dispatchResult.waitFor();
  assert.doesNotMatch(await dispatchResult.innerText(), /DSP 业务配置|纵密装置配置/);
  assert.equal(await page.evaluate(() => window.__moduleOpsMock.calls.filter(c => c === 'apply_config_restore').length), 1);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  results.push('仅专网恢复已受理后查无结果仍锁定，复查只读且仅报告所选专网');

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
