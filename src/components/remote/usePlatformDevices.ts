import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import type { PlatformDevice } from '../../utils/platform-device-identity';
import { usePolledRead } from './usePolledRead';

const readDevices = () => invoke<PlatformDevice[]>('remote_list_devices');

/** 直连仅在设备身份变化时立即匹配，随后低频核对授权，不跟随接入状态的三秒刷新。 */
export function usePlatformDevices(enabled: boolean, directScope?: string) {
  const { snapshot } = usePlatformAuth();
  const active = enabled && isPlatformDesktop() && snapshot.phase === 'authenticated' && !snapshot.endingSession;
  const session = JSON.stringify([snapshot.phase, snapshot.settings?.grpc_endpoint, snapshot.owner,
    snapshot.status?.username, snapshot.status?.role, snapshot.status?.expires_at]);
  const scope = JSON.stringify([session, snapshot.status?.connection_state, directScope]);
  const list = usePolledRead(active ? readDevices : null, scope, directScope ? 60000 : 10000);
  // 请求失败时可能已经撤权，不能继续用上一次目录中的名称和编号。
  return { ...list, session, data: list.error ? undefined : list.data };
}
