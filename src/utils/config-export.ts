import { parseTemplateBindings, positiveRevision } from '../features/modbus-templates/bindings';
import type { ModbusPointTable, ModbusPointTableSaveOptions } from '../adapters/types';
import { open, save } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../auth/platform-auth-api';
import { getAppMode } from '../offline/mode';
import { getModuleOpsConnectionChange } from './module-ops-connection';
import { confirmedMqttConfig } from './mqtt-initialization';
import { api } from '../adapters';
import { AgcUpperLimitPolicy } from '../adapters/types';
import { agcRefreshWarning } from './agc-refresh';
import { prepareAgcEchoImport } from './config-import-agc-echo';
import { checkIec104ImportModes } from './iec104-communication-mode';
import type {
  AgcControlProfile,
  AgcGroupConfig,
  AgcGroupInfo,
  AvcGroupConfig,
  CalcGroupConfig,
  ConfigExportSectionId,
  DcConnectionInfo,
  DcEndpoint,
  DcRoute,
  Dlt645LinkConfig,
  Dlt645MqttConfig,
  FullConfigExportSnapshot,
  Iec104LinkConfig,
  Iec104LinkInfo,
  ModbusLinkConfig,
  ModbusMqttConfig,
  ModbusTcpLinkConfig,
  ModuleInfo,
  StableDataBusConnection,
  StableDataBusConnTags,
  StableDataBusEndpoint,
} from '../adapters';
import { buildDuplicateConnectionName } from './connection-copy';
import { loadStoredMqttConfig, saveStoredMqttConfig } from './mqtt';
import { formatErrorText, isRunningState } from './runtime-restart';

const MODBUS_MQTT_STORAGE_KEY = 'protocol.modbus_rtu.mqtt';
const DLT645_MQTT_STORAGE_KEY = 'protocol.dlt645.mqtt';

const MODULE_IEC104 = 'IEC104';
const MODULE_MODBUS_RTU = 'ModbusRTU';
const MODULE_MODBUS_TCP = 'ModbusTCP';
const MODULE_DLT645 = 'DLT645';
const MODULE_AGC = 'AGC';
const MODULE_AVC = 'AVC';
const MODULE_CALC = 'Calc';
const MODULE_DATA_CENTER = 'DataCenter';
const MODULE_CONFIG_PUSHER = 'ConfigPusher';
const UNCONTROLLED_MODULE_NAMES = new Set([MODULE_CONFIG_PUSHER.toLowerCase()]);

const MODULE_START_RETRY_COUNT = 10;
const MODULE_START_RETRY_INTERVAL_MS = 500;
const DATA_BUS_CONNECTION_RETRY_COUNT = 10;
const DATA_BUS_CONNECTION_RETRY_INTERVAL_MS = 500;

type RuntimeNamedItem = {
  name: string;
  state: number;
};

type RuntimeRestartPlan = {
  name: string;
  restartName: string | null;
};

function isUpperControlledModuleName(moduleName: string): boolean {
  return !UNCONTROLLED_MODULE_NAMES.has(moduleName.toLowerCase());
}

const CONFIG_SECTION_DEFINITIONS = [
  {
    key: 'iec104',
    label: 'IEC104',
    groupLabel: '协议接入',
    moduleName: MODULE_IEC104,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot ? `${snapshot.config.iec104.links.length} 条链路` : '链路与点表配置',
  },
  {
    key: 'modbus_rtu',
    label: 'ModbusRTU',
    groupLabel: '协议接入',
    moduleName: MODULE_MODBUS_RTU,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot
        ? `${snapshot.config.modbus_rtu.links.length} 条链路${snapshot.config.modbus_rtu.mqtt ? '，含 MQTT 全局配置' : ''}`
        : '链路、点表与 MQTT 全局配置',
  },
  {
    key: 'modbus_tcp',
    label: 'ModbusTCP',
    groupLabel: '协议接入',
    moduleName: MODULE_MODBUS_TCP,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot ? `${snapshot.config.modbus_tcp.links.length} 条链路` : 'TCP 链路与点表配置',
  },
  {
    key: 'dlt645',
    label: 'DLT645',
    groupLabel: '协议接入',
    moduleName: MODULE_DLT645,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot
        ? `${snapshot.config.dlt645.links.length} 条链路${snapshot.config.dlt645.mqtt ? '，含 MQTT 全局配置' : ''}`
        : '链路、点表与 MQTT 全局配置',
  },
  {
    key: 'agc',
    label: 'AGC',
    groupLabel: '其他配置',
    moduleName: MODULE_AGC,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot ? `${snapshot.config.agc.groups.length} 个控制组` : '控制组配置',
  },
  {
    key: 'avc',
    label: 'AVC',
    groupLabel: '其他配置',
    moduleName: MODULE_AVC,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot ? `${snapshot.config.avc?.groups.length ?? 0} 个控制组` : '控制组配置',
  },
  {
    key: 'calc',
    label: 'Calc',
    groupLabel: '其他配置',
    moduleName: MODULE_CALC,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot ? `${snapshot.config.calc?.groups.length ?? 0} 个计算组` : '计算组配置',
  },
  {
    key: 'data_bus',
    label: '数据总线',
    groupLabel: '其他配置',
    moduleName: MODULE_DATA_CENTER,
    describe: (snapshot?: FullConfigExportSnapshot) =>
      snapshot
        ? `${snapshot.config.data_bus.routes.items.length} 条路由，${snapshot.config.data_bus.connections?.length ?? 0} 个连接`
        : 'DataCenter 连接、标签与路由配置',
  },
] as const;

const ALL_CONFIG_SECTION_IDS = CONFIG_SECTION_DEFINITIONS.map(
  (definition) => definition.key,
) as ConfigExportSectionId[];
const CONFIG_SECTION_SET = new Set<ConfigExportSectionId>(ALL_CONFIG_SECTION_IDS);

export interface FullConfigImportSelection {
  filePath: string;
  snapshot: FullConfigExportSnapshot;
}

export type ConfigImportMode = 'replace' | 'merge';

export interface ConfigSectionOption {
  key: ConfigExportSectionId;
  label: string;
  description: string;
  groupLabel?: string;
  disabled?: boolean;
}

export interface ConfigImportModeOption {
  key: ConfigImportMode;
  label: string;
  description: string;
}

export interface FullConfigImportResult {
  filePath: string;
  mode: ConfigImportMode;
  startedModules: string[];
  warnings: string[];
  sections: ConfigExportSectionId[];
  summary: {
    iec104Links: number;
    modbusRtuLinks: number;
    modbusTcpLinks: number;
    dlt645Links: number;
    agcGroups: number;
    avcGroups: number;
    calcGroups: number;
    dataBusRoutes: number;
  };
}

interface ApplyConfigImportOptions {
  sections?: ConfigExportSectionId[];
  mode?: ConfigImportMode;
}

const DEFAULT_CONFIG_IMPORT_MODE: ConfigImportMode = 'merge';

const CONFIG_IMPORT_MODE_OPTIONS: ConfigImportModeOption[] = [
  {
    key: 'replace',
    label: '覆盖',
    description: '以文件为准同步所选模块，删除当前存在但文件中未包含的连接、控制组和路由。',
  },
  {
    key: 'merge',
    label: '合并',
    description: '保留当前已有配置；导入文件中的同名协议连接会自动重命名后追加，不主动删除未出现在文件中的项。',
  },
];

function cloneConfigSnapshot(snapshot: FullConfigExportSnapshot): FullConfigExportSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as FullConfigExportSnapshot;
}

function resolveProtocolMergeConflicts<
  TTask extends {
    link: {
      config: {
        conn_name: string;
      };
    };
    point_table: {
      conn_name: string;
    };
  },
>(
  moduleName: string,
  tasks: TTask[],
  existingNames: Iterable<string>,
  renamedConnections: Map<string, string>,
  warnings: string[],
): void {
  const usedNames = new Set(existingNames);

  for (const task of tasks) {
    const originalConnName = task.link.config.conn_name;
    if (!usedNames.has(originalConnName)) {
      usedNames.add(originalConnName);
      continue;
    }

    const renamedConnName = buildDuplicateConnectionName(originalConnName, usedNames);
    task.link.config.conn_name = renamedConnName;
    task.point_table.conn_name = renamedConnName;
    usedNames.add(renamedConnName);
    renamedConnections.set(connectionKey(moduleName, originalConnName), renamedConnName);
    warnings.push(`合并导入时已将 ${moduleName} 连接 ${originalConnName} 重命名为 ${renamedConnName}`);
  }
}

function rewriteDataBusRoutesForRenamedConnections(
  snapshot: FullConfigExportSnapshot,
  renamedConnections: Map<string, string>,
): void {
  for (const route of snapshot.config.data_bus.routes.items) {
    const srcConnName = renamedConnections.get(connectionKey(route.src.module_name, route.src.conn_name));
    if (srcConnName) {
      route.src.conn_name = srcConnName;
    }

    const dstConnName = renamedConnections.get(connectionKey(route.dst.module_name, route.dst.conn_name));
    if (dstConnName) {
      route.dst.conn_name = dstConnName;
    }
  }
}

async function preprocessMergeImportSnapshot(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  runningModules: Set<string>,
): Promise<{ snapshot: FullConfigExportSnapshot; warnings: string[] }> {
  if (mode !== 'merge') {
    return { snapshot, warnings: [] };
  }

  const adjustedSnapshot = cloneConfigSnapshot(snapshot);
  const warnings: string[] = [];
  const renamedConnections = new Map<string, string>();
  const [iec104CurrentLinks, modbusCurrentLinks, modbusTcpCurrentLinks, dlt645CurrentLinks] = await Promise.all([
    runningModules.has(MODULE_IEC104) && adjustedSnapshot.config.iec104.links.length > 0
      ? api.iec104ListLinks()
      : Promise.resolve([]),
    runningModules.has(MODULE_MODBUS_RTU) && adjustedSnapshot.config.modbus_rtu.links.length > 0
      ? api.modbusRtuListLinks()
      : Promise.resolve([]),
    runningModules.has(MODULE_MODBUS_TCP) && adjustedSnapshot.config.modbus_tcp.links.length > 0
      ? api.modbusTcpListLinks()
      : Promise.resolve([]),
    runningModules.has(MODULE_DLT645) && adjustedSnapshot.config.dlt645.links.length > 0
      ? api.dlt645ListLinks()
      : Promise.resolve([]),
  ]);

  resolveProtocolMergeConflicts(
    MODULE_IEC104,
    adjustedSnapshot.config.iec104.links,
    iec104CurrentLinks
      .map((link) => link.config?.conn_name)
      .filter((connName): connName is string => Boolean(connName)),
    renamedConnections,
    warnings,
  );
  resolveProtocolMergeConflicts(
    MODULE_MODBUS_RTU,
    adjustedSnapshot.config.modbus_rtu.links,
    modbusCurrentLinks
      .map((link) => link.config?.conn_name)
      .filter((connName): connName is string => Boolean(connName)),
    renamedConnections,
    warnings,
  );
  resolveProtocolMergeConflicts(
    MODULE_MODBUS_TCP,
    adjustedSnapshot.config.modbus_tcp.links,
    modbusTcpCurrentLinks
      .map((link) => link.config?.conn_name)
      .filter((connName): connName is string => Boolean(connName)),
    renamedConnections,
    warnings,
  );
  resolveProtocolMergeConflicts(
    MODULE_DLT645,
    adjustedSnapshot.config.dlt645.links,
    dlt645CurrentLinks
      .map((link) => link.config?.conn_name)
      .filter((connName): connName is string => Boolean(connName)),
    renamedConnections,
    warnings,
  );
  rewriteDataBusRoutesForRenamedConnections(adjustedSnapshot, renamedConnections);

  return {
    snapshot: adjustedSnapshot,
    warnings,
  };
}

function assertModuleConfig<T>(moduleName: string, index: number, config: T | null): T {
  if (!config) {
    throw new Error(`${moduleName} 第 ${index + 1} 项缺少配置`);
  }

  return config;
}

function dedupeConfigSections(sections: readonly ConfigExportSectionId[]): ConfigExportSectionId[] {
  const ordered = new Set<ConfigExportSectionId>();

  for (const section of ALL_CONFIG_SECTION_IDS) {
    if (sections.includes(section)) {
      ordered.add(section);
    }
  }

  return Array.from(ordered);
}

function isConfigSectionId(value: string): value is ConfigExportSectionId {
  return CONFIG_SECTION_SET.has(value as ConfigExportSectionId);
}

function isFullSectionSelection(sections: readonly ConfigExportSectionId[]): boolean {
  return dedupeConfigSections(sections).length === ALL_CONFIG_SECTION_IDS.length;
}

function buildConfigExportMetadata(sections: readonly ConfigExportSectionId[]): FullConfigExportSnapshot['metadata'] {
  const includedSections = dedupeConfigSections(sections);

  return {
    scope: isFullSectionSelection(includedSections) ? 'full' : 'partial',
    included_sections: includedSections,
  };
}

function getSectionModuleNames(sections: readonly ConfigExportSectionId[]): Set<string> {
  return new Set(
    CONFIG_SECTION_DEFINITIONS.filter((definition) => sections.includes(definition.key)).map(
      (definition) => definition.moduleName,
    ),
  );
}

function scopeConfigSnapshot(
  snapshot: FullConfigExportSnapshot,
  sections: readonly ConfigExportSectionId[],
): FullConfigExportSnapshot {
  const includedSections = dedupeConfigSections(sections);

  if (includedSections.length === 0) {
    throw new Error('至少需要选择一个配置分区');
  }

  const isFull = isFullSectionSelection(includedSections);
  const allowedModules = isFull ? null : getSectionModuleNames(includedSections);
  const includedSectionSet = new Set(includedSections);
  const startupModules = snapshot.module_startup.modules.filter(isUpperControlledModuleName);

  return {
    ...snapshot,
    module_startup: {
      ...snapshot.module_startup,
      modules: isFull
        ? startupModules
        : startupModules.filter((moduleName) => allowedModules?.has(moduleName)),
    },
    config: {
      iec104: includedSectionSet.has('iec104') ? snapshot.config.iec104 : { links: [] },
      modbus_rtu: includedSectionSet.has('modbus_rtu')
        ? snapshot.config.modbus_rtu
        : { mqtt: null, links: [] },
      modbus_tcp: includedSectionSet.has('modbus_tcp')
        ? snapshot.config.modbus_tcp
        : { links: [] },
      dlt645: includedSectionSet.has('dlt645') ? snapshot.config.dlt645 : { mqtt: null, links: [] },
      agc: includedSectionSet.has('agc') ? snapshot.config.agc : { groups: [] },
      avc: includedSectionSet.has('avc') ? snapshot.config.avc ?? { groups: [] } : { groups: [] },
      calc: includedSectionSet.has('calc') ? snapshot.config.calc ?? { groups: [] } : { groups: [] },
      data_bus: includedSectionSet.has('data_bus')
        ? {
            connections: snapshot.config.data_bus.connections ?? [],
            conn_tags: snapshot.config.data_bus.conn_tags ?? [],
            routes: snapshot.config.data_bus.routes,
          }
        : {
            connections: [],
            conn_tags: [],
            routes: {
              replace: true,
              items: [],
            },
        },
    },
    agc_control_profiles: includedSectionSet.has('agc') ? snapshot.agc_control_profiles ?? [] : [],
    metadata: buildConfigExportMetadata(includedSections),
  };
}

export function getAllConfigSectionIds(): ConfigExportSectionId[] {
  return [...ALL_CONFIG_SECTION_IDS];
}

export function getConfigSectionOptions(snapshot?: FullConfigExportSnapshot): ConfigSectionOption[] {
  const includedSections = snapshot ? new Set(getIncludedConfigSections(snapshot)) : null;

  return CONFIG_SECTION_DEFINITIONS.map((definition) => ({
    key: definition.key,
    label: definition.label,
    description: definition.describe(snapshot),
    groupLabel: definition.groupLabel,
    disabled: includedSections ? !includedSections.has(definition.key) : false,
  }));
}

export function getConfigSectionLabel(section: ConfigExportSectionId): string {
  return CONFIG_SECTION_DEFINITIONS.find((definition) => definition.key === section)?.label ?? section;
}

export function getConfigImportModeOptions(): ConfigImportModeOption[] {
  return CONFIG_IMPORT_MODE_OPTIONS.map((option) => ({ ...option }));
}

export function getConfigImportModeLabel(mode: ConfigImportMode): string {
  return CONFIG_IMPORT_MODE_OPTIONS.find((option) => option.key === mode)?.label ?? mode;
}

export function getIncludedConfigSections(snapshot: FullConfigExportSnapshot): ConfigExportSectionId[] {
  const includedSections = snapshot.metadata?.included_sections?.filter(isConfigSectionId) ?? [];

  if (includedSections.length > 0) {
    return dedupeConfigSections(includedSections);
  }

  return getAllConfigSectionIds();
}

function normalizeConfigImportMode(mode?: ConfigImportMode): ConfigImportMode {
  return mode ?? DEFAULT_CONFIG_IMPORT_MODE;
}

async function loadIec104Config(runningModules: Set<string>): Promise<FullConfigExportSnapshot['config']['iec104']> {
  if (!runningModules.has(MODULE_IEC104)) {
    return { links: [] };
  }

  const links = await api.iec104ListLinks();
  const tasks = await Promise.all(
    links.map(async (linkInfo, index) => {
      const config = assertModuleConfig<Iec104LinkConfig>(MODULE_IEC104, index, linkInfo.config);
      const pointTable = await api.iec104GetPointTable(config.conn_name);

      return {
        link: { config },
        point_table: {
          conn_name: pointTable.conn_name,
          points: pointTable.points,
          replace: true as const,
        },
      };
    }),
  );

  return { links: tasks };
}

// 本机协议缓存没有设备归属，平台远程导入导出只使用当前设备及导入文件的配置。
async function configTargetIsRemote() {
  if (!isPlatformDesktop() || getAppMode() !== 'online') return false;
  const status = await invoke<{ remote: boolean; active: boolean }>('remote_connection_status');
  if (status.remote && !status.active) throw new Error('平台设备连接已失效，请在模块运维重新连接');
  return status.remote;
}

async function loadModbusRtuConfig(
  runningModules: Set<string>,
  remote: boolean,
): Promise<FullConfigExportSnapshot['config']['modbus_rtu']> {
  if (!runningModules.has(MODULE_MODBUS_RTU)) {
    return { mqtt: null, links: [] };
  }

  const links = await api.modbusRtuListLinks();
  const mqtt = remote ? confirmedMqttConfig(await api.modbusRtuGetConfig())
    : loadStoredMqttConfig<ModbusMqttConfig>(MODBUS_MQTT_STORAGE_KEY);

  if (links.some((item) => item.config?.transport_type === 2) && !mqtt) {
    throw new Error(remote ? '当前设备缺少 ModbusRTU 的 MQTT 配置' : '本地存储中缺少 ModbusRTU 的 MQTT 配置');
  }

  const tasks = await Promise.all(
    links.map(async (linkInfo, index) => {
      const config = assertModuleConfig<ModbusLinkConfig>(MODULE_MODBUS_RTU, index, linkInfo.config);
      const pointTable = await api.modbusRtuGetPointTable(config.conn_name);

      return {
        link: { config },
        point_table: {
          conn_name: pointTable.conn_name,
          points: pointTable.points,
          template_bindings_json: pointTable.template_bindings_json ?? null,
          replace: true as const,
        },
      };
    }),
  );

  return { mqtt, links: tasks };
}

async function loadModbusTcpConfig(
  runningModules: Set<string>,
): Promise<FullConfigExportSnapshot['config']['modbus_tcp']> {
  if (!runningModules.has(MODULE_MODBUS_TCP)) {
    return { links: [] };
  }

  const links = await api.modbusTcpListLinks();
  const tasks = await Promise.all(
    links.map(async (linkInfo, index) => {
      const config = assertModuleConfig<ModbusTcpLinkConfig>(MODULE_MODBUS_TCP, index, linkInfo.config);
      const pointTable = await api.modbusTcpGetPointTable(config.conn_name);
      return {
        link: { config },
        point_table: {
          conn_name: pointTable.conn_name,
          points: pointTable.points,
          template_bindings_json: pointTable.template_bindings_json ?? null,
          replace: true as const,
        },
      };
    }),
  );

  return { links: tasks };
}

async function loadDlt645Config(runningModules: Set<string>, remote: boolean): Promise<FullConfigExportSnapshot['config']['dlt645']> {
  if (!runningModules.has(MODULE_DLT645)) {
    return { mqtt: null, links: [] };
  }

  const links = await api.dlt645ListLinks();
  const mqtt = remote ? confirmedMqttConfig(await api.dlt645GetConfig())
    : loadStoredMqttConfig<Dlt645MqttConfig>(DLT645_MQTT_STORAGE_KEY);

  if (links.length > 0 && !mqtt) {
    throw new Error(remote ? '当前设备缺少 DLT645 的 MQTT 配置' : '本地存储中缺少 DLT645 的 MQTT 配置');
  }

  const tasks = await Promise.all(
    links.map(async (linkInfo, index) => {
      const config = assertModuleConfig<Dlt645LinkConfig>(MODULE_DLT645, index, linkInfo.config);
      const pointTable = await api.dlt645GetPointTable(config.conn_name);

      return {
        link: { config },
        point_table: {
          conn_name: pointTable.conn_name,
          points: pointTable.points,
          blocks: pointTable.blocks,
          replace: true as const,
        },
      };
    }),
  );

  return { mqtt, links: tasks };
}

async function loadAgcConfig(runningModules: Set<string>): Promise<FullConfigExportSnapshot['config']['agc']> {
  if (!runningModules.has(MODULE_AGC)) {
    return { groups: [] };
  }

  const groups = await api.agcListGroups();

  return {
    groups: groups.map((groupInfo, index) => ({
      upsert: {
        config: assertModuleConfig<AgcGroupConfig>(MODULE_AGC, index, groupInfo.config),
      },
    })),
  };
}

async function loadAgcControlProfiles(
  runningModules: Set<string>,
): Promise<AgcControlProfile[]> {
  if (!runningModules.has(MODULE_AGC)) {
    return [];
  }

  const groups = await api.agcListGroups();
  return Promise.all(
    groups
      .map((group) => group.config?.group_name)
      .filter((groupName): groupName is string => Boolean(groupName))
      .map((groupName) => api.agcGetControlProfile(groupName)),
  );
}

async function loadCalcConfig(runningModules: Set<string>): Promise<FullConfigExportSnapshot['config']['calc']> {
  if (!runningModules.has(MODULE_CALC)) {
    return { groups: [] };
  }

  const groups = await api.calcListGroups();
  return {
    groups: groups.map((groupInfo, index) => ({
      upsert: {
        config: assertModuleConfig<CalcGroupConfig>(MODULE_CALC, index, groupInfo.config),
      },
    })),
  };
}

async function loadAvcConfig(runningModules: Set<string>): Promise<FullConfigExportSnapshot['config']['avc']> {
  if (!runningModules.has(MODULE_AVC)) {
    return { groups: [] };
  }

  const groups = await api.avcListGroups();

  return {
    groups: groups.map((groupInfo, index) => ({
      upsert: {
        config: assertModuleConfig<AvcGroupConfig>(MODULE_AVC, index, groupInfo.config),
      },
    })),
  };
}

export function resolveStableDataBusEndpoint(
  endpoint: DcEndpoint,
  connectionMap: Map<number, { module_name: string; conn_name: string }>,
): StableDataBusEndpoint {
  if (endpoint.module_name && endpoint.conn_name) {
    return {
      module_name: endpoint.module_name,
      conn_name: endpoint.conn_name,
      tag: endpoint.tag,
      ...(endpoint.conn_id !== undefined ? { conn_id: endpoint.conn_id } : {}),
    };
  }

  const connId = endpoint.conn_id ?? 0;
  const connection = connectionMap.get(connId);

  if (!connection) {
    throw new Error(`无法解析 DataBus 路由端点，conn_id=${connId}`);
  }

  return {
    module_name: connection.module_name,
    conn_name: connection.conn_name,
    tag: endpoint.tag,
    conn_id: connId,
  };
}

async function loadDataBusConfig(
  runningModules: Set<string>,
): Promise<FullConfigExportSnapshot['config']['data_bus']> {
  if (!runningModules.has(MODULE_DATA_CENTER)) {
    return {
      connections: [],
      conn_tags: [],
      routes: {
        replace: true,
        items: [],
      },
    };
  }

  const [connections, routes] = await Promise.all([
    api.dcListConnections(),
    api.dcListRoutes(0, '', 0, ''),
  ]);

  const connTags = await Promise.all(
    connections.map(async (connection): Promise<StableDataBusConnTags> => ({
      module_name: connection.module_name,
      conn_name: connection.conn_name,
      tags: (await api.dcGetConnTags(connection.conn_id)).tags,
    })),
  );

  const connectionMap = new Map(
    connections.map((connection) => [
      connection.conn_id,
      {
        module_name: connection.module_name,
        conn_name: connection.conn_name,
      },
    ]),
  );

  return {
    connections: connections.map(({ module_name, conn_name }): StableDataBusConnection => ({
      module_name,
      conn_name,
    })),
    conn_tags: connTags,
    routes: {
      replace: true,
      items: routes.map((route) => ({
        src: stripRuntimeConnId(resolveStableDataBusEndpoint(route.src, connectionMap)),
        dst: stripRuntimeConnId(resolveStableDataBusEndpoint(route.dst, connectionMap)),
      })),
    },
  };
}

export function stripRuntimeConnId(endpoint: StableDataBusEndpoint): StableDataBusEndpoint {
  const { module_name, conn_name, tag } = endpoint;
  return { module_name, conn_name, tag };
}

type LegacyDataBusEndpoint = Partial<StableDataBusEndpoint> & {
  conn_id?: number | string;
};

type LegacyDataBusRoute = {
  src: LegacyDataBusEndpoint;
  dst: LegacyDataBusEndpoint;
};

function isStableDataBusEndpoint(endpoint: LegacyDataBusEndpoint): endpoint is StableDataBusEndpoint {
  return Boolean(endpoint.module_name && endpoint.conn_name);
}

export function needsLegacyDataBusRouteMigration(route: LegacyDataBusRoute): boolean {
  return !isStableDataBusEndpoint(route.src) || !isStableDataBusEndpoint(route.dst);
}

function parseLegacyConnId(endpoint: LegacyDataBusEndpoint): number | null {
  if (endpoint.conn_id === undefined || endpoint.conn_id === null) {
    return null;
  }

  const connId = Number(endpoint.conn_id);
  return Number.isInteger(connId) && connId > 0 ? connId : null;
}

export function migrateLegacyDataBusEndpoint(
  endpoint: LegacyDataBusEndpoint,
  connectionsById: Map<number, DcConnectionInfo>,
  routeIndex: number,
  sideLabel: string,
): StableDataBusEndpoint {
  if (isStableDataBusEndpoint(endpoint)) {
    return stripRuntimeConnId({
      module_name: endpoint.module_name,
      conn_name: endpoint.conn_name,
      tag: endpoint.tag ?? '',
    });
  }

  const connId = parseLegacyConnId(endpoint);
  if (!connId) {
    throw new Error(`旧 DataBus 路由 #${routeIndex + 1} 的${sideLabel}端点缺少 module_name/conn_name，且没有可用于迁移的 conn_id`);
  }

  const connection = connectionsById.get(connId);
  if (!connection) {
    throw new Error(`旧 DataBus 路由 #${routeIndex + 1} 的${sideLabel}端点引用 conn_id=${connId}，当前连接注册表不存在该连接，无法迁移为稳定路由`);
  }

  return {
    module_name: connection.module_name,
    conn_name: connection.conn_name,
    tag: endpoint.tag ?? '',
  };
}

async function migrateLegacyDataBusRoutes(
  snapshot: FullConfigExportSnapshot,
  runningModules: Set<string>,
): Promise<{ snapshot: FullConfigExportSnapshot; warnings: string[] }> {
  const routeItems = snapshot.config.data_bus.routes.items as LegacyDataBusRoute[];
  if (!routeItems.some(needsLegacyDataBusRouteMigration)) {
    return { snapshot, warnings: [] };
  }

  if (!runningModules.has(MODULE_DATA_CENTER)) {
    throw new Error('旧 DataBus 路由需要通过 DataCenter 连接注册表迁移，但 DataCenter 当前未运行');
  }

  const connections = await api.dcListConnections();
  const connectionsById = new Map(connections.map((connection) => [connection.conn_id, connection]));
  const adjustedSnapshot = cloneConfigSnapshot(snapshot);
  let migratedEndpointCount = 0;

  (adjustedSnapshot.config.data_bus.routes.items as LegacyDataBusRoute[]).forEach((route, index) => {
    const originalSrcStable = isStableDataBusEndpoint(route.src);
    const originalDstStable = isStableDataBusEndpoint(route.dst);

    route.src = migrateLegacyDataBusEndpoint(route.src, connectionsById, index, '源');
    route.dst = migrateLegacyDataBusEndpoint(route.dst, connectionsById, index, '目标');

    if (!originalSrcStable) {
      migratedEndpointCount += 1;
    }
    if (!originalDstStable) {
      migratedEndpointCount += 1;
    }
  });

  return {
    snapshot: adjustedSnapshot,
    warnings: [`已将 ${migratedEndpointCount} 个旧 DataBus 路由端点从 conn_id 迁移为 module_name/conn_name`],
  };
}

function buildExportFileName(exportedAt: string, sections: readonly ConfigExportSectionId[]): string {
  const date = new Date(exportedAt);
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const sec = String(date.getSeconds()).padStart(2, '0');
  const normalizedSections = dedupeConfigSections(sections);
  const prefix = isFullSectionSelection(normalizedSections)
    ? 'mskdsp-upper-config'
    : `mskdsp-upper-config-${normalizedSections.join('-').replaceAll('_', '-')}`;

  return `${prefix}-${yyyy}${mm}${dd}-${hh}${min}${sec}.mskcfg`;
}

function ensureExportExtension(filePath: string): string {
  return /\.mskcfg$/i.test(filePath) ? filePath : `${filePath}.mskcfg`;
}

function normalizeSelectedImportPath(selectedPath: string | string[]): string | null {
  if (Array.isArray(selectedPath)) {
    return selectedPath[0] ?? null;
  }

  return selectedPath;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

function collectDesiredModules(snapshot: FullConfigExportSnapshot): Set<string> {
  const modules = new Set(snapshot.module_startup.modules.filter(isUpperControlledModuleName));

  if (snapshot.config.iec104.links.length > 0) {
    modules.add(MODULE_IEC104);
  }

  if (snapshot.config.modbus_rtu.links.length > 0 || snapshot.config.modbus_rtu.mqtt) {
    modules.add(MODULE_MODBUS_RTU);
  }

  if (snapshot.config.modbus_tcp.links.length > 0) {
    modules.add(MODULE_MODBUS_TCP);
  }

  if (snapshot.config.dlt645.links.length > 0 || snapshot.config.dlt645.mqtt) {
    modules.add(MODULE_DLT645);
  }

  if (snapshot.config.agc.groups.length > 0) {
    modules.add(MODULE_AGC);
  }

  if (snapshot.config.avc.groups.length > 0) {
    modules.add(MODULE_AVC);
  }

  if ((snapshot.config.calc?.groups.length ?? 0) > 0) {
    modules.add(MODULE_CALC);
  }

  if (
    (snapshot.config.data_bus.connections?.length ?? 0) > 0
    || (snapshot.config.data_bus.conn_tags?.length ?? 0) > 0
    || snapshot.config.data_bus.routes.items.length > 0
  ) {
    modules.add(MODULE_DATA_CENTER);
  }

  return modules;
}

function assertExportModulesRunning(
  runningModules: Set<string>,
  sections: readonly ConfigExportSectionId[],
): void {
  const missingModules = Array.from(getSectionModuleNames(sections))
    .filter((moduleName) => !runningModules.has(moduleName));

  if (missingModules.length > 0) {
    console.error(`[配置导出] 所选配置分区对应的模块未启动：${missingModules.join('、')}`);
    throw new Error(`导出失败：所选配置分区对应的模块未启动：${missingModules.join('、')}`);
  }
}

function sortModulesByDependency(targetModules: Set<string>, moduleMap: Map<string, ModuleInfo>): string[] {
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  const visit = (moduleName: string) => {
    if (!targetModules.has(moduleName) || visited.has(moduleName) || visiting.has(moduleName)) {
      return;
    }

    visiting.add(moduleName);

    const moduleInfo = moduleMap.get(moduleName);
    for (const dependency of moduleInfo?.dependencies ?? []) {
      visit(dependency.module_name);
    }

    visiting.delete(moduleName);
    visited.add(moduleName);
    ordered.push(moduleName);
  };

  for (const moduleName of targetModules) {
    visit(moduleName);
  }

  return ordered;
}

function connectionKey(moduleName: string, connName: string): string {
  return `${moduleName}\u0000${connName}`;
}

function buildRuntimeRestartPlan(
  currentItems: RuntimeNamedItem[],
  targetNames: Set<string>,
  replace: boolean,
): RuntimeRestartPlan[] {
  return currentItems
    .filter((item) => isRunningState(item.state) && (replace || targetNames.has(item.name)))
    .map((item) => ({
      name: item.name,
      restartName: targetNames.has(item.name) ? item.name : null,
    }));
}

async function restoreRuntimeItems(
  moduleLabel: string,
  restartPlan: RuntimeRestartPlan[],
  start: (name: string) => Promise<void>,
  warnings: string[],
  includeDeletedItems = false,
): Promise<void> {
  for (const item of restartPlan) {
    const restartName = item.restartName ?? (includeDeletedItems ? item.name : null);
    if (!restartName) {
      continue;
    }

    try {
      await start(restartName);
    } catch (error) {
      warnings.push(
        includeDeletedItems && !item.restartName
          ? `${moduleLabel} ${restartName} 导入失败后尝试恢复运行失败: ${formatErrorText(error)}`
          : `${moduleLabel} ${restartName} 配置已导入，但重新启动失败: ${formatErrorText(error)}`,
      );
    }
  }
}

type ImportedControlGroupTask<TConfig extends { group_name: string }> = {
  upsert: {
    config: TConfig;
  };
};

async function upsertImportedControlGroups<TConfig extends { group_name: string }>(
  moduleLabel: string,
  tasks: readonly ImportedControlGroupTask<TConfig>[],
  upsert: (config: TConfig, createOnly: boolean) => Promise<unknown>,
  stop: (groupName: string) => Promise<void>,
): Promise<void> {
  for (const task of tasks) {
    const groupName = task.upsert.config.group_name;
    await upsert(task.upsert.config, false);
    // AGC/AVC/Calc 的 Upsert 接口会自动启动就绪分组；导入必须保持分组停止，便于继续写入配置。
    await stop(groupName);
    console.info(`[配置导入] ${moduleLabel} 控制组配置已下发并停止: group_name=${groupName}`);
  }
}

async function withStoppedRuntimeItems(
  moduleLabel: string,
  restartPlan: RuntimeRestartPlan[],
  stop: (name: string) => Promise<void>,
  start: (name: string) => Promise<void>,
  warnings: string[],
  operation: () => Promise<void>,
): Promise<void> {
  const stoppedItems: RuntimeRestartPlan[] = [];

  try {
    for (const item of restartPlan) {
      await stop(item.name);
      stoppedItems.push(item);
    }

    await operation();
  } catch (error) {
    await restoreRuntimeItems(moduleLabel, stoppedItems, start, warnings, true);
    throw error;
  }

  // 成功导入后只保留配置，运行项由用户完成编辑后手动启动；失败时仍恢复导入前运行状态。
  console.info(`[配置导入] ${moduleLabel} 配置已保存，运行项保持停止状态，等待手动启动`);
}

async function waitForRunningModules(targetModules: string[]): Promise<Set<string>> {
  let runningModules = new Set<string>();

  for (let attempt = 0; attempt < MODULE_START_RETRY_COUNT; attempt += 1) {
    const runningInfo = await api.getRunningModuleInfo();
    runningModules = new Set(runningInfo.map((item) => item.module_name));

    if (targetModules.every((moduleName) => runningModules.has(moduleName))) {
      break;
    }

    if (attempt < MODULE_START_RETRY_COUNT - 1) {
      await sleep(MODULE_START_RETRY_INTERVAL_MS);
    }
  }

  return runningModules;
}

async function ensureModulesReady(snapshot: FullConfigExportSnapshot): Promise<{
  runningModules: Set<string>;
  startedModules: string[];
  warnings: string[];
}> {
  const warnings: string[] = [];
  const desiredModules = collectDesiredModules(snapshot);
  const [moduleInfoList, runningInfoList] = await Promise.all([
    api.getModuleInfo(),
    api.getRunningModuleInfo(),
  ]);

  const moduleMap = new Map(moduleInfoList.map((moduleInfo) => [moduleInfo.module_name, moduleInfo]));
  const initialRunning = new Set(runningInfoList.map((item) => item.module_name));
  const orderedModules = sortModulesByDependency(desiredModules, moduleMap);
  const startedModules: string[] = [];
  const waitTargets: string[] = [];

  for (const moduleName of orderedModules) {
    const moduleInfo = moduleMap.get(moduleName);

    if (!moduleInfo) {
      warnings.push(`模块 ${moduleName} 未在 ModuleManager 中注册`);
      continue;
    }

    if (moduleInfo.manifest_error) {
      warnings.push(`模块 ${moduleName} 存在 manifest 错误，已跳过`);
      continue;
    }

    if (initialRunning.has(moduleName)) {
      waitTargets.push(moduleName);
      continue;
    }

    await api.startModule(moduleInfo);
    startedModules.push(moduleName);
    waitTargets.push(moduleName);
  }

  const runningModules = waitTargets.length > 0 ? await waitForRunningModules(waitTargets) : initialRunning;

  for (const moduleName of waitTargets) {
    if (!runningModules.has(moduleName)) {
      warnings.push(`模块 ${moduleName} 未在限定时间内就绪`);
    }
  }

  return {
    runningModules,
    startedModules,
    warnings,
  };
}

async function syncIec104(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  warnings: string[],
  currentLinks: Iec104LinkInfo[],
): Promise<void> {
  const replace = mode === 'replace';
  const targetNames = new Set(snapshot.config.iec104.links.map((task) => task.link.config.conn_name));
  const restartPlan = buildRuntimeRestartPlan(
    currentLinks
      .map((link) => ({
        name: link.config?.conn_name ?? '',
        state: link.state,
      }))
      .filter((item) => item.name),
    targetNames,
    replace,
  );

  await withStoppedRuntimeItems(
    MODULE_IEC104,
    restartPlan,
    api.iec104StopLink,
    api.iec104StartLink,
    warnings,
    async () => {
      if (replace) {
        for (const currentLink of currentLinks) {
          const connName = currentLink.config?.conn_name;
          if (connName && !targetNames.has(connName)) {
            await api.iec104DeleteLink(connName);
          }
        }
      }

      for (const task of snapshot.config.iec104.links) {
        await api.iec104UpsertLink(task.link.config, false);
        await api.iec104UpsertPointTable(task.point_table.conn_name, task.point_table.points, replace);
      }
    },
  );
}

async function importedTemplateOptions(
  json: string | null | undefined, replace: boolean, read: () => Promise<ModbusPointTable>,
): Promise<ModbusPointTableSaveOptions | undefined> {
  if (!replace && !json) return undefined;
  if (json) parseTemplateBindings(json);
  const actual = await read();
  if (!positiveRevision(actual.revision)) {
    if (json) throw Error('当前下位机不支持模板来源记录，无法恢复此点表');
    return undefined;
  }
  return { expected_revision: actual.revision, template_bindings_json: json || '' };
}

async function syncModbusRtu(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  warnings: string[],
  remote: boolean,
): Promise<void> {
  const replace = mode === 'replace';
  if (snapshot.config.modbus_rtu.mqtt) {
    await api.modbusRtuUpdateConfig(snapshot.config.modbus_rtu.mqtt);
    if (!remote) await saveStoredMqttConfig(MODBUS_MQTT_STORAGE_KEY, snapshot.config.modbus_rtu.mqtt);
  }

  const targetNames = new Set(snapshot.config.modbus_rtu.links.map((task) => task.link.config.conn_name));
  const currentLinks = await api.modbusRtuListLinks();
  const restartPlan = buildRuntimeRestartPlan(
    currentLinks
      .map((link) => ({
        name: link.config?.conn_name ?? '',
        state: link.state,
      }))
      .filter((item) => item.name),
    targetNames,
    replace,
  );

  await withStoppedRuntimeItems(
    MODULE_MODBUS_RTU,
    restartPlan,
    api.modbusRtuStopLink,
    api.modbusRtuStartLink,
    warnings,
    async () => {
      if (replace) {
        for (const currentLink of currentLinks) {
          const connName = currentLink.config?.conn_name;
          if (connName && !targetNames.has(connName)) {
            await api.modbusRtuDeleteLink(connName);
          }
        }
      }

      for (const task of snapshot.config.modbus_rtu.links) {
        await api.modbusRtuUpsertLink(task.link.config, false);
        const metadata = await importedTemplateOptions(task.point_table.template_bindings_json, replace,
          () => api.modbusRtuGetPointTable(task.point_table.conn_name));
        await api.modbusRtuUpsertPointTable(task.point_table.conn_name, task.point_table.points, replace || !!metadata, metadata);
      }
    },
  );
}

async function syncModbusTcp(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  warnings: string[],
): Promise<void> {
  const replace = mode === 'replace';
  const targetNames = new Set(snapshot.config.modbus_tcp.links.map((task) => task.link.config.conn_name));
  const currentLinks = await api.modbusTcpListLinks();
  const restartPlan = buildRuntimeRestartPlan(
    currentLinks
      .map((link) => ({ name: link.config?.conn_name ?? '', state: link.state }))
      .filter((item) => item.name),
    targetNames,
    replace,
  );

  await withStoppedRuntimeItems(
    MODULE_MODBUS_TCP,
    restartPlan,
    api.modbusTcpStopLink,
    api.modbusTcpStartLink,
    warnings,
    async () => {
      if (replace) {
        for (const currentLink of currentLinks) {
          const connName = currentLink.config?.conn_name;
          if (connName && !targetNames.has(connName)) {
            await api.modbusTcpDeleteLink(connName);
          }
        }
      }

      for (const task of snapshot.config.modbus_tcp.links) {
        await api.modbusTcpUpsertLink(task.link.config, false);
        const metadata = await importedTemplateOptions(task.point_table.template_bindings_json, replace,
          () => api.modbusTcpGetPointTable(task.point_table.conn_name));
        await api.modbusTcpUpsertPointTable(
          task.point_table.conn_name,
          task.point_table.points,
          replace || !!metadata,
          metadata,
        );
        await api.modbusTcpStopLink(task.link.config.conn_name);
      }
    },
  );
}

async function syncDlt645(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  warnings: string[],
  remote: boolean,
): Promise<void> {
  const replace = mode === 'replace';
  if (snapshot.config.dlt645.mqtt) {
    await api.dlt645UpdateConfig(snapshot.config.dlt645.mqtt);
    if (!remote) await saveStoredMqttConfig(DLT645_MQTT_STORAGE_KEY, snapshot.config.dlt645.mqtt);
  }

  const targetNames = new Set(snapshot.config.dlt645.links.map((task) => task.link.config.conn_name));
  const currentLinks = await api.dlt645ListLinks();
  const restartPlan = buildRuntimeRestartPlan(
    currentLinks
      .map((link) => ({
        name: link.config?.conn_name ?? '',
        state: link.state,
      }))
      .filter((item) => item.name),
    targetNames,
    replace,
  );

  await withStoppedRuntimeItems(
    MODULE_DLT645,
    restartPlan,
    api.dlt645StopLink,
    api.dlt645StartLink,
    warnings,
    async () => {
      if (replace) {
        for (const currentLink of currentLinks) {
          const connName = currentLink.config?.conn_name;
          if (connName && !targetNames.has(connName)) {
            await api.dlt645DeleteLink(connName);
          }
        }
      }

      for (const task of snapshot.config.dlt645.links) {
        await api.dlt645UpsertLink(task.link.config, false);
        await api.dlt645UpsertPointTable(
          task.point_table.conn_name,
          task.point_table.points,
          task.point_table.blocks,
          replace,
        );
      }
    },
  );
}

async function syncAgc(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  warnings: string[],
  savedAgcGroups: Map<string, AgcGroupInfo>,
): Promise<void> {
  const targetNames = new Set(snapshot.config.agc.groups.map((task) => task.upsert.config.group_name));
  const currentGroups = await api.agcListGroups();
  const restartPlan = buildRuntimeRestartPlan(
    currentGroups
      .map((group) => ({
        name: group.config?.group_name ?? '',
        state: group.state,
      }))
      .filter((item) => item.name),
    targetNames,
    mode === 'replace',
  );

  await withStoppedRuntimeItems(
    MODULE_AGC,
    restartPlan,
    api.agcStopGroup,
    api.agcStartGroup,
    warnings,
    async () => {
      if (mode === 'replace') {
        for (const currentGroup of currentGroups) {
          const groupName = currentGroup.config?.group_name;
          if (groupName && !targetNames.has(groupName)) {
            await api.agcDeleteGroup(groupName);
          }
        }
      }

      await upsertImportedControlGroups(
        MODULE_AGC,
        snapshot.config.agc.groups,
        async (config, createOnly) => {
          const saved = await api.agcUpsertGroup(config, createOnly);
          savedAgcGroups.set(config.group_name, saved);
          const refreshWarning = agcRefreshWarning(config.setpoint_refresh_interval_seconds, saved);
          if (refreshWarning) warnings.push(`AGC 控制组 ${config.group_name}：${refreshWarning}`);
          if (config.upper_limit_policy === AgcUpperLimitPolicy.Clamp
            && saved.config?.upper_limit_policy !== AgcUpperLimitPolicy.Clamp) {
            warnings.push(`AGC 控制组 ${config.group_name} 的限幅执行未得到设备确认，请核对设备版本和控制组配置`);
          }
        },
        api.agcStopGroup,
      );

      for (const profile of snapshot.agc_control_profiles ?? []) {
        if (profile.members.length > 0 || profile.version > 0 || profile.confirmed_at_ms > 0) {
          await api.agcConfirmControlProfile(profile);
        }
      }
    },
  );
  console.info(`[配置导入] AGC 已恢复 ${snapshot.config.agc.groups.length} 个控制组和 ${(snapshot.agc_control_profiles ?? []).length} 个固定参数 profile`);
}

async function syncCalc(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  warnings: string[],
): Promise<void> {
  const targetNames = new Set(snapshot.config.calc.groups.map((task) => task.upsert.config.group_name));
  const currentGroups = await api.calcListGroups();
  const restartPlan = buildRuntimeRestartPlan(
    currentGroups
      .map((group) => ({ name: group.config?.group_name ?? '', state: group.state }))
      .filter((item) => item.name),
    targetNames,
    mode === 'replace',
  );

  await withStoppedRuntimeItems(
    MODULE_CALC,
    restartPlan,
    api.calcStopGroup,
    api.calcStartGroup,
    warnings,
    async () => {
      if (mode === 'replace') {
        for (const currentGroup of currentGroups) {
          const groupName = currentGroup.config?.group_name;
          if (groupName && !targetNames.has(groupName)) {
            await api.calcDeleteGroup(groupName);
          }
        }
      }

      await upsertImportedControlGroups(
        MODULE_CALC,
        snapshot.config.calc.groups,
        api.calcUpsertGroup,
        api.calcStopGroup,
      );
    },
  );
  console.info(`[配置导入] Calc 已恢复 ${snapshot.config.calc.groups.length} 个计算组`);
}

async function syncAvc(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  warnings: string[],
): Promise<void> {
  const targetNames = new Set(snapshot.config.avc.groups.map((task) => task.upsert.config.group_name));
  const currentGroups = await api.avcListGroups();
  const restartPlan = buildRuntimeRestartPlan(
    currentGroups
      .map((group) => ({
        name: group.config?.group_name ?? '',
        state: group.state,
      }))
      .filter((item) => item.name),
    targetNames,
    mode === 'replace',
  );

  await withStoppedRuntimeItems(
    MODULE_AVC,
    restartPlan,
    api.avcStopGroup,
    api.avcStartGroup,
    warnings,
    async () => {
      if (mode === 'replace') {
        for (const currentGroup of currentGroups) {
          const groupName = currentGroup.config?.group_name;
          if (groupName && !targetNames.has(groupName)) {
            await api.avcDeleteGroup(groupName);
          }
        }
      }

      await upsertImportedControlGroups(
        MODULE_AVC,
        snapshot.config.avc.groups,
        api.avcUpsertGroup,
        api.avcStopGroup,
      );
    },
  );
}

async function waitForConnectionMap(requiredKeys: Set<string>): Promise<Map<string, DcConnectionInfo>> {
  let connectionMap = new Map<string, DcConnectionInfo>();

  for (let attempt = 0; attempt < DATA_BUS_CONNECTION_RETRY_COUNT; attempt += 1) {
    const connections = await api.dcListConnections();
    connectionMap = new Map(
      connections.map((connection) => [connectionKey(connection.module_name, connection.conn_name), connection]),
    );

    const allReady = Array.from(requiredKeys).every((key) => connectionMap.has(key));
    if (allReady) {
      break;
    }

    if (attempt < DATA_BUS_CONNECTION_RETRY_COUNT - 1) {
      await sleep(DATA_BUS_CONNECTION_RETRY_INTERVAL_MS);
    }
  }

  return connectionMap;
}

export function toDcRoute(
  route: FullConfigExportSnapshot['config']['data_bus']['routes']['items'][number],
  connectionMap: Map<string, DcConnectionInfo>,
): DcRoute {
  const srcConnection = connectionMap.get(connectionKey(route.src.module_name, route.src.conn_name));
  const dstConnection = connectionMap.get(connectionKey(route.dst.module_name, route.dst.conn_name));

  if (!srcConnection || !dstConnection) {
    throw new Error(
      `DataBus 路由端点不可用：${route.src.module_name}/${route.src.conn_name} -> ${route.dst.module_name}/${route.dst.conn_name}`,
    );
  }

  return {
    src: {
      module_name: route.src.module_name,
      conn_name: route.src.conn_name,
      tag: route.src.tag,
      conn_id: srcConnection.conn_id,
    },
    dst: {
      module_name: route.dst.module_name,
      conn_name: route.dst.conn_name,
      tag: route.dst.tag,
      conn_id: dstConnection.conn_id,
    },
  };
}

async function syncDataBus(
  snapshot: FullConfigExportSnapshot,
  mode: ConfigImportMode,
  tables: StableDataBusConnTags[],
): Promise<void> {
  const replace = mode === 'replace';
  const routeItems = snapshot.config.data_bus.routes.items;

  const connectionMap = new Map<string, DcConnectionInfo>();
  for (const connection of snapshot.config.data_bus.connections ?? []) {
    const resolved = await api.dcGetOrCreateConnection(connection.module_name, connection.conn_name);
    connectionMap.set(connectionKey(connection.module_name, connection.conn_name), resolved);
  }

  for (const connTags of tables) {
    const resolved = connectionMap.get(connectionKey(connTags.module_name, connTags.conn_name))
      ?? await api.dcGetOrCreateConnection(connTags.module_name, connTags.conn_name);
    connectionMap.set(connectionKey(connTags.module_name, connTags.conn_name), resolved);
    await api.dcUpsertConnTags(resolved.conn_id, connTags.tags, replace);
  }

  if (routeItems.length === 0) {
    await api.dcUpsertRoutes([], replace);
    console.info(
      `[配置导入] DataCenter 已恢复 ${connectionMap.size} 个连接、${(snapshot.config.data_bus.conn_tags ?? []).length} 组标签和 0 条路由`,
    );
    return;
  }

  const requiredKeys = new Set<string>();
  for (const route of routeItems) {
    requiredKeys.add(connectionKey(route.src.module_name, route.src.conn_name));
    requiredKeys.add(connectionKey(route.dst.module_name, route.dst.conn_name));
  }

  const availableConnectionMap = await waitForConnectionMap(requiredKeys);
  for (const [key, connection] of availableConnectionMap) {
    connectionMap.set(key, connection);
  }
  const routes = routeItems.map((route) => toDcRoute(route, connectionMap));
  await api.dcUpsertRoutes(routes, replace);
  console.info(
    `[配置导入] DataCenter 已恢复 ${connectionMap.size} 个连接、${(snapshot.config.data_bus.conn_tags ?? []).length} 组标签和 ${routes.length} 条路由`,
  );
}

export async function buildConfigExportSnapshot(
  sections: readonly ConfigExportSectionId[] = ALL_CONFIG_SECTION_IDS,
): Promise<FullConfigExportSnapshot> {
  const connection = getModuleOpsConnectionChange();
  if (connection.pending) throw new Error('设备连接正在切换，请稍后重新导出');
  const [appVersionResult, runningModulesInfo, remote] = await Promise.all([
    api.getAppVersion().catch(() => null),
    api.getRunningModuleInfo(),
    configTargetIsRemote(),
  ]);
  const runningModules = new Set(
    runningModulesInfo
      .map((moduleInfo) => moduleInfo.module_name)
      .filter(isUpperControlledModuleName),
  );
  const normalizedSections = dedupeConfigSections(sections);
  assertExportModulesRunning(runningModules, normalizedSections);
  const selected = remote ? getSectionModuleNames(normalizedSections) : runningModules;
  const exportedAt = new Date().toISOString();
  const [iec104, modbusRtu, modbusTcp, dlt645, agc, avc, calc, dataBus, agcControlProfiles] = await Promise.all([
    loadIec104Config(selected),
    loadModbusRtuConfig(selected, remote),
    loadModbusTcpConfig(selected),
    loadDlt645Config(selected, remote),
    loadAgcConfig(selected),
    loadAvcConfig(selected),
    loadCalcConfig(selected),
    loadDataBusConfig(selected),
    loadAgcControlProfiles(selected),
  ]);
  if (getModuleOpsConnectionChange().revision !== connection.revision) {
    throw new Error('导出期间设备连接发生变化，请重新读取');
  }

  const snapshot: FullConfigExportSnapshot = {
    schema_version: 1,
    exported_at: exportedAt,
    source: {
      ...(appVersionResult ? { app_version: appVersionResult } : {}),
      // Legacy schema field. Full exports should not capture the local ModuleManager address.
      manager_addr: '',
    },
    module_startup: {
      source: 'get_running_module_info',
      modules: Array.from(runningModules).sort((left, right) => left.localeCompare(right)),
    },
    config: {
      iec104,
      modbus_rtu: modbusRtu,
      modbus_tcp: modbusTcp,
      dlt645,
      agc,
      avc,
      calc,
      data_bus: dataBus,
    },
    agc_control_profiles: agcControlProfiles,
    metadata: buildConfigExportMetadata(ALL_CONFIG_SECTION_IDS),
  };

  console.info(
    `[配置导出] 已读取 Calc ${calc.groups.length} 个计算组、AGC ${agcControlProfiles.length} 个固定参数 profile、DataCenter ${dataBus.connections.length} 个连接`,
  );

  return scopeConfigSnapshot(snapshot, normalizedSections);
}

export async function buildFullConfigExportSnapshot(): Promise<FullConfigExportSnapshot> {
  return buildConfigExportSnapshot();
}

export async function saveFullConfigExport(snapshot: FullConfigExportSnapshot): Promise<string | null> {
  const defaultFileName = buildExportFileName(snapshot.exported_at, getIncludedConfigSections(snapshot));
  const selectedPath = await save({
    title: '导出完整配置',
    defaultPath: defaultFileName,
    filters: [
      {
        name: 'MskDSP 配置',
        extensions: ['mskcfg'],
      },
    ],
  });

  if (!selectedPath) {
    return null;
  }

  const finalPath = ensureExportExtension(selectedPath);
  return api.saveFullConfigExport(finalPath, snapshot);
}

export async function selectFullConfigImport(): Promise<FullConfigImportSelection | null> {
  const selectedPath = await open({
    title: '导入完整配置',
    multiple: false,
    directory: false,
    filters: [
      {
        name: 'MskDSP 配置',
        extensions: ['mskcfg'],
      },
    ],
  });

  if (!selectedPath) {
    return null;
  }

  const filePath = normalizeSelectedImportPath(selectedPath);
  if (!filePath) {
    return null;
  }

  const snapshot = await api.loadFullConfigExport(filePath);
  return { filePath, snapshot };
}

export async function applyConfigImport(
  selection: FullConfigImportSelection,
  options: ApplyConfigImportOptions = {},
): Promise<FullConfigImportResult> {
  const sections = dedupeConfigSections(options.sections ?? getIncludedConfigSections(selection.snapshot));
  const mode = normalizeConfigImportMode(options.mode);
  const scopedSnapshot = scopeConfigSnapshot(selection.snapshot, sections);
  const remote = await configTargetIsRemote();
  const warnings: string[] = [];

  const {
    runningModules,
    startedModules,
    warnings: moduleWarnings,
  } = await ensureModulesReady(scopedSnapshot);
  warnings.push(...moduleWarnings);

  const {
    snapshot: migratedSnapshot,
    warnings: migrationWarnings,
  } = await migrateLegacyDataBusRoutes(scopedSnapshot, runningModules);
  warnings.push(...migrationWarnings);

  const {
    snapshot,
    warnings: mergeWarnings,
  } = await preprocessMergeImportSnapshot(migratedSnapshot, mode, runningModules);
  warnings.push(...mergeWarnings);

  const desiredModules = collectDesiredModules(snapshot);

  const syncTasks: Promise<void>[] = [];
  const savedAgcGroups = new Map<string, AgcGroupInfo>();

  if (desiredModules.has(MODULE_IEC104) && runningModules.has(MODULE_IEC104)) {
    const currentLinks = await api.iec104ListLinks();
    checkIec104ImportModes(snapshot.config.iec104.links.map((task) => task.link.config), currentLinks);
    syncTasks.push(syncIec104(snapshot, mode, warnings, currentLinks));
  } else if (desiredModules.has(MODULE_IEC104)) {
    warnings.push('IEC104 未运行，已跳过其链路导入');
  }

  if (desiredModules.has(MODULE_MODBUS_RTU) && runningModules.has(MODULE_MODBUS_RTU)) {
    syncTasks.push(syncModbusRtu(snapshot, mode, warnings, remote));
  } else if (desiredModules.has(MODULE_MODBUS_RTU)) {
    warnings.push('ModbusRTU 未运行，已跳过其链路导入');
  }

  if (desiredModules.has(MODULE_MODBUS_TCP) && runningModules.has(MODULE_MODBUS_TCP)) {
    syncTasks.push(syncModbusTcp(snapshot, mode, warnings));
  } else if (desiredModules.has(MODULE_MODBUS_TCP)) {
    warnings.push('ModbusTCP 未运行，已跳过其链路导入');
  }

  if (desiredModules.has(MODULE_DLT645) && runningModules.has(MODULE_DLT645)) {
    syncTasks.push(syncDlt645(snapshot, mode, warnings, remote));
  } else if (desiredModules.has(MODULE_DLT645)) {
    warnings.push('DLT645 未运行，已跳过其链路导入');
  }

  if (desiredModules.has(MODULE_AGC) && runningModules.has(MODULE_AGC)) {
    syncTasks.push(syncAgc(snapshot, mode, warnings, savedAgcGroups));
  } else if (desiredModules.has(MODULE_AGC)) {
    warnings.push('AGC 未运行，已跳过其控制组导入');
  }

  if (desiredModules.has(MODULE_AVC) && runningModules.has(MODULE_AVC)) {
    syncTasks.push(syncAvc(snapshot, mode, warnings));
  } else if (desiredModules.has(MODULE_AVC)) {
    warnings.push('AVC 未运行，已跳过其控制组导入');
  }

  if (desiredModules.has(MODULE_CALC) && runningModules.has(MODULE_CALC)) {
    syncTasks.push(syncCalc(snapshot, mode, warnings));
  } else if (desiredModules.has(MODULE_CALC)) {
    warnings.push('Calc 未运行，已跳过其计算组导入');
  }

  await Promise.all(syncTasks);

  if (desiredModules.has(MODULE_DATA_CENTER)) {
    const dataCenterReady = runningModules.has(MODULE_DATA_CENTER);
    const tables = await prepareAgcEchoImport(
      snapshot.config,
      savedAgcGroups,
      mode === 'replace',
      dataCenterReady ? api.dcGetConnTags : undefined,
    );
    if (dataCenterReady) {
      await syncDataBus(snapshot, mode, tables);
    } else {
      warnings.push('DataCenter 未运行，已跳过 DataBus 路由导入');
    }
  }

  return {
    filePath: selection.filePath,
    mode,
    startedModules,
    warnings,
    sections,
    summary: {
      iec104Links: snapshot.config.iec104.links.length,
      modbusRtuLinks: snapshot.config.modbus_rtu.links.length,
      modbusTcpLinks: snapshot.config.modbus_tcp.links.length,
      dlt645Links: snapshot.config.dlt645.links.length,
      agcGroups: snapshot.config.agc.groups.length,
      avcGroups: snapshot.config.avc.groups.length,
      calcGroups: snapshot.config.calc.groups.length,
      dataBusRoutes: snapshot.config.data_bus.routes.items.length,
    },
  };
}

export async function applyFullConfigImport(
  selection: FullConfigImportSelection,
  options: Omit<ApplyConfigImportOptions, 'sections'> = {},
): Promise<FullConfigImportResult> {
  return applyConfigImport(selection, options);
}
