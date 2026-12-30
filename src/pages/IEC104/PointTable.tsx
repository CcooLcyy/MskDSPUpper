import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, ThHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';
import { Checkbox, Table } from 'antd';
import type { ColumnsType, TableRowSelection } from 'antd/es/table/interface';
import type { PointWindowBinding } from '../../components/protocol/point-window';
import type { Iec104Point } from '../../adapters/types';
import {
  MAX_POINT_COLUMN_WIDTH, parsePointColumnWidths, pointColumnLayout, pointColumnWidth, pointWidthFromKey,
  type PointColumnWidths,
} from './point-column-width.ts';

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
  routeEditing?: boolean;
  emptyText: ReactNode;
  onSort?: (order: 'ascend' | 'descend' | undefined) => void;
  rowKey?: (point: Iec104Point) => string | number;
  isPlaceholder?: (point: Iec104Point) => boolean;
  selectAll?: () => void;
  selectRows?: (target: string, checked: boolean, anchor?: string) => void;
}

const pointRowKey = (point: Iec104Point) => point.tag;
const SELECTION_COLUMN_WIDTH = 48;
const WIDTH_KEY = 'mskdsp.layout.iec104.columns';

function loadWidths(): PointColumnWidths {
  try {
    return parsePointColumnWidths(window.localStorage.getItem(WIDTH_KEY));
  } catch {
    return {};
  }
}

interface ColumnGrip {
  label: string;
  width: number;
  min: number;
  resize: (next?: number) => void;
}

function WidthHandle({ label, width, min, resize }: ColumnGrip) {
  const guide = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{
    table: HTMLElement; pointerId: number; start: number; edge: number; initial: number;
  } | null>(null);

  return <>
    <span className="iec104-column-handle" role="separator" aria-orientation="vertical"
      tabIndex={0} aria-label={'调整 ' + label + ' 列宽'}
      aria-valuenow={width} aria-valuemin={min} aria-valuemax={MAX_POINT_COLUMN_WIDTH}
      title="拖动或按左右键调整列宽，双击或按回车恢复默认"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        const table = event.currentTarget.closest<HTMLElement>('.iec104-point-table');
        const cell = event.currentTarget.closest('th');
        if (!table || !cell) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        const rect = cell.getBoundingClientRect();
        setDrag({
          table, pointerId: event.pointerId, start: event.clientX,
          edge: rect.right - table.getBoundingClientRect().left, initial: Math.round(rect.width),
        });
      }}
      onPointerMove={event => {
        if (!drag || event.pointerId !== drag.pointerId || !guide.current) return;
        // 拖动期间仅移动指示线，松开时才让虚拟表和分页表重新测量。
        const next = pointColumnWidth(drag.initial + event.clientX - drag.start, min);
        guide.current.style.transform = 'translateX(' + (next - drag.initial) + 'px)';
      }}
      onPointerUp={event => {
        if (!drag || event.pointerId !== drag.pointerId) return;
        setDrag(null);
        const next = pointColumnWidth(drag.initial + event.clientX - drag.start, min);
        if (next !== drag.initial) resize(next);
      }}
      onPointerCancel={() => setDrag(null)}
      onLostPointerCapture={() => setDrag(null)}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => {
        event.stopPropagation();
        resize();
      }}
      onKeyDown={event => {
        // 手柄和 IOA 排序共用表头，不能让手柄的回车触发排序。
        if (event.key === 'Escape' && drag) {
          setDrag(null);
          return;
        }
        const next = pointWidthFromKey(event.key, width, min, event.shiftKey);
        if (next === undefined && event.key !== 'Enter') return;
        event.preventDefault();
        event.stopPropagation();
        resize(next);
      }}
    />
    {drag && createPortal(
      <div ref={guide} className="iec104-column-guide" aria-hidden="true" style={{ left: drag.edge }} />,
      drag.table,
    )}
  </>;
}

function PointHeaderCell({ children, grip, ...props }: ThHTMLAttributes<HTMLTableCellElement> & { grip?: ColumnGrip }) {
  return <th {...props}>{children}{grip && <WidthHandle {...grip} />}</th>;
}

const components = { header: { cell: PointHeaderCell } };

function Iec104PointTable({
  columns, points, binding, restoreScroll, selectedTags, selectionEnabled, onSelectionChange,
  loading, runtime, routeEditing, emptyText, onSort, rowKey, isPlaceholder, selectAll, selectRows,
}: Iec104PointTableProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [bodyHeight, setBodyHeight] = useState(180);
  const [available, setAvailable] = useState(0);
  const [widths, setWidths] = useState(loadWidths);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const header = container.querySelector<HTMLElement>('.ant-table-header');
    const measure = () => {
      // 面板隐藏时高度可能暂时为零，此时保留上一次可用的视口高度。
      if (container.clientHeight <= 0) return;
      if (container.clientWidth > 0) setAvailable(container.clientWidth);
      setBodyHeight(Math.max(80, Math.floor(container.clientHeight - (header?.offsetHeight ?? 40))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    if (header) observer.observe(header);
    return () => observer.disconnect();
  }, []);

  const changeWidth = useCallback((key: string, width?: number) => {
    const next = { ...widths };
    if (width === undefined) delete next[key];
    else next[key] = width;
    setWidths(next);
    try {
      window.localStorage.setItem(WIDTH_KEY, JSON.stringify(next));
    } catch {
      // 存储不可用时仍允许在当前点表内调整。
    }
  }, [widths]);
  const view = runtime ? 'runtime' : routeEditing ? 'editor' : 'config';
  const { items, scrollX } = useMemo(() => pointColumnLayout(
    columns, widths, view, selectionEnabled ? SELECTION_COLUMN_WIDTH : 0, available,
  ), [columns, widths, view, selectionEnabled, available]);
  const sizedColumns = useMemo(() => columns.map<ColumnsType<Iec104Point>[number]>((column, index) => {
    const { preference, min, width, fixed } = items[index];
    const sized = { ...column, width, fixed };
    if (!preference) return sized;
    const grip: ColumnGrip = {
      label: typeof column.title === 'string' ? column.title : String(column.key),
      width, min, resize: next => changeWidth(preference, next),
    };
    const onHeaderCell: typeof column.onHeaderCell = (current, position) => ({
      ...column.onHeaderCell?.(current, position), grip,
    });
    return { ...sized, onHeaderCell };
  }), [columns, items, changeWidth]);

  const anchor = useRef<string | undefined>(undefined);
  const selectionFixed = Boolean(sizedColumns[0]?.fixed);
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
  const scroll = useMemo(() => ({ x: scrollX, y: bodyHeight }), [bodyHeight, scrollX]);
  const locale = useMemo(() => ({ emptyText }), [emptyText]);

  return (
    <div ref={containerRef} className="protocol-table-scroll iec104-point-table" style={{ overflow: 'hidden' }}>
      <Table<Iec104Point>
        virtual={!binding} ref={binding?.attach ?? restoreScroll} onRow={binding?.onRow}
        rowKey={rowKey ?? pointRowKey}
        onChange={(_pagination, _filters, sorter) => onSort?.((Array.isArray(sorter) ? sorter[0] : sorter)?.order ?? undefined)}
        columns={sizedColumns}
        components={components}
        style={{ maxWidth: scrollX }}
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
