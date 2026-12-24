import { useCallback, useState } from 'react';
import { observeWidthBreakpoints } from '../layout/observe-size';

// 拖动分栏时只在跨越布局断点后重排，隐藏的页签不改变上一次的布局。
const breakpoints = { full: 880, secondary: 640, trailing: 464, leading: 320 };

export function useProtocolLayout() {
  const [available, setAvailable] = useState(breakpoints.full);
  const measure = useCallback((element: HTMLElement | null) => {
    if (!element) return;
    return observeWidthBreakpoints(element, Object.values(breakpoints), setAvailable);
  }, []);

  // 两侧同时固定时，至少给中间的数值列留出约 160px。更窄时允许分段横向浏览。
  return {
    measure,
    compact: available < breakpoints.full,
    leading: available >= breakpoints.leading ? 'left' as const : undefined,
    secondary: available >= breakpoints.secondary ? 'left' as const : undefined,
    trailing: available >= breakpoints.trailing ? 'right' as const : undefined,
    detailColumns: available >= breakpoints.secondary ? 3 : available >= breakpoints.trailing ? 2 : 1,
  };
}

export function pointTableWidth(columns: readonly { width?: number | string }[], extra = 0) {
  return columns.reduce((total, column) => total + (typeof column.width === 'number' ? column.width : 0), extra);
}
