import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureAdvice, captureSummary, defaultScope, previewMatches, scopeLimits } from '../../src/utils/config-restore-scope.ts';

const ready = { schema_version: 2, address_state: 'ready', device_state: 'ready' };
const legacy = { schema_version: 1, address_state: '', device_state: '' };

test('首次预演仅业务，旧版来源或目标都不能把原网络开关当成新范围', () => {
  assert.deepEqual(defaultScope, { include_dispatch: false, include_vertical: false });
  for (const [source, target] of [[legacy, ready], [ready, legacy]]) {
    assert.match(scopeLimits(source, target).dispatch, /旧版/);
    assert.match(scopeLimits(source, target).vertical, /旧版/);
  }
});

test('任一侧六地址读取失败不影响纵密，确认未配置可以只恢复拨号', () => {
  for (const side of [0, 1]) {
    const pair = [ready, ready];
    pair[side] = { ...ready, address_state: 'error' };
    assert.match(scopeLimits(...pair).dispatch, /读取失败/);
    assert.equal(scopeLimits(...pair).vertical, '');
    pair[side] = { ...ready, address_state: 'missing' };
    assert.deepEqual(scopeLimits(...pair), { dispatch: '', vertical: '' });
  }
});

test('任一侧纵密未采集、读取失败、忙或状态未知均不能覆盖，仍可选调度', () => {
  for (const state of ['unconfigured', 'unauthorized', 'unavailable', 'busy', 'error', 'stale', 'unknown']) {
    const partial = { ...ready, device_state: state };
    assert.notEqual(captureSummary(partial), captureSummary(ready));
    assert.match(scopeLimits(partial, ready).vertical, /来源/);
    assert.match(scopeLimits(ready, partial).vertical, /目标/);
    assert.equal(scopeLimits(partial, ready).dispatch, '');
  }
});

test('预演回执必须对应选中范围和原版本，读取状态变化不可继续确认', () => {
  const both = { include_dispatch: true, include_vertical: true };
  const response = { ...ready, ...both };
  assert.equal(previewMatches(response, ready, both), true);
  assert.equal(previewMatches(response, ready, defaultScope), false);
  assert.equal(previewMatches({ ...response, include_dispatch: false }, ready, both), false);
  assert.equal(previewMatches({ ...response, device_state: 'stale' }, ready, both), false);
  assert.equal(previewMatches(response, legacy, both), false);
});

test('采集建议区分首次授权、授权失效、装置不可达和工作台占用', () => {
  const advice = state => captureAdvice({ ...ready, device_state: state });
  assert.match(advice('unconfigured'), /维护通路.*管理员.*授权/);
  assert.match(advice('unauthorized'), /凭据.*证书.*重新授权/);
  assert.match(advice('unavailable'), /供电.*纵密访问通路/);
  assert.match(advice('busy'), /退出纵密工作台/);
  assert.equal(advice('ready'), '');
  assert.equal(captureAdvice(legacy), '');
  assert.match(captureAdvice({ ...ready, address_state: 'error' }), /业务地址/);
});
