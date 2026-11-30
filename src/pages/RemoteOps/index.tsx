import { useEffect, useState } from 'react';
import { Alert, Button, Card, Input, InputNumber, Segmented, Select } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { useSearchParams } from 'react-router-dom';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { sshUiError } from '../../utils/remote-ssh-ui-error';
import SshWorkspace from './SshWorkspace';
import type { SshTarget } from './SshWorkspace';
import './index.css';

interface PlatformDevice {
  device_id: string;
  display_name: string;
  online: boolean;
  allow_ssh: boolean;
  services: string[];
}

type Mode = SshTarget['mode'];

function RemoteOpsView({ platformAvailable, initialDevice }: { platformAvailable: boolean; initialDevice: string | null }) {
  const [mode, setMode] = useState<Mode>(initialDevice ? 'remote' : 'direct');
  const [host, setHost] = useState('11.22.33.1');
  const [port, setPort] = useState<number | null>(10022);
  const [deviceId, setDeviceId] = useState(initialDevice ?? undefined);
  const [devices, setDevices] = useState<PlatformDevice[]>([]);
  const [deviceError, setDeviceError] = useState('');
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const selectedDevice = devices.find(device => device.device_id === deviceId);

  useEffect(() => {
    if (mode !== 'remote' || !platformAvailable) return;
    let active = true;
    let pending = false;

    async function loadDevices() {
      if (pending) return;
      pending = true;
      setLoadingDevices(true);
      try {
        const list = await invoke<PlatformDevice[]>('remote_list_devices');
        if (!active) return;
        const available = list.filter(device => device.online && device.allow_ssh && device.services.includes('ssh'));
        setDevices(available);
        setDeviceId(previous => available.some(device => device.device_id === previous) ? previous : undefined);
        setDeviceError('');
      } catch (error) {
        if (!active) return;
        setDeviceError(`读取平台设备失败：${sshUiError(error)}`);
      } finally {
        if (active) setLoadingDevices(false);
        pending = false;
      }
    }

    queueMicrotask(() => { if (active) void loadDevices(); });
    const timer = window.setInterval(() => { void loadDevices(); }, 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [mode, platformAvailable, refreshVersion]);

  const directTarget = host.trim() && port !== null && Number.isInteger(port) && port >= 1 && port <= 65535
    ? { mode: 'direct' as const, host: host.trim(), port }
    : null;
  const target: SshTarget | null = mode === 'direct' ? directTarget : selectedDevice
    ? { mode: 'remote', device_id: selectedDevice.device_id }
    : null;
  const targetKey = mode === 'direct' ? JSON.stringify([mode, host.trim(), port])
    : JSON.stringify([mode, deviceId, Boolean(target)]);

  function changeMode(value: Mode) {
    setMode(value);
    setDevices([]);
    setDeviceError('');
    setLoadingDevices(false);
  }

  return <div className="remote-ops-page">
    <Card size="small">
      <div className="remote-ops-controls">
        <Segmented<Mode> aria-label="连接方式" value={mode}
          options={[{ value: 'direct', label: '直连' }, { value: 'remote', label: '平台远程' }]}
          onChange={changeMode} />
        {mode === 'direct' ? <>
          <Input aria-label="设备地址" placeholder="设备地址" value={host} onChange={event => setHost(event.target.value)} className="remote-ops-host" />
          <InputNumber<number> aria-label="SSH 端口" placeholder="SSH 端口" min={1} max={65535} precision={0} value={port} onChange={setPort} className="remote-ops-port" />
        </> : <>
          <Select<string> aria-label="平台远程设备" placeholder="选择在线且授权 SSH 的设备" value={deviceId}
            loading={loadingDevices && platformAvailable} disabled={!platformAvailable}
            className="remote-ops-device" notFoundContent="暂无可用设备"
            onChange={setDeviceId}
            options={devices.map(device => ({
              value: device.device_id,
              label: device.display_name && device.display_name !== device.device_id
                ? `${device.display_name}（${device.device_id}）` : device.device_id,
            }))} />
          <Button icon={<ReloadOutlined />} disabled={!platformAvailable || loadingDevices}
            onClick={() => setRefreshVersion(value => value + 1)}>刷新设备</Button>
        </>}
      </div>
      {mode === 'remote' && !platformAvailable && <Alert className="remote-ops-alert" type="warning" showIcon title="平台暂不可用，可继续直连" />}
      {mode === 'remote' && platformAvailable && deviceError && <Alert className="remote-ops-alert" type="warning" showIcon title={deviceError} />}
    </Card>
    <SshWorkspace key={targetKey} target={target} canOpen={mode === 'direct' || platformAvailable} />
  </div>;
}

export default function RemoteOps() {
  const { snapshot } = usePlatformAuth();
  const [params] = useSearchParams();
  const initialDevice = params.get('device');

  if (!isPlatformDesktop() || snapshot.phase !== 'authenticated') return null;

  return <RemoteOpsView key={initialDevice ?? ''} initialDevice={initialDevice}
    platformAvailable={snapshot.status?.connection_state === 'online'} />;
}
