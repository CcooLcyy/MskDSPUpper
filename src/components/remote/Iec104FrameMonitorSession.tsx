import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useAppMode } from '../../offline/app-mode-context';
import { APP_MODE_SETTING_KEY } from '../../offline/mode';
import { getAppSetting } from '../../utils/app-settings';

// 顺序执行开关，防止快速切换工作区后旧会话的关闭操作晚于新会话生效。
let pending = Promise.resolve();
function setEnabled(enabled: boolean) {
  pending = pending.then(() => invoke<void>('set_iec104_frame_monitor_enabled', { enabled }))
    .catch(() => {
      if (enabled) console.warn('[IEC104] 未能启用后台报文监看');
    });
}

/** 在线工作台只管理登录会话，切页、刷新登录期限和临时断网都保留 Rust 中的报文历史。 */
export function Iec104FrameMonitorSession() {
  const { snapshot } = usePlatformAuth();
  const { desktopRuntime, mode } = useAppMode();
  const active = desktopRuntime && mode === 'online' && getAppSetting(APP_MODE_SETTING_KEY) !== 'offline'
    && snapshot.phase === 'authenticated' && !snapshot.endingSession;

  useEffect(() => {
    if (!active) return;
    setEnabled(true);
    return () => setEnabled(false);
  }, [active, snapshot.owner, snapshot.settings?.grpc_endpoint]);
  return null;
}
