import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useAppMode } from '../../offline/app-mode-context';
import { APP_MODE_SETTING_KEY } from '../../offline/mode';
import { getAppSetting } from '../../utils/app-settings';

// 顺序提交开关，避免快速退出再登录时先前会话的关闭迟到。
let pending = Promise.resolve();

function enable(enabled: boolean) {
  pending = pending.then(() => invoke<void>('set_config_backup_monitor', { enabled }))
    .catch(() => { /* 锁屏或退出后后端会独立终止旧会话。 */ });
}

/** 只管理在线工作台的生命周期，实际识别、定时同步和传输均由 Rust 执行。 */
export function ConfigBackupMonitor() {
  const { snapshot } = usePlatformAuth();
  const { desktopRuntime, mode, switching } = useAppMode();
  const active = desktopRuntime && mode === 'online' && !switching
    && getAppSetting(APP_MODE_SETTING_KEY) !== 'offline'
    && snapshot.phase === 'authenticated' && !snapshot.endingSession;

  useEffect(() => {
    if (!active) return;
    enable(true);
    return () => enable(false);
  }, [active, snapshot.owner, snapshot.settings?.grpc_endpoint, snapshot.status?.expires_at]);
  return null;
}
