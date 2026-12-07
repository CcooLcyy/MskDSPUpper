import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';

// 使用真实的模块运维凭据窗口与虚构 IPC 验证设备关联、读取和保存。
const root = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/').replace(/\/$/, '');
const output = await fs.mkdtemp(path.join(os.tmpdir(), 'mskdsp-security-credentials-'));
const { chromium } = await (process.env.MSKDSP_PLAYWRIGHT_MODULE
  ? import(pathToFileURL(process.env.MSKDSP_PLAYWRIGHT_MODULE)) : import('playwright'));
const { createServer } = await import(pathToFileURL(root + '/node_modules/vite/dist/node/index.js'));
const { default: react } = await import(pathToFileURL(root + '/node_modules/@vitejs/plugin-react/dist/index.js'));
const entry = path.join(output, 'entry.tsx');
await fs.writeFile(entry, `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App, ConfigProvider } from 'antd';
import ModuleOpsMaintenance from ${JSON.stringify('/@fs/' + root + '/src/components/remote/ModuleOpsMaintenance.tsx')};
import { changeModuleOpsConnection } from ${JSON.stringify('/@fs/' + root + '/src/utils/module-ops-connection.ts')};

Object.assign(window, {
  switchMaintenanceTarget: (target: unknown) => changeModuleOpsConnection(async () => {
    Reflect.get(window, '__credentialMock').target = target;
  }),
});
createRoot(document.getElementById('root')!).render(<React.StrictMode><ConfigProvider><App><ModuleOpsMaintenance /></App></ConfigProvider></React.StrictMode>);
`);
const aliases = {};
for (const name of ['react-dom', 'react', 'antd', '@tauri-apps/api', '@ant-design/icons']) aliases[name] = root + '/node_modules/' + name;
const server = await createServer({ configFile: false, root, cacheDir: path.join(output, '.vite'), plugins: [react(), {
  name: 'security-credentials-fixture', configureServer(vite) {
    vite.middlewares.use('/__security-credentials', (_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><head><meta charset="utf-8"><script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script></head><body><div id="root"></div><script type="module" src=${JSON.stringify('/@fs/' + entry.replaceAll('\\', '/'))}></script></body></html>`);
    });
  },
}], resolve: { alias: aliases }, server: { host: '127.0.0.1', port: 0, fs: { allow: [root, output] }, watch: null, hmr: false }, logLevel: 'error' });
await server.listen();
let browser;
let page;
const failures = [];
const results = [];
const direct = { mode: 'direct', manager_addr: '192.0.2.1:17000' };
const remote = { mode: 'remote', endpoint: 'https://platform.fixture.example', device_id: 'fixture-dsp' };
const account = 'fixture@192.0.2.1:10022';
const directDefaultAccount = 'megsky@192.0.2.1:10022';
try {
  browser = await chromium.launch({ headless: true, args: ['--no-proxy-server'], ...(process.env.MSKDSP_BROWSER_EXECUTABLE ? { executablePath: process.env.MSKDSP_BROWSER_EXECUTABLE } : {}) });
  page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => failures.push(error.message));
  await page.addInitScript(({ direct, account, directDefaultAccount }) => {
    const targetKey = target => JSON.stringify(target);
    const mock = window.__credentialMock = {
      target: direct,
      profiles: {
        [targetKey(direct)]: {
          sshAccount: account,
          auth: { method: 'password', password: 'fixture-stored-ssh' },
          sudoPassword: 'fixture-stored-sudo',
          reuseSshPasswordForSudo: false,
        },
      },
      calls: [],
      pending: [],
      deferReads: false,
      directDefaultStored: false,
      directDefaultPackaged: false,
    };
    let callback = 0;
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => ++callback, unregisterCallback: () => {},
      invoke: async (command, args) => {
        mock.calls.push({ command, args });
        if (command === 'get_module_ops_maintenance') {
          const target = mock.target;
          const saved = mock.profiles[targetKey(target)];
          const summary = {
            target,
            profile: saved ? {
              ssh_account: saved.sshAccount,
              auth_method: saved.auth.method,
              reuse_ssh_password_for_sudo: saved.reuseSshPasswordForSudo,
            } : null,
          };
          if (!saved && target.mode === 'direct') {
            summary.suggested_ssh_account = directDefaultAccount;
            if (mock.directDefaultStored || mock.directDefaultPackaged) {
              summary.platform_default_ssh_account = directDefaultAccount;
              summary.uses_packaged_default_ssh = mock.directDefaultPackaged;
            }
          }
          if (mock.deferReads) return new Promise(resolve => mock.pending.push(() => resolve(summary)));
          return summary;
        }
        if (targetKey(args?.target) !== targetKey(mock.target)) throw new Error('fixture target changed');
        if (command === 'save_module_ops_maintenance') {
          mock.profiles[targetKey(args.target)] = args;
          return;
        }
        if (command === 'clear_module_ops_maintenance') {
          delete mock.profiles[targetKey(args.target)];
          return;
        }
        throw new Error('Unexpected maintenance command ' + command);
      },
    };
  }, { direct, account, directDefaultAccount });
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/__security-credentials', { waitUntil: 'commit', timeout: 15000 });

  const dialog = page.getByRole('dialog', { name: '设备维护凭据' });
  const directAccount = dialog.getByLabel('SSH 上传账号', { exact: true });
  const remoteUser = dialog.getByLabel('SSH 用户名', { exact: true });
  const ssh = dialog.getByLabel('SSH 密码', { exact: true });
  const sudo = dialog.getByLabel('独立 sudo 密码', { exact: true });
  const reuse = dialog.getByRole('switch', { name: 'sudo 使用 SSH 密码' });
  const saveButton = dialog.getByRole('button', { name: '保存凭据', exact: true });
  const defaultPasswordHint = '使用系统默认 SSH 密码';
  const defaultPasswordInput = dialog.getByPlaceholder(defaultPasswordHint, { exact: true });
  const closed = () => dialog.waitFor({ state: 'hidden' });
  const open = async () => {
    await page.getByRole('button', { name: '设备维护凭据', exact: true }).click({ timeout: 45000 });
    await dialog.waitFor();
  };
  const save = async () => {
    await saveButton.click();
    await closed();
  };
  const clear = async () => {
    await dialog.getByRole('button', { name: '清除已保存凭据', exact: true }).click();
    await closed();
  };
  const mutations = () => page.evaluate(() => window.__credentialMock.calls
    .filter(({ command }) => /^(save|clear)_module_ops_maintenance$/.test(command)));

  await open();
  await dialog.getByText('直连设备 ' + direct.manager_addr, { exact: true }).waitFor();
  await dialog.getByText('已保存凭据', { exact: true }).waitFor();
  assert.equal(await directAccount.inputValue(), account);
  assert.equal(await ssh.inputValue(), '');
  assert.equal(await sudo.inputValue(), '');
  assert.deepEqual(await mutations(), []);
  await reuse.click();
  await sudo.waitFor({ state: 'hidden' });
  await ssh.fill('fixture-new-ssh');
  await save();
  assert.deepEqual((await mutations()).at(-1), {
    command: 'save_module_ops_maintenance',
    args: {
      target: direct, sshAccount: account, auth: { method: 'password', password: 'fixture-new-ssh' },
      sudoPassword: '', reuseSshPasswordForSudo: true,
    },
  });
  results.push('直连凭据仅回显账号及方式，密码认证可复用 SSH 密码');

  await open();
  assert.equal(await directAccount.inputValue(), account);
  assert.equal(await ssh.inputValue(), '');
  await clear();
  assert.deepEqual((await mutations()).at(-1), {
    command: 'clear_module_ops_maintenance', args: { target: direct },
  });

  await page.evaluate(() => { window.__credentialMock.directDefaultStored = true; });
  await open();
  await defaultPasswordInput.waitFor();
  assert.equal(await directAccount.inputValue(), directDefaultAccount);
  assert.equal(await ssh.inputValue(), '');
  assert.equal(await dialog.getByRole('radio', { name: '密码', exact: true }).isChecked(), true);
  assert.equal(await reuse.getAttribute('aria-checked'), 'true');
  assert.equal(await sudo.count(), 0);
  await save();
  assert.deepEqual((await mutations()).at(-1), {
    command: 'save_module_ops_maintenance',
    args: {
      target: direct, sshAccount: directDefaultAccount, auth: { method: 'password', password: '' },
      sudoPassword: '', reuseSshPasswordForSudo: true, useDefaultSshPassword: true,
    },
  });
  results.push('直连默认凭据在可编辑表单中显示，直接保存时提交系统密码使用标记和空密码字段');

  await open();
  await clear();
  await open();
  await defaultPasswordInput.waitFor();
  await directAccount.fill(account);
  await defaultPasswordInput.waitFor({ state: 'hidden' });
  const beforeInvalidSave = (await mutations()).length;
  await saveButton.click();
  await dialog.getByText('请输入 SSH 密码', { exact: true }).waitFor();
  assert.equal((await mutations()).length, beforeInvalidSave);
  await directAccount.fill(directDefaultAccount);
  await ssh.fill('fixture-manual-ssh');
  await save();
  assert.deepEqual((await mutations()).at(-1), {
    command: 'save_module_ops_maintenance',
    args: {
      target: direct, sshAccount: directDefaultAccount, auth: { method: 'password', password: 'fixture-manual-ssh' },
      sudoPassword: '', reuseSshPasswordForSudo: true,
    },
  });
  results.push('直连账号改动后必须填写密码，手动输入的密码优先于系统默认密码');

  await open();
  await clear();
  await page.evaluate(() => {
    window.__credentialMock.directDefaultStored = false;
    window.__credentialMock.directDefaultPackaged = true;
  });
  await open();
  await dialog.getByText('随包默认凭据', { exact: true }).waitFor();
  await dialog.getByText('SSH 上传账号 ' + directDefaultAccount, { exact: true }).waitFor();
  assert.equal(await ssh.count(), 0);
  assert.equal(await saveButton.count(), 0);
  await dialog.getByRole('button', { name: '设置专用凭据', exact: true }).click();
  assert.equal(await directAccount.inputValue(), directDefaultAccount);
  assert.equal(await ssh.inputValue(), '');
  const beforePackagedSave = (await mutations()).length;
  await saveButton.click();
  await dialog.getByText('请输入 SSH 密码', { exact: true }).waitFor();
  assert.equal((await mutations()).length, beforePackagedSave);
  await page.keyboard.press('Escape');
  await closed();
  results.push('随包默认凭据可直接使用，设置专用凭据时必须填写密码');

  await page.evaluate(() => { window.__credentialMock.directDefaultPackaged = false; });
  await open();
  await dialog.getByText('未配置凭据', { exact: true }).waitFor();
  assert.equal(await directAccount.inputValue(), directDefaultAccount);
  assert.notEqual(await ssh.getAttribute('placeholder'), defaultPasswordHint);
  await directAccount.fill(account);
  await ssh.fill('fixture-secret-before-certificate');
  await dialog.locator('.ant-segmented-item').filter({ hasText: '证书' }).click();
  await ssh.waitFor({ state: 'hidden' });
  await sudo.fill('fixture-certificate-sudo');
  await save();
  assert.deepEqual((await mutations()).at(-1), {
    command: 'save_module_ops_maintenance',
    args: {
      target: direct, sshAccount: account, auth: { method: 'certificate' },
      sudoPassword: 'fixture-certificate-sudo', reuseSshPasswordForSudo: false,
    },
  });
  results.push('清除凭据按当前设备执行，直连证书认证只发送独立 sudo 密码');

  await page.evaluate(() => { window.__credentialMock.deferReads = true; });
  await open();
  await page.waitForFunction(() => window.__credentialMock.pending.length > 0);
  await page.evaluate(async target => {
    window.__credentialMock.deferReads = false;
    await window.switchMaintenanceTarget(target);
  }, remote);
  await dialog.getByText('平台设备 ' + remote.device_id, { exact: true }).waitFor();
  await page.evaluate(async () => {
    window.__credentialMock.pending.splice(0).forEach(resolve => resolve());
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await directAccount.count(), 0);
  assert.equal(await dialog.getByText('证书', { exact: true }).count(), 0);
  assert.equal(await remoteUser.inputValue(), 'megsky');
  assert.equal(await ssh.inputValue(), '');
  await remoteUser.fill('fixture_remote');
  await ssh.fill('fixture-remote-ssh');
  await reuse.click();
  await sudo.fill('fixture-remote-sudo');
  await save();
  assert.deepEqual((await mutations()).at(-1), {
    command: 'save_module_ops_maintenance',
    args: {
      target: remote, sshAccount: 'fixture_remote', auth: { method: 'password', password: 'fixture-remote-ssh' },
      sudoPassword: 'fixture-remote-sudo', reuseSshPasswordForSudo: false,
    },
  });
  results.push('平台设备切换后忽略旧直连凭据，按新设备保存用户名和独立 sudo 密码');

  await open();
  assert.equal(await remoteUser.inputValue(), 'fixture_remote');
  assert.equal(await ssh.inputValue(), '');
  assert.equal(await sudo.inputValue(), '');
  assert.deepEqual(failures, []);
  await page.screenshot({ path: path.join(output, 'credentials-summary.png'), fullPage: true });
  await fs.writeFile(path.join(output, 'results.json'), JSON.stringify({ results, failures }, null, 2));
  console.log(JSON.stringify({ output, results }, null, 2));
} catch (error) {
  await page?.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
  console.error(JSON.stringify({ output, results, failures }));
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
