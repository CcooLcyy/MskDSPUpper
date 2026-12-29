import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonFile } from './lib/filesystem.mjs';
import { logInfo } from './lib/runtime.mjs';

const cli = '@tauri-apps/cli';
const native = '@tauri-apps/cli-win32-x64-msvc';

export function createSigningLock(lock) {
  const root = { name: 'upper-signing-cli', version: '1.0.0', private: true, dependencies: {} };
  const packages = { '': root };
  for (const name of [cli, native]) {
    const key = 'node_modules/' + name;
    const entry = lock.packages?.[key];
    if (lock.lockfileVersion !== 3 || !entry || !/^\d+\.\d+\.\d+$/.test(entry.version)
      || !/^https:\/\//.test(entry.resolved) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)
      || entry.dependencies || entry.peerDependencies) {
      throw new Error('签名依赖的锁定信息无效或依赖结构已变更，请检查主锁文件中的 ' + name);
    }
    const { version, resolved, integrity } = entry;
    // 将 Windows 后端列为直接依赖，避免 npm 将后端安装失败当作可选项忽略。
    root.dependencies[name] = version;
    packages[key] = { version, resolved, integrity };
  }
  if (root.dependencies[cli] !== root.dependencies[native]
    || lock.packages['node_modules/' + cli].optionalDependencies?.[native] !== root.dependencies[native]) {
    throw new Error('签名依赖的 Tauri CLI 和 Windows x64 后端版本不匹配');
  }
  return { name: root.name, version: root.version, lockfileVersion: 3, requires: true, packages };
}

if (import.meta.main) {
  const lock = createSigningLock(readJsonFile(new URL('../../package-lock.json', import.meta.url)));
  const directory = path.join(process.env.RUNNER_TEMP, 'upper-signing-cli');
  fs.mkdirSync(directory);
  writeJsonFile(path.join(directory, 'package.json'), lock.packages['']);
  writeJsonFile(path.join(directory, 'package-lock.json'), lock);
  logInfo('已从主锁文件提取签名依赖', lock.packages[''].dependencies);
}
