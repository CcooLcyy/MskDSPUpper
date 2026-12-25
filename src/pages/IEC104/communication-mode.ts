import type { Iec104LinkConfig, Iec104LinkInfo } from '../../adapters/types';
import { resolveIec104Mode } from '../../utils/iec104-communication-mode.ts';
import type { RuntimeOperationResult } from '../../utils/runtime-restart';

export const IEC104_COMMUNICATION_MODES = [
  { value: 0, label: '标准模式' },
  { value: 1, label: '兼容模式' },
];

export function communicationModeLabel(value: number | null | undefined): string {
  return IEC104_COMMUNICATION_MODES.find((item) => item.value === (value ?? 0))?.label ?? '未知模式';
}

export function communicationModeLockReason(link: Iec104LinkInfo | null, online: boolean) {
  if (link?.state !== 1) return '请先手动停止链路，再切换通信模式。';
  const mode = link.config?.communication_mode;
  if (online && mode == null) return '下位机未提供通信模式，当前不支持切换。';
  if (mode != null && mode !== 0 && mode !== 1) return '通信模式未知，请核对下位机版本。';
}

interface LinkSaveOptions {
  original: Iec104LinkInfo | null;
  config: Iec104LinkConfig;
  online: boolean;
  getLink: (name: string) => Promise<Iec104LinkInfo>;
  save: () => Promise<void>;
  runWithRestart: (run: () => Promise<void>, initialState: number) => Promise<RuntimeOperationResult>;
}

export class CommunicationModeReadbackError extends Error {}

export async function saveIec104LinkWithMode({
  original, config, online, getLink, save, runWithRestart,
}: LinkSaveOptions): Promise<RuntimeOperationResult | null> {
  const mode = resolveIec104Mode(config.communication_mode, original?.config?.communication_mode);

  if (original) {
    const baseline = original.config;
    if (!baseline) throw new Error('连接配置已变化，请重新打开编辑。');
    const current = await getLink(baseline.conn_name);
    if (current.conn_id !== original.conn_id || current.config?.conn_name !== baseline.conn_name
      || (current.config.communication_mode ?? 0) !== (baseline.communication_mode ?? 0)) {
      throw new Error('连接或通信模式已变化，请刷新后重新编辑。');
    }
    if (mode === (baseline.communication_mode ?? 0)) return runWithRestart(save, current.state);
    const reason = communicationModeLockReason(current, online);
    if (reason) throw new Error(reason);
  }

  // 切换模式不使用普通编辑的自动停启和重试。即使保存前链路被他人启动，也只报告失败。
  await save();
  if (original || mode === 1) {
    const saved = await getLink(config.conn_name).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CommunicationModeReadbackError(`配置已保存，回读失败，请核对通信模式和链路状态。${detail}`);
    });
    if (saved.config?.conn_name !== config.conn_name || saved.config.communication_mode !== mode
      || saved.state !== 1 || (original && saved.conn_id !== original.conn_id)) {
      throw new CommunicationModeReadbackError('保存回读与预期不符，请核对连接的通信模式和运行状态。');
    }
  }
  return null;
}
