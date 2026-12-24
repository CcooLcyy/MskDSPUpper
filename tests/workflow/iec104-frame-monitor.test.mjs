import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyFrame, describeFrame, formatFrameHex } from '../../src/pages/IEC104/frame-monitor.ts';
import { frameHistoryCursor, frameScrollTarget, mergeFrameHistory } from '../../src/pages/IEC104/frame-history.ts';

function iFrame(type, vsq, objects, cot = 3) {
  return [0x68, 10 + objects.length, 0, 0, 0, 0, type, vsq, cot, 2, 0x34, 0x12, ...objects];
}

test('IEC104报文保留原始 HEX 并按 APCI 分类', () => {
  const start = [0x68, 4, 7, 0, 0, 0];
  const acknowledgement = [0x68, 4, 1, 0, 6, 0];
  assert.equal(formatFrameHex(start), '68 04 07 00 00 00');
  assert.equal(classifyFrame(start), 'U');
  assert.equal(describeFrame(start).control, 'STARTDT act');
  assert.equal(classifyFrame(acknowledgement), 'S');
  assert.equal(describeFrame(acknowledgement).control, 'N(R) 3');
  assert.equal(classifyFrame(acknowledgement.slice(0, -1)), 'unknown');
});

test('IEC104总召报文解析类型标识、传送原因、公共地址和 QOI', () => {
  const frame = iFrame(100, 1, [0, 0, 0, 20], 7);
  assert.equal(classifyFrame(frame), 'I');
  assert.deepEqual(describeFrame(frame), {
    control: 'N(S) 0 · N(R) 0',
    header: {
      typeId: 100, typeName: 'C_IC_NA_1', count: 1, sequence: false,
      cause: 7, causeName: '激活确认', negative: false, test: false, originator: 2, commonAddress: 0x1234,
    },
    objects: [{ ioa: 0, value: '20', descriptor: 'QOI · 全站总召' }],
  });
});

test('IEC104遥测按 SQ=0 读取独立 IOA，按 SQ=1 递增 IOA', () => {
  const first = [0, 0, 0xc0, 0x3f, 0x80];
  const second = [0, 0, 0x20, 0xc0, 0];
  const independent = describeFrame(iFrame(13, 2, [10, 0, 0, ...first, 1, 1, 0, ...second]));
  const sequential = describeFrame(iFrame(13, 0x82, [10, 0, 0, ...first, ...second]));
  assert.deepEqual(independent.objects, [
    { ioa: 10, value: '1.5', descriptor: 'QDS 0x80' },
    { ioa: 257, value: '-2.5', descriptor: 'QDS 0x00' },
  ]);
  assert.deepEqual(sequential.objects, [independent.objects[0], { ...independent.objects[1], ioa: 11 }]);
});

test('IEC104未知、截断和地址越界的信息对象不生成点值', () => {
  const unknown = describeFrame(iFrame(255, 1, [1, 2, 3, 4], 0xc6));
  assert.equal(unknown.header.typeId, 255);
  assert.equal(unknown.header.cause, 6);
  assert.equal(unknown.header.negative, true);
  assert.equal(unknown.header.test, true);
  assert.equal(unknown.objects, undefined);
  assert.match(unknown.issue, /暂不解析/);

  const truncated = describeFrame(iFrame(30, 1, [1, 0, 0, 1]));
  assert.equal(truncated.objects, undefined);
  assert.match(truncated.issue, /长度不匹配/);

  const overflow = describeFrame(iFrame(1, 0x82, [0xff, 0xff, 0xff, 0, 1]));
  assert.equal(overflow.objects, undefined);
  assert.match(overflow.issue, /超过 IOA 范围/);
});

function page(first, count, overrides = {}) {
  const latest = first + count - 1;
  return {
    epoch: 1, status: 'ready', message: '', total: latest, oldest_id: 1, latest_id: latest,
    dropped: 0, stream_dropped: 0, stream_gap: '', stream_gap_ms: 0, interrupted: false,
    records: Array.from({ length: count }, (_, index) => ({
      id: first + index, timestamp_ms: 1000, kind: 2,
      apdu: [0x68, 4, 7, 0, 0, 0], detail: '', dropped_count: 0,
    })),
    ...overrides,
  };
}

test('报文页首次打开或重新进入读取本机最近一页，之后按本连接最后已显示的序号追赶', () => {
  assert.deepEqual(frameHistoryCursor(undefined, false), {});
  const initial = mergeFrameHistory(undefined, page(501, 1000), false, true);
  assert.deepEqual(frameHistoryCursor(initial, false), { epoch: 1, after: 1500 });
  const next = mergeFrameHistory(initial, page(1501, 2, { latest_id: 1700, total: 1700 }), false, true);
  assert.equal(next.rows.length, 1000);
  assert.equal(next.rows[0].id, 503);
  assert.deepEqual(frameHistoryCursor(next, false), { epoch: 1, after: 1502 });
  assert.equal(formatFrameHex(next.rows.at(-1).apdu), '68 04 07 00 00 00');
});

test('暂停滚动后继续追加报文，加载更早记录不回退增量游标，恢复跟随收回最近一页', () => {
  const initial = mergeFrameHistory(undefined, page(501, 1000), false, true);
  const paused = mergeFrameHistory(initial, page(1501, 3), false, false);
  assert.equal(paused.rows[0], initial.rows[0]);
  assert.equal(paused.rows.length, 1003);
  assert.equal(frameScrollTarget(paused.rows, true, null), null);
  assert.deepEqual(frameHistoryCursor(paused, true), { epoch: 1, before: 501 });
  const older = mergeFrameHistory(paused, page(1, 500, { latest_id: 1504, total: 1504 }), true, false);
  assert.equal(older.rows[500], initial.rows[0]);
  assert.equal(older.rows.length, 1503);
  const anchor = { key: 501, offset: -10 };
  assert.deepEqual(frameScrollTarget(older.rows, true, anchor), anchor);
  assert.deepEqual(frameHistoryCursor(older, false), { epoch: 1, after: 1503 });
  const resumed = mergeFrameHistory(older, page(1504, 1), false, true);
  assert.equal(resumed.rows.length, 1000);
  assert.equal(resumed.rows.at(-1).id, 1504);
  assert.deepEqual(frameScrollTarget(resumed.rows, false, anchor), { key: 1504 });
});

test('本机缓存自然轮换、游标过期与下位机监看缺口独立处理', () => {
  const initial = mergeFrameHistory(undefined, page(1, 3), false, true);
  const advanced = mergeFrameHistory(initial, page(4, 1, { oldest_id: 2, total: 3 }), false, false);
  assert.deepEqual(advanced.rows.map(row => row.id), [2, 3, 4]);
  assert.equal(advanced.dropped, 0);
  assert.deepEqual(frameScrollTarget(advanced.rows, true, { key: 1, offset: -12 }), { top: 0 });
  const reset = mergeFrameHistory(advanced, page(100, 3, {
    oldest_id: 90, total: 13, dropped: 1, stream_dropped: 2, interrupted: true,
  }), false, false);
  assert.deepEqual(reset.rows.map(row => row.id), [100, 101, 102]);
  assert.equal(reset.dropped, 1);
  assert.equal(reset.stream_dropped, 2);
  assert.equal(reset.interrupted, true);
});

test('空闲连接保留首帧的增量起点，纯状态变化也能在不重建列表时更新', () => {
  const idle = page(1, 0, { oldest_id: 0 });
  const initial = mergeFrameHistory(undefined, idle, false, true);
  assert.deepEqual(frameHistoryCursor(initial, false), { epoch: 1, after: 0 });
  assert.equal(mergeFrameHistory(initial, idle, false, true), initial);
  const waiting = mergeFrameHistory(initial, { ...idle, status: 'reconnecting', message: '正在重连' }, false, true);
  assert.equal(waiting.status, 'reconnecting');
  assert.equal(waiting.message, '正在重连');
  assert.equal(waiting.rows, initial.rows);
});

test('设备换代时即使连接名称相同也用新会话覆盖历史，空页清除旧内容', () => {
  const initial = mergeFrameHistory(undefined, page(8, 3), false, true);
  const moved = mergeFrameHistory(initial, page(1, 1, { epoch: 2 }), true, false);
  assert.deepEqual(moved.rows.map(row => row.id), [1]);
  assert.deepEqual(frameHistoryCursor(moved, false), { epoch: 2, after: 1 });
  const cleared = mergeFrameHistory(moved, page(1, 0, { epoch: 3, oldest_id: 0, status: 'waiting' }), false, false);
  assert.equal(cleared.rows.length, 0);
  assert.equal(cleared.status, 'waiting');
});
