import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const embeddedUrl = new URL('../../src-tauri/src/commands/lower_update_task.py', import.meta.url);

// 验证上位机实际携带的宿主机更新器与下位机维护的源码逐字节一致。
test('the embedded host updater matches the canonical lower updater', (context) => {
  const embedded = readFileSync(embeddedUrl);
  const canonicalUrl = new URL('../../../MskDSP/script/update/lower_update_task.py', import.meta.url);
  if (!existsSync(canonicalUrl)) {
    context.skip('独立上位机检出无下位机仓库，跨仓库字节一致性在联合工作区验证');
    return;
  }
  const canonical = readFileSync(canonicalUrl);
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  assert.equal(digest(embedded), digest(canonical), '上下位机必须携带相同的任务与回退实现');
});

// 独立检出上位机时也验证内嵌助手只看候选镜像，不能误信宿主机环境或运行中容器的配置。
test('内嵌更新助手只识别候选镜像声明的 ConfigPusher 退役标记', () => {
  const script = `
import json, runpy, sys
retired = runpy.run_path(sys.argv[1])["candidate_retires_config_pusher"]
env = {"Env": ["MSKDSP_CONFIG_PUSHER_RETIRED_V1=1"]}
print(json.dumps([retired({}), retired({"Config": env}), retired({"config": env})]))
`;
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', '-c', script, fileURLToPath(embeddedUrl)], {
      encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, PYTHONUTF8: '1', MSKDSP_CONFIG_PUSHER_RETIRED_V1: '1' },
    });
  assert.ifError(result.error);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), [false, false, true]);
});
