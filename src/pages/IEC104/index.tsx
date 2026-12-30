import { selectPointRange } from './point-selection';
import WindowedChunks from '../../components/WindowedChunks';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Checkbox,
  Segmented,
  Col,
  Descriptions,
  Dropdown,
  Form,
  Input,
  InputNumber,
  message,
  Modal,
  Popover,
  Popconfirm,
  Radio,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  PlusOutlined,
  DeleteOutlined,
  EditOutlined,
  FileTextOutlined,
  LinkOutlined,
  DisconnectOutlined,
  ClockCircleOutlined,
  CopyOutlined,
  ClearOutlined,
  UploadOutlined,
  ThunderboltOutlined,
  FilterOutlined,
  ReloadOutlined,
  SearchOutlined,
  HolderOutlined,
} from '@ant-design/icons';
import type { MenuProps } from 'antd';
import type { ColumnsType, TableRef } from 'antd/es/table';
import { useSearchParams } from 'react-router-dom';
import RealtimeCell from '../../components/protocol/RealtimeCell';
import { checkPointTable, comparePointTags, pointKey, pointTag as decodePointTag } from '../../components/protocol/point-page';
import { isEmptyRow, pointRowKey, usePointWindow, useWindowColumns } from '../../components/protocol/point-window';
import Iec104PointTable from './PointTable';
import { EditableRouteSource, PointReportPreview, PointRouteSource, PointRouteState, type PreviewContext } from './PointRouteCells';
import { RouteDetails, RouteReview } from './PointRouteDialogs';
import PointRouteToolbar from './PointRouteToolbar';
import StationRouteMatcher from './StationRouteMatcher';
import { isRoutablePoint } from './point-routes';
import { filterDraftTargets, filterRoutePoint, type DraftFilter, type PointRouteFilter } from './route-workspace';
import { useRouteIndex } from './use-route-index';
import { useRouteEditor } from './use-route-editor';
import { pointTableWidth, useProtocolLayout } from '../../components/protocol/use-protocol-layout';
import type { PointPageQuery } from '../../adapters/types';
import { usePointSource, useCompleteAction } from '../../components/protocol/use-point-source';
import RemoteReadState from '../../components/RemoteReadState';
import ProtocolReadBoundary from '../../components/protocol/ProtocolReadBoundary';
import WindowSelect from '../../components/WindowSelect';
import { collectDataCenterPages, queryConnectionPage, queryPointPage } from '../../services/data-center-pages';
import { readDataCenterConnections } from '../../utils/data-center-reads';
import { usePointTableOwner, usePointTableRead, usePointTableState } from '../../components/protocol/point-table-owner';
import { useVisiblePointRows } from '../../components/protocol/visible-point-rows';
import Iec104ConnectionPicker, { Iec104ConnectionStatusDot } from './ConnectionPicker';
import BatchEditFields from './BatchEditFields';
import ManualSimulationEditor from './ManualSimulationEditor';
import SimulationPeriodicControl from './SimulationPeriodicControl';
import { api } from '../../adapters';
import { useProtocolLinks } from '../../components/protocol/use-protocol-links';
import { useConfigDraft } from '../../drafts/config-drafts';
import { useFormDraft } from '../../drafts/use-form-draft';
import { useAppMode } from '../../offline/app-mode-context';
import CapabilityGate from '../../offline/ui/CapabilityGate.tsx';
import ProtocolConnectionList from '../../components/protocol/ProtocolConnectionList';
import ResizableSplit from '../../components/layout/ResizableSplit';
import { PARAMETER_HELP } from '../../components/help/parameter-help';
import { usePointerReorder } from '../../components/interaction/use-pointer-reorder';
import { normalizeProtocolView, PROTOCOL_VIEW_QUERY_KEY } from '../../components/protocol/protocol-view';
import {
  renderProtocolRealtimePointValueCell,
  renderProtocolRealtimeQualityCell,
  renderProtocolRealtimeTimestampCell,
  renderProtocolRealtimeValueCell,
  type ProtocolRealtimeQueryMode,
  useProtocolRealtime,
} from '../../components/protocol/protocol-realtime';
import {
  buildDuplicateConnectionName,
  findNextAvailablePort,
  isNotFoundError,
} from '../../utils/connection-copy';
import { isValidIpv4Address } from '../../utils/network';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import {
  RuntimeRestartError,
  formatErrorText,
  runWithRuntimeRestart,
} from '../../utils/runtime-restart';
import { formatAutoRealtimeNumber, formatDecimalDisplay } from '../../utils/realtime-value';
import type {
  DcConnectionInfo,
  DcEndpoint,
  Iec104LinkConfig,
  Iec104LinkInfo,
  Iec104Point,
  Iec104SimulationSnapshot,
  Iec104SimulationGenerateOptions,
  Iec104SimulationBoolMode,
  Iec104ManualSimulationPoint,
} from '../../adapters';
import {
  ImportedPointRoutesError,
  buildImportedPointRoutes,
  getImportedPointRouteDirection,
  saveImportedPointsWithRoutes,
} from './import-routing';
import {
  IOA_CATEGORY_FILTER_OPTIONS,
  IOA_CATEGORY_FORM_OPTIONS,
  POINT_BUSINESS_TYPE_OPTIONS,
  MAX_IOA,
  getIoaCategoryByIoa,
  getIoaCategoryFilterByIoa,
  getIoaCategoryLabel,
  getIoaCategoryRange,
  getPointBusinessTypeByCategory,
  getPointBusinessTypeByIoa,
  getPointBusinessTypeLabel,
  matchesIoaCategoryFilter,
  type IoaCategoryFilterKey,
  type IoaCategoryKey,
} from './ioa-category';
import {
  generateBatchPoints,
  type BatchPointDraft,
} from './batch-point';
import {
  activeModeLabel,
  communicationModeActions,
  CommunicationModeReadbackError,
  IEC104_COMMUNICATION_MODES,
  communicationModeLabel,
  communicationModeLockReason,
  lastAutomaticSwitchLabel,
  modeCountsLabel,
  onlineModeLockReason,
  saveIec104LinkWithMode,
} from './communication-mode';
import CommunicationModeDialog, { type ModeRequest } from './CommunicationModeDialog';
import {
  POINT_TYPE_FLOAT, POINT_TYPE_LABELS, POINT_TYPE_SINGLE, canUseIec104Soe,
  planIec104BatchEdit, resolveIec104SoeEdit, type Iec104BatchEdit,
} from './batch-edit';
import {
  buildIec104SimulationUpdates,
  resolveIec104RuntimeDisplay,
  resolveIec104SlaveReportPreview,
} from './simulation-realtime';
import {
  COMMAND_EXECUTION_MODE_OPTIONS,
  DEFAULT_REMOTE_CONTROL_FIELDS,
  REMOTE_CONTROL_TYPE_OPTIONS,
  getCommandExecutionModeLabel,
  getRemoteControlTypeLabel,
  isRemoteControlBusinessType,
  normalizeRemoteControlFields,
} from './remote-control';
import {
  DEFAULT_IEC104_ENGINEERING_DECIMALS,
  createIec104EngineeringFieldPatch,
  createIec104EngineeringFields,
  getIec104DecimalTextError,
  normalizeIec104PointEngineeringFields,
  resolveIec104PointDecimalText,
  toDecimalInputText,
} from './decimal-input';
import SoeHistoryPanel from './SoeHistoryPanel';
import FrameMonitorPanel from './FrameMonitorPanel';
import {
  DEFAULT_IEC104_FIXED_VALUE_FIELDS,
  canUseIec104FixedValue,
  getIec104FixedValueError,
  normalizeIec104FixedValueFields,
} from './fixed-value';
import './point-workspace.css';
import './point-column-resize.css';

const { Text } = Typography;

// ── Constants ──

const ROLE_LABELS: Record<number, string> = {
  0: '未指定',
  1: '服务端',
  2: '客户端',
};

const ROLE_SERVER = 1;
const ROLE_CLIENT = 2;
const STATION_ROLE_MASTER = 1;
const STATION_ROLE_SLAVE = 2;
const IEC104_MODULE_NAME = 'IEC104';
const DEFAULT_SERVER_LOCAL_IP = '0.0.0.0';
const DEFAULT_IEC104_PORT = 2404;
const IEC104_STANDARD_ASDU_BYTES = 249;
const IP_ADDRESS_ERROR_MESSAGE = '请输入合法的 IPv4 地址';

const STATE_MAP: Record<number, { label: string; color: string }> = {
  0: { label: '未知', color: 'default' },
  1: { label: '已停止', color: 'default' },
  2: { label: '运行中', color: 'success' },
  3: { label: '待删除', color: 'warning' },
};

const LIST_STATE_COLOR_MAP: Record<number, string> = {
  0: '#8c8c8c',
  1: '#8c8c8c',
  2: '#4caf50',
  3: '#ff9800',
};

const CONNECTION_STATE_COLOR_MAP: Record<number, string> = {
  3: '#4caf50',
  2: '#faad14',
  1: '#f5222d',
  0: '#8c8c8c',
};

const CONNECTION_STATE_LABEL_MAP: Record<number, string> = {
  3: 'TCP 已连接',
  2: 'TCP 连接中',
  1: 'TCP 已断开',
  0: 'TCP 状态未知',
};

const getConnectionStateColor = (link: Iec104LinkInfo) =>
  CONNECTION_STATE_COLOR_MAP[link.state === 1 ? 0 : link.connection_state] ?? CONNECTION_STATE_COLOR_MAP[0];

const getConnectionStateLabel = (link: Iec104LinkInfo) => link.state === 1
  ? '链路已停止，TCP 未连接'
  : CONNECTION_STATE_LABEL_MAP[link.connection_state] ?? CONNECTION_STATE_LABEL_MAP[0];


const DEFAULT_POINT_FORM_VALUES = DEFAULT_IEC104_ENGINEERING_DECIMALS;
const DEFAULT_POINT_ENGINEERING_FIELDS = createIec104EngineeringFields(DEFAULT_POINT_FORM_VALUES);

const validateEngineeringDecimal = (
  label: string,
) => async (_rule: unknown, value: unknown): Promise<void> => {
  const text = toDecimalInputText(value);
  const error = getIec104DecimalTextError(text, label);
  if (error) throw new Error(error);
};

const normalizeIpInput = (value: unknown): unknown =>
  typeof value === 'string' ? value.trim() : value;

const validateOptionalIpv4 = (_rule: unknown, value: unknown): Promise<void> => {
  if (typeof value !== 'string' || value.trim() === '') {
    return Promise.resolve();
  }

  if (isValidIpv4Address(value)) {
    return Promise.resolve();
  }

  return Promise.reject(new Error(IP_ADDRESS_ERROR_MESSAGE));
};

type DataBusConnectionOption = {
  value: string;
  label: string;
  connId: number;
  connName: string;
};

type DataBusEndpointOption = {
  value: string;
  label: string;
  connId: number;
  moduleName: string;
  connName: string;
  tag: string;
};

type PointDeleteMode = 'all' | 'selected';

type ImportedPointDraft = Iec104Point & {
  key: string;
  sourceValue: string;
  sourceLabel: string;
  sourceEndpoint: DcEndpoint;
  ioa_category: IoaCategoryKey;
};

type IoaAdjustmentStrategy = 'offset' | 'sequence' | 'manual';

const POINT_DRAFT_DRAG_PREFIX = 'mskdsp-iec104-point:';

const setPointDraftDragData = (event: React.DragEvent<HTMLElement>, key: string): void => {
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', `${POINT_DRAFT_DRAG_PREFIX}${key}`);
};

const getPointDraftDragKey = (event: React.DragEvent<HTMLElement>, fallback: string | null): string | null => {
  const value = event.dataTransfer.getData('text/plain');
  return value.startsWith(POINT_DRAFT_DRAG_PREFIX)
    ? value.slice(POINT_DRAFT_DRAG_PREFIX.length)
    : fallback;
};

type IoaAdjustmentDraft = {
  key: string;
  tag: string;
  pointType: number;
  originalIoa: number;
  ioa: number;
};

type BatchPointConfigDraft = {
  text: string;
  category: IoaCategoryKey;
  start: number;
  step: number;
  type: number;
  scale: string;
  offset: string;
  deadband: string;
  remoteControlType: number;
  commandExecutionMode: number;
};

type IoaConfigDraft = {
  rows: IoaAdjustmentDraft[];
  strategy: IoaAdjustmentStrategy;
  start: number;
  step: number;
  offset: number;
  skipOccupied: boolean;
};

type BatchEditConfigDraft = Iec104BatchEdit & {
  targets: Iec104Point[];
  slaveStation: boolean;
};

const getIec104DraftKey = (form: string, conn: string | null) => JSON.stringify([form, conn]);

const buildDataBusConnectionOptions = (connections: DcConnectionInfo[]): DataBusConnectionOption[] =>
  connections
    .map((connection) => ({
      value: String(connection.conn_id),
      label: `${connection.module_name}/${connection.conn_name}`,
      connId: connection.conn_id,
      connName: connection.conn_name,
    }))
    .sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));

const readImportConnections = (offset: number, limit: number, search: string) =>
  queryConnectionPage({ offset, limit, search });

const normalizeImportedTagPart = (value: string) =>
  value
    .trim()
    .replace(/[\\/:]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

const buildImportedPointBaseTag = (sourcePoint: DataBusEndpointOption) => {
  const parts = [sourcePoint.moduleName, sourcePoint.connName, sourcePoint.tag]
    .map(normalizeImportedTagPart)
    .filter(Boolean);

  return parts.join('_') || sourcePoint.tag.trim();
};

const buildUniqueImportedPointTag = (sourcePoint: DataBusEndpointOption, usedTags: Set<string>) => {
  const baseTag = buildImportedPointBaseTag(sourcePoint) || `imported_${sourcePoint.connId}`;
  let candidate = baseTag;
  let suffix = 2;

  while (usedTags.has(candidate)) {
    candidate = `${baseTag}_${suffix}`;
    suffix += 1;
  }

  usedTags.add(candidate);
  return candidate;
};

const getNextAvailableIoa = (usedIoas: Set<number>) => {
  const maxUsed = usedIoas.size > 0 ? Math.max(...usedIoas) : 0;
  if (maxUsed < MAX_IOA) {
    return maxUsed + 1;
  }

  for (let candidate = 1; candidate <= MAX_IOA; candidate += 1) {
    if (!usedIoas.has(candidate)) {
      return candidate;
    }
  }

  return MAX_IOA;
};

const allocateSequentialIoas = ({
  count,
  occupiedIoas,
  start,
  step,
  skipOccupied,
}: {
  count: number;
  occupiedIoas: Set<number>;
  start: number;
  step: number;
  skipOccupied: boolean;
}) => {
  const result: number[] = [];
  const reserved = new Set(occupiedIoas);
  const normalizedStart = Math.max(1, Math.min(MAX_IOA, Math.trunc(start)));
  const normalizedStep = Math.max(1, Math.trunc(step));
  let candidate = normalizedStart;

  for (let index = 0; index < count; index += 1) {
    if (skipOccupied) {
      while (candidate <= MAX_IOA && reserved.has(candidate)) {
        candidate += normalizedStep;
      }
    }

    result.push(candidate);
    reserved.add(candidate);
    candidate += normalizedStep;
  }

  return result;
};

const getDefaultImportedPointType = (points: Iec104Point[]) => points[points.length - 1]?.point_type ?? 1;

const getNextAvailableIoaInRange = (usedIoas: Set<number>, start: number, end: number) => {
  const usedIoasInRange = Array.from(usedIoas).filter((candidate) => candidate >= start && candidate <= end);
  const maxUsed = usedIoasInRange.length > 0 ? Math.max(...usedIoasInRange) : start - 1;
  const sequentialCandidate = maxUsed + 1;

  if (sequentialCandidate <= end && !usedIoas.has(sequentialCandidate)) {
    return sequentialCandidate;
  }

  for (let candidate = start; candidate <= end; candidate += 1) {
    if (!usedIoas.has(candidate)) {
      return candidate;
    }
  }

  return end;
};

const getSuggestedIoaByCategory = (
  usedIoas: Set<number>,
  category: IoaCategoryKey,
  fallbackIoa?: number,
) => {
  const range = getIoaCategoryRange(category);
  if (!range) {
    if (typeof fallbackIoa === 'number') {
      return Math.min(fallbackIoa, MAX_IOA);
    }
    return getNextAvailableIoa(usedIoas);
  }

  return getNextAvailableIoaInRange(usedIoas, range.start, range.end);
};

const resolveIoaCategoryChange = ({
  usedIoas,
  currentIoa,
  currentCategory,
  nextCategory,
}: {
  usedIoas: Set<number>;
  currentIoa?: number;
  currentCategory?: IoaCategoryKey;
  nextCategory: IoaCategoryKey;
}) => {
  const hasAvailableCurrentIoa = typeof currentIoa === 'number' && !usedIoas.has(currentIoa);
  const fallbackIoa = hasAvailableCurrentIoa ? currentIoa : getNextAvailableIoa(usedIoas);
  const keepCurrentIoa = currentCategory === nextCategory && hasAvailableCurrentIoa;

  return {
    ioa_category: nextCategory,
    ioa: keepCurrentIoa ? currentIoa : getSuggestedIoaByCategory(usedIoas, nextCategory, fallbackIoa),
  };
};

const getCreatePointInitialValues = (points: Iec104Point[]) => {
  const ioa = getNextAvailableIoa(new Set(points.map((point) => point.ioa)));
  return {
    ...DEFAULT_POINT_FORM_VALUES,
    ...DEFAULT_REMOTE_CONTROL_FIELDS,
    ...DEFAULT_IEC104_FIXED_VALUE_FIELDS,
    soe_enabled: false,
    ioa_category: 'custom' as IoaCategoryKey,
    ioa,
    point_type: points[points.length - 1]?.point_type ?? 1,
    business_type: getPointBusinessTypeByIoa(ioa),
  };
};

const formatIoaHex = (ioa: number): string =>
  `0x${ioa.toString(16).toUpperCase().padStart(6, '0')}`;

const formatIoaDual = (ioa: number): string => `${ioa} (${formatIoaHex(ioa)})`;

const formatIoaInputValue = (value: number | string | null | undefined, inputHex: boolean): string => {
  const numericValue = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numericValue)) {
    return '';
  }
  const integer = Math.trunc(numericValue);
  if (!inputHex) {
    return String(integer);
  }
  const sign = integer < 0 ? '-' : '';
  return `${sign}0x${Math.abs(integer).toString(16).toUpperCase()}`;
};

const parseIoaInputValue = (value: string | undefined, inputHex: boolean): number | null => {
  const text = value?.trim() ?? '';
  if (!text) {
    return null;
  }

  const explicitHex = /^[-+]?0x[0-9a-f]+$/i.test(text) || /^[-+]?[0-9a-f]+h$/i.test(text);
  const explicitDecimal = /^[-+]?0d\d+$/i.test(text);
  const normalized = explicitHex
    ? text.replace(/^([+-]?)0x/i, '$1').replace(/h$/i, '')
    : explicitDecimal
      ? text.replace(/^([+-]?)0d/i, '$1')
      : text;
  const radix = explicitHex || (!explicitDecimal && inputHex) ? 16 : 10;
  const pattern = radix === 16 ? /^[+-]?[0-9a-f]+$/i : /^[+-]?\d+$/;
  if (!pattern.test(normalized)) {
    return null;
  }

  const parsed = Number.parseInt(normalized, radix);
  return Number.isFinite(parsed) ? parsed : null;
};

type IoaInputProps = {
  value?: number | null;
  inputHex: boolean;
  onChange?: (value: number | null) => void;
  disabled?: boolean;
  status?: 'error' | 'warning';
  size?: 'small' | 'middle' | 'large';
  style?: React.CSSProperties;
  min?: number;
  max?: number;
  precision?: number;
};

const IoaInput: React.FC<IoaInputProps> = ({
  value,
  inputHex,
  onChange,
  disabled,
  status,
  size,
  style,
  min,
  max,
  precision,
}) => {
  return (
    <InputNumber
      value={value}
      size={size}
      status={status}
      disabled={disabled}
      style={style}
      min={min}
      max={max}
      precision={precision}
      formatter={(nextValue, info) => info.userTyping
        ? info.input
        : formatIoaInputValue(nextValue as number | string | undefined, inputHex)}
      parser={(text) => parseIoaInputValue(text, inputHex) ?? Number.NaN}
      onChange={onChange}
    />
  );
};

const formatEndpoint = (ep: { ip: string; port: number } | null): string =>
  ep ? `${ep.ip}:${ep.port}` : '-';

const getEndpointLabel = ({ config }: Iec104LinkInfo) =>
  config ? formatEndpoint(config.role === ROLE_SERVER ? config.local : config.remote) : '-';

const getRoleLabel = ({ config }: Iec104LinkInfo) => {
  if (!config) return '-';
  const role = ROLE_LABELS[config.role] ?? '未知角色';
  if (config.station_role === STATION_ROLE_MASTER) return `控制站 · ${role}`;
  if (config.station_role === STATION_ROLE_SLAVE) return `被控站 · ${role}`;
  return role;
};

const formatAllowedClientIp = (ep: { ip: string; port: number } | null): string => {
  const ip = ep?.ip.trim();
  return !ip || ip === '0.0.0.0' || ip === '::' ? '任意来源' : ip;
};

const formatApci = (apci: { k: number; w: number; t0: number; t1: number; t2: number; t3: number } | null): string =>
  apci ? `k:${apci.k}, w:${apci.w}, t0:${apci.t0}, t1:${apci.t1}, t2:${apci.t2}, t3:${apci.t3}` : '-';

const isMasterStationConfig = (config: Iec104LinkConfig | null | undefined): boolean =>
  Boolean(
    config && (
      config.station_role === STATION_ROLE_MASTER
      || (config.station_role === 0 && config.role === ROLE_CLIENT)
    ),
  );

const isSlaveStationConfig = (config: Pick<Iec104LinkConfig, 'role' | 'station_role'> | null | undefined): boolean =>
  Boolean(
    config && (
      config.station_role === STATION_ROLE_SLAVE
      || (config.station_role === 0 && config.role === ROLE_SERVER)
    ),
  );

const isSimulationSupported = (config: Iec104LinkConfig | null | undefined): boolean =>
  Boolean(config && (
    config.station_role === STATION_ROLE_SLAVE
    || (config.station_role === 0 && config.role === ROLE_SERVER)
  ));

// ── Component ──

const readLinkChanges = (cursor: string) => api.iec104ListLinkChanges(cursor);

const getPointTable = (connName: string, page?: PointPageQuery) => api.iec104GetPointTable(connName, page);
const normalizePoint = (point: Iec104Point) => normalizeIec104PointEngineeringFields(
  normalizeIec104FixedValueFields(normalizeRemoteControlFields(point)),
);

const iec104RowKey = (point: Iec104Point) => pointRowKey(point, row => row.tag);

const IEC104: React.FC = () => {
  const { can, switching, desktopRuntime } = useAppMode();
  const online = can('runtime.read');
  const [selectedConn, setSelectedConn] = useState<string | null>(null);
  const [connectionPickerOpen, setConnectionPickerOpen] = useState(false);
  const [connectionDetailsOpen, setConnectionDetailsOpen] = useState(false);
  const connectionDetailsRef = useRef<HTMLButtonElement>(null);
  const modeActionsRef = useRef<HTMLDivElement>(null);
  const modeFocusRef = useRef<0 | 1 | null>(null);
  const [simulationLoading, setSimulationLoading] = useState(false);
  const [manualSimulationConn, setManualSimulationConn] = useState<string | null>(null);
  const [simulationMode, setSimulationMode] = useState<Iec104SimulationGenerateOptions['mode']>('random');
  const [simulationBoolMode, setSimulationBoolMode] = useState<Iec104SimulationBoolMode>('random');
  const [pointTypeFilter, setPointTypeFilter] = useState<number>();
  const [ioaCategoryFilter, setIoaCategoryFilter] = useState<IoaCategoryFilterKey>();
  const [pointSearch, setPointSearch] = useState('');
  const [pointSort, setPointSort] = useState<'ascend' | 'descend' | undefined>('ascend');
  const [pointTableView, setPointTableView] = useState<'config' | 'runtime'>('config');
  const { measure: measureWorkspace, leading, compact, trailing } = useProtocolLayout();
  const importLayout = useProtocolLayout();
  const [ioaInputHex, setIoaInputHex] = useState(false);
  const [selectedPointTags, setSelectedPointTags] = useState<string[]>([]);
  const [ioaAdjustModalOpen, setIoaAdjustModalOpen] = useState(false);
  const [batchEditModalOpen, setBatchEditModalOpen] = useState(false);
  const [batchEditValues, setBatchEditValues] = useState<Iec104BatchEdit>({});
  const [batchPointModalOpen, setBatchPointModalOpen] = useState(false);
  const [batchPointText, setBatchPointText] = useState('');
  const [batchPointCategory, setBatchPointCategory] = useState<IoaCategoryKey>('custom');
  const [batchPointStartIoa, setBatchPointStartIoa] = useState(1);
  const [batchPointStep, setBatchPointStep] = useState(1);
  const [batchPointType, setBatchPointType] = useState(POINT_TYPE_FLOAT);
  const [batchPointScale, setBatchPointScale] = useState(DEFAULT_POINT_FORM_VALUES.scale);
  const [batchPointOffset, setBatchPointOffset] = useState(DEFAULT_POINT_FORM_VALUES.offset);
  const [batchPointDeadband, setBatchPointDeadband] = useState(DEFAULT_POINT_FORM_VALUES.deadband);
  const [batchRemoteControlType, setBatchRemoteControlType] = useState<number>(DEFAULT_REMOTE_CONTROL_FIELDS.remote_control_type);
  const [batchCommandExecutionMode, setBatchCommandExecutionMode] = useState<number>(DEFAULT_REMOTE_CONTROL_FIELDS.command_execution_mode);
  const [ioaAdjustDrafts, setIoaAdjustDrafts] = useState<IoaAdjustmentDraft[]>([]);
  const [ioaAdjustStrategy, setIoaAdjustStrategy] = useState<IoaAdjustmentStrategy>('offset');
  const [ioaAdjustStart, setIoaAdjustStart] = useState(1);
  const [ioaAdjustStep, setIoaAdjustStep] = useState(1);
  const [ioaAdjustOffset, setIoaAdjustOffset] = useState(0);
  const [ioaAdjustSkipOccupied, setIoaAdjustSkipOccupied] = useState(true);
  const [ioaAdjustDragKey, setIoaAdjustDragKey] = useState<string | null>(null);
  const batchPointDraft = useConfigDraft<BatchPointConfigDraft>('/protocol/iec104');
  const ioaDraft = useConfigDraft<IoaConfigDraft>('/protocol/iec104');
  const batchEditDraft = useConfigDraft<BatchEditConfigDraft>('/protocol/iec104');
  const batchPointDraftKey = getIec104DraftKey('批量添加点位', selectedConn);
  const ioaDraftKey = getIec104DraftKey('批量调整 IOA', selectedConn);
  const batchEditDraftKey = getIec104DraftKey('批量编辑点位', selectedConn);
  const [batchPointDraftSession, setBatchPointDraftSession] = useState<{ key: string; base: string } | null>(null);
  const [ioaDraftSession, setIoaDraftSession] = useState<{ key: string; base: string } | null>(null);
  const [batchEditDraftSession, setBatchEditDraftSession] = useState<{ key: string; targets: Iec104Point[]; slaveStation: boolean } | null>(null);
  const batchPointConfigDraft = batchPointDraft.read(batchPointDraftKey);
  const ioaConfigDraft = ioaDraft.read(ioaDraftKey);
  const batchEditConfigDraft = batchEditDraft.read(batchEditDraftKey);
  const batchEditHasDraft = Object.values(batchEditValues).some((value) => value !== undefined);
  const batchPointSnapshot: BatchPointConfigDraft = {
    text: batchPointText,
    category: batchPointCategory,
    start: batchPointStartIoa,
    step: batchPointStep,
    type: batchPointType,
    scale: batchPointScale,
    offset: batchPointOffset,
    deadband: batchPointDeadband,
    remoteControlType: batchRemoteControlType,
    commandExecutionMode: batchCommandExecutionMode,
  };
  const ioaSnapshot: IoaConfigDraft = {
    rows: ioaAdjustDrafts,
    strategy: ioaAdjustStrategy,
    start: ioaAdjustStart,
    step: ioaAdjustStep,
    offset: ioaAdjustOffset,
    skipOccupied: ioaAdjustSkipOccupied,
  };
  const batchPointHasChanges = Boolean(batchPointModalOpen && batchPointDraftSession?.key === batchPointDraftKey
    && JSON.stringify(batchPointSnapshot) !== batchPointDraftSession.base);
  const ioaHasChanges = Boolean(ioaAdjustModalOpen && ioaDraftSession?.key === ioaDraftKey
    && JSON.stringify(ioaSnapshot) !== ioaDraftSession.base);
  useLayoutEffect(() => {
    if (batchPointModalOpen && batchPointDraftSession?.key === batchPointDraftKey) {
      if (batchPointHasChanges && JSON.stringify(batchPointDraft.read(batchPointDraftKey)) !== JSON.stringify(batchPointSnapshot)) batchPointDraft.write(batchPointDraftKey, batchPointSnapshot);
      if (!batchPointHasChanges) batchPointDraft.clear(batchPointDraftKey);
    }
    if (ioaAdjustModalOpen && ioaDraftSession?.key === ioaDraftKey) {
      if (ioaHasChanges && JSON.stringify(ioaDraft.read(ioaDraftKey)) !== JSON.stringify(ioaSnapshot)) ioaDraft.write(ioaDraftKey, ioaSnapshot);
      if (!ioaHasChanges) ioaDraft.clear(ioaDraftKey);
    }
    if (batchEditModalOpen && batchEditDraftSession?.key === batchEditDraftKey) {
      if (batchEditHasDraft) {
        const next: BatchEditConfigDraft = {
          targets: batchEditDraftSession.targets,
          slaveStation: batchEditDraftSession.slaveStation,
          ...batchEditValues,
        };
        if (JSON.stringify(batchEditDraft.read(batchEditDraftKey)) !== JSON.stringify(next)) batchEditDraft.write(batchEditDraftKey, next);
      } else batchEditDraft.clear(batchEditDraftKey);
    }
  });
  const [filterExpanded, setFilterExpanded] = useState(false);
  const [linkSubmitting, setLinkSubmitting] = useState(false);
  const [pointSubmitting, setPointSubmitting] = useState(false);
  const [routeSubmitting, setRouteSubmitting] = useState(false);
  const [importSubmitting, setImportSubmitting] = useState(false);
  const [runtimeAction, setRuntimeAction] = useState<'start' | 'stop' | 'mode' | null>(null);
  const [linkMutation, setLinkMutation] = useState<'copy' | 'delete' | null>(null);
  const writing = linkSubmitting || pointSubmitting || routeSubmitting || importSubmitting || runtimeAction !== null || linkMutation !== null;
  const { links, loading, linksReady, refreshLinks, refreshError, lastRefreshAt, linkGeneration, markPointTableFailure } = useProtocolLinks(
    readLinkChanges, 3000, setSelectedConn, writing, true,
  );
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [editingLinkInfo, setEditingLinkInfo] = useState<Iec104LinkInfo | null>(null);
  const editingLink = editingLinkInfo?.config ?? null;
  const [editingPointIndex, setEditingPointIndex] = useState<number | null>(null);
  const [importSourceConnId, setImportSourceConnId] = useState<string>();
  const [selectedImportEndpointValues, setSelectedImportEndpointValues] = useState<string[]>([]);
  const [importPointDrafts, setImportPointDrafts] = useState<ImportedPointDraft[]>([]);
  const [importBatchType, setImportBatchType] = useState<number>();
  const [importBatchCategory, setImportBatchCategory] = useState<IoaCategoryKey>();
  const [importBatchRemoteControlType, setImportBatchRemoteControlType] = useState<number>();
  const [importBatchCommandExecutionMode, setImportBatchCommandExecutionMode] = useState<number>();
  const [importAllocationStart, setImportAllocationStart] = useState(1);
  const [importAllocationStep, setImportAllocationStep] = useState(1);
  const [importAllocationSkipOccupied, setImportAllocationSkipOccupied] = useState(true);
  const [importDragKey, setImportDragKey] = useState<string | null>(null);
  const [messageApi, contextHolder] = message.useMessage();
  const [searchParams] = useSearchParams();
  const pointLoadRequestRef = useRef(0);
  const simulationOperationRef = useRef(false);
  const linkAdvancedSettingsRef = useRef<HTMLDetailsElement>(null);

  const [linkForm] = Form.useForm();
  const [pointForm] = Form.useForm();
  const linkFormDraft = useFormDraft('/protocol/iec104', linkForm);
  const pointFormDraft = useFormDraft('/protocol/iec104', pointForm);
  const linkRole = Form.useWatch('role', linkForm);
  const linkStationRole = Form.useWatch('station_role', linkForm);
  const isLinkFormSlaveStation = isSlaveStationConfig({ role: linkRole, station_role: linkStationRole });
  const linkUsesStandardLimit = Form.useWatch('point_use_standard_limit', linkForm) ?? true;
  const pointIoaCategory = Form.useWatch('ioa_category', pointForm) as IoaCategoryKey | undefined;
  const pointType = Form.useWatch('point_type', pointForm);
  const pointBusinessType = Form.useWatch('business_type', pointForm);
  const pointFixedValueEnabled = Form.useWatch('fixed_value_enabled', pointForm) === true;
  const pointTag = Form.useWatch('tag', pointForm);
  const pointIoa = Form.useWatch('ioa', pointForm);

  // ── Derived ──

  const selectedLink = links.find(
    (l) => l.config?.conn_name === selectedConn,
  ) ?? null;
  const editingTargetChanged = editingLinkInfo !== null && (
    selectedLink?.conn_id !== editingLinkInfo.conn_id || selectedConn !== editingLink?.conn_name
    || (online && selectedLink?.runtime_generation !== editingLinkInfo.runtime_generation)
  );
  const modeLockReason = editingLink && communicationModeLockReason(
    linksReady && !editingTargetChanged ? selectedLink : null, online,
  );
  const pointTableOwner = usePointTableOwner(selectedConn, selectedLink?.conn_id, linkGeneration, pointLoadRequestRef);
  const [modeRequest, setModeRequest] = usePointTableState<ModeRequest | null>(pointTableOwner, null);
  // 轮询可能自动选择其他连接，旧连接上的删除确认不能随新点表重新打开。
  const [pointDeleteConfirmMode, setPointDeleteConfirmMode] = usePointTableState<PointDeleteMode | null>(pointTableOwner, null);
  const [pointModalOpen, setPointModalOpen] = usePointTableState(pointTableOwner, false);
  const [points, setPoints] = usePointTableState<Iec104Point[]>(pointTableOwner, []);
  const [importPointModalOpen, setImportPointModalOpen] = usePointTableState(pointTableOwner, false);
  const [importPaged, setImportPaged] = usePointTableState(pointTableOwner, false);
  const [dataBusConnectionOptions, setDataBusConnectionOptions] = usePointTableState<DataBusConnectionOption[]>(pointTableOwner, []);
  const [dataBusEndpointOptions, setDataBusEndpointOptions] = usePointTableState<DataBusEndpointOption[]>(pointTableOwner, []);
  const [dataBusEndpointLoading, setDataBusEndpointLoading] = usePointTableState(pointTableOwner, false);
  const [dataBusEndpointError, setDataBusEndpointError] = usePointTableState<string | null>(pointTableOwner, null);
  const endpointRequest = useRef<{ owner: typeof pointTableOwner } | null>(null);
  const selectedSlaveStation = isSlaveStationConfig(selectedLink?.config);
  const [simulationModalOpen, setSimulationModalOpen] = usePointTableState(pointTableOwner, false);
  const [simulationSnapshot, setSimulationSnapshot] = usePointTableState<
    (Iec104SimulationSnapshot & { checkedTags?: ReadonlySet<string> }) | null
  >(pointTableOwner, null);
  const [snapshotError, setSnapshotError] = usePointTableState<string | null>(pointTableOwner, null);
  const [snapshotLoading, setSnapshotLoading] = usePointTableState(pointTableOwner, false);
  const snapshotRequest = useRef(0);
  const snapshotQueue = useRef<Promise<void> | null>(null);
  const completeSimulation = useRef<typeof pointTableOwner>(null);
  const readSimulation = useCallback((connName: string, tags?: string[]) => {
    if (!selectedSlaveStation || !pointTableOwner?.isCurrent() || (tags && !tags.length)) return;
    if (tags && completeSimulation.current === pointTableOwner) return;
    const sequence = ++snapshotRequest.current;
    const current = () => pointTableOwner.isCurrent() && sequence === snapshotRequest.current;
    setSnapshotLoading(true);
    const previous = snapshotQueue.current;
    snapshotQueue.current = (async () => {
      await previous;
      if (!current()) return;
      try {
        const snapshot = await api.iec104GetSimulationSnapshot(connName, tags);
        if (!current()) return;
        if (snapshot.conn_name !== connName) throw new Error('下位机返回的模拟值连接不匹配');
        if (!tags || snapshot.total === undefined) {
          completeSimulation.current = pointTableOwner;
          setSimulationSnapshot(snapshot);
        } else {
          // 滚动时保留重叠行，新进入窗口的行等模拟状态确认后再预览目的端值。
          setSimulationSnapshot({ ...snapshot, checkedTags: new Set(tags) });
        }
        setSnapshotError(null);
      } catch (error) {
        if (current()) setSnapshotError(formatErrorText(error) || '模拟值读取失败');
      } finally {
        if (current()) setSnapshotLoading(false);
      }
    })();
  }, [pointTableOwner, selectedSlaveStation, setSimulationSnapshot, setSnapshotLoading, setSnapshotError]);
  const replacePoints = useCallback((rows: Iec104Point[]) => {
    if (!pointTableOwner?.isCurrent()) return;
    // 换表后模拟值可能被移除或重建。迟到的旧快照也不能再被这一版点表采用。
    snapshotRequest.current++;
    completeSimulation.current = null;
    setSimulationSnapshot(null);
    setSnapshotError(null);
    setSnapshotLoading(false);
    setPoints(rows);
  }, [pointTableOwner, setPoints, setSimulationSnapshot, setSnapshotError, setSnapshotLoading]);
  const currentView = normalizeProtocolView(searchParams.get(PROTOCOL_VIEW_QUERY_KEY), true);
  const pointSource = usePointSource({
    canAct: currentView === 'config' && linksReady && !writing,
    owner: pointTableOwner, request: pointLoadRequestRef, get: getPointTable,
    normalize: normalizePoint, setPoints: replacePoints,
    defaultSort: 'ascend',
  });
  const { readPoints, writeGuard } = pointSource;
  const pointCount = pointSource.page?.point_count ?? points.length;
  const { loadPoints, pointsLoading, pointTableRead } = usePointTableRead(
    pointTableOwner, pointLoadRequestRef, markPointTableFailure, readPoints, '加载 IEC104 点表失败',
  );
  const activePointTableRead = pointTableRead?.connName === selectedConn ? pointTableRead : null;
  const pointTableReady = activePointTableRead !== null && activePointTableRead.error === null;
  const pointTableError = activePointTableRead?.error;
  const pointWriteBlocked = !linksReady || !pointTableReady || pointSource.preparing;
  const importReadBlocked = pointWriteBlocked || dataBusEndpointLoading || !!dataBusEndpointError;
  const simulationReadBlocked = pointWriteBlocked || snapshotLoading || !!snapshotError;
  const soeReplayEnabled = selectedLink?.config?.soe_replay_enabled === true;
  const soeEditDisabledReason = soeReplayEnabled ? undefined
    : '如需编辑，请在连接的「高级设置」中开启「重连补传未确认 SOE」。已开启 SOE 的点仍会实时上报变位。';
  const savedPointSoeEnabled = editingPointIndex === null ? false : points[editingPointIndex]?.soe_enabled;
  const pointFixedValueAvailable = canUseIec104FixedValue({
    ioa: pointIoa, point_type: pointType, business_type: pointBusinessType,
  }, selectedSlaveStation);
  const pointSoeAvailable = canUseIec104Soe({
    ioa: pointIoa, point_type: pointType, business_type: pointBusinessType,
  }, selectedSlaveStation);
  const showLocalEndpointFields = linkRole !== ROLE_CLIENT;
  const showRemotePortField = linkRole !== ROLE_SERVER;
  const localEndpointIpSpan = 9;
  const localEndpointPortSpan = linkRole === ROLE_SERVER ? 5 : 3;
  const remoteEndpointIpSpan = linkRole === ROLE_SERVER ? 10 : linkRole === ROLE_CLIENT ? 18 : 9;
  const remoteEndpointPortSpan = linkRole === ROLE_CLIENT ? 6 : 3;
  const realtimeQueryMode: ProtocolRealtimeQueryMode = isSlaveStationConfig(selectedLink?.config)
    ? 'destination'
    : 'source';
  const offline = !can('realtime');
  const realtimeEnabled = !offline && linksReady && !switching;
  const realtimeConnId = currentView === 'config' && realtimeEnabled && (pointTableView === 'runtime' || selectedSlaveStation)
    ? selectedLink?.conn_id ?? null
    : null;
  const { observeTag, setRealtimeOrder, realtimeTags, realtimeSession } = useVisiblePointRows(
    pointTableReady && !writing && realtimeConnId !== null ? pointTableOwner : null,
  );
  const {
    realtimeByTag,
    cells: realtimeCells,
    loading: realtimeLoading,
    error: realtimeError,
    retry: retryRealtime,
  } = useProtocolRealtime(
    realtimeConnId,
    realtimeTags,
    realtimeQueryMode,
    realtimeSession,
    true,
  );
  useEffect(() => {
    if (selectedConn) {
      console.info('IEC104 点表实时查询状态已切换', {
        connName: selectedConn,
        enabled: realtimeConnId !== null,
      });
    }
  }, [selectedConn, realtimeConnId]);
  // 已模拟的点无需查询 DataCenter，但仍要跟踪其可见范围。
  const simulationRows = useVisiblePointRows(
    selectedSlaveStation && pointTableReady && !writing && realtimeConnId !== null && !simulationModalOpen
      ? pointTableOwner : null,
  );
  const { observeTag: observeSimulation, setRealtimeOrder: setSimulationOrder, realtimeTags: simulationTags } = simulationRows;
  useLayoutEffect(() => {
    if (!selectedConn || !selectedSlaveStation || !pointTableReady || writing) return;
    if (simulationModalOpen) readSimulation(selectedConn);
    else if (realtimeConnId !== null) readSimulation(selectedConn, simulationTags);
  }, [selectedConn, selectedSlaveStation, pointTableReady, writing, simulationModalOpen, readSimulation,
    realtimeConnId, simulationTags, points]);
  const activeSimulationSnapshot = selectedSlaveStation && simulationSnapshot?.conn_name === selectedConn
    ? simulationSnapshot
    : null;
  const simulationUpdatesByTag = useMemo(
    () => buildIec104SimulationUpdates(activeSimulationSnapshot),
    [activeSimulationSnapshot],
  );
  useEffect(() => {
    if (!selectedConn || simulationUpdatesByTag.size === 0) {
      return;
    }
    console.info('IEC104 点表已加载模拟数据', {
      connName: selectedConn,
      pointCount: simulationUpdatesByTag.size,
    });
  }, [selectedConn, simulationUpdatesByTag]);
  const routeView = currentView === 'config' && pointTableView === 'config' && selectedSlaveStation;
  // 离开配置视图或重读点表后重新建立编辑归属。暂存配对只能从完整点表恢复，不能套到新读的第一页。
  const routeOwner = useMemo(() => routeView && pointTableReady && pointTableOwner
    ? { ...pointTableOwner, runtimeGeneration: selectedLink?.runtime_generation } : null,
  [routeView, pointTableReady, pointTableOwner, selectedLink?.runtime_generation]);
  const routeReader = linksReady && !switching && can('config.read') ? routeOwner : null;
  const [routeFilter, setRouteFilter] = usePointTableState<PointRouteFilter | undefined>(pointTableOwner, undefined);
  const activeRouteFilter = routeView && pointSource.complete ? routeFilter : undefined;
  const filterRoutes = useCompleteAction(pointSource.run, (filter: PointRouteFilter) => setRouteFilter(filter));
  const fullRoutes = useRouteIndex(pointSource.complete ? routeReader : null, points, false,
    activeRouteFilter === 'missing' && realtimeEnabled);
  const routeWritable = !!routeReader && can('config.write') && selectedLink?.state !== 3
    && !writing && !pointSource.preparing && !simulationLoading;
  const routeEditor = useRouteEditor({
    owner: routeOwner, points, selected: selectedPointTags, index: fullRoutes.index, complete: pointSource.run,
    writable: routeWritable, key: getIec104DraftKey('点位路由', selectedConn),
    onWriting: setRouteSubmitting, onRefresh: fullRoutes.refresh, onHint: text => messageApi.warning(text),
    onSaved: count => {
      setSelectedPointTags([]);
      const result = '已保存 ' + count + ' 个点位的路由变更';
      messageApi.success(can('workspace.manage') ? result + '，仅保存到离线工作区，尚未下发'
        : desktopRuntime ? result + '，已回读核对' : result + '，仅更新浏览器演示数据');
    },
  });
  const { draft: routeDraft, store: routeDraftStore, openDetail: viewRoute, choose: chooseRouteSource,
    undo: undoRoute, allowMatch: allowRouteMatch, stale: routeStale } = routeEditor;
  const routeEditing = !!routeDraft;
  const filterIndex = activeRouteFilter ? fullRoutes.index : undefined;
  const filterMissing = activeRouteFilter === 'missing' ? fullRoutes.missing : undefined;
  const filteredPoints = useMemo(
    () => {
      const normalizedSearch = pointSearch.trim().toLocaleLowerCase();
      return points.filter((point) => (
        (pointTypeFilter === undefined || point.point_type === pointTypeFilter)
        && matchesIoaCategoryFilter(point.ioa, ioaCategoryFilter)
        && filterRoutePoint(point, activeRouteFilter, filterIndex, filterMissing)
        && (
          normalizedSearch.length === 0
          || point.tag.toLocaleLowerCase().includes(normalizedSearch)
          || String(point.ioa).includes(normalizedSearch)
          || formatIoaHex(point.ioa).toLocaleLowerCase().includes(normalizedSearch)
        )
      ));
    },
    [ioaCategoryFilter, pointSearch, pointTypeFilter, points, activeRouteFilter, filterIndex, filterMissing],
  );
  const sortedPoints = useMemo(() => pointSort
    ? [...filteredPoints].sort((a, b) => (a.ioa - b.ioa) * (pointSort === 'ascend' ? 1 : -1))
    : [...filteredPoints].sort(comparePointTags), [filteredPoints, pointSort]);
  const pointWindow = usePointWindow(pointSource.read, sortedPoints, {
    search: pointSearch.trim(), point_type: pointTypeFilter, ioa_category: ioaCategoryFilter, sort: pointSort,
  }, currentView === 'config');
  const visiblePoints = pointWindow.rows;
  const pagedRoutes = useRouteIndex(pointSource.read ? routeReader : null, pointWindow.loaded, true);
  const routeRead = pointSource.complete ? fullRoutes : pagedRoutes;
  const routeIndex = routeRead.index;
  const routeTargets = routeDraft?.targets;
  const [draftSearch, setDraftSearch] = usePointTableState(routeOwner, '');
  const [draftFilter, setDraftFilter] = usePointTableState<DraftFilter>(routeOwner, 'all');
  const routeConflicts = routeEditor.plan?.conflicts;
  const draftPoints = useMemo(() => routeDraft
    && filterDraftTargets(routeDraft, routeIndex, routeConflicts, draftSearch, draftFilter),
  [routeDraft, routeIndex, routeConflicts, draftSearch, draftFilter]);
  const displayedPoints = draftPoints ?? visiblePoints;
  const displayedOrder = draftPoints ?? pointWindow.loaded;
  const pointHeading = useRef<HTMLDivElement>(null);
  const returnTo = useRef<{ owner: typeof routeOwner; tag: string; index: number } | null>(null);
  const rememberPointPosition = () => {
    if (!routeOwner || routeEditing) return;
    setDraftSearch('');
    setDraftFilter('all');
    const root = pointHeading.current?.closest('.iec104-point-workspace');
    const body = root?.querySelector('.iec104-point-table .ant-table-tbody-virtual-holder, .iec104-point-table .ant-table-body');
    const top = body?.getBoundingClientRect().top;
    if (!body || top === undefined) return;
    for (const element of body.querySelectorAll<HTMLElement>('[data-row-key]')) {
      const tag = decodePointTag(element.dataset.rowKey ?? '');
      if (tag && element.getBoundingClientRect().bottom > top) {
        const index = visiblePoints.findIndex(point => point.tag === tag);
        if (index >= 0) returnTo.current = { owner: routeOwner, tag, index };
        break;
      }
    }
  };
  const restoreScroll = pointWindow.restoreScroll;
  const filteringRoutes = !!activeRouteFilter && !filterIndex && !fullRoutes.error;
  const restorePointScroll = useCallback((table: TableRef | null) => {
    if (!table) return;
    const last = returnTo.current;
    if (routeOwner && routeTargets?.length) {
      if (last?.owner !== routeOwner) {
        const selected = new Set(routeTargets.map(point => point.tag));
        const index = visiblePoints.findIndex(point => selected.has(point.tag));
        returnTo.current = { owner: routeOwner, tag: visiblePoints[index]?.tag ?? routeTargets[0].tag, index };
      }
      return;
    }
    if (!last || last.owner !== routeOwner) {
      returnTo.current = null;
      restoreScroll(table);
      return;
    }
    // 筛选「未配置」时，成功保存的行会消失。等筛选完成后定位到原位置的下一行。
    if (filteringRoutes) return;
    returnTo.current = null;
    const match = visiblePoints.findIndex(point => point.tag === last.tag);
    const index = match >= 0 ? match : Math.min(last.index, visiblePoints.length - 1);
    if (index >= 0) table.scrollTo({ index });
    pointHeading.current?.focus({ preventScroll: true });
  }, [routeOwner, routeTargets, visiblePoints, filteringRoutes, restoreScroll]);
  const routePreview = useMemo<PreviewContext>(() => ({
    cells: realtimeCells, simulation: simulationUpdatesByTag, available: realtimeEnabled, offline,
    loading: realtimeLoading || !realtimeSession,
    checkedSimulationTags: activeSimulationSnapshot ? activeSimulationSnapshot.checkedTags : null,
    failed: !!realtimeError, simulationFailed: !!snapshotError,
  }), [realtimeCells, simulationUpdatesByTag, realtimeEnabled, offline, realtimeLoading, realtimeSession,
    activeSimulationSnapshot, realtimeError, snapshotError]);
  useLayoutEffect(() => {
    if (realtimeConnId === null) return;
    const loaded = displayedOrder;
    setSimulationOrder?.(loaded.map(point => point.tag));
    setRealtimeOrder?.(loaded.filter(point => !simulationUpdatesByTag.has(point.tag)
      || (selectedSlaveStation && point.fixed_value_enabled === true)).map(point => point.tag));
  }, [displayedOrder, setRealtimeOrder, setSimulationOrder, simulationUpdatesByTag, selectedSlaveStation, realtimeConnId]);
  const hasPointFilters = Boolean(pointSearch.trim() || pointTypeFilter !== undefined || ioaCategoryFilter !== undefined || activeRouteFilter);
  const pointFilterCount = Number(Boolean(pointSearch.trim()))
    + Number(pointTypeFilter !== undefined)
    + Number(ioaCategoryFilter !== undefined)
    + Number(!!activeRouteFilter);
  const clearPointFilters = useCallback(() => {
    setPointSearch('');
    setPointTypeFilter(undefined);
    setIoaCategoryFilter(undefined);
    setRouteFilter(undefined);
  }, [setRouteFilter]);
  const handleSelectConnection = useCallback((connName: string) => {
    setSelectedConn(connName);
    setConnectionPickerOpen(false);
    if (connName !== selectedConn) {
      setSelectedPointTags([]);
      setPointDeleteConfirmMode(null);
      clearPointFilters();
    }
  }, [clearPointFilters, selectedConn, setPointDeleteConfirmMode]);
  const connectionActionsDisabled = simulationLoading
    || routeEditing
    || routeSubmitting
    || !!routeEditor.detail
    || pointSource.preparing
    || !linksReady
    || linkMutation !== null
    || manualSimulationConn !== null
    || pointSubmitting
    || importSubmitting
    || runtimeAction !== null
    || linkModalOpen
    || pointModalOpen
    || batchEditModalOpen
    || batchPointModalOpen
    || importPointModalOpen
    || ioaAdjustModalOpen;
  const actionsDisabled = connectionActionsDisabled || pointsLoading;
  const pointActionsDisabled = actionsDisabled || !pointTableReady;
  const pointDeleteDisabled = pointCount === 0 || pointActionsDisabled;
  const showPointSelectionActions = pointTableView === 'config' && selectedPointTags.length > 0;
  const hiddenSelectedPointCount = useMemo(() => {
    const tags = routeEditor.draft?.targets.map(point => point.tag) ?? selectedPointTags;
    if (!pointSource.complete || tags.length === 0 || !hasPointFilters) return 0;
    const visibleTags = new Set(visiblePoints.map((point) => point.tag));
    return tags.filter((tag) => !visibleTags.has(tag)).length;
  }, [pointSource.complete, hasPointFilters, selectedPointTags, visiblePoints, routeEditor.draft]);
  const selectedPointDeleteDisabled = pointDeleteDisabled
    || pointTableView !== 'config'
    || selectedPointTags.length === 0;
  const pointDeleteConfirmDisabled = pointDeleteConfirmMode === 'selected' ? selectedPointDeleteDisabled : pointDeleteDisabled;
  const isSinglePoint = pointType === 2;
  const pointIoaRange = getIoaCategoryRange(pointIoaCategory ?? 'custom');
  const batchPointIoaRange = getIoaCategoryRange(batchPointCategory);
  const pointTagTrimmed = typeof pointTag === 'string' ? pointTag.trim() : '';
  const pointTagDuplicate = pointTagTrimmed.length > 0 && points.some(
    (point, index) => index !== editingPointIndex && point.tag.trim() === pointTagTrimmed,
  );
  const pointIoaDuplicate = typeof pointIoa === 'number' && points.some(
    (point, index) => index !== editingPointIndex && point.ioa === pointIoa,
  );
  const importReservedTagSet = useMemo(() => {
    const reservedTags = new Set<string>();

    for (const point of points) {
      const tag = point.tag.trim();
      if (tag) {
        reservedTags.add(tag);
      }
    }

    for (const endpoint of dataBusEndpointOptions) {
      if (endpoint.connId === selectedLink?.conn_id) {
        continue;
      }

      const tag = endpoint.tag.trim();
      if (tag) {
        reservedTags.add(tag);
      }
    }

    return reservedTags;
  }, [dataBusEndpointOptions, points, selectedLink?.conn_id]);
  const importSourceEndpointOptions = useMemo(
    () =>
      dataBusEndpointOptions
        .filter((item) => String(item.connId) === importSourceConnId)
        .map((item) => ({
          value: item.value,
          label: item.label,
          selectedLabel: item.tag,
        })),
    [dataBusEndpointOptions, importSourceConnId],
  );
  const readImportEndpoints = useCallback(async (offset: number, limit: number, search: string) => {
    const page = await queryPointPage({ offset, limit, search, connIds: importSourceConnId ? [Number(importSourceConnId)] : [] });
    return {
      ...page,
      items: page.items.map(item => ({
        ...item, value: item.connId + ':' + item.tag, label: item.moduleName + '/' + item.connName + ' : ' + item.tag,
      })),
    };
  }, [importSourceConnId]);
  const importRoutesTriggerCommands = isMasterStationConfig(selectedLink?.config);
  const importStationRole = isSlaveStationConfig(selectedLink?.config) ? 'slave' : 'master';
  const hasRemoteControlImportDrafts = importPointDrafts.some((draft) =>
    isRemoteControlBusinessType(draft.business_type));
  const importValidation = useMemo(() => {
    const cellIssues = new Map<string, string[]>();
    const rowIssues = new Map<string, string[]>();
    const existingTags = new Set(points.map((point) => point.tag.trim()));
    const reservedTags = new Set(importReservedTagSet);
    const draftTags = new Map<string, string[]>();
    const draftIoas = new Map<number, string[]>();

    const addIssue = (key: string, field: string, issue: string): void => {
      const cellKey = `${key}:${field}`;
      cellIssues.set(cellKey, [...(cellIssues.get(cellKey) ?? []), issue]);
      rowIssues.set(key, [...(rowIssues.get(key) ?? []), issue]);
    };

    importPointDrafts.forEach((draft) => {
      const tag = draft.tag.trim();
      if (!tag) addIssue(draft.key, 'tag', '标签不能为空');
      if (tag.length > 128) addIssue(draft.key, 'tag', '标签不能超过 128 个字符');
      if (existingTags.has(tag)) addIssue(draft.key, 'tag', '标签已存在于当前连接');
      if (reservedTags.has(tag) && !existingTags.has(tag)) addIssue(draft.key, 'tag', '标签已被其他连接占用');
      if (tag) draftTags.set(tag, [...(draftTags.get(tag) ?? []), draft.key]);

      if (!Number.isInteger(draft.ioa) || draft.ioa < 1 || draft.ioa > MAX_IOA) {
        addIssue(draft.key, 'ioa', `IOA 必须为 1 - ${MAX_IOA} 的整数`);
      }
      if (Number.isInteger(draft.ioa)) {
        draftIoas.set(draft.ioa, [...(draftIoas.get(draft.ioa) ?? []), draft.key]);
      }
      if (!POINT_TYPE_LABELS[draft.point_type]) addIssue(draft.key, 'point_type', '请选择有效的点位类型');
      const scaleError = getIec104DecimalTextError(draft.scale_decimal, 'Scale');
      const offsetError = getIec104DecimalTextError(draft.offset_decimal, 'Offset');
      const deadbandError = getIec104DecimalTextError(draft.deadband_decimal, 'Deadband');
      if (scaleError) addIssue(draft.key, 'scale', scaleError);
      if (offsetError) addIssue(draft.key, 'offset', offsetError);
      if (deadbandError) addIssue(draft.key, 'deadband', deadbandError);
    });

    draftTags.forEach((keys) => {
      if (keys.length > 1) keys.forEach((key) => addIssue(key, 'tag', '导入草稿中存在重复标签'));
    });
    draftIoas.forEach((keys, ioa) => {
      if (keys.length > 1 || points.some((point) => point.ioa === ioa)) {
        keys.forEach((key) => addIssue(key, 'ioa', '导入草稿中存在重复 IOA'));
      }
    });

    return {
      cellIssues,
      rowIssues,
      errorCount: Array.from(rowIssues.values()).reduce((count, issues) => count + issues.length, 0),
    };
  }, [importPointDrafts, importReservedTagSet, points]);

  const batchPointResult = useMemo(
    () => generateBatchPoints({
      text: batchPointText,
      startIoa: batchPointStartIoa,
      step: batchPointStep,
      ioaCategory: batchPointCategory,
      pointType: batchPointType,
      scale: batchPointScale,
      offset: batchPointOffset,
      deadband: batchPointDeadband,
      remoteControlType: batchRemoteControlType,
      commandExecutionMode: batchCommandExecutionMode,
      occupiedTags: new Set(points.map((point) => point.tag.trim())),
      occupiedIoas: new Set(points.map((point) => point.ioa)),
    }),
    [batchCommandExecutionMode, batchPointCategory, batchPointDeadband, batchPointOffset, batchPointScale, batchPointStartIoa, batchPointStep, batchPointText, batchPointType, batchRemoteControlType, points],
  );

  const batchPointIssuesByLine = useMemo(() => {
    const issuesByLine = new Map<number, string[]>();
    batchPointResult.issues.forEach((issue) => {
      issuesByLine.set(issue.line, [...(issuesByLine.get(issue.line) ?? []), issue.message]);
    });
    return issuesByLine;
  }, [batchPointResult]);

  // ── Data Loading ──

  const handleGenerateSimulation = useCallback(async () => {
    if (!selectedConn || simulationReadBlocked || simulationOperationRef.current) return;
    const requestId = pointLoadRequestRef.current;
    simulationOperationRef.current = true;
    setSimulationLoading(true);
    try {
      const snapshot = await api.iec104GenerateSimulationValues(selectedConn, {
        mode: simulationMode,
        boolMode: simulationBoolMode,
      });
      if (requestId !== pointLoadRequestRef.current) return;
      setSimulationSnapshot(snapshot);
      const floatModeLabel = simulationMode === 'increment' ? '递增' : '随机';
      const boolModeLabel = simulationBoolMode === 'all_true'
        ? '遥信全真'
        : simulationBoolMode === 'all_false'
          ? '遥信全假'
          : simulationBoolMode === 'invert_current'
            ? '遥信取反'
            : '遥信随机';
      messageApi.success(`已生成固定模拟值（遥测${floatModeLabel}，${boolModeLabel}）`);
    } catch (error) {
      if (requestId === pointLoadRequestRef.current) messageApi.error(`生成模拟值失败: ${formatErrorText(error)}`);
    } finally {
      simulationOperationRef.current = false;
      setSimulationLoading(false);
    }
  }, [setSimulationSnapshot, messageApi, selectedConn, simulationBoolMode, simulationMode, simulationReadBlocked]);

  const handleApplySimulation = useCallback(async () => {
    if (!selectedConn || simulationReadBlocked || simulationOperationRef.current) return;
    const requestId = pointLoadRequestRef.current;
    simulationOperationRef.current = true;
    setSimulationLoading(true);
    try {
      await api.iec104ApplySimulationValues(selectedConn);
      if (requestId === pointLoadRequestRef.current) messageApi.success('模拟值已发送');
    } catch (error) {
      if (requestId === pointLoadRequestRef.current) messageApi.error(`发送模拟值失败: ${formatErrorText(error)}`);
    } finally {
      simulationOperationRef.current = false;
      setSimulationLoading(false);
    }
  }, [messageApi, selectedConn, simulationReadBlocked]);

  const handleClearSimulation = useCallback(async () => {
    if (!selectedConn || simulationReadBlocked || simulationOperationRef.current) return;
    const requestId = pointLoadRequestRef.current;
    simulationOperationRef.current = true;
    setSimulationLoading(true);
    try {
      await api.iec104ClearSimulationValues(selectedConn);
      if (requestId !== pointLoadRequestRef.current) return;
      setSimulationSnapshot({ conn_name: selectedConn, points: [] });
      console.info('IEC104 模拟值已清除，运行视图恢复实时数据', {
        connName: selectedConn,
      });
      messageApi.success('模拟值已清除，已恢复真实数据路径');
    } catch (error) {
      if (requestId === pointLoadRequestRef.current) messageApi.error(`清除模拟值失败: ${formatErrorText(error)}`);
    } finally {
      simulationOperationRef.current = false;
      setSimulationLoading(false);
    }
  }, [setSimulationSnapshot, messageApi, selectedConn, simulationReadBlocked]);

  const handleSaveManualSimulation = useCallback(async (values: Iec104ManualSimulationPoint[]) => {
    if (!selectedConn || manualSimulationConn !== selectedConn || !selectedSlaveStation || simulationReadBlocked || simulationOperationRef.current) {
      throw new Error('连接状态已变化，请重新打开手动选点窗口');
    }
    const requestId = pointLoadRequestRef.current;
    simulationOperationRef.current = true;
    setSimulationLoading(true);
    try {
      const snapshot = await api.iec104SetSimulationValues(selectedConn, values);
      if (requestId !== pointLoadRequestRef.current) return;
      if (snapshot.conn_name !== selectedConn) throw new Error('下位机返回的模拟快照连接不匹配');
      setSimulationSnapshot(snapshot);
      setManualSimulationConn(null);
      messageApi.success(`已保存 ${snapshot.points.length} 个临时模拟值，可点击“应用并发送”主动发送`);
    } finally {
      simulationOperationRef.current = false;
      setSimulationLoading(false);
    }
  }, [setSimulationSnapshot, manualSimulationConn, messageApi, simulationReadBlocked, selectedConn, selectedSlaveStation]);

  const getLinkState = useCallback(
    async (connName: string): Promise<number | null> => {
      const link = await api.iec104GetLink(connName);
      return link.state;
    },
    [],
  );

  const waitForLinkState = useCallback(async (connName: string, targetState: number): Promise<boolean> => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      try {
        if (await getLinkState(connName) === targetState) {
          return true;
        }
      } catch {
        return false;
      }

      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 250);
      });
    }

    return false;
  }, [getLinkState]);

  const runSelectedLinkStopped = useCallback(
    async (
      operation: () => Promise<void>,
      options?: {
        initialState?: number | null;
        originalConnName?: string;
        restartConnName?: string;
        failOnRestartError?: boolean;
      },
    ) => {
      if (!selectedConn) {
        await operation();
        return {
          stoppedBeforeRun: false,
          restartedAfterRun: false,
          retriedAfterRunningPrecondition: false,
          restartError: null,
        };
      }

      const originalConnName = options?.originalConnName ?? selectedConn;
      const restartConnName = options?.restartConnName ?? originalConnName;
      const initialState = options?.initialState ?? selectedLink?.state ?? null;

      return runWithRuntimeRestart({
        initialState,
        loadState: () => getLinkState(originalConnName),
        stop: () => api.iec104StopLink(originalConnName),
        run: operation,
        start: () => api.iec104StartLink(restartConnName),
        restoreStart: () => api.iec104StartLink(originalConnName),
        failOnRestartError: options?.failOnRestartError ?? false,
      });
    },
    [getLinkState, selectedConn, selectedLink?.state],
  );

  const refreshDataBusEndpointOptions = useCallback(async () => {
    const owner = pointTableOwner;
    if (!owner?.isCurrent() || endpointRequest.current?.owner === owner) return;
    const request = { owner };
    endpointRequest.current = request;
    const isCurrent = () => owner.isCurrent() && endpointRequest.current === request;
    setDataBusEndpointLoading(true);
    try {
      const probe = await queryConnectionPage({ offset: 0, limit: 1 });
      if (!isCurrent()) return;
      const connections = probe.legacySnapshot;
      setImportPaged(!connections);
      if (!connections) {
        setDataBusConnectionOptions([]);
        setDataBusEndpointOptions([]);
        setDataBusEndpointError(null);
        return;
      }
      const results = await readDataCenterConnections(connections, async (connection) => {
        const connTags = await api.dcGetConnTags(connection.conn_id);
        if (connTags.conn_id !== connection.conn_id) throw new Error('返回的标签与来源连接不匹配');
        return connTags.tags.map((tag) => ({
          value: `${connection.conn_id}:${tag}`,
          label: `${connection.module_name}/${connection.conn_name} : ${tag}`,
          connId: connection.conn_id,
          moduleName: connection.module_name,
          connName: connection.conn_name,
          tag,
        }));
      }, isCurrent);
      if (!results || !isCurrent()) return;
      // 标签还参与重名检测，任何连接读取失败都不能用部分结果代替完整点表。
      const endpoints = results.flatMap((result, index) => {
        if (result.status === 'rejected') throw new Error(`${connections[index].conn_name}：${formatErrorText(result.reason)}`);
        return result.value;
      }).sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));
      setDataBusConnectionOptions(buildDataBusConnectionOptions(connections));
      setDataBusEndpointOptions(endpoints);
      setDataBusEndpointError(null);
    } catch (error) {
      if (isCurrent()) setDataBusEndpointError(formatErrorText(error) || '读取来源点位失败');
    } finally {
      if (isCurrent()) {
        endpointRequest.current = null;
        setDataBusEndpointLoading(false);
      }
    }
  }, [pointTableOwner, setImportPaged, setDataBusConnectionOptions, setDataBusEndpointOptions, setDataBusEndpointError, setDataBusEndpointLoading]);

  const needsPointTable = currentView === 'config' || currentView === 'soe';
  useEffect(() => {
    setManualSimulationConn(null);
    if (!needsPointTable) return;
    if (selectedConn && pointTableOwner) {
      void loadPoints(selectedConn);
    }
  }, [selectedConn, pointTableOwner, loadPoints, needsPointTable]);

  useEffect(() => {
    if (!pointSource.complete) return;
    const valid = new Set(points.map(point => point.tag));
    setSelectedPointTags(current => current.filter(tag => valid.has(tag)));
  }, [points, pointSource.complete]);

  useEffect(() => {
    setSelectedPointTags([]);
    completeSimulation.current = null;
  }, [pointTableOwner]);

  useEffect(() => {
    if (pointType === 2) {
      pointForm.setFieldsValue(DEFAULT_POINT_FORM_VALUES);
    }
  }, [pointForm, pointType]);

  // ── Link Handlers ──

  const openCreateLink = useCallback(() => {
    if (linkAdvancedSettingsRef.current) linkAdvancedSettingsRef.current.open = false;
    setEditingLinkInfo(null);
    linkFormDraft.begin(getIec104DraftKey('新增连接', null), null, {
      role: ROLE_SERVER,
      station_role: 2,
      communication_mode: 0,
      ca: 1,
      oa: 0,
      local_ip: DEFAULT_SERVER_LOCAL_IP,
      local_port: DEFAULT_IEC104_PORT,
      remote_ip: '',
      remote_port: undefined,
      k: 12,
      w: 8,
      t0: 30,
      t1: 15,
      t2: 10,
      t3: 20,
      point_batch_window_ms: 3000,
      point_max_asdu_bytes: IEC104_STANDARD_ASDU_BYTES,
      point_use_standard_limit: true,
      point_dedupe: null,
      point_with_time: false,
      soe_replay_enabled: false,
      time_sync_tag: 'sys_time',
    });
    setLinkModalOpen(true);
  }, [linkFormDraft]);

  const openEditLink = useCallback(() => {
    if (!selectedLink?.config) return;
    if (linkAdvancedSettingsRef.current) linkAdvancedSettingsRef.current.open = false;
    const c = selectedLink.config;
    setEditingLinkInfo(selectedLink);
    linkFormDraft.begin(getIec104DraftKey('编辑连接', c.conn_name), c, {
      conn_name: c.conn_name,
      role: c.role,
      station_role: c.station_role,
      communication_mode: c.communication_mode ?? 0,
      ca: c.ca,
      oa: c.oa,
      local_ip: c.local?.ip ?? '',
      local_port: c.local?.port,
      remote_ip: c.remote?.ip ?? '',
      remote_port: c.role === ROLE_SERVER ? undefined : c.remote?.port ?? DEFAULT_IEC104_PORT,
      k: c.apci?.k ?? 12,
      w: c.apci?.w ?? 8,
      t0: c.apci?.t0 ?? 30,
      t1: c.apci?.t1 ?? 15,
      t2: c.apci?.t2 ?? 10,
      t3: c.apci?.t3 ?? 20,
      point_batch_window_ms: c.point_batch_window_ms,
      point_max_asdu_bytes: c.point_max_asdu_bytes,
      point_use_standard_limit: c.point_use_standard_limit,
      point_dedupe: c.point_dedupe,
      point_with_time: c.point_with_time,
      soe_replay_enabled: c.soe_replay_enabled ?? false,
      time_sync_tag: c.time_sync_tag,
    });
    setConnectionDetailsOpen(false);
    setLinkModalOpen(true);
  }, [selectedLink, linkFormDraft]);

  const handleLinkFormValuesChange = useCallback(
    (
      changedValues: Record<string, unknown>,
      allValues: Record<string, unknown>,
    ) => {
      const role = typeof changedValues.role === 'number' ? changedValues.role : undefined;
      const localIp = typeof allValues.local_ip === 'string' ? allValues.local_ip : undefined;
      const localPort = typeof allValues.local_port === 'number' ? allValues.local_port : undefined;
      const remotePort = typeof allValues.remote_port === 'number' ? allValues.remote_port : undefined;

      if (role === ROLE_SERVER) {
        const nextValues: {
          local_ip?: string;
          local_port?: number;
          remote_port?: number;
        } = {};

        if (!localIp) {
          nextValues.local_ip = DEFAULT_SERVER_LOCAL_IP;
        }
        if (localPort == null) {
          nextValues.local_port = DEFAULT_IEC104_PORT;
        }
        if (remotePort != null) {
          nextValues.remote_port = undefined;
        }

        if (Object.keys(nextValues).length > 0) {
          linkForm.setFieldsValue(nextValues);
        }
        return;
      }

      if (role === ROLE_CLIENT) {
        const nextValues: {
          local_ip?: string;
          local_port?: number;
          remote_port?: number;
        } = {
          local_ip: '',
          local_port: undefined,
        };

        if (remotePort == null || remotePort === 0) {
          nextValues.remote_port = DEFAULT_IEC104_PORT;
        }

        linkForm.setFieldsValue(nextValues);
      }
    },
    [linkForm],
  );

  const handleLinkSubmit = useCallback(async () => {
    if (!linksReady || switching || editingTargetChanged) return;
    if (linkSubmitting || linkFormDraft.stale) {
      return;
    }

    setLinkSubmitting(true);
    const finishDraft = linkFormDraft.beginSubmit();
    let renameCompleted = false;
    try {
      const values = await linkForm.validateFields().catch((error: unknown) => {
        const fields = (error as { errorFields?: Array<{ name: Array<string | number> }> })?.errorFields;
        if (!fields?.length) throw error;

        const advancedSettings = linkAdvancedSettingsRef.current;
        const advancedError = advancedSettings && fields.find(({ name }) =>
          advancedSettings.contains(linkForm.getFieldInstance(name)?.nativeElement ?? null),
        );
        if (advancedSettings && advancedError) advancedSettings.open = true;

        const field = advancedError ?? fields[0];
        requestAnimationFrame(() => linkForm.scrollToField(field.name, { block: 'nearest', focus: true }));
        return null;
      });
      if (!values) return;
      const isServerRole = values.role === ROLE_SERVER;
      const isClientRole = values.role === ROLE_CLIENT;
      const localIp = typeof values.local_ip === 'string' ? values.local_ip.trim() : '';
      const remoteIp = typeof values.remote_ip === 'string' ? values.remote_ip.trim() : '';
      const config: Iec104LinkConfig = {
        conn_name: values.conn_name,
        role: values.role,
        station_role: values.station_role,
        communication_mode: values.communication_mode ?? editingLink?.communication_mode ?? 0,
        ca: values.ca,
        oa: values.oa,
        local: isClientRole
          ? null
          : localIp
            ? { ip: localIp, port: values.local_port ?? DEFAULT_IEC104_PORT }
            : null,
        remote: isServerRole
          ? { ip: remoteIp, port: 0 }
          : remoteIp
            ? { ip: remoteIp, port: values.remote_port ?? DEFAULT_IEC104_PORT }
            : null,
        // 编辑服务端连接时保留旧版下位机仍会读取的配置值。
        require_peer_online: editingLink ? isServerRole && editingLink.require_peer_online : undefined,
        apci: {
          k: values.k ?? 12,
          w: values.w ?? 8,
          t0: values.t0 ?? 30,
          t1: values.t1 ?? 15,
          t2: values.t2 ?? 10,
          t3: values.t3 ?? 20,
        },
        point_batch_window_ms: values.point_batch_window_ms ?? 0,
        point_max_asdu_bytes: values.point_max_asdu_bytes ?? IEC104_STANDARD_ASDU_BYTES,
        point_use_standard_limit: values.point_use_standard_limit ?? true,
        point_dedupe: values.point_dedupe ?? null,
        point_with_time: values.point_with_time ?? false,
        soe_replay_enabled: isSlaveStationConfig(values) && values.soe_replay_enabled === true,
        time_sync_tag: values.time_sync_tag ?? 'sys_time',
      };
      const createOnly = !editingLink;
      const oldConnName = editingLink?.conn_name ?? null;
      const renamed = !createOnly && oldConnName !== config.conn_name;
      if (oldConnName && (renamed || !isSlaveStationConfig(config))
        && routeDraftStore.read(getIec104DraftKey('点位路由', oldConnName))) {
        messageApi.warning('请先保存或放弃该连接的点位路由草稿，再修改连接名或站点角色');
        return;
      }

      const saveLink = async () => {
        if (renamed && oldConnName) {
          await api.iec104RenameLink(oldConnName, config.conn_name);
          renameCompleted = true;
        }

        await api.iec104UpsertLink(config, createOnly);
        if (editingLink && !isSlaveStationConfig(config)) {
          const table = await api.iec104GetPointTable(config.conn_name);
          checkPointTable(table, config.conn_name, true);
          if (table.points.some((point) => point.fixed_value_enabled)) {
            const nextPoints = table.points.map((point) => normalizeIec104FixedValueFields(point, false));
            await api.iec104UpsertPointTable(config.conn_name, nextPoints, true, { expectedRevision: table.page?.revision });
            if (pointTableOwner?.connName === config.conn_name) await loadPoints(config.conn_name);
            console.info('IEC104 连接改为非从站后已解除逐点固定值，保留原数值及倍率偏移', {
              connName: config.conn_name,
            });
          }
        }
      };
      const restartResult = await saveIec104LinkWithMode({
        original: editingLinkInfo,
        config,
        online,
        getLink: (name) => api.iec104GetLink(name),
        save: saveLink,
        runWithRestart: (run, initialState) => runSelectedLinkStopped(run, {
          initialState,
          originalConnName: oldConnName ?? config.conn_name,
          restartConnName: config.conn_name,
        }),
      });
      if (restartResult?.restartError) {
        messageApi.warning(`链路配置已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult?.stoppedBeforeRun) {
        messageApi.success(renamed ? '链路已改名、更新并重新启动成功' : '链路已更新并重新启动成功');
      } else if (!createOnly && !restartResult && online) {
        messageApi.success(`已保存${communicationModeLabel(config.communication_mode)}，链路保持停止，请按需手动启动链路。`);
      } else {
        messageApi.success(createOnly ? '链路创建成功' : renamed ? '链路已改名并更新成功' : '链路更新成功');
      }
      finishDraft();
      setLinkModalOpen(false);
      await refreshLinks();
      setSelectedConn(config.conn_name);
    } catch (e) {
      if (e instanceof CommunicationModeReadbackError) {
        messageApi.warning(e.message);
        await refreshLinks();
        return;
      }
      if (renameCompleted) {
        try {
          await refreshLinks();
        } catch {
          // Best-effort refresh after a partial rename success.
        }
        const connName = linkForm.getFieldValue('conn_name');
        if (typeof connName === 'string' && connName) {
          const refreshed = await api.iec104GetLink(connName).catch(() => null);
          const currentConfig = refreshed?.config ?? (editingLink ? { ...editingLink, conn_name: connName } : null);
          setEditingLinkInfo(refreshed ?? (editingLinkInfo && { ...editingLinkInfo, config: currentConfig }));
          linkFormDraft.move(getIec104DraftKey('编辑连接', connName), currentConfig);
          setSelectedConn(connName);
        }
        messageApi.error(`连接已改名，但保存其他配置失败: ${e}`);
        return;
      }
      messageApi.error(`操作失败: ${e}`);
    } finally {
      setLinkSubmitting(false);
    }
  }, [linksReady, switching, editingTargetChanged, loadPoints, pointTableOwner, editingLink, editingLinkInfo, online, linkForm, linkFormDraft, linkSubmitting, messageApi, refreshLinks, runSelectedLinkStopped, routeDraftStore]);

  const handleDeleteLink = useCallback(
    async (connName: string) => {
      if (linkMutation !== null) return;
      setLinkMutation('delete');
      try {
        await api.iec104DeleteLink(connName);
        batchPointDraft.clear(getIec104DraftKey('批量添加点位', connName));
        ioaDraft.clear(getIec104DraftKey('批量调整 IOA', connName));
        batchEditDraft.clear(getIec104DraftKey('批量编辑点位', connName));
        routeDraftStore.clear(getIec104DraftKey('点位路由', connName));
        messageApi.success(`链路 ${connName} 已删除`);
        if (selectedConn === connName) {
          setSelectedConn(null);
        }
        void refreshLinks({ silent: true, deleted: connName });
      } catch (e) {
        messageApi.error(`删除失败: ${e}`);
        void refreshLinks({ silent: true });
      } finally {
        setLinkMutation(null);
      }
    },
    [linkMutation, batchEditDraft, batchPointDraft, ioaDraft, routeDraftStore, messageApi, selectedConn, refreshLinks],
  );

  const handleCopyLink = useCallback(
    async (sourceConnName: string) => {
      if (linkMutation !== null) return;
      const sourceConfig = links.find((link) => link.config?.conn_name === sourceConnName)?.config;
      if (!sourceConfig) {
        messageApi.error(`未找到连接 ${sourceConnName} 的配置`);
        return;
      }

      const nextConnName = buildDuplicateConnectionName(
        sourceConfig.conn_name,
        links
          .map((link) => link.config?.conn_name)
          .filter((connName): connName is string => Boolean(connName)),
      );
      const copiedConfig: Iec104LinkConfig = {
        ...sourceConfig,
        conn_name: nextConnName,
        local: sourceConfig.local ? { ...sourceConfig.local } : null,
        remote: sourceConfig.remote ? { ...sourceConfig.remote } : null,
        apci: sourceConfig.apci ? { ...sourceConfig.apci } : null,
      };

      if (copiedConfig.local) {
        const nextLocalPort = findNextAvailablePort(
          copiedConfig.local.port,
          links
            .map((link) => link.config?.local?.port)
            .filter((port): port is number => typeof port === 'number'),
        );

        if (nextLocalPort == null) {
          messageApi.error('复制连接失败: 未找到可用的 IEC104 监听端口');
          return;
        }

        copiedConfig.local.port = nextLocalPort;
      }

      setLinkMutation('copy');
      try {
        await api.iec104UpsertLink(copiedConfig, true);

        let pointCopyError: unknown = null;
        try {
          const pointTable = await api.iec104GetPointTable(sourceConnName);
          checkPointTable(pointTable, sourceConnName, true);
          if (pointTable.points.length > 0) {
            await api.iec104UpsertPointTable(
              nextConnName,
              pointTable.points.map(normalizeIec104PointEngineeringFields),
              true,
            );
          }
        } catch (error) {
          if (!isNotFoundError(error)) {
            pointCopyError = error;
          }
        }

        await refreshLinks();
        setSelectedConn(nextConnName);
        setConnectionPickerOpen(false);

        if (pointCopyError) {
          messageApi.error(`连接已复制为 ${nextConnName}，但复制点表失败: ${pointCopyError}`);
          return;
        }

        messageApi.success(
          copiedConfig.local
            ? `已复制连接为 ${nextConnName}，监听端口已调整为 ${copiedConfig.local.port}`
            : `已复制连接为 ${nextConnName}`,
        );
      } catch (error) {
        messageApi.error(`复制连接失败: ${error}`);
      } finally {
        setLinkMutation(null);
      }
    },
    [linkMutation, links, messageApi, refreshLinks],
  );

  // ── Operation Handlers ──

  const handleStartLink = useCallback(async () => {
    if (!selectedConn || selectedLink?.state !== 1 || runtimeAction !== null) return;
    setRuntimeAction('start');
    try {
      await api.iec104StartLink(selectedConn);
      const reached = await waitForLinkState(selectedConn, 2);
      await refreshLinks({ silent: true });
      messageApi[reached ? 'success' : 'warning'](reached ? '连接功能已启动' : '连接请求已发送，状态仍在确认中');
    } catch (e) {
      messageApi.error(`连接失败: ${e}`);
    } finally {
      setRuntimeAction(null);
    }
  }, [messageApi, refreshLinks, runtimeAction, selectedConn, selectedLink?.state, waitForLinkState]);

  const handleStopLink = useCallback(async () => {
    if (!selectedConn || selectedLink?.state !== 2 || runtimeAction !== null) return;
    setRuntimeAction('stop');
    try {
      await api.iec104StopLink(selectedConn);
      const reached = await waitForLinkState(selectedConn, 1);
      await refreshLinks({ silent: true });
      messageApi[reached ? 'success' : 'warning'](reached ? '连接已断开' : '断开请求已发送，状态仍在确认中');
    } catch (e) {
      messageApi.error(`断开失败: ${e}`);
    } finally {
      setRuntimeAction(null);
    }
  }, [messageApi, refreshLinks, runtimeAction, selectedConn, selectedLink?.state, waitForLinkState]);

  const handleTimeSync = useCallback(async () => {
    if (!selectedConn || actionsDisabled) return;
    try {
      await api.iec104SendTimeSync(selectedConn, Date.now());
      messageApi.success('对时命令已发送');
    } catch (e) {
      messageApi.error(`对时失败: ${e}`);
    }
  }, [actionsDisabled, selectedConn, messageApi]);

  // ── Point Handlers ──

  const openCreatePoint = useCallback(() => {
    setEditingPointIndex(null);
    pointFormDraft.begin(getIec104DraftKey('新增点位', selectedConn), selectedSlaveStation, getCreatePointInitialValues(points));
    setPointModalOpen(true);
  }, [setPointModalOpen, pointFormDraft, points, selectedConn, selectedSlaveStation]);

  const openBatchPointModal = useCallback(() => {
    const initial: BatchPointConfigDraft = {
      text: '', category: 'custom', start: getNextAvailableIoa(new Set(points.map((point) => point.ioa))),
      step: 1, type: getDefaultImportedPointType(points), ...DEFAULT_POINT_FORM_VALUES,
      remoteControlType: DEFAULT_REMOTE_CONTROL_FIELDS.remote_control_type,
      commandExecutionMode: DEFAULT_REMOTE_CONTROL_FIELDS.command_execution_mode,
    };
    const restored = batchPointDraft.read(batchPointDraftKey) ?? initial;
    setBatchPointDraftSession({ key: batchPointDraftKey, base: JSON.stringify(initial) });
    setBatchPointText(restored.text);
    setBatchPointCategory(restored.category);
    setBatchPointStartIoa(restored.start);
    setBatchPointStep(restored.step);
    setBatchPointType(restored.type);
    setBatchPointScale(restored.scale);
    setBatchPointOffset(restored.offset);
    setBatchPointDeadband(restored.deadband);
    setBatchRemoteControlType(restored.remoteControlType);
    setBatchCommandExecutionMode(restored.commandExecutionMode);
    setBatchPointModalOpen(true);
  }, [batchPointDraft, batchPointDraftKey, points]);

  const handleBatchPointCategoryChange = useCallback(
    (nextCategory: IoaCategoryKey) => {
      const usedIoas = new Set(points.map((point) => point.ioa));
      const nextStartIoa = nextCategory === 'custom'
        ? getNextAvailableIoa(usedIoas)
        : getSuggestedIoaByCategory(usedIoas, nextCategory);

      setBatchPointCategory(nextCategory);
      setBatchPointStartIoa(nextStartIoa);
      console.info('IEC104 批量点位类别已切换', {
        category: nextCategory,
        startIoa: nextStartIoa,
      });
    },
    [points],
  );

  const handleBatchPointSubmit = useCallback(async () => {
    if (pointWriteBlocked) return;
    if (!selectedConn || pointSubmitting || batchPointDraftSession?.key !== batchPointDraftKey) return;
    if (batchPointResult.drafts.length === 0) {
      messageApi.error('请至少输入一个点名');
      return;
    }
    if (batchPointResult.issues.length > 0) {
      messageApi.error(`请先修正 ${batchPointResult.issues.length} 个批量点位配置错误`);
      return;
    }

    const submittedDraft = batchPointDraft.read(batchPointDraftKey);
    const normalizedPoints: Iec104Point[] = batchPointResult.drafts.map((draft) => ({
      tag: draft.tag,
      ioa: draft.ioa,
      point_type: draft.point_type,
      business_type: draft.business_type,
      remote_control_type: draft.remote_control_type,
      command_execution_mode: draft.command_execution_mode,
      scale: draft.scale,
      offset: draft.offset,
      deadband: draft.deadband,
      scale_decimal: draft.scale_decimal,
      offset_decimal: draft.offset_decimal,
      deadband_decimal: draft.deadband_decimal,
      soe_enabled: false,
    }));
    const newPoints = [...points, ...normalizedPoints];

    setPointSubmitting(true);
    try {
      const restartResult = await runSelectedLinkStopped(() => api.iec104UpsertPointTable(selectedConn, newPoints, true, writeGuard()));
      replacePoints(newPoints);
      if (batchPointDraft.read(batchPointDraftKey) === submittedDraft) batchPointDraft.clear(batchPointDraftKey);
      setBatchPointModalOpen(false);
      console.info('IEC104 批量添加点位完成', {
        connName: selectedConn,
        pointCount: normalizedPoints.length,
        ioaCategory: batchPointCategory,
        startIoa: batchPointStartIoa,
        step: batchPointStep,
      });
      messageApi.success(`已批量添加 ${normalizedPoints.length} 个点位`);
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动链路');
      }
    } catch (error) {
      console.error('IEC104 批量添加点位失败', {
        connName: selectedConn,
        error,
      });
      messageApi.error(`批量添加点位失败: ${formatErrorText(error)}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [pointWriteBlocked, writeGuard, replacePoints, batchPointCategory, batchPointDraft, batchPointDraftKey, batchPointDraftSession, batchPointResult, batchPointStartIoa, batchPointStep, messageApi, pointSubmitting, points, runSelectedLinkStopped, selectedConn]);

  const openImportPointModal = useCallback(() => {
    setImportSourceConnId(undefined);
    setSelectedImportEndpointValues([]);
    setImportPointDrafts([]);
    setImportBatchType(undefined);
    setImportBatchCategory(undefined);
    setImportBatchRemoteControlType(undefined);
    setImportBatchCommandExecutionMode(undefined);
    setImportAllocationStart(getNextAvailableIoa(new Set(points.map((point) => point.ioa))));
    setImportAllocationStep(1);
    setImportAllocationSkipOccupied(true);
    setImportDragKey(null);
    setImportPointModalOpen(true);
    void refreshDataBusEndpointOptions();
  }, [points, refreshDataBusEndpointOptions, setImportPointModalOpen]);

  const openEditPoint = useCallback(
    (index: number) => {
      const p = points[index];
      if (!p) return;
      setEditingPointIndex(index);
      pointFormDraft.begin(getIec104DraftKey(`编辑点位 ${p.tag}`, selectedConn), [p, selectedSlaveStation], {
        tag: p.tag,
        ioa: p.ioa,
        ioa_category: getIoaCategoryByIoa(p.ioa),
        point_type: p.point_type,
        business_type: p.business_type,
        remote_control_type: p.remote_control_type || DEFAULT_REMOTE_CONTROL_FIELDS.remote_control_type,
        command_execution_mode: p.command_execution_mode || DEFAULT_REMOTE_CONTROL_FIELDS.command_execution_mode,
        fixed_value_enabled: selectedSlaveStation && (p.fixed_value_enabled ?? false),
        fixed_value: p.fixed_value ?? 0,
        soe_enabled: p.soe_enabled,
        scale: resolveIec104PointDecimalText(p, 'scale'),
        offset: resolveIec104PointDecimalText(p, 'offset'),
        deadband: resolveIec104PointDecimalText(p, 'deadband'),
      });
      setPointModalOpen(true);
    },
    [setPointModalOpen, points, pointFormDraft, selectedConn, selectedSlaveStation],
  );

  const reorderImportDrafts = useCallback((fromKey: string, toKey: string) => {
    if (fromKey === toKey) return;
    setImportPointDrafts((current) => {
      const fromIndex = current.findIndex((item) => item.key === fromKey);
      const toIndex = current.findIndex((item) => item.key === toKey);
      if (fromIndex < 0 || toIndex < 0) return current;
      const next = [...current];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);

  const applyImportIoaAllocation = useCallback(() => {
    if (importPointDrafts.length === 0) return;
    const categoryRange = importBatchCategory ? getIoaCategoryRange(importBatchCategory) : null;
    const start = categoryRange
      ? Math.max(importAllocationStart, categoryRange.start)
      : importAllocationStart;
    const ioas = allocateSequentialIoas({
      count: importPointDrafts.length,
      occupiedIoas: new Set(points.map((point) => point.ioa)),
      start,
      step: importAllocationStep,
      skipOccupied: importAllocationSkipOccupied,
    });

    setImportPointDrafts((current) => current.map((item, index) => ({
      ...item,
      ioa: ioas[index] ?? item.ioa,
      ioa_category: importBatchCategory ?? getIoaCategoryByIoa(ioas[index] ?? item.ioa),
    })));
  }, [importAllocationSkipOccupied, importAllocationStart, importAllocationStep, importBatchCategory, importPointDrafts.length, points]);

  const openIoaAdjustModal = useCallback(() => {
    const restored = ioaDraft.read(ioaDraftKey);
    if (restored) {
      setIoaDraftSession({ key: ioaDraftKey, base: '' });
      setIoaAdjustDrafts(restored.rows);
      setIoaAdjustStrategy(restored.strategy);
      setIoaAdjustStart(restored.start);
      setIoaAdjustStep(restored.step);
      setIoaAdjustOffset(restored.offset);
      setIoaAdjustSkipOccupied(restored.skipOccupied);
      setIoaAdjustDragKey(null);
      setIoaAdjustModalOpen(true);
      return;
    }
    if (selectedPointTags.length === 0) {
      messageApi.info('请先在点表中勾选需要调整 IOA 的点位');
      return;
    }
    const pointsByTag = new Map(points.map(point => [point.tag, point]));
    const selected = selectedPointTags
      .map((tag) => pointsByTag.get(tag))
      .filter((point): point is Iec104Point => Boolean(point));
    if (selected.length === 0) return;
    const selectedKeys = new Set(selected.map((point) => point.tag));
    const occupiedIoas = new Set(
      points.filter((point) => !selectedKeys.has(point.tag)).map((point) => point.ioa),
    );
    const allocatedIoas = allocateSequentialIoas({
      count: selected.length,
      occupiedIoas,
      start: selected[0].ioa,
      step: 1,
      skipOccupied: true,
    });
    const rows = selected.map((point, index) => ({
      key: point.tag,
      tag: point.tag,
      pointType: point.point_type,
      originalIoa: point.ioa,
      ioa: allocatedIoas[index] ?? point.ioa,
    }));
    const initial: IoaConfigDraft = { rows, strategy: 'sequence', start: selected[0].ioa, step: 1, offset: 0, skipOccupied: true };
    setIoaDraftSession({ key: ioaDraftKey, base: JSON.stringify(initial) });
    setIoaAdjustDrafts(rows);
    setIoaAdjustStrategy('sequence');
    setIoaAdjustStart(selected[0].ioa);
    setIoaAdjustStep(1);
    setIoaAdjustOffset(0);
    setIoaAdjustSkipOccupied(true);
    setIoaAdjustDragKey(null);
    setIoaAdjustModalOpen(true);
  }, [ioaDraft, ioaDraftKey, messageApi, points, selectedPointTags]);

  const openBatchEditModal = useCallback(() => {
    const restored = batchEditDraft.read(batchEditDraftKey);
    if (restored) {
      const { targets, slaveStation, ...patch } = restored;
      setBatchEditDraftSession({ key: batchEditDraftKey, targets, slaveStation });
      setBatchEditValues(patch);
      setBatchEditModalOpen(true);
      return;
    }
    if (selectedPointTags.length === 0) {
      messageApi.info('请先在点表中勾选需要批量编辑的点位');
      return;
    }
    const selectedTags = new Set(selectedPointTags);
    const selected = points.filter((point) => selectedTags.has(point.tag));
    if (selected.length === 0) {
      messageApi.info('当前勾选的点位已不存在，请重新选择');
      setSelectedPointTags([]);
      return;
    }
    setBatchEditValues({});
    setBatchEditDraftSession({ key: batchEditDraftKey, targets: selected, slaveStation: selectedSlaveStation });
    setBatchEditModalOpen(true);
  }, [batchEditDraft, batchEditDraftKey, messageApi, points, selectedPointTags, selectedSlaveStation]);

  const batchEditConflict = useMemo(() => {
    if (!batchEditModalOpen || !batchEditDraftSession) return false;
    const pointsByTag = new Map(points.map((point) => [point.tag, point]));
    return batchEditDraftSession.key !== batchEditDraftKey
      || batchEditDraftSession.slaveStation !== selectedSlaveStation
      || batchEditDraftSession.targets.some((target) => JSON.stringify(pointsByTag.get(target.tag)) !== JSON.stringify(target));
  }, [batchEditDraftKey, batchEditDraftSession, batchEditModalOpen, points, selectedSlaveStation]);
  // 草稿可能在关闭补传前已填写 SOE。保留草稿，但不把锁定的字段纳入预览和提交。
  const batchEditPatch = useMemo(() => ({
    ...batchEditValues,
    soeEnabled: resolveIec104SoeEdit(soeReplayEnabled, batchEditValues.soeEnabled),
  }), [batchEditValues, soeReplayEnabled]);
  const batchEditHasChanges = Object.values(batchEditPatch).some((value) => value !== undefined);
  const batchEditPlan = useMemo(() => {
    if (!batchEditModalOpen || !batchEditDraftSession || batchEditConflict) return null;
    return planIec104BatchEdit(points, new Set(batchEditDraftSession.targets.map((point) => point.tag)), batchEditPatch, selectedSlaveStation);
  }, [batchEditConflict, batchEditDraftSession, batchEditModalOpen, batchEditPatch, points, selectedSlaveStation]);

  const handleBatchEditSubmit = useCallback(async () => {
    if (pointWriteBlocked) return;
    if (
      !selectedConn
      || pointSubmitting
      || batchEditDraftSession?.key !== batchEditDraftKey
      || batchEditConflict
      || !batchEditHasChanges
      || !batchEditPlan
      || batchEditPlan.issues.length > 0
    ) return;

    const { newPoints, changedCount, ioaChanges } = batchEditPlan;
    if (changedCount === 0) {
      messageApi.info('所选点位已经符合目标配置');
      batchEditDraft.clear(batchEditDraftKey);
      setBatchEditModalOpen(false);
      return;
    }

    const submittedDraft = batchEditDraft.read(batchEditDraftKey);
    setPointSubmitting(true);
    try {
      const restartResult = await runSelectedLinkStopped(() => api.iec104UpsertPointTable(selectedConn, newPoints, true, writeGuard()));
      replacePoints(newPoints);
      if (batchEditDraft.read(batchEditDraftKey) === submittedDraft) batchEditDraft.clear(batchEditDraftKey);
      setBatchEditModalOpen(false);
      setSelectedPointTags([]);
      console.info('IEC104 已批量更新点位配置', {
        connName: selectedConn,
        pointCount: changedCount,
        ioaChangedCount: ioaChanges.length,
        fields: Object.keys(batchEditPatch).filter((key) => batchEditPatch[key as keyof Iec104BatchEdit] !== undefined),
      });
      messageApi.success(`已更新 ${changedCount} 个点位的批量配置`);
      messageApi.info('点表已更新，当前模拟值已清除');
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动链路');
      }
    } catch (error) {
      messageApi.error(`批量编辑点位失败: ${formatErrorText(error)}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [pointWriteBlocked, writeGuard, replacePoints, batchEditConflict, batchEditDraft, batchEditDraftKey, batchEditDraftSession, batchEditHasChanges, batchEditPatch, batchEditPlan, messageApi, pointSubmitting, runSelectedLinkStopped, selectedConn]);

  const reorderIoaAdjustDrafts = useCallback((fromKey: string, toKey: string) => {
    if (fromKey === toKey) return;
    setIoaAdjustDrafts((current) => {
      const fromIndex = current.findIndex((item) => item.key === fromKey);
      const toIndex = current.findIndex((item) => item.key === toKey);
      if (fromIndex < 0 || toIndex < 0) return current;
      const next = [...current];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  }, []);

  const ioaAdjustPointerReorder = usePointerReorder({
    disabled: pointSubmitting || !ioaAdjustModalOpen,
    onReorder: reorderIoaAdjustDrafts,
  });
  const importPointerReorder = usePointerReorder({
    disabled: importSubmitting || !importPointModalOpen,
    onReorder: reorderImportDrafts,
  });

  const recalculateIoaAdjustDrafts = useCallback((
    strategy: IoaAdjustmentStrategy = ioaAdjustStrategy,
    options?: { start?: number; step?: number; offset?: number; skipOccupied?: boolean },
  ) => {
    setIoaAdjustDrafts((current) => {
      if (strategy === 'manual') return current;

      if (strategy === 'offset') {
        const offset = options?.offset ?? ioaAdjustOffset;
        return current.map((item) => ({
          ...item,
          ioa: item.originalIoa + offset,
        }));
      }

      const selectedKeys = new Set(current.map((item) => item.key));
      const occupiedIoas = new Set(
        points.filter((point) => !selectedKeys.has(point.tag)).map((point) => point.ioa),
      );
      const ioas = allocateSequentialIoas({
        count: current.length,
        occupiedIoas,
        start: options?.start ?? ioaAdjustStart,
        step: options?.step ?? ioaAdjustStep,
        skipOccupied: options?.skipOccupied ?? ioaAdjustSkipOccupied,
      });
      return current.map((item, index) => ({ ...item, ioa: ioas[index] ?? item.ioa }));
    });
  }, [ioaAdjustOffset, ioaAdjustSkipOccupied, ioaAdjustStart, ioaAdjustStep, ioaAdjustStrategy, points]);

  const ioaAdjustValidation = useMemo(() => {
    const selectedKeys = new Set(ioaAdjustDrafts.map((item) => item.key));
    const occupiedIoas = new Set(
      points.filter((point) => !selectedKeys.has(point.tag)).map((point) => point.ioa),
    );
    const issues = new Map<string, string>();
    const seen = new Set<number>();
    ioaAdjustDrafts.forEach((item) => {
      if (!Number.isInteger(item.ioa) || item.ioa < 1 || item.ioa > MAX_IOA) {
        issues.set(item.key, `IOA 必须为 1 - ${MAX_IOA} 的整数`);
      } else if (occupiedIoas.has(item.ioa) || seen.has(item.ioa)) {
        issues.set(item.key, 'IOA 与其他未选中或选中点位冲突');
      }
      seen.add(item.ioa);
    });
    const changedCount = ioaAdjustDrafts.filter((item) => item.ioa !== item.originalIoa).length;
    return { issues, changedCount };
  }, [ioaAdjustDrafts, points]);

  const ioaDraftConflict = ioaAdjustModalOpen && ioaAdjustDrafts.some((row) =>
    !points.some((point) => point.tag === row.key && point.ioa === row.originalIoa && point.point_type === row.pointType));

  const handleIoaAdjustSubmit = useCallback(async () => {
    if (pointWriteBlocked) return;
    if (!selectedConn || pointSubmitting || ioaDraftConflict || ioaAdjustDrafts.length === 0 || ioaDraftSession?.key !== ioaDraftKey) return;
    if (ioaAdjustValidation.issues.size > 0) {
      messageApi.error(`请先修正 ${ioaAdjustValidation.issues.size} 个 IOA 冲突`);
      return;
    }
    if (ioaAdjustValidation.changedCount === 0) {
      messageApi.info('没有需要保存的 IOA 变化');
      return;
    }

    const submittedDraft = ioaDraft.read(ioaDraftKey);
    const ioaByTag = new Map(ioaAdjustDrafts.map((item) => [item.key, item.ioa]));
    const newPoints = points.map((point) => ({
      ...point,
      ioa: ioaByTag.get(point.tag) ?? point.ioa,
    }));
    setPointSubmitting(true);
    try {
      const restartResult = await runSelectedLinkStopped(() => api.iec104UpsertPointTable(selectedConn, newPoints, true, writeGuard()));
      replacePoints(newPoints);
      if (ioaDraft.read(ioaDraftKey) === submittedDraft) ioaDraft.clear(ioaDraftKey);
      setIoaAdjustModalOpen(false);
      setSelectedPointTags([]);
      messageApi.success(`已调整 ${ioaAdjustValidation.changedCount} 个点位的 IOA`);
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动链路');
      }
    } catch (error) {
      messageApi.error(`调整 IOA 失败: ${formatErrorText(error)}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [pointWriteBlocked, writeGuard, replacePoints, ioaAdjustDrafts, ioaAdjustValidation, ioaDraft, ioaDraftConflict, ioaDraftKey, ioaDraftSession, messageApi, pointSubmitting, points, runSelectedLinkStopped, selectedConn]);

  const handlePointIoaCategoryChange = useCallback(
    (nextCategory: IoaCategoryKey) => {
      const usedIoas = new Set(
        points
          .filter((_point, index) => index !== editingPointIndex)
          .map((point) => point.ioa),
      );
      const currentIoa = pointForm.getFieldValue('ioa');
      const currentBusinessType = pointForm.getFieldValue('business_type');

      pointForm.setFieldsValue({
        ...resolveIoaCategoryChange({
          usedIoas,
          currentIoa: typeof currentIoa === 'number' ? currentIoa : undefined,
          currentCategory: pointIoaCategory,
          nextCategory,
        }),
        business_type: currentBusinessType || getPointBusinessTypeByCategory(nextCategory),
      });
    },
    [editingPointIndex, pointForm, pointIoaCategory, points],
  );

  const handlePointIoaChange = useCallback(
    (nextValue: number | null) => {
      const normalizedValue = typeof nextValue === 'number' && Number.isFinite(nextValue) ? nextValue : undefined;
      const currentBusinessType = pointForm.getFieldValue('business_type');
      pointForm.setFieldsValue({
        ioa: normalizedValue,
        ioa_category: getIoaCategoryByIoa(normalizedValue),
        ...(currentBusinessType ? {} : { business_type: getPointBusinessTypeByIoa(normalizedValue) }),
      });
    },
    [pointForm],
  );

  const handlePointSubmit = useCallback(async () => {
    if (pointWriteBlocked) return;
    if (!selectedConn || pointSubmitting || pointFormDraft.stale) return;
    setPointSubmitting(true);
    const finishDraft = pointFormDraft.beginSubmit();
    try {
      const validatedValues = await pointForm.validateFields();
      const values = { ...pointForm.getFieldsValue(true), ...validatedValues };
      const engineeringFields = createIec104EngineeringFields(
        {
          scale: toDecimalInputText(values.scale),
          offset: toDecimalInputText(values.offset),
          deadband: toDecimalInputText(values.deadband),
        },
      );
      const newPoint: Iec104Point = normalizeRemoteControlFields({
        tag: values.tag.trim(),
        ioa: values.ioa,
        point_type: values.point_type,
        business_type: values.business_type ?? 0,
        remote_control_type: values.remote_control_type,
        command_execution_mode: values.command_execution_mode,
        fixed_value_enabled: pointFixedValueAvailable && values.fixed_value_enabled === true,
        fixed_value: values.fixed_value ?? 0,
        soe_enabled: resolveIec104SoeEdit(soeReplayEnabled, values.soe_enabled, savedPointSoeEnabled),
        ...engineeringFields,
      });
      const fixedValueError = getIec104FixedValueError(newPoint);
      if (fixedValueError) throw new Error(fixedValueError);
      const duplicateTag = points.some((point, index) => index !== editingPointIndex && point.tag.trim() === newPoint.tag);
      const duplicateIoa = points.some((point, index) => index !== editingPointIndex && point.ioa === newPoint.ioa);
      if (duplicateTag) {
        messageApi.error(`标签 ${newPoint.tag} 已存在`);
        return;
      }
      if (duplicateIoa) {
        messageApi.error(`IOA ${newPoint.ioa} 已存在`);
        return;
      }
      let newPoints: Iec104Point[];
      if (editingPointIndex !== null) {
        newPoints = points.map((p, i) => (i === editingPointIndex ? newPoint : p));
      } else {
        newPoints = [...points, newPoint];
      }
      const restartResult = await runSelectedLinkStopped(() => api.iec104UpsertPointTable(selectedConn, newPoints, true, writeGuard()));
      messageApi.success(editingPointIndex !== null ? '点位已更新' : '点位已添加');
      console.info('IEC104 已保存逐点固定上报值配置，保留原倍率与偏移', {
        connName: selectedConn, tag: newPoint.tag, ioa: newPoint.ioa,
        fixedValueEnabled: newPoint.fixed_value_enabled, fixedValue: newPoint.fixed_value,
      });
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动链路');
      }
      finishDraft();
      setPointModalOpen(false);
      replacePoints(newPoints);
    } catch (e) {
      if (e && typeof e === 'object' && 'errorFields' in e) {
        return;
      }
      messageApi.error(`操作失败: ${e}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [setPointModalOpen, pointWriteBlocked, writeGuard, replacePoints, selectedConn, pointForm, pointFormDraft, pointFixedValueAvailable, soeReplayEnabled, savedPointSoeEnabled,
    editingPointIndex, points, messageApi, pointSubmitting, runSelectedLinkStopped]);

  const openCopyPoint = useCallback((index: number) => {
    if (!selectedConn || pointSubmitting) return;
    const source = points[index];
    if (!source) return;

    const usedIoas = new Set(points.map((point) => point.ioa));
    let ioa = source.ioa + 1;
    while (usedIoas.has(ioa) && ioa <= MAX_IOA) {
      ioa += 1;
    }
    if (ioa > MAX_IOA) {
      messageApi.error('没有可用的 IOA 地址');
      return;
    }

    setEditingPointIndex(null);
    pointFormDraft.begin(getIec104DraftKey(`复制点位 ${source.tag}`, selectedConn), [source, selectedSlaveStation], {
      tag: source.tag,
      ioa,
      ioa_category: getIoaCategoryByIoa(ioa),
      point_type: source.point_type,
      business_type: source.business_type,
      remote_control_type: source.remote_control_type || DEFAULT_REMOTE_CONTROL_FIELDS.remote_control_type,
      command_execution_mode: source.command_execution_mode || DEFAULT_REMOTE_CONTROL_FIELDS.command_execution_mode,
      fixed_value_enabled: source.fixed_value_enabled === true && selectedSlaveStation,
      fixed_value: source.fixed_value ?? 0,
      soe_enabled: false,
      scale: resolveIec104PointDecimalText(source, 'scale'),
      offset: resolveIec104PointDecimalText(source, 'offset'),
      deadband: resolveIec104PointDecimalText(source, 'deadband'),
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, messageApi, pointFormDraft, pointSubmitting, points, selectedConn, selectedSlaveStation]);

  useEffect(() => {
    if (!pointModalOpen || editingPointIndex !== null) {
      return;
    }
    const tag = pointForm.getFieldValue('tag');
    if (typeof tag === 'string' && tag.trim() && points.some((point) => point.tag.trim() === tag.trim())) {
      pointForm.setFields([{ name: 'tag', errors: ['该标签已存在'] }]);
    }
  }, [editingPointIndex, pointForm, pointModalOpen, points]);

  const handleDeletePoint = useCallback(
    async (index: number) => {
      if (!selectedConn || pointSubmitting) return;
      setPointSubmitting(true);
      try {
        const newPoints = points.filter((_p, i) => i !== index);
        const restartResult = await runSelectedLinkStopped(() => api.iec104UpsertPointTable(selectedConn, newPoints, true, writeGuard()));
        messageApi.success('点位已删除');
        if (restartResult.restartError) {
          messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
        } else if (restartResult.stoppedBeforeRun) {
          messageApi.success('点表已保存并重新启动链路');
        }
        replacePoints(newPoints);
      } catch (e) {
        messageApi.error(`删除失败: ${e}`);
      } finally {
        setPointSubmitting(false);
      }
    },
    [writeGuard, replacePoints, selectedConn, points, messageApi, pointSubmitting, runSelectedLinkStopped],
  );

  const handleDeleteAllPoints = useCallback(async () => {
    if (!selectedConn || pointSubmitting) return;
    setPointSubmitting(true);
    try {
      const restartResult = await runSelectedLinkStopped(() => api.iec104UpsertPointTable(selectedConn, [], true, writeGuard()));
      replacePoints([]);
      messageApi.success('全部点位已删除');
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动链路');
      }
    } catch (e) {
      messageApi.error(`删除全部点位失败: ${e}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [writeGuard, replacePoints, messageApi, pointSubmitting, selectedConn, runSelectedLinkStopped]);

  const handleDeleteSelectedPoints = useCallback(async () => {
    if (!selectedConn || pointSubmitting || selectedPointTags.length === 0) return;

    const selectedTags = new Set(selectedPointTags);
    const selectedPoints = points.filter((point) => selectedTags.has(point.tag));
    if (selectedPoints.length === 0) {
      messageApi.info('当前选中的点位已不存在，请重新选择');
      setSelectedPointTags([]);
      return;
    }

    const newPoints = points.filter((point) => !selectedTags.has(point.tag));
    setPointSubmitting(true);
    try {
      const restartResult = await runSelectedLinkStopped(() => api.iec104UpsertPointTable(selectedConn, newPoints, true, writeGuard()));
      replacePoints(newPoints);
      setSelectedPointTags([]);
      console.info('IEC104 已批量删除选中点位', {
        connName: selectedConn,
        pointCount: selectedPoints.length,
      });
      messageApi.success(`已删除 ${selectedPoints.length} 个选中点位`);
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动链路');
      }
    } catch (e) {
      messageApi.error(`删除选中点位失败: ${formatErrorText(e)}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [writeGuard, replacePoints, messageApi, pointSubmitting, points, runSelectedLinkStopped, selectedConn, selectedPointTags]);

  const pointDeleteMenuItems: MenuProps['items'] = [
    {
      key: 'all',
      label: '删除全部点位',
      disabled: pointDeleteDisabled,
    },
    {
      key: 'selected',
      label: `删除选中点位${selectedPointTags.length > 0 ? ` (${selectedPointTags.length})` : ''}`,
      disabled: selectedPointDeleteDisabled,
    },
  ];

  const handlePointDeleteMenuClick = useCompleteAction(pointSource.run, ({ key }: { key: string }) => {
    if (key === 'all' || key === 'selected') {
      setPointDeleteConfirmMode(key);
    }
  });

  const handlePointDeleteConfirm = useCallback(() => {
    const mode = pointDeleteConfirmMode;
    setPointDeleteConfirmMode(null);
    if (!pointTableOwner?.isCurrent() || pointDeleteConfirmDisabled) return;
    if (mode === 'all') {
      void handleDeleteAllPoints();
    } else if (mode === 'selected') {
      void handleDeleteSelectedPoints();
    }
  }, [handleDeleteAllPoints, handleDeleteSelectedPoints, pointDeleteConfirmMode, pointDeleteConfirmDisabled, pointTableOwner, setPointDeleteConfirmMode]);

  const pointAddDisabled = pointActionsDisabled;
  const pointAddMenuItems: MenuProps['items'] = [
    {
      key: 'single',
      label: '添加点位',
      icon: <PlusOutlined />,
      disabled: pointAddDisabled,
    },
    {
      key: 'batch',
      label: batchPointConfigDraft ? '批量添加点位 · 有草稿' : '批量添加点位',
      icon: <FileTextOutlined />,
      disabled: pointAddDisabled || pointTableView !== 'config',
    },
    {
      key: 'import',
      label: '从数据总线导入',
      icon: <UploadOutlined />,
      disabled: pointAddDisabled,
    },
  ];

  const handlePointAddMenuClick = useCompleteAction(pointSource.run, ({ key }: { key: string }) => {
    if (key === 'single') {
      openCreatePoint();
    } else if (key === 'batch') {
      openBatchPointModal();
    } else if (key === 'import') {
      openImportPointModal();
    }
  });

  const handleImportSourceConnChange = useCallback((value: string | undefined) => {
    setImportSourceConnId(value);
    setSelectedImportEndpointValues([]);
    setImportPointDrafts([]);
    setImportBatchType(undefined);
    setImportBatchCategory(undefined);
    setImportBatchRemoteControlType(undefined);
    setImportBatchCommandExecutionMode(undefined);
  }, []);

  const handleSelectImportEndpoints = useCallback(
    (values: string[], chosen?: DataBusEndpointOption) => {
      setSelectedImportEndpointValues(values);
      setImportPointDrafts((prev) => {
        const prevMap = new Map(prev.map((item) => [item.sourceValue, item]));
        const usedIoas = new Set(points.map((point) => point.ioa));
        const usedTags = new Set(importReservedTagSet);
        const nextDrafts: ImportedPointDraft[] = [];

        for (const value of values) {
          const existingDraft = prevMap.get(value);
          if (existingDraft) {
            nextDrafts.push(existingDraft);
            usedIoas.add(existingDraft.ioa);
            if (existingDraft.tag.trim()) {
              usedTags.add(existingDraft.tag.trim());
            }
            continue;
          }

          const sourcePoint = chosen?.value === value ? chosen : dataBusEndpointOptions.find((item) => item.value === value);
          if (!sourcePoint) {
            continue;
          }

          const nextIoa = getNextAvailableIoa(usedIoas);
          usedIoas.add(nextIoa);
          nextDrafts.push({
            key: value,
            sourceValue: value,
            sourceLabel: sourcePoint.label,
            sourceEndpoint: {
              module_name: sourcePoint.moduleName,
              conn_name: sourcePoint.connName,
              tag: sourcePoint.tag,
              conn_id: sourcePoint.connId,
            },
            tag: buildUniqueImportedPointTag(sourcePoint, usedTags),
            ioa: nextIoa,
            ioa_category: 'custom',
            point_type: getDefaultImportedPointType(points),
            business_type: getPointBusinessTypeByIoa(nextIoa),
            ...DEFAULT_REMOTE_CONTROL_FIELDS,
            ...DEFAULT_POINT_ENGINEERING_FIELDS,
          });
        }

        return nextDrafts;
      });
    },
    [dataBusEndpointOptions, importReservedTagSet, points],
  );

  const updateImportPointDraft = useCallback((key: string, patch: Partial<ImportedPointDraft>) => {
    setImportPointDrafts((prev) =>
      prev.map((item) => (item.key === key ? normalizeIec104FixedValueFields({ ...item, ...patch }, selectedSlaveStation) : item)),
    );
  }, [selectedSlaveStation]);

  const applyImportBatchType = useCallback((nextType: number | undefined) => {
    setImportBatchType(nextType);
    if (nextType === undefined) {
      return;
    }
    setImportPointDrafts((prev) => prev.map((item) => normalizeIec104FixedValueFields({
      ...item,
      point_type: nextType,
      ...(nextType === POINT_TYPE_SINGLE ? DEFAULT_POINT_ENGINEERING_FIELDS : {}),
    }, selectedSlaveStation)));
  }, [selectedSlaveStation]);

  const applyImportBatchCategory = useCallback((nextCategory: IoaCategoryKey | undefined) => {
    setImportBatchCategory(nextCategory);
    if (!nextCategory) {
      return;
    }
    const range = getIoaCategoryRange(nextCategory);
    if (range) {
      setImportAllocationStart(range.start);
    }
    setImportPointDrafts((prev) => {
      const usedIoas = new Set(points.map((point) => point.ioa));
      return prev.map((item) => {
        const nextIoa = getSuggestedIoaByCategory(usedIoas, nextCategory, item.ioa);
        usedIoas.add(nextIoa);
        return normalizeIec104FixedValueFields({
          ...item,
          ioa_category: nextCategory,
          ioa: nextIoa,
          business_type: getPointBusinessTypeByCategory(nextCategory),
        }, selectedSlaveStation);
      });
    });
  }, [points, selectedSlaveStation]);

  const applyImportBatchRemoteControlType = useCallback((nextType: number | undefined) => {
    setImportBatchRemoteControlType(nextType);
    if (nextType === undefined) return;
    setImportPointDrafts((prev) => prev.map((item) => isRemoteControlBusinessType(item.business_type)
      ? { ...item, remote_control_type: nextType }
      : item));
  }, []);

  const applyImportBatchCommandExecutionMode = useCallback((nextMode: number | undefined) => {
    setImportBatchCommandExecutionMode(nextMode);
    if (nextMode === undefined) return;
    setImportPointDrafts((prev) => prev.map((item) => isRemoteControlBusinessType(item.business_type)
      ? { ...item, command_execution_mode: nextMode }
      : item));
  }, []);

  const handleImportPointIoaCategoryChange = useCallback(
    (key: string, nextCategory: IoaCategoryKey) => {
      setImportPointDrafts((prev) => {
        const usedIoas = new Set(points.map((point) => point.ioa));
        const currentDraft = prev.find((item) => item.key === key);

        prev.forEach((item) => {
          if (item.key !== key) {
            usedIoas.add(item.ioa);
          }
        });

        const nextDraftFields = resolveIoaCategoryChange({
          usedIoas,
          currentIoa: currentDraft?.ioa,
          currentCategory: currentDraft?.ioa_category,
          nextCategory,
        });

        return prev.map((item) =>
          item.key === key
            ? normalizeIec104FixedValueFields({
                ...item,
                ...nextDraftFields,
                business_type: getPointBusinessTypeByCategory(nextCategory),
              }, selectedSlaveStation)
            : item,
        );
      });
    },
    [points, selectedSlaveStation],
  );

  const handleImportPointIoaChange = useCallback(
    (key: string, nextValue: number | null) => {
      const normalizedValue = typeof nextValue === 'number' && Number.isFinite(nextValue) ? nextValue : 0;
      const current = importPointDrafts.find((item) => item.key === key);
      updateImportPointDraft(key, {
        ioa: normalizedValue,
        ioa_category: getIoaCategoryByIoa(nextValue),
        ...(current?.business_type ? {} : { business_type: getPointBusinessTypeByIoa(normalizedValue) }),
      });
    },
    [importPointDrafts, updateImportPointDraft],
  );

  const handleRemoveImportPointDraft = useCallback((key: string) => {
    setSelectedImportEndpointValues((prev) => prev.filter((value) => value !== key));
    setImportPointDrafts((prev) => prev.filter((item) => item.key !== key));
  }, []);

  const handleImportPointsSubmit = useCallback(async () => {
    if (!selectedConn || importSubmitting || importReadBlocked) return;
    if (importPointDrafts.length === 0) {
      messageApi.error('请选择需要导入的现有点位');
      return;
    }
    if (importValidation.errorCount > 0) {
      messageApi.error(`请先修正 ${importValidation.errorCount} 个导入错误`);
      return;
    }

    const existingTags = new Set(points.map((point) => point.tag.trim()));
    const existingIoas = new Set(points.map((point) => point.ioa));
    const importReservedTags = new Set(importReservedTagSet);
    const draftTags = new Set<string>();
    const draftIoas = new Set<number>();
    const normalizedPoints: Iec104Point[] = [];

    for (const draft of importPointDrafts) {
      const tag = draft.tag.trim();
      if (
        getImportedPointRouteDirection(draft.business_type, importStationRole) !== 'skip'
        && draft.sourceEndpoint.module_name === IEC104_MODULE_NAME
        && draft.sourceEndpoint.conn_name === selectedConn
      ) {
        messageApi.error(`来源点位 ${draft.sourceLabel} 属于当前 IEC104 连接，不能创建自环路由`);
        return;
      }
      if (!tag) {
        messageApi.error(`请完善来源点位 ${draft.sourceLabel} 的标签`);
        return;
      }
      if (!Number.isInteger(draft.ioa) || draft.ioa < 1 || draft.ioa > MAX_IOA) {
        messageApi.error(`点位 ${tag} 的 IOA 必须为 1 ~ ${MAX_IOA} 的整数`);
        return;
      }
      if (!draft.point_type) {
        messageApi.error(`请选择点位 ${tag} 的类型`);
        return;
      }
      if (existingTags.has(tag) || draftTags.has(tag)) {
        messageApi.error(`目标连接内标签 ${tag} 重复，请调整后再导入`);
        return;
      }
      if (importReservedTags.has(tag)) {
        messageApi.error(`标签 ${tag} 已被其他连接占用，请调整后再导入`);
        return;
      }
      if (existingIoas.has(draft.ioa) || draftIoas.has(draft.ioa)) {
        messageApi.error(`目标连接内 IOA ${draft.ioa} 重复，请调整后再导入`);
        return;
      }

      const engineeringFields = createIec104EngineeringFields(
        draft.point_type === POINT_TYPE_SINGLE
          ? DEFAULT_POINT_FORM_VALUES
          : {
            scale: resolveIec104PointDecimalText(draft, 'scale'),
            offset: resolveIec104PointDecimalText(draft, 'offset'),
            deadband: resolveIec104PointDecimalText(draft, 'deadband'),
          },
      );
      const fixedValueFields = normalizeIec104FixedValueFields(draft, selectedSlaveStation);
      normalizedPoints.push({
        tag,
        ioa: draft.ioa,
        point_type: draft.point_type,
        business_type: draft.business_type,
        remote_control_type: draft.remote_control_type || DEFAULT_REMOTE_CONTROL_FIELDS.remote_control_type,
        command_execution_mode: draft.command_execution_mode || DEFAULT_REMOTE_CONTROL_FIELDS.command_execution_mode,
        fixed_value_enabled: fixedValueFields.fixed_value_enabled,
        fixed_value: fixedValueFields.fixed_value,
        soe_enabled: false,
        ...engineeringFields,
      });
      draftTags.add(tag);
      draftIoas.add(draft.ioa);
    }

    setImportSubmitting(true);
    let newPoints: Iec104Point[] = [];
    let routesCreated = 0;
    let routesSkipped = 0;

    try {
      if (importPaged) {
        // 只核对本次要写入和引用的标签。所有核对均在停链及写入之前完成。
        const expected = new Map(importPointDrafts.map(item => [item.sourceValue, item.sourceEndpoint]));
        const endpointTags = [...new Set([...draftTags, ...importPointDrafts.map(item => item.sourceEndpoint.tag)])];
        const rows = await collectDataCenterPages(
          (offset, limit) => queryPointPage({ endpointTags, offset, limit }),
          () => !!pointTableOwner?.isCurrent(),
        );
        for (const row of rows) {
          if (row.connId !== selectedLink?.conn_id && draftTags.has(row.tag.trim())) {
            throw new Error('标签 ' + row.tag + ' 已被其他连接占用，请调整后再导入');
          }
          const key = row.connId + ':' + row.tag;
          const source = expected.get(key);
          if (source?.module_name === row.moduleName && source.conn_name === row.connName) expected.delete(key);
        }
        if (expected.size) throw new Error('来源连接或标签已变化，请重新选择来源点位');
      }
      newPoints = [...points, ...normalizedPoints];
      const importRoutes = buildImportedPointRoutes(
        importPointDrafts.map((draft) => ({
          source: draft.sourceEndpoint,
          targetTag: draft.tag.trim(),
          businessType: draft.business_type,
        })),
        {
          moduleName: IEC104_MODULE_NAME,
          connName: selectedConn,
        },
        { stationRole: importStationRole },
      );
      console.info('IEC104 导入自动路由方向已确定', {
        connName: selectedConn,
        stationRole: importStationRole,
        routes: importRoutes.map((route) => ({
          src: `${route.src.module_name}/${route.src.conn_name}/${route.src.tag}`,
          dst: `${route.dst.module_name}/${route.dst.conn_name}/${route.dst.tag}`,
        })),
      });
      routesSkipped = importPointDrafts.length - importRoutes.length;
      const restartResult = await runSelectedLinkStopped(async () => {
        const saveResult = await saveImportedPointsWithRoutes({
          routes: importRoutes,
          savePointTable: () => api.iec104UpsertPointTable(selectedConn, newPoints, true, writeGuard()),
          deleteRoutes: (routes) => api.dcDeleteRoutes(routes),
          saveRoutes: (routes) => api.dcUpsertRoutes(routes, false),
        });
        routesCreated = saveResult.routesCreated;
      });
      replacePoints(newPoints);
      setImportPointModalOpen(false);
      console.info('IEC104 从现有点位添加完成', {
        connName: selectedConn,
        pointCount: normalizedPoints.length,
        routeCount: routesCreated,
        skippedRouteCount: routesSkipped,
      });
      messageApi.success(
        routesCreated > 0
          ? `已导入 ${normalizedPoints.length} 个点位，并提交 ${routesCreated} 条 DataCenter 路由${routesSkipped > 0 ? `，跳过 ${routesSkipped} 个参数/未分类点位` : ''}`
          : routesSkipped > 0
            ? `已导入 ${normalizedPoints.length} 个点位，跳过 ${routesSkipped} 个参数/未分类点位，未创建对应路由`
            : `已导入 ${normalizedPoints.length} 个点位`,
      );
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动链路');
      }
    } catch (e) {
      const routeSaveError =
        e instanceof ImportedPointRoutesError
          ? e
          : e instanceof RuntimeRestartError && e.operationError instanceof ImportedPointRoutesError
            ? e.operationError
            : null;
      if (routeSaveError) {
        replacePoints(newPoints);
        console.error('IEC104 从现有点位添加时创建 DataCenter 路由失败，点表已保存', {
          connName: selectedConn,
          pointCount: normalizedPoints.length,
          error: routeSaveError.routeError,
        });
        messageApi.error(`点表已保存，路由创建失败: ${formatErrorText(routeSaveError.routeError)}`);
        if (e instanceof RuntimeRestartError) {
          messageApi.warning(`链路恢复启动失败: ${formatErrorText(e.restartError)}`);
        }
        return;
      }
      console.error('IEC104 从现有点位添加失败', {
        connName: selectedConn,
        error: e,
      });
      messageApi.error(`导入点位失败: ${e}`);
    } finally {
      setImportSubmitting(false);
    }
  }, [
    replacePoints,
    writeGuard,
    setImportPointModalOpen,
    importReadBlocked,
    importPaged,
    pointTableOwner,
    selectedLink?.conn_id,
    importPointDrafts,
    importSubmitting,
    importValidation.errorCount,
    importReservedTagSet,
    messageApi,
    points,
    runSelectedLinkStopped,
    selectedConn,
    importStationRole,
    selectedSlaveStation,
  ]);

  // ── Point Table Columns ──

  const batchPointPreviewColumns: ColumnsType<BatchPointDraft> = [
    {
      title: '行',
      dataIndex: 'sourceLine',
      key: 'sourceLine',
      width: 60,
    },
    {
      title: '点名',
      dataIndex: 'tag',
      key: 'tag',
      width: 220,
      ellipsis: true,
    },
    {
      title: 'IOA',
      dataIndex: 'ioa',
      key: 'ioa',
      width: 170,
      render: (ioa: number) => Number.isInteger(ioa) && ioa >= 1 && ioa <= MAX_IOA
        ? formatIoaDual(ioa)
        : String(ioa),
    },
    {
      title: '业务类别',
      dataIndex: 'ioa_category',
      key: 'ioa_category',
      width: 110,
      render: (category: IoaCategoryKey) => category === 'custom' ? '自定义' : getIoaCategoryLabel(category),
    },
    {
      title: '类型',
      dataIndex: 'point_type',
      key: 'point_type',
      width: 190,
      render: (value: number) => POINT_TYPE_LABELS[value] ?? `未知类型 (${value})`,
    },
    {
      title: '业务类型',
      dataIndex: 'business_type',
      key: 'business_type',
      width: 110,
      render: (value: number) => getPointBusinessTypeLabel(value),
    },
    {
      title: '遥控配置',
      key: 'remote_control',
      width: 250,
      render: (_value: unknown, record: BatchPointDraft) => isRemoteControlBusinessType(record.business_type)
        ? `${getRemoteControlTypeLabel(record.remote_control_type)} / ${getCommandExecutionModeLabel(record.command_execution_mode)}`
        : '-',
    },
    {
      title: '状态',
      key: 'status',
      render: (_value: unknown, record: BatchPointDraft) => {
        const issues = batchPointIssuesByLine.get(record.sourceLine) ?? [];
        return issues.length > 0
          ? <Text type="danger">{issues.join('；')}</Text>
          : <Tag color="success">可导入</Tag>;
      },
    },
  ];

  const rowAction = useCompleteAction(pointSource.run, (action: 'edit' | 'copy' | 'delete', tag: string) => {
    const originalIndex = points.findIndex(point => point.tag === tag);
    if (originalIndex < 0) return;
    if (action === 'edit') openEditPoint(originalIndex);
    else if (action === 'copy') openCopyPoint(originalIndex);
    else void handleDeletePoint(originalIndex);
  });
  const selectAllPoints = useCompleteAction(pointSource.run, () => {
    setSelectedPointTags(current => [...new Set([...current, ...sortedPoints.map(point => point.tag)])]);
  });
  const selectRange = useCompleteAction(pointSource.run, (start: string, end: string, checked: boolean) => {
    setSelectedPointTags(current => selectPointRange(sortedPoints, current, start, end, checked));
  });
  const selectRows = useCallback((tag: string, checked: boolean, anchor?: string) => {
    if (anchor !== undefined && anchor !== tag) {
      selectRange(anchor, tag, checked);
      return;
    }
    setSelectedPointTags(current => checked ? [...new Set([...current, tag])] : current.filter(item => item !== tag));
  }, [selectRange]);
  const showSimulation = useCompleteAction(pointSource.run, () => setSimulationModalOpen(true));
  const adjustIoa = useCompleteAction(pointSource.run, openIoaAdjustModal);
  const editBatch = useCompleteAction(pointSource.run, openBatchEditModal);
  const addFirstPoint = useCompleteAction(pointSource.run, openCreatePoint);
  const unassignedRoutes = routeEditor.error ? 0 : routeEditor.plan?.fillable ?? 0;
  const routeColumns = useMemo<ColumnsType<Iec104Point>>(() => {
    if (!routeOwner) return [];
    const routesFor = (point: Iec104Point) => routeIndex ? routeIndex.get(point.tag) ?? [] : undefined;
    return [
      {
        title: '路由状态', key: 'route_state', width: compact ? 94 : 108,
        render: (_, point) => <PointRouteState point={point} routes={routesFor(point)}
          row={routeDraft?.rows.get(point.tag)} conflict={routeConflicts?.get(point.tag)}
          failed={!!routeRead.error || !linksReady} />,
      },
      {
        title: '路由来源', key: 'route_source', width: routeDraft ? 384 : compact ? 170 : 222,
        render: (_, point) => {
          const routes = routesFor(point);
          if (routeDraft && routes && isRoutablePoint(point)) {
            return <EditableRouteSource key={point.tag} target={routeOwner} point={point} routes={routes}
              row={routeDraft.rows.get(point.tag)} disabled={!routeWritable || !!routeStale}
              realtime={realtimeEnabled && !routeSubmitting} unassigned={unassignedRoutes}
              onView={viewRoute} onChange={chooseRouteSource} onUndo={undoRoute}
              excluded={routeDraft.excluded?.has(point.tag)} onAllowMatch={allowRouteMatch} />;
          }
          return <PointRouteSource point={point} routes={routes} disabled={routeSubmitting || !linksReady}
            canEdit={routeWritable && !routeStale} onView={viewRoute} />;
        },
      },
      {
        title: '上送值预览', key: 'route_preview', align: 'right', width: 184,
        render: (_, point) => <PointReportPreview point={point} context={routePreview} />,
      },
    ];
  }, [routeOwner, routeIndex, routeRead.error, compact, routeDraft, routeWritable, linksReady,
    routeSubmitting, realtimeEnabled, chooseRouteSource, undoRoute, allowRouteMatch, routeStale, routeConflicts, viewRoute,
    routePreview, unassignedRoutes]);
  const pointColumns: ColumnsType<Iec104Point> = useMemo(() => {
    const tagColumn = {
      title: 'Tag (标签)',
      dataIndex: 'tag',
      key: 'tag',
      width: compact ? 136 : 180,
      fixed: leading,
      render: (value: string, record: Iec104Point) => realtimeConnId !== null
        && (!simulationUpdatesByTag.has(value) || (selectedSlaveStation && record.fixed_value_enabled === true))
        ? <span key={value} ref={observeTag} data-realtime-tag={value}><Text strong>{value}</Text></span>
        : <Text strong>{value}</Text>,
    };
    const ioaColumn = {
      title: 'IOA (信息体地址)',
      dataIndex: 'ioa',
      key: 'ioa',
      width: compact ? 184 : 230,
      sortOrder: routeEditing ? null : pointSort ?? null,
      render: (ioa: number, record: Iec104Point) => {
        const category = getIoaCategoryFilterByIoa(ioa);
        return (
          <Space size={6} wrap>
            {observeSimulation && <span ref={observeSimulation} data-realtime-tag={record.tag} />}
            <span>{`${ioa} (${formatIoaHex(ioa)})`}</span>
            <Tag color={category === 'unclassified' ? 'default' : 'blue'}>{getIoaCategoryLabel(category)}</Tag>
          </Space>
        );
      },
      sorter: !routeEditing,
    };
    const typeColumn = {
      title: '类型 (Type)',
      dataIndex: 'point_type',
      key: 'point_type',
      width: 220,
      render: (value: number) => POINT_TYPE_LABELS[value] ?? `未知类型 (${value})`,
    };
    const businessTypeColumn = {
      title: '业务类型',
      dataIndex: 'business_type',
      key: 'business_type',
      width: 110,
      render: (value: number) => getPointBusinessTypeLabel(value),
    };
    const remoteControlColumn = {
      title: '遥控配置',
      key: 'remote_control',
      width: 260,
      render: (_value: unknown, record: Iec104Point) => isRemoteControlBusinessType(record.business_type)
        ? (
            <Space size={4} wrap>
              <Tag color="blue">{getRemoteControlTypeLabel(record.remote_control_type)}</Tag>
              <Tag color="green">{getCommandExecutionModeLabel(record.command_execution_mode)}</Tag>
            </Space>
          )
        : '-',
    };
    const realtimeValueColumn = {
      title: selectedSlaveStation ? '上送值预览' : '实时值',
      key: 'realtime_value',
      align: 'right' as const,
      width: 160,
      render: (_value: unknown, record: Iec104Point) => (
        <RealtimeCell cells={realtimeCells} tag={record.tag} field="value">
          {(update, cellRevision) => {
            const display = resolveIec104RuntimeDisplay(
              record.tag,
              simulationUpdatesByTag,
              update,
              selectedSlaveStation && record.fixed_value_enabled === true,
            );
            const revision = display.simulated ? undefined : cellRevision;
            if (!selectedSlaveStation) return renderProtocolRealtimeValueCell(display.update, revision);

            const preview = resolveIec104SlaveReportPreview(record, display);
            if (record.fixed_value_enabled && preview) {
              return <Tooltip title="固定上报值">{renderProtocolRealtimePointValueCell(preview, undefined)}</Tooltip>;
            }
            return renderProtocolRealtimePointValueCell(preview ?? undefined, revision);
          }}
        </RealtimeCell>
      ),
    };
    const realtimeTimestampColumn = {
      title: selectedSlaveStation ? '源值时间' : '时间',
      key: 'realtime_ts',
      width: 130,
      render: (_value: unknown, record: Iec104Point) => (
        <RealtimeCell cells={realtimeCells} tag={record.tag} field="timestamp">
          {(update, cellRevision) => {
            const display = resolveIec104RuntimeDisplay(
              record.tag,
              simulationUpdatesByTag,
              update,
              selectedSlaveStation && record.fixed_value_enabled === true,
            );
            return renderProtocolRealtimeTimestampCell(
              display.update,
              display.simulated ? undefined : cellRevision,
            );
          }}
        </RealtimeCell>
      ),
    };
    const realtimeQualityColumn = {
      title: selectedSlaveStation ? '源值质量' : '质量',
      key: 'realtime_quality',
      width: 100,
      render: (_value: unknown, record: Iec104Point) => (
        <RealtimeCell cells={realtimeCells} tag={record.tag} field="quality">
          {(update, cellRevision) => {
            const display = resolveIec104RuntimeDisplay(
              record.tag,
              simulationUpdatesByTag,
              update,
              selectedSlaveStation && record.fixed_value_enabled === true,
            );
            return display.simulated
              ? <Tag color="warning">模拟</Tag>
              : renderProtocolRealtimeQualityCell(display.update, cellRevision);
          }}
        </RealtimeCell>
      ),
    };
    const fixedValueColumn = {
      title: '固定上报值',
      key: 'fixed_value',
      width: 170,
      render: (_value: unknown, record: Iec104Point) => selectedSlaveStation && record.fixed_value_enabled
        ? <Tooltip title="报文直接发送此固定值，倍率、偏移及临时模拟值不生效；源值时间和品质不代表固定报文。"><Tag color="magenta">固定：{record.fixed_value ?? 0}</Tag></Tooltip>
        : <Text type="secondary">{canUseIec104FixedValue(record, selectedSlaveStation) ? '关闭' : '不适用'}</Text>,
    };
    const soeColumn = {
      title: 'SOE',
      key: 'soe_enabled',
      width: 75,
      render: (_value: unknown, record: Iec104Point) => {
        if (!canUseIec104Soe(record, selectedSlaveStation)) return <Text type="secondary">不适用</Text>;
        return record.soe_enabled === false ? <Text type="secondary">关闭</Text> : <Tag color="blue">开启</Tag>;
      },
    };
    const actionColumn = {
      title: '操作',
      key: 'action',
      width: 108,
      fixed: trailing,
      render: (_value: unknown, record: Iec104Point) => {
        return (
          <Space size={2}>
            <Tooltip title="编辑点位">
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                aria-label={`编辑点位 ${record.tag}`}
                disabled={pointActionsDisabled}
                onClick={() => rowAction('edit', record.tag)}
              />
            </Tooltip>
            <Tooltip title="复制点位">
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                aria-label={`复制点位 ${record.tag}`}
                disabled={pointActionsDisabled}
                onClick={() => rowAction('copy', record.tag)}
              />
            </Tooltip>
            <Popconfirm title="确认删除该点位？" disabled={pointActionsDisabled} okButtonProps={{ disabled: pointActionsDisabled }} onConfirm={() => rowAction('delete', record.tag)}>
              <Tooltip title="删除点位">
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  aria-label={`删除点位 ${record.tag}`}
                  disabled={pointActionsDisabled}
                />
              </Tooltip>
            </Popconfirm>
          </Space>
        );
      },
    };

    if (pointTableView === 'runtime') {
      return [tagColumn, ioaColumn, realtimeValueColumn, realtimeTimestampColumn, realtimeQualityColumn, businessTypeColumn, typeColumn, remoteControlColumn];
    }

    if (routeEditing) return [tagColumn, ioaColumn, ...routeColumns, businessTypeColumn, typeColumn];
    return [
      tagColumn,
      ioaColumn,
      ...routeColumns,
      typeColumn,
      businessTypeColumn,
      remoteControlColumn,
      ...(selectedSlaveStation ? [fixedValueColumn, soeColumn] : []),
      {
        title: 'Scale',
        dataIndex: 'scale_decimal',
        key: 'scale',
        align: 'right' as const,
        width: 100,
        render: (_value: string, record: Iec104Point) =>
          formatDecimalDisplay(resolveIec104PointDecimalText(record, 'scale')),
      },
      {
        title: 'Offset',
        dataIndex: 'offset_decimal',
        key: 'offset',
        align: 'right' as const,
        width: 100,
        render: (_value: string, record: Iec104Point) =>
          formatDecimalDisplay(resolveIec104PointDecimalText(record, 'offset')),
      },
      {
        title: 'Deadband',
        dataIndex: 'deadband_decimal',
        key: 'deadband',
        align: 'right' as const,
        width: 110,
        render: (_value: string, record: Iec104Point) =>
          formatDecimalDisplay(resolveIec104PointDecimalText(record, 'deadband')),
      },
      actionColumn,
    ];
  }, [
    pointActionsDisabled,
    compact,
    leading,
    trailing,
    rowAction,
    realtimeConnId,
    routeEditing,
    routeColumns,
    pointTableView,
    pointSort,
    observeSimulation,
    observeTag,
    realtimeCells,
    simulationUpdatesByTag,
    selectedSlaveStation,
  ]);

  const windowColumns = useWindowColumns(pointColumns, pointWindow.binding);
  const selectedRowKeys = useMemo(() => selectedPointTags.map(pointKey), [selectedPointTags]);
  const handlePointSelectionChange = useCallback((keys: string[]) => {
    setSelectedPointTags(keys.map(decodePointTag).filter((tag): tag is string => tag !== undefined));
  }, []);
  const pointTableEmptyText = useMemo(() => {
    if (!pointTableReady) return pointTableError ? '点表读取失败' : '正在读取点表';
    if (!linksReady) return '连接列表待确认';
    if (activeRouteFilter && routeRead.loading) return '正在核对路由…';
    if (activeRouteFilter && routeRead.error) return '路由筛选结果待核对';
    if (pointCount > 0) {
      return <Space direction="vertical" size={4}><Text type="secondary">没有符合当前筛选条件的点位</Text>{hasPointFilters ? <Button type="link" size="small" onClick={clearPointFilters}>清除筛选</Button> : null}</Space>;
    }
    return <Space direction="vertical" size={6}><Text type="secondary">暂无点位</Text><Button type="primary" size="small" icon={<PlusOutlined />} disabled={pointActionsDisabled} onClick={addFirstPoint}>添加第一点位</Button></Space>;
  }, [pointCount, hasPointFilters, clearPointFilters, pointTableReady, pointTableError, linksReady, pointActionsDisabled,
    addFirstPoint, activeRouteFilter, routeRead.loading, routeRead.error]);

  const importPointColumns: ColumnsType<ImportedPointDraft> = [
    {
      title: '来源点位',
      dataIndex: 'sourceLabel',
      key: 'sourceLabel',
      width: importLayout.compact ? 160 : 280,
      fixed: importLayout.leading,
      ellipsis: true,
      render: (value: string) => <Text>{value}</Text>,
    },
    {
      title: 'Tag',
      dataIndex: 'tag',
      key: 'tag',
      width: 180,
      render: (value: string, record) => (
        <Input
          size="small"
          value={value}
          status={importValidation.cellIssues.has(`${record.key}:tag`) ? 'error' : undefined}
          disabled={importSubmitting}
          onChange={(event) => updateImportPointDraft(record.key, { tag: event.target.value })}
        />
      ),
    },
    {
      title: 'IOA 业务类别',
      dataIndex: 'ioa_category',
      key: 'ioa_category',
      width: 180,
      render: (value: IoaCategoryKey, record) => (
        <Select
          size="small"
          style={{ width: '100%' }}
          value={value}
          disabled={importSubmitting}
          options={IOA_CATEGORY_FORM_OPTIONS}
          onChange={(nextValue) => handleImportPointIoaCategoryChange(record.key, nextValue as IoaCategoryKey)}
        />
      ),
    },
    {
      title: 'IOA',
      dataIndex: 'ioa',
      key: 'ioa',
      width: 120,
      render: (value: number, record) => (
        <IoaInput
          size="small"
          min={1}
          max={MAX_IOA}
          precision={0}
          style={{ width: '100%' }}
          value={value}
          inputHex={ioaInputHex}
          status={importValidation.cellIssues.has(`${record.key}:ioa`) ? 'error' : undefined}
          disabled={importSubmitting}
          onChange={(nextValue) => handleImportPointIoaChange(record.key, nextValue)}
        />
      ),
    },
    {
      title: '类型',
      dataIndex: 'point_type',
      key: 'point_type',
      width: 220,
      render: (value: number, record) => (
        <Select
          size="small"
          style={{ width: '100%' }}
          value={value}
          status={importValidation.cellIssues.has(`${record.key}:point_type`) ? 'error' : undefined}
          disabled={importSubmitting}
          options={Object.entries(POINT_TYPE_LABELS).map(([pointType, label]) => ({
            value: Number(pointType),
            label,
          }))}
          onChange={(nextValue) => updateImportPointDraft(record.key, {
            point_type: nextValue,
            ...(nextValue === POINT_TYPE_SINGLE ? DEFAULT_POINT_ENGINEERING_FIELDS : {}),
          })}
        />
      ),
    },
    {
      title: '业务类型',
      dataIndex: 'business_type',
      key: 'business_type',
      width: 130,
      render: (value: number, record) => (
        <Select
          size="small"
          style={{ width: '100%' }}
          value={value}
          disabled={importSubmitting}
          options={POINT_BUSINESS_TYPE_OPTIONS}
          onChange={(nextValue) => updateImportPointDraft(record.key, { business_type: nextValue })}
        />
      ),
    },
    {
      title: '遥控类型',
      dataIndex: 'remote_control_type',
      key: 'remote_control_type',
      width: 210,
      render: (value: number, record) => isRemoteControlBusinessType(record.business_type) ? (
        <Select
          size="small"
          style={{ width: '100%' }}
          value={value || DEFAULT_REMOTE_CONTROL_FIELDS.remote_control_type}
          disabled={importSubmitting}
          options={REMOTE_CONTROL_TYPE_OPTIONS}
          onChange={(nextValue) => updateImportPointDraft(record.key, { remote_control_type: nextValue })}
        />
      ) : '-',
    },
    {
      title: '执行方式',
      dataIndex: 'command_execution_mode',
      key: 'command_execution_mode',
      width: 210,
      render: (value: number, record) => isRemoteControlBusinessType(record.business_type) ? (
        <Select
          size="small"
          style={{ width: '100%' }}
          value={value || DEFAULT_REMOTE_CONTROL_FIELDS.command_execution_mode}
          disabled={importSubmitting}
          options={COMMAND_EXECUTION_MODE_OPTIONS}
          onChange={(nextValue) => updateImportPointDraft(record.key, { command_execution_mode: nextValue })}
        />
      ) : '-',
    },
    {
      title: 'Scale',
      dataIndex: 'scale_decimal',
      key: 'scale',
      width: 110,
      render: (value: string, record) => (
        <InputNumber<string>
          stringMode
          size="small"
          step={0.01}
          style={{ width: '100%' }}
          value={value}
          status={importValidation.cellIssues.has(`${record.key}:scale`) ? 'error' : undefined}
          disabled={importSubmitting || record.point_type === 2}
          onChange={(nextValue) =>
            updateImportPointDraft(record.key, {
              ...createIec104EngineeringFieldPatch('scale', nextValue ?? ''),
            })
          }
        />
      ),
    },
    {
      title: 'Offset',
      dataIndex: 'offset_decimal',
      key: 'offset',
      width: 110,
      render: (value: string, record) => (
        <InputNumber<string>
          stringMode
          size="small"
          step={0.01}
          style={{ width: '100%' }}
          value={value}
          status={importValidation.cellIssues.has(`${record.key}:offset`) ? 'error' : undefined}
          disabled={importSubmitting || record.point_type === 2}
          onChange={(nextValue) =>
            updateImportPointDraft(record.key, {
              ...createIec104EngineeringFieldPatch('offset', nextValue ?? ''),
            })
          }
        />
      ),
    },
    {
      title: 'Deadband',
      dataIndex: 'deadband_decimal',
      key: 'deadband',
      width: 120,
      render: (value: string, record) => (
        <InputNumber<string>
          stringMode
          size="small"
          step={0.01}
          style={{ width: '100%' }}
          value={value}
          status={importValidation.cellIssues.has(`${record.key}:deadband`) ? 'error' : undefined}
          disabled={importSubmitting || record.point_type === 2}
          onChange={(nextValue) =>
            updateImportPointDraft(record.key, {
              ...createIec104EngineeringFieldPatch('deadband', nextValue ?? ''),
            })
          }
        />
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 72,
      fixed: importLayout.trailing,
      render: (_: unknown, record) => (
        <Button
          type="link"
          size="small"
          danger
          icon={<DeleteOutlined />}
          aria-label={`移除导入点位 ${record.sourceLabel}`}
          disabled={importSubmitting}
          onClick={() => handleRemoveImportPointDraft(record.key)}
        />
      ),
    },
  ];

  // ── Render ──

  const stateInfo = STATE_MAP[selectedLink?.state ?? 0] ?? STATE_MAP[0];
  const modeStatus = online && linksReady ? selectedLink?.mode_status : null;
  const modeDisabledReason = online && linksReady && selectedLink ? onlineModeLockReason(selectedLink) : null;
  const retryPointRead = selectedConn && linksReady && !writing ? () => void loadPoints(selectedConn) : undefined;
  const retrySimulationRead = selectedConn && !pointWriteBlocked && !simulationLoading && !writing
    ? () => void readSimulation(selectedConn, simulationModalOpen ? undefined : simulationTags) : undefined;
  const simulationReadState = selectedSlaveStation && (
    <RemoteReadState label="IEC104 模拟值" compact loading={snapshotLoading} error={snapshotError}
      stale={!!activeSimulationSnapshot?.points.length} onRetry={retrySimulationRead} />
  );
  const listReadError = !linksReady && (
    <RemoteReadState label="IEC104 连接列表" compact loading={loading} error={refreshError}
      stale={links.length > 0} onRetry={writing ? undefined : () => void refreshLinks()} />
  );

  return (
    <div className="protocol-page iec104-page">
      {contextHolder}
      {routeOwner && routeEditor.detail && <RouteDetails key={routeEditor.detail.point.tag}
        target={routeOwner} point={routeEditor.detail.point} preview={routePreview}
        routes={routeEditor.detail.before} initial={routeEditor.detail.initial}
        busy={pointSource.preparing} editable={(routeWritable || pointSource.preparing) && !routeStale}
        joinDraft={routeEditing || !!routeEditor.retained}
        onStage={after => {
          rememberPointPosition();
          if (routeEditor.detail) routeEditor.stageDetail(routeEditor.detail, after);
        }}
        onClose={routeEditor.closeDetail} />}
      {routeOwner && routeDraft && routeEditor.matching && <StationRouteMatcher
        target={routeOwner} draft={routeDraft} points={points} index={fullRoutes.index}
        disabled={!routeWritable || !!routeEditor.error} hiddenCount={hiddenSelectedPointCount}
        onApply={routeEditor.applyMatch} onClose={() => routeEditor.setMatching(false)} />}
      {routeOwner && routeEditor.review && routeDraft && <RouteReview
        target={routeOwner} generation={selectedLink?.runtime_generation}
        changes={routeEditor.plan?.changes ?? []} total={routeDraft.targets.length}
        error={routeEditor.error || fullRoutes.error} reading={!routeEditor.plan && !fullRoutes.error}
        hiddenCount={hiddenSelectedPointCount} busy={routeSubmitting} allowed={routeEditor.canSubmit}
        onClose={() => routeEditor.setReview(false)} onSubmit={() => void routeEditor.submit()} />}
      {modeRequest && selectedLink && online && <CommunicationModeDialog
        request={modeRequest}
        current={selectedLink}
        ready={linksReady}
        onWriting={busy => setRuntimeAction(previous => busy ? 'mode' : previous === 'mode' ? null : previous)}
        onRefresh={() => refreshLinks({ silent: true })}
        onClose={() => {
          setModeRequest(null);
          if (selectedLink.runtime_generation === modeRequest.link.runtime_generation
            && getModuleOpsConnectionChange().revision === modeRequest.revision) {
            modeFocusRef.current = modeRequest.action.mode;
            setConnectionDetailsOpen(true);
          } else connectionDetailsRef.current?.focus();
        }}
      />}

      <ProtocolReadBoundary
        label="IEC104 连接列表" loading={loading} error={refreshError} hasData={links.length > 0}
        lastRefreshAt={lastRefreshAt} onRetry={writing ? undefined : () => void refreshLinks()}
      >
      {realtimeError && (
        <RemoteReadState label="IEC104 实时数据" compact loading={realtimeLoading} error={realtimeError}
          stale={Object.keys(realtimeByTag).length > 0} onRetry={retryRealtime} />
      )}
      {currentView === 'soe' && selectedConn && (
        <RemoteReadState label="IEC104 点表" compact loading={pointsLoading || !pointTableOwner}
          error={pointTableError} stale={pointCount > 0} onRetry={retryPointRead} />
      )}
      {realtimeConnId !== null && !simulationModalOpen && snapshotError && simulationReadState}

      {currentView === 'config' ? (
        <section ref={measureWorkspace} className="iec104-point-workspace">
          <div className="iec104-current-connection">
            <div className="iec104-current-connection-name">
              <Text type="secondary">当前连接</Text>
              {selectedLink ? <Iec104ConnectionStatusDot color={getConnectionStateColor(selectedLink)} label={getConnectionStateLabel(selectedLink)} /> : null}
              <Text strong ellipsis={{ tooltip: true }}>{selectedConn ?? (loading ? '正在读取连接' : '尚未选择')}</Text>
            </div>
            <Button size="small" icon={<LinkOutlined />} aria-haspopup="dialog" disabled={connectionActionsDisabled} onClick={() => {
              setConnectionDetailsOpen(false);
              setPointDeleteConfirmMode(null);
              setConnectionPickerOpen(true);
            }}>切换连接</Button>
            {selectedLink?.config ? (
              <Popover
                title={selectedLink.config.conn_name}
                styles={{ root: { maxWidth: 'calc(100vw - 16px)', overflowWrap: 'anywhere' } }}
                trigger="click"
                placement="bottomLeft"
                open={connectionDetailsOpen}
                onOpenChange={setConnectionDetailsOpen}
                afterOpenChange={shown => {
                  const mode = modeFocusRef.current;
                  if (!shown || mode == null) return;
                  modeFocusRef.current = null;
                  // 切换成功后原按钮可能已消失，避免把焦点转给反向操作。
                  const original = modeActionsRef.current?.querySelector<HTMLButtonElement>(`button[data-mode="${mode}"]:not(:disabled)`);
                  (original ?? connectionDetailsRef.current)?.focus();
                }}
                content={
                  <div className="iec104-connection-details">
                    <Descriptions size="small" column={1} colon={false}>
                      <Descriptions.Item label="链路状态"><Tag color={stateInfo.color}>{stateInfo.label}</Tag></Descriptions.Item>
                      <Descriptions.Item label="TCP 会话"><Iec104ConnectionStatusDot color={getConnectionStateColor(selectedLink)} label={getConnectionStateLabel(selectedLink)} /></Descriptions.Item>
                      <Descriptions.Item label="站点角色">{getRoleLabel(selectedLink)}</Descriptions.Item>
                      <Descriptions.Item label="配置模式">{communicationModeLabel(selectedLink.config.communication_mode)}</Descriptions.Item>
                      {online && <Descriptions.Item label="当前运行模式">{linksReady ? activeModeLabel(modeStatus) : '未知，读取失败'}</Descriptions.Item>}
                      {modeStatus && <Descriptions.Item label="最近自动切换">{lastAutomaticSwitchLabel(modeStatus)}</Descriptions.Item>}
                      {modeStatus && <Descriptions.Item label="兼容处理次数">{modeCountsLabel(modeStatus)}</Descriptions.Item>}
                      <Descriptions.Item label="公共地址 (CA)">{selectedLink.config.ca}</Descriptions.Item>
                      {selectedLink.config.role !== ROLE_CLIENT ? <Descriptions.Item label="本地端点">{formatEndpoint(selectedLink.config.local)}</Descriptions.Item> : null}
                      {selectedLink.config.role !== ROLE_SERVER ? <Descriptions.Item label="远程端点">{formatEndpoint(selectedLink.config.remote)}</Descriptions.Item> : null}
                    </Descriptions>
                    {modeStatus && <Text type="secondary">记录范围为本次 IEC104 模块运行期间，时间为北京时间。</Text>}
                    <CapabilityGate need="runtime.control">
                      {modeDisabledReason ? <Text type="secondary">{modeDisabledReason}</Text> : modeStatus && (
                        <div ref={modeActionsRef} className="iec104-connection-actions" role="group" aria-label="切换通信模式">
                          {communicationModeActions(selectedLink).map(action => (
                            <Button key={action.mode} data-mode={action.mode} size="small" disabled={switching || connectionActionsDisabled}
                              onClick={() => {
                                const device = getModuleOpsConnectionChange();
                                if (device.pending || !pointTableOwner?.isCurrent()) return;
                                setConnectionDetailsOpen(false);
                                setModeRequest({ link: selectedLink, action, revision: device.revision });
                              }}>{action.label}</Button>
                          ))}
                        </div>
                      )}
                    </CapabilityGate>
                    <details>
                      <summary>更多连接参数</summary>
                      <Descriptions size="small" column={1} colon={false}>
                        <Descriptions.Item label="源地址 (OA)">{selectedLink.config.oa}</Descriptions.Item>
                        {selectedLink.config.role === ROLE_SERVER ? <Descriptions.Item label="允许的主站 IP">{formatAllowedClientIp(selectedLink.config.remote)}</Descriptions.Item> : null}
                        <Descriptions.Item label="传输控制参数">{formatApci(selectedLink.config.apci)}</Descriptions.Item>
                        <Descriptions.Item label="对时标签">{selectedLink.config.time_sync_tag || '-'}</Descriptions.Item>
                      </Descriptions>
                    </details>
                    {selectedLink.last_error ? <Alert type="error" showIcon title="最近错误" description={selectedLink.last_error} /> : null}
                    <div className="iec104-connection-actions">
                      <Button size="small" icon={<EditOutlined />} disabled={connectionActionsDisabled || selectedLink.state === 3} onClick={openEditLink}>
                        编辑配置
                      </Button>
                      <CapabilityGate need="runtime.control">
                        {selectedLink.state === 2 ? (
                          <Popconfirm
                            key={JSON.stringify([selectedLink.conn_id, selectedConn, linkGeneration])}
                            title="确认停止链路？"
                            description="停止后将断开 IEC104 会话。"
                            onConfirm={() => void handleStopLink()}
                            disabled={connectionActionsDisabled}
                            okButtonProps={{ disabled: connectionActionsDisabled }}
                          >
                            <Button danger size="small" icon={<DisconnectOutlined />} disabled={connectionActionsDisabled} loading={runtimeAction === 'stop'}>停止链路</Button>
                          </Popconfirm>
                        ) : (
                          <Button size="small" icon={<LinkOutlined />} disabled={selectedLink.state !== 1 || connectionActionsDisabled} loading={runtimeAction === 'start'} onClick={() => void handleStartLink()}>启动链路</Button>
                        )}
                        <Button size="small" icon={<ClockCircleOutlined />} disabled={selectedLink.state !== 2 || actionsDisabled} onClick={() => void handleTimeSync()}>手工对时</Button>
                      </CapabilityGate>
                    </div>
                  </div>
                }
              >
                <Button ref={connectionDetailsRef} size="small" type="text" aria-expanded={connectionDetailsOpen}>连接详情</Button>
              </Popover>
            ) : null}
          </div>
          <div className="iec104-point-toolbar">
            <div ref={pointHeading} tabIndex={-1} className="iec104-point-heading">
              <Text strong>点表</Text>
              {routeView && !desktopRuntime && realtimeEnabled && <Text type="secondary">浏览器演示值</Text>}
              {pointTableReady ? <Text type="secondary">{routeDraft ? '本次 ' + routeDraft.targets.length + ' 个点位'
                : activeRouteFilter && (fullRoutes.error || filteringRoutes) ? (fullRoutes.error ? '路由待核对' : '正在筛选…')
                : hasPointFilters ? `显示 ${pointWindow.count}/${pointCount} 个点位` : `${pointCount} 个点位`}</Text> : null}
              {pointTableView === 'runtime' && realtimeLoading && selectedConn ? <Text type="secondary">实时数据连接中</Text> : null}
            </div>
            {routeDraft && <div className="iec104-point-search iec104-draft-search">
              <Input allowClear size="small" prefix={<SearchOutlined />} value={draftSearch}
                placeholder="搜索 Tag、IOA 或来源" aria-label="搜索草稿中的点或来源"
                onChange={event => setDraftSearch(event.target.value)} />
              <Select<DraftFilter> value={draftFilter} onChange={setDraftFilter} size="small" style={{ width: 136 }}
                aria-label="筛选路由草稿" options={[
                  { value: 'all', label: '全部所选点' }, { value: 'edited', label: '已编辑' },
                  { value: 'attention', label: '冲突或待补全' }, { value: 'multiple', label: '原有多来源' },
                  { value: 'unbound', label: '原来未配置' }, { value: 'excluded', label: '已撤销匹配' },
                ]} />
              <Text type="secondary">显示 {displayedPoints.length} 个，筛选不改变匹配和保存范围</Text>
            </div>}
            {pointTableReady && !routeEditing ? (
              <div className="iec104-point-search">
                <Input
                  allowClear
                  size="small"
                  prefix={<SearchOutlined />}
                  placeholder="搜索 Tag 或 IOA"
                  aria-label="搜索 Tag 或 IOA"
                  value={pointSearch}
                  disabled={pointCount === 0 || pointSource.preparing}
                  onChange={(event) => setPointSearch(event.target.value)}
                />
                <Button
                  size="small"
                  icon={<FilterOutlined />}
                  type={filterExpanded || hasPointFilters ? 'default' : 'text'}
                  aria-expanded={filterExpanded}
                  onClick={() => setFilterExpanded((expanded) => !expanded)}
                >
                  筛选{pointFilterCount > 0 ? ` (${pointFilterCount})` : ''}
                </Button>
              </div>
            ) : null}
            {pointTableReady && !routeEditing ? (
              <div className="iec104-point-commands">
                <Segmented<'config' | 'runtime'>
                  size="small"
                  disabled={pointSource.preparing}
                  value={pointTableView}
                  options={[{ label: '配置视图', value: 'config' }, { label: '运行视图', value: 'runtime' }]}
                  onChange={setPointTableView}
                />
                {routeView && <Tooltip title={activeRouteFilter === 'missing' ? '重读路由及目的端快照' : '重读当前连接的路由'}>
                  <Button type="text" size="small" icon={<ReloadOutlined />} aria-label="刷新路由"
                    loading={routeRead.loading} disabled={!routeReader || !pointCount || writing} onClick={routeRead.refresh} />
                </Tooltip>}
                <Button
                  size="small"
                  icon={<ThunderboltOutlined />}
                  disabled={pointActionsDisabled}
                  onClick={showSimulation}
                >
                  模拟数据
                </Button>
                {pointTableView === 'config' ? (
                  <>
                    <Popconfirm
                      title={pointDeleteConfirmMode === 'all' ? '确认删除全部点位？' : '确认删除选中点位？'}
                      description={pointDeleteConfirmMode === 'all'
                        ? `当前连接的 ${pointCount} 个点位将被清空`
                        : `当前选中的 ${selectedPointTags.length} 个点位将被删除${hiddenSelectedPointCount > 0 ? `，其中 ${hiddenSelectedPointCount} 个不在当前筛选结果中` : ''}`}
                      open={pointDeleteConfirmMode !== null && !pointDeleteConfirmDisabled}
                      okButtonProps={{ disabled: pointDeleteConfirmDisabled }}
                      onConfirm={handlePointDeleteConfirm}
                      onCancel={() => setPointDeleteConfirmMode(null)}
                    >
                      <Dropdown
                        menu={{ items: pointDeleteMenuItems, onClick: handlePointDeleteMenuClick }}
                        trigger={['click']}
                        placement="bottomRight"
                        arrow
                        disabled={pointDeleteDisabled}
                      >
                        <Button danger size="small" icon={<DeleteOutlined />} disabled={pointDeleteDisabled}>
                          删除点位
                        </Button>
                      </Dropdown>
                    </Popconfirm>
                    <Dropdown
                      menu={{ items: pointAddMenuItems, onClick: handlePointAddMenuClick }}
                      trigger={['click']}
                      placement="bottomRight"
                      arrow
                      disabled={pointAddDisabled}
                    >
                      <Button type="primary" size="small" icon={<PlusOutlined />} disabled={pointAddDisabled}>
                        添加点位
                      </Button>
                    </Dropdown>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
          {pointTableReady && pointTableView === 'config' && (showPointSelectionActions || ioaConfigDraft || batchEditConfigDraft
            || (routeView && (routeEditing || routeEditor.retained))) ? (
            <div className="iec104-point-selection">
              {!routeEditing && showPointSelectionActions ? <Text type="secondary">
                已选 {selectedPointTags.length} 个{hiddenSelectedPointCount > 0 ? ` · 筛选外 ${hiddenSelectedPointCount} 个` : ''}
              </Text> : null}
              {routeView && (showPointSelectionActions || routeEditing || routeEditor.retained) && <PointRouteToolbar
                editor={routeEditor} hidden={hiddenSelectedPointCount} busy={routeSubmitting}
                selected={selectedPointTags} beforeBegin={rememberPointPosition}
                disabled={!routeWritable || (!routeEditing && pointActionsDisabled)} />}
              {!routeEditing && (showPointSelectionActions || ioaConfigDraft) ? (
                <Button size="small" icon={<ThunderboltOutlined />} disabled={pointActionsDisabled} onClick={adjustIoa}>
                  IOA 调整{ioaConfigDraft ? ' · 有草稿' : ''}
                </Button>
              ) : null}
              {!routeEditing && (showPointSelectionActions || batchEditConfigDraft) ? (
                <Button size="small" icon={<EditOutlined />} disabled={pointActionsDisabled} onClick={editBatch}>
                  批量编辑{batchEditConfigDraft ? ' · 有草稿' : ''}
                </Button>
              ) : null}
              {!routeEditing && showPointSelectionActions && <Button type="text" size="small"
                disabled={pointActionsDisabled} onClick={() => setSelectedPointTags([])}>取消选择</Button>}
            </div>
          ) : null}
          {pointTableReady && filterExpanded && !routeEditing ? (
            <div className="protocol-point-filter-panel" id="iec104-point-filters">
              <Select<IoaCategoryFilterKey>
                allowClear
                size="small"
                placeholder="全部 IOA 类别"
                value={ioaCategoryFilter}
                options={IOA_CATEGORY_FILTER_OPTIONS}
                onChange={setIoaCategoryFilter}
                disabled={pointCount === 0 || pointSource.preparing}
                className="iec104-point-filter-select"
              />
              <Select<number>
                allowClear
                size="small"
                placeholder="全部编码类型"
                value={pointTypeFilter}
                options={Object.entries(POINT_TYPE_LABELS).map(([value, label]) => ({ value: Number(value), label }))}
                onChange={setPointTypeFilter}
                disabled={pointCount === 0 || pointSource.preparing}
                className="iec104-point-filter-select"
              />
              {routeView && <Select<PointRouteFilter> allowClear size="small" placeholder="全部路由状态"
                aria-label="筛选路由状态" value={activeRouteFilter}
                options={[
                  { value: 'unbound', label: '未配置' },
                  { value: 'bound', label: '已配置' },
                  { value: 'multiple', label: '多个来源' },
                  ...(realtimeEnabled ? [{ value: 'missing' as const, label: '已配无值（快照）' }] : []),
                ]}
                onChange={value => value ? filterRoutes(value) : setRouteFilter(undefined)}
                disabled={!routeReader || !pointCount || pointSource.preparing} className="iec104-point-filter-select" />}
              <Button type="text" size="small" icon={<ClearOutlined />} disabled={!hasPointFilters || pointSource.preparing} onClick={clearPointFilters}>清除筛选</Button>
            </div>
          ) : null}
          {routeView && activeRouteFilter === 'missing' && !routeEditing && <Text type="secondary" className="iec104-route-hint">
            按筛选时的目的端快照列出已配无值点，预览继续实时更新。点击「刷新路由」重新筛选。
          </Text>}
          {routeEditing && (routeEditor.failure || routeEditor.error) && <Alert showIcon type={routeEditor.finished ? 'info' : 'error'}
            title={routeEditor.finished ? '已重新读取，当前来源与草稿一致，可以完成核对。' : routeEditor.failure || routeEditor.error}
            description={!routeEditor.finished && routeEditor.failure && routeEditor.error}
            action={<Button size="small" loading={routeRead.loading} disabled={routeSubmitting} onClick={routeRead.refresh}>重新核对路由</Button>} />}
          {selectedConn === null ? (
            <div className="iec104-point-empty">
              <Text type="secondary">{loading ? '正在读取连接' : '创建或选择连接后查看点表'}</Text>
              {!loading && links.length === 0 && !refreshError ? <Button type="primary" size="small" icon={<PlusOutlined />} disabled={connectionActionsDisabled} onClick={openCreateLink}>新增连接</Button> : null}
            </div>
          ) : (
            <ProtocolReadBoundary
              label="IEC104 点表" loading={pointsLoading || !pointTableOwner}
              error={pointTableError} hasData={pointCount > 0} onRetry={retryPointRead}
            >
              <RemoteReadState compact label="点表分页" loading={pointWindow.loading} error={pointWindow.error} onRetry={retryPointRead} />
              <RemoteReadState compact label="完整点表" loading={pointSource.preparing} error={pointSource.error} onRetry={retryPointRead} />
              {routeView && <RemoteReadState compact label={activeRouteFilter === 'missing' ? '路由及目的端快照' : '路由'}
                loading={routeRead.loading && (!!activeRouteFilter || routeEditing)} error={routeRead.error}
                onRetry={writing ? undefined : routeRead.refresh} />}
              <Iec104PointTable
                key={JSON.stringify([pointWindow.key, selectedConn, linkGeneration, routeEditing])}
                binding={pointWindow.binding}
                restoreScroll={restorePointScroll}
                columns={windowColumns}
                points={displayedPoints}
                rowKey={iec104RowKey}
                isPlaceholder={isEmptyRow}
                selectAll={pointSource.read ? selectAllPoints : undefined}
                selectRows={selectRows}
                onSort={pointSource.preparing || routeEditing ? undefined : setPointSort}
                selectedTags={pointTableReady ? selectedRowKeys : []}
                selectionEnabled={!pointWriteBlocked && pointTableView === 'config' && !routeEditing}
                onSelectionChange={handlePointSelectionChange}
                loading={pointsLoading}
                runtime={pointTableView === 'runtime'}
                routeEditing={routeEditing}
                emptyText={routeEditing ? '没有符合当前筛选的草稿点位' : pointTableEmptyText}
              />
            </ProtocolReadBoundary>
          )}
        </section>
      ) : currentView === 'soe' ? (
        <ResizableSplit
          className="protocol-config-view protocol-soe-view"
          orientation="horizontal"
          defaultSize={260}
          minSize={220}
          maxSize={420}
          storageKey="mskdsp.layout.iec104.soe"
        >
          <ProtocolConnectionList
            title="连接列表"
            addButtonText="新增连接"
            width="100%"
            loading={loading}
            links={links}
            selectedConn={selectedConn}
            actionsDisabled={actionsDisabled}
            getItemActionsDisabled={(item) => item.state === 3}
            onSelect={setSelectedConn}
            onCreate={openCreateLink}
            onCopy={(connName) => void handleCopyLink(connName)}
            onDelete={handleDeleteLink}
            onRefresh={() => void refreshLinks()}
            getStateColor={(item) => LIST_STATE_COLOR_MAP[item.state] ?? '#8c8c8c'}
            getConnectionStateColor={(item) => CONNECTION_STATE_COLOR_MAP[item.connection_state] ?? CONNECTION_STATE_COLOR_MAP[0]}
            getConnectionStateLabel={(item) => CONNECTION_STATE_LABEL_MAP[item.connection_state] ?? CONNECTION_STATE_LABEL_MAP[0]}
            getStateLabel={(item) => STATE_MAP[item.state]?.label ?? '未知状态'}
            getDescription={(item) => {
              const config = item.config;
              if (!config) return STATE_MAP[item.state]?.label ?? '未知状态';
              const endpoint = config.role === ROLE_SERVER ? config.local : config.remote;
              return `${STATE_MAP[item.state]?.label ?? '未知状态'} · ${CONNECTION_STATE_LABEL_MAP[item.connection_state] ?? 'TCP 状态未知'} · ${ROLE_LABELS[config.role] ?? '未知角色'} · ${formatEndpoint(endpoint)}`;
            }}
            getDeleteTitle={(connName) => `确认删除 ${connName}？`}
          />
          <SoeHistoryPanel connName={selectedConn} points={points} pointTableReady={pointTableReady}
            key={JSON.stringify([selectedConn, selectedLink?.conn_id, linkGeneration])} />
        </ResizableSplit>
      ) : (
        <FrameMonitorPanel
          key={JSON.stringify([selectedLink?.conn_id, linkGeneration])}
          links={links}
          connName={selectedConn}
          loading={loading}
          linkStatus={selectedLink ? getConnectionStateLabel(selectedLink) : undefined}
          onSelect={handleSelectConnection}
        />
      )}
      </ProtocolReadBoundary>

      <Modal
        title={(
          <Space>
            <ThunderboltOutlined />
            <span>无路由模拟数据</span>
            {activeSimulationSnapshot?.points.length ? <Tag color="warning">已模拟 {activeSimulationSnapshot.points.length} 点</Tag> : null}
          </Space>
        )}
        open={simulationModalOpen}
        footer={null}
        width={900}
        className="iec104-config-modal"
        onCancel={() => setSimulationModalOpen(false)}
      >
        {listReadError}
        {simulationReadState}
        {!isSimulationSupported(selectedLink?.config) ? (
          <Alert
            type="warning"
            showIcon
            message="当前连接不支持模拟数据"
            description="请先选择站点角色为 SLAVE（被控站）的 IEC104 连接。"
            style={{ marginBottom: 12 }}
          />
        ) : null}
        <Space wrap style={{ marginBottom: 12 }}>
          <Select
            value={simulationMode}
            style={{ width: 150 }}
            options={[
              { value: 'random', label: '固定随机值' },
              { value: 'increment', label: '按 IOA 递增' },
            ]}
            onChange={setSimulationMode}
            disabled={simulationLoading || actionsDisabled || simulationReadBlocked}
          />
          <Select
            value={simulationBoolMode}
            style={{ width: 170 }}
            options={[
              { value: 'random', label: '遥信随机值' },
              { value: 'all_true', label: '遥信全部 true' },
              { value: 'all_false', label: '遥信全部 false' },
              { value: 'invert_current', label: '遥信按当前值取反' },
            ]}
            onChange={setSimulationBoolMode}
            disabled={simulationLoading || actionsDisabled || simulationReadBlocked}
          />
          {/* 离线工作区没有运行态，隐藏模拟值生成/清除按钮 */}
          <CapabilityGate need="runtime.control">
            <Button icon={<EditOutlined />} disabled={simulationReadBlocked || !selectedConn || !isSimulationSupported(selectedLink?.config) || points.length === 0 || actionsDisabled}
              onClick={() => setManualSimulationConn(selectedConn)}>手动选点</Button>
          </CapabilityGate>
          <CapabilityGate need="runtime.control">
            <Button
              icon={<ThunderboltOutlined />}
              loading={simulationLoading}
              disabled={simulationReadBlocked || !selectedConn || !isSimulationSupported(selectedLink?.config) || points.length === 0 || actionsDisabled}
              onClick={() => void handleGenerateSimulation()}
            >生成模拟值</Button>
          </CapabilityGate>
          {/* 离线工作区没有运行态，隐藏应用模拟值按钮 */}
          <CapabilityGate need="runtime.control">
            <Button
              type="primary"
              icon={<LinkOutlined />}
              loading={simulationLoading}
              disabled={simulationReadBlocked || !selectedConn || !isSimulationSupported(selectedLink?.config) || !activeSimulationSnapshot?.points.length || selectedLink?.state !== 2 || actionsDisabled}
              onClick={() => void handleApplySimulation()}
            >应用并发送</Button>
          </CapabilityGate>
          <CapabilityGate need="runtime.control">
            <Popconfirm title="确认清除当前模拟值？" disabled={simulationReadBlocked || actionsDisabled} onConfirm={() => void handleClearSimulation()}>
              <Button danger icon={<ClearOutlined />} loading={simulationLoading} disabled={simulationReadBlocked || !selectedConn || !isSimulationSupported(selectedLink?.config) || !activeSimulationSnapshot?.points.length || actionsDisabled}>清除模拟值</Button>
            </Popconfirm>
          </CapabilityGate>
        </Space>
        <Alert
          type="warning"
          showIcon
          message={simulationBoolMode === 'invert_current'
            ? '遥信取反优先使用当前模拟值；没有模拟值时读取 DataCenter 最新值，缺少当前值的点会提示错误。遥测仍按所选模式生成。'
            : simulationMode === 'increment'
              ? '递增模式仅对实际存在的 FLOAT 遥测生效：按 IOA 升序从 1 开始连续编号，缺失 IOA 不占编号；遥信按右侧模式生成。'
              : '遥测随机模式按原逻辑生成固定值，遥信按右侧模式生成。模拟值仅在 IEC104 内存中生效，不进入 DataCenter 路由；再次生成才会替换当前值。'}
          style={{ marginBottom: 12 }}
        />
        <CapabilityGate need="runtime.control">
          {selectedConn && <SimulationPeriodicControl key={selectedConn} connName={selectedConn}
            visible={simulationModalOpen} supported={isSimulationSupported(selectedLink?.config)}
            pointCount={activeSimulationSnapshot?.points.length ?? 0} disabled={actionsDisabled || simulationReadBlocked}
            onBusyChange={setSimulationLoading} />}
        </CapabilityGate>
        <Table
          virtual
          size="small"
          rowKey="tag"
          pagination={false}
          scroll={{ x: 720, y: 420 }}
          dataSource={activeSimulationSnapshot?.points ?? []}
          columns={[
            { title: 'Tag', dataIndex: 'tag', key: 'tag' },
            { title: '类型', dataIndex: 'point_type', key: 'point_type', render: (value: number) => POINT_TYPE_LABELS[value] ?? value },
            { title: '模拟值', key: 'value', align: 'right', render: (_: unknown, record: Iec104SimulationSnapshot['points'][number]) => record.point_type === 2 ? (record.bool_value ? 'true' : 'false') : record.double_value == null ? '-' : formatAutoRealtimeNumber(record.double_value) },
            { title: '品质', dataIndex: 'quality', key: 'quality', render: (value: number) => value === 0 ? '良好' : `0x${value.toString(16).toUpperCase()}` },
          ]}
          locale={{ emptyText: simulationReadBlocked || !selectedSlaveStation ? '模拟值待确认' : '尚未生成模拟值' }}
        />
      </Modal>

      <CapabilityGate need="runtime.control">
        {manualSimulationConn && manualSimulationConn === selectedConn && simulationModalOpen ? (
          <ManualSimulationEditor key={manualSimulationConn} connName={manualSimulationConn}
            points={points} snapshot={activeSimulationSnapshot} loading={simulationLoading}
            onSave={handleSaveManualSimulation} onCancel={() => setManualSimulationConn(null)} />
        ) : null}
      </CapabilityGate>

      <Iec104ConnectionPicker
        open={currentView === 'config' && connectionPickerOpen}
        selectedConn={selectedConn}
        links={links}
        loading={loading}
        refreshError={refreshError}
        actionsDisabled={connectionActionsDisabled}
        restoreFocus={!linkModalOpen}
        onClose={() => setConnectionPickerOpen(false)}
        onSelect={handleSelectConnection}
        onCreate={() => {
          setConnectionPickerOpen(false);
          openCreateLink();
        }}
        onRefresh={() => void refreshLinks()}
        onCopy={(connName) => void handleCopyLink(connName)}
        onDelete={handleDeleteLink}
        getEndpointLabel={getEndpointLabel}
        getRoleLabel={getRoleLabel}
        getConnectionStateColor={getConnectionStateColor}
        getConnectionStateLabel={getConnectionStateLabel}
      />

      {/* Link Modal */}
      <Modal
        title={<Space wrap>{editingLink ? '编辑连接' : '新增连接'}{linkFormDraft.dirty ? <>
          <Text type={linkFormDraft.stale ? 'danger' : 'warning'}>
            {linkFormDraft.stale ? '配置已变化 · 草稿已暂存' : '未保存 · 草稿已暂存'}
          </Text>
          <Button size="small" disabled={linkSubmitting} onClick={() => {
            linkFormDraft.discard();
            setLinkModalOpen(false);
          }}>放弃草稿</Button>
        </> : null}</Space>}
        open={linkModalOpen}
        onOk={() => void handleLinkSubmit()}
        onCancel={() => {
          if (!linkSubmitting) {
            linkFormDraft.capture();
            setLinkModalOpen(false);
          }
        }}
        width={680}
        className="iec104-config-modal"
        cancelText={linkFormDraft.dirty ? '关闭并保留草稿' : '取消'}
        okButtonProps={{ disabled: linkFormDraft.stale || !linksReady || switching || editingTargetChanged }}
        confirmLoading={linkSubmitting}
        maskClosable={!linkSubmitting}
        closable={!linkSubmitting}
        keyboard={!linkSubmitting}
        destroyOnClose
      >
        {listReadError}
        {editingTargetChanged && <Alert type="warning" showIcon title="原连接已变化，请关闭后重新编辑。" />}
        <Form
          form={linkForm}
          disabled={linkSubmitting}
          layout="vertical"
          size="small"
          autoComplete="off"
          onValuesChange={(changedValues, allValues) => {
            handleLinkFormValuesChange(changedValues, allValues);
            linkFormDraft.onValuesChange();
          }}
        >
          <Row gutter={16}>
            <Col xs={12} sm={8}>
              <Form.Item
                name="conn_name"
                label="连接名称"
                rules={[{ required: true, message: '请输入连接名称' }]}
              >
                <Input placeholder="例如：升压站上送" autoComplete="off" />
              </Form.Item>
            </Col>
            <Col xs={12} sm={6}>
              <Form.Item name="role" label="传输角色" tooltip={PARAMETER_HELP.iec104.transportRole}>
                <Select
                  options={[
                    { value: 0, label: ROLE_LABELS[0] },
                    { value: ROLE_SERVER, label: ROLE_LABELS[ROLE_SERVER] },
                    { value: ROLE_CLIENT, label: ROLE_LABELS[ROLE_CLIENT] },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col xs={12} sm={6}>
              <Form.Item name="station_role" label="站点角色" tooltip={PARAMETER_HELP.iec104.stationRole}>
                <Select
                  options={[
                    { value: 0, label: '按传输角色确定' },
                    { value: STATION_ROLE_MASTER, label: '控制站' },
                    { value: STATION_ROLE_SLAVE, label: '被控站' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col xs={12} sm={4}>
              <Form.Item name="ca" label="公共地址" tooltip={PARAMETER_HELP.iec104.commonAddress}>
                <InputNumber min={0} max={65534} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>

          <Text type="secondary" style={{ display: 'block', margin: '8px 0 4px' }}>端点配置</Text>
          <Row gutter={16}>
            <Col xs={14} sm={localEndpointIpSpan} style={{ display: showLocalEndpointFields ? undefined : 'none' }}>
              <Form.Item
                name="local_ip"
                label="本地 IP"
                tooltip={PARAMETER_HELP.iec104.localIp}
                normalize={normalizeIpInput}
                rules={[{ validator: validateOptionalIpv4 }]}
              >
                <Input placeholder="0.0.0.0" />
              </Form.Item>
            </Col>
            <Col xs={10} sm={localEndpointPortSpan} style={{ display: showLocalEndpointFields ? undefined : 'none' }}>
              <Form.Item name="local_port" label="监听端口" tooltip={PARAMETER_HELP.iec104.port}>
                <InputNumber min={1} max={65535} style={{ width: '100%' }} placeholder="2404" />
              </Form.Item>
            </Col>
            <Col xs={linkRole === ROLE_SERVER ? 24 : 14} sm={remoteEndpointIpSpan}>
              <Form.Item
                name="remote_ip"
                label={linkRole === ROLE_SERVER ? '允许的主站 IP' : '远程 IP'}
                tooltip={linkRole === ROLE_SERVER ? PARAMETER_HELP.iec104.allowedMasterIps : PARAMETER_HELP.iec104.remoteIp}
                normalize={normalizeIpInput}
                rules={[
                  ...(linkRole === ROLE_CLIENT
                    ? [{ required: true, message: '请输入远程 IP' }]
                    : []),
                  { validator: validateOptionalIpv4 },
                ]}
              >
                <Input placeholder={linkRole === ROLE_SERVER ? '留空时允许任意来源' : '192.168.1.100'} />
              </Form.Item>
            </Col>
            <Col xs={10} sm={remoteEndpointPortSpan} style={{ display: showRemotePortField ? undefined : 'none' }}>
              <Form.Item
                name="remote_port"
                label="远程端口"
                tooltip={PARAMETER_HELP.iec104.port}
                rules={linkRole === ROLE_CLIENT ? [{ required: true, message: '请输入远程端口' }] : []}
              >
                <InputNumber min={1} max={65535} style={{ width: '100%' }} placeholder="2404" />
              </Form.Item>
            </Col>
          </Row>

          {/* 收起时保留表单字段注册，提交时仍读取高级参数。 */}
          <details ref={linkAdvancedSettingsRef} className="iec104-link-advanced">
            <summary>高级设置</summary>
            <div className="iec104-link-advanced-body">
              <section>
                <Text type="secondary" className="iec104-link-advanced-title">协议与对时</Text>
                <Row gutter={16}>
                  <Col xs={12} sm={8}>
                    <Form.Item
                      name="oa"
                      label="源地址（OA）"
                      tooltip={PARAMETER_HELP.iec104.originatorAddress}
                      rules={[{ type: 'integer', min: 0, max: 255, message: '请输入 0～255 的整数源地址' }]}
                    >
                      <InputNumber min={0} max={255} style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col xs={12} sm={16}>
                    <Form.Item name="time_sync_tag" label="对时标签" tooltip={PARAMETER_HELP.iec104.timeSyncTag}>
                      <Input placeholder="sys_time" />
                    </Form.Item>
                  </Col>
                </Row>
              </section>
              <section>
                <Text type="secondary" className="iec104-link-advanced-title">链路控制</Text>
                <Form.Item
                  name="communication_mode"
                  label="通信模式"
                  tooltip="配置模式决定新 TCP 会话的初始模式。支持自动兼容的下位机可在标准模式下处理符合条件的单次 S 帧确认号越界。"
                  extra={modeLockReason}
                >
                  <Radio.Group
                    aria-label="通信模式"
                    options={IEC104_COMMUNICATION_MODES}
                    disabled={linkSubmitting || switching || Boolean(modeLockReason)}
                  />
                </Form.Item>
                <Row gutter={16}>
                  <Col xs={12} sm={8}>
                    <Form.Item name="k" label="发送窗口（k）" tooltip={PARAMETER_HELP.iec104.apciK}>
                      <InputNumber min={1} max={32767} style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col xs={12} sm={8}>
                    <Form.Item name="w" label="确认阈值（w）" tooltip={PARAMETER_HELP.iec104.apciW}>
                      <InputNumber min={1} max={32767} style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col xs={12} sm={8}>
                    <Form.Item name="t0" label="连接超时（t0）" tooltip={PARAMETER_HELP.iec104.apciT0}>
                      <InputNumber min={1} max={255} suffix="秒" style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col xs={12} sm={8}>
                    <Form.Item name="t1" label="确认超时（t1）" tooltip={PARAMETER_HELP.iec104.apciT1}>
                      <InputNumber min={1} max={255} suffix="秒" style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col xs={12} sm={8}>
                    <Form.Item name="t2" label="确认延时（t2）" tooltip={PARAMETER_HELP.iec104.apciT2}>
                      <InputNumber min={1} max={255} suffix="秒" style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col xs={12} sm={8}>
                    <Form.Item name="t3" label="空闲检测（t3）" tooltip={PARAMETER_HELP.iec104.apciT3}>
                      <InputNumber min={1} max={255} suffix="秒" style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                </Row>
              </section>
              <section>
                <Text type="secondary" className="iec104-link-advanced-title">点值上送</Text>
                <Row gutter={16}>
                  <Col span={12}>
                    <Form.Item name="point_batch_window_ms" label="批量窗口" tooltip={PARAMETER_HELP.iec104.batchWindow}>
                      <InputNumber min={0} suffix="毫秒" style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item name="point_dedupe" label="去重" tooltip={PARAMETER_HELP.iec104.deduplicate}>
                      <Select
                        allowClear
                        placeholder="默认"
                        options={[
                          { value: true, label: '是' },
                          { value: false, label: '否' },
                        ]}
                      />
                    </Form.Item>
                  </Col>
                </Row>
                <Row gutter={16}>
                  <Col span={12}>
                    <Form.Item
                      name="point_use_standard_limit"
                      label="标准限值"
                      tooltip={PARAMETER_HELP.iec104.standardLimit}
                      extra={linkUsesStandardLimit ? `上限 ${IEC104_STANDARD_ASDU_BYTES} 字节` : undefined}
                      getValueProps={(value) => ({ checked: value ?? true })}
                      valuePropName="checked"
                    >
                      <Switch />
                    </Form.Item>
                  </Col>
                  <Col span={12}>
                    <Form.Item name="point_with_time" label="带时标" tooltip={PARAMETER_HELP.iec104.withTimestamp} valuePropName="checked">
                      <Switch />
                    </Form.Item>
                  </Col>
                </Row>
                <Row gutter={16}>
                  <Col xs={24} sm={12}>
                    <Form.Item
                      name="point_max_asdu_bytes"
                      label="数据单元上限"
                      tooltip={PARAMETER_HELP.iec104.maxAsduBytes}
                      hidden={linkUsesStandardLimit}
                    >
                      <InputNumber min={1} max={65535} suffix="字节" style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                </Row>
                {isLinkFormSlaveStation ? (
                  <Form.Item
                    name="soe_replay_enabled"
                    label="重连补传未确认 SOE"
                    valuePropName="checked"
                    extra="重连后仅补传本次开启期间生成且未被主站确认的 SOE。"
                  >
                    <Switch />
                  </Form.Item>
                ) : null}
              </section>
            </div>
          </details>
        </Form>
      </Modal>

      {/* Point Modal */}
      <Modal
        title={<Space wrap>{editingPointIndex !== null ? '编辑点位' : '添加点位'}{pointFormDraft.dirty ? <>
          <Text type={pointFormDraft.stale ? 'danger' : 'warning'}>
            {pointFormDraft.stale ? '配置已变化 · 草稿已暂存' : '未保存 · 草稿已暂存'}
          </Text>
          <Button size="small" disabled={pointSubmitting} onClick={() => {
            pointFormDraft.discard();
            setPointModalOpen(false);
          }}>放弃草稿</Button>
        </> : null}</Space>}
        open={pointModalOpen}
        onOk={() => void handlePointSubmit()}
        onCancel={() => {
          if (!pointSubmitting) {
            pointFormDraft.capture();
            setPointModalOpen(false);
          }
        }}
        width={680}
        className="iec104-config-modal"
        okText={editingPointIndex !== null ? '保存修改' : '添加点位'}
        cancelText={pointFormDraft.dirty ? '关闭并保留草稿' : '取消'}
        okButtonProps={{ disabled: pointFormDraft.stale || pointWriteBlocked }}
        confirmLoading={pointSubmitting}
        maskClosable={!pointSubmitting}
        closable={!pointSubmitting}
        keyboard={!pointSubmitting}
        destroyOnClose
      >
        {listReadError}
        <Form
          form={pointForm}
          disabled={pointSubmitting}
          layout="vertical"
          size="small"
          onValuesChange={(changedValues, values) => {
            if ('point_type' in changedValues || 'business_type' in changedValues || 'ioa' in changedValues) {
              const normalized = normalizeIec104FixedValueFields(values, selectedSlaveStation);
              if (values.fixed_value_enabled && !normalized.fixed_value_enabled) {
                pointForm.setFieldValue('fixed_value_enabled', false);
                console.info('IEC104 点位类型或业务变更后解除非法固定值模式，保留原固定数值');
              }
            }
            pointFormDraft.onValuesChange();
          }}
        >
          <Row gutter={16}>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                name="tag"
                label="Tag (标签)"
                tooltip={PARAMETER_HELP.common.tag}
                normalize={(value) => (typeof value === 'string' ? value.trim() : value)}
                validateStatus={pointTagDuplicate ? 'error' : undefined}
                help={pointTagDuplicate ? '该标签已存在' : undefined}
                rules={[
                  { required: true, message: '请输入标签名' },
                  { max: 128, message: '标签长度不能超过 128 个字符' },
                  {
                    validator: async () => {
                      if (pointTagDuplicate) {
                        throw new Error('该标签已存在');
                      }
                    },
                  },
                ]}
              >
                <Input placeholder="p_meas_1" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                name="ioa_category"
                label="IOA 业务类别"
                tooltip={PARAMETER_HELP.iec104.ioaCategory}
              >
                <Select
                  options={IOA_CATEGORY_FORM_OPTIONS}
                  placeholder="选择 IOA 业务类别"
                  onChange={(nextValue) => handlePointIoaCategoryChange(nextValue as IoaCategoryKey)}
                />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                name="ioa"
                label="IOA (信息体地址)"
                tooltip={PARAMETER_HELP.iec104.ioa}
                extra={(
                  <Space size={[8, 2]} wrap className="iec104-ioa-form-extra">
                    <span>{pointIoaRange ? `范围：${formatIoaDual(pointIoaRange.start)} - ${formatIoaDual(pointIoaRange.end)}` : `允许范围：${formatIoaDual(1)} - ${formatIoaDual(MAX_IOA)}`}</span>
                    {typeof pointIoa === 'number' && Number.isFinite(pointIoa) ? <span>当前值：{formatIoaDual(pointIoa)}</span> : null}
                    <Checkbox checked={ioaInputHex} onChange={(event) => setIoaInputHex(event.target.checked)}>十六进制输入</Checkbox>
                  </Space>
                )}
                rules={[
                  { required: true, message: '请输入 IOA' },
                  { type: 'number', min: 1, max: MAX_IOA, message: `IOA 必须为 1 - ${MAX_IOA}` },
                  {
                    validator: async () => {
                      if (pointIoaDuplicate) {
                        throw new Error('该 IOA 已存在');
                      }
                    },
                  },
                ]}
              >
                <IoaInput
                  min={1}
                  max={MAX_IOA}
                  precision={0}
                  inputHex={ioaInputHex}
                  style={{ width: '100%' }}
                  onChange={handlePointIoaChange}
                />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={16}>
            <Col xs={24} sm={12} lg={12}>
              <Form.Item
                name="point_type"
                label="类型 (Type)"
                tooltip={PARAMETER_HELP.iec104.pointType}
                rules={[{ required: true, message: '请选择类型' }]}
              >
                <Select
                  options={Object.entries(POINT_TYPE_LABELS).map(([k, v]) => ({
                    value: Number(k),
                    label: v,
                  }))}
                  placeholder="选择类型"
                />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={12}>
              <Form.Item
                name="business_type"
                label="业务类型"
                tooltip={PARAMETER_HELP.iec104.businessType}
                rules={[{ required: true, message: '请选择业务类型' }]}
              >
                <Select
                  options={POINT_BUSINESS_TYPE_OPTIONS}
                  placeholder="选择遥信、遥测、遥调或遥控"
                  onChange={(nextValue) => {
                    if (isRemoteControlBusinessType(nextValue)) {
                      pointForm.setFieldsValue(DEFAULT_REMOTE_CONTROL_FIELDS);
                    }
                  }}
                />
              </Form.Item>
            </Col>
            {isRemoteControlBusinessType(pointBusinessType) ? (
              <>
                <Col xs={24} sm={12} lg={12}>
                  <Form.Item
                    name="remote_control_type"
                    label="遥控命令类型"
                    tooltip={PARAMETER_HELP.iec104.remoteControlType}
                    rules={[{ required: true, message: '请选择单点或双点遥控' }]}
                  >
                    <Select options={REMOTE_CONTROL_TYPE_OPTIONS} />
                  </Form.Item>
                </Col>
                <Col xs={24} sm={12} lg={12}>
                  <Form.Item
                    name="command_execution_mode"
                    label="命令执行方式"
                    tooltip={PARAMETER_HELP.iec104.commandExecutionMode}
                    rules={[{ required: true, message: '请选择直接执行或选择后执行' }]}
                  >
                    <Select options={COMMAND_EXECUTION_MODE_OPTIONS} />
                  </Form.Item>
                </Col>
              </>
            ) : null}
            {pointSoeAvailable ? (
              <Col xs={24} sm={12}>
                <Form.Item name="soe_enabled" label="SOE" valuePropName="checked"
                  getValueProps={(value) => ({ checked: resolveIec104SoeEdit(soeReplayEnabled, value, savedPointSoeEnabled) ?? true })}
                  extra={soeEditDisabledReason ?? '开启后，遥信变位时生成 SOE。'}>
                  <Switch disabled={pointSubmitting || !soeReplayEnabled}
                    style={soeReplayEnabled ? undefined : { filter: 'grayscale(1)' }} />
                </Form.Item>
              </Col>
            ) : null}
            {pointFixedValueAvailable ? (
              <>
                <Col xs={24} sm={12} lg={12}>
                  <Form.Item name="fixed_value_enabled" label="固定上报值" valuePropName="checked"
                    extra="直接发送固定报文值，保留真实源值及原倍率、偏移；关闭后恢复原换算。">
                    <Switch onChange={(enabled) => {
                      if (enabled && pointType === POINT_TYPE_SINGLE) {
                        const value = pointForm.getFieldValue('fixed_value');
                        if (value !== 0 && value !== 1) pointForm.setFieldValue('fixed_value', 0);
                      }
                    }} />
                  </Form.Item>
                </Col>
                <Col xs={24} sm={12} lg={12}>
                  <Form.Item name="fixed_value" label={pointType === POINT_TYPE_SINGLE ? '固定值 (0/1)' : '固定报文数值'}
                    dependencies={['fixed_value_enabled', 'point_type', 'business_type']}
                    rules={[{ validator: async (_rule, value) => {
                      const error = getIec104FixedValueError({
                        ioa: pointIoa, point_type: pointType, business_type: pointBusinessType,
                        fixed_value_enabled: pointForm.getFieldValue('fixed_value_enabled'), fixed_value: value,
                      });
                      if (error) throw new Error(error);
                    } }]}>
                    {pointType === POINT_TYPE_SINGLE
                      ? <Select disabled={!pointFixedValueEnabled} options={[{ value: 0, label: '0 (分)' }, { value: 1, label: '1 (合)' }]} />
                      : <InputNumber disabled={!pointFixedValueEnabled} style={{ width: '100%' }} />}
                  </Form.Item>
                </Col>
              </>
            ) : null}
            <Col xs={8} sm={4} lg={4}>
              <Form.Item
                name="scale"
                label="Scale"
                tooltip={PARAMETER_HELP.common.scale}
                extra={pointFixedValueEnabled ? '固定值模式下不生效' : isSinglePoint ? '仅 FLOAT 生效' : undefined}
                rules={[{ validator: validateEngineeringDecimal('Scale') }]}
              >
                <InputNumber<string> stringMode step={0.01} disabled={isSinglePoint || pointFixedValueEnabled} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={8} sm={4} lg={4}>
              <Form.Item
                name="offset"
                label="Offset"
                tooltip={PARAMETER_HELP.common.offset}
                extra={pointFixedValueEnabled ? '固定值模式下不生效' : isSinglePoint ? '仅 FLOAT 生效' : undefined}
                rules={[{ validator: validateEngineeringDecimal('Offset') }]}
              >
                <InputNumber<string> stringMode step={0.01} disabled={isSinglePoint || pointFixedValueEnabled} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={8} sm={4} lg={4}>
              <Form.Item
                name="deadband"
                label="Deadband"
                tooltip={PARAMETER_HELP.common.deadband}
                extra={isSinglePoint ? '仅 FLOAT 生效' : undefined}
                rules={[{ validator: validateEngineeringDecimal('Deadband') }]}
              >
                <InputNumber<string> stringMode step={0.01} disabled={isSinglePoint} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          {pointType === 2 ? (
            <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
              SINGLE 使用布尔值；作为遥信接收时按 IEC104 SIQ bit0 解析。
            </Text>
          ) : null}
        </Form>
      </Modal>

      {/* Point Batch Edit Modal */}
      <Modal
        title={<Space wrap>批量编辑点位{batchEditHasDraft ? <>
          <Text type="warning">未保存 · 草稿已暂存</Text>
          <Button size="small" disabled={pointSubmitting} onClick={() => {
            setBatchEditDraftSession(null);
            batchEditDraft.clear(batchEditDraftKey);
            setBatchEditModalOpen(false);
          }}>放弃草稿</Button>
        </> : null}</Space>}
        open={batchEditModalOpen}
        onOk={() => void handleBatchEditSubmit()}
        onCancel={() => {
          if (!pointSubmitting) {
            setBatchEditModalOpen(false);
          }
        }}
        width={820}
        className="iec104-config-modal"
        okText="保存批量修改"
        cancelText={batchEditHasDraft ? '关闭并保留草稿' : '取消'}
        confirmLoading={pointSubmitting}
        okButtonProps={{
          disabled: pointWriteBlocked || pointSubmitting || batchEditConflict || !batchEditHasChanges || !batchEditPlan || batchEditPlan.issues.length > 0,
        }}
        maskClosable={!pointSubmitting}
        closable={!pointSubmitting}
        keyboard={!pointSubmitting}
        destroyOnClose
      >
        {listReadError}
        {batchEditConflict ? (
          <Alert type="error" showIcon message="点表已变化，请核对草稿后放弃并重新选择点位。" />
        ) : batchEditPlan && batchEditDraftSession ? (
          <BatchEditFields
            patch={batchEditValues}
            plan={batchEditPlan}
            selectedCount={batchEditDraftSession.targets.length}
            slaveStation={selectedSlaveStation}
            soeEditDisabledReason={soeEditDisabledReason}
            disabled={pointSubmitting}
            formatIoa={formatIoaDual}
            onChange={setBatchEditValues}
          />
        ) : null}
      </Modal>

      {/* 批量添加点位弹窗 */}
      <Modal
        title={<Space wrap>批量添加点位{batchPointHasChanges ? <>
          <Text type="warning">未保存 · 草稿已暂存</Text>
          <Button size="small" disabled={pointSubmitting} onClick={() => {
            setBatchPointDraftSession(null);
            batchPointDraft.clear(batchPointDraftKey);
            setBatchPointModalOpen(false);
          }}>放弃草稿</Button>
        </> : null}</Space>}
        open={batchPointModalOpen}
        onOk={() => void handleBatchPointSubmit()}
        onCancel={() => {
          if (!pointSubmitting) {
            setBatchPointModalOpen(false);
          }
        }}
        width={980}
        className="iec104-config-modal iec104-batch-point-modal"
        okText={pointSubmitting ? '保存中…' : `添加 ${batchPointResult.drafts.length} 个点位`}
        cancelText={batchPointHasChanges ? '关闭并保留草稿' : '取消'}
        confirmLoading={pointSubmitting}
        okButtonProps={{
          disabled: pointWriteBlocked || pointSubmitting || batchPointResult.drafts.length === 0 || batchPointResult.issues.length > 0,
        }}
        maskClosable={!pointSubmitting}
        closable={!pointSubmitting}
        keyboard={!pointSubmitting}
        destroyOnClose
      >
        {listReadError}
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message="每行输入一个点名，系统按起始 IOA 和步长自动生成连续地址"
            description="空行会自动忽略。点名、IOA 与当前点表冲突时不能提交；如需删除某一行，直接在上方文本框中删除即可。"
          />

          <Row gutter={16}>
            <Col xs={24} lg={10}>
              <Text strong style={{ display: 'block', marginBottom: 8 }}>批量点名</Text>
              <Input.TextArea
                rows={12}
                value={batchPointText}
                disabled={pointSubmitting}
                placeholder={'例如：\n母线电压A\n母线电压B\n母线电压C'}
                onChange={(event) => setBatchPointText(event.target.value)}
              />
            </Col>
            <Col xs={24} lg={14}>
              <Row gutter={[12, 12]}>
                <Col xs={24} sm={12}>
                  <Space size={8} style={{ display: 'flex', marginBottom: 8 }}>
                    <Text type="secondary">起始 IOA</Text>
                    <Checkbox checked={ioaInputHex} onChange={(event) => setIoaInputHex(event.target.checked)}>十六进制输入</Checkbox>
                  </Space>
                  <IoaInput
                    min={1}
                    max={MAX_IOA}
                    precision={0}
                    value={batchPointStartIoa}
                    inputHex={ioaInputHex}
                    disabled={pointSubmitting}
                    style={{ width: '100%' }}
                    onChange={(value) => setBatchPointStartIoa(typeof value === 'number' && Number.isFinite(value) ? value : 0)}
                  />
                </Col>
                <Col xs={24} sm={12}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>步长</Text>
                  <InputNumber
                    min={1}
                    precision={0}
                    value={batchPointStep}
                    disabled={pointSubmitting}
                    style={{ width: '100%' }}
                    onChange={(value) => setBatchPointStep(typeof value === 'number' && Number.isFinite(value) ? value : 0)}
                  />
                </Col>
                <Col xs={24}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>统一 IOA 业务类别</Text>
                  <Select<IoaCategoryKey>
                    value={batchPointCategory}
                    options={IOA_CATEGORY_FORM_OPTIONS}
                    disabled={pointSubmitting}
                    style={{ width: '100%' }}
                    onChange={handleBatchPointCategoryChange}
                  />
                  <Text type="secondary" style={{ display: 'block', marginTop: 6 }}>
                    {batchPointIoaRange
                      ? `自动分配范围：${formatIoaDual(batchPointIoaRange.start)} - ${formatIoaDual(batchPointIoaRange.end)}`
                      : '自定义模式：使用完整 IOA 范围'}
                  </Text>
                </Col>
                <Col xs={24}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>统一点位类型</Text>
                  <Select<number>
                    value={batchPointType}
                    options={[
                      { value: POINT_TYPE_FLOAT, label: POINT_TYPE_LABELS[POINT_TYPE_FLOAT] },
                      { value: POINT_TYPE_SINGLE, label: POINT_TYPE_LABELS[POINT_TYPE_SINGLE] },
                    ]}
                    disabled={pointSubmitting}
                    style={{ width: '100%' }}
                    onChange={(value) => {
                      setBatchPointType(value);
                      if (value === POINT_TYPE_SINGLE) {
                        setBatchPointScale(DEFAULT_POINT_FORM_VALUES.scale);
                        setBatchPointOffset(DEFAULT_POINT_FORM_VALUES.offset);
                        setBatchPointDeadband(DEFAULT_POINT_FORM_VALUES.deadband);
                      }
                    }}
                  />
                </Col>
                {batchPointCategory === 'remoteControl' ? (
                  <>
                    <Col xs={24} sm={12}>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>统一遥控类型</Text>
                      <Select<number>
                        value={batchRemoteControlType}
                        options={REMOTE_CONTROL_TYPE_OPTIONS}
                        disabled={pointSubmitting}
                        style={{ width: '100%' }}
                        onChange={setBatchRemoteControlType}
                      />
                    </Col>
                    <Col xs={24} sm={12}>
                      <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>统一执行方式</Text>
                      <Select<number>
                        value={batchCommandExecutionMode}
                        options={COMMAND_EXECUTION_MODE_OPTIONS}
                        disabled={pointSubmitting}
                        style={{ width: '100%' }}
                        onChange={setBatchCommandExecutionMode}
                      />
                    </Col>
                  </>
                ) : null}
                <Col xs={8}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>Scale</Text>
                  <InputNumber<string>
                    stringMode
                    step={0.01}
                    value={batchPointScale}
                    disabled={pointSubmitting || batchPointType === POINT_TYPE_SINGLE}
                    style={{ width: '100%' }}
                    onChange={(value) => setBatchPointScale(value ?? '')}
                  />
                </Col>
                <Col xs={8}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>Offset</Text>
                  <InputNumber<string>
                    stringMode
                    step={0.01}
                    value={batchPointOffset}
                    disabled={pointSubmitting || batchPointType === POINT_TYPE_SINGLE}
                    style={{ width: '100%' }}
                    onChange={(value) => setBatchPointOffset(value ?? '')}
                  />
                </Col>
                <Col xs={8}>
                  <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>Deadband</Text>
                  <InputNumber<string>
                    stringMode
                    step={0.01}
                    value={batchPointDeadband}
                    disabled={pointSubmitting || batchPointType === POINT_TYPE_SINGLE}
                    style={{ width: '100%' }}
                    onChange={(value) => setBatchPointDeadband(value ?? '')}
                  />
                </Col>
              </Row>
            </Col>
          </Row>

          {batchPointResult.issues.length > 0 ? (
            <Alert
              type="error"
              showIcon
              message={`发现 ${batchPointResult.issues.length} 个配置问题`}
              description={batchPointResult.issues
                .map((issue) => issue.line > 0 ? `第 ${issue.line} 行：${issue.message}` : issue.message)
                .join('；')}
            />
          ) : null}

          <Table<BatchPointDraft>
            virtual
            size="small"
            rowKey="key"
            pagination={{
              defaultPageSize: 100,
              pageSizeOptions: [50, 100, 200],
              showSizeChanger: true,
              showTotal: (total) => `共 ${total} 个待添加点位`,
            }}
            scroll={{ x: 760, y: 300 }}
            columns={batchPointPreviewColumns}
            dataSource={batchPointResult.drafts}
            locale={{ emptyText: '粘贴点名后显示生成预览' }}
          />
        </Space>
      </Modal>

      {/* IOA Batch Adjustment Modal */}
      <Modal
        title={<Space wrap>批量调整 IOA{ioaHasChanges ? <>
          <Text type="warning">未保存 · 草稿已暂存</Text>
          <Button size="small" disabled={pointSubmitting} onClick={() => {
            setIoaDraftSession(null);
            ioaDraft.clear(ioaDraftKey);
            setIoaAdjustModalOpen(false);
          }}>放弃草稿</Button>
        </> : null}</Space>}
        open={ioaAdjustModalOpen}
        onOk={() => void handleIoaAdjustSubmit()}
        onCancel={() => {
          if (!pointSubmitting) {
            setIoaAdjustModalOpen(false);
          }
        }}
        width={860}
        className="iec104-config-modal iec104-ioa-adjust-modal"
        okText={ioaAdjustValidation.changedCount > 0 ? `保存 ${ioaAdjustValidation.changedCount} 个 IOA` : '保存调整'}
        cancelText={ioaHasChanges ? '关闭并保留草稿' : '取消'}
        confirmLoading={pointSubmitting}
        maskClosable={!pointSubmitting}
        closable={!pointSubmitting}
        keyboard={!pointSubmitting}
        okButtonProps={{
          disabled: pointWriteBlocked || pointSubmitting || ioaDraftConflict || ioaAdjustDrafts.length === 0 || ioaAdjustValidation.issues.size > 0 || ioaAdjustValidation.changedCount === 0,
        }}
        destroyOnClose
      >
        {listReadError}
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          {ioaDraftConflict ? <Alert type="error" showIcon message="点表已变化，请核对草稿后放弃并重新选择点位。" /> : null}
          <Alert
            type="warning"
            showIcon
            message="只会修改当前勾选的点位"
            description={`当前选择 ${ioaAdjustDrafts.length} 个点位，未选中的点位和它们的 IOA 保持不变。IOA 是对端 IEC104 映射地址，保存前请核对下方变更预览。`}
          />

          <div className="iec104-ioa-adjust-toolbar">
            <Space size={8} wrap>
              <Text strong>调整方式</Text>
              <Checkbox checked={ioaInputHex} onChange={(event) => setIoaInputHex(event.target.checked)}>
                十六进制输入
              </Checkbox>
              <Segmented<IoaAdjustmentStrategy>
                size="small"
                value={ioaAdjustStrategy}
                options={[
                  { label: '按顺序分配', value: 'sequence' },
                  { label: '保持间距并偏移', value: 'offset' },
                  { label: '手工调整', value: 'manual' },
                ]}
                onChange={(value) => {
                  setIoaAdjustStrategy(value);
                  recalculateIoaAdjustDrafts(value);
                }}
              />
            </Space>
            {ioaAdjustStrategy === 'offset' ? (
              <Space size={8} wrap>
                <Text type="secondary">偏移量</Text>
                <IoaInput
                  size="small"
                  min={-MAX_IOA}
                  max={MAX_IOA}
                  precision={0}
                  value={ioaAdjustOffset}
                  inputHex={ioaInputHex}
                  disabled={pointSubmitting}
                  onChange={(value) => setIoaAdjustOffset(typeof value === 'number' && Number.isFinite(value) ? value : 0)}
                />
                <Button size="small" onClick={() => recalculateIoaAdjustDrafts('offset')} disabled={pointSubmitting}>应用偏移</Button>
              </Space>
            ) : null}
            {ioaAdjustStrategy === 'sequence' ? (
              <Space size={8} wrap>
                <Text type="secondary">起点</Text>
                <IoaInput
                  size="small"
                  min={1}
                  max={MAX_IOA}
                  precision={0}
                  value={ioaAdjustStart}
                  inputHex={ioaInputHex}
                  disabled={pointSubmitting}
                  onChange={(value) => setIoaAdjustStart(typeof value === 'number' && Number.isFinite(value) ? value : 1)}
                />
                <Text type="secondary">步长</Text>
                <IoaInput
                  size="small"
                  min={1}
                  max={MAX_IOA}
                  precision={0}
                  value={ioaAdjustStep}
                  inputHex={ioaInputHex}
                  disabled={pointSubmitting}
                  onChange={(value) => setIoaAdjustStep(typeof value === 'number' && Number.isFinite(value) ? value : 1)}
                />
                <Switch
                  size="small"
                  checked={ioaAdjustSkipOccupied}
                  disabled={pointSubmitting}
                  onChange={setIoaAdjustSkipOccupied}
                />
                <Text type="secondary">跳过未选中点位地址</Text>
                <Button size="small" onClick={() => recalculateIoaAdjustDrafts('sequence')} disabled={pointSubmitting}>重新生成</Button>
              </Space>
            ) : null}
          </div>

          <Text type="secondary">拖动点位可以改变“按顺序分配”的顺序；直接编辑右侧新 IOA 可以处理非连续地址。</Text>
          <div className="iec104-ioa-adjust-list">
            <div className="iec104-ioa-adjust-header">
              <span>顺序</span>
              <span>点位</span>
              <span>原 IOA</span>
              <span>新 IOA</span>
              <span>状态</span>
            </div>
            <WindowedChunks items={ioaAdjustDrafts} rowHeight={58}
              pinnedIndex={ioaAdjustDrafts.findIndex(item => item.key === (ioaAdjustDragKey ?? ioaAdjustPointerReorder.activeKey))}>
              {(slice, offset) => slice.map((draft, position) => {
              const index = offset + position;
              const issue = ioaAdjustValidation.issues.get(draft.key);
              const changed = draft.ioa !== draft.originalIoa;
              return (
                <div
                  className={`iec104-ioa-adjust-row${issue ? ' has-error' : ''}${ioaAdjustPointerReorder.activeKey === draft.key ? ' is-dragging' : ''}`}
                  key={draft.key}
                  draggable={!pointSubmitting}
                  onPointerDown={(event) => ioaAdjustPointerReorder.onPointerDown(event, draft.key)}
                  onPointerEnter={(event) => ioaAdjustPointerReorder.onPointerEnter(event, draft.key)}
                  onDragStart={(event) => {
                    setPointDraftDragData(event, draft.key);
                    setIoaAdjustDragKey(draft.key);
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const sourceKey = getPointDraftDragKey(event, ioaAdjustDragKey);
                    if (sourceKey) reorderIoaAdjustDrafts(sourceKey, draft.key);
                    setIoaAdjustDragKey(null);
                  }}
                  onDragEnd={() => setIoaAdjustDragKey(null)}
                >
                  <span className="iec104-ioa-adjust-order"><HolderOutlined /> {index + 1}</span>
                  <Text ellipsis={{ tooltip: draft.tag }}>{draft.tag}</Text>
                  <Text type="secondary">{draft.originalIoa} ({formatIoaHex(draft.originalIoa)})</Text>
                  <div className="iec104-ioa-input-cell">
                    <IoaInput
                    size="small"
                    min={1}
                    max={MAX_IOA}
                    precision={0}
                    value={draft.ioa}
                    inputHex={ioaInputHex}
                    status={issue ? 'error' : undefined}
                    disabled={pointSubmitting || ioaAdjustStrategy !== 'manual'}
                    onChange={(value) => setIoaAdjustDrafts((current) => current.map((item) => (
                      item.key === draft.key ? { ...item, ioa: typeof value === 'number' && Number.isFinite(value) ? value : 0 } : item
                    )))}
                    />
                    <Text type="secondary" className="iec104-ioa-input-dual">{formatIoaDual(draft.ioa)}</Text>
                  </div>
                  {issue ? <Text type="danger" className="iec104-ioa-adjust-status">{issue}</Text> : changed ? <Tag color="orange">将修改</Tag> : <Tag>保持</Tag>}
                </div>
              );
              })}
            </WindowedChunks>
          </div>
          <Text type="secondary">
            变更 {ioaAdjustValidation.changedCount} 个，保持 {ioaAdjustDrafts.length - ioaAdjustValidation.changedCount} 个；冲突 {ioaAdjustValidation.issues.size} 个。
          </Text>
        </Space>
      </Modal>

      <Modal
        title="从数据总线导入点位"
        open={importPointModalOpen}
        onOk={() => void handleImportPointsSubmit()}
        onCancel={() => {
          if (!importSubmitting) {
            endpointRequest.current = null;
            setDataBusEndpointLoading(false);
            setImportPointModalOpen(false);
          }
        }}
        width={1100}
        className="iec104-config-modal iec104-import-modal"
        okText={importSubmitting ? '导入中…' : `导入 ${importPointDrafts.length} 个点位`}
        cancelText="取消"
        confirmLoading={importSubmitting}
        maskClosable={!importSubmitting}
        closable={!importSubmitting}
        keyboard={!importSubmitting}
        okButtonProps={{
          disabled: importReadBlocked || importSubmitting || importPointDrafts.length === 0 || importValidation.errorCount > 0,
        }}
        destroyOnClose
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          {listReadError}
          <RemoteReadState label="数据总线来源点位" compact loading={dataBusEndpointLoading} error={dataBusEndpointError}
            stale={dataBusConnectionOptions.length > 0} onRetry={() => void refreshDataBusEndpointOptions()} />
          <Text type="secondary">
            从数据总线已注册的连接标签中选择点位导入到当前 IEC104 点表。
            导入时会默认按“模块_连接_tag”生成新标签，避免直接复用来源点位的 tag；
            你仍然可以在下方表格里继续修改。数据总线当前只提供标签信息，点类型和 IOA 需要在导入前确认。
          </Text>

          <Row gutter={16}>
            <Col xs={24} sm={8}>
              <div>
                <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
                  来源连接
                </Text>
                {importPaged ? <WindowSelect<DcConnectionInfo, string>
                  allowClear read={readImportConnections} getValue={item => String(item.conn_id)}
                  getLabel={item => item.module_name + '/' + item.conn_name} placeholder="先选择来源连接"
                  value={importSourceConnId} disabled={importSubmitting || importReadBlocked}
                  onChange={handleImportSourceConnChange} style={{ width: '100%' }}
                /> : <Select
                  allowClear
                  showSearch
                  style={{ width: '100%' }}
                  placeholder="先选择来源连接"
                  options={dataBusConnectionOptions}
                  value={importSourceConnId}
                  loading={dataBusEndpointLoading}
                  disabled={importSubmitting || importReadBlocked}
                  notFoundContent={importReadBlocked ? null : '暂无可选连接'}
                  onChange={handleImportSourceConnChange}
                  filterOption={(input, option) =>
                    String(option?.label ?? '').toLowerCase().includes(input.toLowerCase())
                  }
                />}
              </div>
            </Col>
            <Col xs={24} sm={16}>
              <div>
                <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
                  来源点位
                </Text>
                {importPaged ? <WindowSelect<DataBusEndpointOption, string>
                  key={importSourceConnId} mode="multiple" allowClear read={readImportEndpoints}
                  getValue={item => item.value} getLabel={item => item.label} style={{ width: '100%' }}
                  placeholder={importSourceConnId ? '选择一个或多个来源点位' : '请先选择来源连接'}
                  value={selectedImportEndpointValues} onChange={handleSelectImportEndpoints}
                  disabled={importReadBlocked || !importSourceConnId || importSubmitting}
                /> : <Select
                  mode="multiple"
                  allowClear
                  showSearch
                  style={{ width: '100%' }}
                  placeholder={importSourceConnId ? '选择一个或多个来源点位' : '请先选择来源连接'}
                  options={importSourceEndpointOptions}
                  optionLabelProp="selectedLabel"
                  maxTagCount={1}
                  maxTagPlaceholder={(omittedValues) => `+ ${omittedValues.length} 个点位`}
                  value={selectedImportEndpointValues}
                  loading={dataBusEndpointLoading}
                  disabled={importReadBlocked || !importSourceConnId || importSubmitting}
                  notFoundContent={importReadBlocked ? null : importSourceConnId ? '该连接暂无可导入点位' : '请先选择来源连接'}
                  onChange={values => handleSelectImportEndpoints(values)}
                  filterOption={(input, option) =>
                    String(option?.label ?? '').toLowerCase().includes(input.toLowerCase())
                  }
                />}
                <Text type="secondary" style={{ display: 'block', marginTop: 8 }}>
                  已选 {importPointDrafts.length} 个点位，可在下方表格继续修改或删除。
                </Text>
              </div>
            </Col>
          </Row>

          <div className="iec104-import-batch-toolbar">
            <Text strong>批量设置</Text>
            <Select<number>
              allowClear
              size="small"
              value={importBatchType}
              placeholder="统一点位类型"
              options={Object.entries(POINT_TYPE_LABELS).map(([value, label]) => ({ value: Number(value), label }))}
              disabled={importPointDrafts.length === 0 || importSubmitting}
              onChange={applyImportBatchType}
              style={{ width: 180 }}
            />
            <Select<IoaCategoryKey>
              allowClear
              size="small"
              value={importBatchCategory}
              placeholder="统一 IOA 业务类别"
              options={IOA_CATEGORY_FORM_OPTIONS}
              disabled={importPointDrafts.length === 0 || importSubmitting}
              onChange={applyImportBatchCategory}
              style={{ width: 190 }}
            />
            {hasRemoteControlImportDrafts ? (
              <>
                <Select<number>
                  allowClear
                  size="small"
                  value={importBatchRemoteControlType}
                  placeholder="统一遥控类型"
                  options={REMOTE_CONTROL_TYPE_OPTIONS}
                  disabled={importSubmitting}
                  onChange={applyImportBatchRemoteControlType}
                  style={{ width: 210 }}
                />
                <Select<number>
                  allowClear
                  size="small"
                  value={importBatchCommandExecutionMode}
                  placeholder="统一执行方式"
                  options={COMMAND_EXECUTION_MODE_OPTIONS}
                  disabled={importSubmitting}
                  onChange={applyImportBatchCommandExecutionMode}
                  style={{ width: 210 }}
                />
              </>
            ) : null}
            <Checkbox checked={ioaInputHex} onChange={(event) => setIoaInputHex(event.target.checked)}>
              十六进制输入
            </Checkbox>
            <Text type="secondary">已选 {importPointDrafts.length} 个，可逐行调整 Tag、IOA 和类型。</Text>
          </div>

          {importPointDrafts.length > 0 ? (
            <div className="iec104-ioa-allocation-panel">
              <div className="iec104-ioa-allocation-toolbar">
                <Space size={8} wrap>
                  <Text strong>新增点位 IOA 编排</Text>
                  <Text type="secondary">拖动下方点位调整分配顺序，已有点位地址不会改变。</Text>
                </Space>
                <Space size={8} wrap>
                  <Text type="secondary">起点</Text>
                  <IoaInput
                    size="small"
                    min={1}
                    max={MAX_IOA}
                    precision={0}
                    value={importAllocationStart}
                    inputHex={ioaInputHex}
                    disabled={importSubmitting}
                    onChange={(value) => setImportAllocationStart(typeof value === 'number' && Number.isFinite(value) ? value : 1)}
                  />
                  <Text type="secondary">步长</Text>
                  <IoaInput
                    size="small"
                    min={1}
                    max={MAX_IOA}
                    precision={0}
                    value={importAllocationStep}
                    inputHex={ioaInputHex}
                    disabled={importSubmitting}
                    onChange={(value) => setImportAllocationStep(typeof value === 'number' && Number.isFinite(value) ? value : 1)}
                  />
                  <Switch
                    size="small"
                    checked={importAllocationSkipOccupied}
                    disabled={importSubmitting}
                    onChange={setImportAllocationSkipOccupied}
                  />
                  <Text type="secondary">跳过已有地址</Text>
                  <Button
                    size="small"
                    type="primary"
                    ghost
                    icon={<ThunderboltOutlined />}
                    disabled={importSubmitting}
                    onClick={applyImportIoaAllocation}
                  >
                    按顺序分配
                  </Button>
                </Space>
              </div>
              <div className="iec104-ioa-allocation-list">
                <WindowedChunks items={importPointDrafts} rowHeight={36}
                  pinnedIndex={importPointDrafts.findIndex(item => item.key === (importDragKey ?? importPointerReorder.activeKey))}>
                  {(slice, offset) => slice.map((draft, position) => (
                  <div
                    className={`iec104-ioa-allocation-item${importPointerReorder.activeKey === draft.key ? ' is-dragging' : ''}`}
                    key={draft.key}
                    draggable={!importSubmitting}
                    onPointerDown={(event) => importPointerReorder.onPointerDown(event, draft.key)}
                    onPointerEnter={(event) => importPointerReorder.onPointerEnter(event, draft.key)}
                    onDragStart={(event) => {
                      setPointDraftDragData(event, draft.key);
                      setImportDragKey(draft.key);
                    }}
                    onDragOver={(event) => {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const sourceKey = getPointDraftDragKey(event, importDragKey);
                      if (sourceKey) reorderImportDrafts(sourceKey, draft.key);
                      setImportDragKey(null);
                    }}
                    onDragEnd={() => setImportDragKey(null)}
                  >
                    <HolderOutlined className="iec104-ioa-drag-handle" />
                    <span className="iec104-ioa-order">{offset + position + 1}</span>
                    <Text ellipsis={{ tooltip: draft.tag }} className="iec104-ioa-allocation-tag">{draft.tag}</Text>
                    <Text type="secondary" className="iec104-ioa-allocation-source">{draft.sourceLabel}</Text>
                    <Tag color="blue">{draft.ioa > 0 ? `${draft.ioa} (${formatIoaHex(draft.ioa)})` : '待分配'}</Tag>
                  </div>
                  ))}
                </WindowedChunks>
              </div>
            </div>
          ) : null}

          {importRoutesTriggerCommands ? (
            <Alert
              type="warning"
              showIcon
              message="当前 IEC104 连接为 MASTER"
              description="来源点位到当前 IEC104 点位的路由可能触发遥控或遥调命令，请确认路由方向和点类型。"
            />
          ) : null}

          {importValidation.errorCount > 0 ? (
            <Alert
              type="error"
              showIcon
              message={`有 ${importValidation.errorCount} 个导入错误`}
              description="请根据表格中的红色字段修正标签、IOA 或数值后再提交。"
            />
          ) : null}

          <div ref={importLayout.measure} className="protocol-table-scroll">
            <Table
              rowKey="key"
              columns={importPointColumns}
              dataSource={importPointDrafts}
              pagination={false}
              size="small"
              virtual
              scroll={{ x: pointTableWidth(importPointColumns), y: 340 }}
              rowClassName={(record) => (importValidation.rowIssues.has(record.key) ? 'iec104-import-row-error' : '')}
              locale={{
                emptyText: importSourceConnId ? '请选择需要导入的来源点位' : '请先选择来源连接',
              }}
            />
          </div>
        </Space>
      </Modal>
    </div>
  );
};

export default IEC104;
