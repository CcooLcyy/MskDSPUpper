import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Checkbox, Table } from 'antd';
import type { ColumnsType, TableRowSelection } from 'antd/es/table/interface';
import type { PointWindowBinding } from '../../components/protocol/point-window';
import type { Iec104Point } from '../../adapters/types';

export interface Iec104PointTableProps {
  columns: ColumnsType<Iec104Point>;
  points: Iec104Point[];
  binding?: PointWindowBinding<Iec104Point>;
  restoreScroll?: PointWindowBinding<Iec104Point>['attach'];
  selectedTags: string[];
  selectionEnabled: boolean;
  onSelectionChange: (tags: string[]) => void;
  loading: boolean;
  runtime: boolean;
  emptyText: ReactNode;
  onSort?: (order: 'ascend' | 'descend' | undefined) => void;
  rowKey?: (point: Iec104Point) => string | number;
  isPlaceholder?: (point: Iec104Point) => boolean;
  selectAll?: () => void;
  selectRows?: (target: string, checked: boolean, anchor?: string) => void;
}

const pointRowKey = (point: Iec104Point) => point.tag;
const SELECTION_COLUMN_WIDTH = 48;

function Iec104PointTable({
  columns, points, binding, restoreScroll, selectedTags, selectionEnabled, onSelectionChange,
  loading, runtime, emptyText, onSort, rowKey, isPlaceholder, selectAll, selectRows,
}: Iec104PointTableProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = useState(180);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const header = container.querySelector<HTMLElement>('.ant-table-header');
    const measure = () => {
      // 面板隐藏时高度可能暂时为零，此时保留上一次可用的视口高度。
      if (container.clientHeight <= 0) return;
      setBodyHeight(Math.max(80, Math.floor(container.clientHeight - (header?.offsetHeight ?? 40))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (header) observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const anchor = useRef<string | undefined>(undefined);
  const selectionFixed = Boolean(columns[0]?.fixed);
  const rowSelection = useMemo<TableRowSelection<Iec104Point> | undefined>(() => selectionEnabled ? {
    columnWidth: SELECTION_COLUMN_WIDTH,
    fixed: selectionFixed,
    selectedRowKeys: selectedTags,
    preserveSelectedRowKeys: true,
    ...(selectAll ? {
      columnTitle: <Checkbox aria-label="选择全部筛选结果" indeterminate={selectedTags.length > 0}
        disabled={!points.length} checked={false} onChange={selectAll} />,
      getCheckboxProps: (point: Iec104Point) => ({ disabled: isPlaceholder?.(point) }),
      renderCell: (checked: boolean, record: Iec104Point) => isPlaceholder?.(record) ? null : (
        <Checkbox checked={checked} aria-label={'勾选点位 ' + record.tag} onChange={event => {
          selectRows?.(record.tag, event.target.checked, event.nativeEvent.shiftKey ? anchor.current : undefined);
          anchor.current = record.tag;
        }} />
      ),
    } : {}),
    onChange: (keys) => onSelectionChange(keys.filter((key): key is string => typeof key === 'string')),
  } : undefined, [onSelectionChange, selectedTags, selectionEnabled, selectionFixed, selectAll, selectRows, points.length, isPlaceholder]);
  const scroll = useMemo(() => ({
    // 虚拟表格按列宽预留横向空间，避免窄窗口将选择列挤压到剩余宽度。
    x: Math.max(runtime ? 1100 : 1170, columns.reduce(
      (total, column) => total + (typeof column.width === 'number' ? column.width : 0),
      selectionEnabled ? SELECTION_COLUMN_WIDTH : 0,
    )),
    y: bodyHeight,
  }), [bodyHeight, columns, runtime, selectionEnabled]);
  const locale = useMemo(() => ({ emptyText }), [emptyText]);

  return (
    <div ref={containerRef} className="protocol-table-scroll" style={{ overflow: 'hidden' }}>
      <Table<Iec104Point>
        virtual={!binding} ref={binding?.attach ?? restoreScroll} onRow={binding?.onRow}
        rowKey={rowKey ?? pointRowKey}
        onChange={(_pagination, _filters, sorter) => onSort?.((Array.isArray(sorter) ? sorter[0] : sorter)?.order ?? undefined)}
        columns={columns}
        dataSource={points}
        rowSelection={rowSelection}
        loading={loading && !points.length}
        pagination={false}
        size="small"
        scroll={scroll}
        locale={locale}
      />
    </div>
  );
}

export default memo(Iec104PointTable);
