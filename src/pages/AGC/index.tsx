import WindowedChunks from '../../components/WindowedChunks';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Collapse,
  Descriptions,
  Form,
  Input,
  InputNumber,
  message,
  Modal,
  Popconfirm,
  Progress,
  Select,
  Space,
  Table,
  Tabs,
  Tag,
  Typography,
} from 'antd';
import {
  DeleteOutlined,
  EditOutlined,
  PlusOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../adapters';
import { getAppMode } from '../../offline/mode';
import { AgcUpperLimitPolicy } from '../../adapters/types';
import { AGC_REFRESH_UNSUPPORTED, agcRefreshWarning } from '../../utils/agc-refresh';
import type {
  AgcDefaultPointInfo,
  AgcDerivedOutputs,
  AgcGroupConfig,
  AgcGroupInfo,
  AgcMemberConfig,
  AgcSignalSpec,
  AgcValueSpec,
  AgcTuningConfig,
  AgcTuningStatus,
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
import ControlMappingsEditor from '../../components/control/ControlMappingsEditor';
import ControlRouteRetry from '../../components/control/ControlRouteRetry';
import ControlRuntimeStatus from '../../components/control/ControlRuntimeStatus';
import AgcRuntimeOverview from '../../components/control/AgcRuntimeOverview';
import useControlMappings from '../../components/control/useControlMappings';
import { controlDraftFingerprint } from '../../components/control/control-group-draft';
import type { ControlGroupDraft } from '../../components/control/control-group-draft';
import { useConfigDraft } from '../../drafts/config-drafts';
import usePendingControlRoutes from '../../components/control/usePendingControlRoutes';
import type { ControlMappingField } from '../../utils/control-mapping-editor';
import { PARAMETER_HELP } from '../../components/help/parameter-help';
import {
  ControlGroupRoutesError,
  saveControlGroupWithOptionalRoutes,
} from '../../utils/control-auto-routing';
import AgcMemberEditor from '../../components/control/AgcMemberEditor';
import { AGC_MEMBER_BOOLEAN_INPUTS, buildAgcMemberSignals, buildAgcMemberBindingEdits, collectAgcMemberMappingFields } from '../../utils/agc-member-bindings';
import type { AgcBooleanInput, AgcMemberEndpoints, AgcMemberPointKind } from '../../utils/agc-member-bindings';
import { controlEndpointKey, controlMappingFieldKey } from '../../utils/control-mapping-editor';
import { RuntimeRestartError, formatErrorText, runWithRuntimeRestart } from '../../utils/runtime-restart';
import { formatAutoRealtimeNumber, formatDecimalDisplay } from '../../utils/realtime-value';
import {
  mergeControlRuntimeUpdates,
  readControlRuntimeBool,
  readRemoteOperation,
} from '../../utils/control-runtime-values';
import type { RemoteOperationReadback } from '../../utils/control-runtime-values';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { isGroupTuning } from '../../utils/agvc-setpoint';
import {
  calculateControlAllocationShares,
} from '../../utils/control-allocation';
import type { ControlAllocationMode } from '../../utils/control-allocation';
import { getDecimalTextError } from '../../utils/decimal-input';
import {
  absAgcDecimalText,
  addAgcDecimalTexts,
  compareAgcDecimalTexts,
  createAgcDecimalFields,
  inferAgcAllocationMode,
  minAgcDecimalText,
  multiplyAgcDecimalTexts,
  normalizeAgcGroupConfigDecimalFields,
  normalizeAgcMemberDecimalFields,
  normalizeAgcSignalDecimalFields,
  normalizeAgcTuningConfigDecimalFields,
  normalizeAgcTuningStatusDecimalFields,
  resolveAgcDecimalText,
  subtractAgcDecimalTexts,
} from '../../utils/agc-decimal';
import '../../components/control/control-modal.css';

const { Text } = Typography;

const AGC_MODULE_NAME = 'AGC';
const readAgcGroups = () => api.agcListGroups(true);
const readAgcDetail = (name: string) => api.agcGetGroup(name);

type AllocationMode = ControlAllocationMode;
type AgcControlMode = 1 | 2;

const CONTROL_MODE_EVENT_TRIGGERED = 1;
const CONTROL_MODE_PERIODIC_ALLOCATION = 2;
const CONTROL_MODE_LABELS: Record<number, string> = {
  0: '事件触发（兼容）',
  [CONTROL_MODE_EVENT_TRIGGERED]: '事件触发',
  [CONTROL_MODE_PERIODIC_ALLOCATION]: '周期分配',
};

const effectiveControlMode = (mode: number | null | undefined): AgcControlMode => (
  mode === CONTROL_MODE_PERIODIC_ALLOCATION ? CONTROL_MODE_PERIODIC_ALLOCATION : CONTROL_MODE_EVENT_TRIGGERED
);

const STATE_MAP: Record<number, { label: string; color: string }> = {
  0: { label: '未指定', color: 'default' },
  1: { label: '已停止', color: 'default' },
  2: { label: '运行中', color: 'green' },
  3: { label: '待删除', color: 'orange' },
};

const DEFAULT_POINT_KIND_LABELS: Record<number, string> = {
  0: '未指定',
  1: '理论可调有功下限',
  2: '理论可调有功上限',
  3: '当前可调有功下限',
  4: '当前可调有功上限',
  5: '调节返回值',
  6: 'AGC装机容量',
  7: 'AGC功能投入',
  8: 'AGC远方操作',
};

const DEFAULT_POINT_DIRECTION_LABELS: Record<number, { label: string; color: string }> = {
  1: { label: '上传（AGC → 数据中心）', color: 'blue' },
  2: { label: '上传（AGC → 数据中心）', color: 'blue' },
  3: { label: '上传（AGC → 数据中心）', color: 'blue' },
  4: { label: '上传（AGC → 数据中心）', color: 'blue' },
  5: { label: '上传（命令回显）', color: 'blue' },
  6: { label: '上传（AGC → 数据中心）', color: 'blue' },
  7: { label: '双向（状态上传 / BOOL命令接收）', color: 'orange' },
  8: { label: '双向（状态上传 / BOOL命令接收）', color: 'orange' },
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

const inferAllocationMode = (members: AgcMemberConfig[]): AllocationMode => {
  return inferAgcAllocationMode(members);
};

const allocationModeLabel = (members: AgcMemberConfig[]): string => (
  {
    equal: '平均分配（等权）',
    proportional: '按额定容量比例',
    custom: '自定义权重比例',
  }[inferAllocationMode(members)]
);

const AGC_RESERVED_DEFAULT_TAGS = new Set([
  '理论可调有功下限',
  '理论可调有功上限',
  '当前可调有功下限',
  '当前可调有功上限',
  '调节返回值',
  'AGC装机容量',
  'AGC功能投入',
  'AGC远方操作',
]);

const DEFAULT_SIGNAL: AgcSignalSpec = {
  tag: '',
  unit: 'kW',
  scale: 1,
  offset: 0,
  scale_decimal: '1',
  offset_decimal: '0',
};

const DEFAULT_MEMBER: AgcMemberConfig = {
  member_name: '',
  controllable: true,
  capacity_kw: 0,
  weight: 1,
  min_kw: 0,
  max_kw: 0,
  capacity_kw_decimal: '0',
  weight_decimal: '1',
  min_kw_decimal: '0',
  max_kw_decimal: '0',
  communication_state: null,
  increase_block_input: null,
  decrease_block_input: null,
  maintenance_status: null,
  communication_timeout_ms: 30000,
  p_meas: { ...DEFAULT_SIGNAL },
  p_set: {
    signal: { ...DEFAULT_SIGNAL },
    mode: 1,
    delta_base: 0,
    base_tag: '',
  },
};

const buildEmptyConfig = (): AgcGroupConfig => ({
  group_name: '控制组1',
  p_cmd: {
    signal: { ...DEFAULT_SIGNAL, tag: 'AGC总控点' },
    mode: 1,
    delta_base: 0,
    base_tag: '',
  },
  upper_limit_policy: AgcUpperLimitPolicy.Reject,
  setpoint_refresh_interval_seconds: 0,
  control_mode: CONTROL_MODE_EVENT_TRIGGERED,
  calculation_execution_period_seconds: 1,
  command_control_period_seconds: 4,
  strategy: { strategy_type: 'weighted' },
  members: [],
  outputs: {
    p_total_meas: { ...DEFAULT_SIGNAL, tag: 'AGC总有功测量点' },
    p_total_target: { ...DEFAULT_SIGNAL, tag: 'AGC总有功目标点' },
    p_total_error: { ...DEFAULT_SIGNAL, tag: 'AGC总有功偏差点' },
  },
});

const cloneSignal = (signal: AgcSignalSpec | null | undefined): AgcSignalSpec => ({
  ...normalizeAgcSignalDecimalFields({
    ...DEFAULT_SIGNAL,
    ...signal,
    tag: signal?.tag ?? '',
    unit: signal?.unit ?? '',
    scale_decimal: signal?.scale_decimal ?? '',
    offset_decimal: signal?.offset_decimal ?? '',
  }),
});

const cloneValueSpec = (spec: AgcValueSpec | null | undefined): AgcValueSpec => ({
  signal: cloneSignal(spec?.signal),
  mode: spec?.mode ?? 1,
  delta_base: spec?.delta_base ?? 0,
  base_tag: spec?.base_tag ?? '',
});

const cloneMember = (member: AgcMemberConfig | null | undefined): AgcMemberConfig => (
  normalizeAgcMemberDecimalFields({
    ...DEFAULT_MEMBER,
    ...member,
    member_name: member?.member_name ?? '',
    controllable: member?.controllable ?? true,
    capacity_kw_decimal: member?.capacity_kw_decimal ?? '',
    weight_decimal: member?.weight_decimal ?? '',
    min_kw_decimal: member?.min_kw_decimal ?? '',
    max_kw_decimal: member?.max_kw_decimal ?? '',
    communication_state: member?.communication_state ? { ...member.communication_state } : null,
    increase_block_input: member?.increase_block_input ? { ...member.increase_block_input } : null,
    decrease_block_input: member?.decrease_block_input ? { ...member.decrease_block_input } : null,
    communication_timeout_ms: member?.communication_timeout_ms || 30000,
    p_meas: cloneSignal(member?.p_meas),
    p_set: cloneValueSpec(member?.p_set),
  })
);

const cloneOutputs = (outputs: AgcDerivedOutputs | null | undefined): AgcDerivedOutputs => ({
  p_total_meas: cloneSignal(outputs?.p_total_meas),
  p_total_target: cloneSignal(outputs?.p_total_target),
  p_total_error: cloneSignal(outputs?.p_total_error),
});

const normalizeSignal = (signal: AgcSignalSpec | null | undefined): AgcSignalSpec | null => {
  if (!signal) return null;
  if (!signal.tag.trim()) return null;
  return normalizeAgcSignalDecimalFields({
    tag: signal.tag.trim(),
    unit: signal.unit.trim(),
    scale: signal.scale ?? 1,
    offset: signal.offset ?? 0,
    scale_decimal: signal.scale_decimal,
    offset_decimal: signal.offset_decimal,
  });
};

const normalizeValueSpec = (spec: AgcValueSpec | null | undefined): AgcValueSpec | null => {
  if (!spec) return null;
  const signal = normalizeSignal(spec.signal);
  if (!signal) return null;
  return {
    signal,
    mode: spec.mode ?? 0,
    delta_base: spec.mode === 2 ? (spec.delta_base ?? 0) : 0,
    base_tag: spec.mode === 2 && spec.delta_base === 3 ? spec.base_tag.trim() : '',
  };
};

const normalizeOutputs = (outputs: AgcDerivedOutputs | null | undefined): AgcDerivedOutputs | null => {
  if (!outputs) return null;
  return {
    p_total_meas: normalizeSignal(outputs.p_total_meas),
    p_total_target: normalizeSignal(outputs.p_total_target),
    p_total_error: normalizeSignal(outputs.p_total_error),
  };
};

const validateAgcDecimal = (
  value: unknown,
  label: string,
  range: 'any' | 'nonnegative' | 'positive' = 'any',
): void => {
  const error = getDecimalTextError(value, label);
  if (error) throw new Error(error);
  const text = String(value);
  if (range === 'nonnegative' && compareAgcDecimalTexts(text, '0') < 0) {
    throw new Error(`${label}必须是非负十进制数`);
  }
  if (range === 'positive' && compareAgcDecimalTexts(text, '0') <= 0) {
    throw new Error(`${label}必须是大于 0 的十进制数`);
  }
};

const findDuplicateGroupEndpointTags = (config: AgcGroupConfig): string[] => {
  const tagOwners = new Map<string, string[]>();
  const collectTag = (tag: string | null | undefined, owner: string) => {
    const normalizedTag = tag?.trim();
    if (!normalizedTag) return;
    const owners = tagOwners.get(normalizedTag) ?? [];
    owners.push(owner);
    tagOwners.set(normalizedTag, owners);
  };

  collectTag(config.p_cmd?.signal?.tag, 'p_cmd');
  if (config.p_cmd?.mode === 2 && config.p_cmd.delta_base === 3) {
    collectTag(config.p_cmd.base_tag, 'p_cmd.base_tag');
  }
  config.members.forEach((member, index) => {
    const memberLabel = member.member_name.trim() || `member #${index + 1}`;
    collectTag(member.communication_state?.tag, `${memberLabel}.communication_state`);
    for (const [kind] of AGC_MEMBER_BOOLEAN_INPUTS) collectTag(member[kind]?.tag, `${memberLabel}.${kind}`);
    collectTag(member.p_meas?.tag, `${memberLabel}.p_meas`);
    collectTag(member.p_set?.signal?.tag, `${memberLabel}.p_set`);
    if (member.p_set?.mode === 2 && member.p_set.delta_base === 3) {
      collectTag(member.p_set.base_tag, `${memberLabel}.p_set.base_tag`);
    }
  });
  collectTag(config.outputs?.p_total_meas?.tag, 'outputs.p_total_meas');
  collectTag(config.outputs?.p_total_target?.tag, 'outputs.p_total_target');
  collectTag(config.outputs?.p_total_error?.tag, 'outputs.p_total_error');

  return Array.from(tagOwners.entries())
    .filter(([, owners]) => owners.length > 1)
    .map(([tag, owners]) => `${tag} (${owners.join(', ')})`);
};

const findReservedGroupEndpointTags = (config: AgcGroupConfig): string[] => {
  const reserved: string[] = [];
  const collectTag = (tag: string | null | undefined, owner: string) => {
    const normalizedTag = tag?.trim();
    if (normalizedTag && AGC_RESERVED_DEFAULT_TAGS.has(normalizedTag)) {
      reserved.push(`${owner}: ${normalizedTag}`);
    }
  };

  collectTag(config.p_cmd?.signal?.tag, 'p_cmd');
  if (config.p_cmd?.mode === 2 && config.p_cmd.delta_base === 3) {
    collectTag(config.p_cmd.base_tag, 'p_cmd.base_tag');
  }
  collectTag(config.outputs?.p_total_meas?.tag, 'outputs.p_total_meas');
  collectTag(config.outputs?.p_total_target?.tag, 'outputs.p_total_target');
  collectTag(config.outputs?.p_total_error?.tag, 'outputs.p_total_error');
  config.members.forEach((member, index) => {
    const memberLabel = member.member_name.trim() || `member #${index + 1}`;
    collectTag(member.communication_state?.tag, `${memberLabel}.communication_state`);
    for (const [kind] of AGC_MEMBER_BOOLEAN_INPUTS) collectTag(member[kind]?.tag, `${memberLabel}.${kind}`);
    collectTag(member.p_meas?.tag, `${memberLabel}.p_meas`);
    collectTag(member.p_set?.signal?.tag, `${memberLabel}.p_set`);
    if (member.p_set?.mode === 2 && member.p_set.delta_base === 3) {
      collectTag(member.p_set.base_tag, `${memberLabel}.p_set.base_tag`);
    }
  });

  return reserved;
};

const collectObservedTags = (group: AgcGroupInfo | null, members: AgcMemberConfig[]): string[] => {
  if (!group?.config) return [];

  const tags = new Set<string>();
  const collectTag = (tag: string | null | undefined) => {
    const normalizedTag = tag?.trim();
    if (normalizedTag) tags.add(normalizedTag);
  };

  collectTag(group.config.p_cmd?.signal?.tag);
  if (group.config.p_cmd?.mode === 2 && group.config.p_cmd.delta_base === 3) {
    collectTag(group.config.p_cmd.base_tag);
  }
  collectTag(group.config.outputs?.p_total_meas?.tag);
  collectTag(group.config.outputs?.p_total_target?.tag);
  collectTag(group.config.outputs?.p_total_error?.tag);
  members.forEach((member) => {
    collectTag(member.communication_state?.tag);
    for (const [kind] of AGC_MEMBER_BOOLEAN_INPUTS) collectTag(member[kind]?.tag);
    collectTag(member.p_meas?.tag);
    collectTag(member.p_set?.signal?.tag);
    if (member.p_set?.mode === 2 && member.p_set.delta_base === 3) {
      collectTag(member.p_set.base_tag);
    }
  });
  group.default_points.forEach((point) => collectTag(point.tag));

  return Array.from(tags);
};

const formatPointValue = (update: DcPointUpdate | null | undefined): string => {
  if (!update?.value) return '—';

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

const collectMappingFields = (config: Partial<AgcGroupConfig>): ControlMappingField[] => {
  const fields: ControlMappingField[] = [];
  const add = (label: string, tag: string | null | undefined, direction: 'input' | 'output') => {
    if (tag?.trim()) fields.push({ label, tag: tag.trim(), direction });
  };
  add('总控输入（p_cmd）', config.p_cmd?.signal?.tag, 'input');
  if (config.p_cmd?.mode === 2 && config.p_cmd.delta_base === 3) {
    add('总控增量基准（p_cmd.base_tag）', config.p_cmd.base_tag, 'input');
  }
  add('总有功测量输出', config.outputs?.p_total_meas?.tag, 'output');
  add('总有功目标输出', config.outputs?.p_total_target?.tag, 'output');
  add('总有功偏差输出', config.outputs?.p_total_error?.tag, 'output');
  for (const field of collectAgcMemberMappingFields(config.members ?? [])) add(field.label, field.tag, field.direction);
  return fields;
};

type GroupDraft = ControlGroupDraft<AgcGroupConfig, AgcGroupConfig, AgcMemberConfig, AgcMemberEndpoints> & { editorTab: string; advancedCommandKeys: string[]; groupDirty: boolean };
type RuntimeAction = 'start' | 'stop' | 'delete' | 'remote-operation' | 'setpoint';

const AGC: React.FC = () => {
  const { read: readGroupDraft, write: writeGroupDraft, clear: clearGroupDraft } = useConfigDraft<GroupDraft>('/control');
  const [groupDraftAvailable, setGroupDraftAvailable] = useState(() => Boolean(readGroupDraft('agc')));
  const [draftOriginal, setDraftOriginal] = useState<GroupDraft['original']>(null);
  const [messageApi, contextHolder] = message.useMessage();
  const {
    groups, selectedGroupName, selectGroup, setGroups, loading, groupRevision, connectionTarget,
    refreshGroups, confirmGroupState, canOperate, assertTarget, view: groupView, readStatus,
  } = useControlGroups(AGC_MODULE_NAME, readAgcGroups, messageApi, readAgcDetail);
  const [runtimePoller] = useState(createControlRuntimePoller);
  const [runtimeRevision, setRuntimeRevision] = useState<number | null>(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeAction, setRuntimeAction] = useState<RuntimeAction | null>(null);
  const runtimeActionRef = useRef<RuntimeAction | null>(null);
  const [remoteOperationReadback, setRemoteOperationReadback] = useState<RemoteOperationReadback | null>(null);
  const [runtimeUpdates, setRuntimeUpdates] = useState<Record<string, DcPointUpdate>>({});
  const [runtimePublishedUpdates, setRuntimePublishedUpdates] = useState<Record<string, DcPointUpdate>>({});
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const runtimeOffline = !!runtimeError || !!readStatus.error;
  const runtimeRequestIdRef = useRef(0);
  const runtimeErrorToastRef = useRef<{ text: string; at: number } | null>(null);
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [groupEditorTab, setGroupEditorTab] = useState('basic');
  const [advancedCommandKeys, setAdvancedCommandKeys] = useState<string[]>([]);
  const [memberEditorOpen, setMemberEditorOpen] = useState(false);
  const [tuningModalOpen, setTuningModalOpen] = useState(false);
  const tuningRequest = useRef(0);
  const [tuningReading, setTuningReading] = useState(false);
  const [tuningReadError, setTuningReadError] = useState<string | null>(null);
  const [tuningStatus, setTuningStatus] = useState<AgcTuningStatus | null>(null);
  const [tuningConfig, setTuningConfig] = useState<AgcTuningConfig | null>(null);
  const [tuningConfigGroupName, setTuningConfigGroupName] = useState<string | null>(null);
  const [tuningAction, setTuningAction] = useState<'start' | 'stop' | null>(null);
  const [groupSubmitting, setGroupSubmitting] = useState(false);
  const [memberSubmitting, setMemberSubmitting] = useState(false);
  const [groupDirty, setGroupDirty] = useState(false);
  const [memberDirty, setMemberDirty] = useState(false);
  const [pendingRouteError, setPendingRouteError] = usePendingControlRoutes('AGC');
  const [editingGroup, setEditingGroup] = useState<AgcGroupConfig | null>(null);
  const [editingMemberIndex, setEditingMemberIndex] = useState<number | null>(null);
  const [allocationMode, setAllocationMode] = useState<AllocationMode>('equal');
  const [membersDraft, setMembersDraft] = useState<AgcMemberConfig[]>([]);
  const [memberEndpoints, setMemberEndpoints] = useState<AgcMemberEndpoints>({});
  const [memberEndpointChanges, setMemberEndpointChanges] = useState<AgcMemberEndpoints>({});
  const [memberInitialEndpoints, setMemberInitialEndpoints] = useState<AgcMemberEndpoints>({});
  const [removedMemberFields, setRemovedMemberFields] = useState<ControlMappingField[]>([]);
  const [modalApi, modalContextHolder] = Modal.useModal();
  const mappings = useControlMappings('AGC', memberEditorOpen);
  const [groupForm] = Form.useForm<AgcGroupConfig>();
  const [memberForm] = Form.useForm<AgcMemberConfig>();
  const [tuningForm] = Form.useForm<AgcTuningConfig>();
  const [searchParams] = useSearchParams();
  const watchedMember = Form.useWatch([], { form: memberForm, preserve: true });

  const controlMode = effectiveControlMode(Form.useWatch('control_mode', groupForm));
  const watchedGroup = Form.useWatch([], { form: groupForm, preserve: true });
  const allMappingFields = collectMappingFields({ ...watchedGroup, members: [] });
  const commandMappingFields = allMappingFields.filter((field) => field.direction === 'input');
  const mappingFields = allMappingFields.filter((field) => field.direction === 'output');
  const memberOwnerName = String(watchedGroup?.group_name ?? '').trim();
  const memberPointOptions = useMemo(() => mappings.options.filter((option) =>
    option.endpoint.module_name !== AGC_MODULE_NAME || option.endpoint.conn_name !== memberOwnerName),
  [mappings.options, memberOwnerName]);
  const currentView = normalizeControlView(searchParams.get(CONTROL_VIEW_QUERY_KEY));

  const selectedGroup = useMemo(
    () => groups.find((item) => item.config?.group_name === selectedGroupName) ?? null,
    [groups, selectedGroupName],
  );

  const allocationShares = useMemo(() => calculateControlAllocationShares(
    membersDraft.map((member) => ({
      controllable: member.controllable,
      weight: member.weight,
      basis: member.capacity_kw,
    })),
  ), [membersDraft]);

  const handleAllocationModeChange = useCallback((mode: AllocationMode) => {
    setGroupDirty(true);
    setAllocationMode(mode);
    if (mode !== 'custom') {
      setMembersDraft((prev) => prev.map((member) => {
        if (!member.controllable) return member;
        const weight = mode === 'equal'
          ? '1'
          : resolveAgcDecimalText(member, 'capacity_kw', 'capacity_kw_decimal');
        return {
          ...member,
          ...createAgcDecimalFields(weight, 'weight', 'weight_decimal'),
        };
      }));
    }
  }, []);

  const handleMemberWeightChange = useCallback((index: number, value: string | null) => {
    if (value === null || getDecimalTextError(value, '调节权重')) return;
    setGroupDirty(true);
    setMembersDraft((prev) => prev.map((member, memberIndex) => (
      memberIndex === index
        ? { ...member, ...createAgcDecimalFields(value, 'weight', 'weight_decimal') }
        : member
    )));
  }, []);

  const getGroupState = useCallback(async (groupName: string): Promise<number | null> => {
    const group = await api.agcGetGroup(groupName);
    if (group.config?.group_name !== groupName) throw new Error('AGC 控制组名称已变化');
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
    const requestId = ++runtimeRequestIdRef.current;
    if (!selectedGroup?.conn_id) {
      setRuntimeUpdates({});
      setRuntimePublishedUpdates({});
      return;
    }

    const tags = observedRuntimeTags;
    if (tags.length === 0) {
      setRuntimeUpdates({});
      setRuntimePublishedUpdates({});
      setRuntimeLoading(false);
      setRuntimeRevision(null);
      setRuntimeError(null);
      return;
    }

    if (foreground) setRuntimeLoading(true);
    try {
      const [destinationUpdates, sourceUpdates] = await readControlPair(
        typeof api.dcReadVisiblePoints === 'function'
          ? runtimeRead.destination(selectedGroup.conn_id, tags)
          : api.dcGetLatest(selectedGroup.conn_id, tags),
        typeof api.dcReadVisiblePoints === 'function'
          ? runtimeRead.source(selectedGroup.conn_id, tags)
          : api.dcGetSourceLatest(selectedGroup.conn_id, tags),
      );
      if (requestId !== runtimeRequestIdRef.current || device !== getModuleOpsConnectionChange()) return;
      setRuntimeRevision(device.revision);
      if (runtimeRead.acceptPair(destinationUpdates, sourceUpdates)) {
        setRuntimeUpdates(mergeControlRuntimeUpdates(destinationUpdates, sourceUpdates));
        setRuntimePublishedUpdates(mergeControlRuntimeUpdates([], sourceUpdates));
      }
      setRuntimeError(null);
      runtimeErrorToastRef.current = null;
    } catch (e) {
      if (requestId !== runtimeRequestIdRef.current || device !== getModuleOpsConnectionChange()) return;
      const errorText = formatErrorText(e);
      setRuntimeError(errorText || '读取 AGC 运行数据失败');
      console.error('AGC 运行监视连接异常，保留最后点值', { 控制组: selectedGroup.config?.group_name, 错误: errorText });
      const now = Date.now();
      const previousToast = runtimeErrorToastRef.current;
      if (!previousToast || previousToast.text !== errorText || now - previousToast.at >= 30000) {
        messageApi.error(`刷新 AGC 运行监视失败: ${errorText}`);
        runtimeErrorToastRef.current = { text: errorText, at: now };
      }
    } finally {
      if (requestId === runtimeRequestIdRef.current) setRuntimeLoading(false);
    }
  }, [groupRevision, messageApi, selectedGroup, observedRuntimeTags, runtimeRead]);

  useLayoutEffect(() => {
    runtimeRequestIdRef.current += 1;
    setRuntimeRevision(null);
    setRuntimeUpdates({});
    setRuntimePublishedUpdates({});
    setRuntimeError(null);
    setRuntimeLoading(false);
    runtimeErrorToastRef.current = null;
  }, [connectionTarget, selectedGroupName, selectedGroup?.conn_id]);

  useEffect(() => {
    if ((currentView !== 'strategy' && currentView !== 'default-points') || !selectedGroup?.conn_id) {
      setRuntimeUpdates({});
      setRuntimePublishedUpdates({});
      setRuntimeLoading(false);
      setRuntimeRevision(null);
      setRuntimeError(null);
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
      console.info('AGC 默认点页已切换', { groupName: selectedGroupName });
    }
  }, [currentView, selectedGroupName]);

  const handleSelectMemberEndpoint = (kind: AgcMemberPointKind, endpoints: DcEndpoint[]) => {
    setMemberDirty(true);
    setMemberEndpoints((previous) => ({ ...previous, [kind]: endpoints }));
    if (kind === 'communication_state') {
      if (!endpoints.length) memberForm.setFieldValue('communication_state', null);
      console.info('AGC 成员通信状态绑定草稿已更新', { 绑定数量: endpoints.length });
    }
    const booleanKind = AGC_MEMBER_BOOLEAN_INPUTS.find(([key]) => key === kind)?.[0];
    const clearingUnroutedInput = booleanKind !== undefined && !endpoints.length && Boolean(
      memberForm.getFieldValue([booleanKind, 'tag']) && !memberInitialEndpoints[booleanKind]?.length,
    );
    if (booleanKind) {
      if (!endpoints.length) memberForm.setFieldValue(booleanKind, null);
      console.info('AGC 成员布尔输入绑定草稿已更新', { 字段: kind, 绑定数量: endpoints.length });
    }
    const initial = (memberInitialEndpoints[kind] ?? []).map(controlEndpointKey).sort();
    const selected = endpoints.map(controlEndpointKey).sort();
    setMemberEndpointChanges((previous) => {
      const next = { ...previous };
      if (!clearingUnroutedInput && JSON.stringify(initial) === JSON.stringify(selected)) delete next[kind];
      else next[kind] = endpoints;
      return next;
    });
    if (!memberForm.getFieldValue('member_name') && endpoints[0]) {
      memberForm.setFieldValue('member_name', endpoints[0].conn_name);
    }
  };

  const handleSelectGroup = useCallback((groupName: string) => {
    if (!canOperate() || runtimeActionRef.current === 'setpoint' || groupName === selectedGroupName) return;
    runtimeRequestIdRef.current += 1;
    setRuntimeRevision(null);
    setRuntimeUpdates({});
    setRuntimePublishedUpdates({});
    setRuntimeError(null);
    selectGroup(groupName);
  }, [canOperate, selectGroup, selectedGroupName]);

  useLayoutEffect(() => {
    setTuningModalOpen(false);
    setTuningReading(false);
    setTuningReadError(null);
    setTuningStatus(null);
    setTuningConfig(null);
    setTuningConfigGroupName(null);
    return () => { tuningRequest.current += 1; };
  }, [connectionTarget, selectedGroupName, selectedGroup?.conn_id]);

  const openCreateGroup = useCallback(() => {
    if (!canOperate()) return;
    if (readGroupDraft('agc')) { messageApi.info('请先继续编辑或放弃现有草稿'); return; }
    if (pendingRouteError) {
      messageApi.warning('请先完成上次配置的映射重试，再新增或编辑控制组。');
      return;
    }
    setGroupDirty(false);
    setDraftOriginal(null);
    setEditingGroup(null);
    setGroupEditorTab('basic');
    setAdvancedCommandKeys([]);
    setAllocationMode('equal');
    setMembersDraft([]);
    setMemberEditorOpen(false);
    setMemberDirty(false);
    setRemovedMemberFields([]);
    groupForm.resetFields();
    groupForm.setFieldsValue(buildEmptyConfig());
    console.info('AGC 新建控制组，派生输出点使用系统默认配置');
    setGroupModalOpen(true);
    void mappings.open('', undefined);
  }, [canOperate, groupForm, mappings, messageApi, pendingRouteError, readGroupDraft]);

  const openEditGroup = useCallback(() => {
    if (!canOperate()) return;
    if (readGroupDraft('agc')) { messageApi.info('请先继续编辑或放弃现有草稿'); return; }
    if (pendingRouteError) {
      messageApi.warning('请先完成上次配置的映射重试，再新增或编辑控制组。');
      return;
    }
    if (!selectedGroup?.config) return;
    const config = normalizeAgcGroupConfigDecimalFields({
      group_name: selectedGroup.config.group_name,
      p_cmd: cloneValueSpec(selectedGroup.config.p_cmd),
      upper_limit_policy: selectedGroup.config.upper_limit_policy ?? AgcUpperLimitPolicy.Reject,
      setpoint_refresh_interval_seconds: selectedGroup.config.setpoint_refresh_interval_seconds ?? 0,
      control_mode: effectiveControlMode(selectedGroup.config.control_mode),
      calculation_execution_period_seconds:
        selectedGroup.config.calculation_execution_period_seconds || 1,
      command_control_period_seconds:
        selectedGroup.config.command_control_period_seconds || 4,
      strategy: { strategy_type: selectedGroup.config.strategy?.strategy_type ?? 'weighted' },
      members: selectedGroup.config.members.map((member) => cloneMember(member)),
      outputs: cloneOutputs(selectedGroup.config.outputs),
    });
    setDraftOriginal({ connId: selectedGroup.conn_id, fingerprint: controlDraftFingerprint(selectedGroup.config) });
    setEditingGroup(config);
    setGroupEditorTab('basic');
    setAdvancedCommandKeys([]);
    setGroupDirty(false);
    setAllocationMode(inferAllocationMode(config.members));
    setMembersDraft(config.members);
    setMemberEditorOpen(false);
    setMemberDirty(false);
    setRemovedMemberFields([]);
    groupForm.resetFields();
    groupForm.setFieldsValue({
      group_name: config.group_name,
      p_cmd: config.p_cmd,
      upper_limit_policy: config.upper_limit_policy,
      setpoint_refresh_interval_seconds: config.setpoint_refresh_interval_seconds,
      control_mode: config.control_mode,
      calculation_execution_period_seconds: config.calculation_execution_period_seconds,
      command_control_period_seconds: config.command_control_period_seconds,
      strategy: config.strategy,
      members: config.members,
      outputs: config.outputs,
    });
    console.info('AGC 编辑控制组，保留原有派生输出配置', { 控制组: config.group_name });
    setGroupModalOpen(true);
    void mappings.open(config.group_name, selectedGroup.conn_id);
  }, [canOperate, groupForm, mappings, messageApi, pendingRouteError, readGroupDraft, selectedGroup]);

  const draftChanged = groupDirty || memberDirty || mappings.changed;
  const { changed: mappingsChanged, edited: editedMappings, routes: mappingRoutes, loading: mappingsLoading, error: mappingsError } = mappings;

  useLayoutEffect(() => {
    if (!groupModalOpen) return;
    const currentValues = groupForm.getFieldsValue(true);
    if (!groupDirty && !memberDirty && !mappingsChanged) {
      clearGroupDraft('agc');
      return;
    }
    const existingMapping = readGroupDraft('agc')?.mapping;
    writeGroupDraft('agc', {
      original: draftOriginal,
      editingGroup,
      values: structuredClone(currentValues),
      allocationMode,
      members: membersDraft,
      removedMemberFields,
      editorTab: groupEditorTab, advancedCommandKeys, groupDirty,
      mapping: mappingsLoading || mappingsError ? existingMapping : { routes: mappingRoutes, edited: editedMappings },
      member: memberEditorOpen && memberDirty ? {
        index: editingMemberIndex,
        values: structuredClone(memberForm.getFieldsValue(true)),
        endpoints: memberEndpoints,
        initialEndpoints: memberInitialEndpoints,
        endpointChanges: memberEndpointChanges,
      } : undefined,
    });
  }, [
    advancedCommandKeys, groupDirty, groupEditorTab, allocationMode, clearGroupDraft, draftOriginal, editedMappings, editingGroup,
    editingMemberIndex, groupForm, groupModalOpen, mappingRoutes, mappingsChanged, mappingsError, mappingsLoading,
    memberDirty, memberEditorOpen, memberEndpointChanges, memberEndpoints, memberForm, memberInitialEndpoints,
    membersDraft, readGroupDraft, removedMemberFields, watchedGroup, watchedMember, writeGroupDraft,
  ]);

  const dismissGroupDraft = useCallback(() => {
    clearGroupDraft('agc');
    setGroupDraftAvailable(false);
    setGroupModalOpen(false);
  }, [clearGroupDraft]);

  const minimizeGroupDraft = () => {
    setGroupDraftAvailable(Boolean(readGroupDraft('agc')));
    setGroupModalOpen(false);
  };

  const resumeGroupDraft = () => {
    if (!canOperate() || pendingRouteError) return;
    const draft = readGroupDraft('agc');
    if (!draft) return;
    setDraftOriginal(draft.original);
    setEditingGroup(draft.editingGroup);
    setAllocationMode(draft.allocationMode);
    setMembersDraft(draft.members);
    setRemovedMemberFields(draft.removedMemberFields);
    setGroupEditorTab(draft.editorTab);
    setAdvancedCommandKeys(draft.advancedCommandKeys);
    setGroupDirty(draft.groupDirty);
    groupForm.resetFields();
    groupForm.setFieldsValue({
      ...structuredClone(draft.values),
      upper_limit_policy: draft.values.upper_limit_policy ?? AgcUpperLimitPolicy.Reject,
      setpoint_refresh_interval_seconds: draft.values.setpoint_refresh_interval_seconds ?? 0,
    });
    setMemberEditorOpen(Boolean(draft.member));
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

  const closeGroupDraft = () => {
    if (groupSubmitting || memberEditorOpen) return;
    if (!draftChanged) { dismissGroupDraft(); return; }
    modalApi.confirm({
      title: '放弃未保存的控制组草稿？',
      content: '控制组、成员编辑和点位绑定的改动尚未保存。',
      okText: '放弃草稿',
      cancelText: '继续编辑',
      onOk: () => {
        console.info('AGC 用户放弃控制组草稿');
        dismissGroupDraft();
      },
    });
  };

  const closeMemberDraft = () => {
    if (memberSubmitting || groupSubmitting) return;
    if (!memberDirty) {
      setMemberEditorOpen(false);
      return;
    }
    modalApi.confirm({
      title: '放弃未完成的成员编辑？',
      content: '当前成员的改动尚未加入控制组草稿。',
      okText: '放弃草稿',
      cancelText: '继续编辑',
      onOk: () => {
        console.info('AGC 用户放弃成员草稿');
        setMemberDirty(false);
        setMemberEditorOpen(false);
      },
    });
  };

  const handleDeleteGroup = useCallback(async (groupName: string) => {
    if (!canOperate()) return;
    if (pendingRouteError) {
      messageApi.warning('请先完成外部映射重试，再删除控制组。');
      return;
    }
    if (runtimeActionRef.current) return;
    runtimeActionRef.current = 'delete';
    setRuntimeAction('delete');
    try {
      await api.agcDeleteGroup(groupName);
      messageApi.success(`控制组 ${groupName} 已删除`);
      await refreshGroups();
    } catch (e) {
      messageApi.error(`删除控制组失败: ${e}`);
      await refreshGroups();
    } finally {
      runtimeActionRef.current = null;
      setRuntimeAction(null);
    }
  }, [canOperate, messageApi, pendingRouteError, refreshGroups]);

  const handleStartGroup = useCallback(async () => {
    if (!canOperate() || !selectedGroupName || runtimeActionRef.current) return;
    runtimeActionRef.current = 'start';
    setRuntimeAction('start');
    try {
      await api.agcStartGroup(selectedGroupName);
      messageApi.success('启动请求已发送');
      await confirmGroupState();
    } catch (e) {
      messageApi.error(`启动失败: ${e}`);
      await refreshGroups();
    } finally {
      runtimeActionRef.current = null;
      setRuntimeAction(null);
    }
  }, [canOperate, confirmGroupState, messageApi, refreshGroups, selectedGroupName]);

  const handleStopGroup = useCallback(async () => {
    if (!canOperate() || !selectedGroupName || runtimeActionRef.current) return;
    runtimeActionRef.current = 'stop';
    setRuntimeAction('stop');
    try {
      await api.agcStopGroup(selectedGroupName);
      messageApi.success('停止请求已发送');
      await confirmGroupState();
    } catch (e) {
      messageApi.error(`停止失败: ${e}`);
      await refreshGroups();
    } finally {
      runtimeActionRef.current = null;
      setRuntimeAction(null);
    }
  }, [canOperate, confirmGroupState, messageApi, refreshGroups, selectedGroupName]);

  const refreshTuning = useCallback(async () => {
    if (!canOperate() || !selectedGroupName || tuningAction || tuningReading) return;
    const request = ++tuningRequest.current;
    const current = () => request === tuningRequest.current && connectionTarget === getModuleOpsConnectionChange();
    setTuningReading(true);
    try {
      const status = normalizeAgcTuningStatusDecimalFields(await api.agcGetTuningStatus(selectedGroupName));
      if (!current()) return;
      setTuningReadError(null);
      setTuningStatus(status.state !== 1 || status.started_at_ms > 0 ? status : null);
    } catch (error) {
      if (!current()) return;
      const reason = formatErrorText(error) || '无法获取自动调试状态';
      setTuningReadError(reason);
      messageApi.error(`读取自动调试状态失败: ${reason}`);
    } finally {
      if (current()) setTuningReading(false);
    }
  }, [canOperate, connectionTarget, messageApi, selectedGroupName, tuningAction, tuningReading]);

  const openTuning = useCallback(() => {
    if (!canOperate() || !selectedGroupName || selectedGroup?.state === 3) return;
    const installed = selectedGroup?.config?.members.reduce((sum, member) => addAgcDecimalTexts(
      sum,
      resolveAgcDecimalText(member, 'capacity_kw', 'capacity_kw_decimal'),
    ), '0') ?? '0';
    const tolerance = minAgcDecimalText('300', multiplyAgcDecimalTexts(installed, '0.003'));
    const defaults = normalizeAgcTuningConfigDecimalFields({
      target_lower_kw: 0,
      target_lower_kw_decimal: '0',
      target_upper_kw: Number(installed),
      target_upper_kw_decimal: installed,
      total_time_minutes: 120,
      attempt_max_time_minutes: 1,
      target_entry_time_seconds: 10,
      stable_hold_time_seconds: 20,
      min_up_tests: 3,
      min_down_tests: 3,
      total_tolerance_kw: Number(tolerance),
      total_tolerance_kw_decimal: tolerance,
    });
    const storedConfig = tuningConfigGroupName === selectedGroupName ? tuningConfig : null;
    tuningForm.resetFields();
    tuningForm.setFieldsValue(storedConfig ?? defaults);
    setTuningConfig(storedConfig ?? defaults);
    setTuningConfigGroupName(selectedGroupName);
    setTuningModalOpen(true);
    void refreshTuning();
  }, [canOperate, refreshTuning, selectedGroup, selectedGroupName, tuningConfig, tuningConfigGroupName, tuningForm]);

  const handleStartTuning = useCallback(async () => {
    if (!canOperate() || !selectedGroupName || tuningAction || tuningReading || tuningReadError) return;
    setTuningAction('start');
    try {
      const values = await tuningForm.validateFields();
      const config = normalizeAgcTuningConfigDecimalFields(values);
      if (compareAgcDecimalTexts(config.target_lower_kw_decimal, config.target_upper_kw_decimal) > 0) {
        throw new Error('目标下限不能大于目标上限');
      }
      assertTarget();
      const status = await api.agcStartTuning(selectedGroupName, config);
      setTuningConfig(config);
      setTuningConfigGroupName(selectedGroupName);
      setTuningStatus(normalizeAgcTuningStatusDecimalFields(status));
      messageApi.success('自动调试已启动');
    } catch (e) {
      messageApi.error(`启动自动调试失败: ${e}`);
    } finally {
      setTuningAction(null);
    }
  }, [assertTarget, canOperate, messageApi, selectedGroupName, tuningAction, tuningForm, tuningReadError, tuningReading]);

  const handleStopTuning = useCallback(async () => {
    if (!canOperate() || !selectedGroupName || tuningAction) return;
    tuningRequest.current += 1;
    setTuningReading(false);
    setTuningAction('stop');
    try {
      const status = await api.agcStopTuning(selectedGroupName);
      setTuningReadError(null);
      setTuningStatus(normalizeAgcTuningStatusDecimalFields(status));
      messageApi.success('自动调试已停止');
      await refreshGroups();
    } catch (e) {
      messageApi.error(`停止自动调试失败: ${e}`);
    } finally {
      setTuningAction(null);
    }
  }, [canOperate, messageApi, refreshGroups, selectedGroupName, tuningAction]);

  const tuningProgress = useMemo(() => {
    if (!tuningStatus) return null;
    const config = tuningConfig;
    const requiredUp = config?.min_up_tests ?? 3;
    const requiredDown = config?.min_down_tests ?? 3;
    const requiredTests = Math.max(1, requiredUp + requiredDown);
    const completedTests = tuningStatus.completed_up_tests + tuningStatus.completed_down_tests;
    const testPercent = Math.min(100, Math.round((completedTests / requiredTests) * 100));
    const totalSeconds = (config?.total_time_minutes ?? 0) * 60;
    const elapsedSeconds = tuningStatus.elapsed_ms / 1000;
    const timePercent = totalSeconds > 0
      ? Math.min(100, Math.round((elapsedSeconds / totalSeconds) * 100))
      : 0;
    const tolerance = config
      ? resolveAgcDecimalText(config, 'total_tolerance_kw', 'total_tolerance_kw_decimal')
      : '0';
    const currentTarget = resolveAgcDecimalText(
      tuningStatus,
      'current_target_kw',
      'current_target_kw_decimal',
    );
    const currentMeasured = resolveAgcDecimalText(
      tuningStatus,
      'current_total_meas_kw',
      'current_total_meas_kw_decimal',
    );
    const errorKw = subtractAgcDecimalTexts(currentTarget, currentMeasured);
    const stableTargetSeconds = config?.stable_hold_time_seconds ?? 0;
    const stablePercent = stableTargetSeconds > 0
      ? Math.min(100, Math.round((tuningStatus.stable_elapsed_seconds / stableTargetSeconds) * 100))
      : 0;
    const phaseLabel = tuningStatus.state !== 2
      ? '调试已结束'
      : compareAgcDecimalTexts(absAgcDecimalText(errorKw), tolerance) <= 0
        ? '已进入目标精度，正在确认稳定性'
        : '正在调节并等待进入目标精度';
    return {
      requiredUp,
      requiredDown,
      completedTests,
      requiredTests,
      testPercent,
      elapsedSeconds,
      totalSeconds,
      timePercent,
      tolerance,
      errorKw,
      stablePercent,
      phaseLabel,
    };
  }, [tuningConfig, tuningStatus]);

  const handleConfirmTuningProfile = useCallback(async () => {
    const profile = tuningStatus?.candidate_profile;
    if (!canOperate() || !profile || tuningReadError || tuningReading) return;
    try {
      await api.agcConfirmControlProfile(profile);
      messageApi.success('调试参数已确认并保存');
    } catch (e) {
      messageApi.error(`确认调试参数失败: ${e}`);
    }
  }, [canOperate, messageApi, tuningReadError, tuningReading, tuningStatus]);

  const groupTuning = isGroupTuning(selectedGroupName, tuningStatus);
  useEffect(() => {
    // 离开调试窗口后仍跟踪当前组的在途任务，结束后解除调节限制。
    if (!selectedGroupName || !groupTuning || tuningReading || tuningAction || groupRevision !== connectionTarget.revision) return undefined;
    let cancelled = false;
    let reading = false;
    const timer = window.setInterval(() => {
      if (reading || globalThis.document?.hidden || connectionTarget !== getModuleOpsConnectionChange()) return;
      reading = true;
      void api.agcGetTuningStatus(selectedGroupName).then((status) => {
        if (cancelled || connectionTarget !== getModuleOpsConnectionChange()) return;
        setTuningReadError(null);
        setTuningStatus(tuningModalOpen || status.state === 2 ? normalizeAgcTuningStatusDecimalFields(status) : null);
        if (status.state !== 2) void refreshGroups();
      }).catch((error) => {
        if (!cancelled && tuningModalOpen && connectionTarget === getModuleOpsConnectionChange()) {
          setTuningReadError(formatErrorText(error) || '无法获取自动调试状态');
          messageApi.error(`刷新自动调试状态失败: ${error}`);
        }
      }).finally(() => { reading = false; });
    }, tuningModalOpen ? 1000 : 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connectionTarget, groupRevision, groupTuning, messageApi, refreshGroups, selectedGroupName, tuningAction, tuningModalOpen, tuningReading]);

  useEffect(() => {
    if (!selectedGroupName || selectedGroup?.state !== 2 || tuningModalOpen || groupTuning
        || groupRevision !== connectionTarget.revision) return undefined;
    let cancelled = false;
    void api.agcGetTuningStatus(selectedGroupName).then((status) => {
      if (cancelled || connectionTarget !== getModuleOpsConnectionChange()) return;
      // 这里只探测是否已有调试任务。普通运行组若触发列表刷新，会反复进入本次探测。
      setTuningStatus(status.state === 2 ? normalizeAgcTuningStatusDecimalFields(status) : null);
    }).catch(() => {
      // 正式控制运行时，调试状态查询失败不影响控制组运行。
    });
    return () => {
      cancelled = true;
    };
  }, [connectionTarget, groupRevision, groupTuning, selectedGroup?.conn_id, selectedGroup?.state, selectedGroupName, tuningModalOpen]);

  const switchMemberEditor = (open: () => void) => {
    if (memberSubmitting || groupSubmitting) return;
    if (!memberEditorOpen || !memberDirty) {
      open();
      return;
    }
    modalApi.confirm({
      title: '放弃当前成员的未完成编辑？',
      content: '切换成员前，请确认是否放弃当前改动。',
      okText: '放弃并切换', cancelText: '继续编辑', onOk: open,
    });
  };

  const openCreateMember = () => switchMemberEditor(() => {
    setMemberDirty(false);
    setEditingMemberIndex(null);
    setMemberEndpoints({});
    setMemberInitialEndpoints({});
    setMemberEndpointChanges({});
    memberForm.resetFields();
    memberForm.setFieldsValue(cloneMember(DEFAULT_MEMBER));
    setMemberEditorOpen(true);
    console.info('AGC 添加成员弹窗已打开');
  });

  const openEditMember = (index: number) => switchMemberEditor(() => {
    const member = membersDraft[index];
    if (!member) return;
    const endpoints: AgcMemberEndpoints = {};
    const fields = collectAgcMemberMappingFields([member]);
    for (const field of fields) {
      const kind: AgcMemberPointKind = field.direction === 'output' ? 'p_set'
        : field.tag === member.communication_state?.tag ? 'communication_state'
          : field.tag === member.p_meas?.tag ? 'p_meas'
            : AGC_MEMBER_BOOLEAN_INPUTS.find(([key]) => field.tag === member[key]?.tag)?.[0] ?? 'base_tag';
      endpoints[kind] = mappings.getEndpoints(field);
    }
    setMemberDirty(false);
    setEditingMemberIndex(index);
    setMemberEndpoints(endpoints);
    setMemberInitialEndpoints(endpoints);
    setMemberEndpointChanges({});
    memberForm.resetFields();
    memberForm.setFieldsValue(cloneMember(member));
    setMemberEditorOpen(true);
    console.info('AGC 编辑成员弹窗已打开', { 成员: member.member_name });
  });

  const handleMemberSubmit = async (): Promise<{ members: AgcMemberConfig[]; fields: ControlMappingField[] } | null> => {
    if (memberSubmitting || mappings.loading || mappings.error) return null;
    setMemberSubmitting(true);
    try {
      await memberForm.validateFields();
      const values = memberForm.getFieldsValue(true);
      const originalMember = editingMemberIndex === null ? undefined : membersDraft[editingMemberIndex];
      const capacity = resolveAgcDecimalText(values, 'capacity_kw', 'capacity_kw_decimal');
      const minimum = resolveAgcDecimalText(values, 'min_kw', 'min_kw_decimal');
      const maximum = resolveAgcDecimalText(values, 'max_kw', 'max_kw_decimal');
      validateAgcDecimal(capacity, '额定容量', 'positive');
      validateAgcDecimal(minimum, '最小可调有功', 'nonnegative');
      validateAgcDecimal(maximum, '最大可调有功', 'nonnegative');
      if (compareAgcDecimalTexts(maximum, capacity) > 0 || compareAgcDecimalTexts(maximum, minimum) < 0) {
        throw new Error('有功上限不能超过额定容量，且不能小于有功下限');
      }
      const name = values.member_name.trim();
      const others = membersDraft.filter((_member, index) => index !== editingMemberIndex);
      if (others.some((member) => member.member_name.trim() === name)) throw new Error('成员名称不能重复');
      if ((!originalMember?.p_meas?.tag || memberEndpointChanges.p_meas !== undefined) && !memberEndpoints.p_meas?.length) {
        throw new Error('请选择已有的有功测量点');
      }
      const controllable = values.controllable ?? true;
      if (controllable && (!originalMember?.controllable || !originalMember.p_set?.signal?.tag || memberEndpointChanges.p_set !== undefined)
        && !memberEndpoints.p_set?.length) throw new Error('请选择已有的有功设定点');
      const valueSpec = cloneValueSpec(values.p_set);
      if (controllable && valueSpec.mode === 2 && valueSpec.delta_base === 3
        && (originalMember?.p_set?.mode !== 2 || originalMember.p_set.delta_base !== 3 || !originalMember.p_set.base_tag || memberEndpointChanges.base_tag !== undefined)
        && !memberEndpoints.base_tag?.length) {
        throw new Error('请选择已有的增量基准点');
      }
      const groupTags = collectMappingFields({ ...groupForm.getFieldsValue(true), members: [] }).map((field) => field.tag);
      const communicationEnabled = memberEndpointChanges.communication_state !== undefined
        ? Boolean(memberEndpoints.communication_state?.length) : Boolean(values.communication_state?.tag || memberEndpoints.communication_state?.length);
      const communicationTimeout = communicationEnabled ? (values.communication_timeout_ms || 30000) : 0;
      if (communicationEnabled && (!Number.isInteger(communicationTimeout) || communicationTimeout < 1000 || communicationTimeout > 3600000)) {
        throw new Error('通信心跳超时须为 1000～3600000 毫秒');
      }
      const booleanInputEnabled = (kind: AgcBooleanInput) => controllable && (
        memberEndpointChanges[kind] !== undefined ? Boolean(memberEndpoints[kind]?.length)
          : Boolean(originalMember?.[kind]?.tag || memberEndpoints[kind]?.length)
      );
      const signals = buildAgcMemberSignals({
        communicationEnabled,
        directionBlocksEnabled: {
          increase_block_input: booleanInputEnabled('increase_block_input'),
          decrease_block_input: booleanInputEnabled('decrease_block_input'),
        },
        maintenanceEnabled: booleanInputEnabled('maintenance_status'),
        memberName: name, existingMembers: others, groupTags,
        originalMember: originalMember ? { ...originalMember, p_set: {
          ...valueSpec, signal: originalMember.p_set?.signal ?? null,
        } } : { ...cloneMember(DEFAULT_MEMBER), p_meas: null, p_set: { ...valueSpec, signal: null } },
        changedSignals: {
          p_meas: !originalMember || memberEndpointChanges.p_meas !== undefined,
          p_set: !originalMember || memberEndpointChanges.p_set !== undefined,
          base_tag: memberEndpointChanges.base_tag !== undefined,
          communication_state: memberEndpointChanges.communication_state !== undefined,
          increase_block_input: memberEndpointChanges.increase_block_input !== undefined,
          decrease_block_input: memberEndpointChanges.decrease_block_input !== undefined,
          maintenance_status: memberEndpointChanges.maintenance_status !== undefined,
        },
      });
      const weight = allocationMode === 'equal' ? '1' : allocationMode === 'proportional'
        ? capacity : resolveAgcDecimalText(values, 'weight', 'weight_decimal', '1');
      if (controllable && allocationMode === 'custom') validateAgcDecimal(weight, '权重', 'positive');
      const nextMember = normalizeAgcMemberDecimalFields({
        ...values, member_name: name, controllable,
        ...createAgcDecimalFields(weight, 'weight', 'weight_decimal'),
        communication_state: signals.communication_state,
        increase_block_input: signals.increase_block_input,
        decrease_block_input: signals.decrease_block_input,
        maintenance_status: signals.maintenance_status,
        communication_timeout_ms: communicationTimeout,
        p_meas: signals.p_meas,
        p_set: controllable ? normalizeValueSpec(signals.p_set) : null,
      });
      const fields = [
        ...collectAgcMemberMappingFields(originalMember ? [originalMember] : []),
        ...collectAgcMemberMappingFields([nextMember]),
      ];
      const edits = buildAgcMemberBindingEdits({
        member: nextMember, originalMember,
        selected: originalMember ? memberEndpointChanges : memberEndpoints,
      });
      for (const field of fields) {
        const key = controlMappingFieldKey(field);
        if (Object.hasOwn(edits, key)) mappings.setEndpoints(field, edits[key]);
      }
      const nextMembers = editingMemberIndex === null ? [...membersDraft, nextMember]
        : membersDraft.map((member, index) => index === editingMemberIndex ? nextMember : member);
      setMembersDraft(nextMembers);
      setRemovedMemberFields((previous) => [...previous, ...fields]);
      setGroupDirty(true);
      setMemberDirty(false);
      setMemberEditorOpen(false);
      console.info('AGC 成员弹窗确认完成，已加入控制组草稿', { 成员: name, 明确修改绑定数量: Object.keys(edits).length });
      return { members: nextMembers, fields };
    } catch (error) {
      console.error('AGC 成员弹窗确认失败', { 错误: error });
      messageApi.error(`成员编辑失败: ${error instanceof Error ? error.message : '请检查成员必填项'}`);
      return null;
    } finally {
      setMemberSubmitting(false);
    }
  };

  const handleDeleteMember = (index: number) => {
    if (memberEditorOpen) {
      messageApi.warning('请先完成或取消当前成员编辑，再删除成员。');
      return;
    }
    const member = membersDraft[index];
    if (!member) return;
    const fields = collectAgcMemberMappingFields([member]);
    fields.forEach((field) => mappings.setEndpoints(field, []));
    setRemovedMemberFields((previous) => [...previous, ...fields]);
    setGroupDirty(true);
    setMembersDraft((previous) => previous.filter((_item, itemIndex) => itemIndex !== index));
    console.info('AGC 成员已从控制组草稿删除，路由将在最终保存时清理', { 成员: member.member_name });
  };

  const handleGroupSubmit = async () => {
    if (!canOperate() || groupSubmitting) return;
    if (pendingRouteError) {
      messageApi.warning('请先重试上次已保存配置的外部映射，再保存控制组。');
      return;
    }
    if (mappings.loading || mappings.error) {
      messageApi.warning('外部映射尚未成功读取，请刷新映射后再保存。');
      return;
    }
    setGroupSubmitting(true);
    let submittedConfig: AgcGroupConfig | null = null;
    try {
      const activeMember = memberEditorOpen ? await handleMemberSubmit() : null;
      if (memberEditorOpen && !activeMember) return;
      const submittedMembers = activeMember?.members ?? membersDraft;
      const values = await groupForm.validateFields().catch((error: unknown) => {
        const fields = (error as { errorFields?: Array<{ name: Array<string | number> }> }).errorFields;
        const first = fields?.[0];
        if (first) {
          setGroupEditorTab('basic');
          if (first.name[0] === 'p_cmd' && first.name[1] === 'signal') setAdvancedCommandKeys(['command']);
          console.info('AGC 保存校验未通过，已定位到基础与总控页', { 字段: first.name });
          requestAnimationFrame(() => groupForm.scrollToField(first.name, { block: 'center', focus: true }));
          throw new Error('请检查基础与总控页中标记的配置项');
        }
        throw error;
      });
      const config = normalizeAgcGroupConfigDecimalFields({
        group_name: values.group_name.trim(),
        p_cmd: normalizeValueSpec(values.p_cmd),
        upper_limit_policy: values.upper_limit_policy ?? AgcUpperLimitPolicy.Reject,
        setpoint_refresh_interval_seconds: values.setpoint_refresh_interval_seconds ?? 0,
        control_mode: effectiveControlMode(values.control_mode),
        calculation_execution_period_seconds: values.calculation_execution_period_seconds ?? 1,
        command_control_period_seconds: values.command_control_period_seconds ?? 4,
        strategy: { strategy_type: values.strategy?.strategy_type ?? 'weighted' },
        members: submittedMembers.map((member) => {
          const weight = member.controllable && allocationMode !== 'custom'
            ? allocationMode === 'equal'
              ? '1'
              : resolveAgcDecimalText(member, 'capacity_kw', 'capacity_kw_decimal')
            : resolveAgcDecimalText(member, 'weight', 'weight_decimal', '1');
          return normalizeAgcMemberDecimalFields({
            ...member,
            ...createAgcDecimalFields(weight, 'weight', 'weight_decimal'),
            member_name: member.member_name.trim(),
            communication_state: member.communication_state?.tag ? { ...member.communication_state, tag: member.communication_state.tag.trim() } : null,
            increase_block_input: member.controllable ? normalizeSignal(member.increase_block_input) : null,
            decrease_block_input: member.controllable ? normalizeSignal(member.decrease_block_input) : null,
            maintenance_status: member.controllable ? normalizeSignal(member.maintenance_status) : null,
            communication_timeout_ms: member.communication_state?.tag ? (member.communication_timeout_ms ?? 0) : 0,
            p_meas: normalizeSignal(member.p_meas),
            p_set: member.controllable ? normalizeValueSpec(member.p_set) : null,
          });
        }),
        outputs: normalizeOutputs(values.outputs),
      });
      submittedConfig = config;
      const invalidCapacityMember = config.members.find(
        (member) => compareAgcDecimalTexts(member.capacity_kw_decimal, '0') <= 0,
      );
      if (invalidCapacityMember) {
        throw new Error(`${invalidCapacityMember.member_name || '成员'} 的额定容量必须是大于 0 的十进制数`);
      }
      const duplicateTags = findDuplicateGroupEndpointTags(config);
      if (duplicateTags.length > 0) {
        throw new Error(`同一控制组内 DataBus tag 不能重复: ${duplicateTags.join('；')}`);
      }
      const reservedTags = findReservedGroupEndpointTags(config);
      if (reservedTags.length > 0) {
        throw new Error(`不能使用 AGC 默认点保留 tag：${reservedTags.join('；')}`);
      }
      const planFields = [
        ...collectMappingFields(config),
        ...collectAgcMemberMappingFields(editingGroup?.members ?? []),
        ...removedMemberFields,
        ...(activeMember?.fields ?? []),
      ];
      const plan = mappings.plan(planFields, [], config.group_name);
      const createOnly = !editingGroup;
      // 选择组与编辑目标可能不同。校验成员和路由后，复用实际编辑组的最新状态决定是否停启。
      assertTarget();
      const currentGroup = editingGroup ? await api.agcGetGroup(editingGroup.group_name) : null;
      assertTarget();
      const originalGroupName = editingGroup?.group_name ?? config.group_name;
      if (editingGroup && (currentGroup?.summary_only || currentGroup?.config?.group_name !== originalGroupName)) {
        throw new Error('控制组详情已变化，请刷新后重新编辑');
      }
      if (currentGroup && draftOriginal && (
        currentGroup.conn_id !== draftOriginal.connId || controlDraftFingerprint(currentGroup.config) !== draftOriginal.fingerprint
      )) {
        throw new Error('控制组已被其他操作修改，请核对当前配置后重新编辑');
      }
      let routesSubmitted = 0;
      let refreshConfirmed = false;
      const saveGroup = async () => {
        const result = await saveControlGroupWithOptionalRoutes({
          assertTarget,
          createRoutes: plan.routes.length > 0 || plan.removedRoutes.length > 0,
          routes: plan.routes,
          removedRoutes: plan.removedRoutes,
          saveGroup: () => api.agcUpsertGroup(config, createOnly).then((saved) => {
            submittedConfig = saved?.config ?? null;
            const warning = agcRefreshWarning(config.setpoint_refresh_interval_seconds, saved);
            refreshConfirmed = !warning;
            if (warning) messageApi.warning(warning);
          }),
          saveRoutes: (nextRoutes) => api.dcUpsertRoutes(nextRoutes, false),
          deleteRoutes: (oldRoutes) => api.dcDeleteRoutes(oldRoutes),
        });
        routesSubmitted = result.routesSubmitted;
      };
      const restartResult = await runWithRuntimeRestart({
        initialState: currentGroup?.state ?? null,
        loadState: currentGroup ? () => { assertTarget(); return getGroupState(originalGroupName); } : undefined,
        stop: () => { assertTarget(); return api.agcStopGroup(originalGroupName); },
        run: saveGroup,
        start: () => { assertTarget(); return api.agcStartGroup(config.group_name); },
        restoreStart: () => { assertTarget(); return api.agcStartGroup(originalGroupName); },
        failOnRestartError: false,
      });
      console.info('AGC 控制组保存应答', {
        groupName: config.group_name,
        routeCount: routesSubmitted,
        同值刷新已确认: refreshConfirmed,
      });
      if (restartResult.restartError) {
        messageApi.warning(
          routesSubmitted > 0
            ? `控制组配置和 ${routesSubmitted} 条 DataCenter 路由已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`
            : `控制组配置已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`,
        );
      } else if (refreshConfirmed && restartResult.stoppedBeforeRun) {
        messageApi.success(
          routesSubmitted > 0
            ? `控制组已更新，提交 ${routesSubmitted} 条 DataCenter 路由并重新启动成功`
            : '控制组已更新并重新启动成功',
        );
      } else if (refreshConfirmed) {
        const savedText = createOnly ? '控制组创建成功' : '控制组更新成功';
        messageApi.success(
          routesSubmitted > 0
            ? `${savedText}，并提交 ${routesSubmitted} 条 DataCenter 路由`
            : savedText,
        );
      }
      dismissGroupDraft();
      const refreshedGroups = await refreshGroups(config.group_name);
      const savedConfig = refreshedGroups?.find((group) => group.config?.group_name === config.group_name)?.config;
      if (config.upper_limit_policy === AgcUpperLimitPolicy.Clamp
        && savedConfig && savedConfig.upper_limit_policy !== AgcUpperLimitPolicy.Clamp) {
        messageApi.warning('设备未确认限幅执行，请核对设备版本和控制组配置。');
      }
    } catch (e) {
      const routeSaveError = e instanceof ControlGroupRoutesError
        ? e
        : e instanceof RuntimeRestartError && e.operationError instanceof ControlGroupRoutesError
          ? e.operationError
          : null;
      if (routeSaveError) {
        setPendingRouteError(routeSaveError);
        const restartError = e instanceof RuntimeRestartError ? e.restartError : null;
        const formConfig = groupForm.getFieldsValue(true);
        const groupName = submittedConfig?.group_name ?? String(formConfig.group_name ?? '').trim();
        console.error('AGC 控制组已保存，但创建 DataCenter 路由失败', {
          groupName,
          error: routeSaveError.routeError,
          restartError,
        });
        messageApi.error(`控制组已保存，路由创建失败或旧映射清理失败，请使用页面上的映射重试入口: ${formatErrorText(routeSaveError.routeError)}`);
        if (restartError) {
          messageApi.warning(`控制组恢复运行失败: ${formatErrorText(restartError)}`);
        }
        if (submittedConfig) {
          const savedConfig = submittedConfig;
          setGroups((prev) => prev.map((group) => (
            group.config?.group_name === groupName
              ? { ...group, config: savedConfig }
              : group
          )));
        }
        dismissGroupDraft();
        await refreshGroups(groupName);
        return;
      }
      messageApi.error(`操作失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setGroupSubmitting(false);
    }
  };

  const defaultPointColumns: ColumnsType<AgcDefaultPointInfo> = [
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
      title: '数据方向',
      key: 'direction',
      width: 260,
      render: (_, record) => {
        const direction = DEFAULT_POINT_DIRECTION_LABELS[record.kind]
          ?? { label: '上传（AGC → 数据中心）', color: 'blue' };
        return <Tag color={direction.color}>{direction.label}</Tag>;
      },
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

  const selectedConfig = selectedGroup?.config ?? null;
  const refreshUnsupported = editingGroup && groups.some((group) =>
    group.config?.group_name === editingGroup.group_name && !group.supports_setpoint_refresh_interval);
  const functionEnabled = readControlRuntimeBool(
    runtimeUpdates,
    selectedGroup?.default_points.find((point) => point.kind === 7)?.tag,
    selectedGroup?.function_enabled ?? false,
  );
  const remoteTag = selectedGroup?.default_points.find((point) => point.kind === 8)?.tag;
  const remotePoint = remoteTag ? runtimeUpdates[remoteTag] : undefined;
  const remoteEnabled = selectedGroup && remoteTag
    ? readRemoteOperation(selectedGroup, remotePoint, remoteOperationReadback)
    : null;
  const remoteOperationDisabled = !groupView.ready || runtimeAction !== null || !!connectionTarget.pending || selectedGroup?.state === 3;
  const tuning = !!tuningAction || groupTuning;
  const setpointOperation = {
    deviceRevision: runtimeRevision === groupRevision ? groupRevision : null,
    begin: () => {
      if (!canOperate() || runtimeActionRef.current || groupSubmitting || tuning) return false;
      runtimeActionRef.current = 'setpoint';
      setRuntimeAction('setpoint');
      return true;
    },
    end: () => {
      runtimeActionRef.current = null;
      setRuntimeAction(null);
    },
  };
  const handleRemoteOperation = async (nextRemoteEnabled: boolean) => {
    const groupName = selectedConfig?.group_name;
    const isCurrent = () => connectionTarget === getModuleOpsConnectionChange() && getAppMode() === 'online';
    if (!canOperate() || !groupName || !selectedGroup || remoteEnabled === null || remoteOperationDisabled || runtimeActionRef.current || !isCurrent()) return;

    runtimeActionRef.current = 'remote-operation';
    setRuntimeAction('remote-operation');
    try {
      const group = await api.agcSetRemoteOperation(groupName, nextRemoteEnabled);
      if (!isCurrent()) return;
      if (group.conn_id !== selectedGroup.conn_id) throw new Error('控制组已变更，请刷新后核对当前模式。');
      setRemoteOperationReadback({ connId: group.conn_id, previousPointTimestamp: remotePoint?.ts_ms ?? 0 });
      setGroups((previous) => previous.map((item) => item.conn_id === group.conn_id ? group : item));
      console.info('AGC 远方／就地状态已确认', { 控制组: groupName, 远方: group.remote_enabled });
      messageApi.success(`「${groupName}」已切换至${group.remote_enabled ? '远方' : '就地'}`);
    } catch (error) {
      if (!isCurrent()) return;
      console.error('AGC 远方／就地切换失败', { 控制组: groupName, 错误: formatErrorText(error) });
      messageApi.error(formatErrorText(error));
      await refreshGroups();
    } finally {
      runtimeActionRef.current = null;
      setRuntimeAction(null);
    }
  };

  const startDisabled = !groupView.ready || !selectedGroup || selectedGroup.state !== 1 || runtimeAction !== null;
  const stopDisabled = !groupView.ready || !selectedGroup || selectedGroup.state !== 2 || runtimeAction !== null;
  const controlGroupListItems = useMemo(
    () => groups.map((item) => ({
      name: item.config?.group_name ?? `group_${item.conn_id}`,
      connId: item.conn_id,
      stateLabel: STATE_MAP[item.state]?.label ?? '未知',
      stateColor: item.state === 2 ? 'var(--dsp-success)' : item.state === 3 ? 'var(--dsp-warning)' : 'var(--dsp-muted)',
      stateTagColor: STATE_MAP[item.state]?.color ?? 'default',
      commandMode: item.config?.p_cmd ? '有功目标' : '未配置',
      memberCount: item.member_count ?? item.config?.members.length ?? 0,
      defaultPointCount: item.default_points.length,
    })),
    [groups],
  );

  return (
    <div className="protocol-page">
      {groupDraftAvailable && !groupModalOpen && (
        <Alert type="warning" showIcon title="未保存 · 草稿已暂存" action={<Space wrap>
          <Button size="small" disabled={!groupView.ready || !!pendingRouteError} onClick={resumeGroupDraft}>继续编辑</Button>
          <Popconfirm title="放弃控制组草稿？" onConfirm={dismissGroupDraft}>
            <Button size="small">放弃草稿</Button>
          </Popconfirm>
        </Space>} />
      )}
      {contextHolder}
      {modalContextHolder}
      <ControlRouteRetry error={pendingRouteError} disabled={!groupView.ready} assertTarget={assertTarget} onComplete={() => setPendingRouteError(null)} onFailure={setPendingRouteError} />
      <RemoteReadState {...readStatus} />
      {groupView.ready && currentView !== 'logs' && runtimeError && (
        <RemoteReadState compact label="AGC 运行数据" loading={runtimeLoading} error={runtimeError}
          stale={runtimeRevision !== null} onRetry={runtimePoller.refresh} />
      )}

      {groupView.visible && <>
      {currentView === 'strategy' ? (
        <ResizableSplit
          className="control-strategy-split"
          defaultSize={260}
          minSize={220}
          maxSize={440}
          storageKey="mskdsp.layout.agc.control-groups"
        >
          <ControlGroupList
            items={controlGroupListItems}
            loading={loading}
            ready={groupView.ready}
            selectedName={selectedGroupName}
            emptyText="暂无控制组"
            onReload={() => void refreshGroups()}
            onSelect={handleSelectGroup}
            onCreate={openCreateGroup}
          />

          {groupView.empty ? (
            <ControlEmptyState moduleName="AGC" onCreate={openCreateGroup} />
          ) : !selectedGroup?.config ? <Text type="secondary">请选择配置有效的控制组</Text> : <AgcRuntimeOverview
            observeMember={observeMember} windowMembers={windowMembers} observedTags={observedRuntimeTags}
            key={selectedGroup.config.group_name}
            group={selectedGroup}
            updates={runtimeUpdates}
            publishedUpdates={runtimePublishedUpdates}
            offline={runtimeOffline}
            loading={runtimeLoading}
            maxAgeMs={Math.max(30000, (selectedConfig?.calculation_execution_period_seconds || 1) * 3000, (selectedConfig?.command_control_period_seconds || 4) * 3000)}
            controlModeLabel={CONTROL_MODE_LABELS[selectedConfig?.control_mode ?? 0] ?? '事件触发（兼容）'}
            allocationLabel={runtimeAllocation}
            commandModeLabel={VALUE_MODE_LABELS[selectedConfig?.p_cmd?.mode ?? 0] ?? '未指定'}
            runtimeAction={runtimeAction}
            groupBusy={!groupView.ready || runtimeAction !== null}
            setpointOperation={setpointOperation}
            tuning={tuning}
            startDisabled={startDisabled}
            stopDisabled={stopDisabled}
            tuningDisabled={!groupView.ready || selectedGroup.state === 3 || (selectedGroup.state === 2 && !groupTuning)}
            functionEnabled={functionEnabled}
            remoteEnabled={remoteEnabled}
            remoteOperationDisabled={remoteOperationDisabled}
            pendingRouteError={!!pendingRouteError}
            onEdit={openEditGroup}
            onDelete={() => void handleDeleteGroup(selectedGroup.config!.group_name)}
            onStart={() => void handleStartGroup()}
            onStop={() => void handleStopGroup()}
            onRemoteOperation={(enabled) => void handleRemoteOperation(enabled)}
            onTuning={openTuning}
            onRefresh={runtimePoller.refresh}
          />}
        </ResizableSplit>
      ) : currentView === 'default-points' ? (
        <ResizableSplit
          className="control-strategy-split"
          defaultSize={260}
          minSize={220}
          maxSize={440}
          storageKey="mskdsp.layout.agc.default-points"
        >
          <ControlGroupList
            items={controlGroupListItems}
            loading={loading}
            ready={groupView.ready}
            selectedName={selectedGroupName}
            emptyText="暂无控制组"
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
            <ControlRuntimeStatus
              updates={runtimeUpdates}
              tags={selectedGroup?.default_points.map((point) => point.tag) ?? []}
              maxAgeMs={Math.max(30000, (selectedConfig?.calculation_execution_period_seconds || 1) * 3000, (selectedConfig?.command_control_period_seconds || 4) * 3000)}
              offline={runtimeOffline}
            />
            <div className="protocol-table-scroll">
              <Table
                rowKey={(record) => `${record.kind}-${record.tag}`}
                columns={defaultPointColumns}
                dataSource={selectedGroup?.default_points ?? []}
                pagination={false}
                size="small"
                scroll={{ x: 990 }}
                locale={{ emptyText: selectedGroup ? '当前控制组暂无默认点' : '请先选择控制组' }}
              />
            </div>
          </Card>
        </ResizableSplit>
      ) : (
        <UnavailableLogPanel title="控制日志" source={selectedGroupName ? `AGC · ${selectedGroupName}` : 'AGC'} />
      )}
      </>}

      <Modal
        title="AGC 自动参数调试"
        open={tuningModalOpen}
        onCancel={() => {
          tuningRequest.current += 1;
          setTuningReading(false);
          setTuningModalOpen(false);
        }}
        footer={null}
        destroyOnClose
        width={620}
      >
        <RemoteReadState {...readStatus} compact />
        {groupView.ready && <RemoteReadState compact label="AGC 自动调试状态" loading={tuningReading}
          error={tuningReadError} stale={!!tuningStatus} onRetry={refreshTuning} />}
        <Form form={tuningForm} layout="vertical" size="small" onFinish={() => void handleStartTuning()}>
          <Space className="agc-tuning-grid" wrap align="start" style={{ width: '100%' }}>
            <Form.Item
              name="target_lower_kw_decimal"
              label="目标下限(kW)"
              rules={[{ validator: async (_rule, value) => validateAgcDecimal(value, '目标下限', 'nonnegative') }]}
            >
              <InputNumber<string> stringMode step="0.1" style={{ width: 130 }} />
            </Form.Item>
            <Form.Item
              name="target_upper_kw_decimal"
              label="目标上限(kW)"
              rules={[{ validator: async (_rule, value) => validateAgcDecimal(value, '目标上限', 'nonnegative') }]}
            >
              <InputNumber<string> stringMode step="0.1" style={{ width: 130 }} />
            </Form.Item>
            <Form.Item
              name="total_tolerance_kw_decimal"
              label="总量精度(kW)"
              rules={[{ validator: async (_rule, value) => validateAgcDecimal(value, '总量精度', 'positive') }]}
            >
              <InputNumber<string> stringMode step="0.000001" style={{ width: 130 }} />
            </Form.Item>
          </Space>
          <Space wrap align="start" style={{ width: '100%' }}>
            <Form.Item name="total_time_minutes" label="总测试时间(分钟)" rules={[{ required: true, type: 'number', min: 1 }]}>
              <InputNumber min={1} style={{ width: 130 }} />
            </Form.Item>
            <Form.Item name="attempt_max_time_minutes" label="单轮最大时间(分钟)" rules={[{ required: true, type: 'number', min: 1 }]}>
              <InputNumber min={1} style={{ width: 150 }} />
            </Form.Item>
            <Form.Item name="target_entry_time_seconds" label="进入目标时间(秒)" rules={[{ required: true, type: 'number', min: 1 }]}>
              <InputNumber min={1} style={{ width: 130 }} />
            </Form.Item>
          </Space>
          <Space wrap align="start" style={{ width: '100%' }}>
            <Form.Item name="stable_hold_time_seconds" label="稳定保持时间(秒)" rules={[{ required: true, type: 'number', min: 1 }]}>
              <InputNumber min={1} style={{ width: 140 }} />
            </Form.Item>
            <Form.Item name="min_up_tests" label="最少上调次数" rules={[{ required: true, type: 'number', min: 3 }]}>
              <InputNumber min={3} style={{ width: 130 }} />
            </Form.Item>
            <Form.Item name="min_down_tests" label="最少下调次数" rules={[{ required: true, type: 'number', min: 3 }]}>
              <InputNumber min={3} style={{ width: 130 }} />
            </Form.Item>
          </Space>
          <Space wrap>
            <Button type="primary" htmlType="submit" loading={tuningAction === 'start'} disabled={!groupView.ready || tuningReading || !!tuningReadError || tuningAction !== null || tuningStatus?.state === 2}>
              启动调试
            </Button>
            <Button danger onClick={() => void handleStopTuning()} loading={tuningAction === 'stop'} disabled={!groupView.ready || tuningAction !== null || !tuningStatus || tuningStatus.state === 1}>
              停止调试
            </Button>
            <Button onClick={() => void handleConfirmTuningProfile()} disabled={!groupView.ready || tuningReading || !!tuningReadError || tuningStatus?.state !== 3 || !tuningStatus?.candidate_profile}>
              确认参数
            </Button>
          </Space>
          {tuningStatus ? (
            <div style={{ marginTop: 16 }}>
              {tuningProgress ? (
                <Space direction="vertical" size={8} style={{ width: '100%', marginBottom: 12 }}>
                  <Text strong>{tuningProgress.phaseLabel}</Text>
                  <div>
                    <Text type="secondary">测试次数进度</Text>
                    <Progress
                      percent={tuningProgress.testPercent}
                      status={tuningStatus.state === 5 ? 'exception' : tuningStatus.state === 3 ? 'success' : 'active'}
                      format={() => `${tuningStatus.completed_up_tests}/${tuningProgress.requiredUp} 上调，${tuningStatus.completed_down_tests}/${tuningProgress.requiredDown} 下调`}
                    />
                  </div>
                  <div>
                    <Text type="secondary">总时间进度</Text>
                    <Progress
                      percent={tuningProgress.timePercent}
                      status={tuningProgress.timePercent >= 100 && tuningStatus.state === 2 ? 'exception' : 'active'}
                      format={() => `${Math.floor(tuningProgress.elapsedSeconds)}s / ${Math.floor(tuningProgress.totalSeconds)}s`}
                    />
                  </div>
                  <div>
                    <Text type="secondary">稳定确认进度</Text>
                    <Progress
                      percent={tuningProgress.stablePercent}
                      status={tuningStatus.state === 3 ? 'success' : 'active'}
                      format={() => `${tuningStatus.stable_elapsed_seconds.toFixed(1)}s`}
                    />
                  </div>
                </Space>
              ) : null}
              <Descriptions size="small" column={2}>
                <Descriptions.Item label="状态">{['未指定', '空闲', '运行中', '已完成', '已停止', '失败'][tuningStatus.state] ?? tuningStatus.state}</Descriptions.Item>
                <Descriptions.Item label="方向">{tuningStatus.direction === 1 ? '上调' : tuningStatus.direction === 2 ? '下调' : '-'}</Descriptions.Item>
                <Descriptions.Item label="上调完成">{tuningStatus.completed_up_tests}</Descriptions.Item>
                <Descriptions.Item label="下调完成">{tuningStatus.completed_down_tests}</Descriptions.Item>
                <Descriptions.Item label="当前目标(kW)">
                  {formatDecimalDisplay(resolveAgcDecimalText(tuningStatus, 'current_target_kw', 'current_target_kw_decimal'))}
                </Descriptions.Item>
                <Descriptions.Item label="当前总量(kW)">
                  {formatDecimalDisplay(resolveAgcDecimalText(tuningStatus, 'current_total_meas_kw', 'current_total_meas_kw_decimal'))}
                </Descriptions.Item>
                {tuningProgress ? (
                  <Descriptions.Item label="当前误差(kW)">
                    {formatDecimalDisplay(tuningProgress.errorKw)}（精度 ±{formatDecimalDisplay(tuningProgress.tolerance)}）
                  </Descriptions.Item>
                ) : null}
                <Descriptions.Item label="首次进入目标(s)">{tuningStatus.target_entry_elapsed_seconds.toFixed(1)}</Descriptions.Item>
                <Descriptions.Item label="错误" span={2}>{tuningStatus.last_error || '无'}</Descriptions.Item>
              </Descriptions>
              {tuningStatus.candidate_profile?.members.length ? (
                <Space direction="vertical" size={8} style={{ width: '100%', marginTop: 16 }}>
                  <Text strong>候选控制参数</Text>
                  <WindowedChunks items={tuningStatus.candidate_profile.members} rowHeight={240} size={4}>{slice => slice.map((member) => (
                    <Descriptions key={member.member_name} title={member.member_name} size="small" column={3} bordered>
                      <Descriptions.Item label="上调 P">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'up_p_gain', 'up_p_gain_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="上调 I">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'up_i_gain', 'up_i_gain_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="上调补偿(kW)">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'up_bias_kw', 'up_bias_kw_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="下调 P">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'down_p_gain', 'down_p_gain_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="下调 I">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'down_i_gain', 'down_i_gain_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="下调补偿(kW)">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'down_bias_kw', 'down_bias_kw_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="积分限值(kW)">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'integral_limit_kw', 'integral_limit_kw_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="单次步长(kW)">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'max_step_kw', 'max_step_kw_decimal'))}
                      </Descriptions.Item>
                      <Descriptions.Item label="最大斜率(kW/s)">
                        {formatDecimalDisplay(resolveAgcDecimalText(member, 'max_ramp_kw_per_s', 'max_ramp_kw_per_s_decimal'))}
                      </Descriptions.Item>
                    </Descriptions>
                  ))}</WindowedChunks>
                </Space>
              ) : null}
            </div>
          ) : null}
        </Form>
      </Modal>

      <Modal
        title={editingGroup ? `编辑 AGC 控制组 · ${editingGroup.group_name}` : '新增 AGC 控制组'}
        open={groupModalOpen}
        onOk={() => void handleGroupSubmit()}
        onCancel={closeGroupDraft}
        okText="保存控制组并建立路由"
        cancelText="取消"
        confirmLoading={groupSubmitting}
        okButtonProps={{ disabled: !groupView.ready || memberEditorOpen || memberSubmitting || mappings.loading || !!mappings.error || !!pendingRouteError }}
        maskClosable={!groupSubmitting && !memberEditorOpen}
        closable={!groupSubmitting && !memberEditorOpen}
        keyboard={!groupSubmitting && !memberEditorOpen}
        width={1100}
        centered
        className="control-config-modal control-group-modal agc-group-modal"
        destroyOnClose
        footer={(_origin, { OkBtn, CancelBtn }) => <div className="agc-member-modal__footer">
          <Text type="secondary">{draftChanged ? '未保存 · 草稿已暂存' : '全部页签共用草稿，保存后统一生效'}</Text>
          <Space><Button disabled={!draftChanged || groupSubmitting || memberSubmitting} onClick={minimizeGroupDraft}>暂存并收起</Button><CancelBtn /><OkBtn /></Space>
        </div>}
      >
        <RemoteReadState {...readStatus} compact />
        <Form form={groupForm} component="div" layout="vertical" size="small" disabled={groupSubmitting} onValuesChange={() => setGroupDirty(true)}>
          {editingGroup && selectedGroup?.state === 2 ? (
            <Alert type="warning" showIcon message="控制组正在运行：保存时会先停止控制组，保存后恢复运行。" style={{ marginBottom: 12 }} />
          ) : null}
          {pendingRouteError ? (
            <Alert type="warning" showIcon message="上次配置已保存，请先完成页面上的映射重试，再保存新的配置。" style={{ marginBottom: 12 }} />
          ) : null}
          <Tabs className="agc-group-tabs control-group-tabs" activeKey={groupEditorTab}
            onChange={(key) => {
              setGroupEditorTab(key);
              console.info('AGC 控制组编辑页签已切换', { 页签: key });
            }}
            items={[
              { key: 'basic', label: '基础与总控', forceRender: true, children: (<>
          <div className="control-config-section control-config-section--overview">
            <div className="control-config-section__heading">基础信息</div>
            <div className="control-config-grid control-config-grid--overview">
            <div style={{ flex: 1 }}>
              <Form.Item
                name="group_name"
                label="控制组名称"
                rules={[{ required: true, message: '请输入控制组名称' }]}
              >
                <Input disabled={!!editingGroup} placeholder="agc_group_1" />
              </Form.Item>
            </div>
            <div style={{ width: 220 }}>
              <Form.Item name="control_mode" label="控制方式" tooltip={PARAMETER_HELP.control.controlMode}>
                <Select<AgcControlMode>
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
                    { value: 'proportional', label: '按额定容量比例' },
                    { value: 'custom', label: '自定义权重比例' },
                  ]}
                />
              </Form.Item>
              <Form.Item name={['strategy', 'strategy_type']} hidden>
                <Input />
              </Form.Item>
            </div>
            <div>
              <Form.Item
                name="setpoint_refresh_interval_seconds"
                label="同值刷新间隔（秒）"
                tooltip="仅用于成员绝对设点。填 0 关闭。正整数表示在事件触发或周期分配正常重算时，距上次发布满该秒数才可重发同值。不会单独定时发令。"
                rules={[{ type: 'integer', min: 0, max: 4294967295, message: '请输入 0～4294967295 的整数秒数' }]}
              >
                <InputNumber min={0} max={4294967295} step={1} placeholder="0 关闭" style={{ width: '100%' }} />
              </Form.Item>
            </div>
            </div>
            {refreshUnsupported && <Alert type="warning" showIcon message={AGC_REFRESH_UNSUPPORTED} />}
            {controlMode === CONTROL_MODE_PERIODIC_ALLOCATION ? (
              <div className="control-config-grid control-config-grid--overview">
                <div style={{ width: 220 }}>
                  <Form.Item
                    name="calculation_execution_period_seconds"
                    label="计算执行周期（秒）"
                    tooltip={PARAMETER_HELP.control.calculationPeriod}
                    rules={[
                      { required: true, message: '请输入计算执行周期' },
                      { type: 'number', min: 1, max: 15, message: '计算执行周期必须在 1～15 秒范围内' },
                    ]}
                  >
                    <InputNumber min={1} max={15} step={1} style={{ width: '100%' }} />
                  </Form.Item>
                </div>
                <div style={{ width: 220 }}>
                  <Form.Item
                    name="command_control_period_seconds"
                    label="命令控制周期（秒）"
                    tooltip={PARAMETER_HELP.control.commandPeriod}
                    rules={[
                      { required: true, message: '请输入命令控制周期' },
                      { type: 'number', min: 4, max: 30, message: '命令控制周期必须在 4～30 秒范围内' },
                    ]}
                  >
                    <InputNumber min={4} max={30} step={1} style={{ width: '100%' }} />
                  </Form.Item>
                </div>
              </div>
            ) : null}
            <Text type="secondary" className="control-allocation-note">
              理论占比按可控成员权重归一化；达到有功上下限后，剩余指令会重新分配。
            </Text>
          </div>

          <Card className="control-config-section control-config-section--command" title="总控指令" size="small" bordered>
            <ControlMappingsEditor mapping={mappings} fields={commandMappingFields}
              groupName={watchedGroup?.group_name ?? ''} title="指令来源" embedded showLocalTags={false}
              description="接收外部总控指令；多个来源可能覆盖同一输入值。修改只在保存控制组时生效。" />
            <div className="control-config-fields">
              <div style={{ width: 260 }}>
                <Form.Item name={['p_cmd', 'mode']} label="指令模式" tooltip={PARAMETER_HELP.control.commandMode}>
                  <Select
                    options={Object.entries(VALUE_MODE_LABELS).map(([value, label]) => ({
                      value: Number(value),
                      label,
                    }))}
                  />
                </Form.Item>
              </div>
              <Form.Item noStyle shouldUpdate>
                {({ getFieldValue }) => {
                  const mode = getFieldValue(['p_cmd', 'mode']);
                  const deltaBase = getFieldValue(['p_cmd', 'delta_base']);
                  return mode === 2 ? (
                    <>
                      <div style={{ width: 260 }}>
                        <Form.Item
                          name={['p_cmd', 'delta_base']}
                          label="增量基准"
                          tooltip={PARAMETER_HELP.control.deltaBase}
                          preserve={false}
                          rules={[{
                            validator: async (_rule, value) => {
                              if ([1, 2, 3].includes(value)) return;
                              throw new Error('请选择增量基准');
                            },
                          }]}
                        >
                          <Select
                            options={Object.entries(DELTA_BASE_LABELS).map(([value, label]) => ({
                              value: Number(value),
                              label,
                            }))}
                          />
                        </Form.Item>
                      </div>
                      {deltaBase === 3 ? (
                        <div style={{ flex: 1 }}>
                          <Form.Item
                            name={['p_cmd', 'base_tag']}
                            label="基准点 tag"
                            tooltip={PARAMETER_HELP.control.baseTag}
                            preserve={false}
                            rules={[{ required: true, whitespace: true, message: '请输入增量基准 tag' }]}
                          >
                            <Input placeholder="base_power_tag" />
                          </Form.Item>
                        </div>
                      ) : null}
                    </>
                  ) : null;
                }}
              </Form.Item>
            </div>
            <div style={{ maxWidth: 260 }}>
              <Form.Item
                name="upper_limit_policy"
                label="总有功超上限处理"
                tooltip="仅用于同步下发的绝对值总有功指令。限幅执行将指令限制到可执行上限。"
              >
                <Select<AgcUpperLimitPolicy>
                  options={[
                    { value: AgcUpperLimitPolicy.Reject, label: '越限拒绝' },
                    { value: AgcUpperLimitPolicy.Clamp, label: '限幅执行' },
                  ]}
                />
              </Form.Item>
            </div>
            <Collapse ghost activeKey={advancedCommandKeys}
              onChange={(keys) => setAdvancedCommandKeys(Array.isArray(keys) ? keys : [keys])}
              items={[{ key: 'command', label: '高级：内部点名与工程量换算', forceRender: true, children: (
            <div className="control-config-fields">
              <div style={{ flex: 1 }}>
                <Form.Item
                  name={['p_cmd', 'signal', 'tag']}
                  label="目标点位 tag"
                  tooltip={PARAMETER_HELP.control.signalTag}
                  rules={[{ required: true, whitespace: true, message: '请输入 AGC 总控点 tag' }]}
                >
                  <Input placeholder="agc_cmd_tag" />
                </Form.Item>
              </div>
              <div style={{ width: 140 }}>
                <Form.Item name={['p_cmd', 'signal', 'unit']} label="单位" tooltip={PARAMETER_HELP.control.unit}>
                  <Input placeholder="kW" />
                </Form.Item>
              </div>
              <div style={{ width: 140 }}>
                <Form.Item
                  name={['p_cmd', 'signal', 'scale_decimal']}
                  label="缩放系数"
                  tooltip={PARAMETER_HELP.common.scale}
                  rules={[{ validator: async (_rule, value) => validateAgcDecimal(value, '控制目标缩放系数') }]}
                >
                  <InputNumber<string> stringMode step="0.01" style={{ width: '100%' }} />
                </Form.Item>
              </div>
              <div style={{ width: 140 }}>
                <Form.Item
                  name={['p_cmd', 'signal', 'offset_decimal']}
                  label="偏移量"
                  tooltip={PARAMETER_HELP.common.offset}
                  rules={[{ validator: async (_rule, value) => validateAgcDecimal(value, '控制目标偏移量') }]}
                >
                  <InputNumber<string> stringMode step="0.01" style={{ width: '100%' }} />
                </Form.Item>
              </div>
            </div>
              ) }]} />
          </Card>

              </>) },
              { key: 'members', label: `成员设备 · ${membersDraft.length}`, forceRender: true, children: (
          <div className="agc-group-members">
            <div className="agc-group-members__heading control-group-members__heading">
              <Text strong>成员设备（{membersDraft.length}）</Text>
              <Button size="small" aria-label="添加成员" icon={<PlusOutlined />}
                disabled={groupSubmitting || mappings.loading || !!mappings.error} onClick={openCreateMember}>添加成员</Button>
            </div>
            {membersDraft.length === 0 && <Text type="secondary">暂无成员，请添加</Text>}
            <WindowedChunks items={membersDraft} rowHeight={210} size={5}>{(slice, offset) => slice.map((member, position) => {
              const index = offset + position;
              const communication = mappings.getEndpoints({ label: '', tag: member.communication_state?.tag ?? '', direction: 'input' });
              const measurement = mappings.getEndpoints({ label: '', tag: member.p_meas?.tag ?? '', direction: 'input' });
              const setpoint = mappings.getEndpoints({ label: '', tag: member.p_set?.signal?.tag ?? '', direction: 'output' });
              const share = allocationShares[index] ?? 0;
              const weight = resolveAgcDecimalText(member, 'weight', 'weight_decimal', '1');
              const bindings = (label: string, endpoints: DcEndpoint[]) => <div className="agc-group-member__point control-group-member__point">
                <Text type="secondary">{label}</Text>
                <div>{endpoints.length > 0 ? endpoints.map((endpoint) => <div key={controlEndpointKey(endpoint)}>
                  {endpoint.module_name} / {endpoint.conn_name} / {endpoint.tag}
                </div>) : <Text type="warning">未绑定</Text>}</div>
              </div>;
              return <article className="agc-group-member control-group-member" key={`${member.member_name}-${index}`} aria-label={`成员 ${member.member_name}`}>
                <div className="agc-group-member__heading control-group-member__heading">
                  <Space wrap><Text strong>{member.member_name}</Text><Tag color={member.controllable ? 'green' : 'default'}>{member.controllable ? '可控' : '仅测量'}</Tag></Space>
                  <Space>
                    <Button size="small" icon={<EditOutlined />} aria-label={`编辑成员 ${member.member_name}`}
                      disabled={groupSubmitting || memberSubmitting || mappings.loading || !!mappings.error} onClick={() => openEditMember(index)}>编辑</Button>
                    <Popconfirm title="确认删除该成员？" okText="删除成员" cancelText="取消" onConfirm={() => handleDeleteMember(index)}>
                      <Button size="small" danger icon={<DeleteOutlined />} aria-label={`删除成员 ${member.member_name}`}
                        disabled={groupSubmitting || memberSubmitting || memberEditorOpen}>删除</Button>
                    </Popconfirm>
                  </Space>
                </div>
                <div className="agc-group-member__summary control-group-member__summary">
                  <span>额定容量 {formatDecimalDisplay(resolveAgcDecimalText(member, 'capacity_kw', 'capacity_kw_decimal'))} kW</span>
                  <span>调节范围 {formatDecimalDisplay(resolveAgcDecimalText(member, 'min_kw', 'min_kw_decimal'))}～{formatDecimalDisplay(resolveAgcDecimalText(member, 'max_kw', 'max_kw_decimal'))} kW</span>
                  {member.controllable && <span>理论占比 {share > 0 ? `${(share * 100).toFixed(1)}%` : '待设置'}</span>}
                  {member.controllable && allocationMode === 'custom' && <label className="agc-group-member__weight control-group-member__weight">调节权重
                    <InputNumber<string> aria-label={`${member.member_name} 调节权重`} value={weight} stringMode step="0.1"
                      status={compareAgcDecimalTexts(weight, '0') > 0 ? undefined : 'error'}
                      onChange={(nextValue) => handleMemberWeightChange(index, nextValue)} />
                  </label>}
                </div>
                {bindings('测量点', measurement)}
                {member.communication_state?.tag && bindings('通信状态', communication)}
                {member.controllable && AGC_MEMBER_BOOLEAN_INPUTS.map(([kind, , label]) => {
                  const tag = member[kind]?.tag;
                  return tag ? <div key={kind}>{bindings(label, mappings.getEndpoints({ label, tag, direction: 'input' }))}</div> : null;
                })}
                {member.controllable ? bindings('设定点', setpoint) : <div className="agc-group-member__point control-group-member__point"><Text type="secondary">设定点</Text><Text type="secondary">仅测量</Text></div>}
              </article>;
            })}</WindowedChunks>
          </div>
              ) },
              { key: 'report', label: '数据上送', forceRender: true, children: (
          <ControlMappingsEditor mapping={mappings} fields={mappingFields} groupName={watchedGroup?.group_name ?? ''}
            title="上送点位" embedded showLocalTags={false}
            description="选择总有功测量、目标和偏差的外部发送目标。保存时只同步明确修改的映射，其他路由保留。" />
              ) },
            ]} />
          {/* 保留隐藏字段注册，确保映射观察和最终保存携带原有输出及精确换算参数。 */}
          {[
            { key: 'p_total_meas', label: '总有功测量' },
            { key: 'p_total_target', label: '总有功目标' },
            { key: 'p_total_error', label: '总有功偏差' },
          ].map((item) => (
            <React.Fragment key={item.key}>
              {['tag', 'unit'].map((field) => (
                <Form.Item key={field} name={['outputs', item.key, field]} hidden>
                  <Input type="hidden" />
                </Form.Item>
              ))}
              {[
                { key: 'scale_decimal', label: '缩放系数' },
                { key: 'offset_decimal', label: '偏移量' },
              ].map((field) => (
                <Form.Item
                  key={field.key}
                  name={['outputs', item.key, field.key]}
                  hidden
                  rules={[{ validator: async (_rule, value) => validateAgcDecimal(value, `${item.label}${field.label}`) }]}
                >
                  <Input type="hidden" />
                </Form.Item>
              ))}
            </React.Fragment>
          ))}

        </Form>
      </Modal>

      <Modal
        title={editingMemberIndex === null ? '添加成员' : '编辑成员'}
        open={memberEditorOpen && groupModalOpen}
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
        <AgcMemberEditor
          key={editingMemberIndex ?? 'new'}
          form={memberForm} allocationMode={allocationMode}
          group={mappings.paged ? { moduleName: AGC_MODULE_NAME, groupName: String(watchedGroup?.group_name ?? '').trim() } : undefined}
          options={memberPointOptions} endpoints={memberEndpoints}
          loading={mappings.loading} error={mappings.error} warning={mappings.warning}
          submitting={memberSubmitting || groupSubmitting}
          validateDecimal={validateAgcDecimal} onDirty={() => setMemberDirty(true)}
          onSelect={handleSelectMemberEndpoint} onRefresh={() => void mappings.refresh()}
        />
      </Modal>

    </div>
  );
};

export default AGC;
