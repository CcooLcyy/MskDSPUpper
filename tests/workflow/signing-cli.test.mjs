import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readJsonFile } from '../../scripts/workflow/lib/filesystem.mjs';
import { createSigningLock } from '../../scripts/workflow/prepare-signing-cli.mjs';

const cli = '@tauri-apps/cli';
const native = '@tauri-apps/cli-win32-x64-msvc';
const source = readJsonFile(new URL('../../package-lock.json', import.meta.url));

test('签名准备脚本只在全新临时目录生成相互匹配的清单和锁文件', (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'upper-signing-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../../scripts/workflow/prepare-signing-cli.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script], { cwd: temp, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: temp } });
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const directory = path.join(temp, 'upper-signing-cli');
  const lock = readJsonFile(path.join(directory, 'package-lock.json'));
  assert.deepEqual(lock, createSigningLock(source));
  assert.deepEqual(readJsonFile(path.join(directory, 'package.json')), lock.packages['']);
  assert.notEqual(run().status, 0, '不得复用已有签名依赖目录');
});

test('签名锁仅将 CLI 和 Windows x64 后端作为必装包，沿用主锁下载地址和摘要', () => {
  const result = createSigningLock(source);
  assert.deepEqual(Object.keys(result.packages).sort(), ['', 'node_modules/' + cli, 'node_modules/' + native]);
  assert.deepEqual(Object.keys(result.packages[''].dependencies).sort(), [cli, native]);
  for (const name of [cli, native]) {
    const key = 'node_modules/' + name;
    const { version, resolved, integrity } = source.packages[key];
    assert.equal(result.packages[''].dependencies[name], version);
    assert.deepEqual(result.packages[key], { version, resolved, integrity });
  }
});

test('签名锁拒绝缺包、错误版本、无效摘要、非 HTTPS 地址和未审查的依赖', () => {
  const cliKey = 'node_modules/' + cli;
  const nativeKey = 'node_modules/' + native;
  for (const change of [
    (packages) => { delete packages[nativeKey]; },
    (packages) => { packages[nativeKey].version = '0.0.0'; },
    (packages) => { delete packages[cliKey].optionalDependencies[native]; },
    (packages) => { delete packages[cliKey].integrity; },
    (packages) => { packages[nativeKey].integrity = 'sha512-invalid'; },
    (packages) => { packages[cliKey].resolved = 'file:../cli'; },
    (packages) => { packages[cliKey].dependencies = { extra: '1.0.0' }; },
  ]) {
    const lock = structuredClone(source);
    change(lock.packages);
    assert.throws(() => createSigningLock(lock), /签名依赖/);
  }
});
