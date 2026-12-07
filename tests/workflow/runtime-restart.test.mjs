import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runWithRuntimeRestart } from '../../src/utils/runtime-restart.ts';

// 运行中的分组保存前应先停止，保存后再启动。
test('runtime restart stops, runs, then starts when initial state is running', async () => {
  const calls = [];
  const result = await runWithRuntimeRestart({
    initialState: 2,
    loadState: async () => 1,
    stop: async () => calls.push('stop'),
    run: async () => calls.push('run'),
    start: async () => calls.push('start'),
  });

  assert.deepEqual(calls, ['stop', 'run', 'start']);
  assert.equal(result.stoppedBeforeRun, true);
  assert.equal(result.restartedAfterRun, true);
  assert.equal(result.retriedAfterRunningPrecondition, false);
});

// 停止后的状态回读失败时，尝试恢复运行，并保留读回错误供界面提示。
test('runtime restart restores the group when reading the stopped state fails', async () => {
  const calls = [];
  const readError = new Error('停止后读取控制组状态失败');

  await assert.rejects(runWithRuntimeRestart({
    initialState: 2,
    stop: async () => calls.push('stop'),
    loadState: async () => { throw readError; },
    run: async () => calls.push('run'),
    start: async () => calls.push('start'),
  }), (error) => error === readError);

  assert.deepEqual(calls, ['stop', 'start']);
});

// 已停止的分组不应额外调用停止或启动，只执行保存操作。
test('runtime restart only runs when initial state is stopped', async () => {
  const calls = [];
  const result = await runWithRuntimeRestart({
    initialState: 1,
    stop: async () => calls.push('stop'),
    run: async () => calls.push('run'),
    start: async () => calls.push('start'),
  });

  assert.deepEqual(calls, ['run']);
  assert.equal(result.stoppedBeforeRun, false);
  assert.equal(result.restartedAfterRun, false);
  assert.equal(result.retriedAfterRunningPrecondition, false);
});

// 运行态更新被后端拒绝时，重新读取状态并重试停止、保存、启动流程。
test('runtime restart retries after a running precondition failure', async () => {
  const calls = [];
  const states = [2, 1];
  let runAttempts = 0;

  const result = await runWithRuntimeRestart({
    initialState: 1,
    loadState: async () => {
      calls.push('state');
      return states.shift();
    },
    stop: async () => calls.push('stop'),
    run: async () => {
      calls.push('run');
      runAttempts += 1;
      if (runAttempts === 1) {
        throw new Error('status: FAILED_PRECONDITION, group is running');
      }
    },
    start: async () => calls.push('start'),
  });

  assert.deepEqual(calls, ['run', 'state', 'stop', 'state', 'run', 'start']);
  assert.equal(result.stoppedBeforeRun, true);
  assert.equal(result.restartedAfterRun, true);
  assert.equal(result.retriedAfterRunningPrecondition, true);
});
