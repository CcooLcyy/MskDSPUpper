import type { ModbusTemplateContext, ModbusPointTableSaveOptions } from '../../adapters/types';
import type { TemplateCommit } from '../../features/modbus-templates/bindings';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Col, Form, Input, InputNumber, message, Modal, Row, Select, Space, Tag, Typography } from 'antd';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../adapters';
import { useProtocolLinks } from '../../components/protocol/use-protocol-links';
import { useFormDraft } from '../../drafts/use-form-draft';
import type { ModbusPoint, ModbusTcpLinkConfig, ModbusTcpLinkInfo } from '../../adapters';
import ResizableSplit from '../../components/layout/ResizableSplit';
import ProtocolConnectionList from '../../components/protocol/ProtocolConnectionList';
import UnavailableLogPanel from '../../components/protocol/UnavailableLogPanel';
import { PARAMETER_HELP } from '../../components/help/parameter-help';
import { normalizeProtocolView, PROTOCOL_VIEW_QUERY_KEY } from '../../components/protocol/protocol-view';
import { useProtocolRealtime } from '../../components/protocol/protocol-realtime';
import ProtocolReadBoundary from '../../components/protocol/ProtocolReadBoundary';
import type { PointPageQuery } from '../../adapters/types';
import { checkPointTable } from '../../components/protocol/point-page';
import { usePointSource } from '../../components/protocol/use-point-source';
import RemoteReadState from '../../components/RemoteReadState';
import { usePointTableOwner, usePointTableRead, usePointTableState } from '../../components/protocol/point-table-owner';
import { useVisiblePointRows } from '../../components/protocol/visible-point-rows';
import { buildDuplicateConnectionName, isNotFoundError } from '../../utils/connection-copy';
import {
  getDecimalTextError,
  toDecimalInputText,
} from '../../utils/decimal-input';
import {
  formatErrorText,
  runWithRuntimeRestart,
  type RuntimeOperationResult,
} from '../../utils/runtime-restart';
import PointTable from '../ModbusRTU/components/PointTable';
import TemplateModal from '../../features/modbus-templates/TemplateModal';
import { saveBoundTemplatePoints, pointRenameSaveOptions } from '../../features/modbus-templates/save-template';
import {
  MODBUS_ADDRESS_BASE,
  MODBUS_DATA_TYPE,
  MODBUS_FUNCTION,
  createDefaultModbusPoint,
  createModbusBoolFields,
  getModbusBoolFieldError,
  getModbusBoolMode,
  getAllowedDataTypes,
  getAllowedRegCountsForFunction,
  getDefaultRegCount,
  getMinimumAddress,
  getNextDuplicatePointAddress,
} from '../ModbusRTU/modbus-form-rules';
import type { ModbusPointFormValues } from '../ModbusRTU/modbus-form-rules';
import {
  createModbusEngineeringFields,
  normalizeModbusPointEngineeringFields,
  resolveModbusPointDecimalText,
} from '../ModbusRTU/modbus-decimal';
import ConnectionConfig from './components/ConnectionConfig';

const { Text } = Typography;

const PROTOCOL_META = { moduleName: 'ModbusTCP', label: 'Modbus TCP' } as const;
const ADDRESS_BASE_OPTIONS = [
  { value: 1, label: '0 基（协议偏移）' },
  { value: 2, label: '1 基（人类编号）' },
];
const ALL_FUNCTION_CODE_OPTIONS = [
  { value: 1, label: '0x01 读线圈' },
  { value: 2, label: '0x03 读保持寄存器' },
  { value: 3, label: '0x04 读输入寄存器' },
  { value: 4, label: '0x06 写单寄存器' },
  { value: 5, label: '0x10 写多寄存器' },
  { value: 6, label: '0x05 写单线圈' },
];
const LIST_STATE_COLOR_MAP: Record<number, string> = {
  0: '#8c8c8c',
  1: '#f44336',
  2: '#4caf50',
  3: '#ff9800',
};
const LINK_STATE_LABELS: Record<number, string> = {
  0: '状态未知',
  1: '已停止',
  2: '运行中',
  3: '待删除',
};

const validateEngineeringDecimal = (
  label: string,
) => async (_rule: unknown, value: unknown): Promise<void> => {
  const text = toDecimalInputText(value);
  const error = getDecimalTextError(text, label);
  if (error) throw new Error(error);
};
const MODBUS_DATA_TYPE_LABELS: Record<number, string> = {
  1: 'BOOL',
  2: 'UINT16',
  3: 'UINT32',
  4: 'INT16',
  5: 'INT32',
};
const WORD_ORDER_OPTIONS = [
  { value: 0, label: '默认（HL）' },
  { value: 1, label: 'HL' },
  { value: 2, label: 'LH' },
];
const BYTE_ORDER_OPTIONS = [
  { value: 0, label: '默认（AB）' },
  { value: 1, label: 'AB' },
  { value: 2, label: 'BA' },
];

interface LinkFormValues {
  conn_name: string;
  host: string;
  port: number;
  unit_id: number;
  connect_timeout_ms: number;
  request_timeout_ms: number;
  poll_interval_ms: number;
  address_base: number;
}

const readLinkChanges = (cursor: string) => api.modbusTcpListLinkChanges(cursor);

const getPointTable = (connName: string, page?: PointPageQuery) => api.modbusTcpGetPointTable(connName, page);

const ModbusTCP: React.FC = () => {
  const [selectedConn, setSelectedConn] = useState<string | null>(null);
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [editingLink, setEditingLink] = useState<ModbusTcpLinkConfig | null>(null);
  const [linkSubmitting, setLinkSubmitting] = useState(false);
  const [editingPointIndex, setEditingPointIndex] = useState<number | null>(null);
  const [pointSubmitting, setPointSubmitting] = useState(false);
  const [runtimeAction, setRuntimeAction] = useState<'start' | 'stop' | null>(null);
  const [linkMutation, setLinkMutation] = useState<'copy' | 'delete' | null>(null);
  const writing = linkSubmitting || pointSubmitting || runtimeAction !== null || linkMutation !== null;
  const { links, loading, linksReady, refreshLinks, refreshError, lastRefreshAt, linkGeneration, markPointTableFailure } = useProtocolLinks(
    readLinkChanges, 5000, setSelectedConn, writing,
  );
  const [messageApi, contextHolder] = message.useMessage();
  const [linkForm] = Form.useForm<LinkFormValues>();
  const [pointForm] = Form.useForm<ModbusPointFormValues & { address_base: number }>();
  const linkDraft = useFormDraft('/protocol/modbus-tcp', linkForm);
  const pointDraft = useFormDraft('/protocol/modbus-tcp', pointForm);
  const { begin: beginLinkDraft, beginSubmit: submitLinkDraft, discard: discardLinkDraft, move: moveLinkDraft } = linkDraft;
  const { begin: beginPointDraft, beginSubmit: submitPointDraft, discard: discardPointDraft } = pointDraft;
  const pointEditorConn = useRef<string | null>(null);
  const pointEditorTag = useRef<string | null>(null);
  const [searchParams] = useSearchParams();
  const pointLoadRequestRef = useRef(0);

  const selectedLink = links.find((link) => link.config?.conn_name === selectedConn) ?? null;
  const pointTableOwner = usePointTableOwner(selectedConn, selectedLink?.conn_id, linkGeneration, pointLoadRequestRef);
  const [pointModalOpen, setPointModalOpen] = usePointTableState(pointTableOwner, false);
  const [points, setPoints] = usePointTableState<ModbusPoint[]>(pointTableOwner, []);
  const currentView = normalizeProtocolView(searchParams.get(PROTOCOL_VIEW_QUERY_KEY));
  const pointSource = usePointSource({
    canAct: currentView === 'config' && linksReady && !writing,
    owner: pointTableOwner, request: pointLoadRequestRef, get: getPointTable,
    normalize: normalizeModbusPointEngineeringFields, setPoints,
  });
  const { readPoints, writeGuard } = pointSource;
  const pointCount = pointSource.page?.point_count ?? points.length;
  const { loadPoints, pointsLoading, pointTableReady, pointTableError } = usePointTableRead(
    pointTableOwner, pointLoadRequestRef, markPointTableFailure, readPoints, '加载 ModbusTCP 点表失败',
  );
  const pointWriteBlocked = !linksReady || !pointTableReady || pointSource.preparing;
  const [templateModalOpen, setTemplateModalOpen] = usePointTableState(pointTableOwner, false);
  const [templateContext, setTemplateContext] = usePointTableState<ModbusTemplateContext<ModbusTcpLinkInfo> | null>(pointTableOwner, null);
  const { observeTag, setRealtimeOrder, realtimeTags, realtimeSession } = useVisiblePointRows(
    currentView === 'config' && !writing && pointTableReady ? pointTableOwner : null,
  );
  const {
    realtimeByTag,
    cells: realtimeCells,
    loading: realtimeLoading,
    error: realtimeError,
    retry: retryRealtime,
  } = useProtocolRealtime(selectedLink?.conn_id ?? null, realtimeTags, 'source', realtimeSession, true);

  const pointFunction = Form.useWatch('function', pointForm);
  const pointTag = Form.useWatch('tag', pointForm);
  const pointDataType = Form.useWatch('data_type', pointForm);
  const pointRegCount = Form.useWatch('reg_count', pointForm);
  const pointBoolMode = Form.useWatch('bool_mode', pointForm) ?? 'bit';
  const pointAddressBase = Form.useWatch('address_base', pointForm);
  const isRegisterBoolPoint = pointDataType === MODBUS_DATA_TYPE.BOOL
    && (pointFunction === MODBUS_FUNCTION.READ_HOLDING_REGISTERS
      || pointFunction === MODBUS_FUNCTION.READ_INPUT_REGISTERS);
  const pointDataTypeOptions = getAllowedDataTypes(
    pointFunction ?? MODBUS_FUNCTION.READ_HOLDING_REGISTERS,
  ).map((value) => ({ value, label: MODBUS_DATA_TYPE_LABELS[value] }));
  const pointRegCountOptions = getAllowedRegCountsForFunction(
    pointFunction ?? MODBUS_FUNCTION.READ_HOLDING_REGISTERS,
    pointDataType ?? MODBUS_DATA_TYPE.UINT16,
  ).map((value) => ({ value, label: `${value} 个寄存器` }));
  const pointBitMax = (pointRegCount ?? 1) * 16 - 1;
  const pointTagTrimmed = typeof pointTag === 'string' ? pointTag.trim() : '';
  const pointTagDuplicate = pointTagTrimmed.length > 0 && points.some(
    (point, index) => index !== editingPointIndex && point.tag.trim() === pointTagTrimmed,
  );
  const actionsDisabled = !linksReady || pointsLoading || pointSource.preparing
    || pointSubmitting
    || linkSubmitting
    || runtimeAction !== null
    || linkMutation !== null
    || linkModalOpen
    || pointModalOpen
    || templateModalOpen;

  const getLinkState = useCallback(async (connName: string): Promise<number | null> => {
    const link = await api.modbusTcpGetLink(connName);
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
      await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
    }
    return false;
  }, [getLinkState]);

  const runSelectedLinkStopped = useCallback(async (
    operation: () => Promise<void>,
    options?: { originalConnName?: string; restartConnName?: string; restartAfterRun?: boolean; initialState?: number | null },
  ): Promise<RuntimeOperationResult> => {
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
    return runWithRuntimeRestart({
      initialState: options?.initialState ?? selectedLink?.state ?? null,
      loadState: () => getLinkState(originalConnName),
      stop: () => api.modbusTcpStopLink(originalConnName),
      run: operation,
      start: () => api.modbusTcpStartLink(restartConnName),
      restoreStart: () => api.modbusTcpStartLink(originalConnName),
      restartAfterRun: options?.restartAfterRun,
      failOnRestartError: false,
    });
  }, [getLinkState, selectedConn, selectedLink?.state]);

  const savePointTablePreservingRuntime = useCallback(async (
    nextPoints: ModbusPoint[],
    restartAfterRun = true,
    metadata?: ModbusPointTableSaveOptions,
  ): Promise<RuntimeOperationResult> => {
    if (!selectedConn) {
      return {
        stoppedBeforeRun: false,
        restartedAfterRun: false,
        retriedAfterRunningPrecondition: false,
        restartError: null,
      };
    }
    // 保存时复读真实状态，避免旧页面状态将外部已启动的连接错误保持停止。
    const initialState = await getLinkState(selectedConn);
    const originallyRunning = initialState === 2;
    const result = await runSelectedLinkStopped(
      () => api.modbusTcpUpsertPointTable(selectedConn, nextPoints, true, metadata, writeGuard()),
      { initialState, restartAfterRun: originallyRunning && restartAfterRun && nextPoints.length > 0 },
    );

    if (!originallyRunning) {
      try {
        if (await getLinkState(selectedConn) === 2) {
          await api.modbusTcpStopLink(selectedConn);
        }
      } catch (error) {
        messageApi.warning(`点表已保存，但恢复停止状态失败: ${formatErrorText(error)}`);
      }
    }
    return result;
  }, [getLinkState, messageApi, runSelectedLinkStopped, selectedConn, writeGuard]);

  const openCreateLink = useCallback(() => {
    setEditingLink(null);
    beginLinkDraft('link:new', null, {
      conn_name: '',
      host: '',
      port: 502,
      unit_id: 1,
      connect_timeout_ms: 3000,
      request_timeout_ms: 3000,
      poll_interval_ms: 1000,
      address_base: MODBUS_ADDRESS_BASE.ZERO,
    });
    setLinkModalOpen(true);
  }, [beginLinkDraft]);

  const openEditLink = useCallback(() => {
    if (!selectedLink?.config) {
      return;
    }
    const config = selectedLink.config;
    setEditingLink(config);
    beginLinkDraft(JSON.stringify(['link', config.conn_name]), config, {
      conn_name: config.conn_name,
      host: config.tcp?.host ?? '',
      port: config.tcp?.port ?? 502,
      unit_id: config.tcp?.unit_id ?? 1,
      connect_timeout_ms: config.tcp?.connect_timeout_ms ?? 3000,
      request_timeout_ms: config.tcp?.request_timeout_ms ?? 3000,
      poll_interval_ms: config.poll_interval_ms || 1000,
      address_base: config.address_base || MODBUS_ADDRESS_BASE.ZERO,
    });
    setLinkModalOpen(true);
  }, [beginLinkDraft, selectedLink]);

  const handleLinkSubmit = useCallback(async () => {
    if (!linksReady) return;
    if (linkDraft.stale) return;
    let values: LinkFormValues;
    try {
      values = await linkForm.validateFields();
    } catch {
      return;
    }

    const config: ModbusTcpLinkConfig = {
      conn_name: values.conn_name.trim(),
      tcp: {
        host: values.host.trim(),
        port: values.port,
        unit_id: values.unit_id,
        connect_timeout_ms: values.connect_timeout_ms,
        request_timeout_ms: values.request_timeout_ms,
      },
      poll_interval_ms: values.poll_interval_ms,
      address_base: values.address_base,
      read_plan: editingLink?.read_plan
        ? {
          mode: editingLink.read_plan.mode,
          blocks: editingLink.read_plan.blocks.map((block) => ({ ...block })),
        }
        : { mode: 1, blocks: [] },
    };
    const createOnly = editingLink === null;
    const oldConnName = editingLink?.conn_name ?? config.conn_name;
    const renamed = !createOnly && oldConnName !== config.conn_name;
    let renameCompleted = false;

    const clearSubmittedDraft = submitLinkDraft();
    setLinkSubmitting(true);
    try {
      const save = async () => {
        if (renamed) {
          await api.modbusTcpRenameLink(oldConnName, config.conn_name);
          renameCompleted = true;
        }
        await api.modbusTcpUpsertLink(config, createOnly);
      };
      const result = createOnly
        ? await runWithRuntimeRestart({
          initialState: null,
          stop: () => api.modbusTcpStopLink(config.conn_name),
          run: save,
          start: () => api.modbusTcpStartLink(config.conn_name),
          failOnRestartError: false,
        })
        : await runSelectedLinkStopped(save, {
          originalConnName: oldConnName,
          restartConnName: config.conn_name,
        });
      clearSubmittedDraft();
      setLinkModalOpen(false);
      await refreshLinks();
      setSelectedConn(config.conn_name);
      if (result.restartError) {
        messageApi.warning(`连接配置已保存，但重新启动失败: ${formatErrorText(result.restartError)}`);
      } else {
        messageApi.success(createOnly ? '连接创建成功' : renamed ? '连接已改名并更新成功' : '连接更新成功');
      }
    } catch (error) {
      if (renameCompleted && editingLink) {
        const renamedLink = { ...editingLink, conn_name: config.conn_name };
        moveLinkDraft(JSON.stringify(['link', config.conn_name]), renamedLink);
        setEditingLink(renamedLink);
        setSelectedConn(config.conn_name);
        await refreshLinks({ silent: true });
        messageApi.error(`连接已改名，但保存其他配置失败: ${error}`);
      } else {
        messageApi.error(`保存连接失败: ${error}`);
      }
    } finally {
      setLinkSubmitting(false);
    }
  }, [linksReady, editingLink, linkDraft.stale, linkForm, messageApi, moveLinkDraft, refreshLinks, runSelectedLinkStopped, submitLinkDraft]);

  const handleDeleteLink = useCallback(async (connName: string) => {
    if (linkMutation !== null) {
      return;
    }
    setLinkMutation('delete');
    try {
      await api.modbusTcpDeleteLink(connName);
      if (selectedConn === connName) {
        setSelectedConn(null);
      }
      void refreshLinks({ silent: true, deleted: connName });
      messageApi.success(`连接 ${connName} 已删除`);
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
      sourceConnName,
      links.map((link) => link.config?.conn_name).filter((name): name is string => Boolean(name)),
    );
    const copiedConfig: ModbusTcpLinkConfig = {
      ...sourceConfig,
      conn_name: nextConnName,
      tcp: sourceConfig.tcp ? { ...sourceConfig.tcp } : null,
      read_plan: sourceConfig.read_plan
        ? {
          mode: sourceConfig.read_plan.mode,
          blocks: sourceConfig.read_plan.blocks.map((block) => ({ ...block })),
        }
        : { mode: 1, blocks: [] },
    };

    setLinkMutation('copy');
    try {
      await api.modbusTcpUpsertLink(copiedConfig, true);
      let pointCopyError: unknown = null;
      try {
        const sourceContext = await api.getModbusTcpTemplateContext(sourceConnName);
        const table = sourceContext.table;
        checkPointTable(table, sourceConnName, true);
        if (table.points.length > 0 || table.template_bindings_json) {
          if (table.template_bindings_json) {
            const destination = await api.getModbusTcpTemplateContext(nextConnName);
            if (sourceContext.runtime_generation !== destination.runtime_generation || !destination.link.config || !destination.table.revision || destination.table.revision === '0') {
              throw Error('复制目标已变化或不支持模板来源记录，未复制点表');
            }
            await api.applyModbusTcpTemplate(nextConnName, table.points.map(normalizeModbusPointEngineeringFields), {
              expected_revision: destination.table.revision,
              template_bindings_json: table.template_bindings_json,
            }, destination.link.config, destination.runtime_generation);
          } else {
            await api.modbusTcpUpsertPointTable(nextConnName, table.points.map(normalizeModbusPointEngineeringFields), true);
          }
          if (!table.template_bindings_json) await api.modbusTcpStopLink(nextConnName);
        }
      } catch (error) {
        if (!isNotFoundError(error)) {
          pointCopyError = error;
        }
      }
      await refreshLinks();
      setSelectedConn(nextConnName);
      if (pointCopyError) {
        messageApi.error(`连接已复制为 ${nextConnName}，但复制点表失败: ${pointCopyError}`);
      } else {
        messageApi.success(`已复制连接为 ${nextConnName}`);
      }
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
    setRuntimeAction('start');
    try {
      await api.modbusTcpStartLink(selectedConn);
      const confirmed = await waitForLinkState(selectedConn, 2);
      await refreshLinks({ silent: true });
      if (confirmed) {
        messageApi.success('TCP 连接已进入运行中');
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
    setRuntimeAction('stop');
    try {
      await api.modbusTcpStopLink(selectedConn);
      const confirmed = await waitForLinkState(selectedConn, 1);
      await refreshLinks({ silent: true });
      if (confirmed) {
        messageApi.success('TCP 连接已停止');
      } else {
        messageApi.warning('停止请求已发送，但暂未确认连接进入已停止状态');
      }
    } catch (error) {
      messageApi.error(`停止失败: ${error}`);
    } finally {
      setRuntimeAction(null);
    }
  }, [messageApi, refreshLinks, runtimeAction, selectedConn, selectedLink?.state, waitForLinkState]);

  const openCreatePoint = useCallback(() => {
    if (!selectedConn) return;
    pointEditorConn.current = selectedConn;
    pointEditorTag.current = null;
    setEditingPointIndex(null);
    beginPointDraft(JSON.stringify(['point:new', selectedLink?.conn_id || selectedConn]), selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO, {
      ...createDefaultModbusPoint(selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO),
      bool_mode: 'bit',
      enum_value: null,
      address_base: selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO,
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, beginPointDraft, selectedConn, selectedLink?.config?.address_base, selectedLink?.conn_id]);

  const openEditPoint = useCallback((index: number) => {
    const point = points[index];
    if (!selectedConn || !point) return;
    pointEditorConn.current = selectedConn;
    pointEditorTag.current = point.tag;
    setEditingPointIndex(index);
    beginPointDraft(JSON.stringify(['point:edit', selectedLink?.conn_id || selectedConn, point.tag]), { point, addressMode: selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO }, {
      ...point,
      function: point.function as ModbusPointFormValues['function'],
      data_type: point.data_type as ModbusPointFormValues['data_type'],
      scale: resolveModbusPointDecimalText(point, 'scale'),
      offset: resolveModbusPointDecimalText(point, 'offset'),
      deadband: resolveModbusPointDecimalText(point, 'deadband'),
      bit_index: point.bit_index ?? null,
      enum_value: point.enum_value ?? null,
      bool_mode: getModbusBoolMode(point),
      address_base: selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO,
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, beginPointDraft, points, selectedConn, selectedLink?.config?.address_base, selectedLink?.conn_id]);

  const openCopyPoint = useCallback((index: number) => {
    const point = points[index];
    if (!selectedConn || !point) {
      return;
    }
    pointEditorConn.current = selectedConn;
    pointEditorTag.current = null;
    setEditingPointIndex(null);
    beginPointDraft(JSON.stringify(['point:copy', selectedLink?.conn_id || selectedConn, point.tag]), { point, addressMode: selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO }, {
      ...point,
      function: point.function as ModbusPointFormValues['function'],
      data_type: point.data_type as ModbusPointFormValues['data_type'],
      address: getNextDuplicatePointAddress(point, points),
      scale: resolveModbusPointDecimalText(point, 'scale'),
      offset: resolveModbusPointDecimalText(point, 'offset'),
      deadband: resolveModbusPointDecimalText(point, 'deadband'),
      bit_index: point.bit_index ?? null,
      enum_value: point.enum_value ?? null,
      bool_mode: getModbusBoolMode(point),
      address_base: selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO,
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, beginPointDraft, points, selectedConn, selectedLink?.config?.address_base, selectedLink?.conn_id]);

  useEffect(() => {
    if (!pointModalOpen || editingPointIndex !== null) {
      return;
    }
    const tag = pointForm.getFieldValue('tag');
    if (typeof tag === 'string' && tag.trim() && points.some((point) => point.tag.trim() === tag.trim())) {
      pointForm.setFields([{ name: 'tag', errors: ['Tag 已存在'] }]);
    }
  }, [editingPointIndex, pointForm, pointModalOpen, points]);

  const handlePointSubmit = useCallback(async () => {
    if (pointWriteBlocked) return;
    if (!selectedConn || pointEditorConn.current !== selectedConn || pointDraft.stale) {
      return;
    }
    if (editingPointIndex !== null && points[editingPointIndex]?.tag !== pointEditorTag.current) {
      messageApi.warning('原点位已变化，请关闭并重新选择点位');
      return;
    }
    let values: ModbusPointFormValues & { address_base: number };
    try {
      values = await pointForm.validateFields();
    } catch {
      return;
    }
    const boolError = getModbusBoolFieldError(values);
    if (boolError) {
      messageApi.error(boolError);
      return;
    }
    if (!getAllowedDataTypes(values.function).includes(values.data_type)
      || !getAllowedRegCountsForFunction(values.function, values.data_type).includes(values.reg_count)) {
      messageApi.error('功能码、数据类型和寄存器数不匹配');
      return;
    }
    if (values.address < getMinimumAddress(values.address_base)
      || values.address > 65535
      || (values.reg_count > 1 && values.address >= 65535)) {
      messageApi.error('点位地址超出当前地址基准的可用范围');
      return;
    }

    const nextPoint: ModbusPoint = {
      tag: values.tag.trim(),
      function: values.function,
      address: values.address,
      data_type: values.data_type,
      ...createModbusEngineeringFields({
        scale: toDecimalInputText(values.scale) || '1',
        offset: toDecimalInputText(values.offset) || '0',
        deadband: toDecimalInputText(values.deadband) || '0',
      }),
      reg_count: values.reg_count ?? getDefaultRegCount(values.data_type) ?? 1,
      word_order: values.word_order ?? 0,
      byte_order: values.byte_order ?? 0,
      ...createModbusBoolFields(values),
    };
    const nextPoints = editingPointIndex === null
      ? [...points, nextPoint]
      : points.map((point, index) => (index === editingPointIndex ? nextPoint : point));

    const clearSubmittedDraft = submitPointDraft();
    setPointSubmitting(true);
    try {
      const renameContext = editingPointIndex !== null && points[editingPointIndex].tag !== nextPoint.tag
        ? await api.getModbusTcpTemplateContext(selectedConn) : null;
      const metadata = renameContext && editingPointIndex !== null ? await pointRenameSaveOptions({
        expectedPoints: points, oldTag: points[editingPointIndex].tag, newTag: nextPoint.tag,
        read: async () => renameContext.table,
      }) : undefined;
      const result = metadata && renameContext?.link.config
        ? await api.applyModbusTcpTemplate(selectedConn, nextPoints, metadata, renameContext.link.config, renameContext.runtime_generation)
          .then(saved => ({ restartError: saved.restart_error }))
        : await savePointTablePreservingRuntime(nextPoints);
      clearSubmittedDraft();
      if (metadata && renameContext) {
        const current = await api.getModbusTcpTemplateContext(selectedConn).catch(() => null);
        if (!current || current.runtime_generation !== renameContext.runtime_generation || !pointTableOwner?.isCurrent()
          || current.link.conn_id !== pointTableOwner.connId) {
          messageApi.success('原下位机点位及模板来源已保存，当前设备页面未刷新');
          setPointModalOpen(false);
          return;
        }
        pointSource.adopt(current.table);
      } else {
        setPoints(nextPoints);
      }
      setPointModalOpen(false);
      messageApi.success(editingPointIndex === null ? '点位已添加' : '点位已更新');
      if (result.restartError) {
        messageApi.warning(`点表已保存，但重新启动失败: ${formatErrorText(result.restartError)}`);
      }
      await refreshLinks({ silent: true });
    } catch (error) {
      messageApi.error(`保存点位失败: ${error}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [setPointModalOpen, pointWriteBlocked, setPoints, pointTableOwner, pointSource, editingPointIndex, messageApi, pointDraft.stale, pointForm, points, refreshLinks, savePointTablePreservingRuntime, selectedConn, submitPointDraft]);

  const handleDeletePoint = useCallback(async (index: number) => {
    if (!selectedConn || pointSubmitting) {
      return;
    }
    setPointSubmitting(true);
    try {
      const nextPoints = points.filter((_point, pointIndex) => pointIndex !== index);
      await savePointTablePreservingRuntime(nextPoints, nextPoints.length > 0);
      setPoints(nextPoints);
      await refreshLinks({ silent: true });
      messageApi.success('点位已删除');
    } catch (error) {
      messageApi.error(`删除点位失败: ${error}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [setPoints, messageApi, pointSubmitting, points, refreshLinks, savePointTablePreservingRuntime, selectedConn]);

  const openTemplateModal = async () => {
    if (!selectedConn || pointSubmitting) return;
    setPointSubmitting(true);
    try {
      const context = await api.getModbusTcpTemplateContext(selectedConn);
      if (!pointTableOwner?.isCurrent() || context.link.conn_id !== pointTableOwner.connId) return;
      if (!context.link.config) throw Error('连接配置不存在');
      setTemplateContext(context);
      pointSource.adopt(context.table);
      setTemplateModalOpen(true);
    } catch (error) { messageApi.error(`读取设备点表失败：${String(error)}`); }
    finally { setPointSubmitting(false); }
  };

  const handleTemplateApply = async (commit: TemplateCommit): Promise<boolean> => {
    if (pointWriteBlocked || !selectedConn || pointSubmitting || !templateContext?.link.config) return false;
    const context = templateContext;
    const expectedConfig = context.link.config!;
    setPointSubmitting(true);
    try {
      const saved = await saveBoundTemplatePoints({ ...commit,
        read: async () => {
          const actual = await api.getModbusTcpTemplateContext(selectedConn);
          if (actual.runtime_generation !== context.runtime_generation || !pointTableOwner?.isCurrent()
            || actual.link.conn_id !== pointTableOwner.connId) throw Error('下位机连接已切换，请关闭窗口重新读取');
          return actual.table;
        },
        save: (nextPoints, metadata) => api.applyModbusTcpTemplate(selectedConn, nextPoints, metadata, expectedConfig, context.runtime_generation),
      });
      let currentTarget = false;
      try {
        const current = await api.getModbusTcpTemplateContext(selectedConn);
        currentTarget = current.runtime_generation === context.runtime_generation && !!pointTableOwner?.isCurrent()
          && current.link.conn_id === pointTableOwner.connId;
        if (currentTarget) pointSource.adopt(current.table);
      } catch { currentTarget = false; }
      if (currentTarget) {
        await refreshLinks({ silent: true });
        messageApi.success('平台点表及模板来源已保存');
      } else { messageApi.success('原下位机的点表及模板来源已保存，当前设备页面未刷新'); }
      if (saved.result.read_plan_extended) messageApi.success('已补齐点位的批量读取区间');
      if (saved.result.restart_error) messageApi.warning(saved.result.restart_error);
      return true;
    } catch (error) { console.error('Modbus TCP 应用平台点表失败', error); messageApi.error(`应用模板失败：${String(error)}`); return false; }
    finally { setPointSubmitting(false); }
  };

  const handleDeleteAllPoints = useCallback(async () => {
    if (!selectedConn || pointSubmitting) {
      return;
    }
    setPointSubmitting(true);
    try {
      await savePointTablePreservingRuntime([], false);
      setPoints([]);
      await refreshLinks({ silent: true });
      messageApi.success('全部点位已删除，连接保持停止');
    } catch (error) {
      messageApi.error(`删除全部点位失败: ${error}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [setPoints, messageApi, pointSubmitting, refreshLinks, savePointTablePreservingRuntime, selectedConn]);

  const needsPointTable = currentView === 'config';
  useEffect(() => {
    if (!needsPointTable) return;
    if (selectedConn && pointTableOwner) {
      void loadPoints(selectedConn);
    }
  }, [selectedConn, pointTableOwner, loadPoints, needsPointTable]);

  const listReadError = !linksReady && (
    <RemoteReadState label="Modbus TCP 连接列表" compact loading={loading} error={refreshError}
      stale={links.length > 0} onRetry={writing ? undefined : () => void refreshLinks()} />
  );

  const renderLinkModal = () => (
    <Modal
      title={editingLink ? '编辑 Modbus TCP 连接' : '新增 Modbus TCP 连接'}
      open={linkModalOpen}
      onCancel={() => {
        if (linkSubmitting) return;
        if (linkDraft.dirty) linkDraft.capture();
        setLinkModalOpen(false);
      }}
      onOk={() => void handleLinkSubmit()}
      okText={editingLink ? '保存修改' : '创建连接'}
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
      width={760}
      className="modbus-config-modal"
      destroyOnClose
    >
      {linkDraft.dirty ? <Tag color="warning">未保存 · 草稿已暂存</Tag> : editingLink ? <Tag color="success">已保存</Tag> : null}
      {linkDraft.stale && <Alert type="warning" showIcon title="原配置已变化，请核对草稿并放弃后重新编辑。" />}
      {listReadError}
      <Form form={linkForm} layout="vertical" onValuesChange={linkDraft.onValuesChange} disabled={linkSubmitting} autoComplete="off">
        <div className="modbus-form-section">
          <Text className="modbus-form-section-title">连接标识</Text>
          <Row gutter={16}>
            <Col xs={24} sm={12}>
              <Form.Item
                label="连接名称"
                name="conn_name"
                rules={[
                  { required: true, message: '请输入连接名称' },
                  { max: 64, message: '连接名称不能超过 64 个字符' },
                  {
                    validator: async (_, value: string) => {
                      const name = value?.trim();
                      if (!name) throw new Error('连接名称不能只包含空格');
                      if (links.some((item) => item.config?.conn_name === name && name !== editingLink?.conn_name)) {
                        throw new Error('连接名称已存在');
                      }
                    },
                  },
                ]}
              >
                <Input placeholder="例如：PCS-TCP-1" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12}>
              <Form.Item
                label="Unit ID"
                tooltip={PARAMETER_HELP.modbus.unitId}
                name="unit_id"
                rules={[
                  { required: true, message: '请输入 1 到 247 的 Unit ID' },
                  { type: 'number', min: 1, max: 247, message: 'Unit ID 必须是 1 到 247 的整数' },
                ]}
              >
                <InputNumber min={1} max={247} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </div>

        <div className="modbus-form-section">
          <Text className="modbus-form-section-title">TCP 目标端</Text>
          <Row gutter={16}>
            <Col xs={24} sm={16}>
              <Form.Item
                label="主机地址"
                tooltip={PARAMETER_HELP.modbus.host}
                name="host"
                rules={[
                  { required: true, message: '请输入 IP 地址或域名' },
                  { whitespace: true, message: '主机地址不能只包含空格' },
                ]}
              >
                <Input placeholder="例如：192.168.1.20" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={8}>
              <Form.Item
                label="端口"
                name="port"
                rules={[
                  { required: true, message: '请输入端口' },
                  { type: 'number', min: 1, max: 65535, message: '端口必须是 1 到 65535 的整数' },
                ]}
              >
                <InputNumber min={1} max={65535} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </div>

        <div className="modbus-form-section">
          <Text className="modbus-form-section-title">超时与采集</Text>
          <Row gutter={16}>
            <Col xs={24} sm={12} lg={6}>
              <Form.Item
                label="连接超时"
                tooltip={PARAMETER_HELP.common.connectTimeout}
                name="connect_timeout_ms"
                rules={[
                  { required: true, message: '请输入连接超时' },
                  { type: 'number', min: 1, message: '连接超时必须是正整数' },
                ]}
              >
                <InputNumber min={1} precision={0} addonAfter="ms" style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={6}>
              <Form.Item
                label="请求超时"
                tooltip={PARAMETER_HELP.common.requestTimeout}
                name="request_timeout_ms"
                rules={[
                  { required: true, message: '请输入请求超时' },
                  { type: 'number', min: 1, message: '请求超时必须是正整数' },
                ]}
              >
                <InputNumber min={1} precision={0} addonAfter="ms" style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={6}>
              <Form.Item
                label="轮询周期"
                tooltip={PARAMETER_HELP.common.pollInterval}
                name="poll_interval_ms"
                rules={[
                  { required: true, message: '请输入轮询周期' },
                  { type: 'number', min: 1, message: '轮询周期必须是正整数' },
                ]}
              >
                <InputNumber min={1} precision={0} addonAfter="ms" style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={6}>
              <Form.Item
                label="地址基准"
                tooltip={PARAMETER_HELP.modbus.addressBase}
                name="address_base"
                extra={editingLink && pointCount > 0 ? '已有点位时不能直接切换地址基准。' : undefined}
                rules={[{ required: true, message: '请选择地址基准' }]}
              >
                <Select disabled={Boolean(editingLink && pointCount > 0)} options={ADDRESS_BASE_OPTIONS} />
              </Form.Item>
            </Col>
          </Row>
        </div>
      </Form>
    </Modal>
  );

  const renderPointModal = () => (
    <Modal
      title={editingPointIndex === null ? '新增点位' : '编辑点位'}
      open={pointModalOpen}
      onCancel={() => {
        if (pointSubmitting) return;
        if (pointDraft.dirty) pointDraft.capture();
        setPointModalOpen(false);
      }}
      onOk={() => void handlePointSubmit()}
      okText={editingPointIndex === null ? '添加点位' : '保存修改'}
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
      width={720}
      className="modbus-config-modal"
      destroyOnClose
    >
      {pointDraft.dirty ? <Tag color="warning">未保存 · 草稿已暂存</Tag> : editingPointIndex !== null ? <Tag color="success">已保存</Tag> : null}
      {pointDraft.stale && <Alert type="warning" showIcon title="原配置已变化，请核对草稿并放弃后重新编辑。" />}
      {listReadError}
      <Form form={pointForm} layout="vertical" onValuesChange={pointDraft.onValuesChange} disabled={pointSubmitting}>
        <Form.Item name="address_base" hidden><InputNumber /></Form.Item>
        <Form.Item
          name="deadband"
          hidden
          rules={[{ validator: validateEngineeringDecimal('死区') }]}
        >
          <Input />
        </Form.Item>
        <Row gutter={16}>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item
              label="Tag"
              tooltip={PARAMETER_HELP.common.tag}
              name="tag"
              validateStatus={pointTagDuplicate ? 'error' : undefined}
              help={pointTagDuplicate ? 'Tag 已存在' : undefined}
              rules={[
                { required: true, message: '请输入 Tag' },
                { max: 128, message: 'Tag 不能超过 128 个字符' },
                {
                  validator: async (_, value: string) => {
                    const tag = value?.trim();
                    if (!tag) throw new Error('Tag 不能只包含空格');
                    if (points.some((point, index) => point.tag.trim() === tag && index !== editingPointIndex)) {
                      throw new Error('Tag 已存在');
                    }
                  },
                },
              ]}
            >
              <Input placeholder="例如：active_power" />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="功能码" tooltip={PARAMETER_HELP.modbus.functionCode} name="function" rules={[{ required: true, message: '请选择功能码' }]}>
              <Select
                options={ALL_FUNCTION_CODE_OPTIONS}
                onChange={(value: number) => {
                  const allowedTypes = getAllowedDataTypes(value);
                  const currentType = pointForm.getFieldValue('data_type');
                  const nextType = allowedTypes.includes(currentType) ? currentType : allowedTypes[0];
                  const registerBool = nextType === MODBUS_DATA_TYPE.BOOL
                    && (value === MODBUS_FUNCTION.READ_HOLDING_REGISTERS
                      || value === MODBUS_FUNCTION.READ_INPUT_REGISTERS);
                  pointForm.setFieldsValue({
                    data_type: nextType,
                    reg_count: getAllowedRegCountsForFunction(value, nextType)[0]
                      ?? getDefaultRegCount(nextType)
                      ?? 1,
                    bit_index: registerBool && pointForm.getFieldValue('bool_mode') !== 'enum'
                      ? (pointForm.getFieldValue('bit_index') ?? 0) : null,
                    enum_value: registerBool && pointForm.getFieldValue('bool_mode') === 'enum'
                      ? (pointForm.getFieldValue('enum_value') ?? 0) : null,
                    bool_mode: registerBool ? (pointForm.getFieldValue('bool_mode') ?? 'bit') : 'bit',
                  });
                }}
              />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item
              label={`地址（${pointAddressBase === MODBUS_ADDRESS_BASE.ONE ? '1 基' : '0 基'}）`}
              tooltip={PARAMETER_HELP.modbus.address}
              name="address"
              rules={[{ required: true, message: '请输入地址' }]}
            >
              <InputNumber min={getMinimumAddress(pointAddressBase)} max={65535} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
        <Row gutter={16}>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="数据类型" tooltip={PARAMETER_HELP.common.dataType} name="data_type" rules={[{ required: true, message: '请选择数据类型' }]}>
              <Select
                options={pointDataTypeOptions}
                onChange={(value: number) => {
                  const registerBool = value === MODBUS_DATA_TYPE.BOOL
                    && (pointFunction === MODBUS_FUNCTION.READ_HOLDING_REGISTERS
                      || pointFunction === MODBUS_FUNCTION.READ_INPUT_REGISTERS);
                  pointForm.setFieldsValue({
                    reg_count: getAllowedRegCountsForFunction(pointFunction, value)[0]
                      ?? getDefaultRegCount(value)
                      ?? 1,
                    bit_index: registerBool ? 0 : null,
                    enum_value: null,
                    bool_mode: 'bit',
                  });
                }}
              />
            </Form.Item>
          </Col>
          <Col xs={24} sm={12} lg={8}>
            <Form.Item label="寄存器数" tooltip={PARAMETER_HELP.modbus.registerCount} name="reg_count" rules={[{ required: true, message: '请选择寄存器数' }]}>
              <Select options={pointRegCountOptions} />
            </Form.Item>
          </Col>
          {isRegisterBoolPoint ? (
            <>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="BOOL 解析" name="bool_mode">
                  <Select
                    options={[{ value: 'bit', label: '位索引' }, { value: 'enum', label: '整字相等值' }]}
                    onChange={(mode: 'bit' | 'enum') => pointForm.setFieldsValue({
                      bit_index: mode === 'bit' ? 0 : null,
                      enum_value: mode === 'enum' ? 0 : null,
                    })}
                  />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={8}>
                {pointBoolMode === 'enum' ? (
                  <Form.Item label="相等值" tooltip="寄存器整字与此值相等时为 true，否则为 false。" name="enum_value" rules={[{ required: true, message: '请输入相等值' }]}>
                    <InputNumber min={0} max={pointRegCount === 2 ? 4294967295 : 65535} precision={0} style={{ width: '100%' }} />
                  </Form.Item>
                ) : (
                  <Form.Item label="位索引" tooltip={PARAMETER_HELP.modbus.bitIndex} name="bit_index" rules={[{ required: true, message: '请输入位索引' }]}>
                    <InputNumber min={0} max={pointBitMax} precision={0} style={{ width: '100%' }} />
                  </Form.Item>
                )}
              </Col>
              {pointRegCount === 2 ? (
                <Col xs={24} sm={12} lg={8}>
                  <Form.Item label="字序" tooltip={PARAMETER_HELP.modbus.wordOrder} name="word_order">
                    <Select options={WORD_ORDER_OPTIONS} />
                  </Form.Item>
                </Col>
              ) : null}
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="字节序" tooltip={PARAMETER_HELP.modbus.byteOrder} name="byte_order">
                  <Select options={BYTE_ORDER_OPTIONS} />
                </Form.Item>
              </Col>
            </>
          ) : null}
        </Row>
        {pointDataType !== MODBUS_DATA_TYPE.BOOL ? (
          <div className="modbus-form-section">
            <Text className="modbus-form-section-title">工程量换算</Text>
            <Row gutter={16}>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item
                  label="缩放系数"
                  tooltip={PARAMETER_HELP.common.scale}
                  name="scale"
                  rules={[{ validator: validateEngineeringDecimal('缩放系数') }]}
                >
                  <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item
                  label="偏移量"
                  tooltip={PARAMETER_HELP.common.offset}
                  name="offset"
                  rules={[{ validator: validateEngineeringDecimal('偏移量') }]}
                >
                  <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} />
                </Form.Item>
              </Col>
              {(pointDataType === MODBUS_DATA_TYPE.UINT32 || pointDataType === MODBUS_DATA_TYPE.INT32) ? (
                <Col xs={24} sm={12} lg={8}>
                  <Form.Item label="字序" tooltip={PARAMETER_HELP.modbus.wordOrder} name="word_order"><Select options={WORD_ORDER_OPTIONS} /></Form.Item>
                </Col>
              ) : null}
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="字节序" tooltip={PARAMETER_HELP.modbus.byteOrder} name="byte_order"><Select options={BYTE_ORDER_OPTIONS} /></Form.Item>
              </Col>
            </Row>
          </div>
        ) : null}
      </Form>
    </Modal>
  );

  return (
    <div className="protocol-page modbus-page">
      {contextHolder}
      <ProtocolReadBoundary
        label="Modbus TCP 连接列表" loading={loading} error={refreshError} hasData={links.length > 0}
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
          storageKey="mskdsp.layout.modbus-tcp.config"
        >
          <ResizableSplit
            className="protocol-top-row"
            defaultSize={240}
            minSize={200}
            maxSize={420}
            storageKey="mskdsp.layout.modbus-tcp.connection"
          >
            <ProtocolConnectionList
              title="连接列表"
              addButtonText="新增连接"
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
              getDescription={(item) => {
                const tcp = item.config?.tcp;
                return `${LINK_STATE_LABELS[item.state] ?? '状态未知'} · ${tcp ? `${tcp.host}:${tcp.port}` : '目标未配置'} · Unit ${tcp?.unit_id ?? '-'}`;
              }}
              getDeleteTitle={(connName) => links.find((link) => link.config?.conn_name === connName)?.state === 2
                ? `连接正在运行，确认停止并删除连接 ${connName}？`
                : `确认删除 ${connName}？`}
            />
            <div className="modbus-connection-shell">
              <ConnectionConfig
                link={selectedLink}
                pointCount={pointTableReady ? pointCount : null}
                pointsLoading={pointsLoading}
                busy={actionsDisabled}
                runtimeAction={runtimeAction}
                onEdit={openEditLink}
                onStart={() => void handleStartLink()}
                onStop={() => void handleStopLink()}
              />
            </div>
          </ResizableSplit>

          <ProtocolReadBoundary
            label="Modbus TCP 点表" loading={pointsLoading || (!!selectedConn && !pointTableOwner)} error={pointTableError}
            hasData={pointCount > 0}
            onRetry={selectedConn && linksReady && !writing ? () => void loadPoints(selectedConn) : undefined}
          >
            {(pointSource.preparing || pointSource.error) && (
              <RemoteReadState label="完整点表" compact loading={pointSource.preparing}
                error={pointSource.error} onRetry={selectedConn ? () => void loadPoints(selectedConn) : undefined} />
            )}
            <PointTable
              key={selectedConn ?? 'no-connection'}
              points={points}
              selectedConn={selectedConn}
              observeTag={observeTag}
              setRealtimeOrder={setRealtimeOrder}
              readPage={pointSource.read}
              reloadPage={selectedConn && linksReady && !writing ? () => void loadPoints(selectedConn) : undefined}
              runComplete={pointSource.run}
              pointCount={pointCount}
              realtimeCells={realtimeCells}
              realtimeLoading={realtimeLoading}
              pointsLoading={pointsLoading}
              readConfirmed={!pointWriteBlocked}
              actionsDisabled={actionsDisabled || pointWriteBlocked}
              readPlan={{ mode: 1, blocks: [] }}
              addressBase={selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO}
              readPlanSaving={false}
              runtimeRunning={selectedLink?.state === 2}
              showReadPlan={false}
              onReadPlanSave={async () => false}
              onAdd={openCreatePoint}
              onApplyTemplate={() => void openTemplateModal()}
              onEdit={openEditPoint}
              onCopy={openCopyPoint}
              onDelete={(index) => void handleDeletePoint(index)}
              onDeleteAll={() => void handleDeleteAllPoints()}
            />
          </ProtocolReadBoundary>
        </ResizableSplit>
      ) : (
        <UnavailableLogPanel title="报文日志" source={PROTOCOL_META.label} />
      )}
      </ProtocolReadBoundary>

      {renderLinkModal()}
      {renderPointModal()}
      {selectedConn && <TemplateModal key={selectedConn} open={templateModalOpen} connectionName={selectedConn} protocol="TCP"
        addressBase={templateContext?.link.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO} table={templateContext?.table ?? null} busy={pointSubmitting}
        onClose={() => setTemplateModalOpen(false)} onApply={handleTemplateApply} />}
    </div>
  );
};

export default ModbusTCP;
