import type { LowerUpdateRemoteTarget, PointPageQuery, PointWriteGuard } from './types';
import type { ModbusPointTableSaveOptions, ModbusTemplateContext, ModbusTemplateApplyResult } from './types';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { open, save } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import { relaunch } from '@tauri-apps/plugin-process';
import { changeModuleOpsConnection } from '../utils/module-ops-connection.ts';
import type { DeviceAlarm, DeviceAlarmPage, DeviceAlarmQuery } from './alarms';
import type {
  AgcControlProfile,
  AgcGroupConfig,
  AgcGroupInfo,
  AgcTuningConfig,
  AgcTuningStatus,
  AgvcSetpointInput,
  AgvcSetpointResult,
  AppUpdateDownloadEvent,
  AppUpdateInfo,
  AppSettingsMap,
  AvcGroupConfig,
  AvcGroupInfo,
  AvcLocalVoltagePolicy,
  AvcLocalVoltagePolicyInfo,
  DcConnTags,
  DcConnectionInfo,
  DcPointUpdate,
  DcSourcePointUpdate,
  LinkChanges,
  VisiblePointsResult,
  DcRoute,
  DataBusThroughputSnapshot,
  Dlt645Block,
  Dlt645LinkConfig,
  Dlt645LinkInfo,
  Dlt645MqttConfig,
  Dlt645MqttConfigStatus,
  Dlt645Point,
  Dlt645PointTable,
  Dlt645UpdateConfigResponse,
  FullConfigExportSnapshot,
  Iec104LinkConfig,
  Iec104LinkInfo,
  Iec104Point,
  Iec104PointTable,
  Iec104SimulationSnapshot,
  Iec104SimulationPeriodicStatus,
  Iec104ManualSimulationPoint,
  Iec104SimulationGenerateOptions,
  Iec104SoeQuery,
  Iec104SoePage,
  Iec61850IedConfig,
  Iec61850IedInfo,
  Iec61850ImportResult,
  Iec61850ModelSummary,
  Iec61850PointMapping,
  Iec61850PointMappings,
  Iec61850RuntimeStatistics,
  LowerUpdateChannel,
  LowerUpdatePlatform,
  LowerUpdateCachedPackage,
  LowerUpdateDownloadProgress,
  LowerUpdateDownloadResult,
  LowerUpdateTaskSubmitRequest,
  LowerUpdateTaskQueryRequest,
  LowerUpdateTaskCloseRequest,
  LowerUpdateTaskStatus,
  LowerUpdateInstallRequest,
  LowerUpdateInstallResult,
  LowerUpdatePackageCleanupResult,
  LowerUpdateManifest,
  LowerUpdateRuntimeInfo,
  LowerUpdateRuntimeInfoRequest,
  LowerUpdateArchitecture,
  LowerUpdateReconnectRequest,
  LowerUpdateUploadProgress,
  LowerUpdateUploadRequest,
  LowerUpdateUploadResult,
  VerticalSecurityAccessCapabilities,
  VerticalSecurityAccessRequest,
  VerticalSecurityAccessResult,
  VerticalSecurityLoginCapabilities,
  VerticalSecurityLoginLock,
  VerticalSecurityCertificateProfile,
  VerticalSecurityBuiltinCertificateMode,
  VerticalSecurityCertificateRequest,
  VerticalSecurityAccessPathRequest,
  VerticalSecurityAccessPathResult,
  VerticalSecurityLoginRequest,
  VerticalSecurityOneClickLoginRequest,
  VerticalSecurityManualLoginRequest,
  VerticalSecurityCredentialRequest,
  VerticalSecurityCredentialResetRequest,
  VerticalSecurityCredentialStatus,
  VerticalSecurityLoginResult,
  VerticalSecurityActivationFileKind,
  VerticalSecurityActivationExportRequest,
  VerticalSecurityPasswordChangeRequest,
  VerticalSecurityPasswordChangeResult,
  VerticalSecurityAdminRequest,
  VerticalSecurityAdminResult,
  VerticalSecurityWindow,
  VerticalSecurityOperatorRequest,
  VerticalSecurityOperatorResult,
  VerticalSecurityCertificateFile,
  VerticalSecurityDeployRequest,
  VerticalSecurityDeployResult,
  VerticalSecurityStatusRequest,
  VerticalSecurityStatusResult,
  VerticalSecurityNetworkRequest,
  VerticalSecurityNetworkSnapshot,
  ModbusLinkConfig,
  ModbusLinkInfo,
  ModbusMqttConfig,
  ModbusMqttConfigStatus,
  ModbusPoint,
  ModbusPointTable,
  ModbusRtuWriteInput,
  ModbusRtuWriteResult,
  ModbusUpdateConfigResponse,
  WorkspaceSummary,
  ModbusTcpLinkConfig,
  ModbusTcpLinkInfo,
  ModuleInfo,
  ModuleRunningInfo,
  RuntimeDirectoryKind,
  RuntimePaths,
  CacheClearResult,
  CalcGroupConfig,
  CalcGroupInfo,
  ControlOrchestratorWorkflowConfig,
  ControlOrchestratorExecuteRequest,
  ControlOrchestratorExecuteResponse,
} from './types';
import type { LowerUpdateConnectionSettings, LowerUpdateCredentials, RemoteLowerUpdateCredentials } from '../utils/lower-update-connection';
import type { LowerUpdateSshAuth } from './types';

const APP_UPDATE_DOWNLOAD_PROGRESS_EVENT = 'app-update-download-progress';
const LOWER_UPDATE_DOWNLOAD_PROGRESS_EVENT = 'lower-update-download-progress';
const LOWER_UPDATE_UPLOAD_PROGRESS_EVENT = 'lower-update-upload-progress';

type AppUpdateProgressPayload = AppUpdateDownloadEvent & { task_id: string };

async function disposePendingAppUpdate(): Promise<void> {
  await invoke<void>('dispose_app_update');
}

async function downloadAppUpdate(
  onEvent?: (event: AppUpdateDownloadEvent) => void,
): Promise<AppUpdateInfo> {
  const taskId = crypto.randomUUID();
  const unlisten = onEvent
    ? await listen<AppUpdateProgressPayload>(APP_UPDATE_DOWNLOAD_PROGRESS_EVENT, (event) => {
        if (event.payload.task_id === taskId) onEvent(event.payload);
      })
    : null;
  try {
    // 下载身份、断点文件和可安装状态统一由 Rust 管理。
    return await invoke<AppUpdateInfo>('download_app_update', { taskId });
  } finally {
    unlisten?.();
  }
}

async function installAppUpdate(): Promise<AppUpdateInfo> {
  return invoke<AppUpdateInfo>('install_app_update');
}

async function downloadAndInstallAppUpdate(
  onEvent?: (event: AppUpdateDownloadEvent) => void,
): Promise<AppUpdateInfo> {
  await downloadAppUpdate(onEvent);
  return installAppUpdate();
}

export const api = {
  loadAppSettings: () => invoke<AppSettingsMap>('load_app_settings'),
  migrateLegacyAppSettings: (legacy: AppSettingsMap) =>
    invoke<AppSettingsMap>('migrate_legacy_app_settings', { legacy }),
  saveAppSetting: (key: string, value: unknown) =>
    invoke<void>('save_app_setting', { key, value }),
  getRuntimePaths: () => invoke<RuntimePaths>('get_runtime_paths'),
  openRuntimeDirectory: (kind: RuntimeDirectoryKind) =>
    invoke<void>('open_runtime_directory', { kind }),
  clearLowerUpdateCache: () => invoke<CacheClearResult>('clear_lower_update_cache'),
  listCachedLowerUpdates: (channel?: LowerUpdateChannel, platform: LowerUpdatePlatform = 'linux-arm64') =>
    invoke<LowerUpdateCachedPackage[]>('list_cached_lower_updates', { channel: channel ?? null, platform }),
  importLocalLowerUpdate: async (): Promise<LowerUpdateCachedPackage | null> => {
    const packagePath = await open({ title: '选择下位机自解压安装包（mskdsp-版本）', multiple: false, directory: false });
    if (!packagePath) return null;
    return invoke<LowerUpdateCachedPackage>('import_local_lower_update', { packagePath });
  },

  setManagerAddr: async (addr: string, forceReconnect = false, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (!forceReconnect) {
      const status = await invoke<{ remote: boolean; manager_addr: string }>('remote_connection_status');
      signal?.throwIfAborted();
      // 页面恢复已生效的地址时无需通知会话和草稿失效。
      if (status.remote) return;
      const address = addr.match(/^([^:]+):\s*(\+?\d+)\s*$/);
      if (address && status.manager_addr === `${address[1].trim()}:${Number(address[2])}`) return;
    }
    await changeModuleOpsConnection(() => invoke<void>('set_manager_addr', { addr, forceReconnect }));
  },
  getModuleInfo: () => invoke<ModuleInfo[]>('get_module_info'),
  getRunningModuleInfo: () => invoke<ModuleRunningInfo[]>('get_running_module_info'),
  startModule: (moduleInfo: ModuleInfo, expectedGeneration?: string) =>
    invoke<void>('start_module', { moduleInfo, expectedGeneration }),
  stopModule: (moduleInfo: ModuleInfo, expectedGeneration?: string) =>
    invoke<void>('stop_module', { moduleInfo, expectedGeneration }),

  getAppVersion: () => getVersion(),
  checkAppUpdate: () => invoke<AppUpdateInfo | null>('check_app_update'),
  downloadAppUpdate,
  installAppUpdate,
  // 保留旧适配器接口，供外部集成在升级期间平滑迁移。
  downloadAndInstallAppUpdate,
  relaunchApp: () => relaunch(),
  disposePendingAppUpdate,
  checkLowerUpdate: (channel: LowerUpdateChannel, platform: LowerUpdatePlatform = 'linux-arm64') =>
    invoke<LowerUpdateManifest>('check_lower_update', {
      channel,
      platform,
    }),
  downloadLowerUpdate: async (
    manifest: LowerUpdateManifest,
    onProgress?: (progress: LowerUpdateDownloadProgress) => void,
  ): Promise<LowerUpdateDownloadResult> => {
    const taskId = crypto.randomUUID();
    const unlisten = onProgress
      ? await listen<LowerUpdateDownloadProgress>(LOWER_UPDATE_DOWNLOAD_PROGRESS_EVENT, (event) => {
          if (event.payload.task_id !== taskId || event.payload.channel !== manifest.channel) {
            return;
          }
          onProgress(event.payload);
        })
      : null;

    try {
      return await invoke<LowerUpdateDownloadResult>('download_lower_update', { manifest, taskId });
    } finally {
      unlisten?.();
    }
  },
  uploadLowerUpdatePackage: async (
    request: LowerUpdateUploadRequest,
    onProgress?: (progress: LowerUpdateUploadProgress) => void,
  ): Promise<LowerUpdateUploadResult> => {
    const unlisten = onProgress
      ? await listen<LowerUpdateUploadProgress>(LOWER_UPDATE_UPLOAD_PROGRESS_EVENT, (event) => {
          onProgress(event.payload);
        })
      : null;

    try {
      return await invoke<LowerUpdateUploadResult>('upload_lower_update_package', { request });
    } finally {
      unlisten?.();
    }
  },
  preflightLowerUpdateTask: (request: LowerUpdateRuntimeInfoRequest) => invoke<void>('preflight_lower_update_task', { request }),
  submitLowerUpdateTask: (request: LowerUpdateTaskSubmitRequest) => invoke<LowerUpdateTaskStatus>('submit_lower_update_task', { request }),
  getLowerUpdateTask: (request: LowerUpdateTaskQueryRequest) => invoke<LowerUpdateTaskStatus>('get_lower_update_task', { request }),
  closeLowerUpdateTask: (request: LowerUpdateTaskCloseRequest) => invoke<void>('close_lower_update_task', { request }),
  installLowerUpdatePackage: (request: LowerUpdateInstallRequest) =>
    invoke<LowerUpdateInstallResult>('install_lower_update_package', { request }),
  prepareLowerBackupCollection: (request: LowerUpdateInstallRequest) =>
    invoke<boolean>('prepare_lower_backup_collection', { request }),
  cleanupLowerUpdatePackages: (request: LowerUpdateInstallRequest) =>
    invoke<LowerUpdatePackageCleanupResult>('cleanup_lower_update_packages', { request }),
  getLowerUpdateRuntimeInfo: (request: LowerUpdateRuntimeInfoRequest) =>
    invoke<LowerUpdateRuntimeInfo>('get_lower_update_runtime_info', { request }),
  getLowerUpdateArchitecture: (request: LowerUpdateRuntimeInfoRequest) =>
    invoke<LowerUpdateArchitecture>('get_lower_update_architecture', { request }),
  reconnectLowerUpdateRuntime: (request: LowerUpdateReconnectRequest) =>
    invoke<boolean>('reconnect_lower_update_runtime', { request }),
  getLowerUpdatePassword: (uploadAccount: string) =>
    invoke<string | null>('get_lower_update_password', { uploadAccount }),
  clearLowerUpdatePassword: (uploadAccount: string) =>
    invoke<void>('clear_lower_update_password', { uploadAccount }),
  getRemoteLowerUpdateCredentials: (remote: LowerUpdateRemoteTarget, sshUser: string) =>
    invoke<(RemoteLowerUpdateCredentials & { is_platform_default?: boolean }) | null>('get_remote_lower_update_credentials', { remote, sshUser }),
  saveRemoteLowerUpdateCredentials: (remote: LowerUpdateRemoteTarget, sshUser: string, sshPassword: string, sudoPassword: string, reuseSshPasswordForSudo: boolean) =>
    invoke<void>('save_remote_lower_update_credentials', { remote, sshUser, sshPassword, sudoPassword, reuseSshPasswordForSudo }),
  clearRemoteLowerUpdateCredentials: (remote: LowerUpdateRemoteTarget, sshUser: string) =>
    invoke<void>('clear_remote_lower_update_credentials', { remote, sshUser }),
  getLowerUpdateCredentials: (uploadAccount: string, includePackagedDefault?: boolean) =>
    invoke<LowerUpdateCredentials>('get_lower_update_credentials', {
      uploadAccount, ...(includePackagedDefault ? { includePackagedDefault } : {}),
    }),
  saveLowerUpdateConnection: (settings: LowerUpdateConnectionSettings, auth: LowerUpdateSshAuth, sudoPassword: string) =>
    invoke<void>('save_lower_update_connection', { settings, auth, sudoPassword }),
  clearLowerUpdateCredentials: (uploadAccount: string) =>
    invoke<void>('clear_lower_update_credentials', { uploadAccount }),
  getVerticalSecurityAccessCapabilities: () =>
    invoke<VerticalSecurityAccessCapabilities>('get_vertical_security_access_capabilities'),
  checkVerticalSecurityAccess: (request: VerticalSecurityAccessRequest) =>
    invoke<VerticalSecurityAccessResult>('check_vertical_security_access', { request }),
  closeVerticalSecurityAccess: (sessionId: string) =>
    invoke<void>('close_vertical_security_access', { sessionId }),
  configureVerticalSecurityAccessPath: (request: VerticalSecurityAccessPathRequest) =>
    invoke<VerticalSecurityAccessPathResult>('configure_vertical_security_access_path', { request }),
  getVerticalSecurityLoginCapabilities: () =>
    invoke<VerticalSecurityLoginCapabilities>('get_vertical_security_login_capabilities'),
  getVerticalSecurityLoginLocks: () =>
    invoke<VerticalSecurityLoginLock[]>('get_vertical_security_login_locks'),
  getVerticalSecurityCertificateProfile: () =>
    invoke<VerticalSecurityCertificateProfile>('get_vertical_security_certificate_profile'),
  useBuiltinVerticalSecurityCertificates: (mode: VerticalSecurityBuiltinCertificateMode = 'auto') =>
    invoke<VerticalSecurityCertificateProfile>('use_builtin_vertical_security_certificates', { request: { mode } }),
  configureVerticalSecurityCertificateProfile: (request: VerticalSecurityCertificateRequest) =>
    invoke<VerticalSecurityCertificateProfile>('configure_vertical_security_certificate_profile', { request }),
  selectVerticalSecurityCertificate: async (kind: 'client' | 'trust'): Promise<string | null> => {
    const selected = await open({
      title: kind === 'client' ? '选择纵密客户端证书（PKCS12）' : '选择纵密装置信任证书（PEM / DER）',
      directory: false,
      multiple: false,
      filters: [{ name: kind === 'client' ? '客户端证书' : '信任证书', extensions: kind === 'client' ? ['p12', 'pfx'] : ['pem', 'crt', 'cer', 'der'] }],
    });
    return typeof selected === 'string' ? selected : null;
  },
  loginVerticalSecurity: (request: VerticalSecurityLoginRequest) =>
    invoke<VerticalSecurityLoginResult>('login_vertical_security', { request }),
  loginVerticalSecurityOneClick: (request: VerticalSecurityOneClickLoginRequest) =>
    invoke<VerticalSecurityLoginResult>('login_vertical_security_one_click', { request }),
  loginVerticalSecurityManual: (request: VerticalSecurityManualLoginRequest) =>
    invoke<VerticalSecurityLoginResult>('login_vertical_security_manual', { request }),
  getVerticalSecurityCredentialStatus: (request: VerticalSecurityCredentialRequest) =>
    invoke<VerticalSecurityCredentialStatus>('get_vertical_security_credential_status', { request }),
  resetVerticalSecurityCredentials: (request: VerticalSecurityCredentialResetRequest) =>
    invoke<VerticalSecurityCredentialStatus>('reset_vertical_security_credentials', { request }),
  cancelVerticalSecurityLogin: (requestId: string) =>
    invoke<void>('cancel_vertical_security_login', { requestId }),
  exportVerticalSecurityActivation: (challengeId: string, request: VerticalSecurityActivationExportRequest) =>
    invoke<void>('export_vertical_security_activation', { challengeId, request }),
  importVerticalSecurityActivation: (challengeId: string, licensePath: string) =>
    invoke<void>('import_vertical_security_activation', { challengeId, licensePath }),
  selectVerticalSecurityActivationFile: async (kind: VerticalSecurityActivationFileKind): Promise<string | null> => {
    const titles = {
      identity: '选择身份证明照片',
      address: '选择地址名称照片',
      remote_note: '选择异地激活说明',
      license: '选择厂商签发的 License',
    };
    const options = { title: titles[kind], directory: false, multiple: false };
    const selected = await open(kind === 'identity' || kind === 'address'
      ? { ...options, filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'webp'] }] }
      : options);
    return typeof selected === 'string' ? selected : null;
  },
  selectVerticalSecurityActivationOutput: () => save({
    title: '保存纵密激活申请',
    defaultPath: '激活申请.zip',
    filters: [{ name: '纵密激活申请', extensions: ['zip'] }],
  }),
  logoutVerticalSecurity: (sessionId: string) =>
    invoke<void>('logout_vertical_security', { sessionId }),
  isVerticalSecurityLoginActive: (connectionId: string) =>
    invoke<boolean>('is_vertical_security_login_active', { connectionId }),
  changeVerticalSecurityPassword: (request: VerticalSecurityPasswordChangeRequest) =>
    invoke<VerticalSecurityPasswordChangeResult>('change_vertical_security_password', { request }),
  runVerticalSecurityOperator: (request: VerticalSecurityOperatorRequest, window?: VerticalSecurityWindow) =>
    invoke<VerticalSecurityOperatorResult>('run_vertical_security_operator', { request, window }),
  runVerticalSecurityAdmin: (request: VerticalSecurityAdminRequest, window?: VerticalSecurityWindow) =>
    invoke<VerticalSecurityAdminResult>('run_vertical_security_admin', { request, window }),
  chooseVerticalSecurityCertificateFile: async (): Promise<VerticalSecurityCertificateFile | null> => {
    const path = await open({ title: '选择导入纵密装置的证书', multiple: false, directory: false,
      filters: [{ name: '证书', extensions: ['cer', 'crt', 'pem'] }] });
    if (typeof path !== 'string') return null;
    return invoke<VerticalSecurityCertificateFile>('read_vertical_security_certificate_file', { path });
  },
  saveVerticalSecurityFile: async (file: VerticalSecurityCertificateFile): Promise<string | null> => {
    const extension = file.name.split('.').pop()?.toLowerCase() || 'cer';
    const path = await save({ title: extension === 'csr' ? '导出 SM2 证书申请文件' : '导出纵密证书', defaultPath: file.name,
      filters: [{ name: extension === 'csr' ? '证书申请文件' : '证书', extensions: [extension] }] });
    if (!path) return null;
    return invoke<string>('save_vertical_security_file', { path, data: file.data });
  },
  getVerticalSecuritySimIp: () => invoke<string | null>('get_vertical_security_sim_ip'),
  deployVerticalSecurityScript: (request: VerticalSecurityDeployRequest) =>
    invoke<VerticalSecurityDeployResult>('deploy_vertical_security_script', { request }),
  getVerticalSecurityStatus: (request: VerticalSecurityStatusRequest) =>
    invoke<VerticalSecurityStatusResult>('get_vertical_security_status', { request }),
  getVerticalSecurityNetwork: (request: VerticalSecurityNetworkRequest) =>
    invoke<VerticalSecurityNetworkSnapshot>('get_vertical_security_network', { request }),

  listAlarms: (query: DeviceAlarmQuery, targetRevision: string | null) =>
    invoke<DeviceAlarmPage>('list_alarms', { query, targetRevision }),
  acknowledgeAlarm: (id: string, targetRevision: string) =>
    invoke<DeviceAlarm>('acknowledge_alarm', { id, targetRevision }),

  iec104UpsertLink: (config: Iec104LinkConfig, createOnly: boolean) =>
    invoke<Iec104LinkInfo>('iec104_upsert_link', { config, createOnly }),
  iec104RenameLink: (oldConnName: string, newConnName: string) =>
    invoke<Iec104LinkInfo>('iec104_rename_link', { oldConnName, newConnName }),
  iec104GetLink: (connName: string) =>
    invoke<Iec104LinkInfo>('iec104_get_link', { connName }),
  iec104SetCommunicationMode: (connName: string, connId: number, mode: number, expectedConfiguredMode: number, runtimeGeneration: string) =>
    invoke<Iec104LinkInfo>('iec104_set_communication_mode', { connName, connId, mode, expectedConfiguredMode, runtimeGeneration }),
  iec104ListLinks: () => invoke<Iec104LinkInfo[]>('iec104_list_links'),
  iec104ListLinkChanges: (cursor: string) =>
    invoke<LinkChanges<Iec104LinkInfo>>('iec104_list_link_changes', { cursor }),
  iec104DeleteLink: (connName: string) =>
    invoke<void>('iec104_delete_link', { connName }),
  iec104StartLink: (connName: string) =>
    invoke<void>('iec104_start_link', { connName }),
  iec104StopLink: (connName: string) =>
    invoke<void>('iec104_stop_link', { connName }),
  iec104UpsertPointTable: async (
    connName: string, points: Iec104Point[], replace: boolean, guard?: PointWriteGuard,
  ) => {
    const revision = await invoke<string | null>('iec104_upsert_point_table', {
      connName, points, replace, expectedRevision: guard?.expectedRevision,
    });
    guard?.committed?.(revision);
  },
  iec104GetPointTable: (connName: string, page?: PointPageQuery) =>
    invoke<Iec104PointTable>('iec104_get_point_table', { connName, page }),
  iec104SendTimeSync: (connName: string, tsMs: number) =>
    invoke<void>('iec104_send_time_sync', { connName, tsMs }),
  iec104GenerateSimulationValues: (connName: string, options: Iec104SimulationGenerateOptions) =>
    invoke<Iec104SimulationSnapshot>('iec104_generate_simulation_values', {
      connName,
      mode: options.mode,
      boolMode: options.boolMode,
    }),
  iec104GetSimulationSnapshot: (connName: string, tags?: string[]) =>
    invoke<Iec104SimulationSnapshot>('iec104_get_simulation_snapshot', { connName, tags }),
  iec104SetSimulationValues: (connName: string, points: Iec104ManualSimulationPoint[]) =>
    invoke<Iec104SimulationSnapshot>('iec104_set_simulation_values', { connName, points }),
  iec104ApplySimulationValues: (connName: string) =>
    invoke<void>('iec104_apply_simulation_values', { connName }),
  iec104ClearSimulationValues: (connName: string) =>
    invoke<void>('iec104_clear_simulation_values', { connName }),
  iec104SetSimulationPeriodicReport: (connName: string, enabled: boolean, intervalSeconds: number) =>
    invoke<Iec104SimulationPeriodicStatus>('iec104_set_simulation_periodic_report', { connName, enabled, intervalSeconds }),
  iec104GetSimulationPeriodicStatus: (connName: string) =>
    invoke<Iec104SimulationPeriodicStatus>('iec104_get_simulation_periodic_status', { connName }),
  iec104QuerySoe: (query: Iec104SoeQuery) =>
    invoke<Iec104SoePage>('iec104_query_soe', { query }),

  iec61850ImportScl: (modelName: string, sourceName: string, content: number[], validateOnly: boolean, replace: boolean) =>
    invoke<Iec61850ImportResult>('iec61850_import_scl', {
      modelName,
      sourceName,
      content,
      validateOnly,
      replace,
    }),
  iec61850ListModels: () => invoke<Iec61850ModelSummary[]>('iec61850_list_models'),
  iec61850DeleteModel: (modelName: string) =>
    invoke<void>('iec61850_delete_model', { modelName }),
  iec61850UpsertIed: (config: Iec61850IedConfig, createOnly: boolean) =>
    invoke<Iec61850IedInfo>('iec61850_upsert_ied', { config, createOnly }),
  iec61850GetIed: (connName: string) =>
    invoke<Iec61850IedInfo>('iec61850_get_ied', { connName }),
  iec61850ListIeds: () => invoke<Iec61850IedInfo[]>('iec61850_list_ieds'),
  iec61850DeleteIed: (connName: string) =>
    invoke<void>('iec61850_delete_ied', { connName }),
  iec61850StartIed: (connName: string) =>
    invoke<void>('iec61850_start_ied', { connName }),
  iec61850StopIed: (connName: string) =>
    invoke<void>('iec61850_stop_ied', { connName }),
  iec61850UpsertPointMappings: (connName: string, points: Iec61850PointMapping[], replace: boolean) =>
    invoke<void>('iec61850_upsert_point_mappings', { connName, points, replace }),
  iec61850GetPointMappings: (connName: string) =>
    invoke<Iec61850PointMappings>('iec61850_get_point_mappings', { connName }),
  iec61850GetRuntimeStatistics: (connName: string) =>
    invoke<Iec61850RuntimeStatistics>('iec61850_get_runtime_statistics', { connName }),

  modbusRtuUpdateConfig: (mqtt: ModbusMqttConfig) =>
    invoke<ModbusUpdateConfigResponse>('modbus_rtu_update_config', { mqtt }),
  modbusRtuGetConfig: () =>
    invoke<ModbusMqttConfigStatus>('modbus_rtu_get_config'),
  modbusRtuUpsertLink: (config: ModbusLinkConfig, createOnly: boolean) =>
    invoke<ModbusLinkInfo>('modbus_rtu_upsert_link', { config, createOnly }),
  modbusRtuRenameLink: (oldConnName: string, newConnName: string) =>
    invoke<ModbusLinkInfo>('modbus_rtu_rename_link', { oldConnName, newConnName }),
  modbusRtuGetLink: (connName: string) =>
    invoke<ModbusLinkInfo>('modbus_rtu_get_link', { connName }),
  modbusRtuListLinks: () => invoke<ModbusLinkInfo[]>('modbus_rtu_list_links'),
  modbusRtuListLinkChanges: (cursor: string) =>
    invoke<LinkChanges<ModbusLinkInfo>>('modbus_rtu_list_link_changes', { cursor }),
  modbusRtuDeleteLink: (connName: string) =>
    invoke<void>('modbus_rtu_delete_link', { connName }),
  modbusRtuStartLink: (connName: string) =>
    invoke<void>('modbus_rtu_start_link', { connName }),
  modbusRtuStopLink: (connName: string) =>
    invoke<void>('modbus_rtu_stop_link', { connName }),
  getModbusRtuTemplateContext: (connName: string) =>
    invoke<ModbusTemplateContext<ModbusLinkInfo>>('get_modbus_rtu_template_context', { connName }),
  applyModbusRtuTemplate: (connName: string, points: ModbusPoint[], options: ModbusPointTableSaveOptions, expectedConfig: ModbusLinkConfig, runtimeGeneration: string) =>
    invoke<ModbusTemplateApplyResult>('apply_modbus_rtu_template', { connName, points, options, expectedConfig, runtimeGeneration }),
  modbusRtuUpsertPointTable: async (
    connName: string, points: ModbusPoint[], replace: boolean, options?: ModbusPointTableSaveOptions, guard?: PointWriteGuard,
  ) => {
    const revision = await invoke<string | null>('modbus_rtu_upsert_point_table', {
      connName, points, replace, options, expectedRevision: guard?.expectedRevision ?? options?.expected_revision,
    });
    guard?.committed?.(revision);
  },
  modbusRtuGetPointTable: (connName: string, page?: PointPageQuery) =>
    invoke<ModbusPointTable>('modbus_rtu_get_point_table', { connName, page }),
  modbusRtuWritePoint: (input: ModbusRtuWriteInput) =>
    invoke<ModbusRtuWriteResult>('modbus_rtu_write_point', { input }),

  modbusTcpUpsertLink: (config: ModbusTcpLinkConfig, createOnly: boolean) =>
    invoke<ModbusTcpLinkInfo>('modbus_tcp_upsert_link', { config, createOnly }),
  modbusTcpRenameLink: (oldConnName: string, newConnName: string) =>
    invoke<ModbusTcpLinkInfo>('modbus_tcp_rename_link', { oldConnName, newConnName }),
  modbusTcpGetLink: (connName: string) =>
    invoke<ModbusTcpLinkInfo>('modbus_tcp_get_link', { connName }),
  modbusTcpListLinks: () => invoke<ModbusTcpLinkInfo[]>('modbus_tcp_list_links'),
  modbusTcpListLinkChanges: (cursor: string) =>
    invoke<LinkChanges<ModbusTcpLinkInfo>>('modbus_tcp_list_link_changes', { cursor }),
  modbusTcpDeleteLink: (connName: string) =>
    invoke<void>('modbus_tcp_delete_link', { connName }),
  modbusTcpStartLink: (connName: string) =>
    invoke<void>('modbus_tcp_start_link', { connName }),
  modbusTcpStopLink: (connName: string) =>
    invoke<void>('modbus_tcp_stop_link', { connName }),
  getModbusTcpTemplateContext: (connName: string) =>
    invoke<ModbusTemplateContext<ModbusTcpLinkInfo>>('get_modbus_tcp_template_context', { connName }),
  applyModbusTcpTemplate: (connName: string, points: ModbusPoint[], options: ModbusPointTableSaveOptions, expectedConfig: ModbusTcpLinkConfig, runtimeGeneration: string) =>
    invoke<ModbusTemplateApplyResult>('apply_modbus_tcp_template', { connName, points, options, expectedConfig, runtimeGeneration }),
  modbusTcpUpsertPointTable: async (
    connName: string, points: ModbusPoint[], replace: boolean, options?: ModbusPointTableSaveOptions, guard?: PointWriteGuard,
  ) => {
    const revision = await invoke<string | null>('modbus_tcp_upsert_point_table', {
      connName, points, replace, options, expectedRevision: guard?.expectedRevision ?? options?.expected_revision,
    });
    guard?.committed?.(revision);
  },
  modbusTcpGetPointTable: (connName: string, page?: PointPageQuery) =>
    invoke<ModbusPointTable>('modbus_tcp_get_point_table', { connName, page }),

  dlt645UpdateConfig: (mqtt: Dlt645MqttConfig) =>
    invoke<Dlt645UpdateConfigResponse>('dlt645_update_config', { mqtt }),
  dlt645GetConfig: () =>
    invoke<Dlt645MqttConfigStatus>('dlt645_get_config'),
  dlt645UpsertLink: (config: Dlt645LinkConfig, createOnly: boolean) =>
    invoke<Dlt645LinkInfo>('dlt645_upsert_link', { config, createOnly }),
  dlt645RenameLink: (oldConnName: string, newConnName: string) =>
    invoke<Dlt645LinkInfo>('dlt645_rename_link', { oldConnName, newConnName }),
  dlt645GetLink: (connName: string) =>
    invoke<Dlt645LinkInfo>('dlt645_get_link', { connName }),
  dlt645ListLinks: () => invoke<Dlt645LinkInfo[]>('dlt645_list_links'),
  dlt645ListLinkChanges: (cursor: string) =>
    invoke<LinkChanges<Dlt645LinkInfo>>('dlt645_list_link_changes', { cursor }),
  dlt645DeleteLink: (connName: string) =>
    invoke<void>('dlt645_delete_link', { connName }),
  dlt645StartLink: (connName: string) =>
    invoke<void>('dlt645_start_link', { connName }),
  dlt645StopLink: (connName: string) =>
    invoke<void>('dlt645_stop_link', { connName }),
  dlt645UpsertPointTable: async (
    connName: string, points: Dlt645Point[], blocks: Dlt645Block[], replace: boolean, guard?: PointWriteGuard,
  ) => {
    const revision = await invoke<string | null>('dlt645_upsert_point_table', {
      connName, points, blocks, replace, expectedRevision: guard?.expectedRevision,
    });
    guard?.committed?.(revision);
  },
  dlt645GetPointTable: (connName: string, page?: PointPageQuery) =>
    invoke<Dlt645PointTable>('dlt645_get_point_table', { connName, page }),

  dcListConnections: async (includeTagCounts = false): Promise<DcConnectionInfo[]> => {
    const connections = await invoke<DcConnectionInfo[]>('dc_list_connections');
    return includeTagCounts ? connections : connections.map(({ conn_id, module_name, conn_name }) => ({ conn_id, module_name, conn_name }));
  },
  dcGetOrCreateConnection: (moduleName: string, connName: string) =>
    invoke<DcConnectionInfo>('dc_get_or_create_connection', { moduleName, connName }),
  dcGetConnTags: (connId: number) =>
    invoke<DcConnTags>('dc_get_conn_tags', { connId }),
  dcUpsertConnTags: (connId: number, tags: string[], replace: boolean) =>
    invoke<void>('dc_upsert_conn_tags', { connId, tags, replace }),
  dcListRoutes: (srcConnId: number, srcTag: string, dstConnId: number, dstTag: string, expectedRoutes?: DcRoute[]) =>
    invoke<DcRoute[]>('dc_list_routes', { srcConnId, srcTag, dstConnId, dstTag, expectedRoutes }),
  dcUpsertRoutes: (routes: DcRoute[], replace: boolean) =>
    invoke<void>('dc_upsert_routes', { routes, replace }),
  dcDeleteRoutes: (routes: DcRoute[]) =>
    invoke<void>('dc_delete_routes', { routes }),
  dcGetLatest: (connId: number, tags: string[]) =>
    invoke<DcPointUpdate[]>('dc_get_latest', { connId, tags }),
  dcGetSourceLatest: (connId: number, tags: string[]) =>
    invoke<DcSourcePointUpdate[]>('dc_get_source_latest', { connId, tags }),
  dcReadVisiblePoints: (connId: number, tags: string[], destination: boolean, cursor: string) =>
    invoke<VisiblePointsResult>('dc_read_visible_points', { connId, tags, destination, cursor }),
  getDataBusThroughputSnapshot: async (): Promise<DataBusThroughputSnapshot> => {
    const snapshot = await invoke<Omit<DataBusThroughputSnapshot, 'source'>>(
      'dc_get_throughput_snapshot',
    );
    return {
      source: 'backend',
      process_start_time_ms:
        snapshot.process_start_time_ms !== null && snapshot.process_start_time_ms > 0
          ? snapshot.process_start_time_ms
          : null,
      samples: snapshot.samples,
      current_points_per_second: snapshot.current_points_per_second,
      peak_points_per_second: snapshot.peak_points_per_second,
      updated_at_ms:
        snapshot.updated_at_ms !== null && snapshot.updated_at_ms > 0
          ? snapshot.updated_at_ms
          : null,
    };
  },

  calcUpsertGroup: (config: CalcGroupConfig, createOnly: boolean) =>
    invoke<CalcGroupInfo>('calc_upsert_group', { config, createOnly }),
  calcRenameGroup: (oldGroupName: string, newGroupName: string) =>
    invoke<CalcGroupInfo>('calc_rename_group', { oldGroupName, newGroupName }),
  calcGetGroup: (groupName: string) =>
    invoke<CalcGroupInfo>('calc_get_group', { groupName }),
  calcListGroups: () => invoke<CalcGroupInfo[]>('calc_list_groups'),
  calcDeleteGroup: (groupName: string) =>
    invoke<void>('calc_delete_group', { groupName }),
  calcStartGroup: (groupName: string) =>
    invoke<void>('calc_start_group', { groupName }),
  calcStopGroup: (groupName: string) =>
    invoke<void>('calc_stop_group', { groupName }),

  controlOrchestratorUpsertSequence: (config: ControlOrchestratorWorkflowConfig, createOnly: boolean) =>
    invoke<ControlOrchestratorWorkflowConfig>('control_orchestrator_upsert_sequence', { config, createOnly }),
  controlOrchestratorGetSequence: (sequenceName: string) =>
    invoke<ControlOrchestratorWorkflowConfig>('control_orchestrator_get_sequence', { sequenceName }),
  controlOrchestratorListSequences: () =>
    invoke<ControlOrchestratorWorkflowConfig[]>('control_orchestrator_list_sequences'),
  controlOrchestratorDeleteSequence: (sequenceName: string) =>
    invoke<void>('control_orchestrator_delete_sequence', { sequenceName }),
  controlOrchestratorExecuteSequence: (request: ControlOrchestratorExecuteRequest) =>
    invoke<ControlOrchestratorExecuteResponse>('control_orchestrator_execute_sequence', { request }),

  executeAgvcSetpoint: (input: AgvcSetpointInput) =>
    invoke<AgvcSetpointResult>('execute_agvc_setpoint', { input }),

  agcUpsertGroup: (config: AgcGroupConfig, createOnly: boolean) =>
    invoke<AgcGroupInfo>('agc_upsert_group', { config, createOnly }),
  agcGetGroup: (groupName: string) =>
    invoke<AgcGroupInfo>('agc_get_group', { groupName }),
  agcListGroups: (summaryOnly = false) => invoke<AgcGroupInfo[]>('agc_list_groups', { summaryOnly }),
  agcDeleteGroup: (groupName: string) =>
    invoke<void>('agc_delete_group', { groupName }),
  agcStartGroup: (groupName: string) =>
    invoke<void>('agc_start_group', { groupName }),
  agcStopGroup: (groupName: string) =>
    invoke<void>('agc_stop_group', { groupName }),
  agcSetRemoteOperation: (groupName: string, remoteEnabled: boolean) =>
    invoke<AgcGroupInfo>('agc_set_remote_operation', { groupName, remoteEnabled }),
  agcStartTuning: (groupName: string, config: AgcTuningConfig) =>
    invoke<AgcTuningStatus>('agc_start_tuning', { groupName, config }),
  agcStopTuning: (groupName: string) =>
    invoke<AgcTuningStatus>('agc_stop_tuning', { groupName }),
  agcGetTuningStatus: (groupName: string) =>
    invoke<AgcTuningStatus>('agc_get_tuning_status', { groupName }),
  agcGetControlProfile: (groupName: string) =>
    invoke<AgcControlProfile>('agc_get_control_profile', { groupName }),
  agcConfirmControlProfile: (profile: AgcControlProfile) =>
    invoke<AgcControlProfile>('agc_confirm_control_profile', { profile }),

  avcUpsertGroup: (config: AvcGroupConfig, createOnly: boolean) =>
    invoke<AvcGroupInfo>('avc_upsert_group', { config, createOnly }),
  avcRenameGroup: (oldGroupName: string, newGroupName: string) =>
    invoke<AvcGroupInfo>('avc_rename_group', { oldGroupName, newGroupName }),
  avcGetGroup: (groupName: string, summaryOnly = false) =>
    invoke<AvcGroupInfo>('avc_get_group', { groupName, summaryOnly }),
  avcGetLocalVoltagePolicy: (groupName: string) =>
    invoke<AvcLocalVoltagePolicyInfo>('avc_get_local_voltage_policy', { groupName }),
  avcApplyLocalVoltagePolicy: (groupName: string, policy: AvcLocalVoltagePolicy) =>
    invoke<AvcLocalVoltagePolicyInfo>('avc_apply_local_voltage_policy', { groupName, policy }),
  avcListGroups: (summaryOnly = false) => invoke<AvcGroupInfo[]>('avc_list_groups', { summaryOnly }),
  avcDeleteGroup: (groupName: string) =>
    invoke<void>('avc_delete_group', { groupName }),
  avcStartGroup: (groupName: string) =>
    invoke<void>('avc_start_group', { groupName }),
  avcStopGroup: (groupName: string) =>
    invoke<void>('avc_stop_group', { groupName }),
  avcSetRemoteOperation: (groupName: string, remoteEnabled: boolean) =>
    invoke<AvcGroupInfo>('avc_set_remote_operation', { groupName, remoteEnabled }),

  saveFullConfigExport: (filePath: string, snapshot: FullConfigExportSnapshot) =>
    invoke<string>('save_full_config_export', { filePath, snapshot }),
  saveVerticalSecurityScript: (filePath: string, content: string) =>
    invoke<string>('save_vertical_security_script', { filePath, content }),
  loadFullConfigExport: (filePath: string) =>
    invoke<FullConfigExportSnapshot>('load_full_config_export', { filePath }),

  // 离线工作区文件：纯文件操作，不依赖下位机。
  listWorkspaces: (directory: string) =>
    invoke<WorkspaceSummary[]>('list_workspaces', { directory }),
  loadWorkspace: (filePath: string) =>
    invoke<string>('load_workspace', { filePath }),
  saveWorkspace: (filePath: string, content: string) =>
    invoke<string>('save_workspace', { filePath, content }),
  deleteWorkspace: (filePath: string) =>
    invoke<void>('delete_workspace', { filePath }),
};
