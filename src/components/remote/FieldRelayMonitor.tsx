import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useAppMode } from '../../offline/app-mode-context';
import { APP_MODE_SETTING_KEY } from '../../offline/mode';
import { getAppSetting } from '../../utils/app-settings';

// 工作用的开关按顺序送达，切换账号时先关闭旧会话。远程通路的选择始终由平台决定。
let pending = Promise.resolve();
function setEnabled(enabled: boolean) {
  pending = pending.then(() => invoke<void>('set_field_relay_monitor', { enabled }))
    .catch(() => { console.warn('[现场中继] 未能同步工作台状态', { enabled }); });
}

/** 挂在工作台根部。离开模块运维后仍保留现场接入，离线工作区和退出登录时关闭。 */
export function FieldRelayMonitor() {
  const { snapshot } = usePlatformAuth();
  const { desktopRuntime, mode, switching } = useAppMode();
  const active = desktopRuntime && mode === 'online' && !switching
    && getAppSetting(APP_MODE_SETTING_KEY) !== 'offline'
    && snapshot.phase === 'authenticated' && !snapshot.endingSession;

  useEffect(() => {
    if (!active) return;
    setEnabled(true);
    return () => setEnabled(false);
  }, [active, snapshot.owner, snapshot.settings?.grpc_endpoint]);
  return null;
}
