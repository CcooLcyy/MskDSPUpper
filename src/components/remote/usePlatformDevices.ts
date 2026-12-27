import { useCallback } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import type { PlatformDevice } from '../../utils/platform-device-identity';
import { usePolledRead } from './usePolledRead';

export function useDeviceSession() {
  const { snapshot } = usePlatformAuth();
  const active = isPlatformDesktop() && snapshot.phase === 'authenticated' && !snapshot.endingSession;
  const session = JSON.stringify([snapshot.phase, snapshot.settings?.grpc_endpoint, snapshot.owner,
    snapshot.status?.username, snapshot.status?.role, snapshot.status?.expires_at]);
  return { session, active, scope: JSON.stringify([session, snapshot.status?.connection_state]) };
}

/** 单台设备只按 ID 核对授权。直连不跟随接入状态的三秒刷新。 */
export function usePlatformDevices(enabled: boolean, deviceId?: string | null, directScope?: string, intervalMs = 60000) {
  const { session, active, scope } = useDeviceSession();
  const read = useCallback(() => invoke<PlatformDevice[]>('remote_list_devices', { deviceId }), [deviceId]);
  const list = usePolledRead(enabled && active && deviceId ? read : null, JSON.stringify([scope, directScope]), intervalMs);
  // 请求失败时可能已经撤权，不能继续用上一次目录中的名称和编号。
  return { ...list, session, data: list.error ? undefined : list.data };
}
