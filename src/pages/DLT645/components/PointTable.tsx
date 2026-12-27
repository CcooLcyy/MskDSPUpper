import React, { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import {
  Button,
  Card,
  Input,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Table,
  Tabs,
  Tooltip,
  Typography,
} from 'antd';
import {
  ClearOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  FilterOutlined,
  FolderOpenOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import type { Dlt645Point, Dlt645Block, Dlt645BlockItem } from '../../../adapters';
import { resolveDlt645EngineeringDecimalText } from '../dlt645-decimal';
import { describeDlt645Bool } from '../dlt645-form-rules';
import ResponsiveActions from '../../../components/layout/ResponsiveActions';
import { pointTableWidth, useProtocolLayout } from '../../../components/protocol/use-protocol-layout';
import { formatDecimalDisplay } from '../../../utils/realtime-value';
import type { RealtimeCells } from '../../../components/protocol/protocol-realtime';
import RemoteReadState from '../../../components/RemoteReadState';
import { useCompleteAction, type CompleteAction, type PointPageReader } from '../../../components/protocol/use-point-source';
import { pointKey } from '../../../components/protocol/point-page';
import { isEmptyRow, pointRowKey, usePointWindow, useWindowColumns, usePointBodyHeight } from '../../../components/protocol/point-window';
import RealtimeCell from '../../../components/protocol/RealtimeCell';

const { Text } = Typography;

const DATA_TYPE_LABELS: Record<number, string> = {
  0: '未指定',
  1: 'BOOL',
  2: 'UINT16',
  3: 'UINT32',
  4: 'FLOAT',
  5: 'STRING',
  6: 'BCD',
};

const ACCESS_MODE_LABELS: Record<number, string> = {
  0: '未指定',
  1: '只读',
  2: '只写',
  3: '读写',
};

type PointTableView = 'config' | 'runtime';

interface Props {
  points: Dlt645Point[];
  pointCount: number;
  blockCount: number;
  runComplete: CompleteAction;
  reloadPage?: () => void;
  readPage?: PointPageReader<Dlt645Point>;
  readBlockPage?: PointPageReader<Dlt645Block>;
  setRealtimeOrder?: (tags: readonly string[]) => void;
  blocks: Dlt645Block[];
  selectedConn: string | null;
  observeTag?: React.RefCallback<HTMLSpanElement>;
  realtimeCells: RealtimeCells;
  pointsLoading?: boolean;
  readConfirmed: boolean;
  actionsDisabled?: boolean;
  onAddPoint: () => void;
  onApplyTemplate?: () => void;
  onEditPoint: (index: number) => void;
  onCopyPoint: (index: number) => void;
  onDeletePoint: (index: number) => void;
  onDeleteAllPoints: () => void;
  onAddBlock: () => void;
  onEditBlock: (index: number) => void;
  onDeleteBlock: (index: number) => void;
}

const PointTable: React.FC<Props> = ({
  points, pointCount, readPage, reloadPage, runComplete, setRealtimeOrder,
  blocks, blockCount, readBlockPage,
  selectedConn,
  observeTag,
  realtimeCells,
  pointsLoading = false,
  readConfirmed,
  actionsDisabled = false,
  onAddPoint,
  onApplyTemplate,
  onEditPoint,
  onCopyPoint,
  onDeletePoint,
  onDeleteAllPoints,
  onAddBlock,
  onEditBlock,
  onDeleteBlock,
}) => {
  const [tableView, setTableView] = useState<PointTableView>('config');
  const [filterExpanded, setFilterExpanded] = useState(false);
  const { measure, compact, leading, secondary, trailing } = useProtocolLayout();
  const [tagSearch, setTagSearch] = useState('');
  const [diSearch, setDiSearch] = useState('');
  const [dataTypeFilter, setDataTypeFilter] = useState<number>();
  const [accessFilter, setAccessFilter] = useState<number>();

  const normalizedTagSearch = tagSearch.trim().toLocaleLowerCase();
  const normalizedDiSearch = diSearch.trim().toLocaleLowerCase();
  const hasFilters = Boolean(
    normalizedTagSearch || normalizedDiSearch || dataTypeFilter !== undefined || accessFilter !== undefined,
  );
  const filterCount = Number(Boolean(normalizedTagSearch))
    + Number(Boolean(normalizedDiSearch))
    + Number(dataTypeFilter !== undefined)
    + Number(accessFilter !== undefined);

  const visiblePoints = useMemo(
    () => points.filter((point) => (
      (!normalizedTagSearch || point.tag.toLocaleLowerCase().includes(normalizedTagSearch))
      && (!normalizedDiSearch || point.di.toLocaleLowerCase().includes(normalizedDiSearch))
      && (dataTypeFilter === undefined || point.data_type === dataTypeFilter)
      && (accessFilter === undefined || point.access === accessFilter)
    )),
    [accessFilter, dataTypeFilter, normalizedDiSearch, normalizedTagSearch, points],
  );

  const visibleBlockItems = useCallback((block: Dlt645Block): Dlt645BlockItem[] => block.items.filter((item) => (
    (!normalizedTagSearch || item.tag.toLocaleLowerCase().includes(normalizedTagSearch))
    && (dataTypeFilter === undefined || item.data_type === dataTypeFilter)
    && (accessFilter === undefined || item.access === accessFilter)
  )), [normalizedTagSearch, dataTypeFilter, accessFilter]);

  const visibleBlocks = useMemo(() => blocks.filter((block) => {
    const diMatches = !normalizedDiSearch || block.block_di.toLocaleLowerCase().includes(normalizedDiSearch);
    if (!diMatches) {
      return false;
    }
    if (!normalizedTagSearch && dataTypeFilter === undefined && accessFilter === undefined) {
      return true;
    }
    return visibleBlockItems(block).length > 0;
  }), [blocks, normalizedDiSearch, normalizedTagSearch, dataTypeFilter, accessFilter, visibleBlockItems]);

  const [tab, setTab] = useState('points');
  const [expanded, setExpanded] = useState<readonly React.Key[]>([]);
  const filter = { search: tagSearch.trim(), di: diSearch.trim(), data_type: dataTypeFilter, access: accessFilter };
  const single = usePointWindow(readPage, visiblePoints, filter, tab === 'points');
  const groups = usePointWindow(readBlockPage, visibleBlocks, filter, tab === 'blocks');
  const activePage = tab === 'points' ? single : groups;
  const { height: pointBodyHeight, measure: measurePointBody } = usePointBodyHeight();
  const { height: blockBodyHeight, measure: measureBlockBody } = usePointBodyHeight();
  useLayoutEffect(() => {
    if (!setRealtimeOrder) return;
    const opened = new Set(expanded);
    setRealtimeOrder(tableView !== 'runtime' ? [] : tab === 'points'
      ? single.loaded.map(point => point.tag)
      : groups.loaded.flatMap(block => opened.has(pointKey(block.block_di)) ? visibleBlockItems(block).map(item => item.tag) : []));
  }, [expanded, groups.loaded, setRealtimeOrder, single.loaded, tab, tableView, visibleBlockItems]);

  const pointAction = useCompleteAction(runComplete, (action: 'edit' | 'copy' | 'delete', tag: string) => {
    const index = points.findIndex(point => point.tag === tag);
    if (index >= 0) ({ edit: onEditPoint, copy: onCopyPoint, delete: onDeletePoint })[action](index);
  });
  const blockAction = useCompleteAction(runComplete, (action: 'edit' | 'delete', di: string) => {
    const index = blocks.findIndex(block => block.block_di === di);
    if (index >= 0) (action === 'edit' ? onEditBlock : onDeleteBlock)(index);
  });
  const createPoint = useCompleteAction(runComplete, onAddPoint);
  const createBlock = useCompleteAction(runComplete, onAddBlock);
  const clearPoints = useCompleteAction(runComplete, onDeleteAllPoints);

  const clearFilters = (): void => {
    setTagSearch('');
    setDiSearch('');
    setDataTypeFilter(undefined);
    setAccessFilter(undefined);
  };

  const renderTag = (value: string) => tableView === 'runtime'
    ? <span key={value} ref={observeTag} data-realtime-tag={value}><Text strong>{value}</Text></span>
    : <Text strong>{value}</Text>;
  const renderRealtimeValue = (tag: string) => <RealtimeCell cells={realtimeCells} tag={tag} field="value" />;
  const renderRealtimeTimestamp = (tag: string) => <RealtimeCell cells={realtimeCells} tag={tag} field="timestamp" />;
  const renderRealtimeQuality = (tag: string) => <RealtimeCell cells={realtimeCells} tag={tag} field="quality" />;

  const pointColumns: ColumnsType<Dlt645Point> = (() => {
    const tagColumn = {
      title: '标签',
      dataIndex: 'tag',
      key: 'tag',
      width: compact ? 120 : 140,
      fixed: leading,
      render: renderTag,
    };
    const diColumn = { title: 'DI', dataIndex: 'di', key: 'di', width: 120, fixed: secondary };
    const dataLengthColumn = { title: '数据长度', dataIndex: 'data_len', key: 'data_len', width: 80, align: 'right' as const };
    const bitPositionColumn = {
      title: '遥信解析',
      key: 'bit_position',
      width: 175,
      render: (_value: unknown, record: Dlt645Point) => describeDlt645Bool(record) ?? '-',
    };
    const dataTypeColumn = {
      title: '数据类型',
      dataIndex: 'data_type',
      key: 'data_type',
      width: 100,
      render: (value: number) => DATA_TYPE_LABELS[value] ?? '未指定',
    };
    const accessColumn = {
      title: '读写属性',
      dataIndex: 'access',
      key: 'access',
      width: 80,
      render: (value: number) => ACCESS_MODE_LABELS[value] ?? '未指定',
    };
    const scaleColumn = {
      title: '缩放系数',
      dataIndex: 'scale_decimal',
      key: 'scale',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: Dlt645Point) =>
        formatDecimalDisplay(resolveDlt645EngineeringDecimalText(record, 'scale')),
    };
    const offsetColumn = {
      title: '偏移量',
      dataIndex: 'offset_decimal',
      key: 'offset',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: Dlt645Point) =>
        formatDecimalDisplay(resolveDlt645EngineeringDecimalText(record, 'offset')),
    };
    const deadbandColumn = {
      title: '死区',
      dataIndex: 'deadband_decimal',
      key: 'deadband',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: Dlt645Point) =>
        formatDecimalDisplay(resolveDlt645EngineeringDecimalText(record, 'deadband')),
    };
    const realtimeValueColumn = {
      title: '实时值',
      key: 'realtime_value',
      align: 'right' as const,
      width: 160,
      render: (_value: unknown, record: Dlt645Point) => renderRealtimeValue(record.tag),
    };
    const realtimeTimestampColumn = {
      title: '时间',
      key: 'realtime_ts',
      width: 130,
      render: (_value: unknown, record: Dlt645Point) => renderRealtimeTimestamp(record.tag),
    };
    const realtimeQualityColumn = {
      title: '质量',
      key: 'realtime_quality',
      width: 100,
      render: (_value: unknown, record: Dlt645Point) => renderRealtimeQuality(record.tag),
    };
    const actionColumn = {
      title: '操作',
      key: 'action',
      width: 112,
      fixed: trailing,
      render: (_value: unknown, record: Dlt645Point) => {
        return (
          <Space size={4}>
            <Tooltip title="编辑点位">
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                aria-label={`编辑点位 ${record.tag}`}
                disabled={actionsDisabled}
                onClick={() => pointAction('edit', record.tag)}
              />
            </Tooltip>
            <Tooltip title="复制点位">
              <Button
                type="text"
                size="small"
                icon={<CopyOutlined />}
                aria-label={`复制点位 ${record.tag}`}
                disabled={actionsDisabled}
                onClick={() => pointAction('copy', record.tag)}
              />
            </Tooltip>
            <Popconfirm
              title="确认删除该点位？"
              okButtonProps={{ disabled: actionsDisabled }}
              onConfirm={() => pointAction('delete', record.tag)}
              disabled={actionsDisabled}
            >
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
      return [tagColumn, diColumn, dataTypeColumn, realtimeValueColumn, realtimeTimestampColumn, realtimeQualityColumn];
    }
    return [
      tagColumn,
      diColumn,
      dataLengthColumn,
      bitPositionColumn,
      dataTypeColumn,
      accessColumn,
      scaleColumn,
      offsetColumn,
      deadbandColumn,
      actionColumn,
    ];
  })();

  const blockItemColumns: ColumnsType<Dlt645BlockItem> = (() => {
    const tagColumn = {
      title: '标签',
      dataIndex: 'tag',
      key: 'tag',
      width: compact ? 120 : 140,
      fixed: leading,
      render: renderTag,
    };
    const dataLengthColumn = { title: '数据长度', dataIndex: 'data_len', key: 'data_len', width: 80, align: 'right' as const };
    const bitPositionColumn = {
      title: '位解析',
      key: 'bit_position',
      width: 90,
      render: (_value: unknown, record: Dlt645BlockItem) => describeDlt645Bool(record) ?? '-',
    };
    const dataTypeColumn = {
      title: '数据类型',
      dataIndex: 'data_type',
      key: 'data_type',
      width: 100,
      render: (value: number) => DATA_TYPE_LABELS[value] ?? '未指定',
    };
    const accessColumn = {
      title: '读写属性',
      dataIndex: 'access',
      key: 'access',
      width: 80,
      render: (value: number) => ACCESS_MODE_LABELS[value] ?? '未指定',
    };
    const scaleColumn = {
      title: '缩放系数',
      dataIndex: 'scale_decimal',
      key: 'scale',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: Dlt645BlockItem) =>
        formatDecimalDisplay(resolveDlt645EngineeringDecimalText(record, 'scale')),
    };
    const offsetColumn = {
      title: '偏移量',
      dataIndex: 'offset_decimal',
      key: 'offset',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: Dlt645BlockItem) =>
        formatDecimalDisplay(resolveDlt645EngineeringDecimalText(record, 'offset')),
    };
    const deadbandColumn = {
      title: '死区',
      dataIndex: 'deadband_decimal',
      key: 'deadband',
      align: 'right' as const,
      width: 120,
      render: (_value: string, record: Dlt645BlockItem) =>
        formatDecimalDisplay(resolveDlt645EngineeringDecimalText(record, 'deadband')),
    };
    const realtimeValueColumn = {
      title: '实时值',
      key: 'realtime_value',
      align: 'right' as const,
      width: 160,
      render: (_value: unknown, record: Dlt645BlockItem) => renderRealtimeValue(record.tag),
    };
    const realtimeTimestampColumn = {
      title: '时间',
      key: 'realtime_ts',
      width: 130,
      render: (_value: unknown, record: Dlt645BlockItem) => renderRealtimeTimestamp(record.tag),
    };
    const realtimeQualityColumn = {
      title: '质量',
      key: 'realtime_quality',
      width: 100,
      render: (_value: unknown, record: Dlt645BlockItem) => renderRealtimeQuality(record.tag),
    };
    if (tableView === 'runtime') {
      return [tagColumn, dataTypeColumn, realtimeValueColumn, realtimeTimestampColumn, realtimeQualityColumn];
    }
    return [
      tagColumn,
      dataLengthColumn,
      bitPositionColumn,
      dataTypeColumn,
      accessColumn,
      scaleColumn,
      offsetColumn,
      deadbandColumn,
    ];
  })();

  const blockColumns: ColumnsType<Dlt645Block> = (() => {
    const blockDiColumn = {
      title: '块 DI',
      dataIndex: 'block_di',
      key: 'block_di',
      width: 120,
      fixed: leading,
      render: (value: string) => <Text strong>{value}</Text>,
    };
    const dataLengthColumn = { title: '块数据长度', dataIndex: 'block_data_len', key: 'block_data_len', width: 100, align: 'right' as const };
    const itemsCountColumn = {
      title: '子项数量',
      key: 'items_count',
      align: 'right' as const,
      width: 80,
      render: (_value: unknown, record: Dlt645Block) => record.items.length,
    };
    const actionColumn = {
      title: '操作',
      key: 'action',
      width: 80,
      fixed: trailing,
      render: (_value: unknown, record: Dlt645Block) => {
        return (
          <Space size={4}>
            <Tooltip title="编辑数据块">
              <Button
                type="text"
                size="small"
                icon={<EditOutlined />}
                aria-label={`编辑数据块 ${record.block_di}`}
                disabled={actionsDisabled}
                onClick={() => blockAction('edit', record.block_di)}
              />
            </Tooltip>
            <Popconfirm
              title="确认删除该数据块？"
              okButtonProps={{ disabled: actionsDisabled }}
              onConfirm={() => blockAction('delete', record.block_di)}
              disabled={actionsDisabled}
            >
              <Tooltip title="删除数据块">
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  aria-label={`删除数据块 ${record.block_di}`}
                  disabled={actionsDisabled}
                />
              </Tooltip>
            </Popconfirm>
          </Space>
        );
      },
    };
    return tableView === 'runtime'
      ? [blockDiColumn, dataLengthColumn, itemsCountColumn]
      : [blockDiColumn, dataLengthColumn, itemsCountColumn, actionColumn];
  })();

  const singleColumns = useWindowColumns(pointColumns, single.binding);
  const groupColumns = useWindowColumns(blockColumns, groups.binding);
  const expandedBlockRow = (record: Dlt645Block): React.ReactNode => (
    <Table<Dlt645BlockItem>
      rowKey={(item, index) => `${item.tag}-${index ?? 0}`}
      virtual={record.items.length > 24}
      columns={blockItemColumns}
      dataSource={visibleBlockItems(record)}
      pagination={false}
      size="small"
      scroll={{ x: pointTableWidth(blockItemColumns), y: record.items.length > 24 ? 260 : undefined }}
      locale={{ emptyText: hasFilters ? '没有符合当前筛选条件的子项' : '暂无子项' }}
    />
  );

  const pointEmptyText = selectedConn && !readConfirmed ? '点表待确认' : selectedConn ? (
    pointCount > 0 ? (
      <Space direction="vertical" size={4}>
        <Text type="secondary">没有符合当前筛选条件的点位</Text>
        {hasFilters ? <Button type="link" size="small" onClick={clearFilters}>清除筛选</Button> : null}
      </Space>
    ) : (
      <Space direction="vertical" size={6}>
        <Text type="secondary">暂无点位</Text>
        <Button type="primary" size="small" icon={<PlusOutlined />} disabled={actionsDisabled} onClick={createPoint}>
          添加第一个点位
        </Button>
      </Space>
    )
  ) : <Text type="secondary">请先选择连接</Text>;

  const blockEmptyText = selectedConn && !readConfirmed ? '点表待确认' : selectedConn ? (
    blockCount > 0 ? (
      <Space direction="vertical" size={4}>
        <Text type="secondary">没有符合当前筛选条件的数据块</Text>
        {hasFilters ? <Button type="link" size="small" onClick={clearFilters}>清除筛选</Button> : null}
      </Space>
    ) : (
      <Space direction="vertical" size={6}>
        <Text type="secondary">暂无数据块</Text>
        <Button type="primary" size="small" icon={<PlusOutlined />} disabled={actionsDisabled} onClick={createBlock}>
          添加第一个数据块
        </Button>
      </Space>
    )
  ) : <Text type="secondary">请先选择连接</Text>;

  const pointScrollX = pointTableWidth(pointColumns);
  const blockScrollX = pointTableWidth(blockColumns, 48);
  const dataTypeOptions = Object.entries(DATA_TYPE_LABELS).map(([value, label]) => ({ value: Number(value), label }));
  const accessOptions = Object.entries(ACCESS_MODE_LABELS).map(([value, label]) => ({ value: Number(value), label }));
  const tabItems = [
    {
      key: 'points',
      label: `单点配置 (${pointCount})`,
      children: (
        <div className="protocol-tabs-pane">
          <div key={single.key} ref={measurePointBody} className="protocol-table-scroll protocol-table-fill">
            <Table<Dlt645Point>
              virtual={!single.binding} ref={single.binding?.attach ?? single.restoreScroll} onRow={single.binding?.onRow}
              rowKey={record => pointRowKey(record, row => row.tag)}
              columns={singleColumns}
              dataSource={single.rows}
              loading={pointsLoading && !single.rows.length}
              pagination={false}
              size="small"
              scroll={{ x: pointScrollX, y: pointBodyHeight }}
              locale={{ emptyText: pointEmptyText }}
            />
          </div>
        </div>
      ),
    },
    {
      key: 'blocks',
      label: `数据块配置 (${blockCount})`,
      children: (
        <div className="protocol-tabs-pane">
          <div key={groups.key} ref={measureBlockBody} className="protocol-table-scroll protocol-table-fill">
            <Table<Dlt645Block>
              virtual={!groups.binding} ref={groups.binding?.attach ?? groups.restoreScroll} onRow={groups.binding?.onRow}
              rowKey={record => pointRowKey(record, row => row.block_di)}
              columns={groupColumns}
              dataSource={groups.rows}
              loading={pointsLoading && !groups.rows.length}
              pagination={false}
              size="small"
              scroll={{ x: blockScrollX, y: blockBodyHeight }}
              expandable={{
                expandedRowRender: expandedBlockRow, columnWidth: 48,
                rowExpandable: record => !isEmptyRow(record), expandedRowKeys: expanded,
                onExpandedRowsChange: setExpanded,
              }}
              locale={{ emptyText: blockEmptyText }}
            />
          </div>
        </div>
      ),
    },
  ];

  return (
    <Card
      title={(
        <Space size={8} wrap>
          <span>点表配置 (Tag -&gt; DI)</span>
          {selectedConn ? (
            <Text type="secondary">
              {selectedConn} · {tab === 'points'
                ? '显示 ' + single.count + '/' + pointCount + ' 个点位'
                : '显示 ' + groups.count + '/' + blockCount + ' 个数据块'}
            </Text>
          ) : null}
        </Space>
      )}
      size="small"
      bordered
      className="protocol-point-card dsp-action-region"
      extra={(
        <div className="dlt645-point-toolbar" role="toolbar" aria-label="点表工具栏">
          <div className="dlt645-point-toolbar-main">
            <Space className="dlt645-point-toolbar__group dlt645-point-toolbar__view" size={8} wrap>
              <Segmented<PointTableView>
                size="small"
                value={tableView}
                options={[{ label: '配置视图', value: 'config' }, { label: '运行视图', value: 'runtime' }]}
                onChange={setTableView}
              />
            </Space>
            <Space className="dlt645-point-toolbar__group dlt645-point-toolbar__filter" size={8} wrap>
              <Button
                type={filterExpanded || hasFilters ? 'default' : 'text'}
                size="small"
                icon={<FilterOutlined />}
                aria-expanded={filterExpanded}
                aria-controls="dlt645-point-filters"
                onClick={() => setFilterExpanded((expanded) => !expanded)}
              >
                筛选{filterCount > 0 ? ` (${filterCount})` : ''}
              </Button>
            </Space>
          </div>
          <Space
            className="dlt645-point-secondary-actions dlt645-point-toolbar__group dlt645-point-toolbar__bulk-actions"
            size={8}
            wrap
          >
            <Popconfirm
              title="确认删除全部点位？"
              description={`当前连接的 ${pointCount} 个点位将被清空，数据块配置会保留`}
              okButtonProps={{ disabled: !selectedConn || pointCount === 0 || actionsDisabled }}
              onConfirm={clearPoints}
              disabled={!selectedConn || pointCount === 0 || actionsDisabled}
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
          </Space>
          <Space className="dlt645-point-primary-actions dlt645-point-toolbar__group" size={8} wrap>
            <ResponsiveActions breakpoint={880}>
              <Button size="small" icon={<PlusOutlined />} onClick={createBlock} disabled={!selectedConn || actionsDisabled}>
                添加数据块
              </Button>
              {onApplyTemplate && tableView === 'config' && (
                <Button size="small" icon={<FolderOpenOutlined />} onClick={onApplyTemplate} disabled={actionsDisabled}>
                  应用模板
                </Button>
              )}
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
        </div>
      )}
    >
      {filterExpanded ? (
        <div
          className="protocol-point-filter-panel dlt645-point-filter-panel"
          id="dlt645-point-filters"
        >
          <Input
            allowClear
            size="small"
            prefix={<SearchOutlined />}
            placeholder="搜索 Tag"
            value={tagSearch}
            disabled={!selectedConn || (pointCount === 0 && blockCount === 0)}
            onChange={(event) => setTagSearch(event.target.value)}
            style={{ width: 150 }}
          />
          <Input
            allowClear
            size="small"
            prefix={<SearchOutlined />}
            placeholder="搜索 DI"
            value={diSearch}
            disabled={!selectedConn || (pointCount === 0 && blockCount === 0)}
            onChange={(event) => setDiSearch(event.target.value)}
            style={{ width: 150 }}
          />
          <Select<number>
            allowClear
            size="small"
            placeholder="全部数据类型"
            value={dataTypeFilter}
            options={dataTypeOptions}
            onChange={setDataTypeFilter}
            disabled={!selectedConn || (pointCount === 0 && blockCount === 0)}
            style={{ width: 130 }}
          />
          <Select<number>
            allowClear
            size="small"
            placeholder="全部读写属性"
            value={accessFilter}
            options={accessOptions}
            onChange={setAccessFilter}
            disabled={!selectedConn || (pointCount === 0 && blockCount === 0)}
            style={{ width: 130 }}
          />
          <Button type="text" size="small" icon={<ClearOutlined />} disabled={!hasFilters} onClick={clearFilters}>
            清除筛选
          </Button>
        </div>
      ) : null}
      <RemoteReadState compact label="点表分页" loading={activePage.loading} error={activePage.error} onRetry={reloadPage} />
      <div className="dlt645-point-tabs" ref={measure}>
        <Tabs className="app-view-tabs" activeKey={tab} onChange={setTab} destroyOnHidden items={tabItems} size="small" />
      </div>
    </Card>
  );
};

export default PointTable;
