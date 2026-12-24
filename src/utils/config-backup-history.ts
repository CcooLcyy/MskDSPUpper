import type { PlatformDeviceIdentity } from './platform-device-identity';
import type { CaptureStatus } from './config-restore-scope';

export interface BackupVersion extends PlatformDeviceIdentity, CaptureStatus {
  snapshot_id: string;
  byte_count: number;
  section_count: number;
  created_at_ms: number;
  via: 'direct' | 'relay';
  retired: boolean;
}

export function viaLabel(via: BackupVersion['via']) {
  return via === 'direct' ? '下位机直传' : '上位机代传';
}

export const backupPageSize = 20;

interface DevicePage {
  kind: 'devices';
  query: { exclude_device_id: string; search: string; offset: number };
}

interface VersionPage {
  kind: 'versions';
  query: { device_id: string; search: string; offset: number };
  back?: DevicePage;
}

export type BackupPage = DevicePage | VersionPage;

export function backupDevices(targetId = '', search = ''): DevicePage {
  return { kind: 'devices', query: { exclude_device_id: targetId, search: search.trim(), offset: 0 } };
}

// 换机保留设备页以便返回，来源搜索条件和页码不能带入单机版本查询。
export function backupVersions(deviceId: string, back?: DevicePage): VersionPage {
  return { kind: 'versions', query: { device_id: deviceId, search: '', offset: 0 }, back };
}

export function turnBackupPage(page: BackupPage, direction: -1 | 1): BackupPage {
  const offset = Math.max(0, page.query.offset + direction * backupPageSize);
  const next = { ...page };
  next.query = { ...page.query, offset };
  return next;
}
