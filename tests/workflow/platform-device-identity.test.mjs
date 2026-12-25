import test from 'node:test';
import assert from 'node:assert/strict';
import { matchesPlatformDevice, platformDeviceLabel, remoteAccessSource, sameDevicePlatform } from '../../src/utils/platform-device-identity.ts';

const device = { device_id: 'device-A-001', display_name: '测试一站', device_sn: '00042-X' };

test('远程来源由平台当前在线记录决定，兼容旧设备列表，离线时不显示历史来源', () => {
  assert.equal(remoteAccessSource({ online: true }), '远程模块');
  assert.equal(remoteAccessSource({ online: true, via_relay: false }), '远程模块');
  assert.equal(remoteAccessSource({ online: true, via_relay: true }), '上位机中继');
  assert.equal(remoteAccessSource({ online: false, via_relay: true }), '离线');
});

test('名称与铭牌编号一起显示，保留前导零并兼容旧版目录', () => {
  assert.equal(platformDeviceLabel(device), '测试一站 · 00042-X');
  assert.equal(platformDeviceLabel({ ...device, device_sn: '' }), '测试一站 · 编号待补录');
  assert.equal(platformDeviceLabel({ device_id: 'legacy', display_name: '' }), 'legacy · 编号待补录');
});

test('选择设备支持按名称、铭牌号或完整 ID 搜索，不能把编号作为连接 ID', () => {
  for (const input of ['一站', ' 00042-x ', 'device-A-001', 'a-00']) {
    assert.equal(matchesPlatformDevice(device, input), true);
  }
  assert.equal(matchesPlatformDevice(device, '00043'), false);
  assert.equal(device.device_id, 'device-A-001');
});

test('直连仅匹配下位机实际指向的同一平台，禁止跨端点套用同名设备', () => {
  const target = '60.208.15.90:50000';
  assert.equal(sameDevicePlatform('http://' + target, target), true);
  assert.equal(sameDevicePlatform('http://' + target + '/', target), true);
  for (const secure of ['https://60.208.15.90', 'https://60.208.15.90:443/']) {
    assert.equal(sameDevicePlatform(secure, target), true);
    assert.equal(sameDevicePlatform(secure, 'other:50000'), false);
  }
  assert.equal(sameDevicePlatform('https://60.208.15.90.example', target), false);
  for (const other of [undefined, '', 'http://60.208.15.90:50001', 'http://other:50000', 'https://' + target, 'http://' + target + '/other']) {
    assert.equal(sameDevicePlatform(other, target), false);
  }
});
