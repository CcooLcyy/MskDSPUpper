import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 无 WSL 的 Windows 也执行索引和指令流用例，Linux 额外覆盖真实目录描述符。
test('下位机增量助手按实际压缩段重建完整包并安全处理失败', () => {
  const path = fileURLToPath(new URL('./lower_update_delta_test.py', import.meta.url));
  const windows = process.platform === 'win32';
  const inventory = windows && spawnSync('wsl.exe', ['--list', '--quiet'], {
    encoding: 'utf16le', timeout: 20_000,
  });
  const wsl = windows && inventory.status === 0 && inventory.stdout.trim();
  const command = wsl ? 'wsl.exe' : windows ? 'python' : 'python3';
  const args = wsl
    ? ['--exec', 'python3', '-B', path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive) => '/mnt/' + drive.toLowerCase())]
    : ['-B', path];
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, [result.stdout, result.stderr].join('\n'));
});
