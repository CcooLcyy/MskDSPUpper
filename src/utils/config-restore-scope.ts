/** 只接收采集状态。地址、证书及装置配置正文均由桌面后端处理。 */
export interface CaptureStatus {
  schema_version: number;
  address_state: string;
  device_state: string;
}

/** 实时原因仅供当前目标提示，历史版本与预演不携带。 */
export interface TargetCaptureStatus extends CaptureStatus {
  device_reason?: string | null;
}

export interface RestoreTargetKey {
  session: string;
  generation: string;
  revision: string;
  remote: boolean;
  device_id: string;
}

export interface RestoreScope {
  include_business: boolean;
  include_dispatch: boolean;
  include_vertical: boolean;
  /** 业务子项和选项沿用传输位，低三位始终为零。 */
  business_mask: number;
}

export const defaultScope: RestoreScope = {
  include_business: false, include_dispatch: false, include_vertical: false, business_mask: 0,
};

export const routesBit = 2048;
export const startupBit = 4096;
export const relatedRoutesBit = 8192;
export const businessItems = [
  { bit: 8, label: 'IEC104' },
  { bit: 16, label: 'Modbus RTU' },
  { bit: 32, label: 'Modbus TCP' },
  { bit: 64, label: 'DLT645' },
  { bit: 128, label: 'AGC' },
  { bit: 256, label: 'AVC' },
  { bit: 512, label: '数值计算' },
  { bit: 1024, label: '控制编排' },
  { bit: routesBit, label: '数据路由' },
] as const;
type BusinessBit = typeof businessItems[number]['bit'] | typeof startupBit | typeof relatedRoutesBit;
const allBusiness = businessItems.reduce<number>((mask, item) => mask | item.bit, 0);
const businessBits = allBusiness | startupBit | relatedRoutesBit;
const sectionBits = 7;

export function canFilterRoutes(mask: number) {
  return Boolean(mask & routesBit) && Boolean(mask & (allBusiness ^ routesBit));
}

function validBusiness(mask: number) {
  return Number.isInteger(mask) && mask > 0 && mask <= businessBits && (mask & ~businessBits) === 0
    && Boolean(mask & allBusiness) && (!(mask & relatedRoutesBit) || canFilterRoutes(mask));
}

export function setAllBusiness(scope: RestoreScope, checked: boolean): RestoreScope {
  return { ...scope, include_business: checked, business_mask: checked ? allBusiness : 0 };
}

/** 切换单选路由、部分业务和全部业务时采用各自默认范围，同为部分选择时保留手工指定的范围。 */
export function setBusinessItem(scope: RestoreScope, bit: BusinessBit, checked: boolean): RestoreScope {
  const before = scope.business_mask;
  let mask = checked ? before | bit : before & ~bit;
  if (!(mask & allBusiness)) return setAllBusiness(scope, false);
  if (!canFilterRoutes(mask)) {
    mask &= ~relatedRoutesBit;
  } else if (bit & allBusiness) {
    if ((mask & allBusiness) === allBusiness) mask &= ~relatedRoutesBit;
    else if (!canFilterRoutes(before) || (before & allBusiness) === allBusiness) mask |= relatedRoutesBit;
  }
  return { ...scope, include_business: true, business_mask: mask };
}

/** 三类结果独立回读，业务分项共用同一份 DSP 回执。 */
export const restoreSections = [
  { key: 'business', field: 'include_business', bit: 1, label: 'DSP 业务配置' },
  { key: 'dispatch', field: 'include_dispatch', bit: 2, label: '调度专网' },
  { key: 'vertical', field: 'include_vertical', bit: 4, label: '纵密装置配置' },
] as const;

export type SectionKey = typeof restoreSections[number]['key'];

export function scopeMask(scope: RestoreScope) {
  if (scope.include_business ? !validBusiness(scope.business_mask) : scope.business_mask !== 0) return 0;
  return restoreSections.reduce<number>((mask, item) => scope[item.field] ? mask | item.bit : mask, scope.business_mask);
}

function businessSummary(mask: number) {
  if (!(mask & allBusiness)) return '旧版回执未记录业务明细。';
  const names = businessItems.filter(item => mask & item.bit).map(item => item.label).join('、');
  const routes = mask & routesBit ? (mask & relatedRoutesBit ? '（仅相关路由）' : '（全部路由）') : '';
  return names + routes + (mask & startupBit ? ' · 同步所选模块自启配置' : ' · 保留目标模块自启配置');
}

export function selectedSections(mask = 0) {
  if (!Number.isInteger(mask) || mask < 1 || mask > (businessBits | sectionBits)) return [];
  // 仅查询历史结果时接受旧的三位范围。新预演必须与当前选择完全一致。
  if (mask > sectionBits && (!(mask & 1) || !validBusiness(mask & ~sectionBits))) return [];
  return restoreSections.filter(section => (mask & section.bit) !== 0).map(section => ({
    ...section,
    summary: section.key === 'business' ? businessSummary(mask) : undefined,
  }));
}

function addressText(state: string) {
  switch (state) {
    case 'ready': return '六个地址已读取';
    case 'missing': return '未配置六个地址';
    case 'error': return '六个地址读取失败';
    default: return '六个地址状态未知';
  }
}

function deviceText(state: string) {
  switch (state) {
    case 'ready': return '纵密配置已读取';
    case 'unconfigured': return '纵密采集尚未就绪';
    case 'unauthorized': return '纵密采集认证暂停';
    case 'unavailable': return '纵密装置不可达';
    case 'busy': return '纵密采集已避让';
    case 'error': return '纵密配置读取失败';
    case 'stale': return '纵密采集结果已过期';
    default: return '纵密采集状态未知';
  }
}

export function captureSummary(status: CaptureStatus) {
  if (status.schema_version !== 2) return '旧版仅支持 DSP 业务恢复';
  return addressText(status.address_state) + ' · ' + deviceText(status.device_state);
}

export function captureIncomplete(status: CaptureStatus) {
  return status.schema_version === 2 && (status.device_state !== 'ready'
    || (status.address_state !== 'ready' && status.address_state !== 'missing'));
}

function authenticationAdvice(reason: TargetCaptureStatus['device_reason']) {
  const protectedPause = '请管理员在原 DSP 核对并处理，退出工作台无法解除此类暂停。';
  switch (reason) {
    case 'tls_certificate_failed': return '纵密证书校验失败，请核对配套证书和有效期。' + protectedPause;
    case 'tls_handshake_failed': return '纵密 TLS 握手失败，请检查管理通路和证书兼容性。' + protectedPause;
    case 'credentials_rejected':
      return '纵密装置拒绝了采集凭据，请核对账号和认证资料，避免反复登录。'
        + '请在「纵密 → 登录」确认本次暂停后系统管理员和安全操作员均已验证成功。DSP 收到两个角色的凭据后，完成操作并点击「退出纵密登录」。维护保护结束后，下一轮定时采集会自动使用新凭据。';
    case 'account_locked': return '纵密账号已锁定，请等待装置解除锁定，避免反复登录。' + protectedPause;
    case 'authentication_uncertain': return '无法确认纵密认证结果，请先核实装置状态，避免反复登录。' + protectedPause;
    case 'license_required': return '纵密装置需要激活，请在「纵密 → 登录」按提示导入 License。备份不会自动激活。' + protectedPause;
    case 'password_expired': return '纵密账号密码已过期，请在「纵密 → 登录」按装置提示处理。备份不会自动改密。' + protectedPause;
    default:
      return '请管理员核对账号和证书，避免反复登录。新装置如需修改初始密码或导入 License，请按「纵密 → 登录」提示操作。备份不会改密或激活。'
        + '若为普通认证暂停，请确认暂停后两个角色均已验证且 DSP 已收到凭据。完成操作后点击「退出纵密登录」，维护结束后查看下一轮采集结果。其他情况请联系管理员。';
  }
}

/** 仅针对当前目标。已归档的来源版本无法通过刷新补齐。 */
export function captureAdvice(status: TargetCaptureStatus) {
  if (!captureIncomplete(status)) return '';
  const advice: string[] = [];
  if (status.address_state !== 'ready' && status.address_state !== 'missing') {
    advice.push('若地址持续读取失败，请核对目标 DSP 的六个纵密业务地址。');
  }
  switch (status.device_state) {
    case 'ready': break;
    case 'unconfigured':
      advice.push('新版上位机下发平台安装包时自动准备采集资料，无需登录纵密。下位机直传与上位机代传使用同一份采集结果。刷新只查询状态，不触发采集。若持续未就绪，请检查 DSP 采集服务。');
      break;
    case 'unauthorized':
      advice.push(authenticationAdvice(status.device_reason));
      break;
    case 'unavailable':
      advice.push('请检查纵密装置供电和接线，在「纵密访问通路」检查管理连接。');
      break;
    case 'busy':
      advice.push('请等待维护或升级结束。若使用纵密工作台，操作完成后点击「退出纵密登录」，切页仍保留登录。最后一个维护会话结束后会自动恢复采集，人工暂停须单独解除。');
      break;
    default:
      advice.push('请管理员检查目标 DSP 的纵密采集服务和装置状态。');
  }
  return advice.join('');
}

/** 专网与纵密互不依赖。读取失败、状态未知或过期都不能被视为目标为空。 */
export function scopeLimits(source: CaptureStatus, target: CaptureStatus) {
  if (source.schema_version !== 2 || target.schema_version !== 2) {
    const message = source.schema_version !== 2 ? '来源为旧版，仅支持业务恢复。' : '目标为旧版，仅支持业务恢复。';
    return { dispatch: message, vertical: message };
  }
  let dispatch = '';
  let vertical = '';
  for (const [label, state] of [['来源', source], ['目标', target]] as const) {
    if (state.address_state !== 'ready' && state.address_state !== 'missing') {
      dispatch ||= label + addressText(state.address_state) + '。' + (state === source ? '请另选有可用地址记录的版本。' : '');
    }
    if (state.device_state !== 'ready') {
      vertical ||= label + deviceText(state.device_state) + '。' + (state === source ? '请另选已读取纵密配置的版本。' : '');
    }
  }
  return { dispatch, vertical };
}

export function availableScope(source: CaptureStatus, target: CaptureStatus): RestoreScope {
  const limits = scopeLimits(source, target);
  return { ...setAllBusiness(defaultScope, true), include_dispatch: !limits.dispatch, include_vertical: !limits.vertical };
}

export function canPreview(scope: RestoreScope, source: CaptureStatus, target: CaptureStatus) {
  const available = availableScope(source, target);
  return scopeMask(scope) !== 0 && restoreSections.every(({ field }) => !scope[field] || available[field]);
}

export function previewMatches(preview: CaptureStatus & RestoreScope, source: CaptureStatus, scope: RestoreScope) {
  return scopeMask(scope) !== 0 && preview.schema_version === source.schema_version
    && preview.address_state === source.address_state && preview.device_state === source.device_state
    && preview.business_mask === scope.business_mask
    && restoreSections.every(({ field }) => preview[field] === scope[field]);
}
