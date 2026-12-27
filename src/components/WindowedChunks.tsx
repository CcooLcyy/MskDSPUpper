import { useCallback, useMemo, useState, type ReactNode } from 'react';

type Toggle = (visible: boolean, height: number) => void;

function createObserver() {
  const handlers = new Map<Element, Toggle>();
  let observer: IntersectionObserver | undefined;
  return (node: HTMLElement, toggle: Toggle) => {
    if (typeof IntersectionObserver === 'undefined') return;
    if (!observer) {
      let root = node.parentElement;
      while (root && !/^(auto|scroll)$/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
      observer = new IntersectionObserver(entries => {
        for (const entry of entries) handlers.get(entry.target)?.(entry.isIntersecting, entry.boundingClientRect.height);
      }, { root, rootMargin: '640px 0px' });
    }
    handlers.set(node, toggle);
    observer.observe(node);
    return () => {
      handlers.delete(node);
      observer?.unobserve(node);
      if (!handlers.size) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  };
}

interface ChunkProps {
  observe: ReturnType<typeof createObserver>;
  first: boolean;
  pinned: boolean;
  estimate: number;
  columns?: number;
  render: () => ReactNode;
}

function Chunk({ observe, first, estimate, pinned, columns, render }: ChunkProps) {
  const [height, setHeight] = useState<number | null>(() =>
    first || typeof IntersectionObserver === 'undefined' ? null : estimate);
  const [focused, setFocused] = useState(false);
  const ref = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    return observe(node, (visible, measured) => {
      setHeight(previous => visible ? null : previous ?? (measured || estimate));
    });
  }, [observe, estimate]);
  const props = {
    ref,
    onFocusCapture: () => setFocused(true),
    onBlurCapture: () => setFocused(false),
  };
  const collapsed = height !== null && !focused && !pinned;
  if (columns) return <tbody {...props}>
    {collapsed ? <tr aria-hidden="true"><td colSpan={columns} style={{ height, padding: 0, border: 0 }} /></tr> : render()}
  </tbody>;
  return <div {...props} className="dsp-list-chunk" style={{ flexShrink: 0, height: collapsed ? height : undefined }}>{collapsed ? null : render()}</div>;
}

/** 只挂载视口附近的变高卡片。滚出后用实际高度占位，输入焦点与草稿保留在原位置。 */
export default function WindowedChunks<T>({ items, rowHeight, size = 12, columns, pinnedIndex = -1, children }: {
  items: readonly T[];
  rowHeight: number;
  size?: number;
  pinnedIndex?: number;
  columns?: number;
  children: (chunk: T[], offset: number) => ReactNode;
}) {
  const observe = useMemo(() => createObserver(), []);
  if (items.length <= size * 2) {
    const content = children(items.slice(), 0);
    return columns ? <tbody>{content}</tbody> : <>{content}</>;
  }
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => {
    const offset = index * size;
    const count = Math.min(items.length - offset, size);
    return <Chunk key={offset} first={index === 0} pinned={pinnedIndex >= offset && pinnedIndex < offset + count}
      estimate={rowHeight * count} columns={columns} observe={observe}
      render={() => children(items.slice(offset, offset + count), offset)} />;
  });
}
