/** 只接收采集状态。地址、证书及装置配置正文均由桌面后端处理。 */
export interface CaptureStatus {
  schema_version: number;
  address_state: string;
  device_state: string;
}

export interface RestoreScope {
  include_dispatch: boolean;
  include_vertical: boolean;
}

export const defaultScope: RestoreScope = { include_dispatch: false, include_vertical: false };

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

/** 仅针对当前目标。已归档的来源版本无法通过刷新补齐。 */
export function captureAdvice(status: CaptureStatus) {
  if (!captureIncomplete(status)) return '';
  const advice: string[] = [];
  if (status.address_state !== 'ready' && status.address_state !== 'missing') {
    advice.push('若地址持续读取失败，请核对目标 DSP 的六个纵密业务地址。');
  }
  switch (status.device_state) {
    case 'ready': break;
    case 'unconfigured':
      advice.push('新版上位机下发平台安装包时会自动准备采集资料，无需登录纵密。若多轮采集后仍未就绪，请检查 DSP 采集服务，确认已用新版上位机下发。');
      break;
    case 'unauthorized':
      advice.push('请管理员核对账号和证书，避免反复登录。新装置如需修改初始密码或导入 License，请在「纵密 → 登录」按提示完成。备份不会自动改密或激活。确认两个角色均可用后，请管理员在原 DSP 解除认证暂停。');
      break;
    case 'unavailable':
      advice.push('请检查纵密装置供电和接线，在「纵密访问通路」检查管理连接。');
      break;
    case 'busy':
      advice.push('本轮已跳过纵密装置读取。请等待维护或升级结束，若已暂停采集，请在恢复采集后查看结果。');
      break;
    default:
      advice.push('请管理员检查目标 DSP 的纵密采集服务和装置状态。');
  }
  return advice.join('');
}

/** 两个范围相互独立。读取失败、状态未知或过期都不能被视为目标为空。 */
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

export function previewMatches(preview: CaptureStatus & RestoreScope, source: CaptureStatus, scope: RestoreScope) {
  return preview.schema_version === source.schema_version && preview.address_state === source.address_state
    && preview.device_state === source.device_state && preview.include_dispatch === scope.include_dispatch
    && preview.include_vertical === scope.include_vertical;
}
