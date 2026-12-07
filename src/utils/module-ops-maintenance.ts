import { invoke } from '@tauri-apps/api/core';
import type {
  LowerUpdateRemoteTarget,
  LowerUpdateSshAuth,
  VerticalSecurityNetworkAddresses,
  VerticalSecurityStatusRequest,
} from '../adapters/types';

export type ModuleOpsMaintenanceTarget =
  | { mode: 'direct'; manager_addr: string }
  | ({ mode: 'remote' } & LowerUpdateRemoteTarget);

export type ModuleOpsMaintenanceState = {
  target: ModuleOpsMaintenanceTarget;
  platform_default_ssh_account?: string;
  uses_packaged_default_ssh?: boolean;
  suggested_ssh_account?: string;
  profile: {
    ssh_account: string;
    auth_method: LowerUpdateSshAuth['method'];
    reuse_ssh_password_for_sudo: boolean;
  } | null;
};

export function getModuleOpsMaintenance(): Promise<ModuleOpsMaintenanceState> {
  return invoke('get_module_ops_maintenance');
}

export function resolveModuleOpsMaintenance(
  target: ModuleOpsMaintenanceTarget,
): Promise<VerticalSecurityStatusRequest> {
  return invoke('resolve_module_ops_maintenance', { target });
}

export function readModuleOpsVerticalSecurityNetwork(
  target: ModuleOpsMaintenanceTarget,
  expectedConnectionRevision: number,
): Promise<
  | { state: 'configured'; addresses: VerticalSecurityNetworkAddresses; fingerprint: string }
  | { state: 'missing' }
  | { state: 'incomplete'; missing_file: 'service' | 'script' }
> {
  return invoke('read_module_ops_vertical_security_network', { target, expectedConnectionRevision });
}

export function saveModuleOpsMaintenance(request: {
  target: ModuleOpsMaintenanceTarget;
  sshAccount: string;
  auth: LowerUpdateSshAuth;
  sudoPassword: string;
  reuseSshPasswordForSudo: boolean;
  useDefaultSshPassword?: boolean;
}): Promise<void> {
  return invoke('save_module_ops_maintenance', request);
}

export function clearModuleOpsMaintenance(target: ModuleOpsMaintenanceTarget): Promise<void> {
  return invoke('clear_module_ops_maintenance', { target });
}
