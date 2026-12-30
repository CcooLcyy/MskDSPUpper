import type { ColumnsType } from 'antd/es/table/interface';
import type { Iec104Point } from '../../adapters/types';
import { clampSplitSize } from '../../components/layout/split-size.ts';

export const MAX_POINT_COLUMN_WIDTH = 1600;
export type PointColumnWidths = Record<string, number>;

export function parsePointColumnWidths(raw: string | null): PointColumnWidths {
  if (!raw) return {};
  try {
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return {};
    return Object.fromEntries(Object.entries(saved).filter(([key, value]) =>
      /^(config|runtime|editor):\w+$/.test(key) && typeof value === 'number'
      && Number.isSafeInteger(value) && value > 0 && value <= MAX_POINT_COLUMN_WIDTH));
  } catch {
    return {};
  }
}

export function pointColumnWidth(width: number, min: number) {
  return clampSplitSize(Math.round(width), min, MAX_POINT_COLUMN_WIDTH);
}

export function pointWidthFromKey(key: string, width: number, min: number, shift: boolean) {
  const step = shift ? 48 : 16;
  switch (key) {
    case 'ArrowLeft': return pointColumnWidth(width - step, min);
    case 'ArrowRight': return pointColumnWidth(width + step, min);
    case 'Home': return min;
    case 'End': return MAX_POINT_COLUMN_WIDTH;
  }
}

export function pointColumnLayout(
  columns: ColumnsType<Iec104Point>, widths: PointColumnWidths,
  mode: 'config' | 'editor' | 'runtime', selectionWidth: number, available: number,
) {
  // 路由草稿内的来源选择器和只读来源文本采用各自的尺寸，其他列沿用配置视图偏好。
  const items = columns.map(column => {
    const { key, fixed } = column;
    const base = typeof column.width === 'number' ? column.width : 120;
    const sourceEditor = mode === 'editor' && key === 'route_source';
    const view = mode === 'editor' && !sourceEditor ? 'config' : mode;
    const preference = key != null && key !== 'action' ? view + ':' + String(key) : undefined;
    const min = sourceEditor ? 220 : key === 'ioa' || key === 'route_source' ? 128 : Math.min(88, base);
    const saved = preference ? widths[preference] : undefined;
    return { fixed, preference, min, width: pointColumnWidth(saved ?? base, min), flexible: !fixed && !!preference && !saved };
  });
  // 虚拟表在列宽总和不足时会按比例放大所有列。仅把余量分给未手动调整的数据列。
  let scrollX = items.reduce((sum, item) => sum + item.width, selectionWidth);
  const flexible = items.filter(item => item.flexible);
  if (scrollX < available) {
    flexible.forEach((item, index) => {
      const extra = Math.floor((available - scrollX) / (flexible.length - index));
      const next = pointColumnWidth(item.width + extra, item.min);
      scrollX += next - item.width;
      item.width = next;
    });
  }
  // 与协议页相同，给中间滚动区至少留 160px。只临时解除固定，不覆盖保存的尺寸。
  const first = items[0];
  const last = items.at(-1);
  if (available > 0 && first && last) {
    const leading = selectionWidth + first.width;
    if (first.fixed && leading + 160 > available) first.fixed = undefined;
    if (last.fixed && (first.fixed ? leading : 0) + last.width + 160 > available) last.fixed = undefined;
  }
  return { items, scrollX };
}
