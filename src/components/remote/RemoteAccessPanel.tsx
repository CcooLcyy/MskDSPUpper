import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Badge, Button, Card, Segmented, Select, Tag, Typography, message } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { changeModuleOpsConnection } from '../../utils/module-ops-connection';
import { deviceNumberLabel, matchesPlatformDevice, platformDeviceLabel, remoteAccessSource } from '../../utils/platform-device-identity';
import RemoteReadState from '../RemoteReadState';
import { usePlatformDevices } from './usePlatformDevices';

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
  const list = usePlatformDevices(showRemote || status.remote);
  const { session } = list;
  const currentSession = useRef(session);
  useLayoutEffect(() => { currentSession.current = session; }, [session]);
  const devices = list.data ?? [];
  const selected = selection?.session === session ? selection.id : undefined;
  const device = devices.find(d => d.device_id === selected);
  const sameSession = status.session === session && status.active && status.endpoint === snapshot.settings?.grpc_endpoint;
  const connectedDevice = sameSession ? devices.find(d => d.device_id === status.device_id) : undefined;
  const remoteStatusValid = sameSession && (!list.data || Boolean(connectedDevice?.online));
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
    void loadStatus().catch(() => {});
    const timer = window.setInterval(() => { void loadStatus().catch(() => {}); }, 10000);
    return () => { statusGeneration.current += 1; window.clearInterval(timer); };
  }, [loadStatus]);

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
            <Select<string> className="module-ops-device-select" aria-label="平台远程设备" placeholder="搜索名称、铭牌编号或设备 ID" value={device?.device_id} disabled={busy || !list.data || Boolean(list.error)} loading={list.loading}
              showSearch={{ filterOption: (input, option) => Boolean(option && matchesPlatformDevice(option.device, input)) }}
              notFoundContent={list.error ? '设备列表读取失败' : list.loading ? '正在读取设备' : devices.length ? '未找到匹配设备' : '暂无授权设备'}
              onChange={id => { onConnectionIntent?.(); setSelection({ session, id }); }}
              options={devices.map(d => ({
                device: d,
                value: d.device_id,
                title: `${platformDeviceLabel(d)} · ID：${d.device_id} · ${remoteAccessSource(d)}`,
                label: <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <Badge status={d.online ? 'success' : 'error'} aria-label={d.online ? '在线' : '离线'} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.display_name.trim() || d.device_id}</span>
                  <span style={{ flexShrink: 0 }}>{deviceNumberLabel(d)}</span>
                  <span style={{ flexShrink: 0, fontSize: 12 }}>{remoteAccessSource(d)}</span>
                </span>,
              }))} />
            <Button disabled={busy} loading={list.loading} onClick={list.retry}>刷新设备</Button>
            <Button type="primary" loading={busy} disabled={!device?.online || listUncertain} onClick={() => void connectDevice()}>连接所选设备</Button>
          </>}
      </div>
      <div className="module-ops-connection-actions">
        <Tag title={sameSession && status.device_id ? `设备 ID：${status.device_id}` : undefined}
          color={statusError || (status.remote && list.error) ? 'warning' : status.remote ? (remoteStatusValid ? 'blue' : 'red') : 'default'}>
          {statusError ? '连接状态未知' : !hasStatus || (desktop && status.session !== session) ? '正在确认连接方式' : status.remote
            ? `当前：${currentLabel}${list.error ? '（设备状态未知）' : !remoteStatusValid ? '（离线或连接失效）'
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
    {showRemote && list.data && !list.error && !list.loading && devices.length === 0 && (
      <Alert type="info" showIcon title="当前账号暂无授权设备" />
    )}
    {status.remote && <Typography.Paragraph type="secondary" style={{ marginBottom: 0, marginTop: 8 }}>模块通过平台隧道访问。读取断流会自动重连一次，设备离线或授权失效时请重新连接。</Typography.Paragraph>}
  </Card>;
}
