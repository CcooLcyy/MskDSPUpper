import React, { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { observeContentSize } from './observe-size';
import { clampSplitSize, resolveSplitLayout } from './split-size';
import './resizable-split.css';

interface ResizableSplitProps {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  orientation?: 'horizontal' | 'vertical';
  defaultSize: number;
  minSize: number;
  maxSize: number;
  storageKey?: string;
  collapsible?: boolean;
}

const readStoredSize = (storageKey: string | undefined, defaultSize: number, minSize: number, maxSize: number): number => {
  if (!storageKey || typeof window === 'undefined') {
    return clampSplitSize(defaultSize, minSize, maxSize);
  }

  try {
    const stored = Number(window.localStorage.getItem(storageKey) ?? defaultSize);
    return Number.isFinite(stored) ? clampSplitSize(stored, minSize, maxSize) : clampSplitSize(defaultSize, minSize, maxSize);
  } catch {
    return clampSplitSize(defaultSize, minSize, maxSize);
  }
};

const ResizableSplit: React.FC<ResizableSplitProps> = ({
  children,
  className,
  style,
  orientation = 'horizontal',
  defaultSize,
  minSize,
  maxSize,
  storageKey,
  collapsible = true,
}) => {
  const panes = useMemo(() => React.Children.toArray(children).slice(0, 2), [children]);
  const root = useRef<HTMLDivElement>(null);
  const directoryId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const [extent, setExtent] = useState(0);
  const [preference, setPreference] = useState(() => ({
    storageKey, size: readStoredSize(storageKey, defaultSize, minSize, maxSize),
  }));
  if (preference.storageKey !== storageKey) {
    setPreference({ storageKey, size: readStoredSize(storageKey, defaultSize, minSize, maxSize) });
  }
  const dragRef = useRef<{ startCoordinate: number; startSize: number } | null>(null);
  const isVertical = orientation === 'vertical';
  const canCollapse = collapsible && !isVertical;
  const hidden = canCollapse && collapsed;

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    return observeContentSize(element, (width, height) => {
      const available = isVertical ? height : width;
      if (available > 0) setExtent(Math.floor(available));
    });
  }, [isVertical]);

  // 仅限制当前显示宽度。窗口恢复时仍使用用户拖动的尺寸。
  const layout = resolveSplitLayout({ extent, preferredSize: preference.size, minSize, maxSize, vertical: isVertical });
  const { limit, size } = layout;
  const stacked = layout.stacked && !hidden;
  const updateSize = (nextSize: number, reset = false) => {
    // 已达临时上限时继续拖动或按方向键，不应丢掉宽窗中的偏好。重置始终恢复真实默认值。
    const next = clampSplitSize(nextSize, minSize, reset ? maxSize : limit);
    if (reset ? next === preference.size : next === size) return;
    setPreference({ storageKey, size: next });
    if (storageKey) {
      try {
        window.localStorage.setItem(storageKey, String(next));
      } catch {
        // 无持久化权限时仅保留当前会话尺寸。
      }
    }
  };

  const resizeFromPointer = useEffectEvent((event: PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || hidden || stacked) return;
    const coordinate = isVertical ? event.clientY : event.clientX;
    updateSize(drag.startSize + coordinate - drag.startCoordinate);
  });

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => resizeFromPointer(event);
    const handlePointerUp = () => {
      if (!dragRef.current) return;
      dragRef.current = null;
      document.body.classList.remove('resizable-split-dragging', 'resizable-split-dragging--vertical');
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      handlePointerUp();
    };
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }
    event.preventDefault();
    dragRef.current = { startCoordinate: isVertical ? event.clientY : event.clientX, startSize: size };
    document.body.classList.add('resizable-split-dragging');
    if (isVertical) {
      document.body.classList.add('resizable-split-dragging--vertical');
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    const decreaseKey = isVertical ? 'ArrowUp' : 'ArrowLeft';
    const increaseKey = isVertical ? 'ArrowDown' : 'ArrowRight';
    if (event.key === decreaseKey) {
      event.preventDefault();
      updateSize(size - step);
    } else if (event.key === increaseKey) {
      event.preventDefault();
      updateSize(size + step);
    } else if (event.key === 'Home') {
      event.preventDefault();
      updateSize(minSize);
    } else if (event.key === 'End') {
      event.preventDefault();
      updateSize(limit);
    }
  };

  const handleDoubleClick = () => {
    updateSize(defaultSize, true);
  };

  return (
    <div
      ref={root}
      className={[
        'resizable-split',
        isVertical && 'resizable-split--vertical',
        stacked && 'resizable-split--stacked',
        hidden && 'resizable-split--collapsed',
        className,
      ].filter(Boolean).join(' ')}
      style={style}
    >
      <div id={directoryId} className="resizable-split-pane resizable-split-pane--first" hidden={hidden}
        style={{ flexBasis: stacked ? undefined : size }}>
        {panes[0]}
      </div>
      <div className="resizable-split-divider">
        {!hidden && !stacked && <div
          className="resizable-split-grip"
          role="separator"
          aria-controls={directoryId}
          aria-label={isVertical ? '调整上方面板高度' : '调整左侧面板宽度'}
          aria-orientation={isVertical ? 'horizontal' : 'vertical'}
          aria-valuemin={minSize}
          aria-valuemax={limit}
          aria-valuenow={Math.round(size)}
          tabIndex={0}
          title={isVertical ? '拖动调整面板高度，双击恢复默认' : '拖动调整面板宽度，双击恢复默认'}
          onPointerDown={handlePointerDown}
          onDoubleClick={handleDoubleClick}
          onKeyDown={handleKeyDown}
        />}
        {canCollapse && <button
          type="button"
          className="resizable-split-toggle"
          aria-label={hidden ? '展开目录' : '收起目录'}
          title={hidden ? '展开目录' : '收起目录'}
          aria-controls={directoryId}
          aria-expanded={!hidden}
          onClick={() => setCollapsed(value => !value)}
        />}
      </div>
      <div className="resizable-split-pane resizable-split-pane--second">
        {panes[1]}
      </div>
    </div>
  );
};

export default ResizableSplit;
