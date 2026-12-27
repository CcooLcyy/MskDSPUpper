import WindowedChunks from '../../components/WindowedChunks';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Collapse,
  Form,
  Input,
  InputNumber,
  message,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import { DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../adapters';
import { getAppMode } from '../../offline/mode';
import type {
  AvcDefaultPointInfo,
  AvcGroupConfig,
  AvcGroupInfo,
  AvcMemberConfig,
  AvcSignalSpec,
  AvcValueSpec,
  AvcVoltageControlConfig,
  DcEndpoint,
  DcPointUpdate,
} from '../../adapters';
import { CONTROL_VIEW_QUERY_KEY, normalizeControlView } from '../../components/control/control-view';
import ControlGroupList from '../../components/control/ControlGroupList';
import UnavailableLogPanel from '../../components/protocol/UnavailableLogPanel';
import RemoteReadState from '../../components/RemoteReadState';
import { useControlWindowRead, useMemberWindow } from '../../components/control/use-member-window';
import useControlGroups from '../../components/control/useControlGroups';
import { createControlRuntimePoller, readControlPair } from '../../components/control/control-group-read';
import ResizableSplit from '../../components/layout/ResizableSplit';
import ControlEmptyState from '../../components/control/ControlEmptyState';
import useControlMappings from '../../components/control/useControlMappings';
import { controlDraftFingerprint } from '../../components/control/control-group-draft';
import type { ControlGroupDraft } from '../../components/control/control-group-draft';
import { useConfigDraft } from '../../drafts/config-drafts';
import ControlMappingsEditor from '../../components/control/ControlMappingsEditor';
import ControlRouteRetry from '../../components/control/ControlRouteRetry';
import usePendingControlRoutes from '../../components/control/usePendingControlRoutes';
import ControlRuntimeStatus from '../../components/control/ControlRuntimeStatus';
import AvcRuntimeOverview from '../../components/control/AvcRuntimeOverview';
import type { ControlMappingField } from '../../utils/control-mapping-editor';
import { PARAMETER_HELP } from '../../components/help/parameter-help';
import {
  ControlGroupRoutesError,
  saveControlGroupWithOptionalRoutes,
} from '../../utils/control-auto-routing';
import AvcMemberEditor from '../../components/control/AvcMemberEditor';
import { buildAvcMemberSignals, buildAvcMemberBindingEdits, collectAvcMemberMappingFields } from '../../utils/avc-member-bindings';
import type { AvcMemberEndpoints, AvcMemberPointKind } from '../../utils/avc-member-bindings';
import { controlEndpointKey, controlMappingFieldKey } from '../../utils/control-mapping-editor';
import { synchronizeAvcNumberFields } from '../../utils/avc-number-fields';
import { formatAutoRealtimeNumber, formatDecimalDisplay } from '../../utils/realtime-value';
import { RuntimeRestartError, formatErrorText, runWithRuntimeRestart } from '../../utils/runtime-restart';
import {
  mergeControlRuntimeUpdates,
  readControlRuntimeBool,
  readRemoteOperation,
} from '../../utils/control-runtime-values';
import type { RemoteOperationReadback } from '../../utils/control-runtime-values';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import {
  calculateControlAllocationShares,
  inferControlAllocationMode,
  resolveControlAllocationWeight,
} from '../../utils/control-allocation';
import type { ControlAllocationMode } from '../../utils/control-allocation';
import '../../components/control/control-modal.css';

const { Text } = Typography;

const AVC_MODULE_NAME = 'AVC';
const readAvcGroups = () => api.avcListGroups(true);
const readAvcDetail = (name: string) => api.avcGetGroup(name);

type AvcCommandMode = 'voltage' | 'q_total';
type AllocationMode = ControlAllocationMode;
type AvcControlMode = 1 | 2;

const CONTROL_MODE_EVENT_TRIGGERED = 1;
const CONTROL_MODE_PERIODIC_ALLOCATION = 2;
const CONTROL_MODE_LABELS: Record<number, string> = {
  0: '事件触发（兼容）',
  [CONTROL_MODE_EVENT_TRIGGERED]: '事件触发',
  [CONTROL_MODE_PERIODIC_ALLOCATION]: '周期分配',
};

const effectiveControlMode = (mode: number | null | undefined): AvcControlMode => (
  mode === CONTROL_MODE_PERIODIC_ALLOCATION ? CONTROL_MODE_PERIODIC_ALLOCATION : CONTROL_MODE_EVENT_TRIGGERED
);

type AvcGroupFormValues = {
  group_name: string;
  control_mode: AvcControlMode;
  calculation_execution_period_seconds: number;
  command_control_period_seconds: number;
  command_mode: AvcCommandMode;
  voltage_meas: AvcSignalSpec;
  voltage_cmd: AvcSignalSpec;
  q_total_cmd: AvcValueSpec;
  voltage_control: AvcVoltageControlConfig;
  strategy: { strategy_type: string };
  members: AvcMemberConfig[];
};

type GroupOperation = 'start' | 'stop' | 'delete' | 'remote-operation' | 'setpoint';

type RuntimeSnapshot = {
  connId: number;
  deviceRevision: number;
  updates: Record<string, DcPointUpdate>;
  publishedUpdates: Record<string, DcPointUpdate>;
};

const inferAllocationMode = (members: AvcMemberConfig[]): AllocationMode => {
  return inferControlAllocationMode(members.map((member) => ({
    controllable: member.controllable,
    weight: member.weight,
    basis: member.q_max_kvar - member.q_min_kvar,
  })));
};

const allocationModeLabel = (members: AvcMemberConfig[]): string => (
  {
    equal: '平均分配（等权）',
    proportional: '按可调范围比例',
    custom: '自定义权重比例',
  }[inferAllocationMode(members)]
);

const STATE_MAP: Record<number, { label: string; color: string }> = {
  0: { label: '未指定', color: 'default' },
  1: { label: '已停止', color: 'default' },
  2: { label: '运行中', color: 'green' },
  3: { label: '待删除', color: 'orange' },
};

const VALUE_MODE_LABELS: Record<number, string> = {
  0: '未指定',
  1: '绝对值',
  2: '增量值',
};

const DELTA_BASE_LABELS: Record<number, string> = {
  0: '未指定',
  1: '上一轮目标值',
  2: '当前实测值',
  3: '指定 base_tag',
};

const DEFAULT_POINT_KIND_LABELS: Record<number, string> = {
  0: '未指定',
  1: '理论可调无功下限',
  2: '理论可调无功上限',
  3: '当前可调无功下限',
  4: '当前可调无功上限',
  5: '调节返回值',
  6: '当前电压',
  7: '总无功目标',
  8: '总无功实测',
  9: '总无功偏差',
  10: '电压偏差',
  11: 'AVC功能投入',
  12: 'AVC远方操作',
  13: 'AVC增闭锁',
  14: 'AVC减闭锁',
};

// 上送使用下位机发布的固定默认点，切换命令模式时继续保留这些路由。
const AVC_REPORT_FIELDS = ['总无功实测', '总无功目标', '总无功偏差'].map((tag): ControlMappingField => ({
  label: tag,
  tag,
  direction: 'output',
}));

const AVC_RESERVED_DEFAULT_TAGS = new Set([
  '理论可调无功下限',
  '理论可调无功上限',
  '当前可调无功下限',
  '当前可调无功上限',
  '调节返回值',
  '当前电压',
  '总无功目标',
  '总无功实测',
  '总无功偏差',
  '电压偏差',
  'AVC功能投入',
  'AVC远方操作',
  'AVC增闭锁',
  'AVC减闭锁',
]);

const VALUE_MODE_OPTIONS = Object.entries(VALUE_MODE_LABELS)
  .filter(([value]) => Number(value) > 0)
  .map(([value, label]) => ({ value: Number(value), label }));

const DELTA_BASE_OPTIONS = Object.entries(DELTA_BASE_LABELS)
  .filter(([value]) => Number(value) > 0)
  .map(([value, label]) => ({ value: Number(value), label }));

const EMPTY_RUNTIME_UPDATES: Record<string, DcPointUpdate> = {};

const DEFAULT_VOLTAGE_SIGNAL: AvcSignalSpec = {
  tag: '',
  unit: 'kV',
  scale: 1,
  offset: 0,
};

const DEFAULT_Q_SIGNAL: AvcSignalSpec = {
  tag: '',
  unit: 'kVar',
  scale: 1,
  offset: 0,
};

const DEFAULT_MEMBER: AvcMemberConfig = {
  member_name: '',
  controllable: true,
  weight: 1,
  q_min_kvar: 0,
  q_max_kvar: 0,
  q_meas: { ...DEFAULT_Q_SIGNAL },
  q_set: {
    signal: { ...DEFAULT_Q_SIGNAL },
    mode: 1,
    delta_base: 0,
    base_tag: '',
  },
};

const buildEmptyGroupForm = (): AvcGroupFormValues => ({
  group_name: '控制组1',
  control_mode: CONTROL_MODE_EVENT_TRIGGERED,
  calculation_execution_period_seconds: 1,
  command_control_period_seconds: 4,
  command_mode: 'voltage',
  voltage_meas: { ...DEFAULT_VOLTAGE_SIGNAL, tag: '母线电压测量' },
  voltage_cmd: { ...DEFAULT_VOLTAGE_SIGNAL, tag: 'AVC目标电压命令' },
  q_total_cmd: {
    signal: { ...DEFAULT_Q_SIGNAL, tag: 'AVC总无功命令' },
    mode: 1,
    delta_base: 0,
    base_tag: '',
  },
  voltage_control: {
    kp: 1,
    deadband: 0,
  },
  strategy: { strategy_type: 'weighted' },
  members: [],
});

const cloneSignal = (signal: AvcSignalSpec | null | undefined): AvcSignalSpec => ({
  ...signal,
  tag: signal?.tag ?? '',
  unit: signal?.unit ?? '',
  scale: signal?.scale ?? 1,
  offset: signal?.offset ?? 0,
});

const cloneValueSpec = (spec: AvcValueSpec | null | undefined): AvcValueSpec => ({
  ...spec,
  signal: cloneSignal(spec?.signal),
  mode: spec?.mode ?? 1,
  delta_base: spec?.delta_base ?? 0,
  base_tag: spec?.base_tag ?? '',
});

const cloneVoltageControl = (
  config: AvcVoltageControlConfig | null | undefined,
): AvcVoltageControlConfig => ({
  ...config,
  kp: config?.kp ?? 1,
  deadband: config?.deadband ?? 0,
});

const cloneMember = (member: AvcMemberConfig | null | undefined): AvcMemberConfig => ({
  ...member,
  member_name: member?.member_name ?? '',
  controllable: member?.controllable ?? true,
  weight: member?.weight ?? 1,
  q_min_kvar: member?.q_min_kvar ?? 0,
  q_max_kvar: member?.q_max_kvar ?? 0,
  q_meas: cloneSignal(member?.q_meas),
  q_set: cloneValueSpec(member?.q_set),
});

const determineCommandMode = (config: AvcGroupConfig | null | undefined): AvcCommandMode =>
  config?.voltage_cmd ? 'voltage' : 'q_total';

const buildGroupFormValues = (config: AvcGroupConfig): AvcGroupFormValues => ({
  group_name: config.group_name,
  control_mode: effectiveControlMode(config.control_mode),
  calculation_execution_period_seconds: config.calculation_execution_period_seconds || 1,
  command_control_period_seconds: config.command_control_period_seconds || 4,
  command_mode: determineCommandMode(config),
  voltage_meas: cloneSignal(config.voltage_meas),
  voltage_cmd: cloneSignal(config.voltage_cmd),
  q_total_cmd: cloneValueSpec(config.q_total_cmd),
  voltage_control: cloneVoltageControl(config.voltage_control),
  strategy: { strategy_type: config.strategy?.strategy_type ?? 'weighted' },
  members: config.members.map((member) => cloneMember(member)),
});

const normalizeSignal = (signal: AvcSignalSpec | null | undefined): AvcSignalSpec | null => {
  if (!signal) {
    return null;
  }

  if (!signal.tag.trim()) {
    return null;
  }

  return {
    ...signal,
    tag: signal.tag.trim(),
    unit: signal.unit.trim(),
    scale: signal.scale ?? 1,
    offset: signal.offset ?? 0,
  };
};

const normalizeValueSpec = (spec: AvcValueSpec | null | undefined): AvcValueSpec | null => {
  if (!spec) {
    return null;
  }

  const signal = normalizeSignal(spec.signal);
  if (!signal) {
    return null;
  }

  return {
    ...spec,
    signal,
    mode: spec.mode ?? 1,
    delta_base: spec.mode === 2 ? (spec.delta_base ?? 0) : 0,
    base_tag: spec.mode === 2 && spec.delta_base === 3 ? spec.base_tag.trim() : '',
  };
};

const normalizeVoltageControl = (
  config: AvcVoltageControlConfig | null | undefined,
): AvcVoltageControlConfig | null => {
  if (!config) {
    return null;
  }

  return {
    ...config,
    kp: config.kp ?? 0,
    deadband: config.deadband ?? 0,
  };
};

const formatPointValue = (update: DcPointUpdate | null | undefined): string => {
  if (!update?.value) {
    return '—';
  }

  switch (update.value.type) {
    case 'Bool':
      return update.value.value ? '是' : '否';
    case 'Int':
      return String(update.value.value);
    case 'Double':
      return formatAutoRealtimeNumber(update.value.value);
    case 'Decimal':
      return formatDecimalDisplay(update.value.value);
    case 'String':
      return update.value.value;
    case 'Bytes':
      return `[${update.value.value.length} 字节]`;
    default:
      return '—';
  }
};

const findDuplicateGroupEndpointTags = (config: AvcGroupConfig): string[] => {
  const tagOwners = new Map<string, string[]>();

  const collectTag = (tag: string | null | undefined, owner: string) => {
    const normalizedTag = tag?.trim();
    if (!normalizedTag) {
      return;
    }

    const owners = tagOwners.get(normalizedTag) ?? [];
    owners.push(owner);
    tagOwners.set(normalizedTag, owners);
  };

  collectTag(config.voltage_meas?.tag, 'voltage_meas');
  collectTag(config.voltage_cmd?.tag, 'voltage_cmd');
  collectTag(config.q_total_cmd?.signal?.tag, 'q_total_cmd');
  if (config.q_total_cmd?.mode === 2 && config.q_total_cmd.delta_base === 3) {
    collectTag(config.q_total_cmd.base_tag, 'q_total_cmd.base_tag');
  }
  config.members.forEach((member, index) => {
    const memberLabel = member.member_name.trim() || `member #${index + 1}`;
    collectTag(member.q_meas?.tag, `${memberLabel}.q_meas`);
    collectTag(member.q_set?.signal?.tag, `${memberLabel}.q_set`);
    if (member.q_set?.mode === 2 && member.q_set.delta_base === 3) {
      collectTag(member.q_set.base_tag, `${memberLabel}.q_set.base_tag`);
    }
  });

  return Array.from(tagOwners.entries())
    .filter(([, owners]) => owners.length > 1)
    .map(([tag, owners]) => `${tag} (${owners.join('，')})`);
};

const assertNotReservedDefaultTag = (tag: string | null | undefined, fieldName: string) => {
  const normalizedTag = tag?.trim();
  if (normalizedTag && AVC_RESERVED_DEFAULT_TAGS.has(normalizedTag)) {
    throw new Error(`${fieldName} 不能使用 AVC 默认点保留 tag：${normalizedTag}`);
  }
};

const validateValueSpecForSubmit = (spec: AvcValueSpec | null | undefined, fieldName: string) => {
  if (!spec?.signal?.tag) {
    throw new Error(`${fieldName} 必须配置 signal.tag`);
  }

  assertNotReservedDefaultTag(spec.signal.tag, `${fieldName}.signal.tag`);
  if (spec.mode !== 1 && spec.mode !== 2) {
    throw new Error(`${fieldName}.mode 必须选择绝对值或增量值`);
  }

  if (spec.mode !== 2) {
    return;
  }

  if (![1, 2, 3].includes(spec.delta_base)) {
    throw new Error(`${fieldName}.delta_base 必须选择有效的增量基准`);
  }
  if (spec.delta_base === 3) {
    if (!spec.base_tag?.trim()) {
      throw new Error(`${fieldName}.base_tag 不能为空`);
    }
    assertNotReservedDefaultTag(spec.base_tag, `${fieldName}.base_tag`);
  }
};

const reservedTagRules = (fieldName: string) => [
  {
    validator: async (_rule: unknown, value: unknown) => {
      assertNotReservedDefaultTag(String(value ?? ''), fieldName);
    },
  },
];

const requiredTagRules = (fieldName: string) => [
  { required: true, whitespace: true, message: `${fieldName} 不能为空` },
  ...reservedTagRules(fieldName),
];

const valueModeRules = (fieldName: string) => [
  {
    validator: async (_rule: unknown, value: unknown) => {
      if (value !== 1 && value !== 2) {
        throw new Error(`${fieldName} 必须选择绝对值或增量值`);
      }
    },
  },
];

const deltaBaseRules = (fieldName: string) => [
  {
    validator: async (_rule: unknown, value: unknown) => {
      if (value !== 1 && value !== 2 && value !== 3) {
        throw new Error(`${fieldName} 必须选择有效的增量基准`);
      }
    },
  },
];

const validateGroupConfig = (config: AvcGroupConfig) => {
  if (!config.group_name.trim()) {
    throw new Error('请输入控制组名称');
  }

  if (effectiveControlMode(config.control_mode) === CONTROL_MODE_PERIODIC_ALLOCATION) {
    if (!Number.isFinite(config.calculation_execution_period_seconds)
      || config.calculation_execution_period_seconds < 1
      || config.calculation_execution_period_seconds > 15) {
      throw new Error('计算执行周期必须在 1～15 秒范围内');
    }
    if (!Number.isFinite(config.command_control_period_seconds)
      || config.command_control_period_seconds < 4
      || config.command_control_period_seconds > 30) {
      throw new Error('命令控制周期必须在 4～30 秒范围内');
    }
  }

  if (!config.voltage_meas?.tag) {
    throw new Error('请配置电压量测点 voltage_meas');
  }
  assertNotReservedDefaultTag(config.voltage_meas.tag, 'voltage_meas.tag');

  const hasVoltageCommand = Boolean(config.voltage_cmd?.tag);
  const hasQTotalCommand = Boolean(config.q_total_cmd?.signal?.tag);
  if (hasVoltageCommand === hasQTotalCommand) {
    throw new Error('目标电压命令和总无功命令必须二选一');
  }

  if (hasVoltageCommand && !config.voltage_control) {
    throw new Error('目标电压模式必须配置电压控制参数');
  }
  if (hasVoltageCommand) {
    assertNotReservedDefaultTag(config.voltage_cmd?.tag, 'voltage_cmd.tag');
    if (!config.voltage_control || !Number.isFinite(config.voltage_control.kp) || config.voltage_control.kp <= 0) {
      throw new Error('voltage_control.kp 必须大于 0');
    }
    if (!Number.isFinite(config.voltage_control.deadband) || config.voltage_control.deadband < 0) {
      throw new Error('voltage_control.deadband 不能小于 0');
    }
  } else if (hasQTotalCommand) {
    validateValueSpecForSubmit(config.q_total_cmd, 'q_total_cmd');
  }
};

const validateMembers = (members: AvcMemberConfig[], allocationMode: AllocationMode) => {
  if (members.length === 0) {
    throw new Error('至少添加一个成员');
  }

  const memberNames = new Set<string>();
  members.forEach((member, index) => {
    const memberLabel = member.member_name.trim() || `member #${index + 1}`;
    if (allocationMode === 'proportional' && member.controllable && member.q_max_kvar <= member.q_min_kvar) {
      throw new Error(`${member.member_name || '可控成员'} 的无功上限必须大于下限`);
    }
    if (!member.member_name.trim()) {
      throw new Error(`成员 #${index + 1} 缺少 member_name`);
    }
    if (memberNames.has(member.member_name.trim())) {
      throw new Error(`成员名称不能重复：${member.member_name.trim()}`);
    }
    memberNames.add(member.member_name.trim());
    if (!member.q_meas?.tag) {
      throw new Error(`${memberLabel} 缺少 q_meas`);
    }
    assertNotReservedDefaultTag(member.q_meas.tag, `${memberLabel}.q_meas.tag`);
    if (member.q_min_kvar > member.q_max_kvar) {
      throw new Error(`${memberLabel} 的 q_min_kvar 不能大于 q_max_kvar`);
    }
    if (member.controllable && !member.q_set?.signal?.tag) {
      throw new Error(`${memberLabel} 为可控成员，必须配置 q_set`);
    }
    if (member.controllable && (member.weight ?? 0) <= 0) {
      throw new Error(`${memberLabel} 的 weight 必须大于 0`);
    }
    if (member.controllable) {
      validateValueSpecForSubmit(member.q_set, `${memberLabel}.q_set`);
    } else if (member.q_set) {
      validateValueSpecForSubmit(member.q_set, `${memberLabel}.q_set`);
    }
  });
};

// 映射字段只包含当前命令模式和增量基准实际使用的本地点位。
const buildAvcMappingFields = (config: Pick<AvcGroupConfig, 'voltage_meas' | 'voltage_cmd' | 'q_total_cmd' | 'members'>): ControlMappingField[] => {
  const fields: ControlMappingField[] = [];
  const add = (label: string, tag: string | null | undefined, direction: 'input' | 'output') => {
    if (tag?.trim()) fields.push({ label, tag: tag.trim(), direction });
  };
  add('电压量测', config.voltage_meas?.tag, 'input');
  add('目标电压命令', config.voltage_cmd?.tag, 'input');
  add('总无功命令', config.q_total_cmd?.signal?.tag, 'input');
  if (config.q_total_cmd?.mode === 2 && config.q_total_cmd.delta_base === 3) {
    add('总无功增量基准', config.q_total_cmd.base_tag, 'input');
  }
  config.members.forEach((member, index) => {
    const label = member.member_name || `成员 ${index + 1}`;
    add(`${label} / 无功量测`, member.q_meas?.tag, 'input');
    if (member.controllable) {
      add(`${label} / 无功设定`, member.q_set?.signal?.tag, 'output');
      if (member.q_set?.mode === 2 && member.q_set.delta_base === 3) {
        add(`${label} / 增量基准`, member.q_set.base_tag, 'input');
      }
    }
  });
  return fields;
};

const collectObservedTags = (group: AvcGroupInfo | null, members: AvcMemberConfig[]): string[] => {
  if (!group?.config) {
    return [];
  }

  const tags = new Set<string>();
  const collectTag = (tag: string | null | undefined) => {
    const normalizedTag = tag?.trim();
    if (normalizedTag) {
      tags.add(normalizedTag);
    }
  };

  buildAvcMappingFields({ ...group.config, members }).forEach((field) => collectTag(field.tag));
  group.default_points.forEach((point) => collectTag(point.tag));

  return Array.from(tags);
};

type GroupDraft = ControlGroupDraft<AvcGroupConfig, AvcGroupFormValues, AvcMemberConfig, AvcMemberEndpoints> & {
  baseline: string;
  editorTab?: string;
  advancedSignalKeys?: string[];
};

const AVC: React.FC = () => {
  const { read: readGroupDraft, write: writeGroupDraft, clear: clearGroupDraft } = useConfigDraft<GroupDraft>('/control');
  const [groupDraftAvailable, setGroupDraftAvailable] = useState(() => Boolean(readGroupDraft('avc')));
  const [draftOriginal, setDraftOriginal] = useState<GroupDraft['original']>(null);
  const [messageApi, contextHolder] = message.useMessage();
  const {
    groups, selectedGroupName, selectGroup, setGroups, loading, groupRevision, connectionTarget,
    refreshGroups, confirmGroupState, canOperate, assertTarget, view: groupView, readStatus,
  } = useControlGroups(AVC_MODULE_NAME, readAvcGroups, messageApi, readAvcDetail);
  const [runtimePoller] = useState(createControlRuntimePoller);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeQueryError, setRuntimeError] = useState<string | null>(null);
  const runtimeError = runtimeQueryError ?? readStatus.error;
  const [groupOperation, setGroupOperation] = useState<GroupOperation | null>(null);
  const [remoteOperationReadback, setRemoteOperationReadback] = useState<RemoteOperationReadback | null>(null);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [groupEditorTab, setGroupEditorTab] = useState('basic');
  const [advancedSignalKeys, setAdvancedSignalKeys] = useState<string[]>([]);
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [groupSubmitting, setGroupSubmitting] = useState(false);
  const [renameSubmitting, setRenameSubmitting] = useState(false);
  const [memberSubmitting, setMemberSubmitting] = useState(false);
  const [editingGroup, setEditingGroup] = useState<AvcGroupConfig | null>(null);
  const [editingMemberIndex, setEditingMemberIndex] = useState<number | null>(null);
  const [allocationMode, setAllocationMode] = useState<AllocationMode>('equal');
  const [membersDraft, setMembersDraft] = useState<AvcMemberConfig[]>([]);
  const [removedMemberFields, setRemovedMemberFields] = useState<ControlMappingField[]>([]);
  const [memberEndpoints, setMemberEndpoints] = useState<AvcMemberEndpoints>({});
  const [memberInitialEndpoints, setMemberInitialEndpoints] = useState<AvcMemberEndpoints>({});
  const [memberEndpointChanges, setMemberEndpointChanges] = useState<AvcMemberEndpoints>({});
  const [memberDirty, setMemberDirty] = useState(false);
  const [pendingRouteError, setPendingRouteError] = usePendingControlRoutes('AVC');
  const mappings = useControlMappings('AVC', memberModalOpen);
  const [groupDraftBaseline, setGroupDraftBaseline] = useState('');
  const [runtimeSnapshot, setRuntimeSnapshot] = useState<RuntimeSnapshot | null>(null);
  const groupSubmittingRef = useRef(false);
  const groupOperationRef = useRef<GroupOperation | null>(null);
  const runtimeRequestIdRef = useRef(0);
  const runtimeErrorToastRef = useRef<{ text: string; at: number } | null>(null);
  const [modalApi, modalContextHolder] = Modal.useModal();
  const [groupForm] = Form.useForm<AvcGroupFormValues>();
  const [renameForm] = Form.useForm<{ old_group_name: string; new_group_name: string }>();
  const [memberForm] = Form.useForm<AvcMemberConfig>();
  const [searchParams] = useSearchParams();
  const watchedMember = Form.useWatch([], { form: memberForm, preserve: true });

  const groupValues = Form.useWatch([], { form: groupForm, preserve: true }) as AvcGroupFormValues | undefined;
  const currentGroupName = String(groupValues?.group_name ?? editingGroup?.group_name ?? '').trim();
  const memberPointOptions = useMemo(() => mappings.options.filter((option) =>
    option.endpoint.module_name !== AVC_MODULE_NAME || option.endpoint.conn_name !== currentGroupName),
  [mappings.options, currentGroupName]);
  const commandMode = Form.useWatch('command_mode', groupForm) ?? 'voltage';
  const signalFields = [
    { path: ['voltage_meas'], label: '电压量测点 tag', placeholder: 'bus_voltage_meas', unit: 'kV' },
    commandMode === 'voltage'
      ? { path: ['voltage_cmd'], label: '目标电压命令 tag', placeholder: 'bus_voltage_cmd', unit: 'kV' }
      : { path: ['q_total_cmd', 'signal'], label: '总无功命令 tag', placeholder: 'q_total_cmd', unit: 'kVar' },
  ];
  const mappingFields = buildAvcMappingFields({
    voltage_meas: groupValues?.voltage_meas ?? null,
    voltage_cmd: commandMode === 'voltage' ? groupValues?.voltage_cmd ?? null : null,
    q_total_cmd: commandMode === 'q_total' ? groupValues?.q_total_cmd ?? null : null,
    members: [],
  });
  const controlMode = effectiveControlMode(Form.useWatch('control_mode', groupForm));
  const qTotalMode = Form.useWatch(['q_total_cmd', 'mode'], groupForm) ?? 1;
  const qTotalDeltaBase = Form.useWatch(['q_total_cmd', 'delta_base'], groupForm) ?? 0;
  const selectedGroup = useMemo(
    () => groups.find((item) => item.config?.group_name === selectedGroupName) ?? null,
    [groups, selectedGroupName],
  );

  const allocationShares = useMemo(() => calculateControlAllocationShares(
    membersDraft.map((member) => ({
      controllable: member.controllable,
      weight: member.weight,
      basis: member.q_max_kvar - member.q_min_kvar,
    })),
  ), [membersDraft]);

  const handleAllocationModeChange = useCallback((mode: AllocationMode) => {
    setAllocationMode(mode);
    if (mode !== 'custom') {
      setMembersDraft((prev) => prev.map((member) => {
        if (!member.controllable) return member;
        const range = member.q_max_kvar - member.q_min_kvar;
        // 显式切换分配方式后，旧 Decimal20 权重不能覆盖新的分配结果。
        return synchronizeAvcNumberFields({ ...member, weight: resolveControlAllocationWeight(mode, range, member.weight) }, undefined, ['weight']);
      }));
    }
  }, []);

  const handleMemberWeightChange = useCallback((index: number, value: number | null) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    setMembersDraft((prev) => prev.map((member, memberIndex) => (
      memberIndex === index ? synchronizeAvcNumberFields({ ...member, weight: value }, member, ['weight']) : member
    )));
  }, []);
  const selectedConfig = selectedGroup?.config ?? null;
  const currentSnapshot = runtimeSnapshot?.connId === selectedGroup?.conn_id
    && runtimeSnapshot?.deviceRevision === connectionTarget.revision ? runtimeSnapshot : null;
  const runtimeUpdates = currentSnapshot?.updates ?? EMPTY_RUNTIME_UPDATES;
  const runtimeMaxAgeMs = Math.max(30000, Math.max(
    selectedConfig?.calculation_execution_period_seconds || 1,
    selectedConfig?.command_control_period_seconds || 4,
  ) * 3000);
  const currentView = normalizeControlView(searchParams.get(CONTROL_VIEW_QUERY_KEY));
  const functionEnabled = readControlRuntimeBool(
    runtimeUpdates,
    selectedGroup?.default_points.find((point) => point.kind === 11)?.tag,
    selectedGroup?.function_enabled ?? false,
  );
  const remoteTag = selectedGroup?.default_points.find((point) => point.kind === 12)?.tag;
  const remotePoint = remoteTag ? runtimeUpdates[remoteTag] : undefined;
  const remoteEnabled = selectedGroup && remoteTag
    ? readRemoteOperation(selectedGroup, remotePoint, remoteOperationReadback)
    : null;
  const groupBusy = !groupView.ready || groupOperation !== null || groupSubmitting;
  const remoteOperationDisabled = groupBusy || !!connectionTarget.pending || selectedGroup?.state === 3;

  const beginGroupOperation = useCallback((operation: GroupOperation) => {
    if (!canOperate() || groupOperationRef.current || groupSubmittingRef.current) {
      return false;
    }
    groupOperationRef.current = operation;
    setGroupOperation(operation);
    return true;
  }, [canOperate]);

  const endGroupOperation = useCallback(() => {
    groupOperationRef.current = null;
    setGroupOperation(null);
  }, []);

  const getGroupState = useCallback(async (groupName: string): Promise<number | null> => {
    const group = await api.avcGetGroup(groupName, true);
    if (group.config?.group_name !== groupName) throw new Error('AVC 控制组名称已变化');
    return group.state;
  }, []);

  const { windowMembers, observeMember } = useMemberWindow(selectedGroup?.config?.members, currentView === 'strategy');
  const observedRuntimeTags = useMemo(() => currentView === 'default-points'
    ? [...new Set(selectedGroup?.default_points.map(point => point.tag.trim()).filter(Boolean) ?? [])]
    : collectObservedTags(selectedGroup, windowMembers), [currentView, selectedGroup, windowMembers]);
  const runtimeRead = useControlWindowRead(connectionTarget, selectedGroup, currentView);
  const runtimeAllocation = useMemo(() => selectedGroup?.config
    ? allocationModeLabel(selectedGroup.config.members) : '', [selectedGroup]);

  const refreshRuntime = useCallback(async (foreground: boolean) => {
    const device = getModuleOpsConnectionChange();
    if (device.pending || groupRevision !== device.revision) return;
    const requestId = runtimeRequestIdRef.current + 1;
    runtimeRequestIdRef.current = requestId;
    if (!selectedGroup?.conn_id || observedRuntimeTags.length === 0) {
      setRuntimeSnapshot(null);
      setRuntimeError(null);
      setRuntimeLoading(false);
      return;
    }

    if (foreground) setRuntimeLoading(true);
    try {
      const [destinationUpdates, sourceUpdates] = await readControlPair(
        typeof api.dcReadVisiblePoints === 'function'
          ? runtimeRead.destination(selectedGroup.conn_id, observedRuntimeTags)
          : api.dcGetLatest(selectedGroup.conn_id, observedRuntimeTags),
        typeof api.dcReadVisiblePoints === 'function'
          ? runtimeRead.source(selectedGroup.conn_id, observedRuntimeTags)
          : api.dcGetSourceLatest(selectedGroup.conn_id, observedRuntimeTags),
      );
      if (requestId !== runtimeRequestIdRef.current || device !== getModuleOpsConnectionChange()) {
        return;
      }
      if (runtimeRead.acceptPair(destinationUpdates, sourceUpdates)) {
        setRuntimeSnapshot({
          connId: selectedGroup.conn_id,
          deviceRevision: device.revision,
          updates: mergeControlRuntimeUpdates(destinationUpdates, sourceUpdates),
          publishedUpdates: mergeControlRuntimeUpdates([], sourceUpdates),
        });
      }
      setRuntimeError(null);
    } catch (error) {
      if (requestId !== runtimeRequestIdRef.current || device !== getModuleOpsConnectionChange()) {
        return;
      }
      const errorText = formatErrorText(error);
      setRuntimeError(errorText || '读取 AVC 运行数据失败');
      const now = Date.now();
      const previousToast = runtimeErrorToastRef.current;
      if (!previousToast || previousToast.text !== errorText || now - previousToast.at >= 30000) {
        messageApi.error(`刷新 AVC 运行监视失败: ${errorText}`);
        runtimeErrorToastRef.current = { text: errorText, at: now };
      }
    } finally {
      if (requestId === runtimeRequestIdRef.current) {
        setRuntimeLoading(false);
      }
    }
  }, [groupRevision, messageApi, observedRuntimeTags, runtimeRead, selectedGroup?.conn_id]);

  useEffect(() => {
    if ((currentView !== 'strategy' && currentView !== 'default-points') || !selectedGroup?.conn_id) {
      runtimeRequestIdRef.current += 1;
      setRuntimeSnapshot(null);
      setRuntimeError(null);
      setRuntimeLoading(false);
      return;
    }

    if (groupRevision === null) {
      setRuntimeLoading(false);
      return;
    }
    const stop = runtimePoller.start(refreshRuntime);
    return () => {
      stop();
      runtimeRequestIdRef.current += 1;
    };
  }, [currentView, groupRevision, refreshRuntime, runtimePoller, selectedGroup?.conn_id]);

  useEffect(() => {
    if (currentView === 'default-points') {
      console.info('AVC 默认点页已切换', { groupName: selectedGroupName });
    }
  }, [currentView, selectedGroupName]);

  const handleSelectGroup = useCallback((groupName: string) => {
    if (!canOperate() || groupOperationRef.current || groupSubmittingRef.current || groupName === selectedGroupName) {
      return;
    }
    runtimeRequestIdRef.current += 1;
    setRuntimeError(null);
    selectGroup(groupName);
  }, [canOperate, selectGroup, selectedGroupName]);

  const handleSelectMemberEndpoint = (kind: AvcMemberPointKind, endpoints: DcEndpoint[]) => {
    setMemberDirty(true);
    setMemberEndpoints((previous) => ({ ...previous, [kind]: endpoints }));
    const initial = (memberInitialEndpoints[kind] ?? []).map(controlEndpointKey).sort();
    const selected = endpoints.map(controlEndpointKey).sort();
    setMemberEndpointChanges((previous) => {
      const next = { ...previous };
      if (JSON.stringify(initial) === JSON.stringify(selected)) delete next[kind];
      else next[kind] = endpoints;
      return next;
    });
    if (!memberForm.getFieldValue('member_name') && endpoints[0]) {
      memberForm.setFieldValue('member_name', endpoints[0].conn_name);
    }
  };

  const openCreateGroup = useCallback(() => {
    if (!canOperate()) return;
    if (readGroupDraft('avc')) { messageApi.info('请先继续编辑或放弃现有草稿'); return; }
    if (pendingRouteError) { messageApi.warning('请先完成待处理映射的重试，再修改控制组配置'); return; }
    setDraftOriginal(null);
    setEditingGroup(null);
    setGroupEditorTab('basic');
    setAdvancedSignalKeys([]);
    setAllocationMode('equal');
    setMembersDraft([]);
    setRemovedMemberFields([]);
    setMemberModalOpen(false);
    setMemberDirty(false);
    groupForm.resetFields();
    groupForm.setFieldsValue(buildEmptyGroupForm());
    setGroupDraftBaseline(controlDraftFingerprint({ values: groupForm.getFieldsValue(true), members: [], allocation: 'equal' }));
    void mappings.open('', undefined);
    setGroupModalOpen(true);
  }, [canOperate, groupForm, mappings, messageApi, pendingRouteError, readGroupDraft]);

  const openEditGroup = useCallback(() => {
    if (!canOperate() || groupOperationRef.current || groupSubmittingRef.current) return;
    if (readGroupDraft('avc')) { messageApi.info('请先继续编辑或放弃现有草稿'); return; }
    if (pendingRouteError) { messageApi.warning('请先完成待处理映射的重试，再修改控制组配置'); return; }
    if (!selectedConfig || (selectedGroup?.state !== 1 && selectedGroup?.state !== 2)) {
      return;
    }

    setDraftOriginal({ connId: selectedGroup?.conn_id ?? 0, fingerprint: controlDraftFingerprint(selectedConfig) });
    setEditingGroup(selectedConfig);
    setGroupEditorTab('basic');
    setAdvancedSignalKeys([]);
    setAllocationMode(inferAllocationMode(selectedConfig.members));
    setMembersDraft(selectedConfig.members.map((member) => cloneMember(member)));
    setRemovedMemberFields([]);
    setMemberModalOpen(false);
    setMemberDirty(false);
    groupForm.resetFields();
    groupForm.setFieldsValue(buildGroupFormValues(selectedConfig));
    setGroupDraftBaseline(controlDraftFingerprint({ values: groupForm.getFieldsValue(true), members: selectedConfig.members.map(cloneMember), allocation: inferAllocationMode(selectedConfig.members) }));
    void mappings.open(selectedConfig.group_name, selectedGroup?.conn_id);
    setGroupModalOpen(true);
  }, [canOperate, groupForm, mappings, selectedConfig, selectedGroup, messageApi, pendingRouteError, readGroupDraft]);

  const openRenameGroup = useCallback(() => {
    if (!canOperate()) return;
    if (pendingRouteError) { messageApi.warning('请先完成待处理映射的重试，再修改控制组配置'); return; }
    if (!selectedConfig) {
      return;
    }

    renameForm.resetFields();
    renameForm.setFieldsValue({
      old_group_name: selectedConfig.group_name,
      new_group_name: '',
    });
    setRenameModalOpen(true);
  }, [canOperate, renameForm, selectedConfig, messageApi, pendingRouteError]);

  const openCreateMember = () => {
    if (memberModalOpen || groupSubmitting || mappings.loading || mappings.error) return;
    setEditingMemberIndex(null);
    setMemberEndpoints({});
    setMemberInitialEndpoints({});
    setMemberEndpointChanges({});
    setMemberDirty(false);
    memberForm.resetFields();
    memberForm.setFieldsValue(cloneMember(DEFAULT_MEMBER));
    setMemberModalOpen(true);
    console.info('AVC 添加成员弹窗已打开');
  };

  const openEditMember = (index: number) => {
    if (memberModalOpen || groupSubmitting || mappings.loading || mappings.error) return;
    const member = membersDraft[index];
    if (!member) return;
    const endpoints: AvcMemberEndpoints = {};
    for (const field of collectAvcMemberMappingFields([member])) {
      const kind: AvcMemberPointKind = field.direction === 'output' ? 'q_set'
        : field.tag === member.q_meas?.tag ? 'q_meas' : 'base_tag';
      endpoints[kind] = mappings.getEndpoints(field);
    }
    setEditingMemberIndex(index);
    setMemberEndpoints(endpoints);
    setMemberInitialEndpoints(endpoints);
    setMemberEndpointChanges({});
    setMemberDirty(false);
    memberForm.resetFields();
    memberForm.setFieldsValue(cloneMember(member));
    setMemberModalOpen(true);
    console.info('AVC 编辑成员弹窗已打开', { 成员: member.member_name });
  };

  const handleDeleteGroup = useCallback(
    async (groupName: string) => {
      if (pendingRouteError) { messageApi.warning('请先完成待处理映射的重试，再删除控制组'); return; }
      if (!beginGroupOperation('delete')) {
        return;
      }
      try {
        await api.avcDeleteGroup(groupName);
        messageApi.success(`控制组 ${groupName} 已删除`);
        await refreshGroups();
      } catch (error) {
        messageApi.error(`删除控制组失败: ${error}`);
        await refreshGroups();
      } finally {
        endGroupOperation();
      }
    },
    [beginGroupOperation, endGroupOperation, messageApi, refreshGroups, pendingRouteError],
  );

  const handleStartGroup = useCallback(async () => {
    if (!selectedGroupName || selectedGroup?.state !== 1 || !beginGroupOperation('start')) {
      return;
    }

    try {
      await api.avcStartGroup(selectedGroupName);
      messageApi.success('启动控制组请求已发送，正在确认状态');
      await confirmGroupState();
    } catch (error) {
      messageApi.error(`启动控制组失败: ${error}`);
      await refreshGroups();
    } finally {
      endGroupOperation();
    }
  }, [beginGroupOperation, confirmGroupState, endGroupOperation, messageApi, refreshGroups, selectedGroup, selectedGroupName]);

  const handleRemoteOperation = async (nextRemoteEnabled: boolean) => {
    const groupName = selectedConfig?.group_name;
    const isCurrent = () => connectionTarget === getModuleOpsConnectionChange() && getAppMode() === 'online';
    if (!groupName || !selectedGroup || remoteEnabled === null || remoteOperationDisabled || !isCurrent() || !beginGroupOperation('remote-operation')) return;

    try {
      const group = await api.avcSetRemoteOperation(groupName, nextRemoteEnabled);
      if (!isCurrent()) return;
      if (group.conn_id !== selectedGroup.conn_id) throw new Error('控制组已变更，请刷新后核对当前模式。');
      setRemoteOperationReadback({ connId: group.conn_id, previousPointTimestamp: remotePoint?.ts_ms ?? 0 });
      setGroups((previous) => previous.map((item) => item.conn_id === group.conn_id ? group : item));
      console.info('AVC 远方／就地状态已确认', { 控制组: groupName, 远方: group.remote_enabled });
      messageApi.success(`「${groupName}」已切换至${group.remote_enabled ? '远方' : '就地'}`);
    } catch (error) {
      if (!isCurrent()) return;
      console.error('AVC 远方／就地切换失败', { 控制组: groupName, 错误: formatErrorText(error) });
      messageApi.error(formatErrorText(error));
      await refreshGroups();
    } finally {
      endGroupOperation();
    }
  };

  const handleStopGroup = useCallback(async () => {
    if (!selectedGroupName || selectedGroup?.state !== 2 || !beginGroupOperation('stop')) {
      return;
    }

    try {
      await api.avcStopGroup(selectedGroupName);
      messageApi.success('停止控制组请求已发送，正在确认状态');
      await confirmGroupState();
    } catch (error) {
      messageApi.error(`停止控制组失败: ${error}`);
      await refreshGroups();
    } finally {
      endGroupOperation();
    }
  }, [beginGroupOperation, confirmGroupState, endGroupOperation, messageApi, refreshGroups, selectedGroup, selectedGroupName]);

  const groupDraftChanged = useMemo(() => Boolean(groupValues && controlDraftFingerprint({
    values: groupValues, members: membersDraft, allocation: allocationMode,
  }) !== groupDraftBaseline), [groupValues, membersDraft, allocationMode, groupDraftBaseline]);
  const draftChanged = groupDraftChanged || memberDirty || mappings.changed;
  const { changed: mappingsChanged, edited: editedMappings, routes: mappingRoutes, loading: mappingsLoading, error: mappingsError } = mappings;

  useLayoutEffect(() => {
    if (!groupModalOpen) return;
    const currentValues = groupForm.getFieldsValue(true);
    const groupChanged = controlDraftFingerprint({ values: currentValues, members: membersDraft, allocation: allocationMode }) !== groupDraftBaseline;
    if (!groupChanged && !memberDirty && !mappingsChanged) {
      clearGroupDraft('avc');
      return;
    }
    const existingMapping = readGroupDraft('avc')?.mapping;
    writeGroupDraft('avc', {
      original: draftOriginal,
      editingGroup,
      values: structuredClone(currentValues),
      allocationMode,
      members: membersDraft,
      removedMemberFields,
      baseline: groupDraftBaseline,
      editorTab: groupEditorTab,
      advancedSignalKeys,
      mapping: mappingsLoading || mappingsError ? existingMapping : { routes: mappingRoutes, edited: editedMappings },
      member: memberModalOpen && memberDirty ? {
        index: editingMemberIndex,
        values: structuredClone(memberForm.getFieldsValue(true)),
        endpoints: memberEndpoints,
        initialEndpoints: memberInitialEndpoints,
        endpointChanges: memberEndpointChanges,
      } : undefined,
    });
  }, [
    advancedSignalKeys, groupDraftBaseline, groupEditorTab, allocationMode, clearGroupDraft, draftOriginal, editedMappings, editingGroup,
    editingMemberIndex, groupForm, groupModalOpen, mappingRoutes, mappingsChanged, mappingsError, mappingsLoading,
    memberDirty, memberModalOpen, memberEndpointChanges, memberEndpoints, memberForm, memberInitialEndpoints,
    membersDraft, readGroupDraft, removedMemberFields, groupValues, watchedMember, writeGroupDraft,
  ]);

  const dismissGroupDraft = useCallback(() => {
    clearGroupDraft('avc');
    setGroupDraftAvailable(false);
    setGroupModalOpen(false);
  }, [clearGroupDraft]);

  const minimizeGroupDraft = () => {
    setGroupDraftAvailable(Boolean(readGroupDraft('avc')));
    setGroupModalOpen(false);
  };

  const resumeGroupDraft = () => {
    if (!canOperate() || groupOperationRef.current || groupSubmittingRef.current || pendingRouteError) return;
    const draft = readGroupDraft('avc');
    if (!draft) return;
    setDraftOriginal(draft.original);
    setEditingGroup(draft.editingGroup);
    setAllocationMode(draft.allocationMode);
    setMembersDraft(draft.members);
    setRemovedMemberFields(draft.removedMemberFields);
    setGroupDraftBaseline(draft.baseline);
    setGroupEditorTab(draft.member ? 'members' : draft.editorTab ?? 'basic');
    setAdvancedSignalKeys(draft.advancedSignalKeys ?? []);
    groupForm.resetFields();
    groupForm.setFieldsValue(structuredClone(draft.values));
    setMemberModalOpen(Boolean(draft.member));
    setMemberDirty(Boolean(draft.member));
    if (draft.member) {
      setEditingMemberIndex(draft.member.index);
      setMemberEndpoints(draft.member.endpoints);
      setMemberInitialEndpoints(draft.member.initialEndpoints);
      setMemberEndpointChanges(draft.member.endpointChanges);
      memberForm.resetFields();
      memberForm.setFieldsValue(structuredClone(draft.member.values));
    }
    const name = draft.editingGroup?.group_name;
    if (name) handleSelectGroup(name);
    void mappings.open(name ?? '', draft.original?.connId, draft.mapping);
    setGroupModalOpen(true);
  };

  const handleGroupSubmit = useCallback(async () => {
    if (!canOperate() || groupSubmittingRef.current || groupOperationRef.current || memberModalOpen || memberSubmitting || mappings.loading || mappings.error || pendingRouteError) return;
    groupSubmittingRef.current = true;
    setGroupSubmitting(true);
    let savedGroup: AvcGroupInfo | null = null;
    let savedGroupName = '';
    let plannedRouteCount = 0;
    try {
      const values = await groupForm.validateFields().catch((error: unknown) => {
        const first = (error as { errorFields?: Array<{ name: Array<string | number> }> }).errorFields?.[0];
        if (!first) throw error;
        setGroupEditorTab('basic');
        if (first.name[0] === 'voltage_meas' || first.name[0] === 'voltage_cmd' || first.name[1] === 'signal') {
          setAdvancedSignalKeys(['signals']);
        }
        console.info('AVC 保存校验未通过，已定位到基础与总控页', { 字段: first.name });
        requestAnimationFrame(() => requestAnimationFrame(() => groupForm.scrollToField(first.name, { block: 'center', focus: true })));
        throw new Error('请检查基础与总控页中标记的配置项');
      });
      const config: AvcGroupConfig = {
        group_name: editingGroup?.group_name ?? values.group_name.trim(),
        control_mode: effectiveControlMode(values.control_mode),
        calculation_execution_period_seconds: values.calculation_execution_period_seconds ?? 1,
        command_control_period_seconds: values.command_control_period_seconds ?? 4,
        voltage_meas: normalizeSignal(synchronizeAvcNumberFields(values.voltage_meas, editingGroup?.voltage_meas ?? undefined, ['scale', 'offset'])),
        voltage_cmd: values.command_mode === 'voltage' ? normalizeSignal(synchronizeAvcNumberFields(values.voltage_cmd, editingGroup?.voltage_cmd ?? undefined, ['scale', 'offset'])) : null,
        q_total_cmd: values.command_mode === 'q_total' ? normalizeValueSpec({ ...values.q_total_cmd,
          signal: synchronizeAvcNumberFields(values.q_total_cmd.signal!, editingGroup?.q_total_cmd?.signal ?? undefined, ['scale', 'offset']),
        }) : null,
        voltage_control:
          values.command_mode === 'voltage' ? normalizeVoltageControl(synchronizeAvcNumberFields(values.voltage_control, editingGroup?.voltage_control ?? undefined, ['kp', 'deadband'])) : null,
        strategy: { strategy_type: values.strategy?.strategy_type ?? 'weighted' },
        members: membersDraft.map((member) => synchronizeAvcNumberFields({
          ...member,
          member_name: member.member_name.trim(),
          controllable: member.controllable ?? true,
          weight: member.controllable
            ? allocationMode === 'equal'
              ? 1
              : allocationMode === 'proportional'
                ? member.q_max_kvar - member.q_min_kvar
                : (member.weight ?? 0)
            : (member.weight ?? 0),
          q_min_kvar: member.q_min_kvar ?? 0,
          q_max_kvar: member.q_max_kvar ?? 0,
          q_meas: normalizeSignal(member.q_meas),
          q_set: member.controllable ? normalizeValueSpec(member.q_set) : null,
        }, member, ['weight', 'q_min_kvar', 'q_max_kvar'])),
      };

      try {
        validateGroupConfig(config);
      } catch (error) {
        setGroupEditorTab('basic');
        throw error;
      }
      try {
        validateMembers(config.members, allocationMode);
      } catch (error) {
        setGroupEditorTab('members');
        console.info('AVC 保存校验未通过，已定位到成员设备页');
        throw error;
      }
      const duplicateTags = findDuplicateGroupEndpointTags(config);
      if (duplicateTags.length > 0) {
        throw new Error(`同一 AVC 控制组内 DataBus tag 不能重复: ${duplicateTags.join('；')}`);
      }
      savedGroupName = config.group_name;

      // 原成员及已确认草稿的旧字段参与计划，确保删除/换点只清理对应路由。
      const planFields = [
        ...buildAvcMappingFields(config),
        ...AVC_REPORT_FIELDS,
        ...collectAvcMemberMappingFields(editingGroup?.members ?? []),
        ...removedMemberFields,
      ];
      const originalGroupFields = editingGroup ? buildAvcMappingFields({ ...editingGroup, members: [] }) : [];
      const activeKeys = new Set(buildAvcMappingFields(config).map(controlMappingFieldKey));
      const clearedFields = originalGroupFields.filter((field) => !activeKeys.has(controlMappingFieldKey(field)));
      planFields.push(...clearedFields);
      const plan = mappings.plan(planFields, [], config.group_name, clearedFields);
      plannedRouteCount = plan.routes.length + plan.removedRoutes.length;
      const createRoutes = plannedRouteCount > 0;
      const createOnly = !editingGroup;
      assertTarget();
      const currentGroup = editingGroup ? await api.avcGetGroup(editingGroup.group_name) : null;
      assertTarget();
      if (editingGroup && (currentGroup?.summary_only || currentGroup?.config?.group_name !== editingGroup.group_name)) {
        throw new Error('控制组详情已变化，请刷新后重新编辑');
      }
      if (currentGroup && draftOriginal && (
        currentGroup.conn_id !== draftOriginal.connId || controlDraftFingerprint(currentGroup.config) !== draftOriginal.fingerprint
      )) {
        throw new Error('控制组已被其他操作修改，请核对当前配置后重新编辑');
      }
      if (currentGroup && currentGroup.state !== 1 && currentGroup.state !== 2) {
        throw new Error('当前控制组状态不允许保存，请刷新后核对');
      }
      if (currentGroup?.state === 2) {
        console.info('AVC 将在保存配置前停止控制组', { 控制组: config.group_name });
      }
      let routesSubmitted = 0;
      const saveGroup = async () => {
        const result = await saveControlGroupWithOptionalRoutes({
          assertTarget,
          createRoutes,
          routes: plan.routes,
          removedRoutes: plan.removedRoutes,
          deleteRoutes: (nextRoutes) => api.dcDeleteRoutes(nextRoutes),
          saveGroup: async () => {
            savedGroup = await api.avcUpsertGroup(config, createOnly);
          },
          saveRoutes: (nextRoutes) => api.dcUpsertRoutes(nextRoutes, false),
        });
        routesSubmitted = result.routesSubmitted;
      };
      const restartResult = await runWithRuntimeRestart({
        initialState: currentGroup?.state ?? null,
        loadState: currentGroup ? () => { assertTarget(); return getGroupState(config.group_name); } : undefined,
        stop: () => { assertTarget(); return api.avcStopGroup(config.group_name); },
        run: saveGroup,
        start: () => { assertTarget(); return api.avcStartGroup(config.group_name); },
        failOnRestartError: false,
      });
      console.info('AVC 控制组保存完成', {
        控制组: config.group_name,
        操作: createOnly ? '创建' : '更新',
        映射变更数量: plannedRouteCount,
        路由数量: routesSubmitted,
      });
      const routeSummary = routesSubmitted > 0 ? `，并提交 ${routesSubmitted} 条 DataCenter 路由` : '';
      if (restartResult.restartError) {
        messageApi.warning(
          `AVC 控制组配置已保存${routeSummary}，但重新启动失败: ${formatErrorText(restartResult.restartError)}`,
        );
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success(`AVC 控制组已更新并重新启动成功${routeSummary}`);
      } else {
        messageApi.success(`${createOnly ? 'AVC 控制组创建成功' : 'AVC 控制组更新成功'}${routeSummary}`);
      }
      dismissGroupDraft();
      await refreshGroups(config.group_name);
    } catch (error) {
      const routeSaveError =
        error instanceof ControlGroupRoutesError
          ? error
          : error instanceof RuntimeRestartError
              && error.operationError instanceof ControlGroupRoutesError
            ? error.operationError
            : null;
      if (routeSaveError) {
        setPendingRouteError(routeSaveError);
        if (savedGroup) {
          const savedGroupSnapshot = savedGroup;
          setGroups((prev) => {
            const existingIndex = prev.findIndex(
              (item) => item.config?.group_name === savedGroupName,
            );
            if (existingIndex < 0) {
              return [...prev, savedGroupSnapshot];
            }
            return prev.map((item, index) => (index === existingIndex ? savedGroupSnapshot : item));
          });
        }
        dismissGroupDraft();
        selectGroup(savedGroupName);
        console.error('AVC 控制组已保存，但创建 DataCenter 路由失败', {
          控制组: savedGroupName,
          计划路由数量: plannedRouteCount,
          错误: routeSaveError.routeError,
        });
        messageApi.error(`AVC 控制组已保存，路由创建或旧绑定清理失败，请使用映射重试入口: ${formatErrorText(routeSaveError.routeError)}`);
        if (error instanceof RuntimeRestartError) {
          messageApi.warning(`控制组恢复启动失败: ${formatErrorText(error.restartError)}`);
        }
        await refreshGroups(savedGroupName);
        return;
      }
      messageApi.error(`保存 AVC 控制组失败: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof RuntimeRestartError) await refreshGroups();
    } finally {
      groupSubmittingRef.current = false;
      setGroupSubmitting(false);
    }
  }, [
    allocationMode,
    assertTarget,
    canOperate,
    dismissGroupDraft,
    draftOriginal,
    editingGroup,
    getGroupState,
    groupForm,
    memberModalOpen,
    memberSubmitting,
    removedMemberFields,
    membersDraft,
    messageApi,
    refreshGroups,
    mappings,
    pendingRouteError,
    selectGroup,
    setGroups,
    setPendingRouteError,
  ]);

  const handleRenameGroup = useCallback(async () => {
    if (!canOperate() || renameSubmitting || pendingRouteError) return;
    setRenameSubmitting(true);
    try {
      const values = await renameForm.validateFields();
      const oldGroupName = values.old_group_name.trim();
      const newGroupName = values.new_group_name.trim();
      assertTarget();
      const group = await api.avcRenameGroup(oldGroupName, newGroupName);
      const nextGroupName = group.config?.group_name ?? newGroupName;
      messageApi.success(`控制组已重命名为 ${nextGroupName}`);
      setRenameModalOpen(false);
      await refreshGroups(nextGroupName);
    } catch (error) {
      messageApi.error(`重命名控制组失败: ${error instanceof Error ? error.message : String(error)}`);
      await refreshGroups();
    } finally {
      setRenameSubmitting(false);
    }
  }, [assertTarget, canOperate, messageApi, refreshGroups, renameForm, renameSubmitting, pendingRouteError]);

  const handleMemberSubmit = async () => {
    if (memberSubmitting || groupSubmitting || mappings.loading || mappings.error) return;
    setMemberSubmitting(true);
    try {
      await memberForm.validateFields();
      const values = memberForm.getFieldsValue(true);
      const originalMember = editingMemberIndex === null ? undefined : membersDraft[editingMemberIndex];
      const name = values.member_name.trim();
      const others = membersDraft.filter((_member, index) => index !== editingMemberIndex);
      if (others.some((member) => member.member_name.trim() === name)) throw new Error('成员名称不能重复');
      const minimum = values.q_min_kvar;
      const maximum = values.q_max_kvar;
      if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum > maximum) {
        throw new Error('无功上下限必须是有限数值，且下限不能大于上限');
      }
      const controllable = values.controllable ?? true;
      if (allocationMode === 'proportional' && controllable && maximum <= minimum) {
        throw new Error('按可调范围比例分配时，无功上限必须大于下限');
      }
      if ((!originalMember?.q_meas?.tag || memberEndpointChanges.q_meas !== undefined) && !memberEndpoints.q_meas?.length) {
        throw new Error('请选择已有的无功测量点');
      }
      if (controllable && (!originalMember?.controllable || !originalMember.q_set?.signal?.tag || memberEndpointChanges.q_set !== undefined)
        && !memberEndpoints.q_set?.length) throw new Error('请选择已有的无功设定点');
      const valueSpec = cloneValueSpec(values.q_set);
      if (controllable && valueSpec.mode === 2 && valueSpec.delta_base === 3
        && (originalMember?.q_set?.mode !== 2 || originalMember.q_set.delta_base !== 3 || !originalMember.q_set.base_tag || memberEndpointChanges.base_tag !== undefined)
        && !memberEndpoints.base_tag?.length) throw new Error('请选择已有的增量基准点');
      const signals = buildAvcMemberSignals({
        memberName: name, existingMembers: others,
        groupTags: buildAvcMappingFields({ ...groupForm.getFieldsValue(true), members: [] }).map((field) => field.tag),
        originalMember: originalMember ? { ...originalMember, q_set: {
          ...valueSpec, signal: originalMember.q_set?.signal ?? null,
        } } : { ...cloneMember(DEFAULT_MEMBER), q_meas: null, q_set: { ...valueSpec, signal: null } },
        changedSignals: {
          q_meas: !originalMember || memberEndpointChanges.q_meas !== undefined,
          q_set: !originalMember || memberEndpointChanges.q_set !== undefined,
          base_tag: memberEndpointChanges.base_tag !== undefined,
        },
      });
      const weight = allocationMode === 'equal' ? 1 : allocationMode === 'proportional' ? maximum - minimum : values.weight;
      if (controllable && (!Number.isFinite(weight) || weight <= 0)) throw new Error('调节权重必须大于 0');
      const nextMember: AvcMemberConfig = synchronizeAvcNumberFields({
        ...values, member_name: name, controllable, weight,
        q_meas: signals.q_meas,
        q_set: controllable ? normalizeValueSpec(signals.q_set) : null,
      }, originalMember, ['weight', 'q_min_kvar', 'q_max_kvar']);
      assertNotReservedDefaultTag(nextMember.q_meas?.tag, '无功测量点');
      if (controllable) validateValueSpecForSubmit(nextMember.q_set, '无功设定点');
      const fields = [
        ...collectAvcMemberMappingFields(originalMember ? [originalMember] : []),
        ...collectAvcMemberMappingFields([nextMember]),
      ];
      const edits = buildAvcMemberBindingEdits({
        member: nextMember, originalMember,
        selected: originalMember ? memberEndpointChanges : memberEndpoints,
      });
      for (const field of fields) {
        const key = controlMappingFieldKey(field);
        if (Object.hasOwn(edits, key)) mappings.setEndpoints(field, edits[key]);
      }
      setMembersDraft(editingMemberIndex === null ? [...membersDraft, nextMember]
        : membersDraft.map((member, index) => index === editingMemberIndex ? nextMember : member));
      setRemovedMemberFields((previous) => [...previous, ...fields]);
      setMemberDirty(false);
      setMemberModalOpen(false);
      console.info('AVC 成员确认完成，已加入控制组草稿', { 成员: name, 明确修改绑定数量: Object.keys(edits).length });
    } catch (error) {
      console.error('AVC 成员确认失败', { 错误: error });
      messageApi.error(`成员编辑失败: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setMemberSubmitting(false);
    }
  };

  const handleDeleteMember = (index: number) => {
    if (memberModalOpen || groupSubmitting) return;
    const member = membersDraft[index];
    if (!member) return;
    const fields = collectAvcMemberMappingFields([member]);
    fields.forEach((field) => mappings.setEndpoints(field, []));
    setRemovedMemberFields((previous) => [...previous, ...fields]);
    setMembersDraft((previous) => previous.filter((_item, itemIndex) => itemIndex !== index));
    console.info('AVC 成员已从草稿删除，路由将在最终保存时清理', { 成员: member.member_name });
  };

  const closeGroupDraft = () => {
    if (groupSubmitting || memberModalOpen) return;
    const changed = mappings.changed || controlDraftFingerprint({ values: groupForm.getFieldsValue(true), members: membersDraft, allocation: allocationMode }) !== groupDraftBaseline;
    if (!changed) { dismissGroupDraft(); return; }
    modalApi.confirm({ title: '放弃未保存的控制组改动？', content: '关闭后将丢弃本次配置与映射草稿。', okText: '放弃改动', cancelText: '继续编辑', onOk: () => { console.info('AVC 控制组草稿已放弃'); dismissGroupDraft(); } });
  };

  const closeMemberDraft = () => {
    if (memberSubmitting || groupSubmitting) return;
    if (!memberDirty) { setMemberModalOpen(false); return; }
    modalApi.confirm({ title: '放弃未暂存的成员改动？', content: '当前成员改动尚未暂存到控制组草稿。', okText: '放弃改动', cancelText: '继续编辑', onOk: () => { console.info('AVC 成员草稿已放弃'); setMemberModalOpen(false); } });
  };

  const editDisabled = !selectedGroup || (selectedGroup.state !== 1 && selectedGroup.state !== 2) || groupBusy || !!pendingRouteError;
  const renameDisabled = !selectedGroup || selectedGroup.state !== 1 || groupBusy || !!pendingRouteError;
  const startDisabled = !selectedGroup || selectedGroup.state !== 1 || groupBusy;
  const stopDisabled = !selectedGroup || selectedGroup.state !== 2 || groupBusy;
  const controlGroupListItems = useMemo(
    () => groups.map((item) => ({
      name: item.config?.group_name ?? `group_${item.conn_id}`,
      connId: item.conn_id,
      stateLabel: STATE_MAP[item.state]?.label ?? '未知',
      stateColor: item.state === 2 ? 'var(--dsp-success)' : item.state === 3 ? 'var(--dsp-warning)' : 'var(--dsp-muted)',
      stateTagColor: STATE_MAP[item.state]?.color ?? 'default',
      commandMode: item.config?.voltage_cmd ? '目标电压' : item.config?.q_total_cmd ? '总无功' : '未配置',
      memberCount: item.member_count ?? item.config?.members.length ?? 0,
      defaultPointCount: item.default_points.length,
    })),
    [groups],
  );

  const defaultPointColumns: ColumnsType<AvcDefaultPointInfo> = [
    {
      title: '类型',
      key: 'kind',
      fixed: 'left',
      width: 144,
      render: (_, record) => DEFAULT_POINT_KIND_LABELS[record.kind] ?? record.name ?? '未知',
    },
    {
      title: 'tag',
      dataIndex: 'tag',
      key: 'tag',
      width: 220,
      render: (value: string) => value || '-',
    },
    {
      title: '最新值',
      key: 'value',
      align: 'right',
      width: 120,
      render: (_, record) => formatPointValue(record.tag ? runtimeUpdates[record.tag] : null),
    },
    {
      title: '说明',
      key: 'description',
      render: (_, record) => record.description || record.name || '-',
    },
  ];

  return (
    <div className="protocol-page">
      {groupDraftAvailable && !groupModalOpen && (
        <Alert type="warning" showIcon title="未保存 · 草稿已暂存" action={<Space wrap>
          <Button size="small" disabled={groupBusy || !!pendingRouteError} onClick={resumeGroupDraft}>继续编辑</Button>
          <Popconfirm title="放弃控制组草稿？" onConfirm={dismissGroupDraft}>
            <Button size="small">放弃草稿</Button>
          </Popconfirm>
        </Space>} />
      )}
      {contextHolder}
      {modalContextHolder}
      <RemoteReadState {...readStatus} />
      {groupView.ready && currentView !== 'logs' && runtimeError && (
        <RemoteReadState compact label="AVC 运行数据" loading={runtimeLoading} error={runtimeError}
          stale={!!currentSnapshot} onRetry={runtimePoller.refresh} />
      )}

      {groupView.visible && <>
      {currentView === 'strategy' ? (
        <ResizableSplit
          className="control-strategy-split"
          defaultSize={260}
          minSize={220}
          maxSize={440}
          storageKey="mskdsp.layout.avc.control-groups"
        >
          <ControlGroupList
            items={controlGroupListItems}
            loading={loading}
            ready={groupView.ready}
            selectedName={selectedGroupName}
            emptyText="暂无 AVC 控制组"
            onReload={() => void refreshGroups()}
            onSelect={handleSelectGroup}
            onCreate={openCreateGroup}
          />

          {groupView.empty ? (
            <ControlEmptyState moduleName="AVC" onCreate={openCreateGroup} />
          ) : !selectedGroup?.config ? <Text type="secondary">请选择配置有效的控制组</Text> : <AvcRuntimeOverview
            observeMember={observeMember} windowMembers={windowMembers}
            key={selectedGroup.conn_id}
            group={selectedGroup}
            updates={runtimeUpdates}
            publishedUpdates={currentSnapshot?.publishedUpdates ?? EMPTY_RUNTIME_UPDATES}
            observedTags={observedRuntimeTags}
            maxAgeMs={runtimeMaxAgeMs}
            error={runtimeError}
            loading={runtimeLoading}
            operation={groupOperation}
            setpointOperation={{
              deviceRevision: currentSnapshot?.deviceRevision === groupRevision ? groupRevision : null,
              begin: () => beginGroupOperation('setpoint'), end: endGroupOperation,
            }}
            groupBusy={groupBusy}
            functionEnabled={functionEnabled}
            remoteEnabled={remoteEnabled}
            remoteOperationDisabled={remoteOperationDisabled}
            pendingRouteError={!!pendingRouteError}
            editDisabled={editDisabled}
            renameDisabled={renameDisabled}
            startDisabled={startDisabled}
            stopDisabled={stopDisabled}
            allocationLabel={runtimeAllocation}
            onEdit={openEditGroup}
            onRename={openRenameGroup}
            onDelete={() => void handleDeleteGroup(selectedGroup.config!.group_name)}
            onStart={() => void handleStartGroup()}
            onStop={() => void handleStopGroup()}
            onRefresh={runtimePoller.refresh}
            onRemoteOperation={(enabled) => void handleRemoteOperation(enabled)}
          />}
        </ResizableSplit>
      ) : currentView === 'default-points' ? (
        <ResizableSplit
          className="control-strategy-split"
          defaultSize={260}
          minSize={220}
          maxSize={440}
          storageKey="mskdsp.layout.avc.default-points"
        >
          <ControlGroupList
            items={controlGroupListItems}
            loading={loading}
            ready={groupView.ready}
            selectedName={selectedGroupName}
            emptyText="暂无 AVC 控制组"
            onReload={() => void refreshGroups()}
            onSelect={handleSelectGroup}
            onCreate={openCreateGroup}
          />
          <Card
            title="默认点"
            size="small"
            bordered
            className="protocol-point-card"
            style={{ flex: 1, minWidth: 0, minHeight: 0 }}
          >
            <div style={{ marginBottom: 12 }}>
              <ControlRuntimeStatus
                updates={runtimeUpdates}
                tags={observedRuntimeTags}
                maxAgeMs={runtimeMaxAgeMs}
                offline={!!runtimeError}
              />
            </div>
            <div className="protocol-table-scroll">
              <Table
                rowKey={(record) => `${record.kind}-${record.tag}`}
                columns={defaultPointColumns}
                dataSource={selectedGroup?.default_points ?? []}
                pagination={false}
                size="small"
                scroll={{ x: 780 }}
                locale={{ emptyText: selectedGroup ? '当前控制组暂无默认点' : '请先选择控制组' }}
              />
            </div>
          </Card>
        </ResizableSplit>
      ) : (
        <UnavailableLogPanel title="控制日志" source={selectedGroupName ? `AVC · ${selectedGroupName}` : 'AVC'} />
      )}
      </>}

      <ControlRouteRetry error={pendingRouteError} disabled={!groupView.ready} assertTarget={assertTarget} onComplete={() => setPendingRouteError(null)} onFailure={setPendingRouteError} />

      <Modal
        title={editingGroup ? `编辑 AVC 控制组 · ${editingGroup.group_name}` : '新增 AVC 控制组'}
        open={groupModalOpen}
        onOk={() => void handleGroupSubmit()}
        onCancel={closeGroupDraft}
        okText="保存控制组并建立路由"
        cancelText="取消"
        confirmLoading={groupSubmitting}
        okButtonProps={{ disabled: !groupView.ready || groupOperation !== null || memberModalOpen || memberSubmitting || mappings.loading || !!mappings.error || !!pendingRouteError }}
        maskClosable={!groupSubmitting && !memberModalOpen}
        closable={!groupSubmitting && !memberModalOpen}
        keyboard={!groupSubmitting && !memberModalOpen}
        width={1100}
        centered
        className="control-config-modal control-group-modal"
        destroyOnClose
        footer={(_origin, { OkBtn, CancelBtn }) => <div className="agc-member-modal__footer">
          <Text type="secondary">{draftChanged ? '未保存 · 草稿已暂存' : '全部页签共用草稿，保存后统一生效'}</Text>
          <Space><Button disabled={!draftChanged || groupSubmitting || memberSubmitting} onClick={minimizeGroupDraft}>暂存并收起</Button><CancelBtn /><OkBtn /></Space>
        </div>}
      >
        <RemoteReadState {...readStatus} compact />
        <Form form={groupForm} component="div" layout="vertical" size="small" disabled={groupSubmitting}>
          {editingGroup && (
            <Alert
              type={selectedGroup?.state === 2 ? 'warning' : 'info'}
              showIcon
              title="若控制组正在运行，保存时会先停止控制组，保存后尝试恢复运行。"
              description="停组会清除已接收的远方指令和就地调节的临时状态。"
              style={{ marginBottom: 12 }}
            />
          )}
          {pendingRouteError ? <Alert type="warning" showIcon title="已有控制组配置保存成功、映射尚未完成，请先重试映射，再保存新的配置。" style={{ marginBottom: 12 }} /> : null}
          <Tabs className="control-group-tabs" activeKey={groupEditorTab}
            onChange={(key) => {
              setGroupEditorTab(key);
              console.info('AVC 控制组编辑页签已切换', { 页签: key });
            }}
            items={[
              { key: 'basic', label: '基础与总控', forceRender: true, children: (<>
          <div className="control-config-section control-config-section--overview">
            <div className="control-config-section__heading">基础信息</div>
            <div className="control-config-grid control-config-grid--overview control-config-grid--overview-triple">
            <div style={{ flex: 1 }}>
              <Form.Item
                name="group_name"
                label="控制组名称"
                rules={[{ required: true, whitespace: true, message: '请输入控制组名称' }]}
              >
                <Input disabled={!!editingGroup} placeholder="avc_group_1" />
              </Form.Item>
            </div>
            <div style={{ width: 220 }}>
              <Form.Item name="command_mode" label="命令模式" tooltip={PARAMETER_HELP.control.avcCommandMode}>
                <Select<AvcCommandMode>
                  options={[
                    { value: 'voltage', label: '目标电压模式' },
                    { value: 'q_total', label: '总无功模式' },
                  ]}
                />
              </Form.Item>
            </div>
            <div style={{ width: 220 }}>
              <Form.Item name="control_mode" label="控制方式" tooltip={PARAMETER_HELP.control.controlMode}>
                <Select<AvcControlMode>
                  options={[
                    { value: CONTROL_MODE_EVENT_TRIGGERED, label: CONTROL_MODE_LABELS[CONTROL_MODE_EVENT_TRIGGERED] },
                    { value: CONTROL_MODE_PERIODIC_ALLOCATION, label: CONTROL_MODE_LABELS[CONTROL_MODE_PERIODIC_ALLOCATION] },
                  ]}
                />
              </Form.Item>
            </div>
            <div style={{ width: 220 }}>
              <Form.Item label="分配方式" tooltip={PARAMETER_HELP.control.allocationMode}>
                <Select<AllocationMode>
                  value={allocationMode}
                  onChange={handleAllocationModeChange}
                  options={[
                    { value: 'equal', label: '平均分配（等权）' },
                    { value: 'proportional', label: '按可调范围比例' },
                    { value: 'custom', label: '自定义权重比例' },
                  ]}
                />
              </Form.Item>
              <Form.Item name={['strategy', 'strategy_type']} hidden>
                <Input />
              </Form.Item>
            </div>
            </div>
            {controlMode === CONTROL_MODE_PERIODIC_ALLOCATION ? (
              <div className="control-config-grid control-config-grid--overview">
                <div style={{ width: 220 }}>
                  <Form.Item
                    name="calculation_execution_period_seconds"
                    label="计算执行周期（秒）"
                    tooltip={PARAMETER_HELP.control.calculationPeriod}
                    rules={[{ required: true, type: 'number', min: 1, max: 15, message: '请输入 1～15 秒' }]}
                  >
                    <InputNumber min={1} max={15} step={1} style={{ width: '100%' }} />
                  </Form.Item>
                </div>
                <div style={{ width: 220 }}>
                  <Form.Item
                    name="command_control_period_seconds"
                    label="命令控制周期（秒）"
                    tooltip={PARAMETER_HELP.control.commandPeriod}
                    rules={[{ required: true, type: 'number', min: 4, max: 30, message: '请输入 4～30 秒' }]}
                  >
                    <InputNumber min={4} max={30} step={1} style={{ width: '100%' }} />
                  </Form.Item>
                </div>
              </div>
            ) : null}
            <Text type="secondary" className="control-allocation-note">
              理论占比按可控成员权重归一化；达到无功上下限后，剩余指令会重新分配。
            </Text>
          </div>
          <Card className="control-config-section control-config-section--command" title="总控指令" size="small" bordered>
            <ControlMappingsEditor mapping={mappings} fields={mappingFields} groupName={currentGroupName}
              title="指令与量测来源" embedded showLocalTags={false}
              naturalSortInputTag={groupValues?.voltage_meas?.tag?.trim()}
              description="选择电压量测和当前命令模式的外部来源。修改在保存控制组时生效。" />
            {commandMode === 'q_total' && (
              <div className="control-config-fields">
                <div style={{ width: 260 }}>
                  <Form.Item
                    name={['q_total_cmd', 'mode']}
                    label="指令模式"
                    tooltip={PARAMETER_HELP.control.commandMode}
                    rules={valueModeRules('q_total_cmd.mode')}
                  >
                    <Select options={VALUE_MODE_OPTIONS} />
                  </Form.Item>
                </div>
                {qTotalMode === 2 ? (
                  <>
                    <div style={{ width: 260 }}>
                      <Form.Item
                        name={['q_total_cmd', 'delta_base']}
                        label="增量基准"
                        tooltip={PARAMETER_HELP.control.deltaBase}
                        rules={deltaBaseRules('q_total_cmd.delta_base')}
                      >
                        <Select
                          options={DELTA_BASE_OPTIONS}
                        />
                      </Form.Item>
                    </div>
                    {qTotalDeltaBase === 3 ? (
                      <div style={{ flex: 1 }}>
                        <Form.Item
                          name={['q_total_cmd', 'base_tag']}
                          label="基准点 tag"
                          tooltip={PARAMETER_HELP.control.baseTag}
                          rules={[
                            ...reservedTagRules('q_total_cmd.base_tag'),
                            {
                              required: true,
                              whitespace: true,
                              message: 'base_tag 不能为空',
                            },
                          ]}
                        >
                          <Input placeholder="q_total_base_tag" />
                        </Form.Item>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            )}
            <Collapse ghost activeKey={advancedSignalKeys}
              onChange={(keys) => setAdvancedSignalKeys(Array.isArray(keys) ? keys : [keys])}
              items={[{ key: 'signals', label: '高级：内部点名与工程量换算', forceRender: true, children: (
                <div className="avc-signal-fields">
                  {signalFields.map(({ path, label, placeholder, unit }) => (
                    <div key={path.join('.')} className="avc-signal-fields__row">
                      <Form.Item name={[...path, 'tag']} label={label} tooltip={PARAMETER_HELP.control.signalTag}
                        rules={requiredTagRules([...path, 'tag'].join('.'))}>
                        <Input placeholder={placeholder} />
                      </Form.Item>
                      <Form.Item name={[...path, 'unit']} label="单位" tooltip={PARAMETER_HELP.control.unit}>
                        <Input placeholder={unit} />
                      </Form.Item>
                      <Form.Item name={[...path, 'scale']} label="缩放系数" tooltip={PARAMETER_HELP.common.scale}>
                        <InputNumber step={0.01} style={{ width: '100%' }} />
                      </Form.Item>
                      <Form.Item name={[...path, 'offset']} label="偏移量" tooltip={PARAMETER_HELP.common.offset}>
                        <InputNumber step={0.01} style={{ width: '100%' }} />
                      </Form.Item>
                    </div>
                  ))}
                </div>
              ) }]} />
          </Card>
          {commandMode === 'voltage' && (
              <Card className="control-config-section control-config-section--parameters" title="电压控制参数" size="small" bordered>
                <Alert type="info" showIcon title="电压-无功比例系数需根据现场整定"
                  description="偏差超过死区时，目标总无功等于当前总无功实测加上比例系数乘以电压偏差。比例系数过小会使调节变慢，过大可能造成过冲或振荡。" style={{ marginBottom: 12 }} />
                <div className="control-config-fields">
                  <div style={{ flex: 1 }}>
                    <Form.Item
                      name={['voltage_control', 'kp']}
                      label="比例系数 kp"
                      tooltip={PARAMETER_HELP.control.voltageKp}
                      rules={[{
                        validator: async (_rule, value: number | null) => {
                          if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
                            throw new Error('kp 必须大于 0');
                          }
                        },
                      }]}
                    >
                      <InputNumber min={0} step={0.01} style={{ width: '100%' }} />
                    </Form.Item>
                  </div>
                  <div style={{ flex: 1 }}>
                    <Form.Item
                      name={['voltage_control', 'deadband']}
                      label="电压死区 deadband"
                      tooltip={PARAMETER_HELP.control.voltageDeadband}
                      rules={[{
                        validator: async (_rule, value: number | null) => {
                          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
                            throw new Error('deadband 不能小于 0');
                          }
                        },
                      }]}
                    >
                      <InputNumber min={0} step={0.01} style={{ width: '100%' }} />
                    </Form.Item>
                  </div>
                </div>
              </Card>
          )}
              </>) },
              { key: 'members', label: `成员设备 · ${membersDraft.length}`, forceRender: true, children: (
                <div>
                  <div className="control-group-members__heading">
                    <Text strong>成员设备（{membersDraft.length}）</Text>
                    <Button size="small" aria-label="添加成员" icon={<PlusOutlined />}
                      disabled={groupSubmitting || memberModalOpen || mappings.loading || !!mappings.error} onClick={openCreateMember}>添加成员</Button>
                  </div>
                  {membersDraft.length === 0 && <Text type="secondary">暂无成员，请添加</Text>}
                  <WindowedChunks items={membersDraft} rowHeight={210} size={5}>{(slice, offset) => slice.map((member, position) => {
                    const index = offset + position;
                    const share = allocationShares[index] ?? 0;
                    const memberFields: ControlMappingField[] = [
                      { label: '测量点', tag: member.q_meas?.tag ?? '', direction: 'input' },
                    ];
                    if (member.controllable) {
                      memberFields.push({ label: '设定点', tag: member.q_set?.signal?.tag ?? '', direction: 'output' });
                      if (member.q_set?.mode === 2 && member.q_set.delta_base === 3) {
                        memberFields.push({ label: '增量基准', tag: member.q_set.base_tag, direction: 'input' });
                      }
                    }
                    const actionsDisabled = groupSubmitting || memberModalOpen || mappings.loading || !!mappings.error;
                    return (
                      <article className="control-group-member" key={`${member.member_name}-${index}`} aria-label={`成员 ${member.member_name}`}>
                        <div className="control-group-member__heading">
                          <Space wrap><Text strong>{member.member_name}</Text><Tag color={member.controllable ? 'green' : 'default'}>{member.controllable ? '可控' : '仅测量'}</Tag></Space>
                          <Space>
                            <Button size="small" icon={<EditOutlined />} aria-label={`编辑成员 ${member.member_name}`}
                              disabled={actionsDisabled} onClick={() => openEditMember(index)}>编辑</Button>
                            <Popconfirm title="确认删除该成员？" okText="删除成员" cancelText="取消"
                              disabled={actionsDisabled} onConfirm={() => handleDeleteMember(index)}>
                              <Button size="small" danger icon={<DeleteOutlined />} aria-label={`删除成员 ${member.member_name}`} disabled={actionsDisabled}>删除</Button>
                            </Popconfirm>
                          </Space>
                        </div>
                        <div className="control-group-member__summary">
                          <span>调节范围 {formatAutoRealtimeNumber(member.q_min_kvar)}～{formatAutoRealtimeNumber(member.q_max_kvar)} kVar</span>
                          {member.controllable && <span>理论占比 {share > 0 ? `${(share * 100).toFixed(1)}%` : '待设置'}</span>}
                          {member.controllable && allocationMode !== 'custom' && <span>调节权重 {formatAutoRealtimeNumber(member.weight)}</span>}
                          {member.controllable && allocationMode === 'custom' && (
                            <label className="control-group-member__weight">调节权重
                              <InputNumber aria-label={`${member.member_name} 调节权重`} value={member.weight}
                                min={0} step={0.1} status={member.weight > 0 ? undefined : 'error'}
                                disabled={actionsDisabled} onChange={(value) => handleMemberWeightChange(index, value)} />
                            </label>
                          )}
                        </div>
                        {memberFields.map((field) => {
                          const endpoints = field.tag ? mappings.getEndpoints(field) : [];
                          return <div className="control-group-member__point" key={controlMappingFieldKey(field)}>
                            <Text type="secondary">{field.label}</Text>
                            <div>{endpoints.length ? endpoints.map((endpoint) => <div key={controlEndpointKey(endpoint)}>
                              {endpoint.module_name} / {endpoint.conn_name} / {endpoint.tag}
                            </div>) : <Text type="warning">未绑定</Text>}</div>
                          </div>;
                        })}
                        {!member.controllable && <div className="control-group-member__point"><Text type="secondary">设定点</Text><Text type="secondary">仅测量</Text></div>}
                      </article>
                    );
                  })}</WindowedChunks>
                </div>
              ) },
              { key: 'report', label: '数据上送', forceRender: true, children: (
                <ControlMappingsEditor mapping={mappings} fields={AVC_REPORT_FIELDS} groupName={currentGroupName}
                  title="上送点位" embedded showLocalTags={false}
                  description="选择总无功实测、目标和偏差的外部发送目标。保存时只同步明确修改的映射，其他路由保留。" />
              ) },
            ]}
          />
        </Form>
      </Modal>

      <Modal
        title="重命名 AVC 控制组"
        open={renameModalOpen}
        onOk={() => void handleRenameGroup()}
        onCancel={() => {
          if (!renameSubmitting) setRenameModalOpen(false);
        }}
        okText="保存名称"
        cancelText="取消"
        confirmLoading={renameSubmitting}
        okButtonProps={{ disabled: !groupView.ready }}
        maskClosable={!renameSubmitting}
        closable={!renameSubmitting}
        keyboard={!renameSubmitting}
        width={520}
        centered
        className="control-config-modal control-rename-modal"
        destroyOnClose
      >
        <RemoteReadState {...readStatus} compact />
        <Form form={renameForm} layout="vertical" size="small">
          <Form.Item name="old_group_name" label="old_group_name">
            <Input disabled />
          </Form.Item>
          <Form.Item
            name="new_group_name"
            label="new_group_name"
            rules={[
              { required: true, whitespace: true, message: '请输入新的控制组名称' },
              {
                validator: async (_rule, value: string) => {
                  const oldName = String(renameForm.getFieldValue('old_group_name') ?? '').trim();
                  const newName = String(value ?? '').trim();
                  if (newName && oldName === newName) {
                    throw new Error('新名称不能与原名称相同');
                  }
                },
              },
            ]}
          >
            <Input placeholder="请输入新的 AVC 控制组名称" />
          </Form.Item>
          <Text type="secondary">
            仅 STOPPED 状态允许重命名；成功后会保留原 conn_id。
          </Text>
        </Form>
      </Modal>

      <Modal
        title={editingMemberIndex === null ? '添加成员' : '编辑成员'}
        open={memberModalOpen && groupModalOpen}
        onOk={() => void handleMemberSubmit()}
        onCancel={closeMemberDraft}
        okText="确认成员"
        cancelText="取消编辑"
        confirmLoading={memberSubmitting}
        okButtonProps={{ disabled: groupSubmitting || mappings.loading || !!mappings.error }}
        cancelButtonProps={{ disabled: memberSubmitting || groupSubmitting }}
        mask={{ closable: false }}
        closable={!memberSubmitting && !groupSubmitting}
        keyboard={!memberSubmitting && !groupSubmitting}
        width={820}
        centered
        className="control-config-modal control-member-modal agc-member-modal"
        destroyOnHidden
        footer={(_origin, { OkBtn, CancelBtn }) => <div className="agc-member-modal__footer">
          <Typography.Text type="secondary">{memberDirty ? '未保存 · 草稿已暂存' : '确认后返回成员列表，保存控制组时下发成员与路由'}</Typography.Text>
          <Space><Button disabled={!draftChanged || groupSubmitting || memberSubmitting} onClick={minimizeGroupDraft}>暂存并收起</Button><CancelBtn /><OkBtn /></Space>
        </div>}
      >
        <AvcMemberEditor
          key={editingMemberIndex ?? 'new'}
          form={memberForm} allocationMode={allocationMode}
          group={mappings.paged ? { moduleName: AVC_MODULE_NAME, groupName: currentGroupName } : undefined}
          options={memberPointOptions} endpoints={memberEndpoints}
          loading={mappings.loading} error={mappings.error} warning={mappings.warning}
          submitting={memberSubmitting || groupSubmitting}
          onDirty={() => setMemberDirty(true)}
          onSelect={handleSelectMemberEndpoint} onRefresh={() => void mappings.refresh()}
        />
      </Modal>

    </div>
  );
};

export default AVC;
