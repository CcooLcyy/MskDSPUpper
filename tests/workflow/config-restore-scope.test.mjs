import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureAdvice, captureIncomplete, captureSummary, defaultScope, previewMatches, scopeLimits } from '../../src/utils/config-restore-scope.ts';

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
    assert.equal(captureIncomplete(partial), true);
    assert.notEqual(captureSummary(partial), captureSummary(ready));
    assert.match(scopeLimits(partial, ready).vertical, /来源.*另选已读取纵密配置的版本/);
    assert.match(scopeLimits(ready, partial).vertical, /目标/);
    assert.equal(scopeLimits(partial, ready).dispatch, '');
    assert.equal(scopeLimits(ready, partial).dispatch, '');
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

test('自动采集尚未就绪时无需登录，认证暂停时提示核对资料，不要求人工授权或重复尝试', () => {
  const pending = { ...ready, device_state: 'unconfigured' };
  const paused = { ...ready, device_state: 'unauthorized' };
  assert.equal(captureSummary(pending), '六个地址已读取 · 纵密采集尚未就绪');
  assert.match(captureAdvice(pending), /上位机.*下发平台安装包.*自动准备采集资料.*无需.*登录.*采集服务/);
  assert.match(captureSummary(paused), /纵密采集认证暂停/);
  assert.match(captureAdvice(paused), /核对.*账号.*证书.*避免反复登录/);
  assert.match(captureAdvice(paused), /新装置.*初始密码.*License.*备份.*不会.*改密.*激活/);
  assert.match(captureAdvice(paused), /管理员.*解除认证暂停/);
  for (const state of [pending, paused]) {
    assert.doesNotMatch(captureAdvice(state), /授权|填写|重试|登录纵密后/);
  }
  assert.doesNotMatch(captureAdvice(paused), /等待下次采集/);
});

test('区分维护避让和装置不可达，不要求打断现有维护会话', () => {
  const advice = state => captureAdvice({ ...ready, device_state: state });
  assert.match(advice('unavailable'), /供电.*纵密访问通路/);
  assert.match(captureSummary({ ...ready, device_state: 'busy' }), /纵密采集已避让/);
  assert.match(advice('busy'), /等待维护或升级结束/);
  assert.doesNotMatch(advice('busy'), /退出|断开|重启/);
  assert.equal(advice('ready'), '');
  assert.equal(captureAdvice(legacy), '');
  assert.match(captureAdvice({ ...ready, address_state: 'error' }), /业务地址/);
});
