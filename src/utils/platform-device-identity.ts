/** 连接、授权始终按 device_id，铭牌编号只用于显示和查找。 */
export interface PlatformDeviceIdentity {
  device_id: string;
  display_name: string;
  device_sn: string;
}

export interface PlatformDevice extends PlatformDeviceIdentity {
  online: boolean;
  via_relay?: boolean;
  allow_grpc: boolean;
  allow_ssh: boolean;
}

export function remoteAccessSource(device: Pick<PlatformDevice, 'online' | 'via_relay'>): string {
  if (!device.online) return '离线';
  return device.via_relay ? '上位机中继' : '远程模块';
}

export function deviceNumberLabel(device: PlatformDeviceIdentity): string {
  return device.device_sn?.trim() || '编号待补录';
}

export function platformDeviceLabel(device: PlatformDeviceIdentity): string {
  return `${device.display_name.trim() || device.device_id} · ${deviceNumberLabel(device)}`;
}

export function matchesPlatformDevice(device: PlatformDeviceIdentity, search: string): boolean {
  const query = search.trim().toLowerCase();
  return [device.display_name, device.device_sn, device.device_id].some(value => value?.toLowerCase().includes(query));
}

/** 与后端相同，仅允许已登记的 HTTPS 入口代表固定的现场平台。 */
export function sameDevicePlatform(endpoint: string | undefined, target: string): boolean {
  const origin = endpoint?.replace(/\/$/, '');
  return Boolean(target) && (origin === `http://${target}`
    || (target === '60.208.15.90:50000'
      && (origin === 'https://60.208.15.90' || origin === 'https://60.208.15.90:443')));
}
