import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { HTMLAttributes } from 'react';
import type { ColumnsType, ColumnType, TableRef } from 'antd/es/table';
import type { PointPageQuery } from '../../adapters/types';
import { useWindowPages } from '../use-window-pages';
import { compactPointRows, initialPointQuery, locateLocalPoint, pendingKey, pointKey, type PointIdentity } from './point-page';
import { createPointScroll, estimatedPointHeight } from './point-scroll';
import type { PointPageReader } from './use-point-source';

const slot = Symbol('point-window');
type EmptyRow = { [slot]: { first: number; count: number } };

export interface PointWindowBinding<T> {
  attach: ReturnType<typeof createPointScroll>['attach'];
  onRow: (record: T, index?: number) => HTMLAttributes<HTMLElement>;
}

export function isEmptyRow(record: object): record is EmptyRow {
  return slot in record;
}

export function pointRowKey<T extends object>(record: T, key: (row: T) => string) {
  return isEmptyRow(record) ? pendingKey(record[slot].first) : pointKey(key(record));
}

type Query = Omit<PointPageQuery, 'offset' | 'limit'>;

export function usePointWindow<T extends PointIdentity>(
  reader: PointPageReader<T> | undefined, local: T[], query: Query, active = true,
) {
  const current = JSON.stringify(query);
  const [settled, setSettled] = useState(current);
  useEffect(() => {
    if (!reader || settled === current) return;
    const timer = window.setTimeout(() => setSettled(current), 160);
    return () => window.clearTimeout(timer);
  }, [current, reader, settled]);
  const read = useCallback((offset: number, limit: number) => {
    if (!reader) throw new Error('当前点表使用本地读取');
    return reader({ ...JSON.parse(settled) as Query, offset, limit });
  }, [reader, settled]);
  const page = useWindowPages({
    read, enabled: !!reader && active, initialSize: initialPointQuery.limit,
  });
  const scroll = useMemo(() => reader && active ? createPointScroll(page.show) : undefined,
    [reader, active, page.show]);
  const display = useMemo(() => {
    if (!scroll) return { rows: local, loaded: local, count: local.length, binding: undefined };
    const rows = compactPointRows(page.items, page.total, (first, count) =>
      ({ [slot]: { first, count } }) as unknown as T);
    const loaded: T[] = [];
    let index = 0;
    const positions = rows.map(row => {
      const first = index;
      const count = isEmptyRow(row) ? row[slot].count : 1;
      index += count;
      if (!isEmptyRow(row)) loaded.push(row);
      return { 'data-point-first': first, 'data-point-count': count };
    });
    const binding: PointWindowBinding<T> = {
      attach: scroll.attach,
      onRow(row, i = 0) {
        const attributes = positions[i];
        return isEmptyRow(row) ? {
          ...attributes, className: 'protocol-window-gap', 'aria-hidden': true,
          style: { height: row[slot].count * estimatedPointHeight },
        } : { ...attributes, className: 'protocol-window-row' };
      },
    };
    return { rows, loaded, count: page.total, binding };
  }, [local, page.items, page.total, scroll]);
  // 进入完整编辑时表体从原生切到虚拟模式。只从上一份已提交的同查询视图恢复一次。
  const prior = useRef<{ query: string; items: ReadonlyMap<number, T>; position: () => { index: number; within: number } } | null>(null);
  const restoreScroll = useCallback((ref: TableRef | null) => {
    const last = prior.current;
    if (!ref || reader || !active || last?.query !== current) return;
    const anchor = last.position();
    const index = locateLocalPoint(local, last.items.get(anchor.index));
    if (index < 0) return;
    const target = { index, align: 'top', offset: -anchor.within };
    ref.scrollTo(target);
  }, [active, reader, current, local]);
  useLayoutEffect(() => {
    scroll?.measure();
    prior.current = scroll ? { query: settled, items: page.items, position: scroll.position } : null;
  }, [scroll, display, settled, page.items]);
  return {
    ...display, restoreScroll, error: page.error,
    loading: !!reader && active && (page.loading || current !== settled),
    key: reader ? settled : 'local',
  };
}

export function useWindowColumns<T extends object>(
  columns: ColumnsType<T>, binding?: PointWindowBinding<T>,
): ColumnsType<T> {
  const paged = !!binding;
  return useMemo(() => {
    if (!paged) return columns;
    return columns.map((column): ColumnType<T> => {
      const { render, ...rest } = column as ColumnType<T>;
      return { ...rest, render: (value, record, index) =>
        isEmptyRow(record) ? null : render ? render(value, record, index) : value };
    });
  }, [columns, paged]);
}

/** 虚拟表必须使用数值高度，容器或表头尺寸变化时重算，不监听每次滚动。 */
export function usePointBodyHeight() {
  const [height, setHeight] = useState(220);
  const measure = useCallback((container: HTMLDivElement | null) => {
    if (!container) return;
    let header: HTMLElement | null = null;
    const resize = () => {
      const next = container.querySelector<HTMLElement>('.ant-table-header');
      if (header !== next) {
        if (header) observer.unobserve(header);
        header = next;
        if (header) observer.observe(header);
      }
      if (container.clientHeight > 0) {
        setHeight(Math.max(80, Math.floor(container.clientHeight - (header?.offsetHeight ?? 40))));
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    resize();
    return () => observer.disconnect();
  }, []);
  return { height, measure };
}
