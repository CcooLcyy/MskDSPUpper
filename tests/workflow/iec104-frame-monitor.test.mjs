import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyFrame, describeFrame, formatFrameHex } from '../../src/pages/IEC104/frame-monitor.ts';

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
