import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const root = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/').replace(/\/$/, '');
const output = process.env.SSH_UI_TEST_OUTPUT || await fs.mkdtemp(path.join(os.tmpdir(), 'mskdsp-ssh-browser-'));
await fs.mkdir(output, { recursive: true });
const { createServer } = await import(pathToFileURL(root + '/node_modules/vite/dist/node/index.js'));
const { default: react } = await import(pathToFileURL(root + '/node_modules/@vitejs/plugin-react/dist/index.js'));
// 复用已有浏览器测试运行时，不安装或加入产品依赖。
const playwright = process.env.MSKDSP_PLAYWRIGHT_MODULE;
const { chromium } = await (playwright ? import(pathToFileURL(playwright)) : import('playwright'));
const baseline = process.env.SSH_UI_BASELINE;
const componentPath = root + '/src/pages/RemoteOps/index.tsx';
const snapshot = path.join(output, 'original-RemoteAccessPanel.tsx');
if (baseline) {
  let source = execFileSync('git', ['show', baseline + ':src/components/remote/RemoteAccessPanel.tsx'], { cwd: root, encoding: 'utf8' });
  source = source.replace(/(['"])\.\.\/\.\.\/utils\/([^'"]+)\1/g, (_match, _quote, name) =>
    JSON.stringify('/@fs/' + root + '/src/utils/' + name + (path.posix.extname(name) ? '' : '.ts')));
  await fs.writeFile(snapshot, source);
}
const component = baseline ? snapshot.replaceAll('\\', '/') : componentPath;
const entry = path.join(output, 'entry.tsx');
const appModule = JSON.stringify('/@fs/' + component);
const authModule = JSON.stringify('/@fs/' + root + '/src/auth/platform-auth-context.ts');
const workspaceHostModule = JSON.stringify('/@fs/' + root + '/src/components/remote/RemoteOpsHost.tsx');
const connectionModule = JSON.stringify('/@fs/' + root + '/src/utils/module-ops-connection.ts');
const adapterModule = JSON.stringify('/@fs/' + root + '/src/adapters/tauri.ts');
await fs.writeFile(entry, baseline ? `
import React from 'react';
import { createRoot } from 'react-dom/client';
import RemoteAccessPanel from ${appModule};
const callback = () => {};
const connected = async () => {};
createRoot(document.getElementById('root')!).render(<React.StrictMode><RemoteAccessPanel directAddress="192.0.2.1:17000" onModeChange={callback} onConnected={connected}/></React.StrictMode>);
` : `
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import RemoteOps from ${appModule};
import RemoteOpsHost from ${workspaceHostModule};
import { PlatformAuthContext } from ${authModule};
import { changeModuleOpsConnection } from ${connectionModule};
import { api } from ${adapterModule};
function Fixture() {
  const [connectionState, setConnectionState] = useState('online');
  const [phase, setPhase] = useState('authenticated');
  const persistent = new URLSearchParams(window.location.search).has('persistent');
  const { pathname } = useLocation();
  useEffect(() => {
    if (persistent && pathname === '/other') void api.setManagerAddr('192.0.2.10:017000');
  }, [pathname, persistent]);
  function useDirect() {
    const select = async () => { (window as any).__sshMock.moduleOpsDirect = true; };
    void changeModuleOpsConnection(select);
  }
  const snapshot = { phase, status: { connection_state: connectionState } };
  return <PlatformAuthContext.Provider value={{ controller: {} as any, snapshot: snapshot as any }}>
    <button onClick={() => setConnectionState('reconnecting')}>模拟平台暂不可用</button>
    <button onClick={() => setConnectionState('online')}>模拟平台恢复</button>
    <button onClick={() => setPhase('locked')}>模拟平台登录失效</button>
    <Routes>
      <Route path="/remote-ops" element={<><Link to="/other">离开远程运维</Link>{!persistent && <RemoteOps />}</>} />
      <Route path="/other" element={<>
        <button onClick={useDirect}>模块运维切换直连</button>
        <Link to="/remote-ops?device=stale-fixture-device">打开远程运维</Link>
      </>} />
    </Routes>
    {persistent && <RemoteOpsHost visible={pathname === '/remote-ops'} />}
  </PlatformAuthContext.Provider>;
}
createRoot(document.getElementById('root')!).render(
  <React.StrictMode><MemoryRouter initialEntries={['/other']}><Fixture /></MemoryRouter></React.StrictMode>,
);
`);
const aliases = {};
for (const name of ['react-dom', 'react', 'react-router-dom', 'antd', '@ant-design/icons', '@tauri-apps/api', '@tauri-apps/plugin-dialog', '@xterm/xterm', '@xterm/addon-fit']) aliases[name] = root + '/node_modules/' + name;
const workspaceStyle = baseline ? '' : '<style>html, body, #root { height: 100%; margin: 0; } #root { display: flex; flex-direction: column; }</style>';
const serveEntry = { name: 'ssh-regression-entry', configureServer(server) { server.middlewares.use('/__ssh-regression', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><html><head><meta charset="utf-8">${workspaceStyle}<script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></head><body><div id="root"></div><script type="module" src=${JSON.stringify('/@fs/' + entry.replaceAll('\\', '/'))}></script></body></html>`);
}); } };
const server = await createServer({ configFile: false, root, plugins: [react(), serveEntry], resolve: { alias: aliases },
  server: { host: '127.0.0.1', port: 0, fs: { allow: [root, output] } }, logLevel: 'error' });
await server.listen();
const address = server.httpServer.address();
let browser;
let page;
const failures = [];
const results = [];
try {
  browser = await chromium.launch({ headless: true, ...(process.env.MSKDSP_BROWSER_EXECUTABLE ? { executablePath: process.env.MSKDSP_BROWSER_EXECUTABLE } : {}) });
  page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => failures.push(error.message));
  await page.addInitScript(() => {
    const state = window.__sshMock = {
      calls: [], events: null, resolveOpen: null, rejectOpen: null, resolveTrust: null, deferTrust: false,
      moduleOpsDirect: false, credentialMethod: 'password', platformDefaultSshAccount: undefined,
      downloads: new Map(), deletedPaths: new Set(),
    };
    let next = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => ++next, unregisterCallback: () => {},
      invoke: async (command, args) => {
        state.calls.push({
          command, sessionId: args?.sessionId, target: args?.target, path: args?.path, argKeys: Object.keys(args ?? {}),
          directory: args?.directory, paths: args?.paths, options: args?.options, cols: args?.cols, kind: args?.kind, window: args?.window,
        });
        if (command === 'remote_list_devices') {
          return [{ device_id: 'fixture-device', display_name: '测试设备', online: true, allow_grpc: true, allow_ssh: true, services: ['ModuleManager', 'ssh'] }];
        }
        if (command === 'remote_connection_status') {
          return state.moduleOpsDirect
            ? { remote: false, device_id: null, endpoint: null, active: false, manager_addr: '192.0.2.10:17000' }
            : { remote: true, device_id: 'fixture-device', endpoint: 'http://fixture', active: true, manager_addr: '192.0.2.10:17000' };
        }
        if (command === 'get_module_ops_maintenance') {
          const target = state.moduleOpsDirect
            ? { mode: 'direct', manager_addr: '192.0.2.10:17000' }
            : { mode: 'remote', endpoint: 'http://fixture', device_id: 'fixture-device' };
          const profile = state.credentialMethod ? {
            ssh_account: state.moduleOpsDirect ? 'fixture-user@192.0.2.10:2222' : 'fixture-user',
            auth_method: state.credentialMethod,
            reuse_ssh_password_for_sudo: false,
          } : null;
          return { target, profile, platform_default_ssh_account: profile ? undefined : state.platformDefaultSshAccount };
        }
        if (command === 'remote_ssh_open') {
          state.events = args.events;
          return new Promise((resolve, reject) => { state.resolveOpen = resolve; state.rejectOpen = reject; });
        }
        if (command === 'remote_ssh_trust' && state.deferTrust) return new Promise(resolve => { state.resolveTrust = resolve; });
        if (command === 'remote_ssh_read_dir') {
          if (args.path === '/paged') {
            const { offset, limit, revision } = args.window;
            if (revision !== null && revision !== 'fixture-paged') throw new Error('目录已切换');
            const entries = Array.from({ length: Math.min(limit, 500 - offset) }, (_, i) =>
              ({ name: 'paged-' + (i + offset), kind: 'file', size: 1, modified_at: 1 }));
            return { path: '/paged', total: 500, entries, revision: 'fixture-paged' };
          }
          if (args.path === '/unavailable') throw new Error('fixture-directory-error');
          if (args.path === '/slow') return new Promise(resolve => { state.resolveDirectory = resolve; });
          const directory = args.path ?? '/home/fixture';
          const entries = directory === '/home/fixture/logs'
            ? [
              { name: 'archive', kind: 'directory', size: null, modified_at: null },
              { name: 'boot.log', kind: 'file', size: 384, modified_at: 1 },
              { name: 'event.log', kind: 'file', size: 384, modified_at: 1 },
              { name: 'status.log', kind: 'file', size: 1536, modified_at: 1 },
            ]
            : [
              { name: 'logs', kind: 'directory', size: null, modified_at: null },
              { name: 'linked.log', kind: 'symlink', size: null, modified_at: null },
            ];
          return { path: directory, entries: entries.filter(entry => !state.deletedPaths.has(`${directory}/${entry.name}`)) };
        }
        if (command === 'remote_ssh_read_text') return { text: 'fixture log contents', truncated: true };
        if (command === 'remote_ssh_download') {
          return new Promise(resolve => state.downloads.set(args.path, { progress: args.progress, resolve }));
        }
        if (command === 'plugin:dialog|open') {
          if (state.deferDialog) return new Promise(resolve => { state.resolveDialog = resolve; });
          return args.options.directory ? 'C:/fixture/local-folder' : ['C:/fixture/a.txt', 'C:/fixture/b.txt'];
        }
        if (command === 'remote_ssh_upload') {
          if (state.failUpload) throw new Error('fixture-partial-upload');
          return args.paths.length;
        }
        if (command === 'remote_ssh_delete') {
          if (state.failDelete) throw new Error('fixture-delete-failed');
          state.deletedPaths.add(args.path);
          return null;
        }
        return null;
      },
    };
  });
  const fixtureUrl = `http://127.0.0.1:${address.port}/__ssh-regression`;
  await page.goto(baseline ? fixtureUrl : fixtureUrl + '?persistent');
  const openWorkspace = async () => {
    if (baseline) {
      await page.getByRole('button', { name: 'SSH 终端', exact: true }).click();
    } else {
      await page.getByRole('link', { name: '打开远程运维' }).click();
      await page.getByText('模块运维当前连接', { exact: true }).waitFor();
    }
  };
  const leaveWorkspace = () => baseline ? page.getByRole('button', { name: 'Close', exact: true }).click()
    : page.getByRole('link', { name: '离开远程运维' }).click();
  const loginButton = page.getByRole('button', { name: /登\s*录/, exact: true });
  const sshAccountInput = page.getByRole('textbox', { name: 'SSH 账号', exact: true });
  const sshPasswordInput = page.getByLabel('SSH 密码', { exact: true });
  const disconnectButton = page.getByRole('button', { name: /断\s*开/, exact: true });
  async function loginToBaseline() {
    await sshAccountInput.fill('fixture-user');
    await sshPasswordInput.fill('fixture-password');
    await loginButton.click();
  }
  if (!baseline) {
    const sshCalls = () => page.evaluate(() => window.__sshMock.calls.filter(call =>
      ['remote_ssh_open', 'remote_ssh_close', 'set_manager_addr'].includes(call.command)));
    await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_connection_status'));
    assert.deepEqual(await sshCalls(), [], '首次打开远程运维前不建立 SSH');
    await openWorkspace();
    await page.waitForFunction(() => window.__sshMock.resolveOpen);
    await page.evaluate(() => {
      window.__sshMock.resolveOpen('fixture-navigation-session');
      window.__sshMock.events.onmessage({ type: 'connected' });
    });
    await page.getByText('SSH 已连接', { exact: true }).waitFor();
    await leaveWorkspace();
    await page.locator('.remote-ops-page').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.xterm').count(), 1, '离开后保留原终端');
    const resizeCount = () => page.evaluate(() => window.__sshMock.calls.filter(call =>
      call.command === 'remote_ssh_resize' && call.sessionId === 'fixture-navigation-session').length);
    const visibleResizeCount = await resizeCount();
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ ...originalViewport, width: originalViewport.width + 120 });
    await page.evaluate(() => {
      const bytes = Array.from(new TextEncoder().encode('output while hidden\r\n'));
      window.__sshMock.events.onmessage({ type: 'data', bytes });
    });
    await page.waitForFunction(() => window.__sshMock.calls.some(call =>
      call.command === 'remote_ssh_ack' && call.sessionId === 'fixture-navigation-session'));
    assert.equal(await resizeCount(), visibleResizeCount);
    await openWorkspace();
    await page.getByText('SSH 已连接', { exact: true }).waitFor();
    await page.waitForFunction(() =>
      document.querySelector('.xterm-rows')?.textContent?.includes('output while hidden'));
    await page.waitForFunction(previousCount => window.__sshMock.calls.filter(call =>
      call.command === 'remote_ssh_resize' && call.sessionId === 'fixture-navigation-session').length > previousCount,
    visibleResizeCount);
    await page.setViewportSize(originalViewport);
    await page.getByRole('tab', { name: '远程文件' }).click();
    await page.getByRole('button', { name: '打开 logs', exact: true }).click();
    await page.getByText('当前目录 /home/fixture/logs', { exact: true }).waitFor();
    await leaveWorkspace();
    await openWorkspace();
    await page.getByText('当前目录 /home/fixture/logs', { exact: true }).waitFor();
    assert.deepEqual((await sshCalls()).map(call => call.command), ['remote_ssh_open']);
    results.push('跨路由切换保留 SSH、终端输出和当前文件目录，后台继续消费输出');

    await leaveWorkspace();
    await page.getByRole('button', { name: '模块运维切换直连', exact: true }).click();
    await page.getByText('fixture-user@192.0.2.10:2222', { exact: true }).waitFor({ state: 'attached' });
    await page.waitForFunction(() => window.__sshMock.calls.some(call =>
      call.command === 'remote_ssh_close' && call.sessionId === 'fixture-navigation-session'));
    assert.deepEqual((await sshCalls()).map(call => call.command), ['remote_ssh_open', 'remote_ssh_close']);
    await openWorkspace();
    await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 2);
    const directOpen = (await sshCalls()).at(-1);
    assert.deepEqual(directOpen.target, { mode: 'direct', manager_addr: '192.0.2.10:17000' });
    await page.evaluate(() => {
      window.__sshMock.resolveOpen('fixture-navigation-direct');
      window.__sshMock.events.onmessage({ type: 'connected' });
    });
    await page.getByText('SSH 已连接', { exact: true }).waitFor();
    await leaveWorkspace();
    await openWorkspace();
    await page.getByText('SSH 已连接', { exact: true }).waitFor();
    assert.deepEqual((await sshCalls()).map(call => call.command), ['remote_ssh_open', 'remote_ssh_close', 'remote_ssh_open']);
    results.push('后台切换设备关闭旧会话，返回后才连接新目标，相同直连地址恢复不触发重连');
    await leaveWorkspace();
    await page.getByRole('button', { name: '模拟平台登录失效', exact: true }).click();
    await page.waitForFunction(() => window.__sshMock.calls.some(call =>
      call.command === 'remote_ssh_close' && call.sessionId === 'fixture-navigation-direct'));
    await page.locator('.xterm').waitFor({ state: 'detached' });
    results.push('在其他页面退出平台仍会释放后台 SSH 会话');
    await page.goto(fixtureUrl);
  }
  if (!baseline) {
    await page.evaluate(() => {
      window.__sshMock.credentialMethod = null;
      window.__sshMock.platformDefaultSshAccount = 'megsky';
    });
    await openWorkspace();
    await page.getByText('平台默认凭据', { exact: true }).waitFor();
    await page.getByText('megsky', { exact: true }).waitFor();
    assert.equal(await sshPasswordInput.count(), 0);
    await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_open'));
    const calls = await page.evaluate(() => window.__sshMock.calls);
    assert.equal(calls.some(call => call.command === 'save_module_ops_maintenance'), false);
    assert.equal(calls.some(call => call.command === 'resolve_module_ops_maintenance'), false);
    assert.deepEqual(calls.find(call => call.command === 'remote_ssh_open').argKeys.sort(), ['cols', 'events', 'rows', 'target']);
    await page.evaluate(() => {
      window.__sshMock.resolveOpen('fixture-default-session');
      window.__sshMock.events.onmessage({ type: 'connected' });
    });
    await page.getByText('SSH 已连接', { exact: true }).waitFor();
    await page.getByRole('button', { name: '模拟平台暂不可用', exact: true }).click();
    await page.getByText('SSH 未连接', { exact: true }).waitFor();
    await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_close' && call.sessionId === 'fixture-default-session'));
    await page.getByRole('button', { name: '模拟平台恢复', exact: true }).click();
    await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 2);
    await page.evaluate(() => {
      window.__sshMock.resolveOpen('fixture-recovered-session');
      window.__sshMock.events.onmessage({ type: 'connected' });
    });
    await page.getByText('SSH 已连接', { exact: true }).waitFor();
    await leaveWorkspace();
    results.push('未保存设备凭据时自动使用平台默认账号连接，界面无需输入或保存密码');
    results.push('平台暂不可用时自动关闭平台 SSH 会话，恢复后自动连接');
    await page.reload();
  }
  // 真实 React、AntD 与 xterm，IPC 使用虚构设备和凭据。
  await openWorkspace();
  await page.locator('.xterm').waitFor({ timeout: 8000 });
  assert.equal(await page.locator('.xterm').count(), 1, '首次延迟挂载必须创建一个终端');
  results.push('首次延迟挂载与StrictMode初始化通过');
  if (!baseline) {
    const fillsViewport = () => page.waitForFunction(() => {
      const viewport = document.getElementById('root')?.getBoundingClientRect();
      const workspace = document.querySelector('.remote-ops-workspace')?.getBoundingClientRect();
      const terminal = document.querySelector('.remote-ops-terminal');
      const pane = terminal?.closest('[role="tabpanel"]')?.getBoundingClientRect();
      const bounds = terminal?.getBoundingClientRect();
      return viewport && workspace && pane && bounds && bounds.height > 0
        && Math.abs(workspace.bottom - viewport.bottom) <= 1
        && Math.abs(bounds.bottom - pane.bottom) <= 1;
    });
    const initialSize = page.viewportSize();
    await fillsViewport();
    await page.setViewportSize({ ...initialSize, height: initialSize.height + 240 });
    await fillsViewport();
    await page.setViewportSize(initialSize);
    await fillsViewport();
    results.push('终端填满工作区，随视口高度变化');
  }
  if (baseline) await loginToBaseline();
  await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_open'));
  const trust = page.getByRole('button', { name: '已核对，信任此设备', exact: true });
  const originalViewport = page.viewportSize();
  if (baseline) {
    await page.evaluate(() => window.__sshMock.events.onmessage({ type: 'host_key', device_id: 'fixture-device', fingerprint: 'SHA256:fixture-old' }));
    await page.getByText('SHA256:fixture-old', { exact: true }).waitFor();
    assert.equal(await trust.isDisabled(), true, '会话ID未绑定时不可吞掉信任点击');
  } else {
    assert.equal(await trust.count(), 0);
    await page.setViewportSize({ ...originalViewport, width: originalViewport.width + 320 });
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      window.__sshMock.events.onmessage({ type: 'connected' });
    });
    assert.equal(await page.evaluate(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_resize')), false);
  }
  await page.evaluate(() => window.__sshMock.resolveOpen('fixture-session-1'));
  if (baseline) {
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent?.includes('信任此设备') && !button.disabled));
    await trust.click();
    await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_trust' && call.sessionId === 'fixture-session-1'));
    await page.evaluate(() => window.__sshMock.events.onmessage({ type: 'connected' }));
    await disconnectButton.waitFor();
    results.push('旧版 SSH 早到指纹等待会话 ID 绑定及确认通过');
  } else {
    await page.getByText('SSH 已连接', { exact: true }).waitFor();
    assert.equal(await trust.count(), 0);
    assert.equal(await page.getByRole('button', { name: '拒绝', exact: true }).count(), 0);
    assert.equal(await loginButton.count(), 0);
    assert.equal(await disconnectButton.count(), 0);
    assert.equal(await page.evaluate(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length), 1);
    const firstOpen = await page.evaluate(() => window.__sshMock.calls.find(call => call.command === 'remote_ssh_open'));
    assert.deepEqual(firstOpen.target, { mode: 'remote', endpoint: 'http://fixture', device_id: 'fixture-device' });
    assert.deepEqual(firstOpen.argKeys.sort(), ['cols', 'events', 'rows', 'target']);
    await page.waitForFunction(openCols => window.__sshMock.calls.some(call =>
      call.command === 'remote_ssh_resize' && call.sessionId === 'fixture-session-1' && call.cols > openCols), firstOpen.cols);
    await page.setViewportSize(originalViewport);
    await page.getByText('fixture-user', { exact: true }).waitFor();
    assert.equal(await sshAccountInput.count(), 0);
    assert.equal(await sshPasswordInput.count(), 0);
    assert.equal(await page.getByRole('radio', { name: '平台远程', exact: true }).count(), 0);
    assert.equal(await page.getByRole('combobox', { name: '平台远程设备', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '刷新设备', exact: true }).count(), 0);
    const invoked = await page.evaluate(() => window.__sshMock.calls.map(call => call.command));
    assert.equal(invoked.includes('get_module_ops_maintenance'), true);
    assert.equal(invoked.includes('resolve_module_ops_maintenance'), false);
    assert.equal(invoked.includes('remote_ssh_trust'), false);
    assert.equal(invoked.includes('remote_list_devices'), false);
    assert.equal(invoked.includes('remote_select_device'), false);
    results.push('SSH 自动连接，提前收到连接事件时在会话 ID 绑定后同步终端尺寸');
    await page.getByRole('tab', { name: '远程文件' }).click();
    const fileUpload = page.getByRole('button', { name: '上传文件', exact: true });
    const folderUpload = page.getByRole('button', { name: '上传文件夹', exact: true });
    const openLogs = page.getByRole('button', { name: '打开 logs', exact: true });
    const logsRow = page.getByRole('row').filter({ has: openLogs });
    const downloadItem = page.getByRole('menuitem', { name: '下载', exact: true });
    const downloadProgress = page.getByRole('region', { name: '下载进度', exact: true });
    const requestedDownloads = () => page.evaluate(() => window.__sshMock.calls
      .filter(call => call.command === 'remote_ssh_download')
      .map(({ sessionId, path }) => ({ sessionId, path })));
    const sendDownloadProgress = (path, progress) => page.evaluate(({ path, progress }) => {
      window.__sshMock.downloads.get(path).progress.onmessage(progress);
    }, { path, progress });
    const completeDownload = (path, localPath) => page.evaluate(({ path, localPath }) => {
      window.__sshMock.downloads.get(path).resolve(localPath);
    }, { path, localPath });
    const folderDownload = { sessionId: 'fixture-session-1', path: '/home/fixture/logs' };
    const fileDownload = { sessionId: 'fixture-session-1', path: `${folderDownload.path}/status.log` };
    await openLogs.waitFor();
    assert.equal(await openLogs.textContent(), 'logs');
    assert.equal(await page.getByRole('columnheader', { name: '操作', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '下载 logs', exact: true }).count(), 0);
    await logsRow.getByRole('cell', { name: '目录', exact: true }).click({ button: 'right' });
    await downloadItem.waitFor();
    await page.getByText('当前目录 /home/fixture', { exact: true }).waitFor();
    assert.deepEqual(await requestedDownloads(), []);
    await downloadItem.click();
    await page.waitForFunction(path => window.__sshMock.downloads.has(path), folderDownload.path);
    await downloadProgress.getByText('正在下载 logs', { exact: true }).waitFor();
    assert.equal(await fileUpload.isDisabled(), true);
    assert.equal(await openLogs.isDisabled(), true);
    const folderProgress = {
      downloaded_bytes: 1536, completed_files: 2,
      current_file: { path: `${folderDownload.path}/archive/status.log`, downloaded_bytes: 768, total_bytes: 1536 },
      saving: false,
    };
    await sendDownloadProgress(folderDownload.path, folderProgress);
    await downloadProgress.getByText('已下载 1.5 KiB · 已完成 2 个文件', { exact: true }).waitFor();
    await downloadProgress.getByText('当前文件 archive/status.log', { exact: true }).waitFor();
    await downloadProgress.getByText('768 B / 1.5 KiB', { exact: true }).waitFor();
    const folderFileBar = downloadProgress.getByRole('progressbar', { name: '当前文件下载进度', exact: true });
    assert.equal(await folderFileBar.getAttribute('aria-valuenow'), '50');
    await page.getByRole('tab', { name: 'SSH 终端' }).click();
    await page.locator('.xterm').waitFor();
    await page.getByRole('tab', { name: '远程文件' }).click();
    await downloadProgress.getByText('当前文件 archive/status.log', { exact: true }).waitFor();
    await sendDownloadProgress(folderDownload.path, {
      downloaded_bytes: 3840, completed_files: 4, current_file: null, saving: true,
    });
    await downloadProgress.getByText('正在保存 logs', { exact: true }).waitFor();
    assert.equal(await downloadProgress.getByRole('progressbar').count(), 0);
    assert.equal(await fileUpload.isDisabled(), true);
    await completeDownload(folderDownload.path, 'C:/fixture/Downloads/logs');
    await page.getByText('C:/fixture/Downloads/logs', { exact: true }).waitFor();
    assert.equal(await downloadProgress.count(), 0);
    assert.equal(await page.getByRole('button', { name: '下载 linked.log', exact: true }).count(), 0);
    assert.deepEqual(await requestedDownloads(), [folderDownload]);
    await openLogs.click();
    await page.getByText('当前目录 /home/fixture/logs', { exact: true }).waitFor();
    await page.getByText('1.5 KiB', { exact: true }).waitFor();
    assert.deepEqual(await requestedDownloads(), [folderDownload]);
    const previewStatus = page.getByRole('button', { name: '预览 status.log', exact: true });
    assert.equal(await previewStatus.textContent(), 'status.log');
    assert.equal(await page.getByRole('button', { name: '下载 status.log', exact: true }).count(), 0);
    await previewStatus.click();
    await page.getByText('fixture log contents', { exact: true }).waitFor();
    await page.getByText('仅显示文件开头', { exact: true }).waitFor();
    assert.deepEqual(await requestedDownloads(), [folderDownload]);
    await previewStatus.click({ button: 'right' });
    await downloadItem.waitFor();
    assert.deepEqual(await requestedDownloads(), [folderDownload]);
    await downloadItem.click();
    await page.waitForFunction(path => window.__sshMock.downloads.has(path), fileDownload.path);
    await downloadProgress.getByText('正在下载 status.log', { exact: true }).waitFor();
    await sendDownloadProgress(fileDownload.path, {
      downloaded_bytes: 768, completed_files: 0,
      current_file: { path: fileDownload.path, downloaded_bytes: 768, total_bytes: 1536 },
      saving: false,
    });
    await downloadProgress.getByText('768 B / 1.5 KiB', { exact: true }).waitFor();
    const fileBar = downloadProgress.getByRole('progressbar', { name: '文件下载进度', exact: true });
    assert.equal(await fileBar.getAttribute('aria-valuenow'), '50');
    await sendDownloadProgress(folderDownload.path, folderProgress);
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await downloadProgress.getByText('正在下载 status.log', { exact: true }).isVisible(), true);
    assert.equal(await fileBar.getAttribute('aria-valuenow'), '50');
    await sendDownloadProgress(fileDownload.path, {
      downloaded_bytes: 1536, completed_files: 1, current_file: null, saving: true,
    });
    await downloadProgress.getByText('正在保存 status.log', { exact: true }).waitFor();
    await completeDownload(fileDownload.path, 'C:/fixture/Downloads/status.log');
    await page.getByText('C:/fixture/Downloads/status.log', { exact: true }).waitFor();
    assert.equal(await downloadProgress.count(), 0);
    assert.deepEqual(await requestedDownloads(), [folderDownload, fileDownload]);
    await fileUpload.click();
    await page.getByText('已上传 2 项', { exact: true }).waitFor();
    await page.evaluate(() => { window.__sshMock.failUpload = true; });
    await folderUpload.click();
    await page.getByText(/fixture-partial-upload/).waitFor();
    await previewStatus.click();
    const transfers = await page.evaluate(() => window.__sshMock.calls.filter(call =>
      call.command === 'plugin:dialog|open' || call.command === 'remote_ssh_upload' || call.command === 'remote_ssh_read_dir'));
    assert.deepEqual(transfers.slice(-6).map(call => call.command), [
      'plugin:dialog|open', 'remote_ssh_upload', 'remote_ssh_read_dir',
      'plugin:dialog|open', 'remote_ssh_upload', 'remote_ssh_read_dir',
    ]);
    const [filesPick, filesRequest, filesRefresh, folderPick, folderRequest, folderRefresh] = transfers.slice(-6);
    assert.deepEqual([filesPick.options.directory, filesPick.options.multiple], [false, true]);
    assert.deepEqual([folderPick.options.directory, folderPick.options.multiple], [true, false]);
    assert.deepEqual(filesRequest.paths, ['C:/fixture/a.txt', 'C:/fixture/b.txt']);
    assert.deepEqual(folderRequest.paths, ['C:/fixture/local-folder']);
    assert.equal(filesRequest.directory, '/home/fixture/logs');
    assert.equal(folderRequest.directory, filesRequest.directory);
    assert.equal(filesRequest.sessionId, 'fixture-session-1');
    assert.equal(folderRequest.sessionId, filesRequest.sessionId);
    assert.equal(filesRefresh.path, filesRequest.directory);
    assert.equal(folderRefresh.path, filesRequest.directory);
    results.push('单击名称打开目录或预览文件，右键下载展示文件与目录进度并保存到系统下载目录，上传及刷新通过');
    await page.getByText('fixture log contents', { exact: true }).waitFor();
    await page.getByText('仅显示文件开头', { exact: true }).waitFor();

    const openArchive = page.getByRole('button', { name: '打开 archive', exact: true });
    const archiveRow = page.getByRole('row').filter({ has: openArchive });
    const deleteItem = page.getByRole('menuitem', { name: '删除', exact: true });
    const deleteStart = await page.evaluate(() => window.__sshMock.calls.length);
    const deleteOperations = () => page.evaluate(start => window.__sshMock.calls.slice(start)
      .filter(call => ['remote_ssh_delete', 'remote_ssh_read_dir'].includes(call.command))
      .map(({ command, sessionId, path, kind }) => ({ command, sessionId, path, kind: kind ?? null })), deleteStart);
    const fileDelete = { command: 'remote_ssh_delete', ...fileDownload, kind: 'file' };
    const folderDelete = {
      command: 'remote_ssh_delete', sessionId: fileDownload.sessionId, path: `${folderDownload.path}/archive`, kind: 'directory',
    };
    const directoryRefresh = {
      command: 'remote_ssh_read_dir', sessionId: fileDownload.sessionId, path: folderDownload.path, kind: null,
    };
    const requestDelete = async (target, title, remotePath) => {
      await target.click({ button: 'right' });
      await deleteItem.click();
      const dialog = page.getByRole('dialog', { name: title, exact: true });
      await dialog.getByText(remotePath, { exact: true }).waitFor();
      return dialog;
    };
    const confirmDelete = dialog => dialog.getByRole('button', { name: '确认删除', exact: true }).click();

    let deleteDialog = await requestDelete(previewStatus, '确认删除远程文件', fileDelete.path);
    assert.deepEqual(await deleteOperations(), []);
    await deleteDialog.getByRole('button', { name: /^取\s*消$/ }).click();
    await deleteDialog.waitFor({ state: 'hidden' });
    assert.deepEqual(await deleteOperations(), []);
    assert.equal(await previewStatus.isVisible(), true);

    deleteDialog = await requestDelete(previewStatus, '确认删除远程文件', fileDelete.path);
    assert.deepEqual(await deleteOperations(), []);
    await confirmDelete(deleteDialog);
    await previewStatus.waitFor({ state: 'detached' });
    await page.getByText(/^已删除/).waitFor();
    assert.deepEqual(await deleteOperations(), [fileDelete, directoryRefresh]);

    const archiveKind = archiveRow.getByRole('cell', { name: '目录', exact: true });
    await page.evaluate(() => { window.__sshMock.failDelete = true; });
    deleteDialog = await requestDelete(archiveKind, '确认删除远程文件夹', folderDelete.path);
    await deleteDialog.getByText(/该文件夹及其全部内容/).waitFor();
    assert.deepEqual(await deleteOperations(), [fileDelete, directoryRefresh]);
    await confirmDelete(deleteDialog);
    await page.getByText(/fixture-delete-failed/).waitFor();
    await deleteDialog.waitFor({ state: 'hidden' });
    assert.equal(await openArchive.isVisible(), true);
    assert.deepEqual(await deleteOperations(), [fileDelete, directoryRefresh, folderDelete, directoryRefresh]);

    await page.evaluate(() => { window.__sshMock.failDelete = false; });
    deleteDialog = await requestDelete(archiveKind, '确认删除远程文件夹', folderDelete.path);
    await confirmDelete(deleteDialog);
    await openArchive.waitFor({ state: 'detached' });
    await page.getByText(/^已删除/).waitFor();
    assert.deepEqual(await deleteOperations(), [fileDelete, directoryRefresh, folderDelete, directoryRefresh, folderDelete, directoryRefresh]);
    results.push('右键删除文件和文件夹须确认，取消保留文件，删除成功和失败后均刷新当前目录');

    await page.getByLabel('远程目录路径', { exact: true }).fill('/unavailable');
    await page.getByRole('button', { name: '打开目录' }).click();
    await page.getByText(/fixture-directory-error/).waitFor();
    await page.getByText('当前目录 /home/fixture/logs', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'SSH 终端' }).click();
    await page.locator('.xterm').waitFor();
    assert.equal(await page.evaluate(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_close')), false);
    await page.getByRole('tab', { name: '远程文件' }).click();
    await page.getByRole('button', { name: '上级目录' }).click();
    await page.getByText('当前目录 /home/fixture', { exact: true }).waitFor();
    await page.getByLabel('远程目录路径', { exact: true }).fill('/paged');
    await page.getByRole('button', { name: '打开目录' }).click();
    await page.getByRole('button', { name: '预览 paged-0', exact: true }).waitFor();
    const directoryWindow = page.locator('.remote-ops-directory-window');
    await directoryWindow.evaluate(view => {
      view.scrollTop = view.scrollHeight / 2;
      view.dispatchEvent(new Event('scroll'));
      view.scrollTop = view.scrollHeight;
      view.dispatchEvent(new Event('scroll'));
    });
    await page.getByRole('button', { name: '预览 paged-499', exact: true }).waitFor();
    const ranges = await page.evaluate(() => window.__sshMock.calls
      .filter(call => call.command === 'remote_ssh_read_dir' && call.path === '/paged').map(call => call.window));
    assert.equal(ranges[0].revision, null);
    assert.ok(ranges.slice(1).every(range => range.revision === 'fixture-paged'));
    assert.ok(ranges.every(range => range.limit <= 64 && (range.offset < 64 || range.offset > 430)));
    assert.ok(await directoryWindow.getByRole('row').count() < 90);
    results.push('大目录首屏有界，快速跳转沿用句柄并跳过中间请求');
    await page.getByLabel('远程目录路径', { exact: true }).fill('/slow');
    await page.getByRole('button', { name: '打开目录' }).click();
    await page.waitForFunction(() => window.__sshMock.resolveDirectory);
    results.push('继承模块运维的平台设备和维护账号，登录请求无用户名密码，目录浏览、受限预览及页签保活通过');
  }
  await leaveWorkspace();
  await page.locator('.xterm').waitFor({ state: 'detached' });
  if (!baseline) {
    await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_close' && call.sessionId === 'fixture-session-1'));
  }
  await openWorkspace();
  await page.locator('.xterm').waitFor();
  if (!baseline) {
    await page.evaluate(() => window.__sshMock.resolveDirectory({ path: '/old-device', entries: [] }));
    await page.getByRole('tab', { name: '远程文件' }).click();
    await page.getByText('SSH 连接建立后可浏览远程文件', { exact: true }).waitFor();
    assert.equal(await page.getByText('当前目录 /old-device').count(), 0);
    await page.getByRole('tab', { name: 'SSH 终端' }).click();
  }
  assert.equal(await page.locator('.xterm').count(), 1);
  if (baseline) assert.equal(await sshPasswordInput.inputValue(), '');
  results.push(baseline ? '离页释放、重新打开与清除密码通过' : '离页释放并隔离旧目录响应');
  if (baseline) await loginToBaseline();
  await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 2);
  await page.evaluate(() => window.__sshMock.rejectOpen('测试SSH目标不可达'));
  await page.getByText(/测试SSH目标不可达/).first().waitFor();
  await page.screenshot({ path: path.join(output, 'ssh-error.png'), fullPage: true });
  results.push('连接失败持续可见反馈通过');
  if (!baseline) {
    assert.equal(await page.evaluate(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length), 2);
    await page.getByRole('button', { name: '重试连接', exact: true }).click();
    await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 3);
  }
  await leaveWorkspace();
  await page.locator('.xterm').waitFor({ state: 'detached' });
  if (!baseline) {
    await page.evaluate(() => window.__sshMock.resolveOpen('fixture-late-session'));
    await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_close' && call.sessionId === 'fixture-late-session'));
    results.push('离开页面时关闭稍后才返回的会话');
  }
  await openWorkspace();
  await page.locator('.xterm').waitFor();
  if (baseline) await loginToBaseline();
  await page.waitForFunction(count => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === count, baseline ? 3 : 4);
  if (baseline) {
    await page.evaluate(() => {
      window.__sshMock.deferTrust = true;
      window.__sshMock.resolveOpen('fixture-session-old');
      window.__sshMock.events.onmessage({ type: 'host_key', device_id: 'fixture-device', fingerprint: 'SHA256:pending-old' });
    });
    await page.getByText('SHA256:pending-old', { exact: true }).waitFor();
    await trust.click();
    await page.waitForFunction(() => window.__sshMock.resolveTrust !== null);
    await leaveWorkspace();
    await page.locator('.xterm').waitFor({ state: 'detached' });
    await openWorkspace();
    await page.locator('.xterm').waitFor();
    await loginToBaseline();
    await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 4);
    await page.evaluate(() => {
      window.__sshMock.resolveOpen('fixture-session-new');
      window.__sshMock.events.onmessage({ type: 'host_key', device_id: 'fixture-device', fingerprint: 'SHA256:current-new' });
    });
    await page.getByText('SHA256:current-new', { exact: true }).waitFor();
    await page.evaluate(async () => {
      window.__sshMock.resolveTrust();
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await page.getByText('SHA256:current-new', { exact: true }).isVisible(), true);
    results.push('历史基线的旧会话确认回调不会覆盖新指纹');
  } else {
    const handshakeError = 'SSH 握手失败';
    const retry = page.getByRole('button', { name: '重试连接', exact: true });
    const connected = page.getByText('SSH 已连接', { exact: true });
    await page.evaluate(message => {
      const mock = window.__sshMock;
      mock.previousSessionEvents = mock.events;
      mock.resolveOpen('fixture-session-old');
      mock.events.onmessage({ type: 'closed', message });
    }, handshakeError);
    const failure = page.getByText(handshakeError, { exact: true }).first();
    await failure.waitFor();
    await retry.waitFor();
    await page.evaluate(async () => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await failure.isVisible(), true);
    assert.equal(await connected.count(), 0);
    assert.equal(await trust.count(), 0);
    assert.equal(await page.evaluate(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length), 4);
    await retry.click();
    await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 5);
    await page.evaluate(() => {
      window.__sshMock.resolveOpen('fixture-session-new');
      window.__sshMock.events.onmessage({ type: 'connected' });
    });
    await connected.waitFor();
    await page.evaluate(async () => {
      window.__sshMock.previousSessionEvents.onmessage({ type: 'closed', message: 'fixture-closed-old-session' });
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await connected.isVisible(), true);
    assert.equal(await retry.count(), 0);
    assert.equal(await page.getByText('fixture-closed-old-session', { exact: true }).count(), 0);
    results.push('SSH 握手失败时显示原因并等待手动重试，旧会话关闭事件不会影响新连接');
  }
  await leaveWorkspace();
  await page.locator('.xterm').waitFor({ state: 'detached' });
  // 强制组件观察器初始化失败，错误必须可见且可通过关闭重开恢复。
  await page.evaluate(() => {
    const Original = window.ResizeObserver;
    window.__sshMock.originalResizeObserver = Original;
    window.ResizeObserver = class extends Original {
      observe(target, options) {
        if (target instanceof HTMLElement && (target.style.height === '460px' || target.matches('.remote-ops-terminal'))
          && target.querySelector(':scope > .xterm')) {
          throw new Error('fixture-init-error');
        }
        return super.observe(target, options);
      }
    };
  });
  await openWorkspace();
  await page.getByText(baseline ? '终端初始化失败，请关闭窗口后重试' : '终端初始化失败，请重试', { exact: true }).waitFor();
  if (baseline) assert.equal(await loginButton.isDisabled(), true);
  else assert.equal(await page.evaluate(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length), 5);
  if (baseline) await leaveWorkspace();
  await page.evaluate(() => { window.ResizeObserver = window.__sshMock.originalResizeObserver; });
  if (baseline) await openWorkspace();
  else await page.getByRole('button', { name: '重试', exact: true }).click();
  if (baseline) await page.getByText('终端已就绪，请登录', { exact: true }).waitFor();
  else await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 6);
  await page.locator('.xterm').waitFor();
  results.push('初始化失败反馈及重试恢复通过');
  if (!baseline) {
    await leaveWorkspace();
    await page.locator('.xterm').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '模块运维切换直连', exact: true }).click();
    await page.getByRole('button', { name: '模拟平台暂不可用' }).click();
    await page.evaluate(() => { window.__sshMock.credentialMethod = null; });
    await openWorkspace();
    await page.getByText('请在模块运维的「设备维护凭据」配置 SSH 账号和密码', { exact: true }).waitFor();
    await page.getByText('SSH 未连接', { exact: true }).waitFor();
    await leaveWorkspace();
    await page.evaluate(() => { window.__sshMock.credentialMethod = 'certificate'; });
    await openWorkspace();
    await page.getByText('远程运维需要使用设备密码登录，请在模块运维的「设备维护凭据」中配置', { exact: true }).waitFor();
    await page.getByText('SSH 未连接', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length), 6);
    results.push('未保存凭据或仅配置证书时提示在模块运维配置设备密码');
    await leaveWorkspace();
    await page.evaluate(() => {
      window.__sshMock.credentialMethod = null;
      window.__sshMock.platformDefaultSshAccount = 'megsky@192.0.2.10:10022';
    });
    await openWorkspace();
    await page.getByText('megsky@192.0.2.10:10022', { exact: true }).waitFor();
    await page.getByText('默认 SSH 凭据', { exact: true }).waitFor();
    assert.equal(await page.getByRole('spinbutton', { name: 'SSH 端口', exact: true }).count(), 0);
    assert.equal(await page.getByRole('radio', { name: '直连', exact: true }).count(), 0);
    const deviceAddress = page.getByRole('textbox', { name: '设备地址', exact: true });
    if (await deviceAddress.count()) assert.equal(await deviceAddress.isEditable(), false);
    await page.waitForFunction(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === 7);
    const directOpen = await page.evaluate(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').at(-1));
    assert.deepEqual(directOpen.target, { mode: 'direct', manager_addr: '192.0.2.10:17000' });
    assert.deepEqual(directOpen.argKeys.sort(), ['cols', 'events', 'rows', 'target']);
    const invoked = await page.evaluate(() => window.__sshMock.calls.map(call => call.command));
    assert.equal(invoked.includes('remote_list_devices'), false);
    assert.equal(invoked.includes('remote_select_device'), false);
    assert.equal(invoked.includes('remote_use_direct'), false);
    await page.evaluate(() => {
      window.__sshMock.resolveOpen('fixture-direct-session');
      window.__sshMock.events.onmessage({ type: 'connected' });
    });
    await page.getByRole('tab', { name: '远程文件' }).click();
    await page.getByText('当前目录 /home/fixture', { exact: true }).waitFor();
    await page.evaluate(() => { window.__sshMock.deferDialog = true; });
    await page.getByRole('button', { name: '上传文件', exact: true }).click();
    await page.waitForFunction(() => window.__sshMock.resolveDialog);
    await page.getByRole('button', { name: '模拟平台登录失效' }).click();
    await page.locator('.xterm').waitFor({ state: 'detached' });
    await page.waitForFunction(() => window.__sshMock.calls.some(call => call.command === 'remote_ssh_close' && call.sessionId === 'fixture-direct-session'));
    await page.evaluate(async () => {
      window.__sshMock.resolveDialog(['C:/fixture/late-upload.txt']);
      await new Promise(requestAnimationFrame);
    });
    assert.equal(await page.evaluate(() => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_upload').length), 2);
    results.push('平台暂不可用时使用本机默认 SSH 凭据直连浏览，登录失效关闭会话并忽略迟到的本地选择');

    await page.goto(fixtureUrl);
    await openWorkspace();
    await page.waitForFunction(() => window.__sshMock.resolveOpen);
    await page.evaluate(() => {
      const mock = window.__sshMock;
      mock.firstTabEvents = mock.events;
      mock.resolveOpen('fixture-tab-a');
      mock.events.onmessage({ type: 'connected' });
    });
    const sshSection = page.getByRole('tab', { name: 'SSH 终端', exact: true });
    const filesSection = page.getByRole('tab', { name: '远程文件', exact: true });
    const sshTab = number => page.getByRole('tab', { name: `SSH ${number}`, exact: true });
    const addSshTab = page.getByRole('button', { name: '新建 SSH 标签', exact: true });
    const expectAddAfterTab = async number => {
      const tab = await page.locator('.ant-tabs-tab').filter({ has: sshTab(number) }).boundingBox();
      const add = await addSshTab.boundingBox();
      const gap = add.x - (tab.x + tab.width);
      assert.ok(gap >= 0 && gap <= 16, `新建按钮应紧跟 SSH ${number}，实际间距为 ${gap}px`);
    };
    const connectedNotice = page.getByText('SSH 已连接', { exact: true });
    const terminalRows = page.locator('.xterm-rows:visible');
    await connectedNotice.waitFor();
    assert.ok((await sshTab(1).boundingBox()).y > (await sshSection.boundingBox()).y);
    await expectAddAfterTab(1);
    await addSshTab.click();
    await page.waitForFunction(() => window.__sshMock.events !== window.__sshMock.firstTabEvents);
    await page.evaluate(() => {
      const mock = window.__sshMock;
      const output = text => ({ type: 'data', bytes: Array.from(new TextEncoder().encode(text)) });
      mock.resolveOpen('fixture-tab-b');
      mock.events.onmessage({ type: 'connected' });
      mock.firstTabEvents.onmessage(output('session A output'));
      mock.events.onmessage(output('session B output'));
    });
    await connectedNotice.waitFor();
    await expectAddAfterTab(2);
    await terminalRows.getByText('session B output').waitFor();
    assert.equal(await terminalRows.getByText('session A output').count(), 0);
    await sshTab(1).click();
    await terminalRows.getByText('session A output').waitFor();
    assert.equal(await terminalRows.getByText('session B output').count(), 0);
    await filesSection.click();
    await sshTab(1).waitFor({ state: 'hidden' });
    await page.getByRole('row', { name: /logs/ }).getByRole('cell', { name: '目录', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: '下载', exact: true }).click();
    await page.waitForFunction(() => window.__sshMock.calls.some(call =>
      call.command === 'remote_ssh_download' && call.sessionId === 'fixture-tab-a'));
    await sshSection.click();
    await sshTab(2).click();
    await filesSection.click();
    await page.getByText('正在下载 logs', { exact: true }).waitFor();
    await sshSection.click();
    await page.locator('.ant-tabs-tab').filter({ has: sshTab(1) })
      .getByRole('button', { name: '关闭 SSH 标签', exact: true }).click();
    const closeTabDialog = page.getByRole('dialog', { name: '关闭 SSH 标签？', exact: true });
    await closeTabDialog.getByRole('button', { name: '关闭标签', exact: true }).click();
    await sshTab(1).waitFor({ state: 'detached' });
    await terminalRows.getByText('session B output').waitFor();
    assert.equal(await page.evaluate(() => window.__sshMock.calls.some(call =>
      call.command === 'remote_ssh_read_dir' && call.sessionId === 'fixture-tab-b')), false);
    await filesSection.click();
    await page.waitForFunction(() => window.__sshMock.calls.some(call =>
      call.command === 'remote_ssh_read_dir' && call.sessionId === 'fixture-tab-b'));
    const closedTabs = await page.evaluate(() => window.__sshMock.calls
      .filter(call => call.command === 'remote_ssh_close').map(call => call.sessionId));
    assert.deepEqual(closedTabs, ['fixture-tab-a']);
    results.push('两行标签布局、终端输出隔离、文件传输保活和关闭标签后的会话切换');

    await sshSection.click();
    await page.setViewportSize({ width: 400, height: 1000 });
    for (let number = 3; number <= 8; number += 1) {
      await addSshTab.click();
      await page.waitForFunction(count => window.__sshMock.calls.filter(call => call.command === 'remote_ssh_open').length === count, number);
      await page.evaluate(id => {
        const mock = window.__sshMock;
        mock.resolveOpen(id);
        mock.events.onmessage({ type: 'connected' });
      }, `fixture-tab-${number}`);
      await connectedNotice.waitFor();
    }
    const tabStrip = page.locator('.remote-ops-terminal-tabs > .ant-tabs-nav .ant-tabs-nav-wrap');
    const tabList = tabStrip.locator('.ant-tabs-nav-list');
    const scrolledRight = ([list, expected]) => {
      const offset = list.parentElement.getBoundingClientRect().left - list.getBoundingClientRect().left;
      return expected ? offset > 1 : Math.abs(offset) < 1;
    };
    const tabListHandle = await tabList.elementHandle();
    await page.waitForFunction(scrolledRight, [tabListHandle, true]);
    const addPosition = await addSshTab.boundingBox();
    await tabStrip.hover();
    await page.mouse.wheel(0, -1000);
    await page.waitForFunction(scrolledRight, [tabListHandle, false]);
    await page.mouse.wheel(0, 1000);
    await page.waitForFunction(scrolledRight, [tabListHandle, true]);
    assert.deepEqual(await addSshTab.boundingBox(), addPosition);
    results.push('可连续新建多个 SSH 标签，滚轮左右浏览标签时新建按钮固定在右侧');
  }
  assert.deepEqual(failures, [], '页面不应存在未捕获异常');
  const report = { results, pageErrors: failures, output };
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  if (page) await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
  const report = { results, pageErrors: failures, error: String(error), output };
  await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally { await browser?.close(); await server.close(); }
