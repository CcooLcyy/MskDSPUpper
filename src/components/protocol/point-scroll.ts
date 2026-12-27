import type { TableRef } from 'antd/es/table';
import { locatePointRow, pointRowOffset, type PointRowSpan } from './point-page.ts';

export const estimatedPointHeight = 44;

/**
 * 页内使用原生表体滚动。只有内容或容器大小变化时才重新量行高。
 * 滚动事件按已有几何信息计算首尾行，不调用 React 的状态更新，也不读取各单元格布局。
 */
export function createPointScroll(show: (first: number, last: number) => void) {
  let body: HTMLElement | null = null;
  let spans: PointRowSpan[] = [];
  let observer: ResizeObserver | undefined;
  let anchor = { index: 0, within: 0 };
  let viewport = 0;
  let atEnd = false;
  let lastTop = 0;

  const report = () => {
    if (!body || !viewport || !spans.length) return;
    const top = Math.max(0, body.scrollTop);
    lastTop = top;
    const last = spans[spans.length - 1];
    const height = last.y + last.height;
    atEnd = height > viewport + 1 && top + viewport >= height - 1;
    anchor = locatePointRow(spans, top);
    show(anchor.index, locatePointRow(spans, top + viewport - 1).index);
  };

  const measure = () => {
    if (!body || !body.clientHeight) return;
    const rows = body.querySelectorAll<HTMLElement>('tr[data-point-first]');
    if (!rows.length) return;
    // 滚动事件可能还在排队。先记录用户最新位置，再用新行高校正它。
    if (spans.length && Math.abs(body.scrollTop - lastTop) > 1 && !atEnd) {
      anchor = locatePointRow(spans, Math.max(0, body.scrollTop));
    }
    const start = body.getBoundingClientRect().top - body.scrollTop;
    const next = Array.from(rows, row => {
      const rect = row.getBoundingClientRect();
      return { first: Number(row.dataset.pointFirst), count: Number(row.dataset.pointCount),
        y: rect.top - start, height: rect.height };
    });
    for (let i = 0; i < next.length - 1; i++) next[i].height = next[i + 1].y - next[i].y;
    const last = next[next.length - 1];
    const table = body.querySelector('table');
    if (table) last.height = Math.max(last.height, table.getBoundingClientRect().bottom - start - last.y);
    if (next.some(row => row.height < 1)) return;
    viewport = body.clientHeight;
    const corrected = atEnd ? Math.max(0, body.scrollHeight - viewport)
      : spans.length ? pointRowOffset(next, anchor) : undefined;
    spans = next;
    if (corrected !== undefined && Math.abs(corrected - body.scrollTop) > 0.5) body.scrollTop = corrected;
    report();
  };
  const attach = (ref: TableRef | null) => {
    const node = ref?.nativeElement.querySelector<HTMLElement>('.ant-table-body') ?? null;
    if (node === body) return;
    observer?.disconnect();
    body?.removeEventListener('scroll', report);
    body = node;
    if (!node) return;
    node.addEventListener('scroll', report, { passive: true });
    observer = new ResizeObserver(measure);
    observer.observe(node);
    const table = node.querySelector('table');
    if (table) observer.observe(table);
    measure();
  };
  return { attach, measure, position: () => anchor };
}
