import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  availableScope, canPreview, captureAdvice, captureIncomplete, captureSummary, defaultScope,
  previewMatches, scopeLimits, scopeMask, selectedSections,
} from '../../src/utils/config-restore-scope.ts';

const ready = { schema_version: 2, address_state: 'ready', device_state: 'ready' };
const legacy = { schema_version: 1, address_state: '', device_state: '' };

const businessOnly = { include_business: true, include_dispatch: false, include_vertical: false };

test('三项默认全不选，空选不能预演。旧版来源或目标只允许明确勾选业务', () => {
  assert.deepEqual(defaultScope, { include_business: false, include_dispatch: false, include_vertical: false });
  assert.equal(canPreview(defaultScope, ready, ready), false);
  assert.equal(previewMatches({ ...ready, ...defaultScope }, ready, defaultScope), false);
  for (const [source, target] of [[legacy, ready], [ready, legacy]]) {
    assert.match(scopeLimits(source, target).dispatch, /旧版/);
    assert.match(scopeLimits(source, target).vertical, /旧版/);
    assert.deepEqual(availableScope(source, target), businessOnly);
    assert.equal(canPreview(businessOnly, source, target), true);
    assert.equal(canPreview({ ...businessOnly, include_dispatch: true }, source, target), false);
    assert.equal(canPreview({ ...businessOnly, include_vertical: true }, source, target), false);
  }
});

test('业务、专网和纵密允许七种非空组合，预演须与三项选择逐一相符', () => {
  const all = availableScope(ready, ready);
  assert.deepEqual(all, { include_business: true, include_dispatch: true, include_vertical: true });
  for (let mask = 1; mask < 8; mask++) {
    const scope = { include_business: Boolean(mask & 1), include_dispatch: Boolean(mask & 2), include_vertical: Boolean(mask & 4) };
    assert.equal(canPreview(scope, ready, ready), true);
    assert.equal(scopeMask(scope), mask);
    assert.deepEqual(selectedSections(mask).map(section => section.key),
      ['business', 'dispatch', 'vertical'].filter((_, i) => mask & (1 << i)));
    assert.equal(previewMatches({ ...ready, ...scope }, ready, scope), true);
    for (const field of Object.keys(scope)) {
      assert.equal(previewMatches({ ...ready, ...scope, [field]: !scope[field] }, ready, scope), false);
    }
  }
  assert.equal(previewMatches({ ...ready, include_dispatch: true, include_vertical: true }, ready, all), false);
  for (const mask of [undefined, 0, -1, 8, 9, 1.5]) assert.deepEqual(selectedSections(mask), []);
});

test('任一侧六地址读取失败不影响纵密，确认未配置可以只恢复拨号', () => {
  for (const side of [0, 1]) {
    const pair = [ready, ready];
    pair[side] = { ...ready, address_state: 'error' };
    assert.match(scopeLimits(...pair).dispatch, /读取失败/);
    assert.equal(scopeLimits(...pair).vertical, '');
    assert.deepEqual(availableScope(...pair), { ...businessOnly, include_vertical: true });
    assert.equal(canPreview({ ...defaultScope, include_dispatch: true }, ...pair), false);
    pair[side] = { ...ready, address_state: 'missing' };
    assert.deepEqual(scopeLimits(...pair), { dispatch: '', vertical: '' });
    assert.equal(canPreview({ ...defaultScope, include_dispatch: true }, ...pair), true);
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
    assert.deepEqual(availableScope(ready, partial), { ...businessOnly, include_dispatch: true });
    assert.deepEqual(availableScope({ ...ready, address_state: 'error' }, partial), businessOnly);
    assert.equal(canPreview({ ...defaultScope, include_vertical: true }, partial, ready), false);
  }
});

test('预演回执必须对应选中范围和原版本，读取状态变化不可继续确认', () => {
  const both = { ...defaultScope, include_dispatch: true, include_vertical: true };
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
  assert.match(captureAdvice(pending), /刷新.*只查询.*不触发采集/);
  assert.match(captureAdvice(pending), /下位机直传.*上位机代传.*同一份.*采集结果/);
  assert.match(captureSummary(paused), /纵密采集认证暂停/);
  assert.match(captureAdvice(paused), /核对.*账号.*证书.*避免反复登录/);
  assert.match(captureAdvice(paused), /新装置.*初始密码.*License.*备份.*不会.*改密.*激活/);
  assert.match(captureAdvice(paused), /若.*普通认证暂停.*暂停后.*两个角色.*DSP.*退出纵密登录.*下一轮采集/);
  assert.match(captureAdvice(paused), /其他情况.*管理员/);
  for (const state of [pending, paused]) {
    assert.doesNotMatch(captureAdvice(state), /授权|填写|重试|登录纵密后/);
  }
  assert.doesNotMatch(captureAdvice(paused), /等待下次采集|自动恢复/);
});

test('当前目标按已知原因提示认证暂停，不展示原始代码或引导重复认证', () => {
  const reasons = [
    ['tls_certificate_failed', /证书校验失败.*有效期/],
    ['tls_handshake_failed', /TLS 握手失败.*管理通路/],
    ['credentials_rejected', /装置拒绝.*凭据.*核对账号/],
    ['account_locked', /账号已锁定.*解除锁定/],
    ['authentication_uncertain', /无法确认.*认证结果.*核实装置状态/],
    ['license_required', /激活.*纵密 → 登录.*License.*备份不会自动激活/],
    ['password_expired', /密码已过期.*纵密 → 登录.*备份不会自动改密/],
  ];
  for (const [device_reason, message] of reasons) {
    const advice = captureAdvice({ ...ready, device_state: 'unauthorized', device_reason });
    assert.match(advice, message);
    if (device_reason === 'credentials_rejected') {
      assert.match(advice, /纵密 → 登录.*暂停后.*系统管理员.*安全操作员.*验证.*DSP.*收到.*退出纵密登录.*维护保护.*下一轮定时采集/);
      assert.doesNotMatch(advice, /退出工作台不会恢复采集|解除认证暂停/);
    } else {
      assert.match(advice, /管理员.*原 DSP.*退出工作台.*无法解除/);
      assert.doesNotMatch(advice, /自动恢复|两个角色|下一轮定时采集/);
    }
    assert.doesNotMatch(advice, /重试|重新登录|再次登录/);
    assert.equal(advice.includes(device_reason), false);
  }
});

test('缺失、未知和异常原因保持通用提示，旧版及其他状态忽略原因', () => {
  const paused = { ...ready, device_state: 'unauthorized' };
  for (const device_reason of [null, '', '未知敏感提示', 'account_locked\n不可展示', '__proto__', ['license_required']]) {
    assert.equal(captureAdvice({ ...paused, device_reason }), captureAdvice(paused));
  }
  for (const status of [{ ...paused, schema_version: 1 }, ready, { ...ready, device_state: 'busy' }]) {
    assert.equal(captureAdvice({ ...status, device_reason: 'license_required' }), captureAdvice(status));
  }
});

test('仅认证暂停原因变化只更新目标提示，历史摘要、恢复范围和预演仍一致', () => {
  const before = { ...ready, device_state: 'unauthorized', device_reason: 'credentials_rejected' };
  const after = { ...before, device_reason: 'account_locked' };
  assert.notEqual(captureAdvice(before), captureAdvice(after));
  assert.equal(captureSummary(before), captureSummary(after));
  assert.equal(captureIncomplete(before), captureIncomplete(after));
  assert.deepEqual(scopeLimits(ready, before), scopeLimits(ready, after));
  assert.deepEqual(scopeLimits(before, ready), scopeLimits(after, ready));
  assert.equal(previewMatches({ ...before, ...businessOnly }, after, businessOnly), true);
});

test('区分维护避让和装置不可达，不要求打断现有维护会话', () => {
  const advice = state => captureAdvice({ ...ready, device_state: state });
  assert.match(advice('unavailable'), /供电.*纵密访问通路/);
  assert.match(captureSummary({ ...ready, device_state: 'busy' }), /纵密采集已避让/);
  assert.match(advice('busy'), /等待维护或升级结束/);
  assert.match(advice('busy'), /若.*工作台.*完成后.*退出纵密登录.*切页.*保留登录/);
  assert.match(advice('busy'), /自动恢复采集.*人工暂停.*单独解除/);
  assert.doesNotMatch(advice('busy'), /立即退出|请退出|断开|重启|重试|反复登录|当前有人登录/);
  assert.equal(advice('ready'), '');
  assert.equal(captureAdvice(legacy), '');
  assert.match(captureAdvice({ ...ready, address_state: 'error' }), /业务地址/);
});
