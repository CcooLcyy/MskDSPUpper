import { useEffect, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Tag } from 'antd';
import { CloudOutlined, ReloadOutlined, UsbOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import type { VerticalSecurityAccessMode } from '../../adapters';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { getAppMode, subscribeAppMode } from '../../offline/mode';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import SecurityLogin from '../SecurityAccess/SecurityLogin';
import '../SecurityAccess/index.css';
import './index.css';

interface LoginTarget {
  mode: VerticalSecurityAccessMode;
  device_id: string | null;
  device_label: string | null;
  manager_addr: string;
  connection_revision: number;
  unavailable_reason: string | null;
}

const PREVIEW_TARGET: LoginTarget = {
  mode: 'direct', device_id: null, device_label: null, manager_addr: '',
  connection_revision: 0, unavailable_reason: null,
};

export default function SecurityLoginPage() {
  const desktop = isPlatformDesktop();
  const appMode = useSyncExternalStore(subscribeAppMode, getAppMode);
  const change = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [onlineView, setOnlineView] = useState<{ target?: LoginTarget; error?: string; revision: number; refresh: number }>();
  const [refresh, setRefresh] = useState(0);
  const [authenticated, setAuthenticated] = useState(false);
  const online = appMode === 'online';
  const latestView = online && !change.pending && onlineView?.revision === change.revision ? onlineView : undefined;
  const currentView = latestView?.refresh === refresh ? latestView : undefined;
  const refreshing = Boolean(latestView?.target && !currentView);
  const target = !desktop ? PREVIEW_TARGET : currentView?.target ?? (refreshing ? latestView?.target : undefined);
  const currentTarget = desktop && !online ? '离线工作区无法登录纵密'
    : currentView?.error ?? '正在确认模块运维连接';

  useEffect(() => {
    if (!desktop || !online || change.pending) return;
    let mounted = true;
    let reading = false;
    const readTarget = async () => {
      if (reading || globalThis.document?.hidden) return;
      reading = true;
      try {
        const target = await invoke<LoginTarget>('get_vertical_security_login_target');
        if (mounted && getModuleOpsConnectionChange().revision === change.revision) {
          setOnlineView({ target, revision: change.revision, refresh });
        }
      } catch {
        if (mounted && getModuleOpsConnectionChange().revision === change.revision) {
          setOnlineView({ error: '读取模块运维连接状态失败，请刷新后重试', revision: change.revision, refresh });
        }
      } finally {
        reading = false;
      }
    };
    void readTarget();
    const timer = window.setInterval(() => { void readTarget(); }, 10000);
    const resume = () => { void readTarget(); };
    globalThis.document?.addEventListener('visibilitychange', resume);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      globalThis.document?.removeEventListener('visibilitychange', resume);
    };
  }, [change.pending, change.revision, desktop, online, refresh]);

  const connectedRemotely = target?.mode === 'remote';
  const deviceLabel = target?.device_label || target?.device_id || (connectedRemotely ? undefined : target?.manager_addr);
  return <div className={`security-access-page security-login-page${authenticated && target ? ' is-authenticated' : ''}`}>
    <div className="security-login-frame">
      <header className="security-workbench-heading">
        <h1>{authenticated && target ? '纵密工作台' : '纵密登录'}</h1>
        {(!authenticated || !target) && <p>纵密账号和会话独立管理，不复用平台、上位机或 SSH 身份。</p>}
      </header>
      {target
        ? <SecurityLogin key={target.connection_revision} mode={target.mode}
            deviceId={target.device_id ?? undefined} deviceLabel={deviceLabel}
            connectionRevision={target.connection_revision} accessBusy={refreshing || Boolean(target.unavailable_reason)}
            onAuthenticatedChange={setAuthenticated} connectionSummary={<>
              <span>模块运维连接</span>
              <Tag icon={connectedRemotely ? <CloudOutlined /> : <UsbOutlined />}>
                {connectedRemotely ? '平台远程' : '直连'}
              </Tag>
              {connectedRemotely
                ? <span>{deviceLabel || '模块运维尚未连接 DSP'}</span>
                : target.manager_addr && <span>DSP {target.manager_addr}</span>}
              {desktop && <Button aria-label="刷新连接状态" type="text" icon={<ReloadOutlined />} loading={refreshing}
                onClick={() => setRefresh(value => value + 1)} />}
            </>} />
        : <div className="security-access-connection-bar">
            <Alert type={currentView?.error ? 'warning' : 'info'} showIcon title={currentTarget} />
            {currentView?.error && <Button icon={<ReloadOutlined />} onClick={() => setRefresh(value => value + 1)}>刷新连接状态</Button>}
          </div>}
      {target?.unavailable_reason && <Alert className="security-access-notice" type="warning" showIcon title={target.unavailable_reason} />}
      {!authenticated && target?.mode === 'direct' && <p className="security-login-hint">首次使用可在访问通路页配置维护通路，随后一键登录纵密装置。</p>}
    </div>
  </div>;
}
