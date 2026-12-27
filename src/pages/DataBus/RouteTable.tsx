import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CheckCircleOutlined } from '@ant-design/icons';
import { Button, Checkbox, Empty, Popconfirm, Table, Tag, Tooltip, Typography } from 'antd';
import type { CSSProperties } from 'react';
import type { ColumnsType, TableRowSelection } from 'antd/es/table/interface';
import type { DcRoute } from '../../adapters';
import './RouteTable.css';

const { Text } = Typography;
const SELECTION_COLUMN_WIDTH = 48;

interface RouteTableProps {
  routes: DcRoute[];
  windowRows?: { total: number; show: (first: number, last: number) => void; style: CSSProperties };
  onSelectAll?: (selected: boolean) => void;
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
    <Text strong title={endpointLabel(endpoint)}>{endpointLabel(endpoint)}</Text>
    <Text type="secondary" style={{ display: 'block', fontSize: 12 }}>conn_id {endpoint.conn_id ?? '-'}</Text>
  </div>
);

function RouteTable({ routes, windowRows, onSelectAll, readOnly = false, rowKey, selectedRowKeys, onSelectionChange, onDelete, onClearFilters }: RouteTableProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = useState(180);
  const show = windowRows?.show;
  const total = windowRows?.total;

  useLayoutEffect(() => {
    const body = containerRef.current?.querySelector<HTMLElement>('.ant-table-body');
    if (!body || !show) return;
    body.scrollTop = 0;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (body.clientHeight <= 0) return;
      show(Math.floor(body.scrollTop / 68), Math.ceil((body.scrollTop + body.clientHeight) / 68) - 1);
    };
    const scroll = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    const observer = new ResizeObserver(scroll);
    observer.observe(body);
    body.addEventListener('scroll', scroll, { passive: true });
    scroll();
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      body.removeEventListener('scroll', scroll);
    };
  }, [show]);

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
    preserveSelectedRowKeys: total !== undefined,
    columnTitle: total !== undefined ? <Checkbox aria-label="全选筛选结果" disabled={readOnly || !total}
      checked={total > 0 && selectedRowKeys.length === total}
      indeterminate={selectedRowKeys.length > 0 && selectedRowKeys.length !== total}
      onChange={event => onSelectAll?.(event.target.checked)} /> : undefined,
    getCheckboxProps: readOnly ? () => ({ disabled: true }) : undefined,
    selectedRowKeys,
    onChange: (keys) => onSelectionChange(keys.map(String)),
  }), [selectedRowKeys, onSelectionChange, readOnly, onSelectAll, total]);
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
    <div ref={containerRef} className={windowRows ? 'data-bus-route-table data-bus-paged-table' : 'data-bus-route-table'} style={windowRows?.style}>
      <Table<DcRoute>
        virtual={!windowRows}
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
