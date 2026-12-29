import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { backupError, restoreBlocked, restoreComplete, resultSections, watchRestoreReceipt } from '../../src/utils/config-restore-receipt.ts';

const requestId = 'e'.repeat(32);
const reply = state => ({ request_id: requestId, state });

function observe(t, read, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const results = [];
  const reads = [];
  const stop = watchRestoreReceipt({
    requestId, origin: 'current', initial: 'pending', ...options,
    read: id => { reads.push(id); return read(reads.length); },
    publish: result => results.push(result),
  });
  t.after(stop);
  return {
    reads, results, stop,
    async tick(ms = 5000) { t.mock.timers.tick(ms); await setImmediate(); },
  };
}

test('本次恢复只读查询原请求，跨过重启暂时断线，终态后停止', async t => {
  const poll = observe(t, async n => {
    if (n === 1) throw '正在重连下位机';
    return reply(n === 2 ? 'pending' : 'applied');
  }, { initial: 'uncertain' });
  await poll.tick(1999);
  assert.equal(poll.reads.length, 0);
  await poll.tick(1);
  assert.equal(poll.results.at(-1).error, '正在重连下位机');
  await poll.tick();
  assert.equal(poll.results.at(-1).state, 'pending');
  assert.equal(poll.results.at(-1).error, undefined);
  await poll.tick();
  await poll.tick(60000);
  assert.deepEqual(poll.reads, Array(3).fill(requestId));
  assert.equal(poll.results.at(-1).state, 'applied');
  assert.equal(poll.results.at(-1).polling, false);
});

test('再次打开时只查询一次不存在的旧记录，标明历史来源并释放预演', async t => {
  const poll = observe(t, async () => reply('not_found'), { origin: 'previous', initial: undefined });
  await poll.tick(0);
  await poll.tick(60000);
  assert.deepEqual(poll.reads, [requestId]);
  const result = poll.results.at(-1);
  assert.equal(result.origin, 'previous');
  assert.equal(result.state, 'not_found');
  assert.equal(result.polling, false);
  assert.equal(result.pendingSeen, false);
  assert.equal(restoreBlocked(result), false);
});

test('旧记录连续无法读取会停止等待，不把通信错误误判成查无记录', async t => {
  const poll = observe(t, async () => { throw '平台暂不可用'; }, { origin: 'previous', initial: undefined });
  for (let i = 0; i < 5; i++) await poll.tick();
  assert.equal(poll.reads.length, 3);
  const result = poll.results.at(-1);
  assert.equal(result.state, undefined);
  assert.equal(result.polling, false);
  assert.equal(result.error, '平台暂不可用');
});

test('已收到待应用后查无记录只能提示核实，连续三次查无记录结束自动等待', async t => {
  const poll = observe(t, async () => reply('not_found'));
  for (let i = 0; i < 4; i++) await poll.tick();
  assert.equal(poll.reads.length, 3);
  assert.equal(poll.results.at(-1).state, 'not_found');
  assert.equal(poll.results.at(-1).pendingSeen, true);
  assert.equal(poll.results.at(-1).polling, false);
  assert.equal(restoreBlocked(poll.results.at(-1)), true);
});

test('手动复查原请求仍找不到记录时不能覆盖曾经受理的事实', async t => {
  const poll = observe(t, async () => reply('not_found'),
    { origin: 'manual', initial: 'not_found', pendingSeen: true });
  await poll.tick(1);
  assert.equal(poll.reads.length, 1);
  assert.equal(restoreBlocked(poll.results.at(-1)), true);
});

test('新请求通信中断后复查仍缺少回执时，保留范围并等待核实，不能按旧历史解锁', async t => {
  const poll = observe(t, async () => reply('not_found'),
    { origin: 'manual', initial: 'uncertain', scopeMask: 4 });
  await poll.tick(0);
  const result = poll.results.at(-1);
  assert.equal(result.scopeMask, 4);
  assert.equal(result.pendingSeen, false);
  assert.equal(restoreBlocked(result), true);
});

test('后端确认期间已受理后只查到暂无记录，本次恢复保留已受理标识', t => {
  const first = observe(t, async () => reply('not_found'),
    { initial: 'not_found', scopeMask: 2, pendingSeen: true });
  assert.equal(restoreBlocked(first.results.at(-1)), true);
});

for (const origin of ['previous', 'manual']) {
  test(origin + ' 查询收到已受理标识时，即使暂时查无记录也只能复查原请求', async t => {
    const poll = observe(t, async () => ({ ...reply('not_found'), pending_seen: true, scope_mask: 2 }),
      { origin, initial: undefined });
    await poll.tick(0);
    const result = poll.results.at(-1);
    assert.equal(result.pendingSeen, true);
    assert.equal(result.scopeMask, 2);
    assert.equal(restoreBlocked(result), true);
  });
}

test('本次提交超时后只允许核对原请求，自动查询次数用完不代表明确未受理', async t => {
  const poll = observe(t, async () => { throw '传输中断'; }, { initial: 'uncertain', scopeMask: 5 });
  for (let i = 0; i < 14; i++) await poll.tick();
  const result = poll.results.at(-1);
  assert.equal(result.polling, false);
  assert.equal(restoreBlocked(result), true);
  assert.equal(restoreComplete(result), false);
});

test('待应用期间不并发请求，最多十二次，保留原请求供手工复查', async t => {
  let resolve;
  const poll = observe(t, async n => n === 1 ? new Promise(done => { resolve = done; }) : reply('pending'));
  await poll.tick(2000);
  await poll.tick(60000);
  assert.equal(poll.reads.length, 1);
  resolve(reply('pending'));
  await setImmediate();
  for (let i = 0; i < 14; i++) await poll.tick();
  assert.equal(poll.reads.length, 12);
  const result = poll.results.at(-1);
  assert.equal(result.state, 'pending');
  assert.equal(result.polling, false);
  assert.equal(result.requestId, requestId);
});

test('切换设备、账号或卸载后丢弃在途的旧结果，不再调度', async t => {
  let resolve;
  const poll = observe(t, () => new Promise(done => { resolve = done; }));
  await poll.tick(2000);
  const before = poll.results.length;
  poll.stop();
  resolve(reply('applied'));
  await setImmediate();
  await poll.tick(60000);
  assert.equal(poll.results.length, before);
  assert.equal(poll.reads.length, 1);
});

test('明确未受理不自动查找记录，也不重发', async t => {
  const poll = observe(t, async () => reply('applied'), { initial: 'not_accepted' });
  await poll.tick(60000);
  assert.equal(poll.reads.length, 0);
  assert.equal(poll.results.at(-1).state, 'not_accepted');
  assert.equal(poll.results.at(-1).polling, false);
});

test('手工查询不接受其他请求的成功回执', async t => {
  const poll = observe(t, async () => ({ ...reply('applied'), request_id: 'd'.repeat(32) }),
    { origin: 'manual', initial: undefined });
  await poll.tick(0);
  await poll.tick(60000);
  assert.equal(poll.reads.length, 1);
  assert.equal(poll.results.at(-1).state, undefined);
  assert.match(poll.results.at(-1).error, /请求/);
});

test('已受理的同一请求手动复查失败仍保留待应用，不能解锁重复恢复', async t => {
  const poll = observe(t, async () => { throw '设备重启中'; }, { origin: 'manual', initial: 'pending' });
  await poll.tick(0);
  await poll.tick(60000);
  assert.equal(poll.reads.length, 1);
  const result = poll.results.at(-1);
  assert.equal(result.state, 'pending');
  assert.equal(result.pendingSeen, true);
  assert.equal(result.polling, false);
  assert.equal(result.error, '设备重启中');
});

test('DSP 已应用后继续复查待写回部分，查询暂缺附加结果时不能误报全部完成', async t => {
  const extension = { state: 'pending', message: '等待重新连接' };
  const completed = { state: 'completed', message: '已核对选中范围' };
  const poll = observe(t, async n => n === 1 ? reply('applied') : { ...reply('applied'), extension: completed },
    { initial: 'applied', extension });
  assert.equal(restoreBlocked(poll.results.at(-1)), true);
  await poll.tick();
  assert.deepEqual(poll.results.at(-1).extension, extension);
  assert.equal(poll.results.at(-1).polling, true);
  await poll.tick();
  await poll.tick(60000);
  const last = poll.results.at(-1);
  assert.deepEqual(last.extension, completed);
  assert.equal(last.polling, false);
  assert.equal(restoreBlocked(last), false);
  assert.deepEqual(poll.reads, [requestId, requestId]);
});

test('打开历史时 DSP 已应用但附加配置未完成，保留独立结果并停止轮询', async t => {
  const extension = { state: 'incomplete', message: '装置不可达' };
  const poll = observe(t, async () => ({ ...reply('applied'), extension }),
    { origin: 'previous', initial: undefined });
  await poll.tick(0);
  await poll.tick(60000);
  const last = poll.results.at(-1);
  assert.deepEqual(last.extension, extension);
  assert.equal(last.state, 'applied');
  assert.equal(last.polling, false);
  assert.equal(poll.reads.length, 1);
});

test('附加结果查询超时后保留原请求和未完成状态，只允许复查', async t => {
  const extension = { state: 'pending', message: '正在核对配置' };
  const poll = observe(t, async () => { throw '连接中断'; }, { initial: 'applied', extension });
  for (let i = 0; i < 14; i++) await poll.tick();
  const last = poll.results.at(-1);
  assert.deepEqual(last.extension, extension);
  assert.equal(restoreBlocked(last), true);
  assert.equal(last.polling, false);
  assert.equal(poll.reads.length, 12);
  assert.ok(poll.reads.every(id => id === requestId));
});

const done = { state: 'completed', message: '已回读' };
const running = { state: 'running', message: '正在核对' };

test('逐项判断所选范围，不能用已应用、仅纵密已授权或旧版合并结果代替写回证据', () => {
  for (let mask = 1; mask < 8; mask++) {
    const receipt = {
      requestId, origin: 'previous', state: mask === 4 ? 'authorized' : 'applied', scopeMask: mask,
      pendingSeen: true, polling: false,
    };
    const expected = ['business', 'dispatch', 'vertical'].filter((_, i) => mask & (1 << i));
    const missing = resultSections(receipt);
    assert.deepEqual(missing.map(section => section.key), expected);
    assert.ok(missing.every(section => section.state === (section.key === 'business' ? 'completed' : 'uncertain')));
    assert.equal(restoreComplete(receipt), mask === 1);
    const complete = { ...receipt, sections: { business: done, dispatch: done, vertical: done } };
    assert.equal(restoreComplete(complete), true);
    assert.deepEqual(resultSections(complete).map(section => section.key), expected);
    for (const key of expected) {
      for (const state of ['waiting', 'running', 'incomplete', 'skipped', 'failed', 'rolled_back', 'uncertain']) {
        const partial = { ...complete, sections: { ...complete.sections, [key]: { state, message: '' } }, extension: done };
        assert.equal(restoreComplete(partial), false);
      }
    }
  }
  assert.equal(restoreComplete({ origin: 'previous', state: 'applied', scopeMask: 0, polling: false }), false);
  assert.equal(restoreComplete({ origin: 'previous', state: 'authorized', polling: false }), false);
});

test('仅纵密从已授权到回读完成，跨过一次暂缺的本地记录，始终只查原请求', async t => {
  const notes = ['维护保护结束后请复查采集状态。'];
  const poll = observe(t, async n => ({
    ...reply('authorized'), scope_mask: 4, sections: n === 1 ? null : { vertical: done },
    notes: n === 1 ? undefined : notes,
  }), { initial: 'authorized', scopeMask: 4, sections: { vertical: running } });
  assert.equal(restoreBlocked(poll.results.at(-1)), true);
  await poll.tick();
  assert.equal(restoreComplete(poll.results.at(-1)), false);
  assert.deepEqual(poll.results.at(-1).sections, { vertical: running });
  await poll.tick();
  const result = poll.results.at(-1);
  assert.equal(restoreComplete(result), true);
  assert.deepEqual(result.notes, notes);
  assert.deepEqual(resultSections(result).map(section => section.key), ['vertical']);
  assert.deepEqual(poll.reads, [requestId, requestId]);
});

for (const mask of [undefined, 0]) {
  test('旧版范围 ' + mask + ' 不能替代本次明确选择的业务恢复结果', async t => {
    const poll = observe(t, async () => ({
      ...reply('applied'), scope_mask: mask, sections: { business: done }, extension: done,
    }), { initial: 'pending', scopeMask: 1 });
    await poll.tick();
    const result = poll.results.at(-1);
    assert.match(result.error, /范围/);
    assert.equal(result.scopeMask, 1);
    assert.equal(result.state, 'pending');
    assert.equal(restoreBlocked(result), true);
    assert.equal(restoreComplete(result), false);
  });
}

test('回执范围与本次选择冲突时忽略分项及完成状态，旧范围保留只读复查', async t => {
  const poll = observe(t, async () => ({ ...reply('applied'), scope_mask: 1, sections: { business: done } }),
    { initial: 'pending', scopeMask: 2 });
  await poll.tick();
  const result = poll.results.at(-1);
  assert.match(result.error, /范围/);
  assert.equal(result.state, 'pending');
  assert.equal(restoreBlocked(result), true);
  assert.deepEqual(resultSections(result).map(section => section.key), ['dispatch']);
  assert.equal(restoreComplete(result), false);
});

test('业务明细从回执还原。未选 IEC104 时不列出，旧回执不能猜测子项', () => {
  const receipt = { requestId, state: 'applied', scopeMask: 1 | 16 | 128 | 2048 | 8192, polling: false };
  const rows = resultSections(receipt);
  assert.equal(rows.length, 1);
  assert.match(rows[0].summary, /Modbus RTU、AGC、数据路由.*仅相关路由/);
  assert.doesNotMatch(rows[0].summary, /IEC104|Modbus TCP/);
  assert.equal(restoreComplete(receipt), true);
  assert.match(resultSections({ ...receipt, scopeMask: 1 })[0].summary, /旧版.*未记录业务明细/);
});

for (const mismatch of [1, 17, 4089, 1 | 16 | 2048 | 4096, 1 | 16 | 2048 | 8192]) {
  test('业务分项回执不接受缺失子项、路由或自启选择的范围 ' + mismatch, async t => {
    const scopeMask = 1 | 16 | 2048 | 4096 | 8192;
    const poll = observe(t, async () => ({ ...reply('applied'), scope_mask: mismatch, sections: { business: done } }),
      { initial: 'pending', scopeMask });
    await poll.tick();
    const result = poll.results.at(-1);
    assert.match(result.error, /范围/);
    assert.equal(result.scopeMask, scopeMask);
    assert.equal(result.state, 'pending');
    assert.equal(restoreBlocked(result), true);
    assert.equal(restoreComplete(result), false);
  });
}

test('预演可显示后端限长的恢复冲突，其他超长错误仍隐藏', () => {
  const conflict = '恢复冲突：' + '点'.repeat(270);
  assert.equal(backupError(conflict), conflict);
  assert.doesNotMatch(backupError('恢复冲突：' + '点'.repeat(1024)), /恢复冲突/);
  assert.doesNotMatch(backupError('普通错误' + '点'.repeat(270)), /普通错误/);
});
