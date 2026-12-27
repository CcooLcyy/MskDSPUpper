import { useCallback, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import './DraftRows.css';

// 草稿本身保留完整顺序和配对关系，长列表仅挂载视口及上下缓冲内的输入框和拖动项。
export default function DraftRows<T>({ rows, height, count = 7, children }: {
  rows: readonly T[];
  height: number;
  count?: number;
  children: (row: T, index: number) => ReactNode;
}) {
  const [position, setPosition] = useState(0);
  const rowHeight = useRef(height);
  const measure = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const update = () => {
      rowHeight.current = parseFloat(getComputedStyle(element).getPropertyValue('--draft-effective')) || height;
      setPosition(Math.floor(element.scrollTop / rowHeight.current));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [height]);
  const first = Math.min(position, Math.max(0, rows.length - count));
  const from = Math.max(0, first - count);
  const end = Math.min(rows.length, first + count * 2);
  const unit = 'var(--draft-effective, var(--draft-row))';
  return <div className="dsp-draft-scroll" ref={measure}
    style={{ '--draft-row': height + 'px', maxHeight: `calc(${count} * ${unit})` } as CSSProperties}
    onScroll={event => {
      const next = Math.floor(event.currentTarget.scrollTop / rowHeight.current);
      if (Math.abs(next - first) >= Math.ceil(count / 2)) setPosition(next);
    }}>
    <div style={{ paddingTop: `calc(${from} * ${unit})`, paddingBottom: `calc(${rows.length - end} * ${unit})` }}>
      {rows.slice(from, end).map((row, index) => children(row, from + index))}
    </div>
  </div>;
}
