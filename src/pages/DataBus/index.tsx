import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { UNSAFE_DataRouterContext, useBlocker, useSearchParams } from 'react-router-dom';
import {
  Alert,
  App as AntApp,
  Button,
  Card,
  ConfigProvider,
  Dropdown,
  Empty,
  Input,
  message,
  Modal,
  Segmented,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import {
  CloseCircleFilled,
  DeleteOutlined,
  EllipsisOutlined,
  HolderOutlined,
  InfoCircleOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { api } from '../../adapters';
import type { DcConnectionInfo, DcPointUpdate, DcRoute, Iec104Point } from '../../adapters';
import { formatAutoRealtimeNumber, formatDecimalDisplay } from '../../utils/realtime-value';
import { formatErrorText } from '../../utils/runtime-restart';
import { readDataCenterConnections } from '../../utils/data-center-reads';
import { createReadConfirmations } from '../../utils/read-confirmations';
import RemoteReadState from '../../components/RemoteReadState';
import { DATA_BUS_VIEW_QUERY_KEY, normalizeDataBusView } from '../../components/data-bus/data-bus-view';
import ResizableSplit from '../../components/layout/ResizableSplit';
import { usePointerReorder } from '../../components/interaction/use-pointer-reorder';
import { useAppMode } from '../../offline/app-mode-context';
import { useConfigDraft, useHasConfigDraft } from '../../drafts/config-drafts';
import {
  createRouteDirectionDraft, hasDraftSelection, changeDraftConnection, getDraftPairs, removeDraftPair,
  classifyDraftRoutes, indexExistingRoutes, sortRouteTags, selectFilteredTags,
  matchSameNameTags, findInvalidConnectionGroups,
} from './route-draft';
import type { RouteBatchMode, RouteDirectionDraft } from './route-draft';
import { Iec104BatchRouteModal } from './Iec104BatchRouteModal';
import type { Iec104BatchCreateRequest } from './Iec104BatchRouteModal';
import { planIec104BatchRoutes, resolveIec104BatchTemplate, type Iec104BatchTemplate } from './iec104-batch-routes';
import RouteTable from './RouteTable';
import { createTagDirectory, describeTagCount } from './tag-directory';
import { useWindowPages } from '../../components/use-window-pages';
import WindowSelect from '../../components/WindowSelect';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import {
  collectDataCenterPages, createLegacyMonitor, queryConnectionPage, queryMonitorPage, queryRoutePage, queryTagPage,
  type MonitorRow, type RouteQuery,
} from '../../services/data-center-pages';
import { useWindowRows, useWindowScroll } from '../../components/window-table';
import DraftRows from '../../components/DraftRows';
import './index.css';

const { Text } = Typography;
const connectionValue = (row: DcConnectionInfo) => row.conn_id;
const connectionLabel = (row: DcConnectionInfo) => row.module_name + '/' + row.conn_name;
const tagValue = (tag: string) => tag;
const readSelectableConnections = (offset: number, limit: number, search: string) =>
  queryConnectionPage({ offset, limit, search, hideInternal: true });
const readMonitorConnections = (offset: number, limit: number, search: string) =>
  queryConnectionPage({ offset, limit, search });
const readCompleteConnections = (current: () => boolean, connIds?: number[], connNames?: string[]) =>
  collectDataCenterPages((offset, limit) => queryConnectionPage({ offset, limit, connIds, connNames }), current);
const readCompleteRoutes = (current: () => boolean, filters: Omit<RouteQuery, 'offset' | 'limit'> = {}) =>
  collectDataCenterPages((offset, limit) => queryRoutePage({ ...filters, offset, limit }), current);
const readCompleteTags = (connId: number, current: () => boolean, search?: string, endpointTags?: string[]) =>
  collectDataCenterPages((offset, limit) => queryTagPage({ connId, offset, limit, search, endpointTags }), current);

const QUALITY_MAP: Record<number, { label: string; color: string }> = {
  0: { label: '未指定', color: 'default' },
  1: { label: '正常', color: 'green' },
  2: { label: '异常', color: 'red' },
  3: { label: '不确定', color: 'orange' },
};

const isControlOrchestratorConnection = (connection: { module_name: string; conn_name: string } | null): boolean =>
  connection?.module_name === 'ControlOrchestrator' && connection.conn_name === 'control-orchestrator';

const isControlOrchestratorRoute = (route: DcRoute): boolean =>
  isControlOrchestratorConnection(route.src) || isControlOrchestratorConnection(route.dst);

type RouteTagDrag = {
  side: 'source' | 'destination';
  index: number;
};
type RouteDraftSnapshot = {
  directions: RouteDirectionDraft[];
  activeId: number | null;
  initial: string;
  connections: DcConnectionInfo[];
};
const routeDraftKey = 'routes';

function RouteSubmitGuard({ submitting }: { submitting: boolean }) {
  const blocker = useBlocker(submitting);
  const { message: messages } = AntApp.useApp();
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    blocker.reset();
    messages.warning('正在创建路由，请等待本次操作完成后切页');
  }, [blocker, messages]);
  return null;
}

type Iec104BatchDraft = {
  groupId: number;
  source: DcConnectionInfo;
  destination: DcConnectionInfo;
  sourceTags: string[];
  template: Iec104BatchTemplate | null;
  points: Iec104Point[];
};

const ROUTE_TAG_DRAG_PREFIX = 'mskdsp-route-tag:';
const ROUTE_TAG_POINTER_SEPARATOR = '\u0000';

const serializeRouteTagDrag = ({ side, index }: RouteTagDrag): string =>
  `${ROUTE_TAG_DRAG_PREFIX}${side}:${index}`;

const parseRouteTagDrag = (value: string): RouteTagDrag | null => {
  const match = new RegExp(`^${ROUTE_TAG_DRAG_PREFIX}(source|destination):(\\d+)$`).exec(value);
  if (!match) return null;
  return { side: match[1] as RouteTagDrag['side'], index: Number(match[2]) };
};

const serializeRouteTagPointerKey = (side: RouteTagDrag['side'], tag: string): string =>
  `${side}${ROUTE_TAG_POINTER_SEPARATOR}${tag}`;

const parseRouteTagPointerKey = (value: string): { side: RouteTagDrag['side']; tag: string } | null => {
  const separatorIndex = value.indexOf(ROUTE_TAG_POINTER_SEPARATOR);
  if (separatorIndex < 0) return null;
  const side = value.slice(0, separatorIndex);
  if (side !== 'source' && side !== 'destination') return null;
  return { side, tag: value.slice(separatorIndex + ROUTE_TAG_POINTER_SEPARATOR.length) };
};

const formatTimestamp = (tsMs: number): string => {
  if (tsMs <= 0) return '-';
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};

const formatAge = (tsMs: number): string => {
  if (tsMs <= 0) return '-';
  const age = Math.max(0, Date.now() - tsMs);
  if (age < 1000) return '刚刚';
  if (age < 60000) return `${Math.floor(age / 1000)} 秒前`;
  return `${Math.floor(age / 60000)} 分钟前`;
};

const formatPointValue = (value: DcPointUpdate['value']): string => {
  if (!value) return '-';
  switch (value.type) {
    case 'Bool': return value.value ? '是' : '否';
    case 'Int': return String(value.value);
    case 'Double': return formatAutoRealtimeNumber(value.value);
    case 'Decimal': return formatDecimalDisplay(value.value);
    case 'String': return value.value;
    case 'Bytes': return `[${value.value.length} 字节]`;
    default: return '-';
  }
};

function useTagCandidates(connId: number | null) {
  return useCallback((offset: number, limit: number, search: string) => {
    if (!connId || connId < 0) return Promise.resolve({ items: [], total: 0 });
    return queryTagPage({ connId, offset, limit, search });
  }, [connId]);
}

const DataBus: React.FC = () => {
  const { modal: appModal } = AntApp.useApp();
  const modal = useMemo(() => createReadConfirmations(appModal), [appModal]);
  const dataRouter = useContext(UNSAFE_DataRouterContext);
  const [searchParams, setSearchParams] = useSearchParams();
  const { can, workspace } = useAppMode();
  const { read, write, clear } = useConfigDraft<RouteDraftSnapshot>('/data-bus');
  const retainedRoute = useHasConfigDraft('/data-bus');
  const [catalogCollapsed, setCatalogCollapsed] = useState(false);
  const [connectionSearch, setConnectionSearch] = useState('');
  const [catalogTagSearch, setCatalogTagSearch] = useState('');
  const [connections, setConnections] = useState<DcConnectionInfo[]>([]);
  const target = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [selection, setSelection] = useState<{ row: DcConnectionInfo; revision?: string; target: typeof target } | null>(null);
  const routeRequest = useRef(0);
  const [routes, setRoutes] = useState<DcRoute[]>([]);
  const [batchReadError, setBatchReadError] = useState('');
  const [editorError, setEditorError] = useState('');
  const [editorLoading, setEditorLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [connectionRefreshing, setConnectionRefreshing] = useState(false);
  const [routeModalOpen, setRouteModalOpen] = useState(false);
  const [editorTarget, setEditorTarget] = useState(target);
  const draftEpoch = useRef(0);
  const [iec104Batch, setIec104Batch] = useState<Iec104BatchDraft | null>(null);
  const view = can('realtime') ? normalizeDataBusView(searchParams.get(DATA_BUS_VIEW_QUERY_KEY)) : 'config';
  const [monitorConnId, setMonitorConnId] = useState<number | 'all'>('all');
  const [monitorSearch, setMonitorSearch] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const monitoring = view === 'monitor' && !target.pending;
  const [messageApi, contextHolder] = message.useMessage();
  const [routeDirections, setRouteDirections] = useState<RouteDirectionDraft[]>([]);
  const sampleTags = iec104Batch?.sourceTags;
  const draftTags = useMemo(() => {
    const byConnection = new Map<number, Set<string>>();
    const add = (id: number | null, tag: string) => {
      if (id === null || id <= 0) return;
      if (!byConnection.has(id)) byConnection.set(id, new Set());
      byConnection.get(id)!.add(tag);
    };
    for (const draft of routeDirections) {
      for (const pair of getDraftPairs(draft)) {
        if (!pair.sourceTag || !pair.destinationTag) continue;
        add(draft.sourceConnId, pair.sourceTag);
        add(draft.destinationConnId, pair.destinationTag);
      }
    }
    return byConnection;
  }, [routeDirections]);
  const tagDirectory = useMemo(() => createTagDirectory(connections, async id => ({
    conn_id: id, tags: await readCompleteTags(id, () => target === getModuleOpsConnectionChange(), undefined,
      [...new Set([...(draftTags.get(id) ?? []), ...(sampleTags ?? [])])]),
  })), [connections, draftTags, sampleTags, target]);
  useEffect(() => () => tagDirectory.cancelPending(), [tagDirectory]);
  const tagSnapshot = useSyncExternalStore(tagDirectory.subscribe, tagDirectory.getSnapshot, tagDirectory.getSnapshot);
  const allConnTags = tagSnapshot.tags;
  const [activeRouteDirectionId, setActiveRouteDirectionId] = useState<number | null>(null);
  const [routeDrag, setRouteDrag] = useState<RouteTagDrag | null>(null);
  const [routeSubmitting, setRouteSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const nextDraftId = useRef(0);
  const [routeInitial, setRouteInitial] = useState('');
  const routeConnections = useRef<DcConnectionInfo[]>([]);
  const routeDirty = useMemo(() => routeDirections.length > 0 && JSON.stringify(routeDirections) !== routeInitial,
    [routeDirections, routeInitial]);
  const activeGroupButtonRef = useRef<HTMLButtonElement | null>(null);
  const groupEditorRef = useRef<HTMLElement | null>(null);
  const [connectionChange, setConnectionChange] = useState<{ draftId: number; side: 'source' | 'destination'; connId: number } | null>(null);
  const [sourceTagSearch, setSourceTagSearch] = useState('');
  const [destinationTagSearch, setDestinationTagSearch] = useState('');
  const [selectedRouteKeys, setSelectedRouteKeys] = useState<string[]>([]);
  const [routeDeleting, setRouteDeleting] = useState(false);
  const deletingRef = useRef(false);
  const [routeSourceFilter, setRouteSourceFilter] = useState<number | 'all'>('all');
  const [routeDestinationFilter, setRouteDestinationFilter] = useState<number | 'all'>('all');
  const [routeSearch, setRouteSearch] = useState('');
  const routeFilters = useMemo(() => ({
    srcConnId: routeSourceFilter === 'all' ? 0 : routeSourceFilter,
    dstConnId: routeDestinationFilter === 'all' ? 0 : routeDestinationFilter,
    search: routeSearch, hideInternal: true,
  }), [routeSourceFilter, routeDestinationFilter, routeSearch]);
  const configuring = view === 'config' && !target.pending;
  const readDirectory = useCallback(async (offset: number, limit: number) => {
    try {
      if (getModuleOpsConnectionChange() !== target) throw new Error('设备已切换');
      return await queryConnectionPage({ offset, limit, search: connectionSearch });
    } finally {
      setConnectionRefreshing(false);
    }
  }, [connectionSearch, target]);
  const directory = useWindowPages({ enabled: configuring, initialSize: 5, read: readDirectory });
  const connectionRows = useWindowRows(directory);
  const connectionRef = useWindowScroll(directory.show);
  const loading = directory.loading || connectionRefreshing;
  const connectionError = directory.error;
  const connectionsReady = directory.ready && !connectionError && !loading;
  const selectedConn = selection?.target === target && selection.revision === directory.revision ? selection.row : null;
  const selectedConnId = selectedConn?.conn_id ?? null;
  const first = directory.items.get(0);
  useEffect(() => {
    if (!first || !connectionsReady || selectedConn || retainedRoute) return;
    let current = true;
    queueMicrotask(() => { if (current) setSelection({ row: first, revision: directory.revision, target }); });
    return () => { current = false; };
  }, [connectionsReady, first, selectedConn, retainedRoute, directory.revision, target]);
  const readCatalog = useCallback((offset: number, limit: number) => {
    if (!selectedConn) throw new Error('请选择连接');
    return queryTagPage({ connId: selectedConn.conn_id, offset, limit, search: catalogTagSearch });
  }, [selectedConn, catalogTagSearch]);
  const catalog = useWindowPages({ enabled: configuring && !catalogCollapsed && connectionsReady
    && !!selectedConn && selectedConn.tag_count !== 0, read: readCatalog, initialSize: 7 });
  const tagRows = useWindowRows(catalog);
  const tagRef = useWindowScroll(catalog.show);
  const refreshConnections = useCallback(() => {
    modal.invalidate();
    setSelection(null);
    setConnectionRefreshing(true);
    directory.refresh();
  }, [directory, modal]);

  const readRoutes = useCallback(async (offset: number, limit: number) => {
    try {
      if (getModuleOpsConnectionChange() !== target) throw new Error('设备已切换');
      return await queryRoutePage({ ...routeFilters, offset, limit });
    } finally {
      setRefreshing(false);
    }
  }, [routeFilters, target]);
  const routePage = useWindowPages({ enabled: configuring, initialSize: 10, read: readRoutes });
  const routeWindow = useWindowRows(routePage);
  const routeTotal = routePage.available ?? routePage.total;
  const routesLoading = routePage.loading || refreshing;
  const routeError = routePage.error;
  const routesReady = routePage.ready && !routesLoading && !routeError;
  // 已有配对或其反向都会触及同一个目的端。按连接与标签同时过滤，避免拉取整个上送连接。
  const routeScope = useMemo(() => {
    const ids = new Set<number>();
    const tags = new Set<string>();
    for (const draft of routeDirections) {
      if (!draft.destinationConnId || draft.destinationConnId < 0) continue;
      for (const pair of getDraftPairs(draft)) {
        if (!pair.sourceTag || !pair.destinationTag) continue;
        ids.add(draft.destinationConnId);
        tags.add(pair.destinationTag);
      }
    }
    const connIds = [...ids].sort((a, b) => a - b);
    const endpointTags = [...tags].sort();
    const legacyOwners = connections.filter(row => ids.has(row.conn_id));
    return { connIds, query: { connIds, endpointTags, legacyOwners }, key: ids.size ? JSON.stringify([connIds, endpointTags]) : '' };
  }, [connections, routeDirections]);
  const [checkedScope, setCheckedScope] = useState('');
  const checkingScope = routeModalOpen && !!routeScope.key && routeScope.key !== checkedScope;
  const editorMoved = routeModalOpen && editorTarget !== target;
  const routeReadOnly = !connectionsReady || !routesReady || routeSubmitting || routeDeleting || editorLoading
    || checkingScope || editorMoved || (routeModalOpen && !!editorError);
  useLayoutEffect(() => () => { ++draftEpoch.current; }, [activeRouteDirectionId, routeDirections, routeModalOpen]);
  useEffect(() => {
    if (!checkingScope || !configuring || editorMoved) return;
    const generation = routeRequest.current;
    let active = true;
    const current = () => active && generation === routeRequest.current && target === getModuleOpsConnectionChange();
    void readCompleteRoutes(current, routeScope.query).then(next => {
      if (!current()) return;
      setRoutes(next);
      setEditorError('');
      setCheckedScope(routeScope.key);
    }, error => {
      if (!current()) return;
      setCheckedScope(routeScope.key);
      setEditorError(formatErrorText(error) || '核对关联路由失败');
    });
    return () => { active = false; };
  }, [checkingScope, configuring, editorMoved, routeScope, target]);
  useLayoutEffect(() => modal.invalidate, [
    modal, view, connections, routes, routeReadOnly, routeModalOpen, routeDirections, selectedRouteKeys, routePage.revision, target,
  ]);
  useLayoutEffect(() => () => { ++routeRequest.current; }, [view, routeFilters, target]);

  const refreshRoutes = useCallback(async (verifyEditor = false) => {
    ++routeRequest.current;
    modal.invalidate();
    setSelectedRouteKeys([]);
    setRefreshing(true);
    routePage.refresh();
    // 只有显式提交后的草稿核对需要完整路由。列表刷新始终只回读当前窗口。
    if (verifyEditor) {
      const generation = routeRequest.current;
      const current = () => generation === routeRequest.current && target === getModuleOpsConnectionChange();
      try {
        const next = await readCompleteRoutes(current, routeScope.query);
        if (!current()) return;
        setCheckedScope(routeScope.key);
        setRoutes(next);
        setEditorError('');
      } catch (error) {
        if (current()) setEditorError(formatErrorText(error) || '核对完整路由失败');
      }
    }
  }, [modal, routePage, routeScope, target]);

  const legacyMonitor = useMemo(() => createLegacyMonitor(api), []);
  const readMonitor = useCallback(async (offset: number, limit: number) => {
    const query = { offset, limit, eitherConnId: monitorConnId === 'all' ? 0 : monitorConnId, search: monitorSearch };
    const page = await queryMonitorPage(query);
    if (target !== getModuleOpsConnectionChange()) throw new Error('设备已切换');
    return page ?? legacyMonitor.read(query);
  }, [legacyMonitor, monitorConnId, monitorSearch, target]);
  useLayoutEffect(() => () => legacyMonitor.cancel(), [legacyMonitor, monitoring, target]);
  const monitor = useWindowPages({ enabled: monitoring, read: readMonitor, initialSize: 12 });
  const realtimeRows = useWindowRows(monitor);
  const realtimeRef = useWindowScroll(monitor.show);
  const refreshRealtime = useCallback(() => {
    if (!monitoring || monitor.loading) return;
    legacyMonitor.refresh();
    monitor.refresh();
  }, [legacyMonitor, monitor, monitoring]);
  useEffect(() => {
    if (!monitoring || !autoRefresh || monitor.loading) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (document.visibilityState !== 'hidden') timer = window.setTimeout(refreshRealtime, 3000);
    };
    document.addEventListener('visibilitychange', schedule);
    schedule();
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [monitor.loading, autoRefresh, monitoring, refreshRealtime]);
  const lastRealtimeAt = monitor.receivedAt;
  const realtimeLoading = monitor.loading;

  const activeRouteDirection = routeDirections.find((direction) => direction.id === activeRouteDirectionId) ?? null;
  const routeBatchMode = activeRouteDirection?.mode ?? 'ordered';
  const routeSourceConnId = activeRouteDirection?.sourceConnId ?? null;
  const routeDestinationConnId = activeRouteDirection?.destinationConnId ?? null;
  const selectedSourceTags = useMemo(() => activeRouteDirection?.sourceTags ?? [], [activeRouteDirection]);
  const selectedDestinationTags = useMemo(() => activeRouteDirection?.destinationTags ?? [], [activeRouteDirection]);
  const customMappings = useMemo(() => activeRouteDirection?.customMappings ?? [], [activeRouteDirection]);
  const routeSourceConn = connections.find((conn) => conn.conn_id === routeSourceConnId) ?? null;
  const routeDestinationConn = connections.find((conn) => conn.conn_id === routeDestinationConnId) ?? null;
  const selectableConnections = useMemo(() => connections.filter((connection) => !isControlOrchestratorConnection(connection)), [connections]);
  const readSourceTags = useTagCandidates(routeSourceConnId);
  const readDestinationTags = useTagCandidates(routeDestinationConnId);

  const openCreateRoute = useCallback(async (sourceTag?: string) => {
    if (routeReadOnly || submittingRef.current || deletingRef.current) return;
    setBatchReadError('');
    const stored = read(routeDraftKey);
    const generation = ++routeRequest.current;
    const current = () => generation === routeRequest.current && target === getModuleOpsConnectionChange();
    // 恢复草稿需要按稳定身份核对离屏连接。普通新增使用当前源连接，其余选择器打开后再查询。
    const seed = selectedConn ?? first;
    let connections = seed ? [seed] : [];
    submittingRef.current = true;
    setEditorLoading(true);
    try {
      if (stored) {
        const ids = new Set(stored.directions.flatMap(row => [row.sourceConnId, row.destinationConnId]));
        const names = stored.connections.filter(row => ids.has(row.conn_id)).map(row => row.conn_name);
        connections = await readCompleteConnections(current, undefined, [...new Set(names)]);
      }
      if (!current()) return;
      setConnections(connections);
      setEditorTarget(target);
      setRoutes([]);
      setEditorError('');
      setCheckedScope('');
    } catch (error) {
      if (current()) messageApi.error('核对完整路由或连接失败，请重试。' + formatErrorText(error));
      return;
    } finally {
      submittingRef.current = false;
      setEditorLoading(false);
    }
    if (stored) {
      // 连接 ID 可能在设备重启或重建连接后被复用，以模块名和连接名恢复。
      const missing = new Map<number, DcConnectionInfo>();
      const restoreId = (id: number | null) => {
        const previous = stored.connections.find((connection) => connection.conn_id === id);
        if (!previous) return null;
        const current = connections.find((connection) => connection.module_name === previous.module_name && connection.conn_name === previous.conn_name);
        if (current) return current.conn_id;
        const retained = missing.get(previous.conn_id);
        if (retained) return retained.conn_id;
        // 缺失的连接使用独立占位 ID，保留旧身份和标签供下一次恢复。
        const placeholder = { ...previous, conn_id: -1 - missing.size };
        missing.set(previous.conn_id, placeholder);
        return placeholder.conn_id;
      };
      const restored = stored.directions.map((direction) => ({ ...direction, sourceConnId: restoreId(direction.sourceConnId), destinationConnId: restoreId(direction.destinationConnId) }));
      setRouteInitial(stored.initial);
      routeConnections.current = [...connections, ...missing.values()];
      nextDraftId.current = Math.max(0, ...restored.map((direction) => direction.id));
      setRouteDirections(restored);
      setActiveRouteDirectionId(stored.activeId);
      setRouteDrag(null);
      setRouteModalOpen(true);
      return;
    }
    const directionId = ++nextDraftId.current;
    setSourceTagSearch('');
    setDestinationTagSearch('');
    const selectedConnection = connections.find((connection) => connection.conn_id === selectedConnId) ?? null;
    const defaultSourceConnId = isControlOrchestratorConnection(selectedConnection)
      ? connections.find((connection) => !isControlOrchestratorConnection(connection))?.conn_id ?? null
      : selectedConnection?.conn_id ?? connections.find((connection) => !isControlOrchestratorConnection(connection))?.conn_id ?? null;
    const draft = createRouteDirectionDraft(directionId, defaultSourceConnId, null);
    setRouteInitial(JSON.stringify([draft]));
    routeConnections.current = connections;
    if (sourceTag && selectedConnection && !isControlOrchestratorConnection(selectedConnection)) draft.sourceTags = [sourceTag];
    setRouteDirections([draft]);
    setActiveRouteDirectionId(directionId);
    setRouteDrag(null);
    setRouteModalOpen(true);
    console.info('数据总线打开新增路由草稿', { sourceConnId: defaultSourceConnId, sourceTag: draft.sourceTags[0] });
  }, [first, messageApi, read, routeReadOnly, selectedConn, selectedConnId, target]);

  useLayoutEffect(() => {
    if (!routeModalOpen) return;
    if (routeDirty) {
      write(routeDraftKey, { directions: routeDirections, activeId: activeRouteDirectionId, initial: routeInitial, connections: routeConnections.current });
    } else clear(routeDraftKey);
  }, [activeRouteDirectionId, clear, routeDirections, routeDirty, routeInitial, routeModalOpen, write]);

  const updateActiveDirection = useCallback((patch: Partial<RouteDirectionDraft>) => {
    if (activeRouteDirectionId === null || submittingRef.current) return;
    setBatchReadError('');
    setRouteDirections((current) => current.map((direction) => (
      direction.id === activeRouteDirectionId ? { ...direction, ...patch } : direction
    )));
  }, [activeRouteDirectionId]);

  const focusGroup = useCallback((id: number) => {
    if (submittingRef.current) return;
    setBatchReadError('');
    setActiveRouteDirectionId(id);
    setRouteDrag(null);
    setSourceTagSearch('');
    setDestinationTagSearch('');
    groupEditorRef.current?.scrollTo({ top: 0 });
    console.info('数据总线切换映射组，保留各组草稿', { id });
  }, []);

  useEffect(() => {
    if (routeModalOpen) activeGroupButtonRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeRouteDirectionId, routeModalOpen]);

  const addMappingGroup = useCallback(() => {
    if (submittingRef.current) return;
    const id = ++nextDraftId.current;
    setRouteDirections((current) => [...current, createRouteDirectionDraft(id, null, null)]);
    focusGroup(id);
    console.info('数据总线已添加映射组', { id });
  }, [focusGroup]);

  const removeActiveDirection = useCallback(() => {
    if (!activeRouteDirection || routeDirections.length <= 1 || submittingRef.current) return;
    const remove = () => {
      const remaining = routeDirections.filter((direction) => direction.id !== activeRouteDirection.id);
      setRouteDirections(remaining);
      focusGroup(remaining[0].id);
      console.info('数据总线已删除映射组', { id: activeRouteDirection.id });
    };
    if (hasDraftSelection(activeRouteDirection)) {
      modal.confirm({ title: '删除当前映射组？', content: '该组已选点位和配对草稿将被删除。其他组保留。', okText: '删除映射组', cancelText: '保留', okButtonProps: { danger: true }, onOk: remove });
    } else remove();
  }, [activeRouteDirection, routeDirections, focusGroup, modal]);

  const requestConnectionChange = (side: 'source' | 'destination', selected?: DcConnectionInfo) => {
    if (!activeRouteDirection || submittingRef.current || !selected || isControlOrchestratorConnection(selected)) return;
    const connId = selected.conn_id;
    const previous = connections.find(row => row.conn_id === connId);
    if (previous && (previous.module_name !== selected.module_name || previous.conn_name !== selected.conn_name)) {
      messageApi.warning('连接编号已重新分配，请暂存后重新打开草稿核对');
      return;
    }
    if (!previous) setConnections(current => [...current, selected]);
    if (!routeConnections.current.some(row => row.conn_id === connId)) {
      routeConnections.current = [...routeConnections.current, selected];
    }
    const next = changeDraftConnection(activeRouteDirection, side, connId);
    if (next === activeRouteDirection) return;
    const affected = side === 'source'
      ? activeRouteDirection.sourceTags.length + activeRouteDirection.customMappings.filter((row) => row.sourceTag).length
      : activeRouteDirection.destinationTags.length + activeRouteDirection.customMappings.filter((row) => row.destinationTag).length;
    if (affected > 0) { console.info('数据总线已保护连接切换前的草稿', { side, affected }); setConnectionChange({ draftId: activeRouteDirection.id, side, connId }); }
    else updateActiveDirection(next);
  };

  const applyConnectionChange = (newGroup: boolean) => {
    if (!connectionChange || submittingRef.current) return;
    const current = routeDirections.find((draft) => draft.id === connectionChange.draftId);
    if (!current) return;
    const next = changeDraftConnection(current, connectionChange.side, connectionChange.connId);
    if (newGroup) {
      const id = ++nextDraftId.current;
      setRouteDirections((drafts) => [...drafts, { ...next, id }]);
      focusGroup(id);
    } else {
      setRouteDirections((drafts) => drafts.map((draft) => draft.id === current.id ? next : draft));
    }
    setConnectionChange(null);
    console.info('数据总线已更换映射连接', { side: connectionChange.side, newGroup });
  };

  const closeRouteModal = () => {
    if (submittingRef.current) return;
    const discard = () => {
      clear(routeDraftKey);
      setRouteModalOpen(false);
    };
    if (routeDirty) {
      modal.confirm({ title: '放弃本次路由草稿？', content: '关闭后，所有映射组中尚未创建的点位配对将被丢弃。', okText: '放弃草稿', cancelText: '继续配置', okButtonProps: { danger: true }, onOk: discard });
    } else discard();
  };

  const openIec104Batch = async () => {
    if (routeReadOnly || submittingRef.current || !activeRouteDirection || !routeSourceConn
      || routeDestinationConn?.module_name !== 'IEC104'
      || routeSourceConn.conn_id === routeDestinationConn.conn_id
      || selectedSourceTags.length === 0) return;

    submittingRef.current = true;
    setBatchReadError('');
    setRouteSubmitting(true);
    try {
      const generation = routeRequest.current;
      const current = () => generation === routeRequest.current && target === getModuleOpsConnectionChange();
      const [table, currentRoutes, currentConnections] = await Promise.all([
        api.iec104GetPointTable(routeDestinationConn.conn_name),
        readCompleteRoutes(current, { connIds: [routeDestinationConn.conn_id, ...routeScope.connIds],
          legacyOwners: [routeDestinationConn, ...routeScope.query.legacyOwners] }),
        readCompleteConnections(current),
      ]);
      if (!current()) return;
      for (const row of [routeSourceConn, routeDestinationConn]) {
        if (!currentConnections.some(item => item.conn_id === row.conn_id
          && item.module_name === row.module_name && item.conn_name === row.conn_name)) {
          throw new Error('样板连接已变化，请刷新后核对');
        }
      }
      setConnections(currentConnections);
      if (table.conn_name !== routeDestinationConn.conn_name) throw new Error('IEC104 点表与目标连接不匹配，请重新读取');
      if (!table.points.length) {
        messageApi.warning('目标 IEC104 连接尚未配置点表');
        return;
      }
      let template: Iec104BatchTemplate | null;
      try {
        template = resolveIec104BatchTemplate(selectedSourceTags, selectedDestinationTags, table.points);
      } catch (error) {
        messageApi.warning(formatErrorText(error));
        return;
      }
      // 不允许更早发起的页面刷新覆盖本次核对结果。
      ++routeRequest.current;
      setRoutes(currentRoutes);
      setIec104Batch({
        groupId: activeRouteDirection.id,
        source: routeSourceConn,
        destination: routeDestinationConn,
        sourceTags: selectedSourceTags,
        template,
        points: table.points,
      });
    } catch (error) {
      setBatchReadError(formatErrorText(error) || '未能读取 IEC104 点表或现有路由');
    } finally {
      submittingRef.current = false;
      setRouteSubmitting(false);
    }
  };

  const createIec104Batch = async (request: Iec104BatchCreateRequest) => {
    if (!iec104Batch || routeReadOnly || submittingRef.current) return;
    const revision = routeRequest.current;
    submittingRef.current = true;
    setRouteSubmitting(true);
    try {
      const current = () => revision === routeRequest.current && target === getModuleOpsConnectionChange();
      const [table, currentRoutes, currentConnections] = await Promise.all([
        api.iec104GetPointTable(iec104Batch.destination.conn_name),
        readCompleteRoutes(current, { connIds: [iec104Batch.destination.conn_id, ...routeScope.connIds],
          legacyOwners: [iec104Batch.destination, ...routeScope.query.legacyOwners] }),
        readCompleteConnections(current, [...request.deviceIds, iec104Batch.destination.conn_id]),
      ]);
      if (!current()) throw new Error('设备已切换，请重新核对样板');
      if (table.conn_name !== iec104Batch.destination.conn_name) throw new Error('IEC104 点表与目标连接不匹配，请重新读取');
      const connectionsById = new Map(connections.map((conn) => [conn.conn_id, conn]));
      const currentById = new Map(currentConnections.map((conn) => [conn.conn_id, conn]));
      const requireConnection = (id: number) => {
        const previous = connectionsById.get(id);
        const current = currentById.get(id);
        if (!previous || !current || previous.module_name !== current.module_name || previous.conn_name !== current.conn_name) {
          throw new Error('连接目录已变化，请返回并刷新连接后重新配置');
        }
        return current;
      };
      const destination = requireConnection(iec104Batch.destination.conn_id);
      const checked = await readDataCenterConnections(request.deviceIds.map(requireConnection), async (connection) => {
        const tags = await readCompleteTags(connection.conn_id, current, undefined, iec104Batch.sourceTags);
        return { connection, tags, startIoa: request.startIoas.get(connection.conn_id) };
      }, current);
      if (!checked || !current()) throw new Error('读取样板期间设备已切换');
      const devices = checked.map((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });
      // 提交前按原目标标签重新定位，避免点表变化后沿用旧地址绑定到其他点。
      const template = resolveIec104BatchTemplate(iec104Batch.sourceTags, iec104Batch.template?.destinationTags ?? [], table.points);
      const rows = planIec104BatchRoutes({
        sourceTags: iec104Batch.sourceTags,
        offsets: template?.offsets,
        devices,
        destination,
        points: table.points,
        firstIoa: template?.firstIoa ?? request.firstIoa,
        stride: request.stride,
        existingRoutes: currentRoutes,
      });
      ++routeRequest.current;
      setRoutes(currentRoutes);
      const previewChanged = rows.length !== request.previewRows.length || rows.some((row, index) => {
        const preview = request.previewRows[index];
        return row.connId !== preview.connId || row.ioa !== preview.ioa || row.sourceTag !== preview.sourceTag
          || row.targetTag !== preview.targetTag || row.status !== preview.status;
      });
      tagDirectory.update(devices);
      if (previewChanged) {
        setIec104Batch({ ...iec104Batch, template, points: table.points });
        throw new Error('点表或路由已变化，请核对更新后的预览再创建');
      }
      const newRoutes = rows.flatMap(({ status, route }) => status === 'ready' && route ? [route] : []);
      if (rows.some(({ status }) => status === 'conflict') || newRoutes.length === 0) {
        throw new Error('请处理映射冲突并确认有可创建的路由');
      }
      console.info('数据总线按样板批量创建 IEC104 路由', {
        destination: destination.conn_name,
        deviceCount: devices.length,
        routeCount: newRoutes.length,
      });
      try {
        await api.dcUpsertRoutes(newRoutes, false);
      } catch (error) {
        await refreshRoutes(true);
        throw new Error(`创建结果未确认，请核对刷新后的路由：${error}`);
      }
      messageApi.success(`已创建 ${newRoutes.length} 条 IEC104 路由`);
      // 仅保留样板本身因缺源点跳过的手工配对，按同一序号筛选两侧。
      const skipped = new Set(rows
        .filter((row) => template && row.connId === iec104Batch.source.conn_id && row.status === 'missing-source')
        .map((row) => row.sourceTag));
      const remaining = routeDirections.map((draft) => {
        if (draft.id !== iec104Batch.groupId) return draft;
        return {
          ...draft,
          sourceTags: draft.sourceTags.filter((tag) => skipped.has(tag)),
          destinationTags: draft.destinationTags.filter((_, index) => skipped.has(draft.sourceTags[index])),
        };
      });
      setRouteDirections(remaining);
      setIec104Batch(null);
      if (!remaining.some(hasDraftSelection)) {
        clear(routeDraftKey);
        setRouteModalOpen(false);
      }
      setRoutes([...currentRoutes, ...newRoutes]);
      await refreshRoutes();
    } finally {
      submittingRef.current = false;
      setRouteSubmitting(false);
    }
  };

  const { keys: existingRouteKeys, rowKey: routeKey } = useMemo(() => indexExistingRoutes(routes), [routes]);
  const draftRouteStatuses = useMemo(
    () => classifyDraftRoutes(routeDirections, connections, existingRouteKeys),
    [routeDirections, connections, existingRouteKeys],
  );
  const statusesByGroup = useMemo(() => {
    const result = new Map<number, typeof draftRouteStatuses>();
    for (const row of draftRouteStatuses) {
      if (!result.has(row.directionId)) result.set(row.directionId, []);
      result.get(row.directionId)!.push(row);
    }
    return result;
  }, [draftRouteStatuses]);
  const readyRoutes = useMemo(
    () => draftRouteStatuses.filter((item) => item.status === 'ready').map((item) => item.route),
    [draftRouteStatuses],
  );
  // 跨组提交会包含未展开的映射。只对完整配对的连接做标签核对，候选列表由选择器单独分页。
  const pairedIds = useMemo(() => [...new Set(readyRoutes
    .flatMap(({ src, dst }) => [src.conn_id, dst.conn_id])
    .filter((id): id is number => id !== undefined))], [readyRoutes]);
  const mappingIds = pairedIds;
  useEffect(() => {
    if (!routeModalOpen || !connectionsReady || editorMoved) return;
    const failed = tagDirectory.getSnapshot().failed;
    void tagDirectory.ensure(mappingIds.filter((id) => !failed.has(id)));
  }, [connectionsReady, editorMoved, mappingIds, routeModalOpen, tagDirectory]);

  const failedTagIds = mappingIds.filter((id) => tagSnapshot.failed.has(id));
  const loadingTags = mappingIds.some((id) => !allConnTags.has(id) && !tagSnapshot.failed.has(id));
  const missingTag = useMemo(() => {
    const available = new Map<number, Set<string>>();
    for (const { src, dst } of readyRoutes) {
      for (const endpoint of [src, dst]) {
        const id = endpoint.conn_id;
        if (id === undefined) return endpoint;
        const tags = allConnTags.get(id);
        if (!tags) continue;
        if (!available.has(id)) available.set(id, new Set(tags));
        if (!available.get(id)?.has(endpoint.tag)) return endpoint;
      }
    }
    return null;
  }, [allConnTags, readyRoutes]);
  const tagsUnconfirmed = !!missingTag || pairedIds.some((id) => !allConnTags.has(id));
  const createBlocked = routeReadOnly || tagsUnconfirmed;
  const existingRouteCount = draftRouteStatuses.filter((item) => item.status === 'existing').length;
  const duplicateRouteCount = draftRouteStatuses.filter((item) => item.status === 'duplicate').length;
  const bidirectionalRouteCount = draftRouteStatuses.filter((item) => item.status === 'bidirectional').length;
  const selfRouteCount = draftRouteStatuses.filter((item) => item.status === 'self').length;
  const incompletePairCount = useMemo(() => routeDirections.reduce((total, direction) => {
    const orderedIncomplete = Math.abs(direction.sourceTags.length - direction.destinationTags.length);
    const customIncomplete = direction.customMappings.filter((mapping) => {
      const hasSource = Boolean(mapping.sourceTag);
      const hasDestination = Boolean(mapping.destinationTag);
      return (hasSource || hasDestination) && !(hasSource && hasDestination);
    }).length;
    return total + orderedIncomplete + customIncomplete;
  }, 0), [routeDirections]);

  const submitRouteBatch = useCallback(async (routesToSubmit: DcRoute[]) => {
    if (createBlocked || submittingRef.current) return;
    if (routesToSubmit.length === 0) {
      messageApi.info('没有新的路由需要创建');
      return;
    }
    submittingRef.current = true;
    setRouteSubmitting(true);
    let writing = false;
    try {
      console.info('DataBus 批量创建路由', {
        routeCount: routesToSubmit.length,
        skippedExisting: existingRouteCount,
        skippedDuplicate: duplicateRouteCount,
        blockedBidirectional: bidirectionalRouteCount,
        incompletePairCount,
      });
      const generation = routeRequest.current;
      const current = () => generation === routeRequest.current && target === getModuleOpsConnectionChange();
      const [currentRoutes, currentConnections] = await Promise.all([
        readCompleteRoutes(current, routeScope.query),
        readCompleteConnections(current, pairedIds),
      ]);
      if (!current()) return;
      const byId = new Map(currentConnections.map(conn => [conn.conn_id, conn]));
      const changed = routesToSubmit.some(route => [route.src, route.dst].some(endpoint => {
        const connection = endpoint.conn_id === undefined ? undefined : byId.get(endpoint.conn_id);
        return !connection || connection.module_name !== endpoint.module_name || connection.conn_name !== endpoint.conn_name;
      }));
      if (changed) {
        messageApi.error('连接目录已变化，请暂存后重新打开草稿核对');
        return;
      }
      const checked = await readDataCenterConnections(pairedIds, async id => {
        const tags = await readCompleteTags(id, current, undefined, [...(draftTags.get(id) ?? [])]);
        return new Set(tags);
      }, current);
      if (!checked || !current()) return;
      const verified = new Map(checked.map((result, index) => {
        if (result.status === 'rejected') throw result.reason;
        return [pairedIds[index], result.value] as const;
      }));
      if (routesToSubmit.some(route => [route.src, route.dst].some(endpoint =>
        !verified.get(endpoint.conn_id ?? 0)?.has(endpoint.tag)))) {
        tagDirectory.update(currentConnections.map(connection => ({
          connection, tags: [...(verified.get(connection.conn_id) ?? [])],
        })));
        throw new Error('点名已变化，请核对后重试');
      }
      const currentKeys = indexExistingRoutes(currentRoutes);
      if (routesToSubmit.some(route => currentKeys.keys.has(currentKeys.rowKey(route))
        || currentKeys.keys.has(currentKeys.rowKey({ src: route.dst, dst: route.src })))) {
        setRoutes(currentRoutes);
        messageApi.warning('已有路由发生变化，请核对更新后的预览再创建');
        await refreshRoutes();
        return;
      }
      writing = true;
      await api.dcUpsertRoutes(routesToSubmit, false);
      messageApi.success(`已创建 ${routesToSubmit.length} 条路由`);
      clear(routeDraftKey);
      setRouteModalOpen(false);
      await refreshRoutes();
    } catch (e) {
      if (!writing) {
        messageApi.error('核对关联路由失败，未提交。' + formatErrorText(e));
        return;
      }
      messageApi.error(`批量添加路由结果未确认，正在重新读取。\n${formatErrorText(e)}`);
      // 回执丢失时只回读核对，保留草稿并重新标识已存在的路由。
      await refreshRoutes(true);
    } finally {
      submittingRef.current = false;
      setRouteSubmitting(false);
    }
  }, [bidirectionalRouteCount, clear, duplicateRouteCount, existingRouteCount, incompletePairCount, messageApi, refreshRoutes, createBlocked, pairedIds, routeScope, target, draftTags, tagDirectory]);

  const handleRouteSubmit = useCallback(async () => {
    if (createBlocked || submittingRef.current) return;
    if (!routeDirections.some(hasDraftSelection)) {
      messageApi.error('请先配置至少一条路由');
      return;
    }
    const incompleteDirectionCount = findInvalidConnectionGroups(routeDirections, connections).length;
    if (incompleteDirectionCount > 0) {
      console.warn('数据总线提交被连接校验阻止', { incompleteDirectionCount });
      messageApi.error(`还有 ${incompleteDirectionCount} 个映射组未选择有效的源连接和目标连接，请重新选择`);
      return;
    }
    const connectionChanged = routeDirections.filter(hasDraftSelection).some((direction) =>
      [direction.sourceConnId, direction.destinationConnId].some((id) => {
        const before = routeConnections.current.find((connection) => connection.conn_id === id);
        const current = connections.find((connection) => connection.conn_id === id);
        return before?.module_name !== current?.module_name || before?.conn_name !== current?.conn_name;
      }));
    if (connectionChanged) {
      messageApi.error('点位连接已变化，请暂存后重新打开草稿核对');
      return;
    }
    if (selfRouteCount > 0) {
      messageApi.error('请先处理预览中标记为自环的映射');
      return;
    }
    if (bidirectionalRouteCount > 0) {
      messageApi.error('当前存在双向路由：同一对点位不能同时配置两个方向');
      return;
    }
    if (readyRoutes.length === 0) {
      messageApi.info(existingRouteCount > 0 || duplicateRouteCount > 0 ? '完整配对的路由都已存在或重复' : '当前没有完整的路由配对');
      return;
    }
    if (incompletePairCount > 0) {
      modal.confirm({
        title: '存在未配对点位',
        content: `当前有 ${readyRoutes.length + existingRouteCount + duplicateRouteCount} 条完整配对，将创建其中 ${readyRoutes.length} 条新路由；已存在或本次重复的 ${existingRouteCount + duplicateRouteCount} 条会跳过，另有 ${incompletePairCount} 个点位未配对。请确认当前顺序是否正确。`,
        okText: `仅创建 ${readyRoutes.length} 条已配对路由`,
        cancelText: '返回调整',
        onOk: () => submitRouteBatch(readyRoutes),
      });
      return;
    }
    await submitRouteBatch(readyRoutes);
  }, [bidirectionalRouteCount, connections, duplicateRouteCount, existingRouteCount, incompletePairCount, messageApi, modal, readyRoutes, routeDirections, createBlocked, selfRouteCount, submitRouteBatch]);

  const toggleRouteTag = useCallback((side: 'source' | 'destination', tag: string) => {
    const current = side === 'source' ? selectedSourceTags : selectedDestinationTags;
    const next = current.includes(tag) ? current.filter((item) => item !== tag) : [...current, tag];
    updateActiveDirection(side === 'source' ? { sourceTags: next } : { destinationTags: next });
  }, [selectedDestinationTags, selectedSourceTags, updateActiveDirection]);

  const reorderRouteTags = useCallback((side: 'source' | 'destination', from: number, to: number) => {
    const current = side === 'source' ? selectedSourceTags : selectedDestinationTags;
    if (from === to || from < 0 || to < 0 || from >= current.length || to >= current.length) return;
    const next = [...current];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    updateActiveDirection(side === 'source' ? { sourceTags: next } : { destinationTags: next });
  }, [selectedDestinationTags, selectedSourceTags, updateActiveDirection]);

  const reorderRouteTagsByPointerKey = useCallback((fromKey: string, toKey: string) => {
    const from = parseRouteTagPointerKey(fromKey);
    const to = parseRouteTagPointerKey(toKey);
    if (!from || !to || from.side !== to.side) return;
    const current = from.side === 'source' ? selectedSourceTags : selectedDestinationTags;
    reorderRouteTags(from.side, current.indexOf(from.tag), current.indexOf(to.tag));
  }, [reorderRouteTags, selectedDestinationTags, selectedSourceTags]);

  const routePointerReorder = usePointerReorder({
    disabled: routeSubmitting || !routeModalOpen || routeBatchMode !== 'ordered',
    onReorder: reorderRouteTagsByPointerKey,
  });

  const handleRouteTagDragStart = useCallback((event: React.DragEvent<HTMLDivElement>, side: RouteTagDrag['side'], index: number) => {
    const drag = { side, index };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', serializeRouteTagDrag(drag));
    setRouteDrag(drag);
  }, []);

  const handleRouteTagDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const handleRouteTagDrop = useCallback((event: React.DragEvent<HTMLDivElement>, side: RouteTagDrag['side'], index: number) => {
    event.preventDefault();
    const drag = parseRouteTagDrag(event.dataTransfer.getData('text/plain')) ?? routeDrag;
    if (drag?.side === side) reorderRouteTags(side, drag.index, index);
    setRouteDrag(null);
  }, [reorderRouteTags, routeDrag]);

  const addCustomMapping = useCallback(() => {
    if (!activeRouteDirection) return;
    const nextId = Math.max(...activeRouteDirection.customMappings.map((mapping) => mapping.id), activeRouteDirection.id) + 1;
    updateActiveDirection({ customMappings: [...activeRouteDirection.customMappings, { id: nextId }] });
  }, [activeRouteDirection, updateActiveDirection]);

  const updateCustomMapping = useCallback((id: number, side: 'sourceTag' | 'destinationTag', value?: string) => {
    updateActiveDirection({
      customMappings: customMappings.map((mapping) => mapping.id === id ? { ...mapping, [side]: value || undefined } : mapping),
    });
  }, [customMappings, updateActiveDirection]);

  const removeCustomMapping = useCallback((id: number) => {
    updateActiveDirection({ customMappings: customMappings.filter((mapping) => mapping.id !== id) });
  }, [customMappings, updateActiveDirection]);

  const selectAllTags = async (side: 'source' | 'destination') => {
    const source = side === 'source';
    const id = source ? routeSourceConnId : routeDestinationConnId;
    if (!id || submittingRef.current) return;
    const generation = routeRequest.current;
    const current = () => generation === routeRequest.current && target === getModuleOpsConnectionChange();
    submittingRef.current = true;
    setRouteSubmitting(true);
    try {
      const tags = sortRouteTags(await readCompleteTags(id, current, source ? sourceTagSearch : destinationTagSearch));
      if (!current()) return;
      if (!tags.length) messageApi.info('没有符合筛选条件的标签');
      const patch = source
        ? { sourceTags: selectFilteredTags(selectedSourceTags, tags) }
        : { destinationTags: selectFilteredTags(selectedDestinationTags, tags) };
      setRouteDirections(directions => directions.map(item => item.id === activeRouteDirectionId ? { ...item, ...patch } : item));
    } catch (error) {
      if (current()) messageApi.error('完整标签读取失败，已保留当前选择。' + formatErrorText(error));
    } finally {
      submittingRef.current = false;
      setRouteSubmitting(false);
    }
  };
  const groupLabel = (draft: RouteDirectionDraft) => {
    const source = connections.find((conn) => conn.conn_id === draft.sourceConnId);
    const destination = connections.find((conn) => conn.conn_id === draft.destinationConnId);
    return `${source ? `${source.module_name}/${source.conn_name}` : '待选源连接'} → ${destination ? `${destination.module_name}/${destination.conn_name}` : '待选目标连接'}`;
  };
  const pairStatusLabel = (status?: string) => status === 'ready' ? '可创建' : status === 'existing' ? '已存在' : status === 'duplicate' ? '本次重复' : status === 'bidirectional' ? '双向不允许' : status === 'self' ? '自环' : '未配对';
  const pairStatusTag = (status?: string) => status === 'ready' && tagsUnconfirmed
    ? <Tag color="orange">待核对标签</Tag>
    : <Tag color={status === 'ready' ? 'green' : status === 'self' || status === 'bidirectional' ? 'red' : 'orange'}>{pairStatusLabel(status)}</Tag>;
  const previewSameNameMatch = async () => {
    if (!activeRouteDirection || editorMoved || submittingRef.current || !routeSourceConnId || !routeDestinationConnId) return;
    const generation = routeRequest.current;
    const epoch = ++draftEpoch.current;
    const current = () => generation === routeRequest.current && epoch === draftEpoch.current && target === getModuleOpsConnectionChange();
    try {
      const [source, destination] = await Promise.all([
        readCompleteTags(routeSourceConnId, current), readCompleteTags(routeDestinationConnId, current),
      ]);
      if (!current()) return;
      const matches = matchSameNameTags(source, destination);
      if (!matches.sourceTags.length) { messageApi.info('两侧暂无完全同名的标签'); return; }
      modal.confirm({
        title: `同名匹配预览（${matches.sourceTags.length} 对）`,
        width: 680,
        content: <div className="route-match-preview"><Text type="secondary">采用后将替换当前组的一对一选择，自定义映射保留。请核对以下配对。</Text>
          <DraftRows rows={matches.sourceTags} height={32} count={9}>{tag =>
            <div className="route-match-row" key={tag} title={tag}>{tag} → {tag}</div>}</DraftRows></div>,
        okText: '采用这些配对', cancelText: '返回配置',
        onOk: () => { if (current()) updateActiveDirection(matches); },
      });
    } catch (error) {
      if (current()) messageApi.error('读取同名标签失败。' + formatErrorText(error));
    }
  };
  const currentPairs = useMemo(() => activeRouteDirection
    ? getDraftPairs(activeRouteDirection).filter((pair) => pair.kind === routeBatchMode) : [],
  [activeRouteDirection, routeBatchMode]);
  const currentStatuses = useMemo(() => new Map(draftRouteStatuses
    .filter((row) => row.directionId === activeRouteDirectionId && row.kind === routeBatchMode)
    .map((row) => [row.id, row.status])), [activeRouteDirectionId, draftRouteStatuses, routeBatchMode]);
  const pairColumns: ColumnsType<(typeof currentPairs)[number]> = [
    { title: '序号', width: 60, fixed: 'left', render: (_, __, index) => index + 1 },
    { title: '源点位', dataIndex: 'sourceTag', render: (tag?: string) => tag || <Text type="secondary">待选择</Text> },
    { title: '目标点位', dataIndex: 'destinationTag', render: (tag?: string) => tag || <Text type="secondary">待选择</Text> },
    { title: '校验结果', width: 120, render: (_, pair) => pairStatusTag(currentStatuses.get(pair.id)) },
    { title: '操作', width: 70, fixed: 'right', render: (_, pair) => <Button type="text" danger size="small" onClick={() => { if (activeRouteDirection) updateActiveDirection(removeDraftPair(activeRouteDirection, pair.kind, pair.id)); }}>移除</Button> },
  ];

  const deleteRouteBatch = useCallback(async (routesToDelete: DcRoute[], successText: string) => {
    if (routeReadOnly || deletingRef.current || submittingRef.current) return;
    if (target !== getModuleOpsConnectionChange() || routesToDelete.some(isControlOrchestratorRoute)) {
      messageApi.error('连接已切换或包含内部路由，请刷新后核对');
      return;
    }
    if (routesToDelete.length === 0) {
      messageApi.info('没有可删除的路由');
      return;
    }
    deletingRef.current = true;
    setRouteDeleting(true);
    try {
      await api.dcDeleteRoutes(routesToDelete);
      messageApi.success(successText);
      setSelectedRouteKeys([]);
      await refreshRoutes();
    } catch (e) {
      messageApi.error(`删除路由结果未确认，正在重新读取。\n${formatErrorText(e)}`);
      await refreshRoutes();
    } finally {
      deletingRef.current = false;
      setRouteDeleting(false);
    }
  }, [messageApi, refreshRoutes, routeReadOnly, target]);

  const handleDeleteRoute = useCallback(async (route: DcRoute) => {
    await deleteRouteBatch([route], '路由已删除');
  }, [deleteRouteBatch]);

  const completeSelection = useCallback(async (action: 'select' | 'delete' | 'all') => {
    if (routeReadOnly || deletingRef.current || submittingRef.current) return;
    const generation = routeRequest.current;
    const current = () => generation === routeRequest.current && target === getModuleOpsConnectionChange();
    const all = action === 'all';
    deletingRef.current = true;
    setRouteDeleting(true);
    try {
      const rows = await collectDataCenterPages(async (offset, limit) => {
        const page = await queryRoutePage({ ...(all ? { hideInternal: true } : routeFilters), offset, limit });
        if (page.total !== (all ? routeTotal : routePage.total) || routePage.revision !== page.revision) {
          throw new Error('路由版本或总数已变化，请刷新后重新确认');
        }
        return page;
      }, current);
      if (!current()) return;
      const routes = rows;
      const visibleRoutes = routes.filter((route) => !isControlOrchestratorRoute(route));
      if (visibleRoutes.length !== rows.length || indexExistingRoutes(visibleRoutes).keys.size !== rows.length) {
        throw new Error('批量路由中存在内部或重复项，请刷新后核对');
      }
      if (action === 'select') {
        setSelectedRouteKeys(visibleRoutes.map(routeKey));
        return;
      }
      // 读取与写入使用同一代次，清除读取锁后同步移交给删除处理器。
      deletingRef.current = false;
      if (all) {
        await deleteRouteBatch(visibleRoutes, `已删除全部 ${visibleRoutes.length} 条路由`);
      } else {
        const selected = new Set(selectedRouteKeys);
        const selection = visibleRoutes.filter(row => selected.has(routeKey(row)));
        if (selection.length !== selected.size) throw new Error('所选路由已变化，请重新选择');
        await deleteRouteBatch(selection, `已删除 ${selection.length} 条路由`);
      }
    } catch (error) {
      if (current()) messageApi.error('批量路由核对失败，已停止操作。' + formatErrorText(error));
    } finally {
      deletingRef.current = false;
      setRouteDeleting(false);
    }
  }, [deleteRouteBatch, messageApi, routeFilters, routeKey, routePage.revision, routePage.total,
    routeReadOnly, routeTotal, selectedRouteKeys, target]);

  const handleDeleteSelectedRoutes = useCallback(() => {
    modal.confirm({
      title: '确认删除选中的路由？',
      content: `将删除 ${selectedRouteKeys.length} 条路由，此操作不可撤销。`,
      okText: '删除选中', cancelText: '取消', okButtonProps: { danger: true },
      onOk: () => completeSelection('delete'),
    });
  }, [completeSelection, modal, selectedRouteKeys]);

  const handleDeleteAllRoutes = useCallback(() => {
    modal.confirm({
      title: '确认删除全部路由？',
      content: `当前共 ${routeTotal} 条可管理路由，将全部删除，此操作不可撤销。`,
      okText: '全部删除', cancelText: '取消', okButtonProps: { danger: true },
      onOk: () => completeSelection('all'),
    });
  }, [completeSelection, modal, routeTotal]);

  const renderRealtimeEndpoint = (id: number, tag: string, connection?: DcConnectionInfo) => {
    return <div className="data-bus-realtime-endpoint">
      <Text strong>{tag}</Text>
      <Text type="secondary">{connection ? `${connection.module_name}/${connection.conn_name} · 编号 ${id}` : `连接_${id}`}</Text>
    </div>;
  };

  const realtimeColumns: ColumnsType<MonitorRow> = [
    { title: '来源', key: 'source', className: 'realtime-source', render: (_, item) => renderRealtimeEndpoint(item.src_conn_id, item.src_tag, item.source) },
    { title: '', key: 'direction', className: 'realtime-direction', width: 42, align: 'center', render: () => <Text type="secondary">→</Text> },
    { title: '目标', key: 'destination', className: 'realtime-destination', render: (_, item) => renderRealtimeEndpoint(item.dst_conn_id, item.dst_tag, item.destination) },
    { title: '当前值', key: 'value', className: 'realtime-value', align: 'right', width: 120, render: (_, item) => <span>{formatPointValue(item.value)}</span> },
    { title: '数据时间', key: 'timestamp', className: 'realtime-timestamp', width: 150, render: (_, item) => <Text className="data-bus-timestamp">{formatTimestamp(item.ts_ms)}</Text> },
    { title: '新鲜度', key: 'age', className: 'realtime-age', align: 'right', width: 96, render: (_, item) => formatAge(item.ts_ms) },
    { title: '质量', key: 'quality', className: 'realtime-quality', width: 90, render: (_, item) => { const quality = QUALITY_MAP[item.quality] ?? QUALITY_MAP[0]; return <Tag color={quality.color}>{quality.label}</Tag>; } },
  ];

  const filteredConnections = connectionRows.rows;
  const catalogTags = tagRows.rows;
  const hasFilters = !!routeSearch || routeSourceFilter !== 'all' || routeDestinationFilter !== 'all';
  const canCreateFromConnection = !routeReadOnly && !catalog.error && Boolean(selectedConn && !isControlOrchestratorConnection(selectedConn));
  const clearRouteFilters = useCallback(() => {
    setSelectedRouteKeys([]);
    setRouteSourceFilter('all');
    setRouteDestinationFilter('all');
    setRouteSearch('');
  }, []);
  const toggleCatalog = useCallback(() => {
    setCatalogCollapsed((current) => !current);
    console.info('数据总线切换连接目录显示', { collapsed: !catalogCollapsed });
  }, [catalogCollapsed]);

  const catalogRows = useMemo(() => catalogTags.map((tag) => (
    <li key={tag} className="data-bus-tag-row">
      <Text className="data-bus-tag-name" title={tag} copyable={{ text: tag, tooltips: ['复制标签', '已复制'] }}><span>{tag}</span></Text>
      <Tooltip title="以此点为源新增路由">
        <Button type="text" size="small" icon={<PlusOutlined />} aria-label={`以 ${tag} 为源新增路由`}
          disabled={!canCreateFromConnection} onClick={() => openCreateRoute(tag)} />
      </Tooltip>
    </li>
  )), [canCreateFromConnection, catalogTags, openCreateRoute]);

  const connectionReadState = <RemoteReadState label="连接目录" compact
    loading={loading} error={connectionError ?? undefined} stale={directory.ready}
    onRetry={refreshConnections} />;
  const routeReadState = routesReady && !checkingScope && (!routeModalOpen || !editorError)
    ? null : <RemoteReadState label="路由配置" loading={routesLoading || checkingScope}
      error={(routeModalOpen && editorError) || routeError || undefined} compact={routeTotal > 0 || routeModalOpen} stale={routePage.ready}
      onRetry={() => void refreshRoutes(!!editorError && routeModalOpen)} />;
  const showRealtimeTable = monitor.ready;

  const connectionPanel = (
    <Card
      className="data-bus-connection-card"
      title={<Space size={8}><span>连接与标签</span>{directory.ready && <Tag>{directory.available ?? directory.total}</Tag>}</Space>}
      size="small"
      extra={<Space size={0}><Button type="text" size="small" title="刷新连接列表" aria-label="刷新连接列表" icon={<ReloadOutlined aria-hidden />} loading={loading} onClick={() => void refreshConnections()} /><Button type="text" size="small" title="收起连接目录" aria-label="收起连接目录" icon={<MenuFoldOutlined />} onClick={toggleCatalog} /></Space>}
      styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', minHeight: 0 } }}
      style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
    >
      {connectionsReady ? <div className="data-bus-catalog-hint"><Text type="secondary">连接与标签由协议/控制页面自动同步，选择后可作为路由源。</Text></div> : connectionReadState}
      <div className="data-bus-connection-search"><Input aria-label="搜索连接" placeholder="搜索连接名称、模块或编号" prefix={<SearchOutlined />} allowClear value={connectionSearch} onChange={(event) => setConnectionSearch(event.target.value)} /></div>
      <div className="data-bus-connection-list" style={connectionRows.style} ref={connectionRef} aria-label="连接列表" aria-busy={loading}>
        {filteredConnections.map((item) => {
          const active = item.conn_id === selectedConnId;
          return <button key={item.conn_id} type="button" className={`data-bus-connection-item${active ? ' is-active' : ''}`} aria-pressed={active} disabled={!connectionsReady} onClick={() => { setSelection({ row: item, revision: directory.revision, target }); setCatalogTagSearch(''); }}>
            <span className="data-bus-connection-heading"><Text strong title={item.conn_name}>{item.conn_name}</Text><Tag color="blue">{item.module_name}</Tag></span>
            <Text type="secondary">编号 {item.conn_id} · {describeTagCount(item)}</Text>
          </button>;
        })}
        {connectionsReady && filteredConnections.length === 0 && <div className="data-bus-catalog-empty"><Text type="secondary">{directory.available ? '没有匹配的连接' : '暂无已注册连接，请先在协议页面配置连接'}</Text>{connectionSearch && <Button type="link" size="small" onClick={() => setConnectionSearch('')}>清空搜索</Button>}</div>}
      </div>
      <div className="data-bus-tag-directory">
        <div className="data-bus-tag-header"><Text strong>{selectedConn ? selectedConn.conn_name : '标签目录'}</Text>{selectedConn && (catalog.ready || selectedConn.tag_count === 0) && <Tag>{catalog.total} / {catalog.available ?? selectedConn.tag_count ?? catalog.total} 个标签</Tag>}</div>
        <div className="data-bus-tag-actions"><Button block icon={<PlusOutlined />} disabled={!canCreateFromConnection} onClick={() => openCreateRoute()}>以此连接为源新增</Button></div>
        <div className="data-bus-tag-search"><Input aria-label="搜索当前连接标签" placeholder="搜索当前连接标签" prefix={<SearchOutlined />} allowClear value={catalogTagSearch} onChange={(event) => setCatalogTagSearch(event.target.value)} /></div>
        <ul className="data-bus-tag-list" style={tagRows.style} ref={tagRef} aria-label="标签目录" aria-busy={catalog.loading}>
          {catalogRows}
          {connectionsReady && (catalog.error
            ? <li className="data-bus-catalog-empty"><Button size="small" onClick={catalog.retry}>读取标签失败，重试</Button></li>
            : catalog.loading ? <li className="data-bus-catalog-empty">正在读取标签…</li>
              : catalog.total === 0 && <li className="data-bus-catalog-empty"><Text type="secondary">{catalogTagSearch ? '没有匹配的标签' : selectedConn ? '该连接暂无已同步标签' : '请选择一个连接'}</Text>{catalogTagSearch && <Button type="link" size="small" onClick={() => setCatalogTagSearch('')}>清空搜索</Button>}</li>)}
        </ul>
      </div>
    </Card>
  );

  return <div className="data-bus-page">
    {contextHolder}
    {dataRouter && <RouteSubmitGuard submitting={routeSubmitting} />}
    {view === 'config' ? <ResizableSplit
      collapsible={false}
      className={`data-bus-config-grid${catalogCollapsed ? ' is-catalog-collapsed' : ''}`}
      defaultSize={400}
      minSize={340}
      maxSize={560}
      storageKey="mskdsp.layout.data-bus.config"
    >
      <div style={{ minHeight: 0 }}>{connectionPanel}</div>
      <Card className="data-bus-route-card" size="small" styles={{ body: { padding: 0 } }}
        title={<Space wrap size={8}>
          {catalogCollapsed && <Button type="text" size="small" title="展开连接目录" aria-label="展开连接目录" icon={<MenuUnfoldOutlined />} onClick={toggleCatalog} />}
          <span>路由配置</span>{routePage.ready && <Tag color="blue">{routeTotal}</Tag>}
          {retainedRoute && <Tag color="warning">未保存 · 草稿已暂存</Tag>}
        </Space>}
        extra={<div className="data-bus-route-actions">
          <Button icon={<ReloadOutlined aria-hidden />} loading={loading || routesLoading}
            disabled={loading || routesLoading || routeSubmitting || routeDeleting}
            onClick={() => { refreshConnections(); void refreshRoutes(); }}>刷新</Button>
          <Button type="primary" disabled={routeReadOnly} icon={<PlusOutlined aria-hidden />} onClick={() => openCreateRoute()}>{retainedRoute ? '继续编辑路由草稿' : '新增路由'}</Button>
          {routeTotal > 0 && <Dropdown disabled={routeReadOnly} menu={{
            items: [{ key: 'delete-all', label: '全部删除', danger: true, disabled: routeReadOnly }],
            onClick: ({ key }) => { if (key === 'delete-all') handleDeleteAllRoutes(); },
          }} trigger={['click']}>
            <Button disabled={routeReadOnly} aria-label="更多路由操作" title="更多路由操作" icon={<EllipsisOutlined />} />
          </Dropdown>}
        </div>}>
        <div className="data-bus-route-hint"><Text type="secondary">源点最新值 → 目标点</Text><Tooltip title="同一对点位不允许同时配置两个方向。控制编排自动维护的内部路由不在本页显示。已配置不代表正在转发。"><Button type="text" size="small" aria-label="路由规则说明" icon={<InfoCircleOutlined />} /></Tooltip>{can('realtime') && <Button type="link" size="small" onClick={() => { const next = new URLSearchParams(searchParams); next.set(DATA_BUS_VIEW_QUERY_KEY, 'monitor'); setSearchParams(next, { replace: true }); }}>查看运行数据</Button>}</div>
        {can('workspace.manage') && <div className="data-bus-route-hint"><Tag color="gold">离线工作区</Tag><Text>{workspace?.workspace_name ?? '未命名工作区'}</Text><Text type="secondary">仅修改本地工作区，不会自动下发到设备；可从顶部导出配置。</Text></div>}
        {catalogCollapsed && connectionReadState}
        {routeReadState}
        {routeTotal > 0 || hasFilters ? <><div className="route-filter-toolbar">
          <WindowSelect read={readSelectableConnections} getValue={connectionValue} getLabel={connectionLabel}
            placeholder="全部源连接" allowClear value={routeSourceFilter === 'all' ? undefined : routeSourceFilter}
            onChange={value => { setSelectedRouteKeys([]); setRouteSourceFilter(value ?? 'all'); }}
            style={{ width: 190 }} />
          <WindowSelect read={readSelectableConnections} getValue={connectionValue} getLabel={connectionLabel}
            placeholder="全部目标连接" allowClear value={routeDestinationFilter === 'all' ? undefined : routeDestinationFilter}
            onChange={value => { setSelectedRouteKeys([]); setRouteDestinationFilter(value ?? 'all'); }}
            style={{ width: 190 }} />
          <Input
            allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }}
            prefix={<SearchOutlined />}
            placeholder="筛选端点、标签或连接编号"
            value={routeSearch}
            onChange={(event) => { setSelectedRouteKeys([]); setRouteSearch(event.target.value); }}
            className="route-filter-search"
          />
          <Button
            type="text"
            onClick={clearRouteFilters}
            disabled={routeSourceFilter === 'all' && routeDestinationFilter === 'all' && routeSearch.trim() === ''}
          >
            清空筛选
          </Button>
          <Text type="secondary" className="route-filter-count">显示 {routePage.total} / 共 {routeTotal} 条</Text>
        </div>
        {selectedRouteKeys.length > 0 && <div className="data-bus-route-selection"><Text>已选 {selectedRouteKeys.length} 条</Text><Button danger size="small" icon={<DeleteOutlined />} loading={routeDeleting} disabled={routeReadOnly} onClick={handleDeleteSelectedRoutes}>删除选中</Button><Button type="text" size="small" onClick={() => setSelectedRouteKeys([])}>取消选择</Button></div>}
        <RouteTable
          routes={routeWindow.rows}
          windowRows={routeWindow}
          onSelectAll={checked => { if (checked) void completeSelection('select'); else setSelectedRouteKeys([]); }}
          readOnly={routeReadOnly}
          rowKey={routeKey}
          selectedRowKeys={selectedRouteKeys}
          onSelectionChange={setSelectedRouteKeys}
          onDelete={handleDeleteRoute}
          onClearFilters={clearRouteFilters}
        />
        </> : routesReady && connectionsReady && <div className="data-bus-route-empty"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<Space orientation="vertical" size={8}><Text strong>尚未配置路由</Text><Text type="secondary">将源点位的数据转发到目标点位</Text><Text type="secondary">从左侧选择连接或点位，或直接新增批量映射。</Text></Space>}><Button type="primary" disabled={routeReadOnly} icon={<PlusOutlined />} onClick={() => openCreateRoute()}>新增第一条路由</Button></Empty></div>}
      </Card>
    </ResizableSplit> : <Card className="data-bus-realtime-card" title={<Space size={8}>
      <span>实时值</span><Tag color={autoRefresh ? 'green' : 'default'} icon={autoRefresh ? <SyncOutlined spin /> : undefined}>
        {autoRefresh ? '自动刷新 3 秒' : '已暂停'}
      </Tag>
    </Space>} size="small" extra={<Space wrap>
      <Text type="secondary" className="data-bus-last-update">{lastRealtimeAt ? `上次更新 ${formatTimestamp(lastRealtimeAt)}` : '尚未更新'}</Text>
      <Switch checked={autoRefresh} checkedChildren="自动" unCheckedChildren="暂停" onChange={setAutoRefresh} />
      <Button icon={<ReloadOutlined aria-hidden />} loading={realtimeLoading}
        disabled={!monitoring || realtimeLoading} onClick={refreshRealtime}>刷新</Button>
    </Space>} styles={{ body: { padding: 0, minHeight: 0 } }} style={{ flex: 1, minHeight: 0 }}>
      {monitoring && <RemoteReadState label="实时值" loading={realtimeLoading}
        error={monitor.error || monitor.warning} stale={!!monitor.error && monitor.ready}
        compact={monitor.ready} onRetry={refreshRealtime} />}
      <div className="route-filter-toolbar">
        <WindowSelect read={readMonitorConnections} getValue={connectionValue} getLabel={connectionLabel}
          value={monitorConnId === 'all' ? undefined : monitorConnId} placeholder="全部连接" allowClear
          onChange={value => setMonitorConnId(value ?? 'all')} style={{ width: 220 }} />
        <Input className="route-filter-search" allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} prefix={<SearchOutlined />} placeholder="筛选标签或连接编号" value={monitorSearch} onChange={(event) => setMonitorSearch(event.target.value)} style={{ maxWidth: 320 }} />
        {showRealtimeTable && <Text type="secondary" className="route-filter-count">显示 {monitor.total} / 共 {monitor.available ?? monitor.total} 条快照</Text>}
      </div>
      {showRealtimeTable && <div className="data-bus-realtime-table data-bus-paged-table" ref={realtimeRef} style={realtimeRows.style}>
        <Table rowKey={(row: MonitorRow) => JSON.stringify([row.dst_conn_id, row.dst_tag])} tableLayout="fixed"
          columns={realtimeColumns} dataSource={realtimeRows.rows} pagination={false} size="middle"
          locale={{ emptyText: monitorSearch || monitorConnId !== 'all' ? '没有匹配的实时值' : '暂无最新值，请确认目标连接已启动并产生数据' }} />
      </div>}
    </Card>}
    <Modal
      title={<Space>批量新增路由{routeDirty && <Tag color="warning">未保存 · 草稿已暂存</Tag>}</Space>}
      className="route-mapping-modal"
      open={routeModalOpen && !iec104Batch}
      onOk={() => void handleRouteSubmit()}
      okText={tagsUnconfirmed ? '标签待核对' : readyRoutes.length > 0 ? `创建 ${readyRoutes.length} 条新路由` : '创建路由'}
      cancelText="取消"
      confirmLoading={routeSubmitting}
      onCancel={closeRouteModal}
      closable={{ disabled: routeSubmitting, 'aria-label': '关闭' }}
      maskClosable={!routeSubmitting}
      keyboard={!routeSubmitting}
      cancelButtonProps={{ disabled: routeSubmitting, autoInsertSpace: false }}
      okButtonProps={{ disabled: createBlocked }}
      styles={{ body: { padding: 0 } }}
      style={{ top: 24 }}
      width={1280}
      destroyOnClose
      footer={(_, { OkBtn, CancelBtn }) => <div className="route-modal-footer">
        <div className="route-total-summary" aria-live="polite">
          <Text>共 {routeDirections.length} 组 · {tagsUnconfirmed ? '待核对' : '可创建'} <Text strong>{readyRoutes.length}</Text> 条路由</Text>
          {existingRouteCount + duplicateRouteCount > 0 && <Tag color="orange">重复 {existingRouteCount + duplicateRouteCount} 条</Tag>}
          {bidirectionalRouteCount + selfRouteCount > 0 && <Tag color="red">冲突 {bidirectionalRouteCount + selfRouteCount} 条</Tag>}
          {incompletePairCount > 0 && <Tag color="orange">未配对 {incompletePairCount} 个</Tag>}
        </div>
        <Space wrap>{routeDirty && <Button disabled={routeSubmitting} onClick={() => setRouteModalOpen(false)}>暂存并收起</Button>}<CancelBtn /><OkBtn /></Space>
      </div>}
    >
      {editorMoved && <Alert type="warning" showIcon title="设备已切换，请暂存并重新打开草稿核对连接" />}
      <ConfigProvider componentDisabled={routeSubmitting || editorMoved}>
      <div className={`route-mapping-workspace${routeSubmitting ? ' route-editor-submitting' : ''}`}>
        <nav className="route-group-sidebar" aria-label="映射组列表">
          <div className="route-group-sidebar-header"><Text strong>映射组</Text><Tag>{routeDirections.length} 组</Tag></div>
          <Button block icon={<PlusOutlined aria-hidden />} onClick={addMappingGroup} disabled={routeSubmitting}>添加映射组</Button>
          <div className="route-group-list">
            {routeDirections.map((direction, index) => {
              const source = connections.find((conn) => conn.conn_id === direction.sourceConnId);
              const destination = connections.find((conn) => conn.conn_id === direction.destinationConnId);
              const rows = statusesByGroup.get(direction.id) ?? [];
              const conflict = rows.some((row) => row.status === 'self' || row.status === 'bidirectional');
              const incomplete = getDraftPairs(direction).some((pair) => !pair.sourceTag || !pair.destinationTag);
              const pending = !source || !destination || incomplete || !hasDraftSelection(direction);
              const active = direction.id === activeRouteDirectionId;
              return <button key={direction.id} type="button"
                ref={active ? activeGroupButtonRef : undefined}
                className={`route-group-card${active ? ' is-active' : ''}`}
                aria-current={active ? 'true' : undefined}
                aria-label={`映射组 ${index + 1}：${groupLabel(direction)}，${rows.length} 条路由，${conflict ? '有冲突' : pending ? '待完善' : '已配对'}`}
                disabled={routeSubmitting} onClick={() => focusGroup(direction.id)}>
                <span className="route-group-card-heading"><strong>映射组 {index + 1}</strong><Tag color={conflict ? 'red' : pending ? 'orange' : 'green'}>{conflict ? '有冲突' : pending ? '待完善' : '已配对'}</Tag></span>
                <span className="route-group-endpoint" title={source ? `${source.module_name}/${source.conn_name}` : undefined}><span>源</span><span>{source ? `${source.module_name}/${source.conn_name}` : '待选择源连接'}</span></span>
                <span className="route-group-endpoint" title={destination ? `${destination.module_name}/${destination.conn_name}` : undefined}><span>目标</span><span>{destination ? `${destination.module_name}/${destination.conn_name}` : '待选择目标连接'}</span></span>
                <span className="route-group-card-count">{rows.length} 条完整映射</span>
              </button>;
            })}
          </div>
          <Text type="secondary" className="route-group-sidebar-hint">各组草稿独立保留，创建时统一提交。</Text>
        </nav>
        <section ref={groupEditorRef} className="route-group-editor" aria-label="当前映射组配置">
        {routeReadState}
        <div className="route-group-editor-heading">
          <div><Text strong>配置映射组 {routeDirections.findIndex((group) => group.id === activeRouteDirectionId) + 1}</Text><Text type="secondary">选择连接和点位，完成本组映射。</Text></div>
          <Button danger icon={<DeleteOutlined aria-hidden />} onClick={removeActiveDirection} disabled={routeSubmitting || !activeRouteDirection || routeDirections.length <= 1}>删除当前组</Button>
        </div>
        <div className="route-mode-toolbar">
          <Segmented<RouteBatchMode>
            value={routeBatchMode}
            onChange={(value) => { updateActiveDirection({ mode: value }); console.info('数据总线切换配对模式，保留两种模式草稿', { mode: value }); }}
            options={[{ label: '一对一批量配对', value: 'ordered' }, { label: '自定义映射', value: 'custom' }]}
          />
          <Text type="secondary">{routeBatchMode === 'ordered' ? '两侧点位按顺序一对一配对。' : '逐行选择点位，可重复使用源点或目标点。'}</Text>
          {routeBatchMode === 'ordered' && routeDestinationConn?.module_name === 'IEC104' && (
            <Button
              disabled={!routeSourceConn || routeSourceConn.conn_id === routeDestinationConn.conn_id
                || selectedSourceTags.length === 0 || routeReadOnly}
              onClick={() => void openIec104Batch()}
            >
              按样板批量映射
            </Button>
          )}
        </div>

        <div className="route-connection-pickers">
          <div>
            <Text strong>源连接</Text>
            <WindowSelect read={readSelectableConnections} getValue={connectionValue} getLabel={connectionLabel}
              value={routeSourceConnId} selectedLabel={routeSourceConn ? connectionLabel(routeSourceConn) : undefined}
              placeholder="选择源连接" disabled={routeSubmitting}
              onChange={(_, row) => requestConnectionChange('source', row)} style={{ width: '100%', marginTop: 8 }} />
          </div>
          <div className="route-connection-arrow">→</div>
          <div>
            <Text strong>目标连接</Text>
            <WindowSelect read={readSelectableConnections} getValue={connectionValue} getLabel={connectionLabel}
              value={routeDestinationConnId} selectedLabel={routeDestinationConn ? connectionLabel(routeDestinationConn) : undefined}
              placeholder="选择目标连接" disabled={routeSubmitting}
              onChange={(_, row) => requestConnectionChange('destination', row)} style={{ width: '100%', marginTop: 8 }} />
          </div>
        </div>

        {batchReadError && <RemoteReadState compact label="IEC104 点表及路由" loading={false}
          error={batchReadError} onRetry={routeReadOnly ? undefined : () => void openIec104Batch()} />}
        {missingTag && <Alert type="warning" showIcon
          title={`连接 ${missingTag.module_name}/${missingTag.conn_name} 已无标签“${missingTag.tag}”`}
          description="请重新选择标签，或暂存草稿后刷新连接目录。当前配对已保留。" />}
        {loadingTags && <Text type="secondary">正在读取连接标签…</Text>}
        {failedTagIds.length > 0 && <Button size="small" danger onClick={() => void tagDirectory.ensure(failedTagIds)}>
          连接标签读取失败，重试
        </Button>}
        {routeBatchMode === 'ordered' ? (
          <div className="route-builder-grid">
            <div className="route-builder-panel route-builder-panel-source">
              <Text strong>源点位</Text>
              <div className="route-tag-tools"><Input size="small" allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} placeholder="搜索源标签" value={sourceTagSearch} onChange={(event) => setSourceTagSearch(event.target.value)} /><Button size="small" disabled={routeSubmitting || !routeSourceConn} onClick={() => void selectAllTags('source')}>全选筛选结果</Button></div>
              <Text type="secondary" className="route-builder-caption">点选标签，按点击顺序编号</Text>
              <WindowSelect mode="multiple" read={readSourceTags} getValue={tagValue} getLabel={tagValue}
                allowClear search={sourceTagSearch} value={selectedSourceTags}
                placeholder={routeSourceConnId ? '选择源标签' : '请先选择源连接'}
                disabled={routeSubmitting || !routeSourceConn || routeSourceConn.tag_count === 0}
                onChange={value => updateActiveDirection({ sourceTags: value })} style={{ width: '100%' }} />
              <div className="route-selected-list">
                <Text type="secondary">已选 {selectedSourceTags.length} 个</Text>
                <DraftRows rows={selectedSourceTags} height={34}>{(tag, index) => {
                  const pointerKey = serializeRouteTagPointerKey('source', tag);
                  return (
                    <div
                      key={tag}
                      className={`route-selected-item${routePointerReorder.activeKey === pointerKey ? ' is-dragging' : ''}`}
                      draggable
                      onPointerDown={(event) => routePointerReorder.onPointerDown(event, pointerKey)}
                      onPointerEnter={(event) => routePointerReorder.onPointerEnter(event, pointerKey)}
                      onDragStart={(event) => handleRouteTagDragStart(event, 'source', index)}
                      onDragOver={handleRouteTagDragOver}
                      onDrop={(event) => handleRouteTagDrop(event, 'source', index)}
                      onDragEnd={() => setRouteDrag(null)}
                    >
                      <HolderOutlined />
                      <span className="route-selected-index">{index + 1}</span>
                      <span className="route-selected-label" title={tag}>{tag}</span>
                      <Button type="text" size="small" title="移除源点位" aria-label={`移除源点位：${tag}`} icon={<DeleteOutlined aria-hidden />} onClick={() => toggleRouteTag('source', tag)} />
                    </div>
                  );
                }}</DraftRows>
              </div>
            </div>
            <div className="route-builder-panel route-builder-panel-destination">
              <Text strong>目标点位</Text>
              <div className="route-tag-tools"><Input size="small" allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} placeholder="搜索目标标签" value={destinationTagSearch} onChange={(event) => setDestinationTagSearch(event.target.value)} /><Button size="small" disabled={routeSubmitting || !routeDestinationConn} onClick={() => void selectAllTags('destination')}>全选筛选结果</Button></div>
              <Text type="secondary" className="route-builder-caption">点选标签，按点击顺序编号</Text>
              <WindowSelect mode="multiple" read={readDestinationTags} getValue={tagValue} getLabel={tagValue}
                allowClear search={destinationTagSearch} value={selectedDestinationTags}
                placeholder={routeDestinationConnId ? '选择目标标签' : '请先选择目标连接'}
                disabled={routeSubmitting || !routeDestinationConn || routeDestinationConn.tag_count === 0}
                onChange={value => updateActiveDirection({ destinationTags: value })} style={{ width: '100%' }} />
              <div className="route-selected-list">
                <Text type="secondary">已选 {selectedDestinationTags.length} 个</Text>
                <DraftRows rows={selectedDestinationTags} height={34}>{(tag, index) => {
                  const pointerKey = serializeRouteTagPointerKey('destination', tag);
                  return (
                    <div
                      key={tag}
                      className={`route-selected-item${routePointerReorder.activeKey === pointerKey ? ' is-dragging' : ''}`}
                      draggable
                      onPointerDown={(event) => routePointerReorder.onPointerDown(event, pointerKey)}
                      onPointerEnter={(event) => routePointerReorder.onPointerEnter(event, pointerKey)}
                      onDragStart={(event) => handleRouteTagDragStart(event, 'destination', index)}
                      onDragOver={handleRouteTagDragOver}
                      onDrop={(event) => handleRouteTagDrop(event, 'destination', index)}
                      onDragEnd={() => setRouteDrag(null)}
                    >
                      <HolderOutlined />
                      <span className="route-selected-index">{index + 1}</span>
                      <span className="route-selected-label" title={tag}>{tag}</span>
                      <Button type="text" size="small" title="移除目标点位" aria-label={`移除目标点位：${tag}`} icon={<DeleteOutlined aria-hidden />} onClick={() => toggleRouteTag('destination', tag)} />
                    </div>
                  );
                }}</DraftRows>
              </div>
            </div>
            <div className="route-pair-preview">
              <Space wrap><Text strong>配对预览</Text><Button size="small" onClick={() => void previewSameNameMatch()} disabled={routeSubmitting || !routeSourceConn || !routeDestinationConn}>按同名标签匹配</Button><Text type="secondary">调整上方两侧顺序后，按序号配对。</Text></Space>
              <Table virtual size="small" rowKey={(pair) => `${pair.kind}-${pair.id}`} columns={pairColumns} dataSource={currentPairs} pagination={false} scroll={{ y: 240, x: 560 }} locale={{ emptyText: '左右选择点位后显示配对关系' }} />
            </div>
          </div>
        ) : (
          <div className="route-custom-builder">
            <div className="route-custom-header"><Text strong>源点位</Text><span className="route-pair-arrow">→</span><Text strong>目标点位</Text><span /></div>
            <DraftRows rows={customMappings} height={42}>{mapping => {
              return <div className="route-custom-row" key={mapping.id}>
              <span className="route-custom-label" aria-hidden>源</span>
              <WindowSelect aria-label="源点位" read={readSourceTags} getValue={tagValue} getLabel={tagValue}
                allowClear value={mapping.sourceTag} placeholder="选择源标签"
                onChange={value => updateCustomMapping(mapping.id, 'sourceTag', value)}
                disabled={routeSubmitting || !routeSourceConn || routeSourceConn.tag_count === 0} />
              <span className="route-pair-arrow" aria-hidden>→</span>
              <span className="route-custom-label" aria-hidden>目标</span>
              <WindowSelect aria-label="目标点位" read={readDestinationTags} getValue={tagValue} getLabel={tagValue}
                allowClear value={mapping.destinationTag} placeholder="选择目标标签"
                onChange={value => updateCustomMapping(mapping.id, 'destinationTag', value)}
                disabled={routeSubmitting || !routeDestinationConn || routeDestinationConn.tag_count === 0} />
              <Button type="text" danger title="删除映射行" aria-label="删除映射行" icon={<DeleteOutlined aria-hidden />} onClick={() => removeCustomMapping(mapping.id)} />
            </div>;
            }}</DraftRows>
            <Button type="dashed" icon={<PlusOutlined aria-hidden />} onClick={addCustomMapping}>添加映射行</Button>
            <Text type="secondary">源点和目标点均可重复使用；多对一时后到值覆盖，不做求和或平均；同一对点位不能双向。</Text>
          </div>
        )}

        <details className="route-all-preview">
          <summary>全部映射明细（{draftRouteStatuses.length} 条）</summary>
          <div className="route-submit-summary">
          <Text type="secondary">两种模式的配对均纳入提交。同一对点位不能双向转发。点击组名返回调整。</Text>
          {!routeDirections.some(hasDraftSelection) && <Text type="secondary">暂无映射，请先选择连接和点位。</Text>}
          {routeDirections.map((direction, index) => {
            if (!hasDraftSelection(direction)) return null;
            const rows = statusesByGroup.get(direction.id) ?? [];
            const incomplete = getDraftPairs(direction).filter((pair) => !pair.sourceTag || !pair.destinationTag).length;
            return <div key={direction.id} className="route-group-summary">
              <Button type="link" size="small" onClick={() => focusGroup(direction.id)}>组 {index + 1} · {groupLabel(direction)} · {rows.length} 条{incomplete ? ` · 未配对 ${incomplete} 个` : ''}</Button>
              <DraftRows rows={rows} height={32} count={4}>{({ route, status, kind, id }) => <div key={`${kind}-${id}`} className="route-summary-row"><span>{kind === 'ordered' ? '批量' : '自定'}</span><span title={route.src.tag}>{route.src.tag}</span><span className="route-pair-arrow">→</span><span title={route.dst.tag}>{route.dst.tag}</span>{pairStatusTag(status)}</div>}</DraftRows>
            </div>;
          })}
          </div>
        </details>
        </section>
      </div>
      </ConfigProvider>
    </Modal>
    {iec104Batch && (
      <Iec104BatchRouteModal
        source={iec104Batch.source}
        sourceTags={iec104Batch.sourceTags}
        template={iec104Batch.template}
        destination={iec104Batch.destination}
        connections={selectableConnections}
        points={iec104Batch.points}
        existingRoutes={routes}
        routeReadState={routeReadState}
        allConnTags={allConnTags}
        failedTagIds={tagSnapshot.failed}
        loadTags={tagDirectory.ensure}
        onCancel={() => setIec104Batch(null)}
        onCreate={createIec104Batch}
      />
    )}
    <Modal title="更换连接将影响已选点位" closable={{ 'aria-label': '关闭' }} open={connectionChange !== null} onCancel={() => setConnectionChange(null)} footer={[
      <Button key="cancel" onClick={() => setConnectionChange(null)}>取消</Button>,
      <Button key="replace" danger onClick={() => applyConnectionChange(false)}>更换并清空本侧</Button>,
      <Button key="new" type="primary" onClick={() => applyConnectionChange(true)}>保留当前组并新建</Button>,
    ]}>
      <Text>更换{connectionChange?.side === 'source' ? '源' : '目标'}连接会清空本侧已选标签及自定义映射的本侧点位，另一侧选择保留。新建映射组会完整保留当前组草稿。</Text>
    </Modal>
  </div>;
};

export default DataBus;
