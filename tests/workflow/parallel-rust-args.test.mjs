import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/workflow/rust-profile-args.ps1', import.meta.url));
const windows = { skip: process.platform !== 'win32' };
const main = { GITHUB_REF_TYPE: 'branch', GITHUB_REF: 'refs/heads/main' };
const tag = { GITHUB_REF_TYPE: 'tag', GITHUB_REF: 'refs/tags/v0.9.0' };
const manual = {
  ...main, GITHUB_EVENT_NAME: 'workflow_dispatch', RUST_TEST_MODE: 'normal',
  PARALLEL_PACKAGE: 'false', PARALLEL_RUST_PROFILE: 'default',
};
const trial = { ...manual, PARALLEL_PACKAGE: 'true' };

function run(channel, inputs) {
  // 只传递 PowerShell 启动所需的环境，避免继承真实 CI 事件、试跑参数和凭据。
  const { PATH, SystemRoot, USERPROFILE, TEMP, TMP } = process.env;
  const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', script, '-Channel', channel], {
    env: { PATH, SystemRoot, USERPROFILE, TEMP, TMP, ...inputs },
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function assertProfile(channel, inputs, level) {
  const result = run(channel, inputs);
  assert.equal(result.status, 0, result.stderr);
  const expected = level === null ? '' : `--config\nprofile.release.package.mskdsp-upper.opt-level=${level}\n`;
  assert.equal(result.stdout.replaceAll('\r\n', '\n'), expected, JSON.stringify({ channel, inputs }));
}

function assertRejected(channel, inputs, reason = /Rust/) {
  const result = run(channel, inputs);
  assert.notEqual(result.status, 0, JSON.stringify({ channel, inputs }));
  assert.equal(result.stdout, '');
  assert.match(result.stderr, reason);
}

test('日常 CI 的主干、维护分支和 PR 仅关闭应用包的 Release 优化', windows, () => {
  for (const inputs of [
    { ...main, GITHUB_EVENT_NAME: 'push' },
    manual,
    { ...main, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/release/0.9', PARALLEL_RUST_PROFILE: 'default' },
    { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/12/merge', GITHUB_REF_TYPE: 'branch', PARALLEL_RUST_PROFILE: '' },
  ]) {
    assertProfile('ci', inputs, 0);
  }
});

test('Stable 标签推送和手动打包均保留原生 Release 优化', windows, () => {
  assertProfile('stable', { ...tag, GITHUB_EVENT_NAME: 'push' }, null);
  assertProfile('stable', { ...manual, ...tag }, null);
});

test('拒绝未知通道、引用与通道冲突和在 Stable 上覆盖优化等级', windows, () => {
  assertRejected('unknown', { ...main, GITHUB_EVENT_NAME: 'push' }, /Channel/i);
  assertRejected('ci', { ...tag, GITHUB_EVENT_NAME: 'push' });
  assertRejected('stable', { ...main, GITHUB_EVENT_NAME: 'push' });
  assertRejected('stable', { ...manual, ...tag, RUST_TEST_MODE: 'opt-level-1' });
  assertRejected('stable', { ...trial, ...tag, PARALLEL_RUST_PROFILE: 'opt-level-0' }, /parallel_package/);
});

test('手动仅验证模式保留原生 Release 基线和应用包一级优化', windows, () => {
  assertProfile('ci', { ...manual, RUST_TEST_MODE: 'baseline' }, null);
  assertProfile('ci', { ...manual, RUST_TEST_MODE: 'opt-level-1' }, 1);
});

test('主干手动并行试跑只覆盖应用包的 Release 优化等级', windows, () => {
  assertProfile('ci', trial, null);
  for (const level of [0, 1]) {
    assertProfile('ci', { ...trial, PARALLEL_RUST_PROFILE: `opt-level-${level}` }, level);
  }
});

test('并行试跑拒绝未知等级、自动触发、非主干和混用验证模式', windows, () => {
  assertRejected('ci', { ...trial, PARALLEL_RUST_PROFILE: 'opt-level-2' });
  assertRejected('ci', { ...trial, ...tag, PARALLEL_RUST_PROFILE: 'opt-level-1' });
  for (const invalid of [
    { GITHUB_EVENT_NAME: 'push' },
    { GITHUB_REF: 'refs/heads/release/0.9' },
    { PARALLEL_PACKAGE: 'false' },
    { RUST_TEST_MODE: 'baseline' },
    { RUST_TEST_MODE: 'opt-level-1' },
  ]) {
    assertRejected('ci', { ...trial, PARALLEL_RUST_PROFILE: 'opt-level-1', ...invalid }, /parallel_package/);
  }
});
