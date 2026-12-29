import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/workflow/parallel-rust-args.ps1', import.meta.url));
const windows = { skip: process.platform !== 'win32' };
const trial = {
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/heads/main',
  PARALLEL_PACKAGE: 'true',
  RUST_TEST_MODE: 'normal',
};

function run(inputs) {
  // 只传递 PowerShell 启动所需的环境，避免继承真实 CI 事件、试跑参数和凭据。
  const { PATH, SystemRoot, USERPROFILE, TEMP, TMP } = process.env;
  const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', script], {
    env: { PATH, SystemRoot, USERPROFILE, TEMP, TMP, ...inputs },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test('常规运行和原有仅验证模式不附加并行试跑参数', windows, () => {
  for (const inputs of [
    { GITHUB_EVENT_NAME: 'push' },
    { PARALLEL_RUST_PROFILE: '', RUST_TEST_MODE: 'opt-level-1' },
    { ...trial, PARALLEL_RUST_PROFILE: 'default' },
  ]) {
    const result = run(inputs);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('主干手动并行试跑只覆盖应用包的 Release 优化等级', windows, () => {
  for (const level of [0, 1]) {
    const result = run({ ...trial, PARALLEL_RUST_PROFILE: `opt-level-${level}` });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.replaceAll('\r\n', '\n'), `--config\nprofile.release.package.mskdsp-upper.opt-level=${level}\n`);
  }
});

test('并行试跑拒绝未知等级、自动触发、非主干和混用验证模式', windows, () => {
  for (const invalid of [
    { PARALLEL_RUST_PROFILE: 'opt-level-2' },
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_REF: 'refs/tags/v0.9.0' },
    { GITHUB_REF: 'refs/heads/release/0.9' },
    { PARALLEL_PACKAGE: 'false' },
    { RUST_TEST_MODE: 'baseline' },
    { RUST_TEST_MODE: 'opt-level-1' },
  ]) {
    const result = run({ ...trial, PARALLEL_RUST_PROFILE: 'opt-level-1', ...invalid });
    assert.notEqual(result.status, 0, JSON.stringify(invalid));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, invalid.PARALLEL_RUST_PROFILE ? /Rust/ : /parallel_package/);
  }
});
