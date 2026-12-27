import type { ModbusTemplateContext } from '../../adapters/types';
import type { TemplateCommit } from '../../features/modbus-templates/bindings';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Col, Form, Input, InputNumber, message, Modal, Row, Select, Space, Typography } from 'antd';
import { useSearchParams } from 'react-router-dom';
import { api } from '../../adapters';
import { useProtocolLinks } from '../../components/protocol/use-protocol-links';
import type { ModbusLinkConfig, ModbusLinkInfo, ModbusPoint, ModbusReadPlan, ModbusSerialConfig } from '../../adapters';
import ProtocolConnectionList from '../../components/protocol/ProtocolConnectionList';
import UnavailableLogPanel from '../../components/protocol/UnavailableLogPanel';
import ResizableSplit from '../../components/layout/ResizableSplit';
import { PARAMETER_HELP } from '../../components/help/parameter-help';
import { normalizeProtocolView, PROTOCOL_VIEW_QUERY_KEY } from '../../components/protocol/protocol-view';
import { buildDuplicateConnectionName, isNotFoundError } from '../../utils/connection-copy';
import {
  getDecimalTextError,
  toDecimalInputText,
} from '../../utils/decimal-input';
import { formatErrorText, runWithRuntimeRestart } from '../../utils/runtime-restart';
import ConnectionConfig from './components/ConnectionConfig';
import PointTable from './components/PointTable';
import WritePointModal from './components/WritePointModal';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { useConfigDraft } from '../../drafts/config-drafts';
import { useFormDraft } from '../../drafts/use-form-draft';
import TemplateModal from '../../features/modbus-templates/TemplateModal';
import { saveBoundTemplatePoints, pointRenameSaveOptions } from '../../features/modbus-templates/save-template';
import MqttConfigPanel from './components/MqttConfigPanel';
import { useProtocolRealtime } from '../../components/protocol/protocol-realtime';
import ProtocolReadBoundary from '../../components/protocol/ProtocolReadBoundary';
import type { PointPageQuery } from '../../adapters/types';
import { checkPointTable } from '../../components/protocol/point-page';
import { usePointSource } from '../../components/protocol/use-point-source';
import RemoteReadState from '../../components/RemoteReadState';
import { usePointTableOwner, usePointTableRead, usePointTableState } from '../../components/protocol/point-table-owner';
import { useVisiblePointRows } from '../../components/protocol/visible-point-rows';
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
  getNextDuplicatePointAddress,
  getMinimumAddress,
  readPlanDraftKey,
} from './modbus-form-rules';
import type { ModbusPointFormValues } from './modbus-form-rules';
import {
  createModbusEngineeringFields,
  normalizeModbusPointEngineeringFields,
  resolveModbusPointDecimalText,
} from './modbus-decimal';

const { Text } = Typography;

const TRANSPORT_TYPE_OPTIONS = [
  { value: 1, label: '本地串口' },
  { value: 2, label: 'MQTT 透传' },
];
const ADDRESS_BASE_OPTIONS = [
  { value: 1, label: '0 基 (协议偏移)' },
  { value: 2, label: '1 基 (人类编号)' },
];
const PARITY_OPTIONS = [
  { value: 1, label: '无校验' },
  { value: 2, label: '奇校验' },
  { value: 3, label: '偶校验' },
];
const STOP_BITS_OPTIONS = [
  { value: 1, label: '1' },
  { value: 2, label: '2' },
];
const READ_FUNCTION_CODE_OPTIONS = [
  { value: 2, label: '0x03 读保持寄存器' },
  { value: 3, label: '0x04 读输入寄存器' },
];
const ALL_FUNCTION_CODE_OPTIONS = [
  { value: 1, label: '0x01 读线圈' },
  ...READ_FUNCTION_CODE_OPTIONS,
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
const WORD_ORDER_OPTIONS = [
  { value: 0, label: '默认 (HL)' },
  { value: 1, label: 'HL' },
  { value: 2, label: 'LH' },
];
const BYTE_ORDER_OPTIONS = [
  { value: 0, label: '默认 (AB)' },
  { value: 1, label: 'AB' },
  { value: 2, label: 'BA' },
];

const DEFAULT_MQTT_UART_REQUEST_TIMEOUT_MS = 2000;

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

interface LinkFormValues {
  conn_name: string;
  transport_type: number;
  device_id: number;
  poll_interval_ms: number;
  address_base: number;
  serial_device: string;
  baud_rate: number;
  data_bits: number;
  parity: number;
  stop_bits: number;
  read_timeout_ms: number;
  serial_port: string;
  request_timeout_ms: number;
  serial_byte_timeout_ms: number;
  serial_frame_timeout_ms: number;
  serial_est_size: number;
}

const readLinkChanges = (cursor: string) => api.modbusRtuListLinkChanges(cursor);

const getPointTable = (connName: string, page?: PointPageQuery) => api.modbusRtuGetPointTable(connName, page);

const ModbusRTU: React.FC = () => {
  const { can, switching } = useAppMode();
  const { clear: clearReadPlanDraft } = useConfigDraft('/protocol/modbus-rtu');
  const [selectedConn, setSelectedConn] = useState<string | null>(null);
  const [linkModalOpen, setLinkModalOpen] = useState(false);
  const [editingLink, setEditingLink] = useState<ModbusLinkConfig | null>(null);
  const [linkSubmitting, setLinkSubmitting] = useState(false);
  const [editingPointIndex, setEditingPointIndex] = useState<number | null>(null);
  const [pointSubmitting, setPointSubmitting] = useState(false);
  const [readPlanSaving, setReadPlanSaving] = useState(false);
  const [runtimeAction, setRuntimeAction] = useState<'start' | 'stop' | null>(null);
  const [linkMutation, setLinkMutation] = useState<'copy' | 'delete' | null>(null);
  const writing = linkSubmitting || pointSubmitting || readPlanSaving || runtimeAction !== null || linkMutation !== null;
  const { links, loading, linksReady, restoreMessage, refreshLinks, refreshError, lastRefreshAt, linkGeneration, markPointTableFailure } = useProtocolLinks(
    readLinkChanges, 3000, setSelectedConn, writing,
  );
  const [messageApi, contextHolder] = message.useMessage();
  const [linkForm] = Form.useForm<LinkFormValues>();
  const [pointForm] = Form.useForm<ModbusPointFormValues & { address_base: number }>();
  const linkFormDraft = useFormDraft('/protocol/modbus-rtu', linkForm);
  const pointFormDraft = useFormDraft('/protocol/modbus-rtu', pointForm);
  const [searchParams] = useSearchParams();
  const pointLoadRequestRef = useRef(0);

  const selectedLink = links.find((l) => l.config?.conn_name === selectedConn) ?? null;
  const pointTableOwner = usePointTableOwner(selectedConn, selectedLink?.conn_id, linkGeneration, pointLoadRequestRef);
  const [pointModalOpen, setPointModalOpen] = usePointTableState(pointTableOwner, false);
  const [points, setPoints] = usePointTableState<ModbusPoint[]>(pointTableOwner, []);
  const [writeSession, setWriteSession] = usePointTableState<{
    point: ModbusPoint; link: ModbusLinkInfo; links: ModbusLinkInfo[]; revision: number;
  } | null>(pointTableOwner, null);
  const writeEnabled = can('runtime.control') && !switching;
  const currentView = normalizeProtocolView(searchParams.get(PROTOCOL_VIEW_QUERY_KEY));
  const pointSource = usePointSource({
    canAct: currentView === 'config' && linksReady && !writing,
    owner: pointTableOwner, request: pointLoadRequestRef, get: getPointTable,
    normalize: normalizeModbusPointEngineeringFields, setPoints,
  });
  const { readPoints, writeGuard } = pointSource;
  const pointCount = pointSource.page?.point_count ?? points.length;
  const { loadPoints, pointsLoading, pointTableReady, pointTableError } = usePointTableRead(
    pointTableOwner, pointLoadRequestRef, markPointTableFailure, readPoints, '加载 ModbusRTU 点表失败',
  );
  const pointWriteBlocked = !linksReady || !pointTableReady || pointSource.preparing;
  const [templateModalOpen, setTemplateModalOpen] = usePointTableState(pointTableOwner, false);
  const [templateContext, setTemplateContext] = usePointTableState<ModbusTemplateContext<ModbusLinkInfo> | null>(pointTableOwner, null);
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

  const transportType = Form.useWatch('transport_type', linkForm);
  const pointFunction = Form.useWatch('function', pointForm);
  const pointTag = Form.useWatch('tag', pointForm);
  const pointDataType = Form.useWatch('data_type', pointForm);
  const pointRegCount = Form.useWatch('reg_count', pointForm);
  const pointBoolMode = Form.useWatch('bool_mode', pointForm) ?? 'bit';
  const pointAddressBase = Form.useWatch('address_base', pointForm);
  const isRegisterBoolPoint = pointDataType === MODBUS_DATA_TYPE.BOOL
    && (pointFunction === MODBUS_FUNCTION.READ_HOLDING_REGISTERS || pointFunction === MODBUS_FUNCTION.READ_INPUT_REGISTERS);
  const pointDataTypeOptions = getAllowedDataTypes(pointFunction ?? MODBUS_FUNCTION.READ_HOLDING_REGISTERS)
    .map((value) => ({ value, label: MODBUS_DATA_TYPE_LABELS[value] }));
  const pointRegCountOptions = getAllowedRegCountsForFunction(
    pointFunction ?? MODBUS_FUNCTION.READ_HOLDING_REGISTERS,
    pointDataType ?? MODBUS_DATA_TYPE.UINT16,
  )
    .map((value) => ({ value, label: `${value} 个寄存器` }));
  const pointBitMax = (pointRegCount ?? 1) * 16 - 1;
  const pointTagTrimmed = typeof pointTag === 'string' ? pointTag.trim() : '';
  const pointTagDuplicate = pointTagTrimmed.length > 0 && points.some(
    (point, index) => index !== editingPointIndex && point.tag.trim() === pointTagTrimmed,
  );
  const modalOpen = linkModalOpen || pointModalOpen || templateModalOpen || !!writeSession;
  const actionsDisabled = !linksReady || pointsLoading || pointSource.preparing
    || pointSubmitting
    || linkSubmitting
    || readPlanSaving
    || runtimeAction !== null
    || linkMutation !== null
    || modalOpen;

  const getLinkState = useCallback(async (connName: string): Promise<number | null> => {
    const link = await api.modbusRtuGetLink(connName);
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
        restartAfterRun?: boolean;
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
        stop: () => api.modbusRtuStopLink(originalConnName),
        run: operation,
        start: () => api.modbusRtuStartLink(restartConnName),
        restoreStart: () => api.modbusRtuStartLink(originalConnName),
        restartAfterRun: options?.restartAfterRun,
        failOnRestartError: false,
      });
    },
    [getLinkState, selectedConn, selectedLink?.state],
  );

  const openCreateLink = useCallback(() => {
    setEditingLink(null);
    linkFormDraft.begin(JSON.stringify(['新增连接']), null, {
      conn_name: '',
      transport_type: 2,
      device_id: 1,
      poll_interval_ms: 1000,
      address_base: 1,
      serial_device: '',
      baud_rate: 9600,
      data_bits: 8,
      parity: 1,
      stop_bits: 1,
      read_timeout_ms: 0,
      serial_port: 'RS485-1',
      request_timeout_ms: DEFAULT_MQTT_UART_REQUEST_TIMEOUT_MS,
      serial_byte_timeout_ms: 100,
      serial_frame_timeout_ms: 100,
      serial_est_size: 256,
    });
    setLinkModalOpen(true);
  }, [linkFormDraft]);

  const openEditLink = useCallback(() => {
    if (!selectedLink?.config) {
      return;
    }
    const c = selectedLink.config;
    setEditingLink(c);
    linkFormDraft.begin(JSON.stringify(['编辑连接', c.conn_name]), c, {
      conn_name: c.conn_name,
      transport_type: c.transport_type || 1,
      device_id: c.device_id,
      serial_device: c.serial?.device || '',
      baud_rate: c.serial?.baud_rate ?? 9600,
      data_bits: c.serial?.data_bits ?? 8,
      parity: c.serial?.parity ?? 1,
      stop_bits: c.serial?.stop_bits ?? 1,
      read_timeout_ms: c.serial?.read_timeout_ms ?? 0,
      serial_port: c.serial_port,
      request_timeout_ms: c.request_timeout_ms,
      serial_byte_timeout_ms: c.serial_byte_timeout_ms,
      serial_frame_timeout_ms: c.serial_frame_timeout_ms,
      serial_est_size: c.serial_est_size,
      poll_interval_ms: c.poll_interval_ms,
      address_base: c.address_base || 1,
    });
    setLinkModalOpen(true);
  }, [selectedLink, linkFormDraft]);

  const handleLinkSubmit = useCallback(async () => {
    if (!linksReady) return;
    if (linkSubmitting || linkFormDraft.stale) return;
    const finishDraft = linkFormDraft.beginSubmit();
    let renameCompleted = false;
    let values: LinkFormValues;
    try {
      values = await linkForm.validateFields();
    } catch {
      return;
    }

    setLinkSubmitting(true);
    try {
      const serial: ModbusSerialConfig | null = values.transport_type === 1
        ? {
          device: values.serial_device || '',
          baud_rate: values.baud_rate ?? 9600,
          data_bits: values.data_bits ?? 8,
          parity: values.parity ?? 1,
          stop_bits: values.stop_bits ?? 1,
          read_timeout_ms: values.read_timeout_ms ?? 0,
        }
        : (values.transport_type === 2
            ? {
              device: '',
              baud_rate: values.baud_rate ?? 9600,
              data_bits: values.data_bits ?? 8,
              parity: values.parity ?? 1,
              stop_bits: values.stop_bits ?? 1,
              read_timeout_ms: 0,
            }
            : null);

      const readPlan: ModbusReadPlan = editingLink?.read_plan
        ? {
          mode: editingLink.read_plan.mode,
          blocks: editingLink.read_plan.blocks.map((block) => ({ ...block })),
        }
        : { mode: 1, blocks: [] };

      const config: ModbusLinkConfig = {
        conn_name: String(values.conn_name).trim(),
        serial,
        device_id: values.device_id ?? 1,
        poll_interval_ms: values.poll_interval_ms ?? 1000,
        address_base: values.address_base ?? 1,
        read_plan: readPlan,
        transport_type: values.transport_type ?? 1,
        serial_port: values.serial_port || 'RS485-1',
        request_timeout_ms: values.request_timeout_ms ?? DEFAULT_MQTT_UART_REQUEST_TIMEOUT_MS,
        serial_byte_timeout_ms: values.serial_byte_timeout_ms ?? 100,
        serial_frame_timeout_ms: values.serial_frame_timeout_ms ?? 100,
        serial_est_size: values.serial_est_size ?? 256,
      };

      const createOnly = !editingLink;
      const oldConnName = editingLink?.conn_name ?? null;
      const renamed = !createOnly && oldConnName !== config.conn_name;

      const saveLink = async () => {
        if (renamed && oldConnName) {
          await api.modbusRtuRenameLink(oldConnName, config.conn_name);
          renameCompleted = true;
        }

        await api.modbusRtuUpsertLink(config, createOnly);
      };
      const restartResult = createOnly
        ? await runWithRuntimeRestart({
          initialState: null,
          stop: () => api.modbusRtuStopLink(config.conn_name),
          run: saveLink,
          start: () => api.modbusRtuStartLink(config.conn_name),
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
      finishDraft();
      setLinkModalOpen(false);
      await refreshLinks();
      setSelectedConn(config.conn_name);
    } catch (error) {
      if (renameCompleted) {
        try {
          await refreshLinks();
        } catch {
          // Best-effort refresh after a partial rename success.
        }
        const connName = linkForm.getFieldValue('conn_name');
        if (typeof connName === 'string' && connName) {
          const refreshed = await api.modbusRtuGetLink(connName).catch(() => null);
          const currentConfig = refreshed?.config ?? (editingLink ? { ...editingLink, conn_name: connName } : null);
          setEditingLink(currentConfig);
          linkFormDraft.move(JSON.stringify(['编辑连接', connName]), currentConfig);
          setSelectedConn(connName);
        }
        messageApi.error(`连接已改名，但保存其他配置失败: ${error}`);
        return;
      }
      messageApi.error(`保存连接失败: ${error}`);
    } finally {
      setLinkSubmitting(false);
    }
  }, [linksReady, editingLink, linkForm, linkFormDraft, linkSubmitting, messageApi, refreshLinks, runSelectedLinkStopped]);

  const handleReadPlanSave = useCallback(async (readPlan: ModbusReadPlan): Promise<boolean> => {
    if (!selectedLink?.config || !selectedConn || !pointTableOwner?.isCurrent() || pointWriteBlocked) {
      return false;
    }
    setReadPlanSaving(true);
    try {
      const config: ModbusLinkConfig = {
        ...selectedLink.config,
        read_plan: {
          mode: readPlan.mode,
          blocks: readPlan.blocks.map((block) => ({ ...block })),
        },
      };
      const restartResult = await runSelectedLinkStopped(
        () => api.modbusRtuUpsertLink(config, false).then(() => undefined),
      );
      await refreshLinks({ silent: true });
      if (restartResult.restartError) {
        messageApi.warning(`读取策略已应用，但重新启动失败: ${formatErrorText(restartResult.restartError)}`);
      } else if (restartResult.stoppedBeforeRun) {
        messageApi.success('读取策略已应用并重新启动连接');
      } else {
        messageApi.success('读取策略已应用');
      }
      return true;
    } catch (error) {
      messageApi.error(`应用读取策略失败: ${error}`);
      return false;
    } finally {
      setReadPlanSaving(false);
    }
  }, [messageApi, pointTableOwner, pointWriteBlocked, refreshLinks, runSelectedLinkStopped, selectedConn, selectedLink]);

  const handleDeleteLink = useCallback(async (connName: string) => {
    if (linkMutation !== null) {
      return;
    }
    setLinkMutation('delete');
    try {
      await api.modbusRtuDeleteLink(connName);
      clearReadPlanDraft(readPlanDraftKey(connName));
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
  }, [clearReadPlanDraft, linkMutation, messageApi, refreshLinks, selectedConn]);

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
    const copiedConfig: ModbusLinkConfig = {
      ...sourceConfig,
      conn_name: nextConnName,
      serial: sourceConfig.serial ? { ...sourceConfig.serial } : null,
      read_plan: sourceConfig.read_plan
        ? {
          ...sourceConfig.read_plan,
          blocks: sourceConfig.read_plan.blocks.map((block) => ({ ...block })),
        }
        : null,
    };

    setLinkMutation('copy');
    try {
      await api.modbusRtuUpsertLink(copiedConfig, true);

      let pointCopyError: unknown = null;
      try {
        const sourceContext = await api.getModbusRtuTemplateContext(sourceConnName);
        const pointTable = sourceContext.table;
        checkPointTable(pointTable, sourceConnName, true);
        if (pointTable.points.length > 0 || pointTable.template_bindings_json) {
          if (pointTable.template_bindings_json) {
            const destination = await api.getModbusRtuTemplateContext(nextConnName);
            if (sourceContext.runtime_generation !== destination.runtime_generation || !destination.link.config || !destination.table.revision || destination.table.revision === '0') {
              throw Error('复制目标已变化或不支持模板来源记录，未复制点表');
            }
            await api.applyModbusRtuTemplate(nextConnName, pointTable.points.map(normalizeModbusPointEngineeringFields), {
              expected_revision: destination.table.revision,
              template_bindings_json: pointTable.template_bindings_json,
            }, destination.link.config, destination.runtime_generation);
          } else {
            await api.modbusRtuUpsertPointTable(nextConnName, pointTable.points.map(normalizeModbusPointEngineeringFields), true);
          }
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
      await api.modbusRtuStartLink(connName);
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
      await api.modbusRtuStopLink(connName);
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

  const openCreatePoint = useCallback(() => {
    setEditingPointIndex(null);
    const addressBase = selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO;
    pointFormDraft.begin(JSON.stringify(['新增点位', selectedConn]), addressBase, {
      ...createDefaultModbusPoint(addressBase),
      bool_mode: 'bit',
      enum_value: null,
      address_base: addressBase,
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, pointFormDraft, selectedConn, selectedLink?.config?.address_base]);

  const openEditPoint = useCallback((index: number) => {
    const point = points[index];
    if (!point) return;
    setEditingPointIndex(index);
    const addressBase = selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO;
    pointFormDraft.begin(JSON.stringify(['编辑点位', selectedConn, point.tag]), [point, addressBase], {
      tag: point.tag,
      function: point.function as ModbusPointFormValues['function'],
      address: point.address,
      reg_count: point.reg_count,
      data_type: point.data_type as ModbusPointFormValues['data_type'],
      scale: resolveModbusPointDecimalText(point, 'scale'),
      offset: resolveModbusPointDecimalText(point, 'offset'),
      deadband: resolveModbusPointDecimalText(point, 'deadband'),
      word_order: point.word_order,
      byte_order: point.byte_order,
      bit_index: point.bit_index ?? null,
      enum_value: point.enum_value ?? null,
      bool_mode: getModbusBoolMode(point),
      address_base: addressBase,
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, pointFormDraft, points, selectedConn, selectedLink?.config?.address_base]);

  const openCopyPoint = useCallback((index: number) => {
    const point = points[index];
    if (!point) {
      return;
    }

    setEditingPointIndex(null);
    const addressBase = selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO;
    pointFormDraft.begin(JSON.stringify(['复制点位', selectedConn, point.tag]), [point, addressBase], {
      tag: point.tag,
      function: point.function as ModbusPointFormValues['function'],
      address: getNextDuplicatePointAddress(point, points),
      reg_count: point.reg_count,
      data_type: point.data_type as ModbusPointFormValues['data_type'],
      scale: resolveModbusPointDecimalText(point, 'scale'),
      offset: resolveModbusPointDecimalText(point, 'offset'),
      deadband: resolveModbusPointDecimalText(point, 'deadband'),
      word_order: point.word_order,
      byte_order: point.byte_order,
      bit_index: point.bit_index ?? null,
      enum_value: point.enum_value ?? null,
      bool_mode: getModbusBoolMode(point),
      address_base: addressBase,
    });
    setPointModalOpen(true);
  }, [setPointModalOpen, pointFormDraft, points, selectedConn, selectedLink?.config?.address_base]);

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
    if (!selectedConn || pointSubmitting || pointFormDraft.stale) {
      return;
    }
    const finishDraft = pointFormDraft.beginSubmit();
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

    const allowedDataTypes = getAllowedDataTypes(values.function);
    const allowedRegCounts = getAllowedRegCountsForFunction(values.function, values.data_type);
    if (!allowedDataTypes.includes(values.data_type) || !allowedRegCounts.includes(values.reg_count)) {
      messageApi.error('功能码、数据类型和寄存器数不匹配');
      return;
    }
    if (values.address < getMinimumAddress(values.address_base)) {
      messageApi.error('点位地址不符合当前地址基准');
      return;
    }
    if (values.address > 65535 || (values.reg_count > 1 && values.address >= 65535)) {
      messageApi.error('点位地址超出寄存器可用范围');
      return;
    }

    setPointSubmitting(true);
    try {
      const newPoint: ModbusPoint = {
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
      const newPoints = editingPointIndex !== null
        ? points.map((point, index) => (index === editingPointIndex ? newPoint : point))
        : [...points, newPoint];
      const renameContext = editingPointIndex !== null && points[editingPointIndex].tag !== newPoint.tag
        ? await api.getModbusRtuTemplateContext(selectedConn) : null;
      const metadata = renameContext && editingPointIndex !== null ? await pointRenameSaveOptions({
        expectedPoints: points, oldTag: points[editingPointIndex].tag, newTag: newPoint.tag,
        read: async () => renameContext.table,
      }) : undefined;
      const restartResult = metadata && renameContext?.link.config
        ? await api.applyModbusRtuTemplate(selectedConn, newPoints, metadata, renameContext.link.config, renameContext.runtime_generation)
          .then(result => ({ restartError: result.restart_error, stoppedBeforeRun: renameContext.link.state === 2 }))
        : await runSelectedLinkStopped(() => api.modbusRtuUpsertPointTable(selectedConn, newPoints, true, undefined, writeGuard()));
      finishDraft();
      if (metadata && renameContext) {
        const current = await api.getModbusRtuTemplateContext(selectedConn).catch(() => null);
        if (!current || current.runtime_generation !== renameContext.runtime_generation || !pointTableOwner?.isCurrent()
          || current.link.conn_id !== pointTableOwner.connId) {
          messageApi.success('原下位机点位及模板来源已保存，当前设备页面未刷新');
          setPointModalOpen(false);
          return;
        }
        pointSource.adopt(current.table);
      } else {
        setPoints(newPoints);
      }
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
  }, [setPointModalOpen, pointWriteBlocked, setPoints, writeGuard, pointTableOwner, pointSource, editingPointIndex, messageApi, pointForm, pointFormDraft, pointSubmitting, points, runSelectedLinkStopped, selectedConn]);

  const handleDeletePoint = useCallback(async (index: number) => {
    if (!selectedConn || pointSubmitting) {
      return;
    }
    setPointSubmitting(true);
    try {
      const newPoints = points.filter((_point, pointIndex) => pointIndex !== index);
      const restartResult = await runSelectedLinkStopped(() => api.modbusRtuUpsertPointTable(selectedConn, newPoints, true, undefined, writeGuard()));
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
  }, [setPoints, writeGuard, messageApi, pointSubmitting, points, selectedConn, runSelectedLinkStopped]);

  const openTemplateModal = async () => {
    if (!selectedConn || pointSubmitting) return;
    setPointSubmitting(true);
    try {
      const context = await api.getModbusRtuTemplateContext(selectedConn);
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
          const actual = await api.getModbusRtuTemplateContext(selectedConn);
          if (actual.runtime_generation !== context.runtime_generation || !pointTableOwner?.isCurrent()
            || actual.link.conn_id !== pointTableOwner.connId) throw Error('下位机连接已切换，请关闭窗口重新读取');
          return actual.table;
        },
        save: (nextPoints, metadata) => api.applyModbusRtuTemplate(selectedConn, nextPoints, metadata, expectedConfig, context.runtime_generation),
      });
      let currentTarget = false;
      try {
        const current = await api.getModbusRtuTemplateContext(selectedConn);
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
    } catch (error) { console.error('Modbus RTU 应用平台点表失败', error); messageApi.error(`应用模板失败：${String(error)}`); return false; }
    finally { setPointSubmitting(false); }
  };

  const handleDeleteAllPoints = useCallback(async () => {
    if (!selectedConn || pointSubmitting) {
      return;
    }
    setPointSubmitting(true);
    try {
      const restartResult = await runSelectedLinkStopped(
        () => api.modbusRtuUpsertPointTable(selectedConn, [], true, undefined, writeGuard()),
        { restartAfterRun: false },
      );
      setPoints([]);
      messageApi.success(restartResult.stoppedBeforeRun ? '全部点位已删除，连接保持停止' : '全部点位已删除');
    } catch (error) {
      messageApi.error(`删除全部点位失败: ${error}`);
    } finally {
      setPointSubmitting(false);
    }
  }, [setPoints, writeGuard, messageApi, pointSubmitting, selectedConn, runSelectedLinkStopped]);

  const selectConnection = useCallback((connName: string) => {
    if (actionsDisabled || connName === selectedConn) {
      return;
    }

    setSelectedConn(connName);
  }, [actionsDisabled, selectedConn]);

  const openWritePoint = (point: ModbusPoint) => {
    const device = getModuleOpsConnectionChange();
    if (!writeEnabled || device.pending || actionsDisabled || pointWriteBlocked || selectedLink?.state !== 2) return;
    setWriteSession({ point, link: selectedLink, links, revision: device.revision });
  };

  const needsPointTable = currentView === 'config';
  useEffect(() => {
    if (!needsPointTable) return;
    if (selectedConn && pointTableOwner) {
      void loadPoints(selectedConn);
    }
  }, [selectedConn, pointTableOwner, loadPoints, needsPointTable]);

  const listReadError = !linksReady && (
    <RemoteReadState label="Modbus RTU 连接列表" compact loading={loading} loadingText={restoreMessage} error={refreshError}
      stale={links.length > 0} onRetry={writing ? undefined : () => void refreshLinks()} />
  );

  const renderLinkModal = (): React.ReactNode => (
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
      onCancel={() => {
        if (linkSubmitting) return;
        linkFormDraft.capture();
        setLinkModalOpen(false);
      }}
      onOk={() => void handleLinkSubmit()}
      okText={editingLink ? '保存修改' : '创建连接'}
      cancelText={linkFormDraft.dirty ? '关闭并保留草稿' : '取消'}
      okButtonProps={{ disabled: !linksReady || linkFormDraft.stale }}
      confirmLoading={linkSubmitting}
      maskClosable={!linkSubmitting}
      closable={!linkSubmitting}
      width={840}
      className="modbus-config-modal"
      destroyOnClose
    >
      {listReadError}
      <Form form={linkForm} disabled={linkSubmitting} layout="vertical" autoComplete="off" onValuesChange={linkFormDraft.onValuesChange}>
        <div className="modbus-form-section">
          <Text className="modbus-form-section-title">基础信息</Text>
          <Row gutter={16}>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                label="连接名称"
                name="conn_name"
                rules={[
                  { required: true, message: '请输入连接名称' },
                  { max: 64, message: '连接名称不能超过 64 个字符' },
                  {
                    validator: async (_, value: string) => {
                      const name = value?.trim();
                      if (!name) {
                        throw new Error('连接名称不能只包含空格');
                      }
                      if (links.some((item) => item.config?.conn_name?.trim() === name && item.config?.conn_name !== editingLink?.conn_name)) {
                        throw new Error('连接名称已存在');
                      }
                    },
                  },
                ]}
              >
                <Input autoComplete="off" placeholder="例如：电表-1" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item label="传输方式" tooltip={PARAMETER_HELP.modbus.transportType} name="transport_type" rules={[{ required: true, message: '请选择传输方式' }]}>
                <Select options={TRANSPORT_TYPE_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                label="从站地址（1-247）"
                tooltip={PARAMETER_HELP.modbus.deviceId}
                name="device_id"
                rules={[{ required: true, message: '请输入 1 到 247 的从站地址' }]}
              >
                <InputNumber min={1} max={247} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </div>

        <div className="modbus-form-section">
          <Text className="modbus-form-section-title">串口通信参数</Text>
          <Text className="modbus-form-section-hint">
            MQTT 透传模式下，这些参数表示远端 uartManager 的串口配置。
          </Text>
          <Row gutter={16}>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                label={transportType === 2 ? '远端串口标识' : '本地串口设备'}
                tooltip={PARAMETER_HELP.common.serialPort}
                name={transportType === 2 ? 'serial_port' : 'serial_device'}
                rules={[{ required: true, message: transportType === 2 ? '请输入远端串口标识' : '请输入本地串口设备' }]}
              >
                {transportType === 2 ? <Input placeholder="例如：RS485-1" /> : <Input placeholder="例如：/dev/ttyUSB0" />}
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item label="波特率" tooltip={PARAMETER_HELP.common.baudRate} name="baud_rate" rules={[{ required: true, message: '请输入波特率' }]}>
                <InputNumber min={1} precision={0} style={{ width: '100%' }} placeholder="9600" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item label="数据位" tooltip={PARAMETER_HELP.common.dataBits} name="data_bits" rules={[{ required: true, message: '请选择数据位' }]}>
                <InputNumber min={5} max={8} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item label="校验位" tooltip={PARAMETER_HELP.common.parity} name="parity" rules={[{ required: true, message: '请选择校验位' }]}>
                <Select options={PARITY_OPTIONS} />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item label="停止位" tooltip={PARAMETER_HELP.common.stopBits} name="stop_bits" rules={[{ required: true, message: '请选择停止位' }]}>
                <Select options={STOP_BITS_OPTIONS} />
              </Form.Item>
            </Col>
            {transportType === 1 ? (
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="读取超时（毫秒）" tooltip={PARAMETER_HELP.common.requestTimeout} name="read_timeout_ms">
                  <InputNumber min={0} precision={0} style={{ width: '100%' }} addonAfter="ms" />
                </Form.Item>
              </Col>
            ) : null}
          </Row>
        </div>

        {transportType === 2 ? (
          <div className="modbus-form-section">
            <Text className="modbus-form-section-title">透传超时参数</Text>
            <Text className="modbus-form-section-hint">
              新建连接的请求超时为 {DEFAULT_MQTT_UART_REQUEST_TIMEOUT_MS} 毫秒。共用串口时请与已有连接保持一致。填 0 使用模块默认值。
            </Text>
            <Row gutter={16}>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="请求超时（毫秒）" tooltip={PARAMETER_HELP.common.requestTimeout} name="request_timeout_ms" rules={[{ required: true, message: '请输入请求超时' }]}>
                  <InputNumber min={0} precision={0} style={{ width: '100%' }} addonAfter="ms" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="字节超时（毫秒）" tooltip={PARAMETER_HELP.common.serialByteTimeout} name="serial_byte_timeout_ms" rules={[{ required: true, message: '请输入字节超时' }]}>
                  <InputNumber min={0} precision={0} style={{ width: '100%' }} addonAfter="ms" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="帧超时（毫秒）" tooltip={PARAMETER_HELP.common.serialFrameTimeout} name="serial_frame_timeout_ms" rules={[{ required: true, message: '请输入帧超时' }]}>
                  <InputNumber min={0} precision={0} style={{ width: '100%' }} addonAfter="ms" />
                </Form.Item>
              </Col>
              <Col xs={24} sm={12} lg={8}>
                <Form.Item label="预计最大响应字节数" tooltip={PARAMETER_HELP.common.serialEstimatedSize} name="serial_est_size" rules={[{ required: true, message: '请输入预计最大响应字节数' }]}>
                  <InputNumber min={1} precision={0} style={{ width: '100%' }} addonAfter="字节" />
                </Form.Item>
              </Col>
            </Row>
          </div>
        ) : null}

        <div className="modbus-form-section">
          <Text className="modbus-form-section-title">采集基础参数</Text>
          <Row gutter={16}>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item label="轮询周期（毫秒）" tooltip={PARAMETER_HELP.common.pollInterval} name="poll_interval_ms" rules={[{ required: true, message: '请输入轮询周期' }]}>
                <InputNumber min={1} precision={0} style={{ width: '100%' }} addonAfter="ms" />
              </Form.Item>
            </Col>
            <Col xs={24} sm={12} lg={8}>
              <Form.Item
                label="地址基准"
                tooltip={PARAMETER_HELP.modbus.addressBase}
                name="address_base"
                extra={editingLink && pointCount > 0
                  ? '已有点位时不能直接切换地址基准；请先完成点位迁移后再修改。'
                  : undefined}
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

  const renderPointModal = (): React.ReactNode => (
    <Modal
      title={<Space wrap>{editingPointIndex !== null ? '编辑点位' : '新增点位'}{pointFormDraft.dirty ? <>
        <Text type={pointFormDraft.stale ? 'danger' : 'warning'}>
          {pointFormDraft.stale ? '配置已变化 · 草稿已暂存' : '未保存 · 草稿已暂存'}
        </Text>
        <Button size="small" disabled={pointSubmitting} onClick={() => {
          pointFormDraft.discard();
          setPointModalOpen(false);
        }}>放弃草稿</Button>
      </> : null}</Space>}
      open={pointModalOpen}
      onCancel={() => {
        if (pointSubmitting) return;
        pointFormDraft.capture();
        setPointModalOpen(false);
      }}
      onOk={() => void handlePointSubmit()}
      okText={editingPointIndex !== null ? '保存修改' : '添加点位'}
      cancelText={pointFormDraft.dirty ? '关闭并保留草稿' : '取消'}
      okButtonProps={{ disabled: pointWriteBlocked || pointFormDraft.stale }}
      confirmLoading={pointSubmitting}
      maskClosable={!pointSubmitting}
      closable={!pointSubmitting}
      width={720}
      className="modbus-config-modal"
      destroyOnClose
    >
      {listReadError}
      <Form form={pointForm} disabled={pointSubmitting} layout="vertical" onValuesChange={pointFormDraft.onValuesChange}>
        <Form.Item name="address_base" hidden>
          <InputNumber />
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
                    if (!tag) {
                      throw new Error('Tag 不能只包含空格');
                    }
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
                    && (value === MODBUS_FUNCTION.READ_HOLDING_REGISTERS || value === MODBUS_FUNCTION.READ_INPUT_REGISTERS);
                  pointForm.setFieldsValue({
                    data_type: nextType,
                    reg_count: getAllowedRegCountsForFunction(value, nextType)[0]
                      ?? (getDefaultRegCount(nextType) ?? 1),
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
              <InputNumber
                min={getMinimumAddress(pointAddressBase)}
                max={65535}
                precision={0}
                style={{ width: '100%' }}
              />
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
                    && (pointFunction === MODBUS_FUNCTION.READ_HOLDING_REGISTERS || pointFunction === MODBUS_FUNCTION.READ_INPUT_REGISTERS);
                  pointForm.setFieldsValue({
                    reg_count: getAllowedRegCountsForFunction(pointFunction, value)[0]
                      ?? (getDefaultRegCount(value) ?? 1),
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
              {pointFunction !== MODBUS_FUNCTION.WRITE_SINGLE_REGISTER
                && pointFunction !== MODBUS_FUNCTION.WRITE_MULTIPLE_REGISTERS ? (
                  <Col xs={24} sm={12} lg={8}>
                    <Form.Item
                      label="死区"
                      tooltip={PARAMETER_HELP.common.deadband}
                      name="deadband"
                      rules={[{ validator: validateEngineeringDecimal('死区') }]}
                    >
                      <InputNumber<string> stringMode step={0.01} style={{ width: '100%' }} />
                    </Form.Item>
                  </Col>
                ) : null}
              {(pointDataType === MODBUS_DATA_TYPE.UINT32 || pointDataType === MODBUS_DATA_TYPE.INT32) ? (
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
        label="Modbus RTU 连接列表" loading={loading} loadingText={restoreMessage} error={refreshError} hasData={links.length > 0}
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
          storageKey="mskdsp.layout.modbus-rtu.config"
        >
          <ResizableSplit
            className="protocol-top-row"
            defaultSize={240}
            minSize={200}
            maxSize={420}
            storageKey="mskdsp.layout.modbus-rtu.connection"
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
              onSelect={selectConnection}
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
                const transport = config.transport_type === 2 ? 'MQTT 透传' : '本地串口';
                return `${LINK_STATE_LABELS[item.state] ?? '状态未知'} · ${transport} · 从站 ${config.device_id}`;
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
                globalAction={<MqttConfigPanel readOnly={!linksReady} />}
                onEdit={openEditLink}
                onStart={() => void handleStartLink()}
                onStop={() => void handleStopLink()}
              />
            </div>
          </ResizableSplit>

          <ProtocolReadBoundary
            label="Modbus RTU 点表" loading={pointsLoading || (!!selectedConn && !pointTableOwner)} error={pointTableError}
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
              readPlan={selectedLink?.config?.read_plan ?? { mode: 1, blocks: [] }}
              addressBase={selectedLink?.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO}
              readPlanSaving={readPlanSaving}
              runtimeRunning={selectedLink?.state === 2}
              onReadPlanSave={handleReadPlanSave}
              onAdd={openCreatePoint}
              onApplyTemplate={() => void openTemplateModal()}
              onWrite={writeEnabled ? openWritePoint : undefined}
              onEdit={(index) => openEditPoint(index)}
              onCopy={(index) => openCopyPoint(index)}
              onDelete={(index) => void handleDeletePoint(index)}
              onDeleteAll={() => void handleDeleteAllPoints()}
            />
          </ProtocolReadBoundary>
        </ResizableSplit>
      ) : (
        <UnavailableLogPanel title="报文日志" source="Modbus RTU" />
      )}
      </ProtocolReadBoundary>

      {renderLinkModal()}
      {renderPointModal()}
      {writeSession && pointTableOwner && writeEnabled && (
        <WritePointModal {...writeSession} owner={pointTableOwner} ready={!pointWriteBlocked}
          onClose={() => setWriteSession(null)} />
      )}
      {selectedConn && <TemplateModal key={selectedConn} open={templateModalOpen} connectionName={selectedConn} protocol="RTU"
        addressBase={templateContext?.link.config?.address_base ?? MODBUS_ADDRESS_BASE.ZERO} table={templateContext?.table ?? null} busy={pointSubmitting}
        onClose={() => setTemplateModalOpen(false)} onApply={handleTemplateApply} />}
    </div>
  );
};

export default ModbusRTU;
