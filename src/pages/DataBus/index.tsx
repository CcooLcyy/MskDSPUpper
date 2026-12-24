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
  Select,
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
  classifyDraftRoutes, indexExistingRoutes, filterTags, sortRouteTags, selectFilteredTags,
  matchSameNameTags, findInvalidConnectionGroups,
} from './route-draft';
import type { RouteBatchMode, RouteDirectionDraft } from './route-draft';
import { Iec104BatchRouteModal } from './Iec104BatchRouteModal';
import type { Iec104BatchCreateRequest } from './Iec104BatchRouteModal';
import { planIec104BatchRoutes, resolveIec104BatchTemplate, type Iec104BatchTemplate } from './iec104-batch-routes';
import RouteTable from './RouteTable';
import { createTagDirectory, describeTagCount } from './tag-directory';
import './index.css';

const { Text } = Typography;
const EMPTY_TAGS: string[] = [];
const EMPTY_UPDATES: DcPointUpdate[] = [];

type RealtimeResult = {
  updates: DcPointUpdate[];
  receivedAt: number;
  error: string;
  stale: boolean;
};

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

function useTagCandidates(tags: string[], search: string) {
  const sorted = useMemo(() => sortRouteTags(tags), [tags]);
  return useMemo(() => {
    const filtered = search ? filterTags(sorted, search) : sorted;
    return { tags: filtered, options: filtered.map((tag) => ({ value: tag, label: tag })) };
  }, [search, sorted]);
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
  const [connectionError, setConnectionError] = useState('');
  const [selectedConnId, setSelectedConnId] = useState<number | null>(null);
  const tagDirectory = useMemo(() => createTagDirectory(connections, (id) => api.dcGetConnTags(id)), [connections]);
  useEffect(() => () => tagDirectory.cancelPending(), [tagDirectory]);
  const tagSnapshot = useSyncExternalStore(tagDirectory.subscribe, tagDirectory.getSnapshot, tagDirectory.getSnapshot);
  const allConnTags = tagSnapshot.tags;
  const connectionRequest = useRef(0);
  const routeRequest = useRef(0);
  const initialRouteRead = useRef(false);
  const [routes, setRoutes] = useState<DcRoute[]>([]);
  const [loading, setLoading] = useState(true);
  const [routesLoading, setRoutesLoading] = useState(true);
  const [routeError, setRouteError] = useState('');
  const [batchReadError, setBatchReadError] = useState('');
  const connectionsReady = !loading && !connectionError;
  const routesReady = !routesLoading && !routeError;
  const [realtime, setRealtime] = useState<RealtimeResult | null>(null);
  const realtimeUpdates = realtime?.updates ?? EMPTY_UPDATES;
  const lastRealtimeAt = realtime?.receivedAt ?? 0;
  const realtimeReader = useRef<{ refresh: () => void; setAuto: (enabled: boolean) => void } | null>(null);
  const realtimeInFlight = useRef<Promise<unknown> | null>(null);
  const [realtimeLoading, setRealtimeLoading] = useState(false);
  const [routeModalOpen, setRouteModalOpen] = useState(false);
  const [iec104Batch, setIec104Batch] = useState<Iec104BatchDraft | null>(null);
  const view = can('realtime') ? normalizeDataBusView(searchParams.get(DATA_BUS_VIEW_QUERY_KEY)) : 'config';
  const [monitorConnId, setMonitorConnId] = useState<number | 'all'>('all');
  const [monitorSearch, setMonitorSearch] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const monitoring = view === 'monitor' && connectionsReady && connections.length > 0;
  const [messageApi, contextHolder] = message.useMessage();
  const [routeDirections, setRouteDirections] = useState<RouteDirectionDraft[]>([]);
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
  const routeReadOnly = !connectionsReady || !routesReady || routeSubmitting || routeDeleting;
  useLayoutEffect(() => modal.invalidate, [
    modal, view, connections, routes, routeReadOnly, routeModalOpen, routeDirections, selectedRouteKeys,
  ]);
  const [routeSourceFilter, setRouteSourceFilter] = useState<number | 'all'>('all');
  const [routeDestinationFilter, setRouteDestinationFilter] = useState<number | 'all'>('all');
  const [routeSearch, setRouteSearch] = useState('');
  const visibleRoutes = useMemo(
    () => routes.filter((route) => !isControlOrchestratorRoute(route)),
    [routes],
  );

  const refreshConnections = useCallback(async () => {
    const request = ++connectionRequest.current;
    setLoading(true);
    setConnectionError('');
    try {
      const conns = await api.dcListConnections(true);
      if (request !== connectionRequest.current) return;
      setConnections(conns);
      // 重新获取的目录可能复用了连接编号，不能将旧快照挂到新连接上。
      setRealtime(null);
      setRealtimeLoading(false);
      setSelectedConnId((current) => conns.some((connection) => connection.conn_id === current) ? current : conns[0]?.conn_id ?? null);
    } catch (e) {
      if (request !== connectionRequest.current) return;
      setConnectionError(formatErrorText(e) || '未能读取连接列表');
      console.error('数据总线读取连接目录失败', e);
    } finally {
      if (request === connectionRequest.current) setLoading(false);
    }
  }, []);

  const refreshRoutes = useCallback(async (expectedRoutes?: DcRoute[]) => {
    const request = ++routeRequest.current;
    setRoutesLoading(true);
    setRouteError('');
    try {
      const nextRoutes = await api.dcListRoutes(0, '', 0, '', expectedRoutes);
      if (request !== routeRequest.current) return;
      setRoutes(nextRoutes);
      setSelectedRouteKeys([]);
      console.info('DataBus 路由列表已刷新，控制编排自动路由仅保留在内部', {
        routeCount: nextRoutes.length,
        hiddenRouteCount: nextRoutes.filter(isControlOrchestratorRoute).length,
      });
    } catch (e) {
      if (request !== routeRequest.current) return;
      setRouteError(formatErrorText(e) || '未能读取路由列表');
      console.error('数据总线读取路由失败', e);
    } finally {
      if (request === routeRequest.current) setRoutesLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void refreshConnections(); });
    return () => {
      active = false;
      connectionRequest.current += 1;
      routeRequest.current += 1;
    };
  }, [refreshConnections]);

  useEffect(() => {
    if (view !== 'config') return;
    let active = true;
    queueMicrotask(() => {
      if (!active || initialRouteRead.current) return;
      initialRouteRead.current = true;
      void refreshRoutes();
    });
    return () => { active = false; };
  }, [refreshRoutes, view]);

  useEffect(() => {
    if (!monitoring) return;
    let active = true;
    let automatic = false;
    let reading = false;
    let timer: number | undefined;
    const refresh = async (fromTimer = false) => {
      if (!active || reading) return;
      window.clearTimeout(timer);
      reading = true;
      setRealtimeLoading(true);
      try {
        // 视图切换能取消排队中的查询，但已发出的调用仍占用通道。新视图等旧批次退出后再读。
        if (realtimeInFlight.current) await realtimeInFlight.current;
        if (!active || (fromTimer && !automatic)) return;
        const batch = readDataCenterConnections(connections, (conn) => api.dcGetLatest(conn.conn_id, []), () => active);
        realtimeInFlight.current = batch;
        const results = await batch;
        if (realtimeInFlight.current === batch) realtimeInFlight.current = null;
        if (!active || !results) return;
        const failures = results.flatMap((result, index) => result.status === 'rejected'
          ? [`${connections[index].conn_name}（${formatErrorText(result.reason)}）`] : []);
        if (failures.length === results.length) {
          const error = `全部 ${failures.length} 个连接读取失败，首个失败连接为${failures[0]}`;
          setRealtime((previous) => ({
            updates: previous?.updates ?? EMPTY_UPDATES, receivedAt: previous?.receivedAt ?? 0,
            stale: !!previous?.updates.length, error,
          }));
          return;
        }
        const updates = results.flatMap((result) => result.status === 'fulfilled' ? result.value : []);
        const error = failures.length
          ? `${failures.length} 个连接读取失败，仅显示本轮读取成功的连接。首个失败连接为${failures[0]}` : '';
        setRealtime({ updates, receivedAt: Date.now(), error, stale: false });
      } finally {
        reading = false;
        if (active) {
          setRealtimeLoading(false);
          if (automatic) timer = window.setTimeout(() => void refresh(true), 3000);
        }
      }
    };
    // 手动刷新与轮询共用在途标记。暂停再恢复也不重发仍在等待的请求。
    realtimeReader.current = {
      refresh: () => void refresh(),
      setAuto(enabled) {
        automatic = enabled;
        window.clearTimeout(timer);
        if (enabled) queueMicrotask(() => { if (automatic) void refresh(true); });
        else if (!reading) setRealtimeLoading(false);
      },
    };
    return () => {
      active = false;
      window.clearTimeout(timer);
      realtimeReader.current = null;
    };
  }, [connections, monitoring]);
  useEffect(() => {
    realtimeReader.current?.setAuto(autoRefresh);
  }, [autoRefresh, connections, monitoring]);
  const refreshRealtime = () => realtimeReader.current?.refresh();

  const activeRouteDirection = routeDirections.find((direction) => direction.id === activeRouteDirectionId) ?? null;
  const routeBatchMode = activeRouteDirection?.mode ?? 'ordered';
  const routeSourceConnId = activeRouteDirection?.sourceConnId ?? null;
  const routeDestinationConnId = activeRouteDirection?.destinationConnId ?? null;
  const selectedSourceTags = useMemo(() => activeRouteDirection?.sourceTags ?? [], [activeRouteDirection]);
  const selectedDestinationTags = useMemo(() => activeRouteDirection?.destinationTags ?? [], [activeRouteDirection]);
  const customMappings = useMemo(() => activeRouteDirection?.customMappings ?? [], [activeRouteDirection]);
  const selectedConn = connections.find((conn) => conn.conn_id === selectedConnId) ?? null;
  const connTags = selectedConnId === null ? EMPTY_TAGS : allConnTags.get(selectedConnId) ?? EMPTY_TAGS;
  const routeSourceConn = connections.find((conn) => conn.conn_id === routeSourceConnId) ?? null;
  const routeDestinationConn = connections.find((conn) => conn.conn_id === routeDestinationConnId) ?? null;
  const routeSourceTags = routeSourceConnId === null || isControlOrchestratorConnection(routeSourceConn)
    ? EMPTY_TAGS : (allConnTags.get(routeSourceConnId) ?? EMPTY_TAGS);
  const routeDestinationTags = routeDestinationConnId === null || isControlOrchestratorConnection(routeDestinationConn)
    ? EMPTY_TAGS : (allConnTags.get(routeDestinationConnId) ?? EMPTY_TAGS);
  const selectableConnections = useMemo(() => connections.filter((connection) => !isControlOrchestratorConnection(connection)), [connections]);
  const routeConnectionOptions = useMemo(() => selectableConnections.map((connection) => ({
    value: connection.conn_id, label: `${connection.module_name}/${connection.conn_name}`,
  })), [selectableConnections]);

  useEffect(() => {
    if (connectionsReady && view === 'config' && !catalogCollapsed) void tagDirectory.ensure([selectedConnId]);
  }, [catalogCollapsed, connectionsReady, selectedConnId, tagDirectory, view]);

  const openCreateRoute = useCallback((sourceTag?: string) => {
    if (routeReadOnly) return;
    setBatchReadError('');
    const stored = read(routeDraftKey);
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
  }, [connections, read, routeReadOnly, selectedConnId]);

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

  const requestConnectionChange = (side: 'source' | 'destination', connId: number) => {
    if (!activeRouteDirection || submittingRef.current) return;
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
      const [table, currentRoutes] = await Promise.all([
        api.iec104GetPointTable(routeDestinationConn.conn_name),
        api.dcListRoutes(0, '', 0, '', routes),
      ]);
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
      const [table, currentRoutes, currentConnections] = await Promise.all([
        api.iec104GetPointTable(iec104Batch.destination.conn_name),
        api.dcListRoutes(0, '', 0, '', routes),
        api.dcListConnections(),
      ]);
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
        const response = await api.dcGetConnTags(connection.conn_id);
        if (response.conn_id !== connection.conn_id) throw new Error('标签响应连接编号不一致');
        return { connection, tags: response.tags, startIoa: request.startIoas.get(connection.conn_id) };
      }, () => revision === routeRequest.current);
      if (!checked || revision !== routeRequest.current) return;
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
        await refreshRoutes();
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
      await refreshRoutes([...currentRoutes, ...newRoutes]);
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
  const readyRoutes = useMemo(
    () => draftRouteStatuses.filter((item) => item.status === 'ready').map((item) => item.route),
    [draftRouteStatuses],
  );
  // 跨组提交会包含未展开的映射。按需读取本次新建路由两端与当前编辑组，不预读整个目录。
  const pairedIds = useMemo(() => [...new Set(readyRoutes
    .flatMap(({ src, dst }) => [src.conn_id, dst.conn_id])
    .filter((id): id is number => id !== undefined))], [readyRoutes]);
  const mappingIds = useMemo(() => {
    const ids = new Set(pairedIds);
    if (routeSourceConn) ids.add(routeSourceConn.conn_id);
    if (routeDestinationConn) ids.add(routeDestinationConn.conn_id);
    return [...ids];
  }, [pairedIds, routeSourceConn, routeDestinationConn]);
  useEffect(() => {
    if (!routeModalOpen || !connectionsReady) return;
    const failed = tagDirectory.getSnapshot().failed;
    void tagDirectory.ensure(mappingIds.filter((id) => !failed.has(id)));
  }, [connectionsReady, mappingIds, routeModalOpen, tagDirectory]);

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
    try {
      console.info('DataBus 批量创建路由', {
        routeCount: routesToSubmit.length,
        skippedExisting: existingRouteCount,
        skippedDuplicate: duplicateRouteCount,
        blockedBidirectional: bidirectionalRouteCount,
        incompletePairCount,
      });
      await api.dcUpsertRoutes(routesToSubmit, false);
      messageApi.success(`已创建 ${routesToSubmit.length} 条路由`);
      clear(routeDraftKey);
      setRouteModalOpen(false);
      await refreshRoutes([...routes, ...routesToSubmit]);
    } catch (e) {
      messageApi.error(`批量添加路由结果未确认，正在重新读取。\n${formatErrorText(e)}`);
      // 回执丢失时只回读核对，保留草稿并重新标识已存在的路由。
      await refreshRoutes(routes);
    } finally {
      submittingRef.current = false;
      setRouteSubmitting(false);
    }
  }, [bidirectionalRouteCount, clear, duplicateRouteCount, existingRouteCount, incompletePairCount, messageApi, refreshRoutes, createBlocked, routes]);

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

  const updateCustomMapping = useCallback((id: number, side: 'sourceTag' | 'destinationTag', value: string) => {
    updateActiveDirection({
      customMappings: customMappings.map((mapping) => mapping.id === id ? { ...mapping, [side]: value || undefined } : mapping),
    });
  }, [customMappings, updateActiveDirection]);

  const removeCustomMapping = useCallback((id: number) => {
    updateActiveDirection({ customMappings: customMappings.filter((mapping) => mapping.id !== id) });
  }, [customMappings, updateActiveDirection]);

  const sourceCandidates = useTagCandidates(routeSourceTags, routeBatchMode === 'ordered' ? sourceTagSearch : '');
  const destinationCandidates = useTagCandidates(routeDestinationTags, routeBatchMode === 'ordered' ? destinationTagSearch : '');
  const filteredSourceTags = sourceCandidates.tags;
  const filteredDestinationTags = destinationCandidates.tags;
  const groupLabel = (draft: RouteDirectionDraft) => {
    const source = connections.find((conn) => conn.conn_id === draft.sourceConnId);
    const destination = connections.find((conn) => conn.conn_id === draft.destinationConnId);
    return `${source ? `${source.module_name}/${source.conn_name}` : '待选源连接'} → ${destination ? `${destination.module_name}/${destination.conn_name}` : '待选目标连接'}`;
  };
  const pairStatusLabel = (status?: string) => status === 'ready' ? '可创建' : status === 'existing' ? '已存在' : status === 'duplicate' ? '本次重复' : status === 'bidirectional' ? '双向不允许' : status === 'self' ? '自环' : '未配对';
  const pairStatusTag = (status?: string) => status === 'ready' && tagsUnconfirmed
    ? <Tag color="orange">待核对标签</Tag>
    : <Tag color={status === 'ready' ? 'green' : status === 'self' || status === 'bidirectional' ? 'red' : 'orange'}>{pairStatusLabel(status)}</Tag>;
  const previewSameNameMatch = () => {
    if (!activeRouteDirection || submittingRef.current) return;
    const matches = matchSameNameTags(routeSourceTags, routeDestinationTags);
    if (matches.sourceTags.length === 0) { messageApi.info('两侧暂无完全同名的标签'); return; }
    modal.confirm({
      title: `同名匹配预览（${matches.sourceTags.length} 对）`,
      width: 680,
      content: <div className="route-match-preview"><Text type="secondary">采用后将替换当前组的一对一选择，自定义映射保留。请核对以下配对。</Text>{matches.sourceTags.map((tag) => <div key={tag}>{tag} → {tag}</div>)}</div>,
      okText: '采用这些配对', cancelText: '返回配置',
      onOk: () => { updateActiveDirection(matches); console.info('数据总线已采用同名标签配对', { count: matches.sourceTags.length }); },
    });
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
      const deleted = new Set(routesToDelete.map(routeKey));
      await refreshRoutes(routes.filter((route) => !deleted.has(routeKey(route))));
    } catch (e) {
      messageApi.error(`删除路由结果未确认，正在重新读取。\n${formatErrorText(e)}`);
      await refreshRoutes(routes);
    } finally {
      deletingRef.current = false;
      setRouteDeleting(false);
    }
  }, [messageApi, refreshRoutes, routeKey, routeReadOnly, routes]);

  const handleDeleteRoute = useCallback(async (route: DcRoute) => {
    await deleteRouteBatch([route], '路由已删除');
  }, [deleteRouteBatch]);

  const handleDeleteSelectedRoutes = useCallback(() => {
    const selected = new Set(selectedRouteKeys);
    const selectedRoutes = visibleRoutes.filter((route) => selected.has(routeKey(route)));
    modal.confirm({
      title: '确认删除选中的路由？',
      content: `将删除 ${selectedRoutes.length} 条路由，此操作不可撤销。`,
      okText: '删除选中',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () => deleteRouteBatch(selectedRoutes, `已删除 ${selectedRoutes.length} 条路由`),
    });
  }, [deleteRouteBatch, modal, routeKey, selectedRouteKeys, visibleRoutes]);

  const handleDeleteAllRoutes = useCallback(() => {
    modal.confirm({
      title: '确认删除全部路由？',
      content: `当前共 ${visibleRoutes.length} 条可管理路由，将全部删除，此操作不可撤销。`,
      okText: '全部删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () => deleteRouteBatch(visibleRoutes, `已删除全部 ${visibleRoutes.length} 条路由`),
    });
  }, [deleteRouteBatch, modal, visibleRoutes]);

  const renderRealtimeEndpoint = (id: number, tag: string) => {
    const connection = connections.find((item) => item.conn_id === id);
    return <div className="data-bus-realtime-endpoint">
      <Text strong>{tag}</Text>
      <Text type="secondary">{connection ? `${connection.module_name}/${connection.conn_name} · 编号 ${id}` : `连接_${id}`}</Text>
    </div>;
  };

  const realtimeColumns: ColumnsType<DcPointUpdate & { key: string }> = [
    { title: '来源', key: 'source', className: 'realtime-source', render: (_, item) => renderRealtimeEndpoint(item.src_conn_id, item.src_tag) },
    { title: '', key: 'direction', className: 'realtime-direction', width: 42, align: 'center', render: () => <Text type="secondary">→</Text> },
    { title: '目标', key: 'destination', className: 'realtime-destination', render: (_, item) => renderRealtimeEndpoint(item.dst_conn_id, item.dst_tag) },
    { title: '当前值', key: 'value', className: 'realtime-value', align: 'right', width: 120, render: (_, item) => <span>{formatPointValue(item.value)}</span> },
    { title: '数据时间', key: 'timestamp', className: 'realtime-timestamp', width: 150, render: (_, item) => <Text className="data-bus-timestamp">{formatTimestamp(item.ts_ms)}</Text> },
    { title: '新鲜度', key: 'age', className: 'realtime-age', align: 'right', width: 96, render: (_, item) => formatAge(item.ts_ms) },
    { title: '质量', key: 'quality', className: 'realtime-quality', width: 90, render: (_, item) => { const quality = QUALITY_MAP[item.quality] ?? QUALITY_MAP[0]; return <Tag color={quality.color}>{quality.label}</Tag>; } },
  ];

  const filteredRealtimeData = useMemo(() => realtimeUpdates
    .filter((item) => monitorConnId === 'all' || item.dst_conn_id === monitorConnId || item.src_conn_id === monitorConnId)
    .filter((item) => {
      const query = monitorSearch.trim().toLowerCase();
      if (!query) return true;
      return `${item.src_tag} ${item.dst_tag} ${item.src_conn_id} ${item.dst_conn_id}`.toLowerCase().includes(query);
    })
    .map((item, index) => ({ ...item, key: `${item.src_conn_id}:${item.src_tag}->${item.dst_conn_id}:${item.dst_tag}-${index}` })),
  [monitorConnId, monitorSearch, realtimeUpdates]);

  const filteredRoutes = useMemo(() => {
    const query = routeSearch.trim().toLowerCase();
    const sourceConnection = routeSourceFilter === 'all'
      ? null
      : connections.find((connection) => connection.conn_id === routeSourceFilter) ?? null;
    const destinationConnection = routeDestinationFilter === 'all'
      ? null
      : connections.find((connection) => connection.conn_id === routeDestinationFilter) ?? null;
    const matchesConnection = (
      endpoint: DcRoute['src'],
      connection: DcConnectionInfo | null,
    ): boolean => {
      if (!connection) return true;
      return endpoint.conn_id === connection.conn_id
        || (endpoint.module_name === connection.module_name && endpoint.conn_name === connection.conn_name);
    };

    return visibleRoutes.filter((route) => {
      if (!matchesConnection(route.src, sourceConnection) || !matchesConnection(route.dst, destinationConnection)) {
        return false;
      }
      if (!query) return true;
      const searchable = [
        route.src.module_name,
        route.src.conn_name,
        route.src.tag,
        route.src.conn_id,
        route.dst.module_name,
        route.dst.conn_name,
        route.dst.tag,
        route.dst.conn_id,
      ].map(String).join(' ').toLowerCase();
      return searchable.includes(query);
    });
  }, [connections, routeDestinationFilter, routeSearch, routeSourceFilter, visibleRoutes]);

  const filteredConnections = useMemo(() => connections.filter((connection) =>
    `${connection.module_name} ${connection.conn_name} ${connection.conn_id}`.toLowerCase().includes(connectionSearch.trim().toLowerCase())),
  [connections, connectionSearch]);
  const catalogTags = useMemo(() => filterTags(connTags, catalogTagSearch), [connTags, catalogTagSearch]);
  const canCreateFromConnection = !routeReadOnly && Boolean(selectedConn && !isControlOrchestratorConnection(selectedConn));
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
      <Text className="data-bus-tag-name" title={tag} copyable={{ text: tag, tooltips: ['复制标签', '已复制'] }}>{tag}</Text>
      <Tooltip title="以此点为源新增路由">
        <Button type="text" size="small" icon={<PlusOutlined />} aria-label={`以 ${tag} 为源新增路由`}
          disabled={!canCreateFromConnection} onClick={() => openCreateRoute(tag)} />
      </Tooltip>
    </li>
  )), [canCreateFromConnection, catalogTags, openCreateRoute]);

  const connectionReadState = useMemo(() => <RemoteReadState label="连接目录" compact
    loading={loading} error={connectionError} stale={connections.length > 0}
    onRetry={() => void refreshConnections()} />, [connectionError, connections.length, loading, refreshConnections]);
  const routeReadState = routesReady ? null : <RemoteReadState label="路由配置" loading={routesLoading}
    error={routeError} compact={visibleRoutes.length > 0 || routeModalOpen} stale={visibleRoutes.length > 0}
    onRetry={() => void refreshRoutes(routes)} />;
  const showRealtimeTable = connectionsReady && (connections.length === 0
    || (realtime && (!realtime.error || filteredRealtimeData.length > 0)));

  const connectionPanel = useMemo(() => (
    <Card
      className="data-bus-connection-card"
      title={<Space size={8}><span>连接与标签</span>{(connectionsReady || connections.length > 0) && <Tag>{connections.length}</Tag>}</Space>}
      size="small"
      extra={<Space size={0}><Button type="text" size="small" title="刷新连接列表" aria-label="刷新连接列表" icon={<ReloadOutlined aria-hidden />} loading={loading} onClick={() => void refreshConnections()} /><Button type="text" size="small" title="收起连接目录" aria-label="收起连接目录" icon={<MenuFoldOutlined />} onClick={toggleCatalog} /></Space>}
      styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column', minHeight: 0 } }}
      style={{ height: '100%', display: 'flex', flexDirection: 'column' }}
    >
      {connectionsReady ? <div className="data-bus-catalog-hint"><Text type="secondary">连接与标签由协议/控制页面自动同步，选择后可作为路由源。</Text></div> : connectionReadState}
      <div className="data-bus-connection-search"><Input aria-label="搜索连接" placeholder="搜索连接名称、模块或编号" prefix={<SearchOutlined />} allowClear value={connectionSearch} onChange={(event) => setConnectionSearch(event.target.value)} /></div>
      <div className="data-bus-connection-list" aria-label="连接列表" aria-busy={loading}>
        {filteredConnections.map((item) => {
          const active = item.conn_id === selectedConnId;
          return <button key={item.conn_id} type="button" className={`data-bus-connection-item${active ? ' is-active' : ''}`} aria-pressed={active} disabled={!connectionsReady} onClick={() => { setSelectedConnId(item.conn_id); setCatalogTagSearch(''); }}>
            <span className="data-bus-connection-heading"><Text strong>{item.conn_name}</Text><Tag color="blue">{item.module_name}</Tag></span>
            <Text type="secondary">编号 {item.conn_id} · {describeTagCount(item, tagSnapshot)}</Text>
          </button>;
        })}
        {connectionsReady && filteredConnections.length === 0 && <div className="data-bus-catalog-empty"><Text type="secondary">{connections.length ? '没有匹配的连接' : '暂无已注册连接，请先在协议页面配置连接'}</Text>{connectionSearch && <Button type="link" size="small" onClick={() => setConnectionSearch('')}>清空搜索</Button>}</div>}
      </div>
      <div className="data-bus-tag-directory">
        <div className="data-bus-tag-header"><Text strong>{selectedConn ? selectedConn.conn_name : '标签目录'}</Text>{selectedConn && allConnTags.has(selectedConn.conn_id) && <Tag>{catalogTags.length} / {connTags.length} 个标签</Tag>}</div>
        <div className="data-bus-tag-actions"><Button block icon={<PlusOutlined />} disabled={!canCreateFromConnection} onClick={() => openCreateRoute()}>以此连接为源新增</Button></div>
        <div className="data-bus-tag-search"><Input aria-label="搜索当前连接标签" placeholder="搜索当前连接标签" prefix={<SearchOutlined />} allowClear value={catalogTagSearch} onChange={(event) => setCatalogTagSearch(event.target.value)} /></div>
        <ul className="data-bus-tag-list" aria-label="标签目录">
          {catalogRows}
          {connectionsReady && (selectedConn && !allConnTags.has(selectedConn.conn_id)
            ? <li className="data-bus-catalog-empty">{tagSnapshot.failed.has(selectedConn.conn_id)
              ? <Button size="small" onClick={() => void tagDirectory.ensure([selectedConn.conn_id])}>读取标签失败，重试</Button>
              : '正在读取标签…'}</li>
            : catalogTags.length === 0 && <li className="data-bus-catalog-empty"><Text type="secondary">{catalogTagSearch ? '没有匹配的标签' : selectedConn ? '该连接暂无已同步标签' : '请选择一个连接'}</Text>{catalogTagSearch && <Button type="link" size="small" onClick={() => setCatalogTagSearch('')}>清空搜索</Button>}</li>)}
        </ul>
      </div>
    </Card>
  ), [allConnTags, canCreateFromConnection, catalogRows, catalogTagSearch, catalogTags.length, connTags.length, connectionSearch,
    connectionReadState, connections.length, connectionsReady, filteredConnections, loading, openCreateRoute, refreshConnections, selectedConn, selectedConnId,
    tagDirectory, tagSnapshot, toggleCatalog]);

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
          <span>路由配置</span>{(routesReady || visibleRoutes.length > 0) && <Tag color="blue">{visibleRoutes.length}</Tag>}
          {retainedRoute && <Tag color="warning">未保存 · 草稿已暂存</Tag>}
        </Space>}
        extra={<div className="data-bus-route-actions">
          <Button icon={<ReloadOutlined aria-hidden />} loading={loading || routesLoading}
            disabled={loading || routesLoading || routeSubmitting || routeDeleting}
            onClick={() => { void refreshConnections(); void refreshRoutes(routes); }}>刷新</Button>
          <Button type="primary" disabled={routeReadOnly} icon={<PlusOutlined aria-hidden />} onClick={() => openCreateRoute()}>{retainedRoute ? '继续编辑路由草稿' : '新增路由'}</Button>
          {visibleRoutes.length > 0 && <Dropdown disabled={routeReadOnly} menu={{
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
        {visibleRoutes.length > 0 ? <><div className="route-filter-toolbar">
          <Select<number | 'all'>
            value={routeSourceFilter}
            onChange={(value) => { setSelectedRouteKeys([]); setRouteSourceFilter(value ?? 'all'); }}
            options={[{ value: 'all', label: '全部源连接' }, ...routeConnectionOptions]}
            showSearch
            optionFilterProp="label"
            style={{ width: 190 }}
          />
          <Select<number | 'all'>
            value={routeDestinationFilter}
            onChange={(value) => { setSelectedRouteKeys([]); setRouteDestinationFilter(value ?? 'all'); }}
            options={[{ value: 'all', label: '全部目标连接' }, ...routeConnectionOptions]}
            showSearch
            optionFilterProp="label"
            style={{ width: 190 }}
          />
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
          <Text type="secondary" className="route-filter-count">显示 {filteredRoutes.length} / 共 {visibleRoutes.length} 条</Text>
        </div>
        {selectedRouteKeys.length > 0 && <div className="data-bus-route-selection"><Text>已选 {selectedRouteKeys.length} 条</Text><Button danger size="small" icon={<DeleteOutlined />} loading={routeDeleting} disabled={routeReadOnly} onClick={handleDeleteSelectedRoutes}>删除选中</Button><Button type="text" size="small" onClick={() => setSelectedRouteKeys([])}>取消选择</Button></div>}
        <RouteTable
          routes={filteredRoutes}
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
      <Button icon={<ReloadOutlined aria-hidden />} loading={loading || (monitoring && realtimeLoading)}
        disabled={loading || (monitoring && realtimeLoading)}
        onClick={() => { if (monitoring) refreshRealtime(); else void refreshConnections(); }}>刷新</Button>
    </Space>} styles={{ body: { padding: 0, minHeight: 0 } }} style={{ flex: 1, minHeight: 0 }}>
      {connectionReadState}
      {monitoring && <RemoteReadState label="实时值" loading={(!realtime && (autoRefresh || realtimeLoading)) || (realtimeLoading && !!realtime?.error)}
        error={realtime?.error} stale={realtime?.stale} compact={realtimeUpdates.length > 0} onRetry={refreshRealtime} />}
      <div className="route-filter-toolbar">
        <Select disabled={!connectionsReady} value={monitorConnId} onChange={setMonitorConnId} style={{ width: 220 }} options={[{ value: 'all', label: '全部连接' }, ...connections.map((conn) => ({ value: conn.conn_id, label: `${conn.module_name}/${conn.conn_name}` }))]} />
        <Input className="route-filter-search" allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} prefix={<SearchOutlined />} placeholder="筛选标签或连接编号" value={monitorSearch} onChange={(event) => setMonitorSearch(event.target.value)} style={{ maxWidth: 320 }} />
        {showRealtimeTable && <Text type="secondary" className="route-filter-count">显示 {filteredRealtimeData.length} / 共 {realtimeUpdates.length} 条快照</Text>}
      </div>
      {showRealtimeTable && <div className="data-bus-realtime-table">
        <Table rowKey="key" tableLayout="fixed" columns={realtimeColumns} dataSource={filteredRealtimeData}
          pagination={false} size="middle" locale={{ emptyText: connections.length ? '暂无最新值，请确认目标连接已启动并产生数据' : '暂无已注册连接' }} />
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
      <ConfigProvider componentDisabled={routeSubmitting}>
      <div className={`route-mapping-workspace${routeSubmitting ? ' route-editor-submitting' : ''}`}>
        <nav className="route-group-sidebar" aria-label="映射组列表">
          <div className="route-group-sidebar-header"><Text strong>映射组</Text><Tag>{routeDirections.length} 组</Tag></div>
          <Button block icon={<PlusOutlined aria-hidden />} onClick={addMappingGroup} disabled={routeSubmitting}>添加映射组</Button>
          <div className="route-group-list">
            {routeDirections.map((direction, index) => {
              const source = connections.find((conn) => conn.conn_id === direction.sourceConnId);
              const destination = connections.find((conn) => conn.conn_id === direction.destinationConnId);
              const rows = draftRouteStatuses.filter((row) => row.directionId === direction.id);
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
            <Select
              showSearch
              value={routeSourceConnId ?? undefined}
              placeholder="选择源连接"
              options={routeConnectionOptions}
              onChange={(value) => requestConnectionChange('source', value)}
              style={{ width: '100%', marginTop: 8 }}
              optionFilterProp="label"
            />
          </div>
          <div className="route-connection-arrow">→</div>
          <div>
            <Text strong>目标连接</Text>
            <Select
              showSearch
              value={routeDestinationConnId ?? undefined}
              placeholder="选择目标连接"
              options={routeConnectionOptions}
              onChange={(value) => requestConnectionChange('destination', value)}
              style={{ width: '100%', marginTop: 8 }}
              optionFilterProp="label"
            />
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
              <div className="route-tag-tools"><Input size="small" allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} placeholder="搜索源标签" value={sourceTagSearch} onChange={(event) => setSourceTagSearch(event.target.value)} /><Button size="small" disabled={routeSubmitting || filteredSourceTags.length === 0} onClick={() => updateActiveDirection({ sourceTags: selectFilteredTags(selectedSourceTags, filteredSourceTags) })}>全选筛选结果</Button></div>
              <Text type="secondary" className="route-builder-caption">点选标签，按点击顺序编号</Text>
              <Select
                mode="multiple"
                showSearch
                allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }}
                value={selectedSourceTags}
                placeholder={routeSourceConnId ? '选择源标签' : '请先选择源连接'}
                options={sourceCandidates.options}
                disabled={routeSubmitting || !routeSourceConnId || routeSourceTags.length === 0}
                onChange={(value) => updateActiveDirection({ sourceTags: value })}
                optionFilterProp="label"
                maxTagCount={0}
                maxTagPlaceholder={() => selectedSourceTags.length > 0 ? `${selectedSourceTags.length} 个点位已选` : '选择源标签'}
                notFoundContent={routeSourceConnId ? '该连接暂无标签' : '请先选择源连接'}
                style={{ width: '100%' }}
              />
              <div className="route-selected-list">
                <Text type="secondary">已选 {selectedSourceTags.length} 个</Text>
                {selectedSourceTags.map((tag, index) => {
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
                      <span className="route-selected-label">{tag}</span>
                      <Button type="text" size="small" title="移除源点位" aria-label={`移除源点位：${tag}`} icon={<DeleteOutlined aria-hidden />} onClick={() => toggleRouteTag('source', tag)} />
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="route-builder-panel route-builder-panel-destination">
              <Text strong>目标点位</Text>
              <div className="route-tag-tools"><Input size="small" allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} placeholder="搜索目标标签" value={destinationTagSearch} onChange={(event) => setDestinationTagSearch(event.target.value)} /><Button size="small" disabled={routeSubmitting || filteredDestinationTags.length === 0} onClick={() => updateActiveDirection({ destinationTags: selectFilteredTags(selectedDestinationTags, filteredDestinationTags) })}>全选筛选结果</Button></div>
              <Text type="secondary" className="route-builder-caption">点选标签，按点击顺序编号</Text>
              <Select
                mode="multiple"
                showSearch
                allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }}
                value={selectedDestinationTags}
                placeholder={routeDestinationConnId ? '选择目标标签' : '请先选择目标连接'}
                options={destinationCandidates.options}
                disabled={routeSubmitting || !routeDestinationConnId || routeDestinationTags.length === 0}
                onChange={(value) => updateActiveDirection({ destinationTags: value })}
                optionFilterProp="label"
                maxTagCount={0}
                maxTagPlaceholder={() => selectedDestinationTags.length > 0 ? `${selectedDestinationTags.length} 个点位已选` : '选择目标标签'}
                notFoundContent={routeDestinationConnId ? '该连接暂无标签' : '请先选择目标连接'}
                style={{ width: '100%' }}
              />
              <div className="route-selected-list">
                <Text type="secondary">已选 {selectedDestinationTags.length} 个</Text>
                {selectedDestinationTags.map((tag, index) => {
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
                      <span className="route-selected-label">{tag}</span>
                      <Button type="text" size="small" title="移除目标点位" aria-label={`移除目标点位：${tag}`} icon={<DeleteOutlined aria-hidden />} onClick={() => toggleRouteTag('destination', tag)} />
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="route-pair-preview">
              <Space wrap><Text strong>配对预览</Text><Button size="small" onClick={previewSameNameMatch} disabled={routeSubmitting || !routeSourceTags.length || !routeDestinationTags.length}>按同名标签匹配</Button><Text type="secondary">调整上方两侧顺序后，按序号配对。</Text></Space>
              <Table virtual size="small" rowKey={(pair) => `${pair.kind}-${pair.id}`} columns={pairColumns} dataSource={currentPairs} pagination={false} scroll={{ y: 240, x: 560 }} locale={{ emptyText: '左右选择点位后显示配对关系' }} />
            </div>
          </div>
        ) : (
          <div className="route-custom-builder">
            <div className="route-custom-header"><Text strong>源点位</Text><span className="route-pair-arrow">→</span><Text strong>目标点位</Text><span /></div>
            {customMappings.map((mapping) => {
              return <div className="route-custom-row" key={mapping.id}>
              <span className="route-custom-label" aria-hidden>源</span>
              <Select aria-label="源点位" showSearch allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} value={mapping.sourceTag} placeholder="选择源标签" options={sourceCandidates.options} onChange={(value) => updateCustomMapping(mapping.id, 'sourceTag', value)} disabled={routeSubmitting || !routeSourceTags.length} optionFilterProp="label" />
              <span className="route-pair-arrow" aria-hidden>→</span>
              <span className="route-custom-label" aria-hidden>目标</span>
              <Select aria-label="目标点位" showSearch allowClear={{ clearIcon: <CloseCircleFilled aria-label="清空" /> }} value={mapping.destinationTag} placeholder="选择目标标签" options={destinationCandidates.options} onChange={(value) => updateCustomMapping(mapping.id, 'destinationTag', value)} disabled={routeSubmitting || !routeDestinationTags.length} optionFilterProp="label" />
              <Button type="text" danger title="删除映射行" aria-label="删除映射行" icon={<DeleteOutlined aria-hidden />} onClick={() => removeCustomMapping(mapping.id)} />
            </div>;
            })}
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
            const rows = draftRouteStatuses.filter((row) => row.directionId === direction.id);
            const incomplete = getDraftPairs(direction).filter((pair) => !pair.sourceTag || !pair.destinationTag).length;
            return <div key={direction.id} className="route-group-summary">
              <Button type="link" size="small" onClick={() => focusGroup(direction.id)}>组 {index + 1} · {groupLabel(direction)} · {rows.length} 条{incomplete ? ` · 未配对 ${incomplete} 个` : ''}</Button>
              {rows.map(({ route, status, kind, id }) => <div key={`${kind}-${id}`} className="route-summary-row"><span>{kind === 'ordered' ? '批量' : '自定'}</span><span title={route.src.tag}>{route.src.tag}</span><span className="route-pair-arrow">→</span><span title={route.dst.tag}>{route.dst.tag}</span>{pairStatusTag(status)}</div>)}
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
