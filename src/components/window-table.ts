import { useCallback, useMemo } from 'react';
import type { CSSProperties } from 'react';

type ShowRows = (first: number, last: number) => void;

/** 只在窗口内容变化时重排已加载行。滚动条长度来自设备总数，不生成整表占位对象。 */
export function useWindowRows<T>(page: { items: ReadonlyMap<number, T>; total: number; show: ShowRows }) {
  const { items, total, show } = page;
  return useMemo(() => {
    // 跳转时旧缓冲可能与新页之间隔着尚未返回的行。只摆放含最新页的连续段，避免把空位压缩错行。
    const entries = [...items];
    const newest = entries.at(-1)?.[0];
    const sorted = entries.sort(([a], [b]) => a - b);
    let left = Math.max(0, sorted.findIndex(([index]) => index === newest));
    let right = left;
    while (left > 0 && sorted[left - 1][0] === sorted[left][0] - 1) left--;
    while (right + 1 < sorted.length && sorted[right + 1][0] === sorted[right][0] + 1) right++;
    const pairs = sorted.slice(left, right + 1);
    const start = pairs[0]?.[0] ?? 0;
    const end = (pairs.at(-1)?.[0] ?? -1) + 1;
    const style = { '--dc-skip': start, '--dc-rest': Math.max(0, total - end) } as CSSProperties;
    return { rows: pairs.map(([, row]) => row), total, show, style };
  }, [items, show, total]);
}

/** 行高由当前容器的 CSS 断点决定。滚动时只报告位置，不对每个像素更新 React 状态。 */
export function useWindowScroll(show: ShowRows) {
  return useCallback((node: HTMLElement | null) => {
    if (!node) return;
    node.scrollTop = 0;
    let frame = 0;
    let height = 0;
    let header = 0;
    const update = () => {
      frame = 0;
      if (!height || node.clientHeight <= 0) return;
      const top = Math.max(0, node.scrollTop - header);
      show(Math.floor(top / height), Math.ceil((top + node.clientHeight) / height) - 1);
    };
    const scroll = () => { if (!frame) frame = window.requestAnimationFrame(update); };
    const resize = () => {
      height = parseFloat(getComputedStyle(node).getPropertyValue('--dc-height'));
      header = node.querySelector<HTMLElement>('.ant-table-thead')?.offsetHeight ?? 0;
      scroll();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    node.addEventListener('scroll', scroll, { passive: true });
    resize();
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      node.removeEventListener('scroll', scroll);
    };
  }, [show]);
}
