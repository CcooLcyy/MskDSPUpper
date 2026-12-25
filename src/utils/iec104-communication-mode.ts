import type { Iec104LinkConfig, Iec104LinkInfo } from '../adapters/types';

/** 旧配置创建连接时默认标准，覆盖已有连接时沿用原值。 */
export function resolveIec104Mode(requested?: number | null, existing?: number | null): 0 | 1 {
  const mode = requested ?? existing ?? 0;
  if (mode !== 0 && mode !== 1) throw new Error('未知的 IEC104 通信模式，请核对配置。');
  return mode;
}

/** 在批量导入开始修改配置之前检查，避免借用普通导入流程自动停链切换模式。 */
export function checkIec104ImportModes(configs: Iec104LinkConfig[], links: Iec104LinkInfo[]) {
  const current = new Map(links.map((link) => [link.config?.conn_name, link]));
  const legacy = links.some((link) => link.config?.communication_mode == null);
  for (const config of configs) {
    if (config.communication_mode == null) continue;
    const mode = resolveIec104Mode(config.communication_mode);
    if (mode === 1 && legacy) {
      throw new Error('下位机未提供 IEC104 通信模式，导入兼容模式前请先核对下位机版本。');
    }
    const link = current.get(config.conn_name);
    if (link && link.state !== 1 && mode !== resolveIec104Mode(link.config?.communication_mode)) {
      throw new Error(`IEC104 连接「${config.conn_name}」需要切换通信模式，请手动停止该链路后再导入。`);
    }
  }
}
