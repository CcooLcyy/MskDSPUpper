import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import type { PlatformAccessStatus } from '../../utils/lower-platform-access';
import { sameDevicePlatform } from '../../utils/platform-device-identity';
import { usePolledRead } from './usePolledRead';

const labels = {
  idle: '等待直连', checking: '正在核实远程状态', direct: '远程模块在线', other_relay: '其他电脑中继',
  connecting: '正在建立中继', relaying: '本机中继', disabled: '平台接入已停用', unregistered: '待备案或补充凭据',
  unauthorized: '待核实备案或授权', mismatch: '设备身份不匹配', unsupported: '版本不支持中继', unavailable: '远程状态未知',
};

interface FieldRelayStatus {
  state: keyof typeof labels;
  message: string;
  manager_address: string;
  connection_generation: string;
  config_revision: string;
  device_id: string;
}

const readStatus = () => invoke<FieldRelayStatus>('get_field_relay_status');

/** 只展示当前登录、直连对象及设备回读身份对应的结果，草稿和本机缓存不参与判断。 */
export function useFieldRelayStatus(status: PlatformAccessStatus | null, connectionKey: number) {
  const { snapshot } = usePlatformAuth();
  const endpoint = snapshot.settings?.grpc_endpoint;
  const active = status && snapshot.phase === 'authenticated' && !snapshot.endingSession;
  const scope = JSON.stringify([snapshot.owner, endpoint, snapshot.status?.username, connectionKey,
    status?.manager_address, status?.connection_generation, status?.device_id, status?.revision]);
  const { data, error } = usePolledRead(active ? readStatus : null, scope, 2000);
  if (!active || !status) return null;
  if (!status.device_id || !status.token_configured) return {
    label: labels.unregistered, color: 'warning', note: '请先核对平台备案，在平台配置中保存设备 ID 和令牌。', online: false,
  };
  if (!status.enabled) return { label: labels.disabled, color: 'default', note: '', online: false };
  if (!sameDevicePlatform(endpoint, status.platform_target)) return {
    label: '平台不匹配', color: 'warning', note: '登录平台与设备接入平台不同，无法中继。', online: false,
  };
  const checking = { label: labels.checking, color: 'default', note: '', online: false };
  if (error) return { ...checking, label: labels.unavailable };
  if (!data || data.manager_address !== status.manager_address
    || data.connection_generation !== status.connection_generation) return checking;
  // 读取设备失败时无法确认 ID 或修订。此时可以显示不可用原因，不能沿用旧的在线来源。
  const readFailed = !data.device_id && !data.config_revision
    && (data.state === 'unavailable' || data.state === 'unsupported');
  if (!readFailed && (data.device_id !== status.device_id || data.config_revision !== status.revision)) return checking;
  const online = data.state === 'direct' || data.state === 'other_relay' || data.state === 'relaying';
  const waiting = data.state === 'checking' || data.state === 'connecting' || data.state === 'idle';
  return {
    label: labels[data.state] ?? labels.unavailable,
    color: online ? 'success' : waiting ? 'processing' : 'warning',
    note: online || waiting ? '' : data.message,
    online,
  };
}
