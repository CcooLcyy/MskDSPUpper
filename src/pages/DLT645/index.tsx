import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Col, Form, Input, InputNumber, message, Modal, Row, Select, Space, Switch, Tag } from 'antd';
import { MinusCircleOutlined, PlusOutlined } from '@ant-design/icons';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../adapters';
import { useProtocolLinks } from '../../components/protocol/use-protocol-links';
import { useFormDraft } from '../../drafts/use-form-draft';
import type { Dlt645LinkConfig, Dlt645Point, Dlt645Block, Dlt645BlockItem } from '../../adapters';
import ProtocolConnectionList from '../../components/protocol/ProtocolConnectionList';
import UnavailableLogPanel from '../../components/protocol/UnavailableLogPanel';
import ResizableSplit from '../../components/layout/ResizableSplit';
import { PARAMETER_HELP } from '../../components/help/parameter-help';
import { normalizeProtocolView, PROTOCOL_VIEW_QUERY_KEY } from '../../components/protocol/protocol-view';
import { buildDuplicateConnectionName, isNotFoundError } from '../../utils/connection-copy';
import { getDecimalTextError, toDecimalInputText } from '../../utils/decimal-input';
import { formatErrorText, runWithRuntimeRestart } from '../../utils/runtime-restart';
import ConnectionConfig from './components/ConnectionConfig';
import PointTable from './components/PointTable';
import MqttConfigPanel from './components/MqttConfigPanel';
import PcdTemplateModal from './components/PcdTemplateModal';
import { useAppMode } from '../../offline/app-mode-context';
import { useProtocolRealtime } from '../../components/protocol/protocol-realtime';
import ProtocolReadBoundary from '../../components/protocol/ProtocolReadBoundary';
import type { PointPageQuery } from '../../adapters/types';
import { checkPointTable } from '../../components/protocol/point-page';
import { usePointSource } from '../../components/protocol/use-point-source';
import RemoteReadState from '../../components/RemoteReadState';
import { usePointTableOwner, usePointTableRead, usePointTableState } from '../../components/protocol/point-table-owner';
import { useVisiblePointRows } from '../../components/protocol/visible-point-rows';
import {
  dlt645BoolFormValues,
  findDlt645PointConflict,
  isDlt645EnumValid,
  resolveDlt645BoolFields,
} from './dlt645-form-rules';
import {
  createDlt645EngineeringFields,
  normalizeDlt645Block,
  normalizeDlt645PointEngineeringFields,
  resolveDlt645EngineeringDecimalText,
} from './dlt645-decimal';

const PROTOCOL_VARIANT_OPTIONS = [
  { value: 1, label: 'DLT645 标准版' },
  { value: 2, label: 'DLT645 PCD 版' },
];
const COMM_MODE_OPTIONS = [
  { value: 1, label: '载波 (Carrier)' },
  { value: 2, label: '串口 (Serial)' },
  { value: 3, label: 'LoRa' },
];
const DATA_TYPE_OPTIONS = [
  { value: 1, label: 'BOOL' },
  { value: 2, label: 'UINT16' },
  { value: 3, label: 'UINT32' },
  { value: 4, label: 'FLOAT' },
  { value: 5, label: 'STRING' },
  { value: 6, label: 'BCD' },
];
const ACCESS_MODE_OPTIONS = [
  { value: 1, label: '只读' },
  { value: 2, label: '只写' },
  { value: 3, label: '读写' },
];
const PARITY_OPTIONS = [
  { value: 0, label: '未指定' },
  { value: 1, label: '无校验' },
  { value: 2, label: '奇校验' },
  { value: 3, label: '偶校验' },
];
const STOP_BITS_OPTIONS = [
  { value: 0, label: '未指定' },
  { value: 1, label: '1' },
  { value: 2, label: '2' },
];

const VISIBLE_PARITY_OPTIONS = PARITY_OPTIONS.filter((option) => option.value !== 0);
const VISIBLE_STOP_BITS_OPTIONS = STOP_BITS_OPTIONS.filter((option) => option.value !== 0);

const LIST_STATE_COLOR_MAP: Record<number, string> = {
  1: '#f44336',
  2: '#4caf50',
  3: '#ff9800',
};
const COMMUNICATION_STATE_COLOR_MAP: Record<number, string> = {
  0: '#8c8c8c',
  1: '#4caf50',
  2: '#f44336',
};
const COMMUNICATION_STATE_LABELS: Record<number, string> = {
  0: '等待首轮抄读',
  1: '通信正常',
  2: '本轮无有效数据',
};

const LINK_STATE_LABELS: Record<number, string> = {
  0: '状态未知',
  1: '已停止',
  2: '运行中',
  3: '待删除',
};

type Dlt645BlockItemFormValue = Omit<
  Dlt645BlockItem,
  'scale' | 'offset' | 'deadband' | 'scale_decimal' | 'offset_decimal' | 'deadband_decimal'
> & {
  scale: string;
  offset: string;
  deadband: string;
};

const validateEngineeringDecimal = (
  label: string,
) => async (_rule: unknown, value: unknown): Promise<void> => {
  const text = toDecimalInputText(value);
  const error = getDecimalTextError(text, label);
  if (error) throw new Error(error);
};

const readLinkChanges = (cursor: string) => api.dlt645ListLinkChanges(cursor);

const getPointTable = (connName: string, page?: PointPageQuery) => api.dlt645GetPointTable(connName, page);

const DLT645: React.FC = () => {
  const [selectedConn, setSelectedConn] = useState<string | null>(null);
  const [linkSubmitting, setLinkSubmitting] = useState(false);
  const [pointSubmitting, setPointSubmitting] = useState(false);
  const [blockSubmitting, setBlockSubmitting] = useState(false);
  const [runtimeAction, setRuntimeAction] = useState<'start' | 'stop' | null>(null);
  const [linkMutation, setLinkMutation] = useState<'copy' | 'delete' | null>(null);
  const [templateApplying, setTemplateApplying] = useState(false);
  const writing = linkSubmitting || pointSubmitting || blockSubmitting || templateApplying
    || runtimeAction !== null || linkMutation !== null;
  const { links, loading, linksReady, refreshLinks, refreshError, lastRefreshAt, linkGeneration, markPointTableFailure } = useProtocolLinks(
    readLinkChanges, 3000, setSelectedConn, writing,
  );
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [editingLink, setEditingLink] = useState<Dlt645LinkConfig | null>(null);
  const [editingPointIndex, setEditingPointIndex] = useState<number | null>(null);
  const [editingBlockIndex, setEditingBlockIndex] = useState<number | null>(null);
  const [messageApi, contextHolder] = message.useMessage();
  const [linkForm] = Form.useForm();
  const [pointForm] = Form.useForm();
  const [blockForm] = Form.useForm();
  const linkDraft = useFormDraft('/protocol/dlt645', linkForm);
  const pointDraft = useFormDraft('/protocol/dlt645', pointForm);
  const { begin: beginLinkDraft, beginSubmit: submitLinkDraft, discard: discardLinkDraft, move: moveLinkDraft } = linkDraft;
  const { begin: beginPointDraft, beginSubmit: submitPointDraft, discard: discardPointDraft } = pointDraft;
  const pointEditorConn = useRef<string | null>(null);
  const pointEditorTag = useRef<string | null>(null);
  const [searchParams] = useSearchParams();
  const pointLoadRequestRef = useRef(0);
  const { can, desktopRuntime } = useAppMode();

  const selectedLink = links.find((l) => l.config?.conn_name === selectedConn) ?? null;
  const pointTableOwner = usePointTableOwner(selectedConn, selectedLink?.conn_id, linkGeneration, pointLoadRequestRef);
  const [pointModalOpen, setPointModalOpen] = usePointTableState(pointTableOwner, false);
  const [points, setPoints] = usePointTableState<Dlt645Point[]>(pointTableOwner, []);
  const [blockModalOpen, setBlockModalOpen] = usePointTableState(pointTableOwner, false);
  const [blocks, setBlocks] = usePointTableState<Dlt645Block[]>(pointTableOwner, []);
  const currentView = normalizeProtocolView(searchParams.get(PROTOCOL_VIEW_QUERY_KEY));
  const pointSource = usePointSource({
    canAct: currentView === 'config' && linksReady && !writing,
    owner: pointTableOwner, request: pointLoadRequestRef, get: getPointTable,
    normalize: normalizeDlt645PointEngineeringFields, setPoints,
    normalizeBlock: normalizeDlt645Block, setBlocks,
  });
  const { readPoints, writeGuard } = pointSource;
  const pointCount = pointSource.page?.point_count ?? points.length;
  const blockCount = pointSource.page?.block_count ?? blocks.length;
  const { loadPoints: loadPointTable, pointsLoading, pointTableReady, pointTableError } = usePointTableRead(
    pointTableOwner, pointLoadRequestRef, markPointTableFailure, readPoints, '加载 DLT645 点表失败',
  );
  const pointWriteBlocked = !linksReady || !pointTableReady || pointSource.preparing;
  const [templateConnection, setTemplateConnection] = usePointTableState<string | null>(pointTableOwner, null);
  const templateAvailable = desktopRuntime && can('runtime.control')
    && selectedLink?.config?.protocol_variant === 2 && (selectedLink.state === 1 || selectedLink.state === 2);
  const templateOpen = templateConnection !== null && templateConnection === selectedConn && templateAvailable;
  const modalOpen = linkModalOpen || pointModalOpen || blockModalOpen || templateOpen;
  const actionsDisabled = !linksReady || pointsLoading || pointSource.preparing
    || linkSubmitting
    || pointSubmitting
    || blockSubmitting
    || runtimeAction !== null
    || linkMutation !== null
    || modalOpen;
  const { observeTag, setRealtimeOrder, realtimeTags, realtimeSession } = useVisiblePointRows(
    currentView === 'config' && !writing && pointTableReady ? pointTableOwner : null,
  );
  const {
    realtimeByTag,
    cells: realtimeCells,
    loading: realtimeLoading,
    error: realtimeError,
    retry: retryRealtime,
  } = useProtocolRealtime(
    selectedLink?.conn_id ?? null,
    realtimeTags,
    'source',
    realtimeSession,
    true,
  );

  const protocolVariant = Form.useWatch('protocol_variant', linkForm);
  const commMode = Form.useWatch('comm_mode', linkForm);
  const pointTag = Form.useWatch('tag', pointForm);
  const pointDataType = Form.useWatch('data_type', pointForm);
  const isPointBool = pointDataType === 1;
  const pointBoolMode = Form.useWatch('bool_mode', pointForm);
  const isPointEnum = isPointBool && pointBoolMode === 'enum';
  const pointTagTrimmed = typeof pointTag === 'string' ? pointTag.trim() : '';
  const pointTagDuplicate = pointTagTrimmed.length > 0 && points.some(
    (point, index) => index !== editingPointIndex && point.tag.trim() === pointTagTrimmed,
  );

  // ── Data fetching ──

  const getLinkState = useCallback(async (connName: string): Promise<number | null> => {
    const link = await api.dlt645GetLink(connName);
    return link.state;
  }, []);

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
        stop: () => api.dlt645StopLink(originalConnName),
        run: operation,
        start: () => api.dlt645StartLink(restartConnName),
        restoreStart: () => api.dlt645StartLink(originalConnName),
        failOnRestartError: false,
      });
    },
    [getLinkState, selectedConn, selectedLink?.state],
  );

  // ── Link CRUD ──

  const openCreateLink = useCallback(() => {
    setEditingLink(null);
    beginLinkDraft('link:new', null, {
      conn_name: '',
      protocol_variant: 1,
      meter_addr: '',
      device_no: '01',
      comm_mode: 3,
      poll_interval_ms: 1000,
      poll_item_interval_ms: 500,
      request_timeout_ms: 3000,
      serial_port: '',
      serial_baud_rate: 9600,
      serial_data_bits: 8,
      serial_parity: 1,
      serial_stop_bits: 1,
      serial_byte_timeout_ms: 500,
      serial_frame_timeout_ms: 1000,
      serial_est_size: 0,
    });
    setLinkModalOpen(true);
  }, [beginLinkDraft]);

  const openEditLink = useCallback(() => {
    if (!selectedLink?.config) {
      return;
    }
    const c = selectedLink.config;
    setEditingLink(c);
    beginLinkDraft(JSON.stringify(['link', c.conn_name]), c, {
      conn_name: c.conn_name,
      protocol_variant: c.protocol_variant || 1,
      meter_addr: c.meter_addr,
      device_no: c.device_no,
      comm_mode: c.comm_mode || 3,
      poll_interval_ms: c.poll_interval_ms,
      poll_item_interval_ms: c.poll_item_interval_ms,
      request_timeout_ms: c.request_timeout_ms,
      serial_port: c.serial_port,
      serial_baud_rate: c.serial_baud_rate || 9600,
      serial_data_bits: c.serial_data_bits || 8,
      serial_parity: c.serial_parity === 0 ? 1 : (c.serial_parity ?? 1),
      serial_stop_bits: c.serial_stop_bits || 1,
      serial_byte_timeout_ms: c.serial_byte_timeout_ms || 500,
      serial_frame_timeout_ms: c.serial_frame_timeout_ms || 1000,
      serial_est_size: c.serial_est_size,
    });
    setLinkModalOpen(true);
  }, [beginLinkDraft, selectedLink]);

  const handleLinkSubmit = useCallback(async () => {
    if (!linksReady) return;
    if (linkDraft.stale) return;
    if (linkSubmitting) {
      return;
    }

    setLinkSubmitting(true);
    let renameCompleted = false;
    let values: ReturnType<typeof linkForm.getFieldsValue>;
    try {
      values = await linkForm.validateFields();
    } catch {
      setLinkSubmitting(false);
      return;
    }

    const clearSubmittedDraft = submitLinkDraft();
    try {
      const isSerial = (values.comm_mode ?? 3) === 2;
      const config: Dlt645LinkConfig = {
        conn_name: values.conn_name,
        protocol_variant: values.protocol_variant ?? 1,
        meter_addr: values.meter_addr ?? '',
        device_no: values.device_no ?? '01',
        transport_type: 1, // TRANSPORT_MQTT
        comm_mode: values.comm_mode ?? 3,
        poll_interval_ms: values.poll_interval_ms ?? 1000,
        poll_item_interval_ms: values.poll_item_interval_ms ?? 500,
        request_timeout_ms: values.request_timeout_ms ?? 3000,
        serial_port: isSerial ? (values.serial_port ?? '') : '',
        serial_baud_rate: isSerial ? (values.serial_baud_rate ?? 9600) : 0,
        serial_data_bits: isSerial ? (values.serial_data_bits ?? 8) : 0,
        serial_parity: isSerial ? (values.serial_parity ?? 1) : 0,
        serial_stop_bits: isSerial ? (values.serial_stop_bits ?? 1) : 0,
        serial_byte_timeout_ms: isSerial ? (values.serial_byte_timeout_ms ?? 500) : 0,
        serial_frame_timeout_ms: isSerial ? (values.serial_frame_timeout_ms ?? 1000) : 0,
        serial_est_size: values.serial_est_size ?? 0,
      };
      const createOnly = !editingLink;
      const oldConnName = editingLink?.conn_name ?? null;
      const renamed = !createOnly && oldConnName !== config.conn_name;

      const saveLink = async () => {
        if (renamed && oldConnName) {
          await api.dlt645RenameLink(oldConnName, config.conn_name);
          renameCompleted = true;
        }

        await api.dlt645UpsertLink(config, createOnly);
      };
      const restartResult = createOnly
        ? await runWithRuntimeRestart({
          initialState: null,
          stop: () => api.dlt645StopLink(config.conn_name),
          run: saveLink,
          start: () => api.dlt645StartLink(config.conn_name),
          failOnRestartError: false,
        })
        : await runSelectedLinkStopped(saveLink, {
          originalConnName: oldConnName ?? config.conn_name,
          restartConnName: config.conn_name,
        });
      if (restartResult.restartError) {
        messageApi.warning(`连接配置已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success(renamed ? '连接已改名、更新并重新启动成功' : '连接已更新并重新启动成功');
      } else {
        messageApi.success(createOnly ? '连接创建成功' : renamed ? '连接已改名并更新成功' : '连接更新成功');
      }
      clearSubmittedDraft();
      setLinkModalOpen(false);
      await refreshLinks();
      setSelectedConn(config.conn_name);
    } catch (error) {
      if (renameCompleted && editingLink) {
        const renamedLink = { ...editingLink, conn_name: values.conn_name };
        moveLinkDraft(JSON.stringify(['link', renamedLink.conn_name]), renamedLink);
        setEditingLink(renamedLink);
        try {
          await refreshLinks();
        } catch {
          // Best-effort refresh after a partial rename success.
        }
        const connName = linkForm.getFieldValue('conn_name');
        if (typeof connName === 'string' && connName) {
          setSelectedConn(connName);
        }
        messageApi.error(`连接已改名，但保存其他配置失败: ${error}`);
        return;
      }
      messageApi.error(`保存连接失败: ${error}`);
    } finally {
      setLinkSubmitting(false);
    }
  }, [linksReady, editingLink, linkDraft.stale, linkForm, linkSubmitting, messageApi, moveLinkDraft, refreshLinks, runSelectedLinkStopped, submitLinkDraft]);

  const handleDeleteLink = useCallback(async (connName: string) => {
    if (linkMutation !== null) {
      return;
    }
    setLinkMutation('delete');
    try {
      await api.dlt645DeleteLink(connName);
      messageApi.success(`连接 ${connName} 已删除`);
      if (selectedConn === connName) {
        setSelectedConn(null);
      }
      void refreshLinks({ silent: true, deleted: connName });
    } catch (error) {
      messageApi.error(`删除连接失败: ${error}`);
      void refreshLinks({ silent: true });
    } finally {
      setLinkMutation(null);
    }
  }, [linkMutation, messageApi, refreshLinks, selectedConn]);

  const handleCopyLink = useCallback(async (sourceConnName: string) => {
    if (linkMutation !== null) {
      return;
    }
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
    const copiedConfig: Dlt645LinkConfig = {
      ...sourceConfig,
      conn_name: nextConnName,
    };

    setLinkMutation('copy');
    try {
      await api.dlt645UpsertLink(copiedConfig, true);

      let pointCopyError: unknown = null;
      try {
        const pointTable = await api.dlt645GetPointTable(sourceConnName);
        checkPointTable(pointTable, sourceConnName, true);
        if (pointTable.points.length > 0 || pointTable.blocks.length > 0) {
          await api.dlt645UpsertPointTable(
            nextConnName,
            pointTable.points.map(normalizeDlt645PointEngineeringFields),
            pointTable.blocks.map(normalizeDlt645Block),
            true,
          );
        }
      } catch (error) {
        if (!isNotFoundError(error)) {
          pointCopyError = error;
        }
      }

      await refreshLinks({ silent: true });
      setSelectedConn(nextConnName);

      if (pointCopyError) {
        messageApi.error(`连接已复制为 ${nextConnName}，但复制点表失败: ${pointCopyError}`);
        return;
      }

      messageApi.success(`已复制连接为 ${nextConnName}`);
    } catch (error) {
      messageApi.error(`复制连接失败: ${error}`);
    } finally {
      setLinkMutation(null);
    }
  }, [linkMutation, links, messageApi, refreshLinks]);

  const handleStartLink = useCallback(async () => {
    if (!selectedConn || runtimeAction !== null || selectedLink?.state !== 1) {
      return;
    }
    const connName = selectedConn;
    setRuntimeAction('start');
    try {
      await api.dlt645StartLink(connName);
      const confirmed = await waitForLinkState(connName, 2);
      await refreshLinks({ silent: true });
      if (confirmed) {
        messageApi.success('连接已进入运行中');
      } else {
        messageApi.warning('启动请求已发送，但暂未确认连接进入运行中');
      }
    } catch (error) {
      messageApi.error(`启动失败: ${error}`);
    } finally {
      setRuntimeAction(null);
    }
  }, [messageApi, refreshLinks, runtimeAction, selectedConn, selectedLink?.state, waitForLinkState]);

  const handleStopLink = useCallback(async () => {
    if (!selectedConn || runtimeAction !== null || selectedLink?.state !== 2) {
      return;
    }
    const connName = selectedConn;
    setRuntimeAction('stop');
    try {
      await api.dlt645StopLink(connName);
      const confirmed = await waitForLinkState(connName, 1);
      await refreshLinks({ silent: true });
      if (confirmed) {
        messageApi.success('连接已停止');
      } else {
        messageApi.warning('停止请求已发送，但暂未确认连接进入已停止状态');
      }
    } catch (error) {
      messageApi.error(`停止失败: ${error}`);
    } finally {
      setRuntimeAction(null);
    }
  }, [messageApi, refreshLinks, runtimeAction, selectedConn, selectedLink?.state, waitForLinkState]);

  // ── Point CRUD ──

  const openCreatePoint = useCallback(() => {
    if (!selectedConn) return;
    pointEditorConn.current = selectedConn;
    pointEditorTag.current = null;
    setEditingPointIndex(null);
    beginPointDraft(JSON.stringify(['point:new', selectedLink?.conn_id || selectedConn]), selectedLink?.config?.protocol_variant ?? 1, {
      tag: '',
      di: '',
      data_len: 4,
      data_type: 6,
      access: 1,
      scale: '1',
      offset: '0',
      deadband: '0',
      ...dlt645BoolFormValues(),
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, beginPointDraft, selectedConn, selectedLink?.config?.protocol_variant, selectedLink?.conn_id]);

  const openEditPoint = useCallback((index: number) => {
    const point = points[index];
    if (!selectedConn || !point) return;
    pointEditorConn.current = selectedConn;
    pointEditorTag.current = point.tag;
    setEditingPointIndex(index);
    beginPointDraft(JSON.stringify(['point:edit', selectedLink?.conn_id || selectedConn, point.tag]), { point, protocolVariant: selectedLink?.config?.protocol_variant ?? 1 }, {
      tag: point.tag,
      di: point.di,
      data_len: point.data_len,
      data_type: point.data_type,
      access: point.access,
      scale: resolveDlt645EngineeringDecimalText(point, 'scale'),
      offset: resolveDlt645EngineeringDecimalText(point, 'offset'),
      deadband: resolveDlt645EngineeringDecimalText(point, 'deadband'),
      ...dlt645BoolFormValues(point),
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, beginPointDraft, points, selectedConn, selectedLink?.config?.protocol_variant, selectedLink?.conn_id]);

  const openCopyPoint = useCallback((index: number) => {
    const point = points[index];
    if (!selectedConn || !point) {
      return;
    }

    pointEditorConn.current = selectedConn;
    pointEditorTag.current = null;
    setEditingPointIndex(null);
    beginPointDraft(JSON.stringify(['point:copy', selectedLink?.conn_id || selectedConn, point.tag]), { point, protocolVariant: selectedLink?.config?.protocol_variant ?? 1 }, {
      tag: point.tag,
      di: point.di,
      data_len: point.data_len,
      data_type: point.data_type,
      access: point.access,
      scale: resolveDlt645EngineeringDecimalText(point, 'scale'),
      offset: resolveDlt645EngineeringDecimalText(point, 'offset'),
      deadband: resolveDlt645EngineeringDecimalText(point, 'deadband'),
      ...dlt645BoolFormValues(point),
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, beginPointDraft, points, selectedConn, selectedLink?.config?.protocol_variant, selectedLink?.conn_id]);

  useEffect(() => {
    if (!pointModalOpen || editingPointIndex !== null) {
      return;
    }
    const tag = pointForm.getFieldValue('tag');
    if (typeof tag === 'string' && tag.trim() && points.some((point) => point.tag.trim() === tag.trim())) {
      pointForm.setFields([{ name: 'tag', errors: ['标签已存在'] }]);
    }
  }, [editingPointIndex, pointForm, pointModalOpen, points]);

  const handlePointSubmit = useCallback(async () => {
    if (pointWriteBlocked) return;
    if (!selectedConn || pointEditorConn.current !== selectedConn || pointDraft.stale || pointSubmitting) {
      return;
    }
    if (editingPointIndex !== null && points[editingPointIndex]?.tag !== pointEditorTag.current) {
      messageApi.warning('原点位已变化，请关闭并重新选择点位');
      return;
    }
    let values: ReturnType<typeof pointForm.getFieldsValue>;
    try {
      values = await pointForm.validateFields();
    } catch {
      return;
    }

    const clearSubmittedDraft = submitPointDraft();
    setPointSubmitting(true);
    try {
      const boolFields = resolveDlt645BoolFields(values);
      const newPoint: Dlt645Point = {
        tag: values.tag.trim(),
        di: values.di.trim(),
        data_len: boolFields.enum_mask != null ? 2 : (values.data_len ?? 4),
        data_type: values.data_type ?? 6,
        access: boolFields.bit_index != null || boolFields.enum_mask != null ? 1 : (values.access ?? 1),
        ...createDlt645EngineeringFields({
          scale: toDecimalInputText(values.scale) || '1',
          offset: toDecimalInputText(values.offset) || '0',
          deadband: toDecimalInputText(values.deadband) || '0',
        }),
        ...boolFields,
      };
      const conflict = findDlt645PointConflict(newPoint, points, editingPointIndex ?? -1);
      if (conflict === 'tag') {
        messageApi.error(`标签 ${newPoint.tag} 已存在`);
        return;
      }
      if (conflict === 'di') {
        messageApi.error(`DI ${newPoint.di} 已被其他点位占用`);
        return;
      }
      if (conflict === 'di_bit') {
        messageApi.error(`DI ${newPoint.di} 的字节/位已存在`);
        return;
      }
      if (conflict === 'di_enum') {
        messageApi.error(`DI ${newPoint.di} 的掩码和匹配值已存在`);
        return;
      }
      if (conflict === 'di_length') {
        messageApi.error(`DI ${newPoint.di} 下 BOOL 点的 data_len 必须一致`);
        return;
      }
      const newPoints = editingPointIndex !== null
        ? points.map((point, index) => (index === editingPointIndex ? newPoint : point))
        : [...points, newPoint];
      const restartResult = await runSelectedLinkStopped(() => api.dlt645UpsertPointTable(selectedConn, newPoints, blocks, true, writeGuard()));
      clearSubmittedDraft();
      setPoints(newPoints);
      setPointModalOpen(false);
      messageApi.success(editingPointIndex !== null ? '点位已更新' : '点位已添加');
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动连接');
      }
    } catch (error) {
      messageApi.error(`保存点位失败: ${error}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [setPointModalOpen, pointWriteBlocked, writeGuard, setPoints, blocks, editingPointIndex, messageApi, pointDraft.stale, pointForm, pointSubmitting, points, selectedConn, runSelectedLinkStopped, submitPointDraft]);

  const handleDeletePoint = useCallback(async (index: number) => {
    if (!selectedConn || pointSubmitting) {
      return;
    }
    setPointSubmitting(true);
    try {
      const newPoints = points.filter((_point, pointIndex) => pointIndex !== index);
      const restartResult = await runSelectedLinkStopped(() => api.dlt645UpsertPointTable(selectedConn, newPoints, blocks, true, writeGuard()));
      setPoints(newPoints);
      messageApi.success('点位已删除');
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动连接');
      }
    } catch (error) {
      messageApi.error(`删除点位失败: ${error}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [writeGuard, setPoints, blocks, messageApi, pointSubmitting, points, selectedConn, runSelectedLinkStopped]);

  // ── Block CRUD ──

  const handleDeleteAllPoints = useCallback(async () => {
    if (!selectedConn || pointSubmitting) {
      return;
    }
    setPointSubmitting(true);
    try {
      const restartResult = await runSelectedLinkStopped(() => api.dlt645UpsertPointTable(selectedConn, [], blocks, true, writeGuard()));
      setPoints([]);
      messageApi.success('全部点位已删除');
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动连接');
      }
    } catch (error) {
      messageApi.error(`删除全部点位失败: ${error}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [writeGuard, setPoints, blocks, messageApi, pointSubmitting, selectedConn, runSelectedLinkStopped]);

  const openCreateBlock = useCallback(() => {
    setEditingBlockIndex(null);
    blockForm.resetFields();
    blockForm.setFieldsValue({
      block_di: '',
      block_data_len: 0,
      items: [],
    });
    setBlockModalOpen(true);
  }, [setBlockModalOpen, blockForm]);

  const openEditBlock = useCallback((index: number) => {
    const block = blocks[index];
    setEditingBlockIndex(index);
    blockForm.setFieldsValue({
      block_di: block.block_di,
      block_data_len: block.block_data_len,
      items: block.items.map((item) => ({
        tag: item.tag,
        data_len: item.data_len,
        data_type: item.data_type,
        access: item.access,
        scale: resolveDlt645EngineeringDecimalText(item, 'scale'),
        offset: resolveDlt645EngineeringDecimalText(item, 'offset'),
        deadband: resolveDlt645EngineeringDecimalText(item, 'deadband'),
        trim_right_space: item.trim_right_space ?? true,
        byte_index: item.byte_index ?? null,
        bit_index: item.bit_index ?? null,
      })),
    });
    setBlockModalOpen(true);
  }, [setBlockModalOpen, blockForm, blocks]);

  const handleBlockSubmit = useCallback(async () => {
    if (pointWriteBlocked) return;
    if (!selectedConn || blockSubmitting) {
      return;
    }
    let values: ReturnType<typeof blockForm.getFieldsValue>;
    try {
      values = await blockForm.validateFields();
    } catch {
      return;
    }

    setBlockSubmitting(true);
    try {
      const newBlock: Dlt645Block = {
        block_di: values.block_di,
        block_data_len: values.block_data_len ?? 0,
        items: (values.items || []).map((item: Dlt645BlockItemFormValue) => ({
          tag: item.tag,
          data_len: item.data_len ?? 0,
          data_type: item.data_type ?? 6,
          access: item.data_type === 1 && item.bit_index != null ? 1 : (item.access ?? 1),
          ...createDlt645EngineeringFields({
            scale: toDecimalInputText(item.scale) || '1',
            offset: toDecimalInputText(item.offset) || '0',
            deadband: toDecimalInputText(item.deadband) || '0',
          }),
          trim_right_space: item.trim_right_space ?? null,
          byte_index: item.byte_index ?? null,
          bit_index: item.bit_index ?? null,
        })),
      };
      const newBlocks = editingBlockIndex !== null
        ? blocks.map((block, index) => (index === editingBlockIndex ? newBlock : block))
        : [...blocks, newBlock];
      const restartResult = await runSelectedLinkStopped(() => api.dlt645UpsertPointTable(selectedConn, points, newBlocks, true, writeGuard()));
      setBlocks(newBlocks);
      setBlockModalOpen(false);
      messageApi.success(editingBlockIndex !== null ? '数据块已更新' : '数据块已添加');
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动连接');
      }
    } catch (error) {
      messageApi.error(`保存数据块失败: ${error}`);
    } finally {
      setBlockSubmitting(false);
    }
  }, [setBlockModalOpen, pointWriteBlocked, writeGuard, setBlocks, blocks, blockForm, blockSubmitting, editingBlockIndex, messageApi, points, selectedConn, runSelectedLinkStopped]);

  const handleDeleteBlock = useCallback(async (index: number) => {
    if (!selectedConn || blockSubmitting) {
      return;
    }
    setBlockSubmitting(true);
    try {
      const newBlocks = blocks.filter((_block, blockIndex) => blockIndex !== index);
      const restartResult = await runSelectedLinkStopped(() => api.dlt645UpsertPointTable(selectedConn, points, newBlocks, true, writeGuard()));
      setBlocks(newBlocks);
      messageApi.success('数据块已删除');
      if (restartResult.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('点表已保存并重新启动连接');
      }
    } catch (error) {
      messageApi.error(`删除数据块失败: ${error}`);
    } finally {
      setBlockSubmitting(false);
    }
  }, [writeGuard, setBlocks, blockSubmitting, blocks, messageApi, points, selectedConn, runSelectedLinkStopped]);

  // ── Effects ──

  const needsPointTable = currentView === 'config';
  useEffect(() => {
    if (!needsPointTable) return;
    if (selectedConn && pointTableOwner) {
      void loadPointTable(selectedConn);
    }
  }, [selectedConn, pointTableOwner, loadPointTable, needsPointTable]);

  // ── Link Modal ──

  const listReadError = !linksReady && (
    <RemoteReadState label="DLT645 连接列表" compact loading={loading} error={refreshError}
      stale={links.length > 0} onRetry={writing ? undefined : () => void refreshLinks()} />
  );

  const renderLinkModal = (): React.ReactNode => (
    <Modal
      title={editingLink ? '编辑连接' : '新增连接'}
      open={linkModalOpen}
      onCancel={() => {
        if (linkSubmitting) return;
        if (linkDraft.dirty) linkDraft.capture();
        setLinkModalOpen(false);
      }}
      onOk={() => void handleLinkSubmit()}
      width={720}
      className="dlt645-config-modal"
      cancelText={linkDraft.dirty ? '暂存并收起' : '取消'}
      cancelButtonProps={{ disabled: linkSubmitting }}
      okButtonProps={{ disabled: !linksReady || linkDraft.stale }}
      confirmLoading={linkSubmitting}
      footer={(_, { CancelBtn, OkBtn }) => <Space wrap>
        {linkDraft.dirty && <Button danger disabled={linkSubmitting} onClick={() => {
          discardLinkDraft();
          setLinkModalOpen(false);
        }}>放弃草稿</Button>}
        <CancelBtn /><OkBtn />
      </Space>}
      maskClosable={!linkSubmitting}
      closable={!linkSubmitting}
      keyboard={!linkSubmitting}
      destroyOnClose
    >
      {linkDraft.dirty ? <Tag color="warning">未保存 · 草稿已暂存</Tag> : editingLink ? <Tag color="success">已保存</Tag> : null}
      {linkDraft.stale && <Alert type="warning" showIcon title="原配置已变化，请核对草稿并放弃后重新编辑。" />}
      {listReadError}
      <Form form={linkForm} layout="vertical" onValuesChange={linkDraft.onValuesChange} disabled={linkSubmitting} size="small" autoComplete="off">
        <div className="dlt645-form-section">
          <div className="dlt645-form-section-title">基础信息</div>
          <Row gutter={[16, 0]}>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="连接名称" name="conn_name" rules={[{ required: true, message: '请输入连接名称' }]}>
              <Input autoComplete="off" />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="协议变体" tooltip={PARAMETER_HELP.dlt645.protocolVariant} name="protocol_variant" rules={[{ required: true, message: '请选择协议变体' }]}>
              <Select options={PROTOCOL_VARIANT_OPTIONS} placeholder="请选择协议变体" />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item
              label="表计地址"
              tooltip={PARAMETER_HELP.dlt645.meterAddress}
              name="meter_addr"
              rules={[{ required: true, message: '请输入表计地址' }]}
            >
              <Input placeholder="000000000000" maxLength={12} />
            </Form.Item>
          </Col>
          {protocolVariant === 2 ? (
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                label="设备序号 (PCD)"
                tooltip={PARAMETER_HELP.dlt645.deviceNumber}
                name="device_no"
                rules={[{ required: true, message: '请输入设备序号' }]}
              >
                <Input placeholder="0A" maxLength={2} />
              </Form.Item>
            </Col>
          ) : null}
          </Row>
        </div>

        <div className="dlt645-form-section">
          <div className="dlt645-form-section-title">轮询参数</div>
          <Row gutter={[16, 0]}>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="通信方式" tooltip={PARAMETER_HELP.dlt645.communicationMode} name="comm_mode" rules={[{ required: true, message: '请选择通信方式' }]}>
              <Select options={COMM_MODE_OPTIONS} placeholder="请选择通信方式" />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="轮询间隔（毫秒）" tooltip={PARAMETER_HELP.common.pollInterval} name="poll_interval_ms" rules={[{ required: true, message: '请输入轮询间隔' }]}>
              <InputNumber min={0} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="点抄间隔（毫秒）" tooltip={PARAMETER_HELP.dlt645.pollItemInterval} name="poll_item_interval_ms">
              <InputNumber min={0} style={{ width: '100%' }} placeholder="0=无额外等待" />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="请求超时（毫秒）" tooltip={PARAMETER_HELP.common.requestTimeout} name="request_timeout_ms">
              <InputNumber min={0} style={{ width: '100%' }} placeholder="0=默认" />
            </Form.Item>
          </Col>
          </Row>
        </div>

        {commMode === 2 ? (
          <div className="dlt645-form-section">
            <div className="dlt645-form-section-title">串口参数</div>
            <Row gutter={[16, 0]}>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="串口标识" tooltip={PARAMETER_HELP.common.serialPort} name="serial_port" rules={[{ required: true, message: '请输入串口标识' }]}>
                  <Input placeholder="RS485-1" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={4}>
                <Form.Item label="波特率" tooltip={PARAMETER_HELP.common.baudRate} name="serial_baud_rate">
                  <InputNumber style={{ width: '100%' }} placeholder="2400" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={4}>
                <Form.Item label="数据位" tooltip={PARAMETER_HELP.common.dataBits} name="serial_data_bits">
                  <InputNumber min={5} max={8} style={{ width: '100%' }} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={4}>
                <Form.Item label="校验位" tooltip={PARAMETER_HELP.common.parity} name="serial_parity">
                  <Select options={VISIBLE_PARITY_OPTIONS} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={4}>
                <Form.Item label="停止位" tooltip={PARAMETER_HELP.common.stopBits} name="serial_stop_bits">
                  <Select options={VISIBLE_STOP_BITS_OPTIONS} />
                </Form.Item>
              </Col>
            </Row>
            <Row gutter={[16, 0]}>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="字节超时（毫秒）" tooltip={PARAMETER_HELP.common.serialByteTimeout} name="serial_byte_timeout_ms">
                  <InputNumber min={0} style={{ width: '100%' }} placeholder="0=默认" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="帧超时（毫秒）" tooltip={PARAMETER_HELP.common.serialFrameTimeout} name="serial_frame_timeout_ms">
                  <InputNumber min={0} style={{ width: '100%' }} placeholder="0=默认" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="估算帧长度" tooltip={PARAMETER_HELP.common.serialEstimatedSize} name="serial_est_size">
                  <InputNumber min={0} style={{ width: '100%' }} placeholder="0=默认" />
                </Form.Item>
              </Col>
            </Row>
          </div>
        ) : null}
      </Form>
    </Modal>
  );

  // ── Point Modal ──

  const renderPointModal = (): React.ReactNode => (
    <Modal
      title={editingPointIndex !== null ? '编辑点位' : '新增点位'}
      open={pointModalOpen}
      onCancel={() => {
        if (pointSubmitting) return;
        if (pointDraft.dirty) pointDraft.capture();
        setPointModalOpen(false);
      }}
      onOk={() => void handlePointSubmit()}
      width={640}
      className="dlt645-config-modal"
      cancelText={pointDraft.dirty ? '暂存并收起' : '取消'}
      cancelButtonProps={{ disabled: pointSubmitting }}
      okButtonProps={{ disabled: pointWriteBlocked || pointDraft.stale }}
      confirmLoading={pointSubmitting}
      footer={(_, { CancelBtn, OkBtn }) => <Space wrap>
        {pointDraft.dirty && <Button danger disabled={pointSubmitting} onClick={() => {
          discardPointDraft();
          setPointModalOpen(false);
        }}>放弃草稿</Button>}
        <CancelBtn /><OkBtn />
      </Space>}
      maskClosable={!pointSubmitting}
      closable={!pointSubmitting}
      keyboard={!pointSubmitting}
      destroyOnClose
    >
      {pointDraft.dirty ? <Tag color="warning">未保存 · 草稿已暂存</Tag> : editingPointIndex !== null ? <Tag color="success">已保存</Tag> : null}
      {pointDraft.stale && <Alert type="warning" showIcon title="原配置已变化，请核对草稿并放弃后重新编辑。" />}
      {listReadError}
      <Form form={pointForm} layout="vertical" onValuesChange={pointDraft.onValuesChange} disabled={pointSubmitting} size="small">
        <div className="dlt645-form-section">
          <div className="dlt645-form-section-title">基础信息</div>
          <Row gutter={[16, 0]}>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item
              label="标签"
              tooltip={PARAMETER_HELP.common.tag}
              name="tag"
              validateStatus={pointTagDuplicate ? 'error' : undefined}
              help={pointTagDuplicate ? '标签已存在' : undefined}
              rules={[
                { required: true, message: '请输入标签' },
                {
                  validator: async (_, value: string) => {
                    const candidate = pointForm.getFieldsValue();
                    const conflict = findDlt645PointConflict(
                      { ...candidate, tag: value?.trim() ?? '' },
                      points,
                      editingPointIndex ?? -1,
                    );
                    if (conflict === 'tag') {
                      throw new Error('标签已存在');
                    }
                  },
                },
              ]}
            >
              <Input />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item
              label="数据标识 (DI)"
              tooltip={PARAMETER_HELP.dlt645.dataIdentifier}
              name="di"
              dependencies={['tag', 'data_len', 'data_type', 'bool_mode', 'byte_index', 'bit_index', 'enum_mask', 'enum_value']}
              rules={[
                { required: true, message: '请输入数据标识' },
                {
                  validator: async (_, value: string) => {
                    const candidate = pointForm.getFieldsValue();
                    const conflict = findDlt645PointConflict(
                      { ...candidate, ...resolveDlt645BoolFields(candidate), di: value?.trim() ?? '' },
                      points,
                      editingPointIndex ?? -1,
                    );
                    if (conflict === 'di') {
                      throw new Error('DI 已被其他点位占用');
                    }
                    if (conflict === 'di_bit') {
                      throw new Error('DI 的字节/位已存在');
                    }
                    if (conflict === 'di_enum') {
                      throw new Error('DI 的掩码和匹配值已存在');
                    }
                    if (conflict === 'di_length') {
                      throw new Error('相同 DI 下 BOOL 点的 data_len 必须一致');
                    }
                  },
                },
              ]}
            >
              <Input placeholder="02010100" maxLength={8} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="数据长度" tooltip={PARAMETER_HELP.dlt645.dataLength} name="data_len" rules={[{ required: true, message: '请输入数据长度' }]}>
              <InputNumber min={0} disabled={pointSubmitting || isPointEnum} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          </Row>
        </div>
        <div className="dlt645-form-section">
          <div className="dlt645-form-section-title">数据解析</div>
          <Row gutter={[16, 0]}>
          <Col xs={24} sm={12} lg={6}>
            <Form.Item label="数据类型" tooltip={PARAMETER_HELP.common.dataType} name="data_type" rules={[{ required: true, message: '请选择数据类型' }]}>
              <Select options={DATA_TYPE_OPTIONS} onChange={() => pointForm.setFieldsValue(dlt645BoolFormValues())} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Form.Item label="读写属性" tooltip={PARAMETER_HELP.dlt645.access} name="access" rules={[{ required: true, message: '请选择读写属性' }]}>
              <Select options={ACCESS_MODE_OPTIONS} disabled={pointSubmitting || isPointEnum} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Form.Item
              label="缩放系数"
              tooltip={PARAMETER_HELP.common.scale}
              name="scale"
              rules={[{ validator: validateEngineeringDecimal('缩放系数') }]}
            >
              <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Form.Item
              label="偏移量"
              tooltip={PARAMETER_HELP.common.offset}
              name="offset"
              rules={[{ validator: validateEngineeringDecimal('偏移量') }]}
            >
              <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={6}>
            <Form.Item
              label="死区"
              tooltip={PARAMETER_HELP.common.deadband}
              name="deadband"
              rules={[{ validator: validateEngineeringDecimal('死区') }]}
            >
              <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          </Row>
        </div>
        {isPointBool ? (
          <div className="dlt645-form-section">
            <div className="dlt645-form-section-title">遥信解析</div>
            <Row gutter={[16, 0]}>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="解析方式" name="bool_mode">
                  <Select
                    options={[{ value: 'bit', label: '整字节或单个位' }, { value: 'enum', label: '掩码匹配' }]}
                    onChange={(mode) => pointForm.setFieldsValue(mode === 'enum'
                      ? { data_len: 2, access: 1, byte_index: null, bit_index: null, enum_mask: 15, enum_value: 0 }
                      : { data_len: 1, enum_mask: null, enum_value: null })}
                  />
                </Form.Item>
              </Col>
              {isPointEnum ? <>
                <Col xs={24} sm={12} lg={8}>
                  <Form.Item label="掩码" name="enum_mask" tooltip={PARAMETER_HELP.dlt645.enumMask}
                    rules={[{ type: 'integer', required: true, min: 1, max: 65535, message: '请输入 1 至 65535 的整数' }]}>
                    <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
                  </Form.Item>
                </Col>
                <Col xs={24} sm={12} lg={8}>
                  <Form.Item label="匹配值" name="enum_value" dependencies={['enum_mask']}
                    tooltip={PARAMETER_HELP.dlt645.enumValue}
                    rules={[{
                      validator: async (_, value) => {
                        if (!isDlt645EnumValid(pointForm.getFieldValue('enum_mask'), value)) {
                          throw new Error('请输入仅包含掩码所选位的非负整数');
                        }
                      },
                    }]}>
                    <InputNumber min={0} max={65535} precision={0} style={{ width: '100%' }} />
                  </Form.Item>
                </Col>
              </> : <>
                <Col xs={24} sm={12} lg={8}>
                  <Form.Item label="字节索引" tooltip={PARAMETER_HELP.dlt645.byteIndex} name="byte_index">
                    <InputNumber min={0} style={{ width: '100%' }} />
                  </Form.Item>
                </Col>
                <Col xs={24} sm={12} lg={8}>
                  <Form.Item label="位索引" tooltip={PARAMETER_HELP.dlt645.bitIndex} name="bit_index">
                    <InputNumber min={0} max={7} style={{ width: '100%' }} />
                  </Form.Item>
                </Col>
              </>}
            </Row>
          </div>
        ) : null}
      </Form>
    </Modal>
  );

  // ── Block Modal ──

  const renderBlockModal = (): React.ReactNode => (
    <Modal
      title={editingBlockIndex !== null ? '编辑数据块' : '新增数据块'}
      open={blockModalOpen}
      onCancel={() => {
        if (!blockSubmitting) {
          setBlockModalOpen(false);
        }
      }}
      onOk={() => void handleBlockSubmit()}
      width={960}
      className="dlt645-config-modal"
      okButtonProps={{ disabled: pointWriteBlocked }}
      confirmLoading={blockSubmitting}
      maskClosable={!blockSubmitting}
      closable={!blockSubmitting}
      keyboard={!blockSubmitting}
      destroyOnClose
    >
      {listReadError}
      <Form form={blockForm} layout="vertical" size="small">
        <div className="dlt645-form-section">
          <div className="dlt645-form-section-title">块信息</div>
          <Row gutter={[16, 0]}>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                label="块数据标识 (Block DI)"
                tooltip={PARAMETER_HELP.dlt645.blockDataIdentifier}
                name="block_di"
                rules={[{ required: true, message: '请输入块数据标识' }]}
              >
                <Input placeholder="02010100" maxLength={8} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item label="块数据长度" tooltip={PARAMETER_HELP.dlt645.dataLength} name="block_data_len" rules={[{ required: true, message: '请输入块数据长度' }]}>
                <InputNumber min={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </div>

        <div className="dlt645-form-section">
          <div className="dlt645-form-section-title">子项配置</div>
          <div className="dlt645-block-editor">
            <Form.List name="items">
              {(fields, { add, remove }) => (
                <>
                  {fields.map((field) => (
                    <div className="dlt645-block-item-row" key={field.key}>
                      <div className="dlt645-block-item-heading">
                        <span className="dlt645-block-item-index">子项 {field.name + 1}</span>
                        <Button
                          danger
                          type="text"
                          size="small"
                          icon={<MinusCircleOutlined />}
                          aria-label={`删除子项 ${field.name + 1}`}
                          onClick={() => remove(field.name)}
                        >
                          删除
                        </Button>
                      </div>
                      <Row gutter={[12, 0]} className="dlt645-block-item-main">
                        <Col xs={24} sm={12} lg={8}>
                          <Form.Item
                            label="标签"
                            tooltip={PARAMETER_HELP.common.tag}
                            name={[field.name, 'tag']}
                            rules={[{ required: true, message: '标签' }]}
                          >
                            <Input placeholder="标签" />
                          </Form.Item>
                        </Col>
                        <Col xs={24} sm={12} lg={4}>
                          <Form.Item
                            label="长度"
                            tooltip={PARAMETER_HELP.dlt645.dataLength}
                            name={[field.name, 'data_len']}
                            rules={[{ required: true, message: '长度' }]}
                          >
                            <InputNumber min={0} style={{ width: '100%' }} placeholder="长度" />
                          </Form.Item>
                        </Col>
                        <Col xs={24} sm={12} lg={6}>
                          <Form.Item
                            label="类型"
                            tooltip={PARAMETER_HELP.common.dataType}
                            name={[field.name, 'data_type']}
                            rules={[{ required: true, message: '类型' }]}
                          >
                            <Select
                              options={DATA_TYPE_OPTIONS}
                              placeholder="类型"
                              onChange={(value: number) => {
                                if (value !== 1) {
                                  blockForm.setFieldValue(['items', field.name, 'byte_index'], null);
                                  blockForm.setFieldValue(['items', field.name, 'bit_index'], null);
                                }
                              }}
                            />
                          </Form.Item>
                        </Col>
                        <Col xs={24} sm={12} lg={6}>
                          <Form.Item label="读写" tooltip={PARAMETER_HELP.dlt645.access} name={[field.name, 'access']}>
                            <Select options={ACCESS_MODE_OPTIONS} placeholder="读写" />
                          </Form.Item>
                        </Col>
                      </Row>
                      <Form.Item
                        noStyle
                        shouldUpdate={(previousValues, currentValues) => (
                          previousValues.items?.[field.name]?.data_type
                          !== currentValues.items?.[field.name]?.data_type
                        )}
                      >
                        {({ getFieldValue }) => {
                          const showBitFields = getFieldValue(['items', field.name, 'data_type']) === 1;
                          const advancedColumnSpan = showBitFields ? 4 : 6;
                          return (
                            <Row gutter={[12, 0]} className="dlt645-block-item-advanced">
                              {showBitFields ? (
                                <>
                                  <Col xs={12} sm={6} lg={4}>
                                    <Form.Item label="字节" tooltip={PARAMETER_HELP.dlt645.byteIndex} name={[field.name, 'byte_index']}>
                                      <InputNumber min={0} style={{ width: '100%' }} placeholder="0" />
                                    </Form.Item>
                                  </Col>
                                  <Col xs={12} sm={6} lg={4}>
                                    <Form.Item label="位" tooltip={PARAMETER_HELP.dlt645.bitIndex} name={[field.name, 'bit_index']}>
                                      <InputNumber min={0} max={7} style={{ width: '100%' }} placeholder="0" />
                                    </Form.Item>
                                  </Col>
                                </>
                              ) : null}
                              <Col xs={24} sm={6} lg={advancedColumnSpan}>
                                <Form.Item
                                  label="Scale"
                                  tooltip={PARAMETER_HELP.common.scale}
                                  name={[field.name, 'scale']}
                                  rules={[{ validator: validateEngineeringDecimal('Scale') }]}
                                >
                                  <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} placeholder="1" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} sm={6} lg={advancedColumnSpan}>
                                <Form.Item
                                  label="Offset"
                                  tooltip={PARAMETER_HELP.common.offset}
                                  name={[field.name, 'offset']}
                                  rules={[{ validator: validateEngineeringDecimal('Offset') }]}
                                >
                                  <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} placeholder="0" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} sm={6} lg={advancedColumnSpan}>
                                <Form.Item
                                  label="Deadband"
                                  tooltip={PARAMETER_HELP.common.deadband}
                                  name={[field.name, 'deadband']}
                                  rules={[{ validator: validateEngineeringDecimal('Deadband') }]}
                                >
                                  <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} placeholder="0" />
                                </Form.Item>
                              </Col>
                              <Col xs={24} sm={12} lg={advancedColumnSpan}>
                                <Form.Item
                                  label="Trim 右侧空格"
                                  tooltip={PARAMETER_HELP.dlt645.trimRightSpace}
                                  name={[field.name, 'trim_right_space']}
                                  valuePropName="checked"
                                >
                                  <Switch size="small" />
                                </Form.Item>
                              </Col>
                            </Row>
                          );
                        }}
                      </Form.Item>
                    </div>
                  ))}
                  <Button
                    type="dashed"
                    block
                    icon={<PlusOutlined />}
                    onClick={() => add({
                      data_type: 6,
                      access: 1,
                      scale: '1',
                      offset: '0',
                      deadband: '0',
                      trim_right_space: true,
                      byte_index: null,
                      bit_index: null,
                    })}
                  >
                    添加子项
                  </Button>
                </>
              )}
            </Form.List>
          </div>
        </div>
      </Form>
    </Modal>
  );

  // ── Render ──

  return (
    <div className="protocol-page dlt645-page">
      {contextHolder}

      <ProtocolReadBoundary
        label="DLT645 连接列表" loading={loading} error={refreshError} hasData={links.length > 0}
        lastRefreshAt={lastRefreshAt} onRetry={writing ? undefined : () => void refreshLinks()}
      >
      {realtimeError && (
        <RemoteReadState label="实时数据" compact loading={realtimeLoading} error={realtimeError}
          stale={Object.keys(realtimeByTag).length > 0} onRetry={retryRealtime} />
      )}

      {currentView === 'config' ? (
        <ResizableSplit
          className="protocol-config-view"
          orientation="vertical"
          defaultSize={360}
          minSize={240}
          maxSize={620}
          storageKey="mskdsp.layout.dlt645.config"
        >
          <ResizableSplit
            className="protocol-top-row"
            defaultSize={240}
            minSize={200}
            maxSize={420}
            storageKey="mskdsp.layout.dlt645.connection"
          >
            <ProtocolConnectionList
              title={'\u8fde\u63a5\u5217\u8868'}
              addButtonText={'\u65b0\u589e\u8fde\u63a5'}
              width="100%"
              links={links}
              selectedConn={selectedConn}
              loading={loading}
              actionsDisabled={actionsDisabled}
              getItemActionsDisabled={(item) => item.state === 3}
              onSelect={setSelectedConn}
              onCreate={openCreateLink}
              onCopy={(connName) => void handleCopyLink(connName)}
              onDelete={handleDeleteLink}
              onRefresh={() => void refreshLinks()}
              getStateColor={(item) => LIST_STATE_COLOR_MAP[item.state] ?? '#8c8c8c'}
              getConnectionStateColor={(item) => item.state === 2
                ? COMMUNICATION_STATE_COLOR_MAP[item.communication_state] ?? '#8c8c8c'
                : LIST_STATE_COLOR_MAP[item.state] ?? '#8c8c8c'}
              getConnectionStateLabel={(item) => item.state === 2
                ? COMMUNICATION_STATE_LABELS[item.communication_state] ?? COMMUNICATION_STATE_LABELS[0]
                : LINK_STATE_LABELS[item.state] ?? '状态未知'}
              getDescription={(item) => {
                const config = item.config;
                if (!config) {
                  return LINK_STATE_LABELS[item.state] ?? '状态未知';
                }
                const protocolVariant = PROTOCOL_VARIANT_OPTIONS.find(
                  (option) => option.value === config.protocol_variant,
                )?.label ?? '协议未指定';
                const commMode = COMM_MODE_OPTIONS.find(
                  (option) => option.value === config.comm_mode,
                )?.label ?? '通信方式未指定';
                return `${LINK_STATE_LABELS[item.state] ?? '状态未知'} · ${protocolVariant} · ${commMode} · 表计 ${config.meter_addr || '-'}`;
              }}
              getDeleteTitle={(connName) => links.find((link) => link.config?.conn_name === connName)?.state === 2
                ? `连接正在运行，确认停止并删除连接 ${connName}？`
                : `确认删除 ${connName}？`}
            />

            <div className="dlt645-connection-shell">
              <ConnectionConfig
                link={selectedLink}
                selectedConn={selectedConn}
                pointCount={pointTableReady ? pointCount : null}
                pointsLoading={pointsLoading}
                blockCount={blockCount}
                busy={actionsDisabled}
                runtimeAction={runtimeAction}
                globalAction={<MqttConfigPanel readOnly={!linksReady} />}
                onEdit={openEditLink}
                onStart={() => void handleStartLink()}
                onStop={() => void handleStopLink()}
              />
            </div>
          </ResizableSplit>

          <ProtocolReadBoundary
            label="DLT645 点表" loading={pointsLoading || (!!selectedConn && !pointTableOwner)} error={pointTableError}
            hasData={pointCount > 0 || blockCount > 0}
            onRetry={selectedConn && linksReady && !writing ? () => void loadPointTable(selectedConn) : undefined}
          >
            {(pointSource.preparing || pointSource.error) && (
              <RemoteReadState label="完整点表" compact loading={pointSource.preparing}
                error={pointSource.error} onRetry={selectedConn ? () => void loadPointTable(selectedConn) : undefined} />
            )}
            <PointTable
              points={points}
              blocks={blocks}
              selectedConn={selectedConn}
              observeTag={observeTag}
              setRealtimeOrder={setRealtimeOrder}
              readPage={pointSource.read}
              reloadPage={selectedConn && linksReady && !writing ? () => void loadPointTable(selectedConn) : undefined}
              runComplete={pointSource.run}
              pointCount={pointCount}
              readBlockPage={pointSource.readBlocks}
              blockCount={blockCount}
              realtimeCells={realtimeCells}
              pointsLoading={pointsLoading}
              readConfirmed={!pointWriteBlocked}
              actionsDisabled={actionsDisabled || pointWriteBlocked}
              onAddPoint={openCreatePoint}
              onApplyTemplate={templateAvailable ? () => setTemplateConnection(selectedConn) : undefined}
              onEditPoint={(index) => openEditPoint(index)}
              onCopyPoint={(index) => openCopyPoint(index)}
              onDeletePoint={(index) => void handleDeletePoint(index)}
              onDeleteAllPoints={() => void handleDeleteAllPoints()}
              onAddBlock={openCreateBlock}
              onEditBlock={(index) => openEditBlock(index)}
              onDeleteBlock={(index) => void handleDeleteBlock(index)}
            />
          </ProtocolReadBoundary>
        </ResizableSplit>
      ) : (
        <UnavailableLogPanel title="报文日志" source="DLT645" />
      )}
      </ProtocolReadBoundary>

      {renderLinkModal()}
      {renderPointModal()}
      {renderBlockModal()}
      {templateOpen && (
        <PcdTemplateModal
          key={templateConnection}
          connectionName={templateConnection}
          readOnly={pointWriteBlocked}
          applying={templateApplying}
          setApplying={setTemplateApplying}
          onClose={() => setTemplateConnection(null)}
          onSaved={({ restart_error, target_changed }) => {
            setTemplateConnection(null);
            messageApi.success(target_changed ? '点表已添加到原设备' : 'PCD 模板点表已添加');
            if (restart_error) messageApi.warning(restart_error);
            if (target_changed) messageApi.warning('设备连接已切换，请核对当前设备');
            else {
              void loadPointTable(templateConnection);
              void refreshLinks({ silent: true });
            }
          }}
        />
      )}
    </div>
  );
};

export default DLT645;
