import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CheckCircleOutlined } from '@ant-design/icons';
import { Button, Empty, Popconfirm, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType, TableRowSelection } from 'antd/es/table/interface';
import type { DcRoute } from '../../adapters';
import './RouteTable.css';

const { Text } = Typography;
const SELECTION_COLUMN_WIDTH = 48;

interface RouteTableProps {
  routes: DcRoute[];
  readOnly?: boolean;
  rowKey: (route: DcRoute) => string;
  selectedRowKeys: string[];
  onSelectionChange: (keys: string[]) => void;
  onDelete: (route: DcRoute) => Promise<void>;
  onClearFilters: () => void;
}

const endpointLabel = (endpoint: DcRoute['src']): string =>
  `${endpoint.module_name}/${endpoint.conn_name} : ${endpoint.tag}`;

const renderEndpoint = (endpoint: DcRoute['src']) => (
  <div className="data-bus-route-endpoint">
    <Text strong>{endpointLabel(endpoint)}</Text>
    <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>conn_id {endpoint.conn_id ?? '-'}</Text>
  </div>
);

function RouteTable({ routes, readOnly = false, rowKey, selectedRowKeys, onSelectionChange, onDelete, onClearFilters }: RouteTableProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = useState(180);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const header = container.querySelector<HTMLElement>('.ant-table-header');
    const measure = () => {
      // 筛选栏换行和选中操作栏显隐都会改变表格可用高度。
      if (container.clientHeight <= 0) return;
      setBodyHeight(Math.max(80, container.clientHeight - (header?.offsetHeight ?? 48)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (header) observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const columns = useMemo<ColumnsType<DcRoute>>(() => [
    { title: '源端点', key: 'source', width: 300, render: (_, route) => renderEndpoint(route.src) },
    { title: '', key: 'direction', width: 54, align: 'center', render: () => <Text type="secondary" style={{ fontSize: 18 }}>→</Text> },
    { title: '目标端点', key: 'destination', width: 300, render: (_, route) => renderEndpoint(route.dst) },
    {
      title: '配置状态', key: 'status', width: 110,
      render: () => (
        <Tooltip title="路由配置已存在，实际数据请查看运行监视">
          <Tag color="blue" icon={<CheckCircleOutlined />}>已配置</Tag>
        </Tooltip>
      ),
    },
    {
      title: '操作', key: 'action', fixed: 'right', width: 74,
      render: (_, route) => (
        <Popconfirm
          title="确认删除该路由？" okText="删除" cancelText="取消"
          description={`${endpointLabel(route.src)} → ${endpointLabel(route.dst)}`}
          disabled={readOnly}
          onConfirm={() => { if (!readOnly) void onDelete(route); }}
        >
          <Button disabled={readOnly} danger type="text" size="small">删除</Button>
        </Popconfirm>
      ),
    },
  ], [onDelete, readOnly]);
  const rowSelection = useMemo<TableRowSelection<DcRoute>>(() => ({
    columnWidth: SELECTION_COLUMN_WIDTH,
    fixed: 'left',
    getCheckboxProps: readOnly ? () => ({ disabled: true }) : undefined,
    selectedRowKeys,
    onChange: (keys) => onSelectionChange(keys.map(String)),
  }), [selectedRowKeys, onSelectionChange, readOnly]);
  const scroll = useMemo(() => ({
    x: columns.reduce((total, column) => total + (typeof column.width === 'number' ? column.width : 0), SELECTION_COLUMN_WIDTH),
    y: bodyHeight,
  }), [columns, bodyHeight]);
  const locale = useMemo(() => ({
    emptyText: (
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合条件的路由">
        <Button onClick={onClearFilters}>清空筛选</Button>
      </Empty>
    ),
  }), [onClearFilters]);

  return (
    <div ref={containerRef} className="data-bus-route-table">
      <Table<DcRoute>
        virtual
        rowKey={rowKey}
        rowSelection={rowSelection}
        columns={columns}
        dataSource={routes}
        pagination={false}
        size="middle"
        scroll={scroll}
        locale={locale}
      />
    </div>
  );
}

export default memo(RouteTable);
