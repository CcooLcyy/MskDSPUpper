import type { AgcGroupInfo } from '../adapters/types';

export const AGC_REFRESH_UNSUPPORTED = '设备未声明支持同值刷新间隔，旧版下位机仍可能按 30 秒间隔刷新绝对设点。';

/** 旧设备可能在应答中原样带回未知字段，所以必须同时检查能力标志和回读值。 */
export function agcRefreshWarning(seconds: number | undefined, group: AgcGroupInfo | null | undefined): string | null {
  if (!group) return '设备未返回控制组信息，无法确认同值刷新设置。';
  if (!group.supports_setpoint_refresh_interval) return AGC_REFRESH_UNSUPPORTED;
  const actual = group.config?.setpoint_refresh_interval_seconds;
  if (actual == null) return '设备未返回同值刷新间隔，无法确认设置。';
  const expected = seconds ?? 0;
  return expected === actual ? null : `同值刷新间隔提交值为 ${expected} 秒，设备回读为 ${actual} 秒，请核对配置。`;
}
