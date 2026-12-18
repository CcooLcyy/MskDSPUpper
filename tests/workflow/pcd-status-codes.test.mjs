import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePcdTemplate } from '../../src/pages/DLT645/pcd-template.ts';

const protocol_version = '户用三相光伏并网箱技术规范书 附录 F.6';
const status = { di: '02F10005', data_len: 2, data_type: 'BOOL', access: 'read', byte_index: 0 };
const codes = [3, 2, 1, 0].map(bit_index => ({
  ...status, tag: `逆变器开关机状态编码位${bit_index}`, bit_index,
}));
const flags = ['转换器与逆变器通信在线', '逆变器故障', '外网远程运维', '停电'].map((tag, i) => ({
  ...status, tag, byte_index: i === 3 ? 1 : 0, bit_index: i === 3 ? 4 : 4 + i,
}));
function parse(points, version = protocol_version) {
  return parsePcdTemplate(JSON.stringify({
    schema_version: 1, protocol: 'DLT645', protocol_variant: 'PCD', protocol_version: version,
    points, blocks: [],
  })).points.map(entry => entry.point);
}

test('并网箱兼容模板将四个编码位还原为五项运行遥信，保留独立标志和开关机控制', () => {
  const control = { tag: '逆变器开关机控制', di: '06010701', data_len: 1, data_type: 'BOOL', access: 'readwrite' };
  const points = parse([...flags, ...codes, control]);
  assert.deepEqual(points.slice(0, 4).map(p => [p.tag, p.byte_index, p.bit_index]),
    flags.map(p => [p.tag, p.byte_index, p.bit_index]));
  assert.deepEqual(points.slice(4, 9).map(p => [p.tag, p.enum_value]), [
    ['逆变器正常发电', 0], ['逆变器出力受控', 1], ['逆变器待机', 2], ['逆变器停运', 3], ['逆变器关机', 15],
  ]);
  assert.ok(points.slice(4, 9).every(p => p.enum_mask === 15 && p.bit_index == null && p.access === 1));
  assert.equal(points.length, 10);
  assert.equal(points[9].di, control.di);
  assert.equal(points[9].access, 3);
});

test('其他协议、缺项、用户自定义位点及原生枚举均按原模板读取', () => {
  assert.equal(parse(codes, '厂商自定义').length, 4);
  assert.equal(parse(codes.slice(1)).length, 3);
  const custom = [{ ...codes[0], tag: '自定义位' }, ...codes.slice(1)];
  assert.deepEqual(parse(custom).map(p => p.tag), custom.map(p => p.tag));
  const native = { tag: '自定义枚举', di: status.di, data_len: 2, data_type: 'BOOL', access: 'read', enum_mask: 15, enum_value: 0 };
  assert.deepEqual(parse([...flags, native]).map(p => p.tag), [...flags, native].map(p => p.tag));
});
