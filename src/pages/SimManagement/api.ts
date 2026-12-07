import { invoke } from '@tauri-apps/api/core';
import type { CellularConfig, CellularSaveRequest, DirectCellularTarget } from './model';

export type CellularTarget = { mode: 'direct'; target: DirectCellularTarget } | { mode: 'remote' };

export interface CellularStatus {
  phase: number;
  requested_mode: number;
  serving_mode: number;
  operator_name: string;
  modem_present: boolean;
  sim_ready: boolean;
  registered: boolean;
  interface_name: string;
  ipv4: string;
  effective_apn: string;
  attempt: number;
  detail: string;
  last_error: string;
  last_error_code: string;
  last_error_phase: number;
  last_error_unix_ms: number;
  peer_status: number;
  config_revision: string;
  rssi_dbm: number | null;
  fallback_reason: string;
}

export interface CellularError {
  code: string;
  message: string;
}

type CellularResult<T> = { Ok: T } | { Err: CellularError };

export interface CellularRead {
  config: CellularResult<CellularConfig>;
  status: CellularResult<CellularStatus>;
}

export const getCellularTarget = () => invoke<CellularTarget>('get_cellular_target');
export const readCellularDialer = (target: DirectCellularTarget) =>
  invoke<CellularRead>('read_cellular_dialer', { target });
export const saveCellularDialer = (target: DirectCellularTarget, request: CellularSaveRequest) =>
  invoke<CellularConfig>('save_cellular_dialer', { target, request });

export function asCellularError(error: unknown): CellularError {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
    return { code: 'code' in error && typeof error.code === 'string' ? error.code : 'request_failed', message: error.message };
  }
  return { code: 'request_failed', message: String(error) };
}
