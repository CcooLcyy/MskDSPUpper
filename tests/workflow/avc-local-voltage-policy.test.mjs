import assert from 'node:assert/strict';
import test from 'node:test';

import {
  makeAvcLocalVoltagePolicy,
  mergeAvcLocalVoltageBand,
  moveAvcLocalVoltageBoundary,
  splitAvcLocalVoltageBand,
  validateAvcLocalVoltagePolicy,
} from '../../src/utils/avc-local-voltage-policy.ts';

const policy = {
  ...makeAvcLocalVoltagePolicy(),
  bands: [{ start_minute: 0, end_minute: 1440, lower_voltage: '228', upper_voltage: '235' }],
  kp: '2',
  measurement_resolution: '0.1',
};

test('就地图拆分继承上下限，拖动分界线同步更新相邻时段且不改原策略', () => {
  const split = splitAvcLocalVoltageBand(policy, 480);
  assert.deepEqual(split.bands, [
    { ...policy.bands[0], end_minute: 480 },
    { ...policy.bands[0], start_minute: 480 },
  ]);
  const moved = moveAvcLocalVoltageBoundary(split, 1, 510);
  assert.equal(moved.bands[0].end_minute, 510);
  assert.equal(moved.bands[1].start_minute, 510);
  assert.equal(split.bands[0].end_minute, 480);
  assert.strictEqual(moveAvcLocalVoltageBoundary(moved, 1, 1440), moved);
  assert.strictEqual(splitAvcLocalVoltageBand(moved, 510), moved);
  assert.deepEqual(mergeAvcLocalVoltageBand(moved, 1), policy);
  assert.equal(policy.bands.length, 1);
});

test('就地自动裕量使用区间宽度的 20%，向上取整到工程量分辨率', () => {
  assert.deepEqual(validateAvcLocalVoltagePolicy(policy), {
    error: null,
    thresholds: [{ margin: '1.4', low_stop_voltage: '229.4', high_stop_voltage: '233.6' }],
  });
  const narrow = { ...policy, bands: [{ ...policy.bands[0], upper_voltage: '235.01' }] };
  assert.deepEqual(validateAvcLocalVoltagePolicy(narrow).thresholds, [
    { margin: '1.5', low_stop_voltage: '229.5', high_stop_voltage: '233.51' },
  ]);
  const precise = {
    ...policy,
    measurement_resolution: '1e-20',
    bands: [{ ...policy.bands[0], lower_voltage: '0', upper_voltage: '0.00000000000000000006' }],
  };
  assert.deepEqual(validateAvcLocalVoltagePolicy(precise).thresholds, [
    { margin: '0.00000000000000000002', low_stop_voltage: '0.00000000000000000002', high_stop_voltage: '0.00000000000000000004' },
  ]);
});

test('手动裕量不依赖电压分辨率且必须小于所有时段的一半', () => {
  const manual = { ...policy, manual_margin: '0.25', measurement_resolution: '' };
  assert.deepEqual(validateAvcLocalVoltagePolicy(manual).thresholds, [
    { margin: '0.25', low_stop_voltage: '228.25', high_stop_voltage: '234.75' },
  ]);
  const split = splitAvcLocalVoltageBand(manual, 480);
  split.bands[1].upper_voltage = '228.5';
  assert.match(validateAvcLocalVoltagePolicy(split).error, /时段 2.*一半/);
});

test('就地应用拒绝不连续的时段、没有分辨率或重合的停止阈值', () => {
  const split = splitAvcLocalVoltageBand(policy, 480);
  assert.match(validateAvcLocalVoltagePolicy({
    ...split,
    bands: [split.bands[0], { ...split.bands[1], start_minute: 481 }],
  }).error, /连续/);
  assert.match(validateAvcLocalVoltagePolicy({ ...policy, measurement_resolution: '' }).error, /分辨率/);
  assert.match(validateAvcLocalVoltagePolicy({
    ...policy,
    bands: [{ ...policy.bands[0], upper_voltage: '228.2' }],
  }).error, /一半/);
});
