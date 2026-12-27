import WindowedChunks from '../../../components/WindowedChunks';
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  App,
  Button,
  Card,
  Input,
  InputNumber,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Table,
  Tooltip,
  Typography,
} from 'antd';
import {
  ClearOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownOutlined,
  EditOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import type { ModbusPoint, ModbusReadPlan } from '../../../adapters';
import { useConfigDraft } from '../../../drafts/config-drafts';
import ResponsiveActions from '../../../components/layout/ResponsiveActions';
import { pointTableWidth, useProtocolLayout } from '../../../components/protocol/use-protocol-layout';
import type { RealtimeCells } from '../../../components/protocol/protocol-realtime';
import RemoteReadState from '../../../components/RemoteReadState';
import { useCompleteAction, type CompleteAction, type PointPageReader } from '../../../components/protocol/use-point-source';
import { comparePointTags } from '../../../components/protocol/point-page';
import { pointRowKey, usePointWindow, useWindowColumns, usePointBodyHeight } from '../../../components/protocol/point-window';
import RealtimeCell from '../../../components/protocol/RealtimeCell';
import { formatDecimalDisplay } from '../../../utils/realtime-value';
import {
  MODBUS_FUNCTION,
  buildReadPlanBlocks,
  getCoveredReadPlanTags,
  getMinimumAddress,
  formatModbusBoolSource,
  isExplicitReadFunction,
  readPlanDraftKey,
} from '../modbus-form-rules';
import { resolveModbusPointDecimalText } from '../modbus-decimal';
import { isWritePoint } from '../write-point';

const { Text } = Typography;

const FUNCTION_CODE_LABELS: Record<number, string> = {
  0: '未指定',
  1: '0x01 读线圈',
  2: '0x03 读保持寄存器',
  3: '0x04 读输入寄存器',
  4: '0x06 写单寄存器',
  5: '0x10 写多寄存器',
  6: '0x05 写单线圈',
};

const DATA_TYPE_LABELS: Record<number, string> = {
  0: '未指定',
  1: 'BOOL',
  2: 'UINT16',
  3: 'UINT32',
  4: 'INT16',
  5: 'INT32',
};

const WORD_ORDER_LABELS: Record<number, string> = { 0: '默认 (HL)', 1: 'HL', 2: 'LH' };
const BYTE_ORDER_LABELS: Record<number, string> = { 0: '默认 (AB)', 1: 'AB', 2: 'BA' };
type ReadPlanDraft = { base: string; value: ModbusReadPlan };
const MODBUS_MAX_ADDRESS = 65535;
const MODBUS_MAX_READ_QUANTITY = 125;

type PointTableView = 'config' | 'runtime';

interface ReadPlanValidation {
  invalidIndexes: Set<number>;
  overlapIndexes: Set<number>;
  issuesByIndex: Map<number, string[]>;
}

interface Props {
  points: ModbusPoint[];
  pointCount: number;
  runComplete: CompleteAction;
  reloadPage?: () => void;
  readPage?: PointPageReader<ModbusPoint>;
  setRealtimeOrder?: (tags: readonly string[]) => void;
  selectedConn: string | null;
  observeTag?: React.RefCallback<HTMLSpanElement>;
  realtimeCells: RealtimeCells;
  realtimeLoading: boolean;
  pointsLoading: boolean;
  readConfirmed: boolean;
  actionsDisabled: boolean;
  readPlan: ModbusReadPlan | null;
  addressBase: number;
  readPlanSaving: boolean;
  runtimeRunning: boolean;
  showReadPlan?: boolean;
  onReadPlanSave: (readPlan: ModbusReadPlan) => Promise<boolean>;
  onAdd: () => void;
  onApplyTemplate?: () => void;
  onWrite?: (point: ModbusPoint) => void;
  onEdit: (index: number) => void;
  onCopy: (index: number) => void;
  onDelete: (index: number) => void;
  onDeleteAll: () => void;
}

function validateReadPlanBlocks(readPlanBlocks: ModbusReadPlan['blocks'], addressBase: number): ReadPlanValidation {
  const invalidIndexes = new Set<number>();
  const overlapIndexes = new Set<number>();
  const issuesByIndex = new Map<number, string[]>();
  const minAddress = getMinimumAddress(addressBase);

  const addIssue = (index: number, issue: string): void => {
    const issues = issuesByIndex.get(index) ?? [];
    issues.push(issue);
    issuesByIndex.set(index, issues);
  };

  readPlanBlocks.forEach((block, index) => {
    const start = Number(block.start);
    const quantity = Number(block.quantity);
    const end = start + quantity - 1;
    const validRange = Number.isInteger(start)
      && Number.isInteger(quantity)
      && start >= minAddress
      && start <= MODBUS_MAX_ADDRESS
      && quantity >= 1
      && quantity <= MODBUS_MAX_READ_QUANTITY
      && end <= MODBUS_MAX_ADDRESS;

    if (!validRange) {
      invalidIndexes.add(index);
      addIssue(index, `地址范围无效（${start} - ${end}）`);
    }
  });

  for (let leftIndex = 0; leftIndex < readPlanBlocks.length; leftIndex += 1) {
    const left = readPlanBlocks[leftIndex];
    const leftStart = Number(left.start);
    const leftEnd = leftStart + Number(left.quantity) - 1;
    if (invalidIndexes.has(leftIndex)) {
      continue;
    }
    for (let rightIndex = leftIndex + 1; rightIndex < readPlanBlocks.length; rightIndex += 1) {
      const right = readPlanBlocks[rightIndex];
      if (right.function !== left.function || invalidIndexes.has(rightIndex)) {
        continue;
      }
      const rightStart = Number(right.start);
      const rightEnd = rightStart + Number(right.quantity) - 1;
      if (leftStart <= rightEnd && rightStart <= leftEnd) {
        overlapIndexes.add(leftIndex);
        overlapIndexes.add(rightIndex);
        addIssue(leftIndex, `与第 ${rightIndex + 1} 个区间重叠`);
        addIssue(rightIndex, `与第 ${leftIndex + 1} 个区间重叠`);
      }
    }
  }

  return { invalidIndexes, overlapIndexes, issuesByIndex };
}

const PointTable: React.FC<Props> = ({
  points, pointCount, readPage, reloadPage, runComplete, setRealtimeOrder,
  selectedConn,
  observeTag,
  realtimeCells,
  realtimeLoading,
  pointsLoading,
  readConfirmed,
  actionsDisabled,
  readPlan,
  addressBase,
  readPlanSaving,
  runtimeRunning,
  showReadPlan = true,
  onReadPlanSave,
  onAdd,
  onApplyTemplate,
  onWrite,
  onEdit,
  onCopy,
  onDelete,
  onDeleteAll,
}) => {
  const { modal } = App.useApp();
  const [functionFilter, setFunctionFilter] = useState<number>();
  const [dataTypeFilter, setDataTypeFilter] = useState<number>();
  const [tagSearch, setTagSearch] = useState('');
  const [tableView, setTableView] = useState<PointTableView>('config');
  const [showAdvancedConfig, setShowAdvancedConfig] = useState(false);
  const [filterExpanded, setFilterExpanded] = useState(false);
  const { measure, compact, leading, trailing } = useProtocolLayout();
  const savedReadPlan = useMemo<ModbusReadPlan>(
    () => ({
      mode: readPlan?.mode || 1,
      blocks: (readPlan?.blocks ?? []).map((block) => ({ ...block })),
    }),
    [readPlan],
  );
  const { read, write, clear } = useConfigDraft<ReadPlanDraft>('/protocol/modbus-rtu');
  const [, redrawDraft] = useState(0);
  const [expandedReadPlan, setExpandedReadPlan] = useState<string | null>(null);
  const draftKey = showReadPlan && selectedConn ? readPlanDraftKey(selectedConn) : null;
  const savedReadPlanSignature = JSON.stringify([addressBase, savedReadPlan]);
  const readPlanEditorKey = draftKey === null ? null : JSON.stringify([draftKey, savedReadPlanSignature]);
  const draft = draftKey ? read(draftKey) : undefined;
  const draftConflict = Boolean(draft && draft.base !== savedReadPlanSignature);
  const currentReadPlan = draft?.value ?? savedReadPlan;
  const { mode: readPlanMode, blocks: readPlanBlocks } = currentReadPlan;
  const readPlanEditorExpanded = readPlanEditorKey !== null && expandedReadPlan === readPlanEditorKey;

  const registerPoints = useMemo(
    () => points.filter((point) => isExplicitReadFunction(point.function)),
    [points],
  );
  const coveredTags = useMemo(() => getCoveredReadPlanTags(registerPoints, readPlanBlocks), [registerPoints, readPlanBlocks]);
  const uncoveredPoints = useMemo(() => {
    const covered = new Set(coveredTags);
    return registerPoints.filter(point => !covered.has(point.tag));
  }, [coveredTags, registerPoints]);
  const nonRegisterPointCount = points.length - registerPoints.length;
  const readPlanValidation = useMemo(() => validateReadPlanBlocks(readPlanBlocks, addressBase), [readPlanBlocks, addressBase]);
  const readPlanStale = readPlanMode === 2 && uncoveredPoints.length > 0;
  const readPlanInvalid = readPlanMode === 2 && readPlanValidation.invalidIndexes.size > 0;
  const readPlanDirty = Boolean(draft) || readPlanStale || readPlanInvalid;

  const storeReadPlan = (next: ModbusReadPlan) => {
    if (!draftKey || actionsDisabled) return;
    if (JSON.stringify([addressBase, next]) === savedReadPlanSignature) clear(draftKey);
    else write(draftKey, { base: draft?.base ?? savedReadPlanSignature, value: next });
    redrawDraft((revision) => revision + 1);
  };

  const setReadPlanBlocks = (
    next: ModbusReadPlan['blocks'] | ((current: ModbusReadPlan['blocks']) => ModbusReadPlan['blocks']),
  ): void => {
    storeReadPlan({ ...currentReadPlan, blocks: typeof next === 'function' ? next(readPlanBlocks) : next });
  };

  // App 级弹窗会跨页面保留。点表、草稿或操作条件变化后，旧确认不得再打开下一步或提交。
  const pendingReadPlan = useRef<ReturnType<typeof modal.confirm> | null>(null);
  useLayoutEffect(() => () => {
    const previous = pendingReadPlan.current;
    pendingReadPlan.current = null;
    previous?.destroy();
  }, [readPlanEditorKey, draft, points, readConfirmed, actionsDisabled, runtimeRunning]);

  const confirmReadPlan = (options: Parameters<typeof modal.confirm>[0], apply: () => void | Promise<void>) => {
    if (pendingReadPlan.current) return;
    const confirmation = modal.confirm({
      ...options,
      onCancel: () => {
        if (pendingReadPlan.current === confirmation) pendingReadPlan.current = null;
      },
      onOk: () => {
        if (pendingReadPlan.current !== confirmation) return;
        pendingReadPlan.current = null;
        return apply();
      },
    });
    pendingReadPlan.current = confirmation;
  };

  const persistReadPlan = async (nextReadPlan: ModbusReadPlan) => {
    const saved = await onReadPlanSave(nextReadPlan);
    if (saved && draftKey && read(draftKey) === draft) {
      clear(draftKey);
      redrawDraft((revision) => revision + 1);
    }
  };

  const requestReadPlanApply = (nextReadPlan: ModbusReadPlan, title: string) => {
    if (draftConflict || actionsDisabled || !readConfirmed) return;
    const apply = () => persistReadPlan(nextReadPlan);
    if (runtimeRunning) {
      console.info('Modbus RTU 请求确认应用读取策略并重启连接');
      confirmReadPlan({
        title,
        content: '当前连接正在运行，应用策略会短暂停止并重新启动连接。',
        okText: '应用并重启',
        cancelText: '取消',
      }, apply);
      return;
    }
    apply();
  };

  const updateReadPlanBlock = (index: number, patch: Partial<ModbusReadPlan['blocks'][number]>) => {
    setReadPlanBlocks((current) => current.map((block, blockIndex) => (
      blockIndex === index ? { ...block, ...patch } : block
    )));
  };

  const generateReadPlan = () => {
    setReadPlanBlocks(buildReadPlanBlocks(points));
  };

  const openReadPlanPreview = () => {
    storeReadPlan({ mode: 2, blocks: buildReadPlanBlocks(points) });
    setExpandedReadPlan(readPlanEditorKey);
  };

  const restorePointReadPlan = () => {
    requestReadPlanApply(
      { mode: 1, blocks: [] },
      '恢复逐点读取？',
    );
  };

  const applyReadPlan = () => {
    const apply = () => requestReadPlanApply(
      currentReadPlan,
      readPlanMode === 2 ? '应用区间读取策略？' : '应用逐点读取策略？',
    );

    if (readPlanInvalid || draftConflict || actionsDisabled || !readConfirmed) {
      return;
    }

    if (readPlanStale) {
      console.info('Modbus RTU 请求确认应用存在未覆盖点位的读取区间');
      confirmReadPlan({
        title: '仍有寄存器点位未覆盖',
        content: `当前区间未覆盖 ${uncoveredPoints.length} 个寄存器点位，应用后这些点位不会从批量响应中解析。`,
        okText: '仍然应用',
        cancelText: '返回调整',
      }, apply);
      return;
    }

    apply();
  };

  const visiblePoints = useMemo(
    () => {
      const normalizedSearch = tagSearch.trim().toLocaleLowerCase();
      return points.filter((point) => (
        (functionFilter === undefined || point.function === functionFilter)
        && (dataTypeFilter === undefined || point.data_type === dataTypeFilter)
        && (
          normalizedSearch.length === 0
          || point.tag.toLocaleLowerCase().includes(normalizedSearch)
          || String(point.address).includes(normalizedSearch)
        )
      ));
    },
    [dataTypeFilter, functionFilter, points, tagSearch],
  );
  const [sort, setSort] = useState<'ascend' | 'descend'>();
  const sortedPoints = useMemo(() => sort
    ? [...visiblePoints].sort((a, b) => (a.address - b.address) * (sort === 'ascend' ? 1 : -1) || comparePointTags(a, b))
    : visiblePoints, [sort, visiblePoints]);
  const page = usePointWindow(readPage, sortedPoints, {
    search: tagSearch.trim(), function: functionFilter, data_type: dataTypeFilter, sort,
  });
  useLayoutEffect(() => {
    setRealtimeOrder?.(tableView === 'runtime' ? page.loaded.map(point => point.tag) : []);
  }, [setRealtimeOrder, page.loaded, tableView]);
  const { height, measure: measureHeight } = usePointBodyHeight();
  const measureTable = useCallback((el: HTMLDivElement | null) => {
    const widthCleanup = measure(el);
    const heightCleanup = measureHeight(el);
    return () => { widthCleanup?.(); heightCleanup?.(); };
  }, [measure, measureHeight]);

  const applyAction = useCompleteAction(runComplete, (action: 'edit' | 'copy' | 'delete', tag: string) => {
    const index = points.findIndex(point => point.tag === tag);
    if (index >= 0) ({ edit: onEdit, copy: onCopy, delete: onDelete })[action](index);
  });
  const createPoint = useCompleteAction(runComplete, onAdd);
  const clearPoints = useCompleteAction(runComplete, onDeleteAll);
  const loadReadPlan = useCompleteAction(runComplete, () => {
    if (readPlanMode === 1) openReadPlanPreview();
    else setExpandedReadPlan(readPlanEditorKey);
  });
  const hasFilters = Boolean(tagSearch.trim() || functionFilter !== undefined || dataTypeFilter !== undefined);
  const filterCount = Number(Boolean(tagSearch.trim()))
    + Number(functionFilter !== undefined)
    + Number(dataTypeFilter !== undefined);
  const clearFilters = (): void => {
    setTagSearch('');
    setFunctionFilter(undefined);
    setDataTypeFilter(undefined);
  };

  const functionOptions = Object.entries(FUNCTION_CODE_LABELS).map(([value, label]) => ({
    value: Number(value),
    label,
  }));
  const dataTypeOptions = Object.entries(DATA_TYPE_LABELS).map(([value, label]) => ({
    value: Number(value),
    label,
  }));

  const columns = useMemo<ColumnsType<ModbusPoint>>(() => {
    const tagColumn = {
      title: '标签',
      dataIndex: 'tag',
      key: 'tag',
      width: compact ? 120 : 140,
      fixed: leading,
      render: (value: string) => tableView === 'runtime'
        ? <span key={value} ref={observeTag} data-realtime-tag={value}><Text strong>{value}</Text></span>
        : <Text strong>{value}</Text>,
    };
    const functionColumn = {
      title: '功能码',
      dataIndex: 'function',
      key: 'function',
      width: compact ? 164 : 200,
      render: (value: number) => FUNCTION_CODE_LABELS[value] ?? '未指定',
    };
    const addressColumn = {
      title: '地址',
      dataIndex: 'address',
      key: 'address',
      width: compact ? 80 : 100,
      sorter: true, sortOrder: sort ?? null,
    };
    const registerCountColumn = { title: '寄存器数', dataIndex: 'reg_count', key: 'reg_count', width: 90, align: 'right' as const };
    const bitIndexColumn = {
      title: 'BOOL 解析',
      dataIndex: 'bit_index',
      key: 'bit_index',
      width: 140,
      render: (_value: unknown, record: ModbusPoint) => formatModbusBoolSource(record),
    };
    const dataTypeColumn = {
      title: '数据类型',
      dataIndex: 'data_type',
      key: 'data_type',
      width: 120,
      render: (value: number) => DATA_TYPE_LABELS[value] ?? '未指定',
    };
    const realtimeValueColumn = {
      title: '实时值',
      key: 'realtime_value',
      align: 'right' as const,
      width: 160,
      render: (_value: unknown, record: ModbusPoint) =>
        <RealtimeCell cells={realtimeCells} tag={record.tag} field="value" />,
    };
    const realtimeTimestampColumn = {
      title: '时间',
      key: 'realtime_ts',
      width: 130,
      render: (_value: unknown, record: ModbusPoint) =>
        <RealtimeCell cells={realtimeCells} tag={record.tag} field="timestamp" />,
    };
    const realtimeQualityColumn = {
      title: '质量',
      key: 'realtime_quality',
      width: 100,
      render: (_value: unknown, record: ModbusPoint) =>
        <RealtimeCell cells={realtimeCells} tag={record.tag} field="quality" />,
    };
    const wordOrderColumn = {
      title: '字序',
      dataIndex: 'word_order',
      key: 'word_order',
      width: 80,
      render: (value: number) => WORD_ORDER_LABELS[value] ?? '默认 (HL)',
    };
    const byteOrderColumn = {
      title: '字节序',
      dataIndex: 'byte_order',
      key: 'byte_order',
      width: 80,
      render: (value: number) => BYTE_ORDER_LABELS[value] ?? '默认 (AB)',
    };
    const scaleColumn = {
      title: '缩放系数',
      dataIndex: 'scale_decimal',
      key: 'scale',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: ModbusPoint) =>
        formatDecimalDisplay(resolveModbusPointDecimalText(record, 'scale')),
    };
    const offsetColumn = {
      title: '偏移量',
      dataIndex: 'offset_decimal',
      key: 'offset',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: ModbusPoint) =>
        formatDecimalDisplay(resolveModbusPointDecimalText(record, 'offset')),
    };
    const deadbandColumn = {
      title: '死区',
      dataIndex: 'deadband_decimal',
      key: 'deadband',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: ModbusPoint) =>
        formatDecimalDisplay(resolveModbusPointDecimalText(record, 'deadband')),
    };
    const writeButton = (point: ModbusPoint) => onWrite && isWritePoint(point) ? (
      <Tooltip title={runtimeRunning ? '设置当前或多台设备的写点' : '请先启动连接轮询'}>
        <span><Button type="link" size="small" aria-label={`设置写点 ${point.tag}`}
          disabled={actionsDisabled || !runtimeRunning} onClick={() => onWrite(point)}>设置</Button></span>
      </Tooltip>
    ) : null;
    const actionColumn = {
      title: '操作',
      key: 'action',
      width: onWrite ? 166 : 112,
      fixed: trailing,
      render: (_value: unknown, record: ModbusPoint) => {
        return (
          <Space size={4}>
            {writeButton(record)}
            <Tooltip title="编辑点位">
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                aria-label={`编辑点位 ${record.tag}`}
                disabled={actionsDisabled}
                onClick={() => applyAction('edit', record.tag)}
              />
            </Tooltip>
            <Tooltip title="复制点位并递增地址">
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                aria-label={`复制点位 ${record.tag}`}
                disabled={actionsDisabled}
                onClick={() => applyAction('copy', record.tag)}
              />
            </Tooltip>
            <Popconfirm title="确认删除该点位？" disabled={actionsDisabled} okButtonProps={{ disabled: actionsDisabled }} onConfirm={() => applyAction('delete', record.tag)}>
              <Tooltip title="删除点位">
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  aria-label={`删除点位 ${record.tag}`}
                  disabled={actionsDisabled}
                />
              </Tooltip>
            </Popconfirm>
          </Space>
        );
      },
    };

    if (tableView === 'runtime') {
      return [
        tagColumn,
        functionColumn,
        addressColumn,
        dataTypeColumn,
        realtimeValueColumn,
        realtimeTimestampColumn,
        realtimeQualityColumn,
        ...(onWrite ? [{
          title: '操作', key: 'write', width: 76, fixed: trailing,
          render: (_: unknown, record: ModbusPoint) => writeButton(record),
        }] : []),
      ];
    }

    return [
      tagColumn,
      functionColumn,
      addressColumn,
      registerCountColumn,
      bitIndexColumn,
      dataTypeColumn,
      ...(showAdvancedConfig
        ? [scaleColumn, offsetColumn, deadbandColumn, wordOrderColumn, byteOrderColumn]
        : []),
      actionColumn,
    ];
  }, [
    actionsDisabled,
    compact,
    leading,
    trailing,
    runtimeRunning,
    onWrite,
    observeTag,
    sort,
    realtimeCells,
    showAdvancedConfig,
    tableView,
    applyAction,
  ]);

  const windowColumns = useWindowColumns(columns, page.binding);
  const tableEmptyText = selectedConn && !readConfirmed ? '点表待确认' : selectedConn ? (
    pointCount > 0 ? (
      <Space direction="vertical" size={4}>
        <Text type="secondary">没有符合当前筛选条件的点位</Text>
        {hasFilters ? (
          <Button type="link" size="small" onClick={clearFilters}>
            清除筛选
          </Button>
        ) : null}
      </Space>
    ) : (
      <Space direction="vertical" size={6}>
        <Text type="secondary">暂无点位</Text>
        {onApplyTemplate && <Button size="small" icon={<FolderOpenOutlined />} disabled={actionsDisabled} onClick={onApplyTemplate}>从模板添加点位</Button>}
        <Button type="primary" size="small" icon={<PlusOutlined />} disabled={actionsDisabled} onClick={createPoint}>
          添加第一点位
        </Button>
      </Space>
    )
  ) : (
    <Text type="secondary">请先选择连接</Text>
  );

  const readPlanScrollX = pointTableWidth(columns);
  const getReadPlanMaxStart = (quantity: number): number => Math.max(
    getMinimumAddress(addressBase),
    MODBUS_MAX_ADDRESS - Math.max(quantity, 1) + 1,
  );
  const getReadPlanMaxQuantity = (start: number): number => Math.max(
    1,
    Math.min(MODBUS_MAX_READ_QUANTITY, MODBUS_MAX_ADDRESS - Math.max(start, 0) + 1),
  );

  return (
    <Card
      title={(
        <Space size={8} wrap>
          <span>点表配置</span>
          {selectedConn ? <Text type="secondary">{selectedConn} · 显示 {page.count}/{pointCount} 个点位</Text> : null}
          {realtimeLoading && selectedConn ? <Text type="secondary">实时数据连接中</Text> : null}
        </Space>
      )}
      size="small"
      bordered
      className="protocol-point-card dsp-action-region"
      extra={(
        <Space wrap>
          <Segmented<PointTableView>
            size="small"
            value={tableView}
            options={[
              { label: '配置视图', value: 'config' },
              { label: '运行视图', value: 'runtime' },
            ]}
            onChange={setTableView}
          />
          <Button
            size="small"
            icon={<FilterOutlined />}
            aria-expanded={filterExpanded}
            aria-controls="modbus-point-filters"
            type={filterExpanded || hasFilters ? 'default' : 'text'}
            onClick={() => setFilterExpanded((expanded) => !expanded)}
          >
            筛选{filterCount > 0 ? ` (${filterCount})` : ''}
          </Button>
          <Popconfirm
            title="确认删除全部点位？"
            description={`当前连接的 ${pointCount} 个点位将被清空。运行中的连接会先停止，清空后不会自动恢复；如需继续采集，请重新配置点位后手动启动。`}
            disabled={!selectedConn || pointCount === 0 || actionsDisabled}
            okButtonProps={{ disabled: !selectedConn || pointCount === 0 || actionsDisabled }}
            onConfirm={clearPoints}
          >
            <Button
              danger
              size="small"
              icon={<DeleteOutlined />}
              disabled={!selectedConn || pointCount === 0 || actionsDisabled}
            >
              删除全部点位
            </Button>
          </Popconfirm>
          <ResponsiveActions breakpoint={880}>
            {tableView === 'config' && (
              <Button
                type="text"
                size="small"
                icon={showAdvancedConfig ? <EyeInvisibleOutlined /> : <EyeOutlined />}
                onClick={() => setShowAdvancedConfig((visible) => !visible)}
              >
                {showAdvancedConfig ? '隐藏工程量/字节序' : '显示工程量/字节序'}
              </Button>
            )}
            {onApplyTemplate && <Button size="small" icon={<FolderOpenOutlined />} disabled={!selectedConn || actionsDisabled} onClick={onApplyTemplate}>应用模板</Button>}
          </ResponsiveActions>
          <Button
            type="primary"
            size="small"
            icon={<PlusOutlined />}
            onClick={createPoint}
            disabled={!selectedConn || actionsDisabled}
          >
            添加点位
          </Button>
        </Space>
      )}
    >
      {filterExpanded ? (
        <div className="protocol-point-filter-panel" id="modbus-point-filters">
          <Input
            allowClear
            size="small"
            prefix={<SearchOutlined />}
            placeholder="搜索 Tag 或地址"
            value={tagSearch}
            disabled={!selectedConn || pointCount === 0}
            onChange={(event) => setTagSearch(event.target.value)}
            style={{ width: 180 }}
          />
          <Select<number>
            allowClear
            size="small"
            placeholder="全部功能码"
            value={functionFilter}
            options={functionOptions}
            onChange={setFunctionFilter}
            disabled={!selectedConn || pointCount === 0 || actionsDisabled}
            style={{ width: 170 }}
          />
          <Select<number>
            allowClear
            size="small"
            placeholder="全部数据类型"
            value={dataTypeFilter}
            options={dataTypeOptions}
            onChange={setDataTypeFilter}
            disabled={!selectedConn || pointCount === 0}
            style={{ width: 130 }}
          />
          <Button
            type="text"
            size="small"
            icon={<ClearOutlined />}
            disabled={!hasFilters}
            onClick={clearFilters}
          >
            清除筛选
          </Button>
        </div>
      ) : null}
      <RemoteReadState compact label="点表分页" loading={page.loading} error={page.error} onRetry={reloadPage} />
      {showReadPlan && readPage ? (
        <div className="protocol-read-plan-toolbar">
          <div className="protocol-read-plan-heading">
            <Text strong>读取策略</Text>
            <Text type="secondary">{readPlanMode === 1 ? '逐点读取' : '批量读取'}{draft ? ' · 有草稿' : ''}</Text>
            <Button size="small" disabled={actionsDisabled} onClick={loadReadPlan}>
              {readPlanMode === 1 ? '生成批量读取预览' : '查看覆盖情况与编辑区间'}
            </Button>
          </div>
        </div>
      ) : showReadPlan ? <div className="protocol-read-plan-toolbar">
        <div className="protocol-read-plan-heading">
          <Text strong>读取策略</Text>
          {draft && draftKey ? <>
            <Text type={draftConflict ? 'danger' : 'warning'}>
              {draftConflict ? '配置已变化 · 草稿已暂存' : '未保存 · 草稿已暂存'}
            </Text>
            <Button size="small" disabled={actionsDisabled} onClick={() => {
              clear(draftKey);
              redrawDraft((revision) => revision + 1);
            }}>放弃草稿</Button>
          </> : null}
          {readPlanMode === 1 ? (
            <>
              <Text type="secondary">逐点读取</Text>
              <Text type="secondary">按点位逐条读取，适合地址分散的设备。</Text>
              <Button
                size="small"
                disabled={actionsDisabled || pointCount === 0}
                onClick={openReadPlanPreview}
              >
                生成批量方案
              </Button>
            </>
          ) : (
            <>
              <Text type={readPlanDirty ? 'warning' : 'success'}>
                {readPlanDirty ? '批量读取预览' : '批量读取已启用'}
              </Text>
              <Text type="secondary">按寄存器区间批量读取，适合地址连续的设备。</Text>
              <Button
                size="small"
                disabled={actionsDisabled || draftConflict}
                onClick={restorePointReadPlan}
              >
                恢复逐点读取
              </Button>
              {readPlanDirty ? (
                <Button
                  type="primary"
                  size="small"
                  disabled={actionsDisabled || draftConflict || readPlanBlocks.length === 0}
                  loading={readPlanSaving}
                  onClick={applyReadPlan}
                >
                  {savedReadPlan.mode === 2 ? '应用批量方案' : '启用批量读取'}
                </Button>
              ) : null}
            </>
          )}
        </div>

        {readPlanMode === 2 ? (
          <div className="protocol-read-plan-editor">
            <div className="protocol-read-plan-summary">
              <Space size={8} wrap>
                <Text strong>批量读取区间</Text>
                <Text type="secondary">共 {readPlanBlocks.length} 个</Text>
                <Text type={uncoveredPoints.length > 0 ? 'warning' : 'secondary'}>
                  已覆盖 {coveredTags.length}/{registerPoints.length} 个寄存器点位
                  {uncoveredPoints.length > 0 ? `，未覆盖 ${uncoveredPoints.length} 个` : ''}
                </Text>
                {nonRegisterPointCount > 0 ? (
                  <Text type="secondary">另有 {nonRegisterPointCount} 个线圈/写点不参与区间读取</Text>
                ) : null}
              </Space>
              <Button
                type="text"
                size="small"
                icon={<DownOutlined rotate={readPlanEditorExpanded ? 180 : 0} />}
                aria-expanded={readPlanEditorExpanded}
                aria-controls="modbus-read-plan-blocks"
                onClick={() => setExpandedReadPlan(readPlanEditorExpanded ? null : readPlanEditorKey)}
              >
                {readPlanEditorExpanded ? '收起区间编辑' : '展开区间编辑'}
              </Button>
            </div>
            {readPlanStale ? (
              <Alert
                type="warning"
                showIcon
                message="读取区间已过期"
                description="建议重新生成区间，或手工补齐后再应用。"
                className="protocol-read-plan-alert"
              />
            ) : null}
            {readPlanInvalid ? (
              <Alert
                type="error"
                showIcon
                message="读取区间超出地址范围"
                description="请调整起始地址、数量或地址基准，确保每个区间的结束地址不超过 65535。"
                className="protocol-read-plan-alert"
              />
            ) : null}
            {readPlanValidation.overlapIndexes.size > 0 ? (
              <Alert
                type="warning"
                showIcon
                message="读取区间存在重叠"
                description="相同功能码的重叠区间会重复读取，建议合并或调整区间。"
                className="protocol-read-plan-alert"
              />
            ) : null}
            <div
              className="protocol-read-plan-block-list"
              id="modbus-read-plan-blocks"
              hidden={!readPlanEditorExpanded}
            >
              <WindowedChunks items={readPlanBlocks} rowHeight={48}>{(slice, offset) => slice.map((block, position) => {
                const index = offset + position;
                return (
                <div
                  className="protocol-read-plan-block"
                  key={`read-plan-block-${index}`}
                  style={{
                    borderColor: readPlanValidation.invalidIndexes.has(index)
                      ? 'var(--dsp-error)'
                      : readPlanValidation.overlapIndexes.has(index)
                        ? 'var(--dsp-warning)'
                        : undefined,
                  }}
                >
                  <Select<number>
                    size="small"
                    value={block.function}
                    options={[
                      { value: MODBUS_FUNCTION.READ_HOLDING_REGISTERS, label: '0x03 保持寄存器' },
                      { value: MODBUS_FUNCTION.READ_INPUT_REGISTERS, label: '0x04 输入寄存器' },
                    ]}
                    status={readPlanValidation.overlapIndexes.has(index) ? 'warning' : undefined}
                    disabled={actionsDisabled}
                    onChange={(value) => updateReadPlanBlock(index, { function: value })}
                    style={{ width: 190 }}
                  />
                  <InputNumber
                    size="small"
                    min={getMinimumAddress(addressBase)}
                    max={getReadPlanMaxStart(block.quantity)}
                    precision={0}
                    value={block.start}
                    status={readPlanValidation.invalidIndexes.has(index) ? 'error' : undefined}
                    disabled={actionsDisabled}
                    onChange={(value) => updateReadPlanBlock(index, { start: value ?? getMinimumAddress(addressBase) })}
                    addonBefore="起始"
                  />
                  <InputNumber
                    size="small"
                    min={1}
                    max={getReadPlanMaxQuantity(block.start)}
                    precision={0}
                    value={block.quantity}
                    status={readPlanValidation.invalidIndexes.has(index) ? 'error' : undefined}
                    disabled={actionsDisabled}
                    onChange={(value) => updateReadPlanBlock(index, { quantity: value ?? 1 })}
                    addonBefore="数量"
                  />
                  <Text
                    type={readPlanValidation.invalidIndexes.has(index) ? 'danger' : 'secondary'}
                    className="protocol-read-plan-description"
                  >
                    结束地址 {Number(block.start) + Number(block.quantity) - 1}
                    {readPlanValidation.issuesByIndex.get(index)?.length
                      ? ` · ${readPlanValidation.issuesByIndex.get(index)?.join('；')}`
                      : ''}
                  </Text>
                  <Tooltip title="删除读取区间">
                    <Button
                      type="text"
                      danger
                      size="small"
                      icon={<DeleteOutlined />}
                      aria-label={`删除第 ${index + 1} 个读取区间`}
                      disabled={actionsDisabled}
                      onClick={() => setReadPlanBlocks((current) => current.filter((_item, itemIndex) => itemIndex !== index))}
                    />
                  </Tooltip>
                </div>
                );
              })}</WindowedChunks>
            </div>
            <div className="protocol-read-plan-actions" hidden={!readPlanEditorExpanded}>
              <Space wrap>
                <Button
                  type="dashed"
                  size="small"
                  icon={<PlusOutlined />}
                  disabled={actionsDisabled}
                  onClick={() => setReadPlanBlocks((current) => ([
                    ...current,
                    {
                      function: MODBUS_FUNCTION.READ_HOLDING_REGISTERS,
                      start: getMinimumAddress(addressBase),
                      quantity: 1,
                    },
                  ]))}
                >
                  添加读取区间
                </Button>
                <Popconfirm
                  title="重新生成区间？"
                  description="这会替换当前手工编辑的区间。"
                  okText="重新生成"
                  cancelText="取消"
                  onConfirm={generateReadPlan}
                  disabled={actionsDisabled || pointCount === 0}
                >
                  <Button size="small" disabled={actionsDisabled || pointCount === 0}>
                    重新生成区间
                  </Button>
                </Popconfirm>
              </Space>
            </div>
          </div>
        ) : null}
      </div> : null}
      <div key={page.key} ref={measureTable} className="protocol-table-scroll protocol-table-fill">
        <Table<ModbusPoint>
          virtual={!page.binding} ref={page.binding?.attach ?? page.restoreScroll} onRow={page.binding?.onRow}
          columns={windowColumns}
          dataSource={page.rows}
          onChange={(_pagination, _filters, sorter) => setSort((Array.isArray(sorter) ? sorter[0] : sorter)?.order ?? undefined)}
          loading={pointsLoading && !page.rows.length}
          pagination={false}
          size="small"
          rowKey={(record) => pointRowKey(record, row => row.tag)}
          scroll={{ x: readPlanScrollX, y: height }}
          locale={{
            emptyText: tableEmptyText,
          }}
        />
      </div>
    </Card>
  );
};

export default PointTable;
