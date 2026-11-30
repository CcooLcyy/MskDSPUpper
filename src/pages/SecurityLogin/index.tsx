import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Segmented, Select, Space } from 'antd';
import { CloudOutlined, ReloadOutlined, UsbOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import type { VerticalSecurityAccessMode } from '../../adapters';
import { getAppMode, subscribeAppMode } from '../../offline/mode';
import SecurityLogin from '../SecurityAccess/SecurityLogin';
import { getRetainedLogin } from '../SecurityAccess/login-session';
import '../SecurityAccess/index.css';
import './index.css';

interface PlatformDevice {
  device_id: string;
  display_name: string;
  online: boolean;
  allow_ssh: boolean;
  services: string[];
}

interface PlatformDeviceList {
  platform_generation: number;
  devices: PlatformDevice[];
}

export default function SecurityLoginPage() {
  const [mode, setMode] = useState<VerticalSecurityAccessMode>(() => getRetainedLogin()?.mode ?? 'direct');
  const [deviceList, setDeviceList] = useState<PlatformDeviceList | null>(null);
  const [selection, setSelection] = useState<{ value: string; deviceId: string }>();
  const [retainedDeviceId] = useState(() => getRetainedLogin()?.device_id ?? undefined);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [locked, setLocked] = useState(() => Boolean(getRetainedLogin()));
  const [authenticated, setAuthenticated] = useState(false);
  const mountedRef = useRef(false);
  const deviceGenerationRef = useRef(0);
  const desktop = '__TAURI_INTERNALS__' in window;
  const appMode = useSyncExternalStore(subscribeAppMode, getAppMode);
  const platformAvailable = desktop && appMode === 'online';
  const refreshingDevices = platformAvailable && (loadingDevices || (!deviceList && !deviceError));
  const deviceOptions = deviceList?.devices.map(device => ({
    value: `${deviceList.platform_generation}:${device.device_id}`,
    label: `${device.display_name || device.device_id} · 在线`,
    deviceId: device.device_id,
    displayName: device.display_name,
    platformGeneration: deviceList.platform_generation,
  }));
  const selectedOption = deviceOptions?.find(option => option.value === selection?.value);
  const selectedValue = selectedOption?.value;
  const platformGeneration = platformAvailable && !refreshingDevices ? selectedOption?.platformGeneration : undefined;
  const deviceId = mode === 'remote' ? selection?.deviceId ?? retainedDeviceId : undefined;

  const loadDevices = useCallback(async () => {
    if (!platformAvailable) return;
    const generation = ++deviceGenerationRef.current;
    setLoadingDevices(true);
    try {
      const list = await invoke<PlatformDeviceList>('list_vertical_security_login_devices');
      if (!mountedRef.current || generation !== deviceGenerationRef.current) return;
      setDeviceList({ ...list, devices: list.devices.filter(device => device.online && device.allow_ssh && device.services?.includes('vertical-security')) });
      setDeviceError(null);
    } catch {
      if (mountedRef.current && generation === deviceGenerationRef.current) {
        setDeviceList(null);
        setDeviceError('读取平台设备失败，请稍后刷新。');
      }
    } finally {
      if (mountedRef.current && generation === deviceGenerationRef.current) setLoadingDevices(false);
    }
  }, [platformAvailable]);

  useEffect(() => {
    mountedRef.current = true;
    if (mode === 'remote' && platformAvailable) {
      void loadDevices();
    } else {
      setDeviceList(null);
      setLoadingDevices(false);
      setDeviceError(null);
    }
    return () => { mountedRef.current = false; deviceGenerationRef.current += 1; };
  }, [loadDevices, mode, platformAvailable]);

  useEffect(() => {
    if (selection && platformAvailable && !refreshingDevices && !selectedValue && !locked && !getRetainedLogin()) setSelection(undefined);
  }, [selection, platformAvailable, refreshingDevices, selectedValue, locked]);

  const selectDevice = (value: string) => {
    const option = deviceOptions?.find(item => item.value === value);
    if (option && platformAvailable && !locked && !refreshingDevices) setSelection({ value: option.value, deviceId: option.deviceId });
  };

  return <div className={`security-access-page security-login-page${authenticated ? ' is-authenticated' : ''}`}>
    <div className="security-login-frame">
    <header className="security-workbench-heading"><h1>{authenticated ? '纵密工作台' : '纵密登录'}</h1>{!authenticated && <p>纵密账号和会话独立管理，不复用平台、上位机或 SSH 身份。</p>}</header>
    <SecurityLogin key={mode === 'remote' ? `remote:${selection?.value ?? deviceId ?? ''}` : 'direct'} mode={mode} deviceId={deviceId} deviceLabel={selectedOption?.displayName || selectedOption?.deviceId} platformGeneration={platformGeneration} accessBusy={false} onLockChange={setLocked} onAuthenticatedChange={setAuthenticated} modeControls={!authenticated && <>
      <Segmented aria-label="纵密登录连接方式" value={mode} disabled={locked} onChange={value => setMode(value as VerticalSecurityAccessMode)} options={[{ value: 'direct', label: '直连', icon: <UsbOutlined /> }, { value: 'remote', label: '平台远程', icon: <CloudOutlined /> }]} />
      {mode === 'remote' && <>
        <Space.Compact className="security-access-device-picker">
          <Select id="security-login-device" aria-label="目标 DSP" value={selectedValue ?? null}
            disabled={locked || !platformAvailable || refreshingDevices} loading={refreshingDevices}
            placeholder="选择平台设备" onChange={selectDevice} options={deviceOptions} />
          <Button aria-label="刷新平台设备" icon={<ReloadOutlined />} disabled={locked || !platformAvailable} loading={refreshingDevices} onClick={() => void loadDevices()} />
        </Space.Compact>
        {!desktop && <Alert type="info" title="平台远程登录需要桌面版上位机" />}
        {desktop && !platformAvailable && <Alert type="info" title="离线工作区无法使用平台远程登录" />}
        {platformAvailable && !refreshingDevices && (deviceError
          ? <Alert type="warning" showIcon title={deviceError} />
          : deviceOptions?.length === 0 && <Alert type="info" showIcon title="暂无可用于远程纵密登录的 DSP" description="远程登录需要设备在线、具备 SSH 维护权限并开放纵密管理服务。" />)}
      </>}
    </>} />
    {!authenticated && mode === 'direct' && <p className="security-login-hint">首次使用可在访问通路页配置维护通路，随后一键登录纵密装置。</p>}
    </div>
  </div>;
}
