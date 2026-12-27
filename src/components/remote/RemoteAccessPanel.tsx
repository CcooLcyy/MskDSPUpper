import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Button, Card, Segmented, Tag, Typography, message } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { changeModuleOpsConnection } from '../../utils/module-ops-connection';
import { platformDeviceLabel, remoteAccessSource } from '../../utils/platform-device-identity';
import RemoteReadState from '../RemoteReadState';
import { useDeviceSession, usePlatformDevices } from './usePlatformDevices';
import PlatformDevicePicker from './PlatformDevicePicker';

interface ConnectionStatus { remote: boolean; device_id: string | null; endpoint: string | null; active: boolean }

export default function RemoteAccessPanel({ directAddress, onModeChange, onConnected, onConnectionIntent, directControls, actions }: {
  directAddress: string; onModeChange: (remote: boolean) => void; onConnected: () => Promise<void>;
  onConnectionIntent?: () => void;
  directControls?: ReactNode; actions?: ReactNode;
}) {
  const { snapshot } = usePlatformAuth();
  const desktop = isPlatformDesktop();
  const [hasStatus, setHasStatus] = useState(!desktop);
  const [connectionView, setConnectionView] = useState<'direct' | 'remote' | null>(null);
  const [statusError, setStatusError] = useState('');
  const [selection, setSelection] = useState<{ session: string; id: string }>();
  const [status, setStatus] = useState<ConnectionStatus & { session: string }>({ remote: false, device_id: null, endpoint: null, active: false, session: '' });
  const [busy, setBusy] = useState(false);
  const [messages, contextHolder] = message.useMessage();
  const statusGeneration = useRef(0);
  const previousStatus = useRef<ConnectionStatus>(undefined);
  const mounted = useRef(false);
  const platformAuthenticated = snapshot.phase === 'authenticated';
  const showRemote = (connectionView ?? (status.remote ? 'remote' : 'direct')) === 'remote';
  const { session, active, scope } = useDeviceSession();
  const currentSession = useRef(session);
  useLayoutEffect(() => { currentSession.current = session; }, [session]);
  const selected = selection?.session === session ? selection.id : undefined;
  const sameSession = status.session === session && status.active && status.endpoint === snapshot.settings?.grpc_endpoint;
  const sameDevice = selected === status.device_id;
  const list = usePlatformDevices(showRemote || (sameSession && sameDevice), selected, undefined, 10000);
  const current = usePlatformDevices(sameSession && !sameDevice, status.device_id, undefined, 10000);
  const connected = sameDevice ? list : current;
  const device = list.data?.find(d => d.device_id === selected);
  const connectedDevice = sameSession ? connected.data?.find(d => d.device_id === status.device_id) : undefined;
  const remoteStatusValid = sameSession && (!connected.data || Boolean(connectedDevice?.online));
  const currentLabel = connectedDevice ? platformDeviceLabel(connectedDevice) : sameSession ? status.device_id : '平台远程';
  const listUncertain = Boolean(list.error || list.loading);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadStatus = useCallback(async () => {
    if (!desktop || !platformAuthenticated || currentSession.current !== session) return;
    const generation = ++statusGeneration.current;
    try {
      const current = await invoke<ConnectionStatus>('remote_connection_status');
      if (!mounted.current || generation !== statusGeneration.current) return;
      const previous = previousStatus.current;
      if (previous && (previous.device_id !== current.device_id || (previous.active && !current.active))) {
        onConnectionIntent?.();
      }
      previousStatus.current = current;
      setStatus({ ...current, session });
      setHasStatus(true);
      setStatusError('');
      onModeChange(current.remote);
      const id = current.device_id;
      if (id && current.active) setSelection(value => value?.session === session ? value : { session, id });
    } catch (error) {
      if (!mounted.current || generation !== statusGeneration.current) return;
      setStatusError(String(error) || '无法确认当前连接');
      throw error;
    }
  }, [desktop, onConnectionIntent, onModeChange, platformAuthenticated, session]);

  useEffect(() => {
    if (!desktop || !platformAuthenticated) return;
    let current = true;
    let timer: number | undefined;
    const refresh = async () => {
      if (!current) return;
      if (!document.hidden) await loadStatus().catch(() => {});
      if (current) timer = window.setTimeout(refresh, 10000);
    };
    queueMicrotask(() => { void refresh(); });
    return () => { current = false; statusGeneration.current += 1; window.clearTimeout(timer); };
  }, [desktop, platformAuthenticated, loadStatus]);

  async function connectDevice() {
    if (!selected || !device?.online || listUncertain || busy) return;
    onConnectionIntent?.();
    setBusy(true);
    try {
      await changeModuleOpsConnection(() => invoke('remote_select_device', { deviceId: selected }));
      await loadStatus();
      if (!mounted.current || currentSession.current !== session) return;
      messages.success(`已选择远程设备：${platformDeviceLabel(device)}`);
    } catch (error) {
      if (mounted.current && currentSession.current === session) messages.error(`远程连接失败：${error}`);
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (mounted.current && device?.allow_grpc) await onConnected();
  }

  async function returnToDirect() {
    onConnectionIntent?.();
    setBusy(true);
    try {
      await changeModuleOpsConnection(() => invoke('remote_use_direct', { address: directAddress }));
      await loadStatus();
    } catch (error) {
      if (mounted.current && currentSession.current === session) messages.error(`切换直连失败：${error}`);
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (mounted.current && currentSession.current === session) await onConnected();
  }

  return <Card size="small" className="module-ops-connection-card">
    {contextHolder}
    <div className="module-ops-connection-bar">
      <Segmented<'direct' | 'remote'> aria-label="连接方式" value={showRemote ? 'remote' : 'direct'} disabled={busy}
        options={[{ label: '直连', value: 'direct' }, { label: '平台远程', value: 'remote' }]}
        onChange={value => {
          console.info('[模块运维] 切换连接方式面板', { mode: value });
          onConnectionIntent?.();
          setConnectionView(value);
        }} />
      <div className="module-ops-connection-controls">
        {!showRemote ? <>
          {status.remote && <Button loading={busy} onClick={() => void returnToDirect()}>切换至直连</Button>}
          {directControls}
        </> : !desktop ? <Typography.Text type="secondary">平台远程设备需要桌面版上位机</Typography.Text>
          : !platformAuthenticated ? <Typography.Text type="secondary">登录平台后可选择远程设备</Typography.Text> : <>
            <PlatformDevicePicker key={scope} device={device} disabled={busy || !active} loading={list.loading}
              onPick={id => { onConnectionIntent?.(); setSelection({ session, id }); }}
              onRefresh={() => { list.retry(); if (!sameDevice) current.retry(); }} />
            <Button type="primary" loading={busy} disabled={!device?.online || listUncertain} onClick={() => void connectDevice()}>连接所选设备</Button>
          </>}
      </div>
      <div className="module-ops-connection-actions">
        <Tag title={sameSession && status.device_id ? `设备 ID：${status.device_id}` : undefined}
          color={statusError || (status.remote && connected.error) ? 'warning' : status.remote ? (remoteStatusValid ? 'blue' : 'red') : 'default'}>
          {statusError ? '连接状态未知' : !hasStatus || (desktop && status.session !== session) ? '正在确认连接方式' : status.remote
            ? `当前：${currentLabel}${connected.error ? '（设备状态未知）' : !remoteStatusValid ? '（离线或连接失效）'
              : connectedDevice ? ' · ' + remoteAccessSource(connectedDevice) : ''}`
            : '当前：直连'}
        </Tag>
        {actions}
      </div>
    </div>
    {statusError && <RemoteReadState compact label="连接状态" loading={false} error={statusError}
      onRetry={() => { void loadStatus().catch(() => {}); }} />}
    {showRemote && platformAuthenticated && (
      <RemoteReadState compact label="平台设备列表" loading={list.loading && (!list.data || Boolean(list.error))}
        error={list.error} stale={Boolean(list.data)} onRetry={list.retry} />
    )}
    {showRemote && list.data && !list.error && !list.loading && !device && (
      <Alert type="info" showIcon title="所选设备已停用或当前账号无权访问" />
    )}
    {status.remote && <Typography.Paragraph type="secondary" style={{ marginBottom: 0, marginTop: 8 }}>模块通过平台隧道访问。读取断流会自动重连一次，设备离线或授权失效时请重新连接。</Typography.Paragraph>}
  </Card>;
}
