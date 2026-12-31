import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Button, Card, Segmented, Tag, Typography, message } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { changeModuleOpsConnection } from '../../utils/module-ops-connection';
import type { ModuleConnectionStatus, ModuleTarget } from '../../utils/module-ops-request';
import { platformDeviceLabel, remoteAccessSource } from '../../utils/platform-device-identity';
import RemoteReadState from '../RemoteReadState';
import { useDeviceSession, usePlatformDevices } from './usePlatformDevices';
import PlatformDevicePicker from './PlatformDevicePicker';

type PanelStatus = Pick<ModuleConnectionStatus, 'remote' | 'device_id' | 'endpoint' | 'active'> & { session: string };

export default function RemoteAccessPanel({ directAddress, currentAddress, connectionKey, onStatusChange, onConnected, onConnectionIntent, directControls, actions }: {
  directAddress: string;
  currentAddress: string | null;
  connectionKey: number;
  onStatusChange: (status: ModuleConnectionStatus | null) => void;
  onConnected: (target: ModuleTarget) => Promise<void>;
  onConnectionIntent?: () => void;
  directControls?: ReactNode;
  actions: (target: ModuleTarget | null) => ReactNode;
}) {
  const { snapshot } = usePlatformAuth();
  const desktop = isPlatformDesktop();
  const [hasStatus, setHasStatus] = useState(!desktop);
  const [connectionView, setConnectionView] = useState<'direct' | 'remote' | null>(null);
  const [statusError, setStatusError] = useState('');
  const [selection, setSelection] = useState<{ session: string; id: string }>();
  const [status, setStatus] = useState<PanelStatus>({ remote: false, device_id: null, endpoint: null, active: false, session: '' });
  const [busy, setBusy] = useState(false);
  const switching = useRef(false);
  const [messages, contextHolder] = message.useMessage();
  const statusGeneration = useRef(0);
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
  // 浏览候选设备不会切换实际会话。只允许刷新与当前面板、选择一致的目标。
  let refreshTarget: ModuleTarget | null = null;
  if (!busy && showRemote === status.remote) {
    if (!showRemote) refreshTarget = { remote: false, address: directAddress };
    else if (active && sameDevice && selected && status.endpoint && remoteStatusValid && !statusError && device?.allow_grpc !== false) {
      refreshTarget = { remote: true, endpoint: status.endpoint, deviceId: selected };
    }
  }

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadStatus = useCallback(async () => {
    if (!desktop || currentSession.current !== session) return;
    const generation = ++statusGeneration.current;
    try {
      const current = await invoke<ModuleConnectionStatus>('remote_connection_status');
      if (!mounted.current || generation !== statusGeneration.current || currentSession.current !== session) return;
      setStatus({ ...current, session });
      setHasStatus(true);
      setStatusError('');
      onStatusChange(current);
      const id = current.device_id;
      if (id && current.active) setSelection(value => value?.session === session ? value : { session, id });
      return current;
    } catch (error) {
      if (!mounted.current || generation !== statusGeneration.current || currentSession.current !== session) return;
      setStatusError(String(error) || '无法确认当前连接');
      onStatusChange(null);
      throw error;
    }
  }, [desktop, onStatusChange, session]);

  // 新列表已在前后两次核对中确认会话，旧轮询的迟到结果不得撤销这次确认。
  useLayoutEffect(() => {
    if (!desktop) return;
    let current = true;
    let timer: number | undefined;
    const refresh = async () => {
      if (!current) return;
      if (!document.hidden && !switching.current) await loadStatus().catch(() => {});
      if (current) timer = window.setTimeout(refresh, 10000);
    };
    queueMicrotask(() => { void refresh(); });
    return () => { current = false; statusGeneration.current += 1; window.clearTimeout(timer); };
  }, [desktop, loadStatus, connectionKey]);

  async function connectDevice() {
    const endpoint = snapshot.settings?.grpc_endpoint;
    if (!selected || !device?.online || !endpoint || listUncertain || switching.current) return;
    switching.current = true;
    statusGeneration.current += 1;
    onConnectionIntent?.();
    setBusy(true);
    try {
      await changeModuleOpsConnection(() => invoke('remote_select_device', { deviceId: selected }));
      const current = await loadStatus();
      if (!current || !mounted.current || currentSession.current !== session) return;
      if (!current.remote || !current.active || current.device_id !== selected || current.endpoint !== endpoint) {
        throw new Error('当前连接与所选设备不一致，请重新选择设备。');
      }
      messages.success(`已选择远程设备：${platformDeviceLabel(device)}`);
    } catch (error) {
      if (mounted.current && currentSession.current === session) messages.error(`远程连接失败：${error}`);
      return;
    } finally {
      switching.current = false;
      if (mounted.current) setBusy(false);
    }
    if (mounted.current && device.allow_grpc) await onConnected({ remote: true, endpoint, deviceId: selected });
  }

  async function returnToDirect() {
    if (switching.current) return;
    switching.current = true;
    statusGeneration.current += 1;
    onConnectionIntent?.();
    setBusy(true);
    try {
      await changeModuleOpsConnection(() => invoke('remote_use_direct', { address: directAddress }));
      const current = await loadStatus();
      if (!current || !mounted.current || currentSession.current !== session) return;
      if (current.remote) throw new Error('仍在使用平台远程连接，请重新切换。');
    } catch (error) {
      if (mounted.current && currentSession.current === session) messages.error(`切换直连失败：${error}`);
      return;
    } finally {
      switching.current = false;
      if (mounted.current) setBusy(false);
    }
    if (mounted.current && currentSession.current === session) await onConnected({ remote: false, address: directAddress });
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
            : currentAddress ? `当前直连地址 ${currentAddress}` : '直连地址待核对'}
        </Tag>
        {actions(refreshTarget)}
      </div>
    </div>
    {statusError && <RemoteReadState compact label="连接状态" loading={false} error={statusError}
      onRetry={busy ? undefined : () => { void loadStatus().catch(() => {}); }} />}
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
