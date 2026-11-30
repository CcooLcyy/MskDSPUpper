import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert, Badge, Button, Card, Segmented, Select, Tag, Typography, message } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { useNavigate } from 'react-router-dom';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { changeModuleOpsConnection } from '../../utils/module-ops-connection';

interface Device {
  device_id: string;
  display_name: string;
  online: boolean;
  allow_grpc: boolean;
  allow_ssh: boolean;
  services: string[];
}
interface ConnectionStatus { remote: boolean; device_id: string | null; active: boolean }

export default function RemoteAccessPanel({ directAddress, onModeChange, onConnected, onConnectionIntent, directControls, actions }: {
  directAddress: string; onModeChange: (remote: boolean) => void; onConnected: () => Promise<void>;
  onConnectionIntent?: () => void;
  directControls?: ReactNode; actions?: ReactNode;
}) {
  const navigate = useNavigate();
  const { snapshot } = usePlatformAuth();
  const [connectionView, setConnectionView] = useState<'direct' | 'remote' | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceError, setDeviceError] = useState('');
  const [selected, setSelected] = useState<string>();
  const [status, setStatus] = useState<ConnectionStatus>({ remote: false, device_id: null, active: false });
  const [busy, setBusy] = useState(false);
  const [messages, contextHolder] = message.useMessage();
  const statusGeneration = useRef(0);
  const deviceGeneration = useRef(0);
  const mounted = useRef(false);
  const desktop = isPlatformDesktop();
  const platformAuthenticated = snapshot.phase === 'authenticated';
  const device = devices.find(d => d.device_id === selected);
  const connectedDevice = devices.find(d => d.device_id === status.device_id);
  const deviceOnline = status.active && connectedDevice?.online === true;
  const remoteStatusValid = status.active && connectedDevice?.online !== false;
  const showRemote = (connectionView ?? (status.remote ? 'remote' : 'direct')) === 'remote';

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadStatus = useCallback(async () => {
    if (!desktop) return;
    const generation = ++statusGeneration.current;
    const current = await invoke<ConnectionStatus>('remote_connection_status');
    if (!mounted.current || generation !== statusGeneration.current) return;
    setStatus(current);
    onModeChange(current.remote);
    if (current.device_id) setSelected(value => value ?? current.device_id ?? undefined);
  }, [desktop, onModeChange]);

  useEffect(() => {
    void loadStatus().catch(() => {});
    const timer = window.setInterval(() => { void loadStatus().catch(() => {}); }, 10000);
    return () => { statusGeneration.current += 1; window.clearInterval(timer); };
  }, [loadStatus]);

  const loadDevices = useCallback(async () => {
    if (!desktop || !platformAuthenticated) return;
    const generation = ++deviceGeneration.current;
    try {
      const list = await invoke<Device[]>('remote_list_devices');
      if (!mounted.current || generation !== deviceGeneration.current) return;
      setDevices(list);
      setDeviceError('');
    } catch (error) {
      if (!mounted.current || generation !== deviceGeneration.current) return;
      setDevices([]);
      setDeviceError(`读取平台设备失败：${error}`);
    }
  }, [desktop, platformAuthenticated]);

  useEffect(() => {
    if (!showRemote || !platformAuthenticated) return;
    void loadDevices();
    const timer = window.setInterval(() => { void loadDevices(); }, 10000);
    return () => { deviceGeneration.current += 1; window.clearInterval(timer); };
  }, [loadDevices, platformAuthenticated, showRemote]);

  async function connectDevice() {
    if (!selected) return;
    onConnectionIntent?.();
    setBusy(true);
    try {
      await changeModuleOpsConnection(() => invoke('remote_select_device', { deviceId: selected }));
      await loadStatus();
      if (!mounted.current) return;
      messages.success(`已选择远程设备：${device?.display_name ?? selected}`);
    } catch (error) {
      if (mounted.current) messages.error(`远程连接失败：${error}`);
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
      if (mounted.current) messages.error(`切换直连失败：${error}`);
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (mounted.current) await onConnected();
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
            <Select className="module-ops-device-select" aria-label="平台远程设备" placeholder="选择授权设备" value={selected} disabled={busy}
              onChange={value => { onConnectionIntent?.(); setSelected(value); }}
              options={devices.map(d => ({
                value: d.device_id,
                title: `${d.display_name || d.device_id} · ${d.online ? '在线' : '离线'}`,
                label: <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <Badge status={d.online ? 'success' : 'error'} aria-label={d.online ? '在线' : '离线'} style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.display_name || d.device_id}</span>
                </span>,
              }))} />
            <Button disabled={busy} onClick={() => void loadDevices()}>刷新设备</Button>
            <Button type="primary" loading={busy} disabled={!device?.online} onClick={() => void connectDevice()}>连接所选设备</Button>
            {status.remote && status.device_id === selected && deviceOnline && connectedDevice?.allow_ssh && connectedDevice.services.includes('ssh') &&
              <Button disabled={busy} onClick={() => navigate({ pathname: '/remote-ops', search: new URLSearchParams({ device: connectedDevice.device_id }).toString() })}>SSH 终端</Button>}
          </>}
      </div>
      <div className="module-ops-connection-actions">
        <Tag color={status.remote ? (remoteStatusValid ? 'blue' : 'red') : 'default'}>
          {status.remote ? `当前：${status.device_id}${remoteStatusValid ? '' : '（离线或连接失效）'}` : '当前：直连'}
        </Tag>
        {actions}
      </div>
    </div>
    {showRemote && platformAuthenticated && deviceError && <Alert type="warning" showIcon title={deviceError} style={{ marginTop: 8 }} />}
    {status.remote && <Typography.Paragraph type="secondary" style={{ marginBottom: 0, marginTop: 8 }}>管理与模块操作通过平台隧道发送到所选设备。断线后需重新连接。</Typography.Paragraph>}
  </Card>;
}
