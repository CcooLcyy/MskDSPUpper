import type { Iec104LinkConfig, Iec104LinkInfo, Iec104ModeStatus } from '../../adapters/types';
import { resolveIec104Mode } from '../../utils/iec104-communication-mode.ts';
import type { RuntimeOperationResult } from '../../utils/runtime-restart';

export const IEC104_COMMUNICATION_MODES = [
  { value: 0, label: '标准模式' },
  { value: 1, label: '兼容模式' },
];

export function communicationModeLabel(value: number | null | undefined): string {
  return IEC104_COMMUNICATION_MODES.find((item) => item.value === (value ?? 0))?.label ?? '未知模式';
}

const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function activeModeLabel(status: Iec104LinkInfo['mode_status']): string {
  if (!status) return '下位机未提供';
  if (status.active_mode == null) return '无 TCP 会话';
  if (status.active_mode === 1) return status.automatic ? '兼容模式（自动切换）' : '兼容模式（人工配置）';
  return status.active_mode === 0 && !status.automatic ? '标准模式' : '未知模式';
}

export function lastAutomaticSwitchLabel(status: Iec104ModeStatus): string {
  const { last_auto_switch_unix_ms: time, last_auto_switch_reason: reason } = status;
  if (!time && !reason) return '暂无记录';
  const timestamp = time > 0 && Number.isFinite(new Date(time).getTime()) ? beijingTime.format(time) : '时间未知';
  return `${timestamp} · ${reason || '原因未知'}`;
}

export function modeCountsLabel(status: Iec104ModeStatus): string {
  return status.counts.map(({ reason, count }) => `${reason || '原因未知'} ${count} 次`).join('、') || '0 次';
}

export interface ModeDevice {
  runtime_generation?: string;
  remote: boolean;
  manager_addr: string;
  active: boolean;
  device_id: string | null;
}

export function modeDeviceLabel(device: ModeDevice, generation: string | undefined): string {
  if (!generation || device.runtime_generation !== generation) throw Error('设备连接已变化，请刷新后重新核对。');
  if (device.remote && device.active && device.device_id) return `平台远程 · ${device.device_id}`;
  if (!device.remote && device.manager_addr) return `现场直连 · ${device.manager_addr}`;
  throw Error('无法确认目标设备，请检查当前连接。');
}

export function onlineModeLockReason(link: Iec104LinkInfo) {
  const status = link.mode_status;
  const configured = link.config?.communication_mode;
  if (link.state === 3) return '连接待删除，无法切换模式。';
  if (!status) return configured == null
    ? '下位机未提供通信模式，请升级后重试。'
    : '下位机未提供在线切换能力。请在链路停止后通过「编辑配置」修改模式。';
  if (!link.runtime_generation || !link.config?.conn_name.trim() || !link.conn_id || (link.state !== 1 && link.state !== 2)) {
    return '连接状态未确认，请刷新后重试。';
  }
  const active = status.active_mode;
  const connected = link.connection_state === 3 && link.state === 2;
  const waiting = link.connection_state === 1 || (link.connection_state === 2 && link.state === 2);
  if (!(connected || waiting) || connected !== (active != null)) {
    return 'TCP 会话状态未确认，请刷新后重试。';
  }
  if ((configured !== 0 && configured !== 1) || (status.automatic
    ? active !== 1 || configured !== 0
    : active != null && active !== configured)) {
    return '通信模式信息异常，请刷新后核对。';
  }
}

export interface ModeAction {
  mode: 0 | 1;
  label: string;
}

export function communicationModeActions(link: Iec104LinkInfo): ModeAction[] {
  if (onlineModeLockReason(link)) return [];
  if (link.mode_status?.automatic) return [
    { mode: 0, label: '切回标准模式' }, { mode: 1, label: '保存为兼容模式' },
  ];
  const mode = link.config?.communication_mode === 0 ? 1 : 0;
  return [{ mode, label: (link.mode_status?.active_mode == null ? '保存为' : '切换为') + communicationModeLabel(mode) }];
}

/** 计数更新不影响已核对的选择，设备、连接、模式来源或启停状态变化则需重新确认。 */
export function sameModeTarget(before: Iec104LinkInfo, current: Iec104LinkInfo | null): boolean {
  return !!current && !!before.mode_status && !!current.mode_status && !onlineModeLockReason(current)
    && before.runtime_generation === current.runtime_generation
    && before.conn_id === current.conn_id && before.config?.conn_name === current.config?.conn_name
    && before.config?.communication_mode === current.config?.communication_mode
    && before.state === current.state && before.connection_state === current.connection_state
    && before.mode_status.active_mode === current.mode_status.active_mode
    && before.mode_status.automatic === current.mode_status.automatic;
}

/** 专用命令由后端在原设备通道写入一次并回读，不经过普通配置的停启流程。 */
export async function applyCommunicationMode(
  link: Iec104LinkInfo,
  mode: 0 | 1,
  write: (name: string, id: number, mode: number, expected: number, generation: string) => Promise<Iec104LinkInfo>,
): Promise<string> {
  const config = link.config;
  if (!link.runtime_generation || config?.communication_mode == null
    || !communicationModeActions(link).some(action => action.mode === mode)) {
    throw Error('当前连接不能执行此操作，未发送切换请求。');
  }
  const saved = await write(config.conn_name, link.conn_id, mode, config.communication_mode, link.runtime_generation);
  if (saved.runtime_generation !== link.runtime_generation || saved.conn_id !== link.conn_id
    || saved.config?.conn_name !== config.conn_name || saved.config.communication_mode !== mode
    || onlineModeLockReason(saved)) {
    throw new CommunicationModeReadbackError('通信模式写入结果未确认，请刷新原设备的连接详情核对。');
  }
  const receipt = `已保存${communicationModeLabel(mode)}`;
  if (saved.mode_status?.automatic) return `${receipt}，回读时已自动切换为兼容模式。`;
  if (saved.mode_status?.active_mode == null) return `${receipt}，回读时无 TCP 会话，下次连接时生效。`;
  return `${receipt}，回读时该模式已在当前会话生效。`;
}

export function communicationModeLockReason(link: Iec104LinkInfo | null, online: boolean) {
  if (online && link?.mode_status) return '请在「连接详情」中单独切换通信模式，无需停止链路。';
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
      || (online && current.runtime_generation !== original.runtime_generation)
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
