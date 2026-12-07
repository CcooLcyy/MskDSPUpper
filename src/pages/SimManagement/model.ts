import { isValidIpv4Address } from '../../utils/network.ts';

export interface DirectCellularTarget {
  manager_addr: string;
  revision: string;
}

export interface CellularConfigValues {
  enabled: boolean;
  apn: string;
  probe_address: string;
  probe_port: number;
}

export interface CellularConfig extends CellularConfigValues {
  revision: string;
}

export interface CellularDraft {
  values: CellularConfigValues;
  baseRevision: string;
}

export interface CellularSaveRequest {
  config: CellularConfigValues;
  expected_revision: string;
}

export function createCellularDraft(
  config: CellularConfig,
  previous: CellularDraft | undefined,
  values: CellularConfigValues,
): CellularDraft {
  return { values, baseRevision: previous?.baseRevision ?? config.revision };
}

export function matchesCellularConfig(config: CellularConfig, values: CellularConfigValues): boolean {
  return config.enabled === values.enabled && config.apn === values.apn.trim()
    && config.probe_address === values.probe_address.trim() && config.probe_port === values.probe_port;
}

export function prepareCellularSave(
  config: CellularConfig,
  draft: CellularDraft,
): { request: CellularSaveRequest } | { error: string } {
  if (draft.baseRevision !== config.revision) return { error: '配置已变化，请核对设备配置后保留或放弃草稿' };

  const values = { ...draft.values, apn: draft.values.apn.trim(), probe_address: draft.values.probe_address.trim() };
  if (values.enabled && !values.apn) return { error: '启用拨号前请输入 APN' };
  if (values.apn && !/^[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,97}[a-zA-Z0-9])?$/.test(values.apn)) {
    return { error: 'APN 最长 99 个字符，须以英文字母或数字开头和结尾，可包含点、连字符和下划线' };
  }
  if (!values.probe_address && values.probe_port !== 0) return { error: '请同时填写探测 IPv4 地址和 TCP 端口' };
  if (values.probe_address) {
    const firstOctet = Number(values.probe_address.split('.')[0]);
    if (!isValidIpv4Address(values.probe_address) || firstOctet === 0 || firstOctet === 127 || firstOctet >= 224) {
      return { error: '请输入现场授权的单播 IPv4 探测地址' };
    }
    if (!Number.isInteger(values.probe_port) || values.probe_port < 1 || values.probe_port > 65535) {
      return { error: '探测 TCP 端口须为 1–65535 的整数' };
    }
  }

  return { request: { config: values, expected_revision: draft.baseRevision } };
}

export function isCurrentCellularResult(
  issued: DirectCellularTarget,
  current: DirectCellularTarget | null,
  issuedOperation: number,
  currentOperation: number,
): boolean {
  return current !== null && issuedOperation === currentOperation
    && issued.manager_addr === current.manager_addr && issued.revision === current.revision;
}
