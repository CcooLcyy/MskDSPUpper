import type { ModbusPointTableSaveOptions } from './types';
import { fullLinkSnapshot } from './display-snapshot.ts';
import { agcMemberCommandEchoTags } from '../offline/workspace/derive-tags.ts';
import { validateAvcLocalVoltagePolicy } from '../utils/avc-local-voltage-policy.ts';
import { calcUsesOperandList } from '../utils/calc-operands.ts';
import { resolveIec104Mode } from '../utils/iec104-communication-mode.ts';
import type { api as tauriApi } from './tauri';
import { buildManualSimulationSnapshot } from '../pages/IEC104/manual-simulation.ts';
import { createSimulationPeriodicMock } from '../pages/IEC104/simulation-periodic.ts';
import type {
  AgcControlProfile,
  AgcDefaultPointInfo,
  AgcGroupConfig,
  AgcGroupInfo,
  AgcTuningConfig,
  AgcTuningStatus,
  AppUpdateDownloadEvent,
  AppSettingsMap,
  CalcGroupConfig,
  CalcGroupInfo,
  CalcItemInfo,
  CalcOperandSpec,
  CalcOperandStatus,
  ControlOrchestratorExecuteRequest,
  ControlOrchestratorExecuteResponse,
  ControlOrchestratorWorkflowConfig,
  AvcDefaultPointInfo,
  AvcGroupConfig,
  AvcGroupInfo,
  AvcLocalVoltagePolicy,
  AvcLocalVoltagePolicyInfo,
  DcConnTags,
  DcConnectionInfo,
  DcPointUpdate,
  DcSourcePointUpdate,
  DcPointValue,
  DcRoute,
  DataBusThroughputSample,
  DataBusThroughputSnapshot,
  Dlt645Block,
  Dlt645BlockItem,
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
  Iec104ModeStatus,
  Iec104Point,
  Iec104PointTable,
  Iec104SimulationSnapshot,
  Iec104ManualSimulationPoint,
  Iec104SimulationGenerateOptions,
  Iec104SoeQuery,
  Iec104SoePage,
  Iec104SoeRecord,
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
  LowerUpdateDownloadResult,
  LowerUpdateTaskSubmitRequest,
  LowerUpdateTaskQueryRequest,
  LowerUpdateTaskCloseRequest,
  LowerUpdateTaskStatus,
  LowerUpdateInstallRequest,
  LowerUpdateInstallResult,
  LowerUpdatePackageCleanupResult,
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
  VerticalSecurityCertificateFile,
  VerticalSecurityDeployRequest,
  VerticalSecurityDeployResult,
  VerticalSecurityStatusResult,
  ModbusLinkConfig,
  ModbusLinkInfo,
  ModbusMqttConfig,
  ModbusMqttConfigStatus,
  ModbusPoint,
  ModbusPointTable,
  ModbusRtuWriteResult,
  ModbusUpdateConfigResponse,
  ModbusTcpLinkConfig,
  ModbusTcpLinkInfo,
  ModuleInfo,
  ModuleRunningInfo,
  RuntimePaths,
} from './types';
import { clearLowerUpdateConnectionHistoryRememberPassword, lowerUpdateCredentialAccountKey, readLowerUpdateConnectionHistory, readLowerUpdateConnectionSettings, upsertLowerUpdateConnectionHistory, type LowerUpdateConnectionSettings, type LowerUpdateCredentials, type RemoteLowerUpdateCredentials } from '../utils/lower-update-connection';
import { LOWER_UPDATE_CONNECTION_HISTORY_SETTING_KEY, LOWER_UPDATE_CONNECTION_SETTING_KEY } from '../utils/app-settings-core';
import { getLowerUpdateChannels } from '../utils/lower-update-platform';
import {
  normalizeAgcControlProfileDecimalFields,
  normalizeAgcGroupConfigDecimalFields,
  normalizeAgcTuningConfigDecimalFields,
  normalizeAgcTuningStatusDecimalFields,
  resolveAgcDecimalText,
} from '../utils/agc-decimal';
import { normalizeIec61850PointEngineeringFields } from '../utils/iec61850-decimal';

const DEFAULT_MANAGER_ADDR = '127.0.0.1:17000';
const BROWSER_SETTINGS_KEY = 'mskdsp_browser_app_settings_v1';
const BROWSER_THROUGHPUT_HISTORY_SIZE = 48;

// IEC104 LinkState values mirror IEC104.proto.
const IEC104_LINK_STATE = {
  UNSPECIFIED: 0,
  STOPPED: 1,
  RUNNING: 2,
  PENDING_DELETE: 3,
} as const;

function browserIec104Mode(active: number | null, previous?: Iec104ModeStatus | null): Iec104ModeStatus {
  return {
    active_mode: active, automatic: false,
    last_auto_switch_unix_ms: previous?.last_auto_switch_unix_ms ?? 0,
    last_auto_switch_reason: previous?.last_auto_switch_reason ?? '',
    counts: previous?.counts ?? [],
  };
}

// ModbusRTU / DLT645 现场通信健康状态值与对应 proto 保持一致。
const COMMUNICATION_STATE = {
  UNSPECIFIED: 0,
  HEALTHY: 1,
  UNHEALTHY: 2,
} as const;

let managerAddr = DEFAULT_MANAGER_ADDR;
let nextConnId = 100;
const browserThroughputSamples: DataBusThroughputSample[] = [];
const browserThroughputProcessStartTime = Date.now();

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

type LegacyCompatibleModbusPoint = Omit<
  ModbusPoint,
  'scale_decimal' | 'offset_decimal' | 'deadband_decimal'
> & Partial<Pick<ModbusPoint, 'scale_decimal' | 'offset_decimal' | 'deadband_decimal'>>;

const normalizeBrowserModbusPoint = (point: LegacyCompatibleModbusPoint): ModbusPoint => {
  const scaleDecimal = point.scale_decimal || String(point.scale);
  const offsetDecimal = point.offset_decimal || String(point.offset);
  const deadbandDecimal = point.deadband_decimal || String(point.deadband);
  return {
    ...point,
    scale: Number(scaleDecimal),
    offset: Number(offsetDecimal),
    deadband: Number(deadbandDecimal),
    scale_decimal: scaleDecimal,
    offset_decimal: offsetDecimal,
    deadband_decimal: deadbandDecimal,
  };
};

type LegacyCompatibleDlt645Point = Omit<
  Dlt645Point,
  'scale_decimal' | 'offset_decimal' | 'deadband_decimal'
> & Partial<Pick<Dlt645Point, 'scale_decimal' | 'offset_decimal' | 'deadband_decimal'>>;

type LegacyCompatibleDlt645BlockItem = Omit<
  Dlt645BlockItem,
  'scale_decimal' | 'offset_decimal' | 'deadband_decimal'
> & Partial<Pick<Dlt645BlockItem, 'scale_decimal' | 'offset_decimal' | 'deadband_decimal'>>;

const normalizeBrowserDlt645Point = (point: LegacyCompatibleDlt645Point): Dlt645Point => {
  const scaleDecimal = point.scale_decimal || String(point.scale);
  const offsetDecimal = point.offset_decimal || String(point.offset);
  const deadbandDecimal = point.deadband_decimal || String(point.deadband);
  return {
    ...point,
    scale: Number(scaleDecimal),
    offset: Number(offsetDecimal),
    deadband: Number(deadbandDecimal),
    scale_decimal: scaleDecimal,
    offset_decimal: offsetDecimal,
    deadband_decimal: deadbandDecimal,
  };
};

const normalizeBrowserDlt645BlockItem = (
  item: LegacyCompatibleDlt645BlockItem,
): Dlt645BlockItem => {
  const scaleDecimal = item.scale_decimal || String(item.scale);
  const offsetDecimal = item.offset_decimal || String(item.offset);
  const deadbandDecimal = item.deadband_decimal || String(item.deadband);
  return {
    ...item,
    scale: Number(scaleDecimal),
    offset: Number(offsetDecimal),
    deadband: Number(deadbandDecimal),
    scale_decimal: scaleDecimal,
    offset_decimal: offsetDecimal,
    deadband_decimal: deadbandDecimal,
  };
};

const normalizeBrowserDlt645Block = (
  block: Omit<Dlt645Block, 'items'> & { items: LegacyCompatibleDlt645BlockItem[] },
): Dlt645Block => ({
  ...block,
  items: block.items.map(normalizeBrowserDlt645BlockItem),
});

function loadBrowserSettings(): AppSettingsMap {
  try {
    const raw = localStorage.getItem(BROWSER_SETTINGS_KEY);
    return raw ? JSON.parse(raw) as AppSettingsMap : {};
  } catch {
    return {};
  }
}

function saveBrowserSettings(settings: AppSettingsMap): void {
  localStorage.setItem(BROWSER_SETTINGS_KEY, JSON.stringify(settings));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function buildRemotePackagePath(installDir: string, packageName: string): string {
  const normalizedDir = installDir.trim().replace(/\/+$/, '') || '/';
  return normalizedDir === '/' ? `/${packageName}` : `${normalizedDir}/${packageName}`;
}

const moduleInfos: ModuleInfo[] = [
  makeModuleInfo('ModuleManager'),
  makeModuleInfo('DataCenter'),
  makeModuleInfo('DeviceInfo'),
  makeModuleInfo('IEC104'),
  makeModuleInfo('IEC61850'),
  makeModuleInfo('ModbusRTU'),
  makeModuleInfo('ModbusTCP'),
  makeModuleInfo('DLT645'),
  makeModuleInfo('AGC'),
  makeModuleInfo('AVC'),
  makeModuleInfo('Calc'),
  makeModuleInfo('ControlOrchestrator'),
  makeModuleInfo('MQTTManager'),
  makeModuleInfo('BoardIO'),
];

const runningModules = new Set(['ModuleManager', 'DataCenter', 'DeviceInfo', 'BoardIO', 'IEC104', 'IEC61850', 'ModbusRTU', 'ModbusTCP', 'DLT645', 'AGC', 'AVC', 'Calc', 'ControlOrchestrator']);
const deviceRuntimeConnId = 97;
const boardDiConnId = 99;
const boardDoConnId = 98;
const iec104Links = new Map<string, Iec104LinkInfo>();
const iec104Tables = new Map<string, Iec104PointTable>();
const iec104Simulation = new Map<string, Iec104SimulationSnapshot>();
const iec104Periodic = createSimulationPeriodicMock({
  now: () => Date.now(),
  context: (connName) => {
    const link = iec104Links.get(connName);
    if (!link) return undefined;
    return {
      slave: link.config?.station_role === 2 || (!link.config?.station_role && link.config?.role === 1),
      hasSimulation: Boolean(iec104Simulation.get(connName)?.points.length),
      active: link.state === IEC104_LINK_STATE.RUNNING && link.connection_state === 3,
    };
  },
  schedule: (callback, intervalMs) => {
    const timer = window.setInterval(callback, intervalMs);
    return () => window.clearInterval(timer);
  },
});
const iec104SoeEvents = new Map<string, Iec104SoeRecord[]>();
const modbusLinks = new Map<string, ModbusLinkInfo>();
const modbusTables = new Map<string, ModbusPointTable>();
const modbusTcpLinks = new Map<string, ModbusTcpLinkInfo>();
const modbusTcpTables = new Map<string, ModbusPointTable>();
const dlt645Links = new Map<string, Dlt645LinkInfo>();
const dlt645Tables = new Map<string, Dlt645PointTable>();
const iec61850Models = new Map<string, Iec61850ModelSummary>();
const iec61850Ieds = new Map<string, Iec61850IedInfo>();
const iec61850Mappings = new Map<string, Iec61850PointMappings>();
const agcGroups = new Map<string, AgcGroupInfo>();
const agcTuningStatuses = new Map<string, AgcTuningStatus>();
const avcGroups = new Map<string, AvcGroupInfo>();
const avcLocalVoltagePolicies = new Map<number, AvcLocalVoltagePolicy>();
const calcGroups = new Map<string, CalcGroupInfo>();
const controlOrchestratorSequences = new Map<string, ControlOrchestratorWorkflowConfig>();
const dataCenterExtraConnections = new Map<string, DcConnectionInfo>();
const dataCenterExtraTags = new Map<number, string[]>();
let routes: DcRoute[] = [];
let modbusMqtt: ModbusMqttConfig | null = null;
let dlt645Mqtt: Dlt645MqttConfig | null = null;
let browserRunningLowerImageId = `sha256:${'0'.repeat(64)}`;
const browserCachedLowerPackages = new Map<string, LowerUpdateCachedPackage>();
const exportSnapshots = new Map<string, FullConfigExportSnapshot>();

const IEC104_BUSINESS_TYPE_TELEINDICATION = 1;
const IEC104_BUSINESS_TYPE_TELEMETRY = 2;
const IEC104_BUSINESS_TYPE_REMOTE_ADJUST = 3;
const IEC104_BUSINESS_TYPE_REMOTE_CONTROL = 4;
const IEC104_BUSINESS_TYPE_PARAMETER = 5;
const IEC104_REMOTE_CONTROL_TYPE_SINGLE = 1;
const IEC104_COMMAND_EXECUTION_MODE_SELECT_EXECUTE = 2;

const inferIec104BusinessType = (point: Iec104Point): number => {
  if (point.business_type) return point.business_type;
  if (point.ioa >= 1 && point.ioa <= 0x4000) return IEC104_BUSINESS_TYPE_TELEINDICATION;
  if (point.ioa >= 0x4001 && point.ioa <= 0x5000) return IEC104_BUSINESS_TYPE_TELEMETRY;
  if (point.ioa >= 0x6001 && point.ioa <= 0x6100) return IEC104_BUSINESS_TYPE_REMOTE_CONTROL;
  if (point.ioa >= 0x6201 && point.ioa <= 0x6400) return IEC104_BUSINESS_TYPE_REMOTE_ADJUST;
  if (point.ioa >= 0xA000 && point.ioa <= 0xBFFF) return IEC104_BUSINESS_TYPE_PARAMETER;
  return 0;
};

const isIec104SimulationPoint = (point: Iec104Point): boolean => {
  const businessType = inferIec104BusinessType(point);
  return businessType === IEC104_BUSINESS_TYPE_TELEINDICATION
    || businessType === IEC104_BUSINESS_TYPE_TELEMETRY;
};

function makeModuleInfo(moduleName: string): ModuleInfo {
  return {
    module_name: moduleName,
    version: {
      major: '0',
      minor: '6',
      patch: '0',
      version: '0.6.0-dev',
    },
    lib_name: moduleName,
    dependencies: [],
    manifest_error: '',
  };
}

function makeRunningInfo(moduleName: string): ModuleRunningInfo {
  const index = Math.max(0, moduleInfos.findIndex((item) => item.module_name === moduleName));
  return {
    module_name: moduleName,
    version: makeModuleInfo(moduleName).version,
    lib_name: moduleName,
    inner_grpc_server: `unix:///tmp/mskdsp-${moduleName}.sock`,
    outer_grpc_server: moduleName === 'ModuleManager' ? managerAddr : `127.0.0.1:${17001 + index}`,
  };
}

function ensureUnique(createOnly: boolean, exists: boolean, name: string) {
  if (createOnly && exists) {
    throw new Error(`浏览器开发模式 mock 已存在: ${name}`);
  }
}

function nextId() {
  nextConnId += 1;
  return nextConnId;
}

function upsertByName<T extends { conn_id: number; state: number; last_error: string }>(
  store: Map<string, T>,
  name: string,
  createOnly: boolean,
  makeValue: (connId: number, previous?: T) => T,
) {
  const previous = store.get(name);
  ensureUnique(createOnly, Boolean(previous), name);
  const value = makeValue(previous?.conn_id ?? nextId(), previous);
  store.set(name, value);
  return clone(value);
}

function renameByName<T extends { config: { conn_name: string } | null }>(
  store: Map<string, T>,
  oldName: string,
  newName: string,
) {
  const value = store.get(oldName);
  if (!value) {
    throw new Error(`浏览器开发模式 mock 未找到: ${oldName}`);
  }
  if (store.has(newName)) {
    throw new Error(`浏览器开发模式 mock 已存在: ${newName}`);
  }
  store.delete(oldName);
  const renamed = clone(value);
  if (renamed.config) {
    renamed.config.conn_name = newName;
  }
  store.set(newName, renamed);
  return clone(renamed);
}

function deleteByName<T>(store: Map<string, T>, name: string) {
  store.delete(name);
}

function setLinkState<T extends { state: number; communication_state?: number }>(store: Map<string, T>, name: string, state: number) {
  const value = store.get(name);
  if (!value) {
    throw new Error(`浏览器开发模式 mock 未找到: ${name}`);
  }
  value.state = state;
  if ('communication_state' in value) {
    value.communication_state = COMMUNICATION_STATE.UNSPECIFIED;
  }
}

function mergeByTag<T extends { tag: string }>(previous: T[], next: T[]) {
  const values = new Map(previous.map((item) => [item.tag, item]));
  next.forEach((item) => values.set(item.tag, item));
  return [...values.values()];
}

function connectionInfo(moduleName: string, connName: string, connId: number): DcConnectionInfo {
  return {
    module_name: moduleName,
    conn_name: connName,
    conn_id: connId,
  };
}

function listConnections(): DcConnectionInfo[] {
  return [
    connectionInfo('DeviceInfo', 'device-runtime', deviceRuntimeConnId),
    connectionInfo('BoardIO', 'board-di', boardDiConnId),
    connectionInfo('BoardIO', 'board-do', boardDoConnId),
    ...[...iec104Links.values()].map((item) => connectionInfo('IEC104', item.config?.conn_name ?? '', item.conn_id)),
    ...[...iec61850Ieds.values()].map((item) => connectionInfo('IEC61850', item.config?.conn_name ?? '', item.conn_id)),
    ...[...modbusLinks.values()].map((item) => connectionInfo('ModbusRTU', item.config?.conn_name ?? '', item.conn_id)),
    ...[...modbusTcpLinks.values()].map((item) => connectionInfo('ModbusTCP', item.config?.conn_name ?? '', item.conn_id)),
    ...[...dlt645Links.values()].map((item) => connectionInfo('DLT645', item.config?.conn_name ?? '', item.conn_id)),
    ...[...agcGroups.values()].map((item) => connectionInfo('AGC', item.config?.group_name ?? '', item.conn_id)),
    ...[...avcGroups.values()].map((item) => connectionInfo('AVC', item.config?.group_name ?? '', item.conn_id)),
    ...[...calcGroups.values()].map((item) => connectionInfo('Calc', item.config?.group_name ?? '', item.conn_id)),
    ...[...dataCenterExtraConnections.values()],
  ].filter((item) => item.conn_name);
}

function collectSignalTag(signal: { tag: string } | null | undefined, tags: Set<string>) {
  if (signal?.tag) {
    tags.add(signal.tag);
  }
}

function collectValueSpec(value: { signal: { tag: string } | null; base_tag: string } | null | undefined, tags: Set<string>) {
  collectSignalTag(value?.signal, tags);
  if (value?.base_tag) {
    tags.add(value.base_tag);
  }
}

function tagsForConnection(connId: number): string[] {
  if (connId === deviceRuntimeConnId) {
    return ['cpu.usage_percent', 'memory.usage_percent'];
  }
  if (connId === boardDiConnId) {
    return ['DI1', 'DI2', 'DI3', 'DI4'];
  }
  if (connId === boardDoConnId) {
    return ['DO1', 'DO2'];
  }
  const extraTags = dataCenterExtraTags.get(connId);
  if (extraTags) return clone(extraTags);

  const iec104 = [...iec104Links.values()].find((item) => item.conn_id === connId);
  if (iec104?.config) {
    return (iec104Tables.get(iec104.config.conn_name)?.points ?? []).map((item) => item.tag);
  }

  const modbus = [...modbusLinks.values()].find((item) => item.conn_id === connId);
  if (modbus?.config) {
    return [...new Set([...(modbusTables.get(modbus.config.conn_name)?.points ?? []).map((item) => item.tag), '__communication_state'])];
  }

  const modbusTcp = [...modbusTcpLinks.values()].find((item) => item.conn_id === connId);
  if (modbusTcp?.config) {
    return (modbusTcpTables.get(modbusTcp.config.conn_name)?.points ?? []).map((item) => item.tag);
  }

  const iec61850 = [...iec61850Ieds.values()].find((item) => item.conn_id === connId);
  if (iec61850?.config) {
    return (iec61850Mappings.get(iec61850.config.conn_name)?.points ?? []).map((item) => item.tag);
  }

  const dlt645 = [...dlt645Links.values()].find((item) => item.conn_id === connId);
  if (dlt645?.config) {
    const table = dlt645Tables.get(dlt645.config.conn_name);
    return [
      ...(table?.points ?? []).map((item) => item.tag),
      ...(table?.blocks ?? []).flatMap((block) => block.items.map((item) => item.tag)),
    ];
  }

  const agc = [...agcGroups.values()].find((item) => item.conn_id === connId);
  if (agc?.config) {
    const tags = new Set<string>();
    collectValueSpec(agc.config.p_cmd, tags);
    collectSignalTag(agc.config.outputs?.p_total_meas, tags);
    collectSignalTag(agc.config.outputs?.p_total_target, tags);
    collectSignalTag(agc.config.outputs?.p_total_error, tags);
    agc.default_points.forEach((point) => tags.add(point.tag));
    agc.config.members.forEach((member) => {
      collectSignalTag(member.p_meas, tags);
      collectSignalTag(member.communication_state, tags);
      collectSignalTag(member.maintenance_status, tags);
      collectValueSpec(member.p_set, tags);
    });
    for (const tag of agcMemberCommandEchoTags(agc.config)) if (tag) tags.add(tag);
    return [...tags];
  }

  const avc = [...avcGroups.values()].find((item) => item.conn_id === connId);
  if (avc?.config) {
    const tags = new Set(avc.default_points.map((item) => item.tag));
    collectSignalTag(avc.config.voltage_meas, tags);
    collectSignalTag(avc.config.voltage_cmd, tags);
    collectValueSpec(avc.config.q_total_cmd, tags);
    avc.config.members.forEach((member) => {
      collectSignalTag(member.q_meas, tags);
      collectValueSpec(member.q_set, tags);
    });
    return [...tags];
  }

  const calc = [...calcGroups.values()].find((item) => item.conn_id === connId);
  if (calc?.items) {
    return calc.items.flatMap((item) => {
      // input_tags is authoritative for aggregate items. Keep the fallback for
      // values created by an older browser session before this field existed.
      const inputTags = item.input_tags?.length
        ? item.input_tags
        : [item.left_input_tag, item.right_input_tag];
      return [...inputTags, item.result_tag].filter(Boolean);
    });
  }

  return [];
}

function makePointValue(seed: number): DcPointValue {
  return {
    type: 'Double',
    value: Number((Math.sin(seed / 10) * 10 + 50).toFixed(3)),
  };
}

function isAvcDirectionBlock(connId: number, tag: string): boolean {
  return (tag === 'AVC增闭锁' || tag === 'AVC减闭锁')
    && [...avcGroups.values()].some((group) => group.conn_id === connId);
}

function controlStatePointValue(connId: number, tag: string): DcPointValue | undefined {
  if (isAvcDirectionBlock(connId, tag)) return { type: 'Bool', value: false };
  const groups = tag === 'AGC远方操作' ? agcGroups : tag === 'AVC远方操作' ? avcGroups : undefined;
  const group = groups && [...groups.values()].find((item) => item.conn_id === connId);
  return group ? { type: 'Bool', value: group.remote_enabled } : undefined;
}

function getLatestUpdates(connId: number, tags: string[]): Promise<DcPointUpdate[]> {
  const activeTags = tags.length > 0 ? tags : tagsForConnection(connId);
  const ts = Date.now();
  return Promise.resolve(activeTags.map((tag, index) => ({
    src_conn_id: connId,
    src_tag: tag,
    dst_conn_id: connId,
    dst_tag: tag,
    value: connId === deviceRuntimeConnId
      ? { type: 'Double', value: Number((45 + Math.sin(ts / 10000 + index) * 12).toFixed(2)) } satisfies DcPointValue
      : connId === boardDiConnId || connId === boardDoConnId
      ? { type: 'Bool', value: index % 2 === 0 } satisfies DcPointValue
      : controlStatePointValue(connId, tag) ?? makePointValue(ts / 1000 + index),
    ts_ms: ts,
    quality: connId === deviceRuntimeConnId ? 1 : 0,
  })));
}

function getSourceLatestUpdates(connId: number, tags: string[]): Promise<DcSourcePointUpdate[]> {
  const activeTags = tags.length > 0 ? tags : tagsForConnection(connId);
  const ts = Date.now();
  return Promise.resolve(activeTags.map((tag, index) => ({
    conn_id: connId,
    tag,
    value: connId === deviceRuntimeConnId
      ? { type: 'Double', value: Number(((index === 0 ? 45 : 58) + Math.sin(ts / 10000 + index) * 12).toFixed(2)) } satisfies DcPointValue
      : connId === boardDiConnId || connId === boardDoConnId
      ? { type: 'Bool', value: index % 2 === 0 } satisfies DcPointValue
      : controlStatePointValue(connId, tag) ?? makePointValue(ts / 1000 + index),
    ts_ms: ts,
    quality: connId === deviceRuntimeConnId ? 1 : 0,
    sequence: index + 1,
  })));
}

function getBrowserThroughputValue(timestamp: number): number {
  const seconds = timestamp / 1000;
  return Math.max(
    0,
    Math.round(110 + Math.sin(seconds / 7) * 16 + Math.sin(seconds / 2.4) * 5),
  );
}

function seedBrowserThroughputSamples(timestamp: number): void {
  if (browserThroughputSamples.length > 0) {
    return;
  }

  for (let index = BROWSER_THROUGHPUT_HISTORY_SIZE; index >= 1; index -= 1) {
    const sampleTimestamp = timestamp - index * 1000;
    browserThroughputSamples.push({
      timestamp_ms: sampleTimestamp,
      routed_points_per_second: getBrowserThroughputValue(sampleTimestamp),
    });
  }
}

function getBrowserThroughputSnapshot(): Promise<DataBusThroughputSnapshot> {
  const timestamp = Date.now();
  seedBrowserThroughputSamples(timestamp);
  const routedPointsPerSecond = getBrowserThroughputValue(timestamp);
  browserThroughputSamples.push({
    timestamp_ms: timestamp,
    routed_points_per_second: routedPointsPerSecond,
  });

  if (browserThroughputSamples.length > 60) {
    browserThroughputSamples.shift();
  }

  const samples = clone(browserThroughputSamples);
  return Promise.resolve({
    source: 'browser-demo',
    process_start_time_ms: browserThroughputProcessStartTime,
    samples,
    current_points_per_second: routedPointsPerSecond,
    peak_points_per_second: Math.max(...samples.map((sample) => sample.routed_points_per_second)),
    updated_at_ms: timestamp,
  });
}

function makeDefaultAgcPoints(): AgcDefaultPointInfo[] {
  return [
    { kind: 1, tag: '理论可调有功下限', name: '理论可调有功下限', description: '浏览器开发模式 mock 点' },
    { kind: 2, tag: '理论可调有功上限', name: '理论可调有功上限', description: '浏览器开发模式 mock 点' },
    { kind: 3, tag: '当前可调有功下限', name: '当前可调有功下限', description: '浏览器开发模式 mock 点' },
    { kind: 4, tag: '当前可调有功上限', name: '当前可调有功上限', description: '浏览器开发模式 mock 点' },
    { kind: 5, tag: '调节返回值', name: '调节返回值', description: '浏览器开发模式 mock 点' },
    { kind: 6, tag: 'AGC装机容量', name: 'AGC装机容量', description: '浏览器开发模式 mock 点' },
    { kind: 7, tag: 'AGC功能投入', name: 'AGC功能投入', description: '浏览器开发模式 mock 点' },
    { kind: 8, tag: 'AGC远方操作', name: 'AGC远方操作', description: '浏览器开发模式 mock 点' },
  ];
}

function makeDefaultAvcPoints(): AvcDefaultPointInfo[] {
  return [
    { kind: 1, tag: '理论可调无功下限', name: '理论可调无功下限', description: '浏览器开发模式 mock 点' },
    { kind: 2, tag: '理论可调无功上限', name: '理论可调无功上限', description: '浏览器开发模式 mock 点' },
    { kind: 3, tag: '当前可调无功下限', name: '当前可调无功下限', description: '浏览器开发模式 mock 点' },
    { kind: 4, tag: '当前可调无功上限', name: '当前可调无功上限', description: '浏览器开发模式 mock 点' },
    { kind: 5, tag: '调节返回值', name: '调节返回值', description: '浏览器开发模式 mock 点' },
    { kind: 6, tag: '当前电压', name: '当前电压', description: '浏览器开发模式 mock 点' },
    { kind: 7, tag: '总无功目标', name: '总无功目标', description: '浏览器开发模式 mock 点' },
    { kind: 8, tag: '总无功实测', name: '总无功实测', description: '浏览器开发模式 mock 点' },
    { kind: 9, tag: '总无功偏差', name: '总无功偏差', description: '浏览器开发模式 mock 点' },
    { kind: 10, tag: '电压偏差', name: '电压偏差', description: '浏览器开发模式 mock 点' },
    { kind: 11, tag: 'AVC功能投入', name: 'AVC功能投入', description: '浏览器开发模式 mock 点' },
    { kind: 12, tag: 'AVC远方操作', name: 'AVC远方操作', description: '浏览器开发模式 mock 点' },
    { kind: 13, tag: 'AVC增闭锁', name: 'AVC增闭锁', description: '浏览器开发模式 mock 点' },
    { kind: 14, tag: 'AVC减闭锁', name: 'AVC减闭锁', description: '浏览器开发模式 mock 点' },
  ];
}

function requireAvcGroup(groupName: string): AvcGroupInfo {
  const group = avcGroups.get(groupName);
  if (!group) throw new Error(`浏览器开发模式 mock 未找到: ${groupName}`);
  return group;
}

function avcLocalVoltagePolicyInfo(group: AvcGroupInfo): AvcLocalVoltagePolicyInfo {
  const policy = avcLocalVoltagePolicies.get(group.conn_id);
  return {
    ...(policy ? { policy: clone(policy) } : {}),
    state: policy && group.state === 2 && !group.remote_enabled ? 6 : 1,
    margin: '',
    low_stop_voltage: '',
    high_stop_voltage: '',
    measured_voltage: '',
    target_q_kvar: '',
    detail: '浏览器开发模式仅模拟策略保存，不执行 AVC 调节。',
  };
}

function makeCalcItems(config: CalcGroupConfig): CalcItemInfo[] {
  return config.items.map((item) => {
    const isAggregate = calcUsesOperandList(item);
    const operands = item.operands ?? [];
    const leftInputTag = isAggregate ? '' : `${item.item_name}/left_input`;
    const rightInputTag = isAggregate ? '' : `${item.item_name}/right_input`;
    const inputTags = isAggregate
      ? operands.map((_, index) => `${item.item_name}/input_${index + 1}`)
      : [leftInputTag, rightInputTag];
    const statusOperands: Array<{ operand: CalcOperandSpec | null | undefined; index: number; tag: string }> = isAggregate
      ? operands.map((operand, index) => ({ operand, index, tag: inputTags[index] }))
      : [
        { operand: item.left_operand, index: 0, tag: leftInputTag },
        ...(item.right_operand ? [{ operand: item.right_operand, index: 1, tag: rightInputTag }] : []),
      ];
    const operandStatus: CalcOperandStatus[] = statusOperands.map(({ operand, index, tag }) => {
      const isConstant = operand?.source_kind === 2;
      return {
        index,
        input_tag: tag,
        ready: isConstant,
        reason: isConstant ? '' : '尚未收到输入数据',
        quality: isConstant ? 1 : 0,
        ts_ms: 0,
      };
    });
    const missingTags = operandStatus.filter((status) => !status.ready).map((status) => status.input_tag);
    return {
      config: clone(item),
      left_input_tag: leftInputTag,
      right_input_tag: rightInputTag,
      result_tag: `${item.item_name}/result`,
      input_tags: inputTags,
      operand_status: operandStatus,
      last_error: missingTags.length > 0
        ? `item_name=${item.item_name} 等待输入: ${missingTags.join(', ')} 尚未收到数据`
        : '',
    };
  });
}

function seedDemoData() {
  // Keep the browser adapter useful as a small, multi-protocol playground.
  // The records intentionally cover stopped/running states, serial/MQTT
  // transports, scalar points, block points, and cross-module routes.
  const iecConfig: Iec104LinkConfig = {
    conn_name: '调度中心-IEC104',
    communication_mode: 0,
    role: 1,
    local: { ip: '0.0.0.0', port: 2404 },
    remote: { ip: '127.0.0.1', port: 2404 },
    ca: 1,
    oa: 0,
    apci: { k: 12, w: 8, t0: 30, t1: 15, t2: 10, t3: 20 },
    point_batch_window_ms: 20,
    point_max_asdu_bytes: 240,
    point_use_standard_limit: true,
    point_dedupe: true,
    time_sync_tag: '时钟同步',
    station_role: 0,
    point_with_time: false,
  };
  iec104Links.set(iecConfig.conn_name, {
    config: iecConfig,
    runtime_generation: 'browser',
    mode_status: browserIec104Mode(null),
    conn_id: nextId(),
    state: IEC104_LINK_STATE.STOPPED,
    connection_state: 1,
    last_error: '',
  });
  iec104Tables.set(iecConfig.conn_name, {
    conn_name: iecConfig.conn_name,
    points: [
      { tag: '有功功率', ioa: 1001, point_type: 1, business_type: 2, remote_control_type: 1, command_execution_mode: 2, scale: 1, offset: 0, deadband: 0, scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0' },
      { tag: '无功功率', ioa: 1002, point_type: 1, business_type: 2, remote_control_type: 1, command_execution_mode: 2, scale: 1, offset: 0, deadband: 0, scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0' },
      { tag: '有功设定', ioa: 1101, point_type: 1, business_type: 3, remote_control_type: 1, command_execution_mode: 2, scale: 1, offset: 0, deadband: 0, scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0' },
      { tag: '运行状态', ioa: 2001, point_type: 2, business_type: 1, remote_control_type: 1, command_execution_mode: 2, scale: 1, offset: 0, deadband: 0, scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0' },
    ],
  });

  const iecSecondaryConfig: Iec104LinkConfig = {
    conn_name: '变电站-IEC104',
    communication_mode: 0,
    role: 2,
    local: { ip: '192.168.10.20', port: 2404 },
    remote: { ip: '192.168.10.11', port: 2404 },
    ca: 2,
    oa: 1,
    apci: { k: 10, w: 6, t0: 30, t1: 15, t2: 10, t3: 20 },
    point_batch_window_ms: 50,
    point_max_asdu_bytes: 253,
    point_use_standard_limit: true,
    point_dedupe: false,
    time_sync_tag: '变电站时钟同步',
    station_role: 2,
    point_with_time: true,
  };
  const iecSecondaryId = nextId();
  iec104Links.set(iecSecondaryConfig.conn_name, {
    config: iecSecondaryConfig,
    runtime_generation: 'browser',
    mode_status: browserIec104Mode(0),
    conn_id: iecSecondaryId,
    state: IEC104_LINK_STATE.RUNNING,
    connection_state: 3,
    last_error: '',
  });
  iec104Tables.set(iecSecondaryConfig.conn_name, {
    conn_name: iecSecondaryConfig.conn_name,
    points: [
      { tag: '全站有功', ioa: 3001, point_type: 1, business_type: 2, remote_control_type: 1, command_execution_mode: 2, scale: 1, offset: 0, deadband: 0.1, scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0.1' },
      { tag: '全站无功', ioa: 3002, point_type: 1, business_type: 2, remote_control_type: 1, command_execution_mode: 2, scale: 1, offset: 0, deadband: 0.1, scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0.1' },
      { tag: '母线电压', ioa: 3003, point_type: 1, business_type: 2, remote_control_type: 1, command_execution_mode: 2, scale: 0.001, offset: 0, deadband: 0.01, scale_decimal: '0.001', offset_decimal: '0', deadband_decimal: '0.01' },
      { tag: '断路器状态', ioa: 4001, point_type: 2, business_type: 1, remote_control_type: 1, command_execution_mode: 2, scale: 1, offset: 0, deadband: 0, scale_decimal: '1', offset_decimal: '0', deadband_decimal: '0' },
    ],
  });

  modbusMqtt = {
    host: '127.0.0.1',
    port: 1883,
    client_id: 'mskdsp-browser-modbus',
    username: 'demo',
    password: 'demo',
    keepalive_sec: 60,
    clean_session: true,
    connect_timeout_ms: 3000,
  };
  const modbusConfig: ModbusLinkConfig = {
    conn_name: '储能变流器-Modbus',
    serial: { device: '', baud_rate: 115200, data_bits: 8, parity: 1, stop_bits: 1, read_timeout_ms: 500 },
    device_id: 1,
    poll_interval_ms: 1000,
    address_base: 1,
    read_plan: { mode: 2, blocks: [{ function: 2, start: 40001, quantity: 8 }, { function: 3, start: 30001, quantity: 4 }] },
    transport_type: 2,
    serial_port: 'RS485-PCS',
    request_timeout_ms: 3000,
    serial_byte_timeout_ms: 100,
    serial_frame_timeout_ms: 100,
    serial_est_size: 256,
  };
  const modbusId = nextId();
  modbusLinks.set(modbusConfig.conn_name, {
    config: modbusConfig,
    conn_id: modbusId,
    state: 2,
    last_error: '',
    communication_state: COMMUNICATION_STATE.UNSPECIFIED,
  });
  modbusTables.set(modbusConfig.conn_name, {
    conn_name: modbusConfig.conn_name,
    points: [
      { tag: '储能有功', function: 2, address: 40001, data_type: 3, scale: 0.1, offset: 0, deadband: 0.2, reg_count: 2, word_order: 1, byte_order: 1, bit_index: null },
      { tag: '储能无功', function: 2, address: 40003, data_type: 3, scale: 0.1, offset: 0, deadband: 0.2, reg_count: 2, word_order: 1, byte_order: 1, bit_index: null },
      { tag: '储能荷电率', function: 3, address: 30001, data_type: 4, scale: 0.1, offset: 0, deadband: 0.1, reg_count: 1, word_order: 0, byte_order: 0, bit_index: null },
      { tag: '储能可用', function: 1, address: 1, data_type: 1, scale: 1, offset: 0, deadband: 0, reg_count: 1, word_order: 0, byte_order: 0, bit_index: null },
      { tag: '储能告警码', function: 3, address: 30002, data_type: 2, scale: 1, offset: 0, deadband: 0, reg_count: 1, word_order: 0, byte_order: 0, bit_index: null },
    ].map(normalizeBrowserModbusPoint),
  });

  const modbusSerialConfig: ModbusLinkConfig = {
    conn_name: '现场电表-Modbus',
    serial: { device: '/dev/ttyUSB0', baud_rate: 9600, data_bits: 8, parity: 1, stop_bits: 1, read_timeout_ms: 800 },
    device_id: 12,
    poll_interval_ms: 2000,
    address_base: 1,
    read_plan: { mode: 1, blocks: [] },
    transport_type: 1,
    serial_port: 'COM3',
    request_timeout_ms: 4000,
    serial_byte_timeout_ms: 150,
    serial_frame_timeout_ms: 200,
    serial_est_size: 128,
  };
  const modbusSerialId = nextId();
  modbusLinks.set(modbusSerialConfig.conn_name, {
    config: modbusSerialConfig,
    conn_id: modbusSerialId,
    state: 1,
    last_error: '',
    communication_state: COMMUNICATION_STATE.UNSPECIFIED,
  });
  modbusTables.set(modbusSerialConfig.conn_name, {
    conn_name: modbusSerialConfig.conn_name,
    points: [
      { tag: '电表电压', function: 3, address: 1, data_type: 4, scale: 0.1, offset: 0, deadband: 0.1, reg_count: 1, word_order: 0, byte_order: 0, bit_index: null },
      { tag: '电表电流', function: 3, address: 2, data_type: 4, scale: 0.01, offset: 0, deadband: 0.02, reg_count: 1, word_order: 0, byte_order: 0, bit_index: null },
      { tag: '电表电量', function: 3, address: 10, data_type: 3, scale: 0.01, offset: 0, deadband: 0.1, reg_count: 2, word_order: 1, byte_order: 1, bit_index: null },
    ].map(normalizeBrowserModbusPoint),
  });

  dlt645Mqtt = {
    host: '127.0.0.1',
    port: 1883,
    client_id: 'mskdsp-browser-dlt645',
    username: 'demo',
    password: 'demo',
    keepalive_sec: 60,
    clean_session: true,
    connect_timeout_ms: 3000,
  };
  const dltConfig: Dlt645LinkConfig = {
    conn_name: '一号电表-DLT645',
    protocol_variant: 1,
    meter_addr: '000000000001',
    device_no: '01',
    transport_type: 1,
    comm_mode: 3,
    poll_interval_ms: 3000,
    poll_item_interval_ms: 500,
    request_timeout_ms: 3000,
    serial_port: '',
    serial_baud_rate: 0,
    serial_data_bits: 0,
    serial_parity: 0,
    serial_stop_bits: 0,
    serial_byte_timeout_ms: 0,
    serial_frame_timeout_ms: 0,
    serial_est_size: 0,
  };
  const dltId = nextId();
  dlt645Links.set(dltConfig.conn_name, {
    config: dltConfig,
    conn_id: dltId,
    state: 2,
    last_error: '',
    communication_state: COMMUNICATION_STATE.UNSPECIFIED,
  });
  dlt645Tables.set(dltConfig.conn_name, {
    conn_name: dltConfig.conn_name,
    points: [
      { tag: '总有功电量', di: '00000000', data_len: 4, data_type: 4, access: 1, scale: 0.01, offset: 0, deadband: 0, byte_index: null, bit_index: null },
      { tag: '表计电压', di: '02010100', data_len: 2, data_type: 4, access: 1, scale: 0.1, offset: 0, deadband: 0.1, byte_index: null, bit_index: null },
      { tag: '表计电流', di: '02020100', data_len: 3, data_type: 4, access: 1, scale: 0.001, offset: 0, deadband: 0.01, byte_index: null, bit_index: null },
    ].map(normalizeBrowserDlt645Point),
    blocks: [{
      block_di: '00010000',
      block_data_len: 12,
      items: [
        { tag: 'A相功率', data_len: 4, data_type: 4, access: 1, scale: 0.001, offset: 0, deadband: 0.01, trim_right_space: null, byte_index: null, bit_index: null },
        { tag: 'B相功率', data_len: 4, data_type: 4, access: 1, scale: 0.001, offset: 0, deadband: 0.01, trim_right_space: null, byte_index: null, bit_index: null },
        { tag: 'C相功率', data_len: 4, data_type: 4, access: 1, scale: 0.001, offset: 0, deadband: 0.01, trim_right_space: null, byte_index: null, bit_index: null },
      ],
    }].map(normalizeBrowserDlt645Block),
  });

  const dltSerialConfig: Dlt645LinkConfig = {
    conn_name: '二号电表-DLT645',
    protocol_variant: 2,
    meter_addr: '000000000002',
    device_no: '02',
    transport_type: 1,
    comm_mode: 2,
    poll_interval_ms: 5000,
    poll_item_interval_ms: 800,
    request_timeout_ms: 5000,
    serial_port: '/dev/ttyUSB1',
    serial_baud_rate: 9600,
    serial_data_bits: 8,
    serial_parity: 1,
    serial_stop_bits: 1,
    serial_byte_timeout_ms: 200,
    serial_frame_timeout_ms: 500,
    serial_est_size: 128,
  };
  const dltSerialId = nextId();
  dlt645Links.set(dltSerialConfig.conn_name, {
    config: dltSerialConfig,
    conn_id: dltSerialId,
    state: 1,
    last_error: '',
    communication_state: COMMUNICATION_STATE.UNSPECIFIED,
  });
  dlt645Tables.set(dltSerialConfig.conn_name, {
    conn_name: dltSerialConfig.conn_name,
    points: [
      { tag: '二号表有功', di: '02030000', data_len: 3, data_type: 4, access: 1, scale: 0.001, offset: 0, deadband: 0.01, byte_index: null, bit_index: null },
      { tag: '二号表功率因数', di: '02060000', data_len: 2, data_type: 4, access: 1, scale: 0.001, offset: 0, deadband: 0.005, byte_index: null, bit_index: null },
    ].map(normalizeBrowserDlt645Point),
    blocks: [],
  });

  const agcConfig = normalizeAgcGroupConfigDecimalFields({
    setpoint_refresh_interval_seconds: 0,
    group_name: '储能有功控制',
    control_mode: 1,
    calculation_execution_period_seconds: 1,
    command_control_period_seconds: 4,
    p_cmd: { signal: { tag: '有功调度指令', unit: 'kW', scale: 1, offset: 0 }, mode: 0, delta_base: 0, base_tag: '' },
    strategy: { strategy_type: 'weighted' },
    members: [
      {
        member_name: '储能-1',
        controllable: true,
        capacity_kw: 100,
        weight: 1,
        min_kw: 0,
        max_kw: 100,
        p_meas: { tag: '储能1有功', unit: 'kW', scale: 1, offset: 0 },
        p_set: { signal: { tag: '储能1有功设定', unit: 'kW', scale: 1, offset: 0 }, mode: 0, delta_base: 0, base_tag: '' },
      },
    ],
    outputs: {
      p_total_meas: { tag: '总有功实测', unit: 'kW', scale: 1, offset: 0 },
      p_total_target: { tag: '总有功目标', unit: 'kW', scale: 1, offset: 0 },
      p_total_error: { tag: '总有功偏差', unit: 'kW', scale: 1, offset: 0 },
    },
  } as AgcGroupConfig);
  agcGroups.set(agcConfig.group_name, {
    config: agcConfig,
    conn_id: nextId(),
    state: 1,
    last_error: '',
    default_points: makeDefaultAgcPoints(),
    supports_setpoint_refresh_interval: true,
    function_enabled: true,
    remote_enabled: true,
  });

  const agcSecondaryConfig = normalizeAgcGroupConfigDecimalFields({
    setpoint_refresh_interval_seconds: 0,
    group_name: '风场有功控制',
    control_mode: 2,
    calculation_execution_period_seconds: 5,
    command_control_period_seconds: 10,
    p_cmd: { signal: { tag: '风场有功指令', unit: 'kW', scale: 1, offset: 0 }, mode: 2, delta_base: 3, base_tag: '风场有功基准' },
    strategy: { strategy_type: 'weighted' },
    members: [
      {
        member_name: '风机-1', controllable: true, capacity_kw: 250, weight: 2, min_kw: 20, max_kw: 250,
        p_meas: { tag: '风机1有功', unit: 'kW', scale: 1, offset: 0 },
        p_set: { signal: { tag: '风机1有功设定', unit: 'kW', scale: 1, offset: 0 }, mode: 1, delta_base: 0, base_tag: '' },
      },
      {
        member_name: '风机-2', controllable: false, capacity_kw: 180, weight: 1, min_kw: 0, max_kw: 180,
        p_meas: { tag: '风机2有功', unit: 'kW', scale: 1, offset: 0 },
        p_set: null,
      },
    ],
    outputs: {
      p_total_meas: { tag: '风场总有功', unit: 'kW', scale: 1, offset: 0 },
      p_total_target: { tag: '风场有功目标', unit: 'kW', scale: 1, offset: 0 },
      p_total_error: { tag: '风场有功偏差', unit: 'kW', scale: 1, offset: 0 },
    },
  } as AgcGroupConfig);
  agcGroups.set(agcSecondaryConfig.group_name, {
    config: agcSecondaryConfig,
    conn_id: nextId(),
    state: 2,
    last_error: '',
    default_points: makeDefaultAgcPoints(),
    supports_setpoint_refresh_interval: true,
    function_enabled: true,
    remote_enabled: true,
  });

  const avcConfig: AvcGroupConfig = {
    group_name: '变电站电压控制',
    control_mode: 2,
    calculation_execution_period_seconds: 2,
    command_control_period_seconds: 6,
    voltage_meas: { tag: '母线电压实测', unit: 'kV', scale: 1, offset: 0 },
    voltage_cmd: null,
    q_total_cmd: { signal: { tag: '总无功指令', unit: 'kVar', scale: 1, offset: 0 }, mode: 1, delta_base: 0, base_tag: '' },
    voltage_control: { kp: 80, deadband: 0.02 },
    strategy: { strategy_type: 'weighted' },
    members: [
      {
        member_name: '无功补偿-1', controllable: true, weight: 2, q_min_kvar: -500, q_max_kvar: 500,
        q_meas: { tag: '补偿装置1无功', unit: 'kVar', scale: 1, offset: 0 },
        q_set: { signal: { tag: '补偿装置1无功设定', unit: 'kVar', scale: 1, offset: 0 }, mode: 1, delta_base: 0, base_tag: '' },
      },
      {
        member_name: '无功补偿-2', controllable: true, weight: 1, q_min_kvar: -300, q_max_kvar: 300,
        q_meas: { tag: '补偿装置2无功', unit: 'kVar', scale: 1, offset: 0 },
        q_set: { signal: { tag: '补偿装置2无功设定', unit: 'kVar', scale: 1, offset: 0 }, mode: 2, delta_base: 2, base_tag: '' },
      },
    ],
  };
  avcGroups.set(avcConfig.group_name, {
    config: avcConfig,
    conn_id: nextId(),
    state: 2,
    last_error: '',
    default_points: makeDefaultAvcPoints(),
    function_enabled: true,
    remote_enabled: true,
  });

  const avcSecondaryConfig: AvcGroupConfig = {
    group_name: '园区电压控制',
    control_mode: 1,
    calculation_execution_period_seconds: 1,
    command_control_period_seconds: 4,
    voltage_meas: { tag: '园区母线电压', unit: 'kV', scale: 1, offset: 0 },
    voltage_cmd: null,
    q_total_cmd: { signal: { tag: '园区总无功指令', unit: 'kVar', scale: 1, offset: 0 }, mode: 1, delta_base: 0, base_tag: '' },
    voltage_control: { kp: 45, deadband: 0.05 },
    strategy: { strategy_type: 'weighted' },
    members: [{
      member_name: '园区补偿装置', controllable: true, weight: 1, q_min_kvar: -200, q_max_kvar: 200,
      q_meas: { tag: '园区补偿无功', unit: 'kVar', scale: 1, offset: 0 },
      q_set: { signal: { tag: '园区补偿无功设定', unit: 'kVar', scale: 1, offset: 0 }, mode: 1, delta_base: 0, base_tag: '' },
    }],
  };
  avcGroups.set(avcSecondaryConfig.group_name, {
    config: avcSecondaryConfig,
    conn_id: nextId(),
    state: 1,
    last_error: '',
    default_points: makeDefaultAvcPoints(),
    function_enabled: true,
    remote_enabled: true,
  });

  const calcConfig: CalcGroupConfig = {
    group_name: '计算示例',
    trigger_mode: 1,
    period_ms: 1000,
    items: [
      {
        item_name: '有功加常量',
        operator_kind: 1,
        left_operand: { source_kind: 1, constant: null },
        right_operand: { source_kind: 2, constant: { double_value: 5 } },
        operands: [],
      },
    ],
  };
  calcGroups.set(calcConfig.group_name, {
    config: calcConfig,
    conn_id: nextId(),
    state: 1,
    last_error: '',
    items: makeCalcItems(calcConfig),
  });

  const calcSecondaryConfig: CalcGroupConfig = {
    group_name: '遥测汇总',
    trigger_mode: 1,
    period_ms: 1000,
    items: [
      {
        item_name: '总有功',
        operator_kind: 9,
        left_operand: null,
        right_operand: null,
        operands: [
          { source_kind: 1, constant: null },
          { source_kind: 1, constant: null },
          { source_kind: 1, constant: null },
        ],
      },
      {
        item_name: '功率因数正常',
        operator_kind: 6,
        left_operand: { source_kind: 1, constant: null },
        right_operand: { source_kind: 2, constant: { bool_value: true } },
        operands: [],
      },
    ],
  };
  calcGroups.set(calcSecondaryConfig.group_name, {
    config: calcSecondaryConfig,
    conn_id: nextId(),
    state: 2,
    last_error: '',
    items: makeCalcItems(calcSecondaryConfig),
  });

  const endpoint = (moduleName: string, connName: string, connId: number, tag: string): DcRoute['src'] => ({
    module_name: moduleName,
    conn_name: connName,
    conn_id: connId,
    tag,
  });
  const agcId = agcGroups.get(agcConfig.group_name)?.conn_id ?? 0;
  const agcWindId = agcGroups.get(agcSecondaryConfig.group_name)?.conn_id ?? 0;
  const avcId = avcGroups.get(avcConfig.group_name)?.conn_id ?? 0;
  const avcParkId = avcGroups.get(avcSecondaryConfig.group_name)?.conn_id ?? 0;
  const calcId = calcGroups.get(calcConfig.group_name)?.conn_id ?? 0;
  const calcTelemetryId = calcGroups.get(calcSecondaryConfig.group_name)?.conn_id ?? 0;
  routes = [
    { src: endpoint('IEC104', iecConfig.conn_name, iec104Links.get(iecConfig.conn_name)?.conn_id ?? 0, '有功功率'), dst: endpoint('AGC', agcConfig.group_name, agcId, '有功调度指令') },
    { src: endpoint('ModbusRTU', modbusConfig.conn_name, modbusId, '储能有功'), dst: endpoint('AGC', agcSecondaryConfig.group_name, agcWindId, '风场有功指令') },
    { src: endpoint('IEC104', iecSecondaryConfig.conn_name, iecSecondaryId, '母线电压'), dst: endpoint('AVC', avcConfig.group_name, avcId, '母线电压实测') },
    { src: endpoint('DLT645', dltConfig.conn_name, dltId, '表计电压'), dst: endpoint('AVC', avcSecondaryConfig.group_name, avcParkId, '园区母线电压') },
    { src: endpoint('ModbusRTU', modbusConfig.conn_name, modbusId, '储能有功'), dst: endpoint('Calc', calcConfig.group_name, calcId, '有功加常量/left_input') },
    { src: endpoint('DLT645', dltConfig.conn_name, dltId, '总有功电量'), dst: endpoint('Calc', calcSecondaryConfig.group_name, calcTelemetryId, '总有功/input_1') },
    { src: endpoint('ModbusRTU', modbusSerialConfig.conn_name, modbusSerialId, '电表电量'), dst: endpoint('Calc', calcSecondaryConfig.group_name, calcTelemetryId, '总有功/input_2') },
    { src: endpoint('DLT645', dltConfig.conn_name, dltId, 'A相功率'), dst: endpoint('Calc', calcSecondaryConfig.group_name, calcTelemetryId, '总有功/input_3') },
    { src: endpoint('AGC', agcConfig.group_name, agcId, '总有功实测'), dst: endpoint('IEC104', iecConfig.conn_name, iec104Links.get(iecConfig.conn_name)?.conn_id ?? 0, '有功设定') },
  ];
}

seedDemoData();

export const browserApi: typeof tauriApi = {
  loadAppSettings: async () => clone(loadBrowserSettings()),
  migrateLegacyAppSettings: async (legacy: AppSettingsMap) => {
    const settings = loadBrowserSettings();
    for (const [key, value] of Object.entries(legacy)) {
      if (!(key in settings)) {
        settings[key] = clone(value);
      }
    }
    saveBrowserSettings(settings);
    return clone(settings);
  },
  saveAppSetting: async (key: string, value: unknown) => {
    const settings = loadBrowserSettings();
    settings[key] = clone(value);
    saveBrowserSettings(settings);
  },
  getRuntimePaths: async (): Promise<RuntimePaths> => ({
    executable_dir: 'browser-dev://',
    data_dir: 'browser-dev://localStorage',
    cache_dir: 'browser-dev://memory-cache',
    log_dir: 'browser-dev://console',
    workspaces_dir: 'browser-dev://workspaces',
    using_fallback: false,
  }),
  openRuntimeDirectory: async () => {
    throw new Error('浏览器开发模式不支持打开本地目录');
  },
  clearLowerUpdateCache: async () => {
    const removedFiles = browserCachedLowerPackages.size;
    browserCachedLowerPackages.clear();
    return { removed_files: removedFiles, reclaimed_bytes: 0 };
  },
  listCachedLowerUpdates: async (channel?: LowerUpdateChannel, platform: LowerUpdatePlatform = 'linux-arm64'): Promise<LowerUpdateCachedPackage[]> => {
    const channels = getLowerUpdateChannels(platform);
    if (channel && !channels.some((candidate) => candidate === channel)) throw new Error('所选架构不支持该下位机更新通道');
    const values = [...browserCachedLowerPackages.values()]
      .filter((item) => item.manifest.platform === platform && channels.some((candidate) => candidate === item.manifest.channel) && Boolean(item.manifest.image_id?.trim()));
    return clone(channel ? values.filter((item) => item.manifest.channel === channel) : values);
  },
  importLocalLowerUpdate: async (): Promise<LowerUpdateCachedPackage | null> => {
    throw new Error('导入本地下位机安装包仅桌面版可用');
  },

  setManagerAddr: async (addr: string) => {
    managerAddr = addr;
  },
  getModuleInfo: async () => clone(moduleInfos),
  getRunningModuleInfo: async () => [...runningModules].map(makeRunningInfo),
  startModule: async (moduleInfo: ModuleInfo) => {
    runningModules.add(moduleInfo.module_name);
  },
  stopModule: async (moduleInfo: ModuleInfo) => {
    if (moduleInfo.module_name !== 'ModuleManager') {
      runningModules.delete(moduleInfo.module_name);
    }
    if (moduleInfo.module_name === 'IEC104') {
      for (const [connName, link] of iec104Links) {
        iec104Periodic.remove(connName);
        iec104Simulation.delete(connName);
        link.state = IEC104_LINK_STATE.STOPPED;
        link.connection_state = 1;
        link.mode_status = browserIec104Mode(null);
      }
    }
  },

  getAppVersion: async () => '0.6.0-browser-dev',
  checkAppUpdate: async () => null,
  downloadAppUpdate: async (onEvent?: (event: AppUpdateDownloadEvent) => void) => {
    onEvent?.({ event: 'Started', data: { contentLength: 0 } });
    onEvent?.({ event: 'Finished' });
    throw new Error('浏览器开发模式不支持下载客户端更新');
  },
  installAppUpdate: async () => {
    throw new Error('浏览器开发模式不支持安装客户端更新');
  },
  downloadAndInstallAppUpdate: async () => {
    throw new Error('浏览器开发模式不支持下载安装客户端更新');
  },
  relaunchApp: async () => {},
  disposePendingAppUpdate: async () => {},
  checkLowerUpdate: async () => {
    throw new Error('浏览器开发模式不支持平台 gRPC 更新，请使用桌面上位机');
  },
  getLowerUpdateRuntimeInfo: async (): Promise<LowerUpdateRuntimeInfo> => ({
    container_name: 'mskdsp',
    exists: true,
    running: true,
    image_id: browserRunningLowerImageId,
  }),
  getLowerUpdateArchitecture: async (request: LowerUpdateRuntimeInfoRequest): Promise<LowerUpdateArchitecture> => {
    if (request.remote_target) throw new Error('远程更新需要桌面版上位机');
    return { os: 'Linux', architecture: 'aarch64', platform: 'linux-arm64' };
  },
  downloadLowerUpdate: async (): Promise<LowerUpdateDownloadResult> => {
    throw new Error('浏览器开发模式不支持平台 gRPC 下载，请使用桌面上位机');
  },
  uploadLowerUpdatePackage: async (
    request: LowerUpdateUploadRequest,
    onProgress?: (progress: LowerUpdateUploadProgress) => void,
  ): Promise<LowerUpdateUploadResult> => {
    if (request.remote_target) throw new Error('远程更新需要桌面版上位机');
    if (request.platform !== 'linux-arm64') throw new Error(`设备架构 linux-arm64 与安装包架构 ${request.platform} 不匹配，请选择匹配版本`);
    const remotePath = buildRemotePackagePath(request.install_dir, request.package_name);
    const totalBytes = request.package_size;
    onProgress?.({
      package_name: request.package_name,
      remote_path: remotePath,
      uploaded_bytes: 0,
      total_bytes: totalBytes,
      percent: 0,
      stage: 'started',
    });

    for (const percent of [25, 50, 75, 100]) {
      await sleep(120);
      onProgress?.({
        package_name: request.package_name,
        remote_path: remotePath,
        uploaded_bytes: Math.round((totalBytes * percent) / 100),
        total_bytes: totalBytes,
        percent,
        stage: percent === 100 ? 'finished' : 'uploading',
      });
    }

    return {
      package_name: request.package_name,
      remote_path: remotePath,
      uploaded_bytes: totalBytes,
    };
  },
  preflightLowerUpdateTask: async (_request: LowerUpdateRuntimeInfoRequest): Promise<void> => { void _request; throw new Error('远程更新需要桌面版上位机'); },
  submitLowerUpdateTask: async (_request: LowerUpdateTaskSubmitRequest): Promise<LowerUpdateTaskStatus> => { void _request; throw new Error('远程更新需要桌面版上位机'); },
  getLowerUpdateTask: async (_request: LowerUpdateTaskQueryRequest): Promise<LowerUpdateTaskStatus> => { void _request; throw new Error('远程更新需要桌面版上位机'); },
  closeLowerUpdateTask: async (_request: LowerUpdateTaskCloseRequest): Promise<void> => { void _request; throw new Error('远程更新需要桌面版上位机'); },
  installLowerUpdatePackage: async (request: LowerUpdateInstallRequest): Promise<LowerUpdateInstallResult> => {
    const remotePath = buildRemotePackagePath(request.install_dir, request.package_name);
    const command = `set -e; cd '${request.install_dir}' && chmod +x './${request.package_name}' && './${request.package_name}' start`;
    await sleep(500);
    if (browserRunningLowerImageId.trim().toLowerCase() === request.expected_image_id.trim().toLowerCase()) {
      return {
        package_name: request.package_name,
        remote_path: remotePath,
        command: '未执行安装命令，目标机已运行待安装构建',
        already_current: true,
        success: true,
        exit_code: 0,
        stdout: 'browser-dev: target already runs expected image\n',
        stderr: '',
      };
    }
    // 模拟安装当前请求的构建，避免另一架构的后台下载改变目标镜像。
    browserRunningLowerImageId = request.expected_image_id;
    return {
      package_name: request.package_name,
      remote_path: remotePath,
      command,
      already_current: false,
      success: true,
      exit_code: 0,
      stdout: 'browser-dev: install command simulated\n',
      stderr: '',
    };
  },
  // 浏览器开发模式不接触真实设备，也不模拟采集资料已就绪。
  prepareLowerBackupCollection: async (): Promise<boolean> => false,
  cleanupLowerUpdatePackages: async (request: LowerUpdateInstallRequest): Promise<LowerUpdatePackageCleanupResult> => {
    if (browserRunningLowerImageId.trim().toLowerCase() !== request.expected_image_id.trim().toLowerCase()) {
      throw new Error('目标机运行镜像与期望构建不一致，已停止清理历史安装包');
    }
    // 浏览器开发模式不删除文件，只返回与桌面接口一致的清理结果。
    return {
      remote_path: buildRemotePackagePath(request.install_dir, request.package_name),
      removed_files: 0,
      reclaimed_bytes: 0,
    };
  },
  reconnectLowerUpdateRuntime: async (request: LowerUpdateReconnectRequest): Promise<boolean> => {
    // 浏览器只模拟当前直连目标的刷新，不连接真实设备或切换目标。
    if (request.remote_target) return false;
    const host = /^.+@([^@:\s]+):\d+$/.exec(request.upload_account.trim())?.[1];
    return Boolean(host && host.toLowerCase() === managerAddr.split(':')[0].toLowerCase());
  },
  getLowerUpdatePassword: async (): Promise<string | null> => null,
  clearLowerUpdatePassword: async (): Promise<void> => {},
  // 开发浏览器不提供系统凭据库，禁止退回明文持久化。
  getRemoteLowerUpdateCredentials: async (): Promise<RemoteLowerUpdateCredentials | null> => null,
  saveRemoteLowerUpdateCredentials: async (): Promise<void> => { throw new Error('请在桌面上位机中保存远程设备密码'); },
  clearRemoteLowerUpdateCredentials: async (): Promise<void> => {},
  getLowerUpdateCredentials: async (): Promise<LowerUpdateCredentials> => ({ ssh_password: null, sudo_password: null }),
  saveLowerUpdateConnection: async (connection: LowerUpdateConnectionSettings): Promise<void> => {
    const safe = readLowerUpdateConnectionSettings(connection);
    if (!safe) throw new Error('下位机连接配置无效');
    const settings = loadBrowserSettings();
    // 浏览器开发模式只保存普通设置，不提供加密密码存储。
    const history = readLowerUpdateConnectionHistory(settings[LOWER_UPDATE_CONNECTION_HISTORY_SETTING_KEY], settings[LOWER_UPDATE_CONNECTION_SETTING_KEY]);
    settings[LOWER_UPDATE_CONNECTION_HISTORY_SETTING_KEY] = upsertLowerUpdateConnectionHistory(history, safe);
    settings[LOWER_UPDATE_CONNECTION_SETTING_KEY] = safe;
    saveBrowserSettings(settings);
  },
  clearLowerUpdateCredentials: async (uploadAccount: string): Promise<void> => {
    const settings = loadBrowserSettings();
    const previous = readLowerUpdateConnectionSettings(settings[LOWER_UPDATE_CONNECTION_SETTING_KEY]);
    const history = readLowerUpdateConnectionHistory(settings[LOWER_UPDATE_CONNECTION_HISTORY_SETTING_KEY], previous);
    settings[LOWER_UPDATE_CONNECTION_HISTORY_SETTING_KEY] = clearLowerUpdateConnectionHistoryRememberPassword(history, uploadAccount);
    if (previous && lowerUpdateCredentialAccountKey(previous.upload_account) === lowerUpdateCredentialAccountKey(uploadAccount)) {
      settings[LOWER_UPDATE_CONNECTION_SETTING_KEY] = { ...previous, remember_password: false };
    }
    saveBrowserSettings(settings);
  },

  iec104UpsertLink: async (config: Iec104LinkConfig, createOnly: boolean) =>
    upsertByName(iec104Links, config.conn_name, createOnly, (connId, previous) => {
      const oldMode = previous?.config?.communication_mode;
      const mode = resolveIec104Mode(config.communication_mode, oldMode);
      if (previous && previous.state !== IEC104_LINK_STATE.STOPPED && mode !== (oldMode ?? 0)) {
        throw new Error('请先手动停止链路，再切换通信模式。');
      }
      return {
        config: { ...clone(config), communication_mode: mode, soe_replay_enabled: config.soe_replay_enabled ?? false },
        runtime_generation: 'browser',
        mode_status: previous?.mode_status ?? browserIec104Mode(null),
        conn_id: connId,
        state: previous?.state ?? IEC104_LINK_STATE.STOPPED,
        connection_state: previous?.connection_state ?? 1,
        last_error: '',
      };
    }),
  iec104RenameLink: async (oldConnName: string, newConnName: string) => {
    const renamed = renameByName(iec104Links, oldConnName, newConnName);
    const table = iec104Tables.get(oldConnName);
    if (table) {
      iec104Tables.set(newConnName, { ...table, conn_name: newConnName });
      iec104Tables.delete(oldConnName);
    }
    const snapshot = iec104Simulation.get(oldConnName);
    if (snapshot) {
      iec104Simulation.set(newConnName, { ...snapshot, conn_name: newConnName });
      iec104Simulation.delete(oldConnName);
    }
    iec104Periodic.rename(oldConnName, newConnName);
    return renamed;
  },
  iec104GetLink: async (connName: string) => {
    const value = iec104Links.get(connName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到: ${connName}`);
    return clone(value);
  },
  iec104SetCommunicationMode: async (connName, connId, mode, expectedConfiguredMode, runtimeGeneration) => {
    const link = iec104Links.get(connName);
    if (!link?.config || link.conn_id !== connId || link.runtime_generation !== runtimeGeneration
      || link.config.communication_mode !== expectedConfiguredMode || !link.mode_status
      || (link.state !== IEC104_LINK_STATE.STOPPED && link.state !== IEC104_LINK_STATE.RUNNING)) {
      throw new Error('模拟连接或配置已变化，未切换通信模式。');
    }
    const selected = resolveIec104Mode(mode);
    link.config.communication_mode = selected;
    link.mode_status = browserIec104Mode(link.mode_status.active_mode == null ? null : selected, link.mode_status);
    return clone(link);
  },
  listAlarms: async () => ({ alarms: [], next_before_id: null, target_revision: managerAddr, target_label: managerAddr }),
  acknowledgeAlarm: async () => {
    throw new Error('浏览器开发模式没有设备告警可确认');
  },

  iec104ListLinks: async () => clone([...iec104Links.values()]),
  iec104ListLinkChanges: async () => fullLinkSnapshot(await browserApi.iec104ListLinks()),
  iec104DeleteLink: async (connName: string) => {
    deleteByName(iec104Links, connName);
    iec104Periodic.remove(connName);
    iec104Simulation.delete(connName);
  },
  iec104StartLink: async (connName: string) => {
    const value = iec104Links.get(connName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到 IEC104 连接: ${connName}`);
    value.state = IEC104_LINK_STATE.RUNNING;
    value.connection_state = 3;
    value.mode_status = browserIec104Mode(resolveIec104Mode(value.config?.communication_mode), value.mode_status);
  },
  iec104StopLink: async (connName: string) => {
    const value = iec104Links.get(connName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到 IEC104 连接: ${connName}`);
    value.state = IEC104_LINK_STATE.STOPPED;
    value.connection_state = 1;
    value.mode_status = browserIec104Mode(null, value.mode_status);
  },
  iec104UpsertPointTable: async (connName: string, points: Iec104Point[], replace: boolean) => {
    const previous = iec104Tables.get(connName)?.points ?? [];
    const normalizePoint = (point: Iec104Point): Iec104Point => ({
      ...point,
      business_type: inferIec104BusinessType(point),
      remote_control_type: point.remote_control_type || IEC104_REMOTE_CONTROL_TYPE_SINGLE,
      command_execution_mode: point.command_execution_mode || IEC104_COMMAND_EXECUTION_MODE_SELECT_EXECUTE,
      scale: Number(point.scale_decimal || point.scale),
      offset: Number(point.offset_decimal || point.offset),
      deadband: Number(point.deadband_decimal || point.deadband),
      scale_decimal: point.scale_decimal || String(point.scale),
      offset_decimal: point.offset_decimal || String(point.offset),
      deadband_decimal: point.deadband_decimal || String(point.deadband),
      fixed_value_enabled: point.fixed_value_enabled ?? false,
      fixed_value: point.fixed_value ?? 0,
    });
    const nextPoints = replace ? points : mergeByTag(previous, points);
    iec104Tables.set(connName, { conn_name: connName, points: clone(nextPoints.map(normalizePoint)) });
  },
  iec104GetPointTable: async (connName: string) => clone(iec104Tables.get(connName) ?? { conn_name: connName, points: [] }),
  iec104SendTimeSync: async () => {},
  iec104GenerateSimulationValues: async (connName: string, options: Iec104SimulationGenerateOptions): Promise<Iec104SimulationSnapshot> => {
    const table = iec104Tables.get(connName);
    if (!table || table.points.length === 0) throw new Error('浏览器开发模式 mock 点表为空');
    const tsMs = Date.now();
    let floatIndex = 0;
    const points = table.points
      .filter((point) => isIec104SimulationPoint(point) && !point.fixed_value_enabled)
      .sort((left, right) => left.ioa - right.ioa);
    if (points.length === 0) throw new Error('浏览器开发模式 mock 点表中没有可模拟的遥信或遥测点');
    const previous = iec104Simulation.get(connName);
    const previousBoolValues = new Map(
      (previous?.points ?? [])
        .filter((point) => point.point_type === 2 && point.bool_value != null)
        .map((point) => [point.tag, point.bool_value as boolean]),
    );
    if (options.boolMode === 'invert_current') {
      const missingTag = points.find(
        (point) => point.point_type === 2 && !previousBoolValues.has(point.tag),
      )?.tag;
      if (missingTag) {
        throw new Error(`浏览器开发模式 mock 没有遥信 ${missingTag} 的当前值`);
      }
    }
    const resolveBoolValue = (tag: string): boolean => {
      switch (options.boolMode) {
        case 'all_true':
          return true;
        case 'all_false':
          return false;
        case 'invert_current':
          return !previousBoolValues.get(tag);
        case 'random':
        default:
          return Math.random() >= 0.5;
      }
    };
    const snapshot: Iec104SimulationSnapshot = {
      conn_name: connName,
      points: points.map((point) => point.point_type === 2
        ? {
          tag: point.tag,
          point_type: point.point_type,
          bool_value: resolveBoolValue(point.tag),
          double_value: null,
          quality: 0,
          ts_ms: tsMs,
        }
        : { tag: point.tag, point_type: point.point_type, bool_value: null, double_value: options.mode === 'increment' ? 1 + floatIndex++ : Math.random() * 100, quality: 0, ts_ms: tsMs }),
    };
    iec104Simulation.set(connName, snapshot);
    console.info('IEC104 浏览器开发模式已生成模拟值', {
      connName,
      floatMode: options.mode,
      boolMode: options.boolMode,
      pointCount: snapshot.points.length,
    });
    return clone(snapshot);
  },
  iec104GetSimulationSnapshot: async (connName: string) => clone(iec104Simulation.get(connName) ?? { conn_name: connName, points: [] }),
  iec104SetSimulationValues: async (connName: string, points: Iec104ManualSimulationPoint[]) => {
    const snapshot = buildManualSimulationSnapshot(
      connName, iec104Links.get(connName)?.config, iec104Tables.get(connName)?.points ?? [], points, Date.now(),
    );
    iec104Simulation.set(connName, snapshot);
    return clone(snapshot);
  },
  iec104ApplySimulationValues: async (connName: string) => {
    if (!iec104Simulation.has(connName)) throw new Error('浏览器开发模式 mock 没有模拟值');
  },
  iec104ClearSimulationValues: async (connName: string) => {
    iec104Simulation.delete(connName);
    iec104Periodic.clear(connName);
  },
  iec104SetSimulationPeriodicReport: async (connName: string, enabled: boolean, intervalSeconds: number) => {
    const status = iec104Periodic.set(connName, enabled, intervalSeconds);
    console.info('IEC104 浏览器开发模式已设置模拟值周期上报', status);
    return status;
  },
  iec104GetSimulationPeriodicStatus: async (connName: string) => iec104Periodic.get(connName),
  iec104QuerySoe: async (query: Iec104SoeQuery): Promise<Iec104SoePage> => {
    const connName = query.conn_name.trim();
    if (!connName) throw new Error('SOE 查询必须指定连接');
    if (!iec104Links.has(connName)) throw new Error(`浏览器开发模式 mock 未找到 IEC104 连接: ${connName}`);

    const acknowledgedFilter = query.acknowledged_filter ?? 0;
    if (![0, 1, 2].includes(acknowledgedFilter)) {
      throw new Error(`SOE 确认状态筛选值非法: ${acknowledgedFilter}`);
    }
    const pageSize = query.page_size == null || query.page_size === 0 ? 100 : query.page_size;
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 8000) {
      throw new Error('SOE 分页大小必须在 1～8000 之间');
    }
    if (query.start_ts_ms != null && query.end_ts_ms != null && query.start_ts_ms > query.end_ts_ms) {
      throw new Error('SOE 查询起始时标不能晚于结束时标');
    }

    let events = iec104SoeEvents.get(connName);
    if (!events) {
      const boolPoints = (iec104Tables.get(connName)?.points ?? []).filter((point) => point.point_type === 2);
      const now = Date.now();
      // 生成超过默认页大小的样例，方便在浏览器开发模式验证翻页和导出全部。
      events = boolPoints.length === 0
        ? []
        : Array.from({ length: 120 }, (_, index) => {
            const point = boolPoints[index % boolPoints.length];
            return {
              event_sequence: index + 1,
              conn_name: connName,
              ioa: point.ioa,
              // 事件序号随时间递增，序号越大表示事件越新。
              state: index % 2 === 1,
              ts_ms: now - (119 - index) * 60_000,
              quality: 0,
              acknowledged: index % 3 !== 0,
            } satisfies Iec104SoeRecord;
          });
      iec104SoeEvents.set(connName, events);
    }
    const start = query.start_ts_ms ?? null;
    const end = query.end_ts_ms ?? null;
    const matchesFilters = (event: Iec104SoeRecord) =>
      (start == null || event.ts_ms >= start)
      && (end == null || event.ts_ms <= end)
      && (query.ioa == null || event.ioa === query.ioa)
      && (acknowledgedFilter === 0
        || (acknowledgedFilter === 1 ? event.acknowledged : !event.acknowledged));
    const allMatching = events.filter(matchesFilters);
    const filtered = allMatching
      .filter((event) => query.before_event_sequence == null || event.event_sequence < query.before_event_sequence)
      .sort((a, b) => b.event_sequence - a.event_sequence);
    const page = filtered.slice(0, pageSize);
    console.debug('IEC104 浏览器开发模式查询 SOE 历史', {
      connName,
      returnedCount: page.length,
      totalCount: allMatching.length,
      acknowledgedFilter,
      beforeEventSequence: query.before_event_sequence ?? null,
    });
    return {
      events: clone(page),
      has_more: filtered.length > page.length,
      next_event_sequence: page.length ? page[page.length - 1].event_sequence : null,
      total_count: allMatching.length,
      unacknowledged_count: allMatching.filter((event) => !event.acknowledged).length,
    };
  },

  iec61850ImportScl: async (modelName: string, sourceName: string, content: number[], validateOnly: boolean, replace: boolean): Promise<Iec61850ImportResult> => {
    if (!modelName.trim() || content.length === 0) throw new Error('浏览器开发模式 mock：模型名称和 SCL 文件内容不能为空');
    const summary: Iec61850ModelSummary = {
      model_name: modelName.trim(), source_name: sourceName || modelName, document_kind: 1,
      source_checksum: `browser-${content.length.toString(16)}`, ied_count: 1, logical_node_count: 12,
      data_attribute_count: 96, data_set_count: 4, report_control_count: 3, gse_control_count: 2,
      sampled_value_control_count: 1, external_reference_count: 8,
      ieds: [{ name: 'IED1', access_points: [{ name: 'AP1', has_server: true }, { name: 'AP2', has_server: false }] }],
      connected_access_points: [
        { ied_name: 'IED1', ap_name: 'AP1', subnetwork_name: 'NETA', network_type: '8-MMS' },
        { ied_name: 'IED1', ap_name: 'AP1', subnetwork_name: 'NETB', network_type: '8-MMS' },
      ],
    };
    if (!validateOnly) {
      if (!replace && iec61850Models.has(summary.model_name)) throw new Error(`浏览器开发模式 mock 已存在模型: ${summary.model_name}`);
      iec61850Models.set(summary.model_name, clone(summary));
      console.info('IEC61850 浏览器开发模式已保存模型目录', {
        modelName: summary.model_name,
        iedCount: summary.ieds.length,
      });
    }
    return { summary: clone(summary), issues: [] };
  },
  iec61850ListModels: async () => clone([...iec61850Models.values()]),
  iec61850DeleteModel: async (modelName: string) => {
    if ([...iec61850Ieds.values()].some((ied) => ied.config?.model_name === modelName)) throw new Error('模型仍被 IED 配置引用，无法删除');
    iec61850Models.delete(modelName);
  },
  iec61850UpsertIed: async (config: Iec61850IedConfig, createOnly: boolean): Promise<Iec61850IedInfo> => {
    if (!config.conn_name.trim() || !config.model_name.trim() || !config.ied_name.trim()) throw new Error('IED 连接名、模型名和 IED 名称不能为空');
    if (!iec61850Models.has(config.model_name)) throw new Error(`浏览器开发模式 mock 未找到模型: ${config.model_name}`);
    return upsertByName(iec61850Ieds, config.conn_name, createOnly, (connId, previous) => ({
      config: clone(config), conn_id: connId, state: previous?.state ?? 1, active_channel: previous?.active_channel ?? 0,
      channels: config.channels.map((item) => ({ config: clone(item), state: item.enabled ? 2 : 1, last_error: '' })),
      last_error: '', data_center_available: true,
    }));
  },
  iec61850GetIed: async (connName: string) => {
    const value = iec61850Ieds.get(connName); if (!value) throw new Error(`浏览器开发模式 mock 未找到 IED: ${connName}`); return clone(value);
  },
  iec61850ListIeds: async () => clone([...iec61850Ieds.values()]),
  iec61850DeleteIed: async (connName: string) => { iec61850Ieds.delete(connName); iec61850Mappings.delete(connName); },
  iec61850StartIed: async (connName: string) => setLinkState(iec61850Ieds, connName, 3),
  iec61850StopIed: async (connName: string) => setLinkState(iec61850Ieds, connName, 1),
  iec61850UpsertPointMappings: async (connName: string, points: Iec61850PointMapping[], replace: boolean) => {
    if (!iec61850Ieds.has(connName)) throw new Error(`浏览器开发模式 mock 未找到 IED: ${connName}`);
    const previous = iec61850Mappings.get(connName)?.points ?? [];
    const normalized = points.map(normalizeIec61850PointEngineeringFields);
    iec61850Mappings.set(connName, { conn_name: connName, points: clone(replace ? normalized : mergeByTag(previous, normalized)) });
  },
  iec61850GetPointMappings: async (connName: string) => clone(iec61850Mappings.get(connName) ?? { conn_name: connName, points: [] }),
  iec61850GetRuntimeStatistics: async (connName: string): Promise<Iec61850RuntimeStatistics> => {
    if (!iec61850Ieds.has(connName)) throw new Error(`浏览器开发模式 mock 未找到 IED: ${connName}`);
    return { conn_name: connName, mms_reports_received: 1248, mms_events_dropped: 0, mms_queue_high_watermark: 18, data_center_batches_published: 642, data_center_publish_failures: 0, goose_frames_received: 320, goose_frames_sent: 24, goose_frames_invalid: 0, goose_timeouts: 0, sv_frames_received: 12000, sv_frames_invalid: 0, sv_samples_dropped: 0, reconnect_count: 2, last_event_ts_ms: Date.now(), mms_values_unmapped: 3, mms_values_type_mismatch: 0, mms_values_invalid: 0, mms_values_deadband_filtered: 56, mms_values_oversized: 0, mms_reports_oversized: 0, mms_queue_bytes_high_watermark: 4096 };
  },

  modbusRtuUpdateConfig: async (mqtt: ModbusMqttConfig): Promise<ModbusUpdateConfigResponse> => {
    modbusMqtt = clone(mqtt);
    return { ok: true, message: '浏览器开发模式 mock 已保存 ModbusRTU MQTT 配置' };
  },
  modbusRtuGetConfig: async (): Promise<ModbusMqttConfigStatus> => ({
    configured: modbusMqtt !== null,
    mqtt: modbusMqtt ? clone(modbusMqtt) : null,
    message: modbusMqtt ? 'MQTT 配置已配置' : 'MQTT 配置未配置',
  }),
  modbusRtuUpsertLink: async (config: ModbusLinkConfig, createOnly: boolean) =>
    upsertByName(modbusLinks, config.conn_name, createOnly, (connId, previous) => ({
      config: clone(config),
      conn_id: connId,
      state: previous?.state ?? 1,
      last_error: modbusMqtt ? '' : '浏览器开发模式 mock 未连接真实 MQTT',
      communication_state: previous?.communication_state ?? COMMUNICATION_STATE.UNSPECIFIED,
    })),
  modbusRtuRenameLink: async (oldConnName: string, newConnName: string) =>
    renameByName(modbusLinks, oldConnName, newConnName),
  modbusRtuGetLink: async (connName: string) => {
    const value = modbusLinks.get(connName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到: ${connName}`);
    return clone(value);
  },
  modbusRtuListLinks: async () => clone([...modbusLinks.values()]),
  modbusRtuListLinkChanges: async () => fullLinkSnapshot(await browserApi.modbusRtuListLinks()),
  modbusRtuDeleteLink: async (connName: string) => deleteByName(modbusLinks, connName),
  modbusRtuStartLink: async (connName: string) => setLinkState(modbusLinks, connName, 2),
  modbusRtuStopLink: async (connName: string) => setLinkState(modbusLinks, connName, 1),
  getModbusRtuTemplateContext: async (connName) => ({
    table: await browserApi.modbusRtuGetPointTable(connName),
    link: await browserApi.modbusRtuGetLink(connName),
    runtime_generation: 'browser',
  }),
  applyModbusRtuTemplate: async (connName, points, options, expectedConfig, runtimeGeneration) => {
    if (runtimeGeneration !== 'browser') throw Error('下位机连接已变化');
    const link = await browserApi.modbusRtuGetLink(connName);
    if (JSON.stringify(link.config) !== JSON.stringify(expectedConfig)) throw Error('连接配置已变化');
    const running = link.state === 2;
    await browserApi.modbusRtuStopLink(connName);
    try { await browserApi.modbusRtuUpsertPointTable(connName, points, true, options); }
    finally { if (running) await browserApi.modbusRtuStartLink(connName); else await browserApi.modbusRtuStopLink(connName); }
    return { restart_error: null, read_plan_extended: false };
  },
  modbusRtuUpsertPointTable: async (connName: string, points: ModbusPoint[], replace: boolean, options?: ModbusPointTableSaveOptions) => {
    const oldTable = modbusTables.get(connName);
    const oldRevision = oldTable?.revision ?? '1';
    if (options && options.expected_revision !== oldRevision) throw Error('ABORTED: 点表版本已变化');
    const provenance = { revision: (BigInt(oldRevision) + 1n).toString(), template_bindings_json: options?.template_bindings_json ?? oldTable?.template_bindings_json ?? '' };
    const previous = modbusTables.get(connName)?.points ?? [];
    const nextPoints = replace ? points : mergeByTag(previous, points);
    modbusTables.set(connName, {
      conn_name: connName,
      points: clone(nextPoints.map(normalizeBrowserModbusPoint)),
      ...provenance,
    });
  },
  modbusRtuGetPointTable: async (connName: string) =>
    clone({ revision: '1', template_bindings_json: '', ...(modbusTables.get(connName) ?? { conn_name: connName, points: [] }) }),
  modbusRtuWritePoint: async (): Promise<ModbusRtuWriteResult> => ({
    status: 'not_sent',
    reason: '浏览器开发模式未连接下位机，未发送写点命令。请在桌面上位机中执行。',
    request_id: '',
  }),

  modbusTcpUpsertLink: async (config: ModbusTcpLinkConfig, createOnly: boolean) =>
    upsertByName(modbusTcpLinks, config.conn_name, createOnly, (connId, previous) => ({
      config: clone(config),
      conn_id: connId,
      state: previous?.state ?? 1,
      last_error: '',
    })),
  modbusTcpRenameLink: async (oldConnName: string, newConnName: string) => {
    const renamed = renameByName(modbusTcpLinks, oldConnName, newConnName);
    const table = modbusTcpTables.get(oldConnName);
    if (table) {
      modbusTcpTables.delete(oldConnName);
      modbusTcpTables.set(newConnName, { ...clone(table), conn_name: newConnName });
    }
    return renamed;
  },
  modbusTcpGetLink: async (connName: string) => {
    const value = modbusTcpLinks.get(connName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到: ${connName}`);
    return clone(value);
  },
  modbusTcpListLinks: async () => clone([...modbusTcpLinks.values()]),
  modbusTcpListLinkChanges: async () => fullLinkSnapshot(await browserApi.modbusTcpListLinks()),
  modbusTcpDeleteLink: async (connName: string) => {
    modbusTcpTables.delete(connName);
    return deleteByName(modbusTcpLinks, connName);
  },
  modbusTcpStartLink: async (connName: string) => setLinkState(modbusTcpLinks, connName, 2),
  modbusTcpStopLink: async (connName: string) => setLinkState(modbusTcpLinks, connName, 1),
  getModbusTcpTemplateContext: async (connName) => ({
    table: await browserApi.modbusTcpGetPointTable(connName),
    link: await browserApi.modbusTcpGetLink(connName),
    runtime_generation: 'browser',
  }),
  applyModbusTcpTemplate: async (connName, points, options, expectedConfig, runtimeGeneration) => {
    if (runtimeGeneration !== 'browser') throw Error('下位机连接已变化');
    const link = await browserApi.modbusTcpGetLink(connName);
    if (JSON.stringify(link.config) !== JSON.stringify(expectedConfig)) throw Error('连接配置已变化');
    const running = link.state === 2;
    await browserApi.modbusTcpStopLink(connName);
    try { await browserApi.modbusTcpUpsertPointTable(connName, points, true, options); }
    finally { if (running) await browserApi.modbusTcpStartLink(connName); else await browserApi.modbusTcpStopLink(connName); }
    return { restart_error: null, read_plan_extended: false };
  },
  modbusTcpUpsertPointTable: async (connName: string, points: ModbusPoint[], replace: boolean, options?: ModbusPointTableSaveOptions) => {
    const oldTable = modbusTcpTables.get(connName);
    const oldRevision = oldTable?.revision ?? '1';
    if (options && options.expected_revision !== oldRevision) throw Error('ABORTED: 点表版本已变化');
    const provenance = { revision: (BigInt(oldRevision) + 1n).toString(), template_bindings_json: options?.template_bindings_json ?? oldTable?.template_bindings_json ?? '' };
    const link = modbusTcpLinks.get(connName);
    if (!link) {
      throw new Error(`浏览器开发模式 mock 未找到: ${connName}`);
    }
    if (link.state === 2) {
      throw new Error('FAILED_PRECONDITION: 运行中的链路不能更新点表');
    }
    const previous = modbusTcpTables.get(connName)?.points ?? [];
    const nextPoints = (replace ? points : mergeByTag(previous, points)).map(normalizeBrowserModbusPoint);
    modbusTcpTables.set(connName, { conn_name: connName, points: nextPoints, ...provenance });
    if (nextPoints.length > 0) {
      setLinkState(modbusTcpLinks, connName, 2);
    }
  },
  modbusTcpGetPointTable: async (connName: string) =>
    clone({ revision: '1', template_bindings_json: '', ...(modbusTcpTables.get(connName) ?? { conn_name: connName, points: [] }) }),

  dlt645UpdateConfig: async (mqtt: Dlt645MqttConfig): Promise<Dlt645UpdateConfigResponse> => {
    dlt645Mqtt = clone(mqtt);
    return { ok: true, message: '浏览器开发模式 mock 已保存 DLT645 MQTT 配置' };
  },
  dlt645GetConfig: async (): Promise<Dlt645MqttConfigStatus> => ({
    configured: dlt645Mqtt !== null,
    mqtt: dlt645Mqtt ? clone(dlt645Mqtt) : null,
    message: dlt645Mqtt ? 'MQTT 配置已配置' : 'MQTT 配置未配置',
  }),
  dlt645UpsertLink: async (config: Dlt645LinkConfig, createOnly: boolean) =>
    upsertByName(dlt645Links, config.conn_name, createOnly, (connId, previous) => ({
      config: clone(config),
      conn_id: connId,
      state: previous?.state ?? 1,
      last_error: dlt645Mqtt ? '' : '浏览器开发模式 mock 未连接真实 MQTT',
      communication_state: previous?.communication_state ?? COMMUNICATION_STATE.UNSPECIFIED,
    })),
  dlt645RenameLink: async (oldConnName: string, newConnName: string) =>
    renameByName(dlt645Links, oldConnName, newConnName),
  dlt645GetLink: async (connName: string) => {
    const value = dlt645Links.get(connName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到: ${connName}`);
    return clone(value);
  },
  dlt645ListLinks: async () => clone([...dlt645Links.values()]),
  dlt645ListLinkChanges: async () => fullLinkSnapshot(await browserApi.dlt645ListLinks()),
  dlt645DeleteLink: async (connName: string) => deleteByName(dlt645Links, connName),
  dlt645StartLink: async (connName: string) => setLinkState(dlt645Links, connName, 2),
  dlt645StopLink: async (connName: string) => setLinkState(dlt645Links, connName, 1),
  dlt645UpsertPointTable: async (connName: string, points: Dlt645Point[], blocks: Dlt645Block[], replace: boolean) => {
    const previous = dlt645Tables.get(connName) ?? { conn_name: connName, points: [], blocks: [] };
    const nextPoints = replace ? points : mergeByTag(previous.points, points);
    const nextBlocks = replace ? blocks : [...previous.blocks, ...blocks];
    dlt645Tables.set(connName, {
      conn_name: connName,
      points: clone(nextPoints.map(normalizeBrowserDlt645Point)),
      blocks: clone(nextBlocks.map(normalizeBrowserDlt645Block)),
    });
  },
  dlt645GetPointTable: async (connName: string) =>
    clone(dlt645Tables.get(connName) ?? { conn_name: connName, points: [], blocks: [] }),

  dcListConnections: async (includeTagCounts = false) => {
    const connections = clone(listConnections());
    if (includeTagCounts) {
      for (const connection of connections) connection.tag_count = tagsForConnection(connection.conn_id).length;
    }
    return connections;
  },
  dcGetOrCreateConnection: async (moduleName: string, connName: string) => {
    const existing = listConnections().find((item) => item.module_name === moduleName && item.conn_name === connName);
    if (existing) return clone(existing);
    const created = connectionInfo(moduleName, connName, nextId());
    dataCenterExtraConnections.set(`${moduleName}\u0000${connName}`, created);
    return clone(created);
  },
  dcGetConnTags: async (connId: number): Promise<DcConnTags> => ({ conn_id: connId, tags: tagsForConnection(connId) }),
  dcUpsertConnTags: async (connId: number, tags: string[], replace: boolean) => {
    const previous = dataCenterExtraTags.get(connId) ?? [];
    dataCenterExtraTags.set(connId, replace ? clone(tags) : [...new Set([...previous, ...tags])]);
  },
  dcListRoutes: async (srcConnId: number, srcTag: string, dstConnId: number, dstTag: string) =>
    clone(routes.filter((route) => {
      const srcMatches = !srcConnId || route.src.conn_id === srcConnId;
      const dstMatches = !dstConnId || route.dst.conn_id === dstConnId;
      const srcTagMatches = !srcTag || route.src.tag === srcTag;
      const dstTagMatches = !dstTag || route.dst.tag === dstTag;
      return srcMatches && dstMatches && srcTagMatches && dstTagMatches;
    })),
  dcUpsertRoutes: async (nextRoutes: DcRoute[], replace: boolean) => {
    const mergedRoutes = replace ? clone(nextRoutes) : [...routes, ...nextRoutes];
    const uniqueRoutes = new Map<string, DcRoute>();
    for (const route of mergedRoutes) {
      const key = JSON.stringify({
        src: {
          module_name: route.src.module_name,
          conn_name: route.src.conn_name,
          tag: route.src.tag,
        },
        dst: {
          module_name: route.dst.module_name,
          conn_name: route.dst.conn_name,
          tag: route.dst.tag,
        },
      });
      uniqueRoutes.set(key, route);
    }
    routes = clone([...uniqueRoutes.values()]);
  },
  dcDeleteRoutes: async (deleteRoutes: DcRoute[]) => {
    const keys = new Set(deleteRoutes.map((route) => JSON.stringify(route)));
    routes = routes.filter((route) => !keys.has(JSON.stringify(route)));
  },
  dcGetLatest: getLatestUpdates,
  dcGetSourceLatest: getSourceLatestUpdates,
  dcReadVisiblePoints: async (connId, tags, destination) => {
    const updates = tags.length === 0 ? [] : destination
      ? (await getLatestUpdates(connId, tags)).map((point) => ({
        conn_id: point.dst_conn_id, tag: point.dst_tag, value: point.value,
        quality: point.quality, quality_flags: point.quality_flags, ts_ms: point.ts_ms, sequence: 0,
      }))
      : await getSourceLatestUpdates(connId, tags);
    return { full: true, cursor: '', updates, removed: [], times: [] };
  },
  getDataBusThroughputSnapshot: getBrowserThroughputSnapshot,

  calcUpsertGroup: async (config: CalcGroupConfig, createOnly: boolean) => {
    const previous = calcGroups.get(config.group_name);
    ensureUnique(createOnly, Boolean(previous), config.group_name);
    const normalizedConfig: CalcGroupConfig = {
      ...config,
      trigger_mode: config.trigger_mode ?? 0,
      period_ms: config.period_ms ?? 0,
    };
    const value: CalcGroupInfo = {
      config: clone(normalizedConfig),
      conn_id: previous?.conn_id ?? nextId(),
      state: previous?.state ?? 1,
      last_error: '',
      items: makeCalcItems(normalizedConfig),
    };
    calcGroups.set(config.group_name, value);
    return clone(value);
  },
  calcRenameGroup: async (oldGroupName: string, newGroupName: string) => {
    const value = calcGroups.get(oldGroupName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到: ${oldGroupName}`);
    if (calcGroups.has(newGroupName)) throw new Error(`浏览器开发模式 mock 已存在: ${newGroupName}`);
    calcGroups.delete(oldGroupName);
    const renamed = clone(value);
    if (renamed.config) renamed.config.group_name = newGroupName;
    calcGroups.set(newGroupName, renamed);
    return clone(renamed);
  },
  calcGetGroup: async (groupName: string) => {
    const value = calcGroups.get(groupName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到: ${groupName}`);
    return clone(value);
  },
  calcListGroups: async () => clone([...calcGroups.values()]),
  calcDeleteGroup: async (groupName: string) => deleteByName(calcGroups, groupName),
  calcStartGroup: async (groupName: string) => setLinkState(calcGroups, groupName, 2),
  calcStopGroup: async (groupName: string) => setLinkState(calcGroups, groupName, 1),

  controlOrchestratorUpsertSequence: async (config: ControlOrchestratorWorkflowConfig, createOnly: boolean) => {
    if (createOnly && controlOrchestratorSequences.has(config.sequence_name)) {
      throw new Error(`浏览器开发模式 mock 已存在: ${config.sequence_name}`);
    }
    const normalized = clone(config);
    controlOrchestratorSequences.set(normalized.sequence_name, normalized);
    return clone(normalized);
  },
  controlOrchestratorGetSequence: async (sequenceName: string) => {
    const config = controlOrchestratorSequences.get(sequenceName);
    if (!config) throw new Error(`浏览器开发模式 mock 未找到: ${sequenceName}`);
    return clone(config);
  },
  controlOrchestratorListSequences: async () => clone([...controlOrchestratorSequences.values()]),
  controlOrchestratorDeleteSequence: async (sequenceName: string) => {
    if (!controlOrchestratorSequences.delete(sequenceName)) {
      throw new Error(`浏览器开发模式 mock 未找到: ${sequenceName}`);
    }
  },
  controlOrchestratorExecuteSequence: async (
    request: ControlOrchestratorExecuteRequest,
  ): Promise<ControlOrchestratorExecuteResponse> => {
    const config = controlOrchestratorSequences.get(request.sequence_name);
    if (!config) throw new Error(`浏览器开发模式 mock 未找到: ${request.sequence_name}`);
    return {
      accepted: true,
      executed_steps: config.steps.length,
      failed_step_index: 0,
      failed_step_name: '',
      reason: '浏览器开发模式 mock 已接受执行',
      failed_command_status: 0,
    };
  },

  executeAgvcSetpoint: async () => {
    throw new Error('浏览器开发模式未连接下位机，请在桌面上位机中下发调节指令。');
  },

  agcUpsertGroup: async (config: AgcGroupConfig, createOnly: boolean) => {
    const normalizedConfig = normalizeAgcGroupConfigDecimalFields({
      ...config,
      setpoint_refresh_interval_seconds: config.setpoint_refresh_interval_seconds ?? 0,
      control_mode: config.control_mode ?? 1,
      calculation_execution_period_seconds: config.calculation_execution_period_seconds ?? 1,
      command_control_period_seconds: config.command_control_period_seconds ?? 4,
    });
    const previous = agcGroups.get(normalizedConfig.group_name);
    ensureUnique(createOnly, Boolean(previous), normalizedConfig.group_name);
    const value: AgcGroupInfo = {
      config: clone(normalizedConfig),
      conn_id: previous?.conn_id ?? nextId(),
      state: previous?.state ?? 0,
      last_error: '',
      default_points: previous?.default_points ?? makeDefaultAgcPoints(),
      supports_setpoint_refresh_interval: true,
      function_enabled: previous?.function_enabled ?? true,
      remote_enabled: previous?.remote_enabled ?? true,
    };
    agcGroups.set(normalizedConfig.group_name, value);
    return clone(value);
  },
  agcGetGroup: async (groupName: string) => {
    const value = agcGroups.get(groupName);
    if (!value) throw new Error(`浏览器开发模式 mock 未找到: ${groupName}`);
    return clone({
      ...value,
      config: value.config ? normalizeAgcGroupConfigDecimalFields(value.config) : null,
    });
  },
  agcListGroups: async () => clone([...agcGroups.values()].map((group) => ({
    ...group,
    config: group.config ? normalizeAgcGroupConfigDecimalFields(group.config) : null,
  }))),
  agcDeleteGroup: async (groupName: string) => deleteByName(agcGroups, groupName),
  agcStartGroup: async (groupName: string) => setLinkState(agcGroups, groupName, 2),
  agcStopGroup: async (groupName: string) => setLinkState(agcGroups, groupName, 1),
  agcSetRemoteOperation: async (groupName: string, remoteEnabled: boolean) => {
    const group = agcGroups.get(groupName);
    if (!group || group.state === 3) throw new Error('AGC 控制组不存在或处于待删除状态。');
    group.remote_enabled = remoteEnabled;
    return clone(group);
  },
  agcStartTuning: async (groupName: string, config: AgcTuningConfig): Promise<AgcTuningStatus> => {
    const normalizedConfig = normalizeAgcTuningConfigDecimalFields(config);
    const target = resolveAgcDecimalText(
      normalizedConfig,
      'target_lower_kw',
      'target_lower_kw_decimal',
    );
    const status: AgcTuningStatus = {
      group_name: groupName,
      state: 2,
      direction: 1,
      completed_up_tests: 0,
      completed_down_tests: 0,
      started_at_ms: Date.now(),
      elapsed_ms: 0,
      current_target_kw: Number(target),
      current_target_kw_decimal: target,
      current_total_meas_kw: 0,
      current_total_meas_kw_decimal: '0',
      target_entry_elapsed_seconds: 0,
      stable_elapsed_seconds: 0,
      last_error: '',
      candidate_profile: null,
    };
    agcTuningStatuses.set(groupName, status);
    return clone(normalizeAgcTuningStatusDecimalFields(status));
  },
  agcStopTuning: async (groupName: string): Promise<AgcTuningStatus> => {
    const status = agcTuningStatuses.get(groupName) ?? {
      group_name: groupName, state: 1, direction: 0, completed_up_tests: 0, completed_down_tests: 0,
      started_at_ms: 0, elapsed_ms: 0, current_target_kw: 0, current_total_meas_kw: 0,
      current_target_kw_decimal: '0', current_total_meas_kw_decimal: '0',
      target_entry_elapsed_seconds: 0, stable_elapsed_seconds: 0, last_error: '', candidate_profile: null,
    };
    status.state = 4;
    status.last_error = '浏览器开发模式未执行真实调试';
    agcTuningStatuses.set(groupName, status);
    return clone(normalizeAgcTuningStatusDecimalFields(status));
  },
  agcGetTuningStatus: async (groupName: string): Promise<AgcTuningStatus> => {
    const status = agcTuningStatuses.get(groupName) ?? {
      group_name: groupName, state: 1, direction: 0, completed_up_tests: 0, completed_down_tests: 0,
      started_at_ms: 0, elapsed_ms: 0, current_target_kw: 0, current_total_meas_kw: 0,
      current_target_kw_decimal: '0', current_total_meas_kw_decimal: '0',
      target_entry_elapsed_seconds: 0, stable_elapsed_seconds: 0, last_error: '', candidate_profile: null,
    };
    if (status.state === 2 && status.started_at_ms > 0) {
      status.elapsed_ms = Math.max(0, Date.now() - status.started_at_ms);
    }
    return clone(normalizeAgcTuningStatusDecimalFields(status));
  },
  agcGetControlProfile: async (groupName: string): Promise<AgcControlProfile> => normalizeAgcControlProfileDecimalFields({
    group_name: groupName,
    members: [],
    version: 0,
    confirmed_at_ms: 0,
  }),
  agcConfirmControlProfile: async (profile: AgcControlProfile): Promise<AgcControlProfile> => (
    clone(normalizeAgcControlProfileDecimalFields(profile))
  ),

  avcUpsertGroup: async (config: AvcGroupConfig, createOnly: boolean) => {
    const normalizedConfig: AvcGroupConfig = {
      ...config,
      control_mode: config.control_mode ?? 1,
      calculation_execution_period_seconds: config.calculation_execution_period_seconds ?? 1,
      command_control_period_seconds: config.command_control_period_seconds ?? 4,
    };
    const previous = avcGroups.get(normalizedConfig.group_name);
    ensureUnique(createOnly, Boolean(previous), normalizedConfig.group_name);
    const value: AvcGroupInfo = {
      config: clone(normalizedConfig),
      conn_id: previous?.conn_id ?? nextId(),
      state: previous?.state ?? 0,
      last_error: '',
      default_points: previous?.default_points ?? makeDefaultAvcPoints(),
      function_enabled: previous?.function_enabled ?? true,
      remote_enabled: previous?.remote_enabled ?? true,
    };
    avcGroups.set(normalizedConfig.group_name, value);
    return clone(value);
  },
  avcRenameGroup: async (oldGroupName: string, newGroupName: string) => {
    const value = avcGroups.get(oldGroupName);
    if (!value) {
      throw new Error(`浏览器开发模式 mock 未找到: ${oldGroupName}`);
    }
    if (avcGroups.has(newGroupName)) {
      throw new Error(`浏览器开发模式 mock 已存在: ${newGroupName}`);
    }
    avcGroups.delete(oldGroupName);
    const renamed = clone(value);
    if (renamed.config) {
      renamed.config.group_name = newGroupName;
    }
    renamed.default_points = makeDefaultAvcPoints();
    avcGroups.set(newGroupName, renamed);
    return clone(renamed);
  },
  avcGetGroup: async (groupName: string) => clone(requireAvcGroup(groupName)),
  avcGetLocalVoltagePolicy: async (groupName: string) =>
    avcLocalVoltagePolicyInfo(requireAvcGroup(groupName.trim())),
  avcApplyLocalVoltagePolicy: async (groupName: string, policy: AvcLocalVoltagePolicy) => {
    const group = requireAvcGroup(groupName.trim());
    if (group.state !== 2 || group.remote_enabled) {
      throw new Error('AVC 控制组必须运行且处于就地模式才能应用策略。');
    }
    const { error } = validateAvcLocalVoltagePolicy(policy);
    if (error) throw new Error(error);
    avcLocalVoltagePolicies.set(group.conn_id, clone(policy));
    return avcLocalVoltagePolicyInfo(group);
  },
  avcListGroups: async () => clone([...avcGroups.values()]),
  avcDeleteGroup: async (groupName: string) => {
    const group = avcGroups.get(groupName);
    if (group) avcLocalVoltagePolicies.delete(group.conn_id);
    deleteByName(avcGroups, groupName);
  },
  avcStartGroup: async (groupName: string) => setLinkState(avcGroups, groupName, 2),
  avcStopGroup: async (groupName: string) => setLinkState(avcGroups, groupName, 1),
  avcSetRemoteOperation: async (groupName: string, remoteEnabled: boolean) => {
    const group = requireAvcGroup(groupName);
    if (group.state === 3) throw new Error('AVC 控制组处于待删除状态。');
    group.remote_enabled = remoteEnabled;
    return clone(group);
  },

  saveFullConfigExport: async (filePath: string, snapshot: FullConfigExportSnapshot) => {
    const key = filePath || 'browser-dev-export.json';
    exportSnapshots.set(key, clone(snapshot));
    return key;
  },
  saveVerticalSecurityScript: async (filePath: string, content: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filePath.split(/[\\/]/).pop() || 'mskdsp-vertical-security.sh';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    return filePath;
  },
  getVerticalSecurityAccessCapabilities: async (): Promise<VerticalSecurityAccessCapabilities> => ({
    remote_ip_available: false,
    remote_ip_reason: '浏览器模式不能检测平台远程通路，请使用桌面版上位机。',
  }),
  checkVerticalSecurityAccess: async (request: VerticalSecurityAccessRequest): Promise<VerticalSecurityAccessResult> => ({
    mode: request.mode,
    target_ip: '11.22.33.44',
    device_id: request.mode === 'remote' ? request.device_id ?? null : null,
    state: 'unsupported',
    session_id: null,
    checked_at_ms: Date.now(),
    steps: [{
      id: request.mode === 'remote' ? 'remote_network' : 'computer_network',
      name: request.mode === 'remote' ? '网络访问连接' : '电脑网络',
      state: 'unsupported',
      message: request.mode === 'remote'
        ? '浏览器模式不能检测平台远程通路，平台在线或 SSH 可达不代表纵密管理通路可用。'
        : '浏览器开发模式不能检查本机网络，请在 Windows 桌面版中执行直连检查。',
    }],
  }),
  closeVerticalSecurityAccess: async (_sessionId: string): Promise<void> => {
    void _sessionId;
    throw new Error('当前版本没有可关闭的纵密网络访问会话');
  },
  configureVerticalSecurityAccessPath: async (request: VerticalSecurityAccessPathRequest): Promise<VerticalSecurityAccessPathResult> => {
    void request;
    return {
      target_ip: '11.22.33.44',
      applied: false,
      exit_code: null,
      message: '浏览器模式不能配置 DSP 维护通路，请使用桌面版上位机。',
      steps: [{ id: 'configure_path', name: '配置访问通路', state: 'unsupported', message: '尚未执行设备网络配置。' }],
    };
  },
  getVerticalSecurityLoginCapabilities: async (): Promise<VerticalSecurityLoginCapabilities> => ({
    direct_available: false,
    remote_available: false,
    password_change_available: false,
    reason: '浏览器模式无法建立纵密证书连接，请使用桌面版上位机。',
  }),
  getVerticalSecurityCertificateProfile: async (): Promise<VerticalSecurityCertificateProfile> => ({
    configured: false,
    client_certificate_path: null,
    trust_certificate_path: null,
    server_name: null,
  }),
  useBuiltinVerticalSecurityCertificates: async (mode: VerticalSecurityBuiltinCertificateMode = 'auto'): Promise<VerticalSecurityCertificateProfile> => {
    void mode;
    throw new Error('浏览器模式不能加载桌面端内置纵密证书。');
  },
  configureVerticalSecurityCertificateProfile: async (request: VerticalSecurityCertificateRequest): Promise<VerticalSecurityCertificateProfile> => {
    void request;
    throw new Error('浏览器模式无法配置纵密客户端证书，请使用桌面版上位机。');
  },
  selectVerticalSecurityCertificate: async (kind: 'client' | 'trust'): Promise<string | null> => {
    void kind;
    throw new Error('浏览器模式不支持选择桌面端纵密证书。');
  },
  getVerticalSecurityLoginLocks: async (): Promise<VerticalSecurityLoginLock[]> => [],
  loginVerticalSecurity: async (request: VerticalSecurityLoginRequest): Promise<VerticalSecurityLoginResult> => ({
    request_id: request.request_id,
    state: 'unsupported',
    code: 'browser_unsupported',
    message: '浏览器模式没有建立纵密会话，请使用桌面版上位机。',
    target_ip: '11.22.33.44',
    mode: request.mode,
    device_id: request.mode === 'remote' ? request.device_id ?? null : null,
    session_id: null,
    challenge_id: null,
    username: null,
    role: null,
    lock_seconds: null,
    last_login_at: null,
    device_version: null,
    steps: [],
  }),
  loginVerticalSecurityManual: async (request: VerticalSecurityManualLoginRequest): Promise<VerticalSecurityLoginResult> => {
    void request;
    throw new Error('浏览器模式不能登录纵密装置，请使用桌面版上位机。');
  },
  getVerticalSecurityCredentialStatus: async (request: VerticalSecurityCredentialRequest): Promise<VerticalSecurityCredentialStatus> => {
    void request;
    return { state: 'unavailable', message: '浏览器模式无法读取纵密凭据状态。', binding: null, revision: null, device_id: null };
  },
  resetVerticalSecurityCredentials: async (request: VerticalSecurityCredentialResetRequest): Promise<VerticalSecurityCredentialStatus> => {
    void request;
    throw new Error('浏览器模式不能清除纵密绑定，请使用桌面版上位机。');
  },
  loginVerticalSecurityOneClick: async (request: VerticalSecurityOneClickLoginRequest): Promise<VerticalSecurityLoginResult> => ({
    request_id: request.request_id,
    state: 'unsupported',
    code: 'browser_unsupported',
    message: '浏览器模式没有建立纵密会话，请使用桌面版上位机。',
    target_ip: '11.22.33.44',
    mode: request.mode,
    device_id: request.mode === 'remote' ? request.device_id ?? null : null,
    session_id: null,
    challenge_id: null,
    username: null,
    role: null,
    lock_seconds: null,
    last_login_at: null,
    device_version: null,
    steps: [],
  }),
  cancelVerticalSecurityLogin: async (requestId: string): Promise<void> => { void requestId; },
  exportVerticalSecurityActivation: async (challengeId: string, request: VerticalSecurityActivationExportRequest): Promise<void> => {
    void challengeId; void request;
    throw new Error('请在桌面端导出纵密激活申请。');
  },
  importVerticalSecurityActivation: async (challengeId: string, licensePath: string): Promise<void> => {
    void challengeId; void licensePath;
    throw new Error('请在桌面端导入纵密 License。');
  },
  selectVerticalSecurityActivationFile: async (kind: VerticalSecurityActivationFileKind): Promise<string | null> => {
    void kind;
    throw new Error('请在桌面端选择纵密激活文件。');
  },
  selectVerticalSecurityActivationOutput: async (): Promise<string | null> => {
    throw new Error('请在桌面端保存纵密激活申请。');
  },
  isVerticalSecurityLoginActive: async (connectionId: string): Promise<boolean> => { void connectionId; return false; },
  logoutVerticalSecurity: async (sessionId: string): Promise<void> => {
    void sessionId;
    throw new Error('浏览器模式没有可退出的纵密会话。');
  },
  runVerticalSecurityOperator: async (): Promise<import('./types').VerticalSecurityOperatorResult> => {
    throw new Error('浏览器模式不支持纵密配置，请使用桌面版上位机。');
  },
  runVerticalSecurityAdmin: async (request: VerticalSecurityAdminRequest): Promise<VerticalSecurityAdminResult> => {
    void request;
    throw new Error('浏览器模式不支持纵密管理员业务，请使用桌面版上位机。');
  },
  chooseVerticalSecurityCertificateFile: async (): Promise<VerticalSecurityCertificateFile | null> => {
    throw new Error('浏览器模式不支持选择纵密装置证书，请使用桌面版上位机。');
  },
  saveVerticalSecurityFile: async (file: VerticalSecurityCertificateFile): Promise<string | null> => {
    void file;
    throw new Error('浏览器模式不支持导出纵密文件，请使用桌面版上位机。');
  },
  getVerticalSecuritySimIp: async (): Promise<string | null> => null,
  getVerticalSecurityNetwork: async (_request: import('./types').VerticalSecurityNetworkRequest): Promise<import('./types').VerticalSecurityNetworkSnapshot> => {
    void _request;
    throw new Error('浏览器模式无法读取 DSP 已部署脚本，请使用桌面上位机。');
  },
  changeVerticalSecurityPassword: async (request: VerticalSecurityPasswordChangeRequest): Promise<VerticalSecurityPasswordChangeResult> => {
    void request;
    return { changed: false, message: '浏览器模式不能修改纵密装置密码。' };
  },
  deployVerticalSecurityScript: async (
    request: VerticalSecurityDeployRequest,
  ): Promise<VerticalSecurityDeployResult> => ({
    remote_path: `${request.install_dir.replace(/\/+$/, '') || '/'}/mskdsp-vertical-security.sh`,
    service_name: 'mskdsp-vertical-security.service',
    exit_code: 0,
    success: true,
    stdout: '浏览器开发模式已模拟脚本上传、服务安装和启动\n',
    stderr: '',
  }),
  getVerticalSecurityStatus: async (): Promise<VerticalSecurityStatusResult> => ({
    service_name: 'mskdsp-vertical-security.service',
    active_state: 'active',
    sub_state: 'exited',
    result: 'success',
    exit_code: 0,
    restart_count: 0,
    steps: [
      ['precheck', '系统预检查', '必要命令和网络接口检查完成'],
      ['forwarding', '业务 IPv4 转发', '业务 IPv4 转发已启用'],
      ['local_security', '107 本地纵密链路', '107 本地纵密链路配置完成'],
      ['ppp_policy', '107 PPP 分流', '107 PPP 分流已配置，PPP 未就绪时不会转入普通外网'],
      ['local_rtu', '108 本地 RTU 链路', '108 本地 RTU 链路配置完成'],
      ['ppp0_wait', 'PPP 链路', '已获取 ppp0 IPv4 地址'],
      ['remote_security_route', '远程纵密路由', '远程纵密路由配置完成'],
      ['dnat', 'DNAT 规则', 'DNAT 规则配置完成'],
      ['snat', 'SNAT 规则', 'SNAT 规则配置完成，不限制协议和端口'],
      ['conntrack', '连接跟踪超时', '连接跟踪超时已恢复为 600 秒'],
      ['save_config', '配置保存', '纵密配置文件保存完成'],
    ].map(([step_id, name, message]) => ({
      step_id,
      name,
      state: 'success',
      message,
      updated_at: Math.floor(Date.now() / 1000),
    })),
  }),
  loadFullConfigExport: async (filePath: string) => {
    const snapshot = exportSnapshots.get(filePath);
    if (!snapshot) {
      throw new Error(`浏览器开发模式 mock 未找到导出快照: ${filePath}`);
    }
    return clone(snapshot);
  },

  // 离线工作区文件依赖桌面端文件系统，浏览器开发模式不支持。
  listWorkspaces: async () => [],
  loadWorkspace: async (filePath: string) => {
    throw new Error(`浏览器开发模式不支持读取工作区文件: ${filePath}`);
  },
  saveWorkspace: async (filePath: string) => {
    throw new Error(`浏览器开发模式不支持保存工作区文件: ${filePath}`);
  },
  deleteWorkspace: async (filePath: string) => {
    throw new Error(`浏览器开发模式不支持删除工作区文件: ${filePath}`);
  },
};
