// 与 resizable-split.css 中的可拖动分隔线厚度一致。
const DIVIDER_SIZE = 10;
const MIN_CONTENT_WIDTH = 360;
const MIN_CONTENT_HEIGHT = 240;

export const clampSplitSize = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

interface SplitSizeOptions {
  extent: number;
  preferredSize: number;
  minSize: number;
  maxSize: number;
  vertical: boolean;
}

// extent 为零表示尚未取得可见尺寸，不能据此缩小首栏或覆盖偏好。
export function resolveSplitLayout({ extent, preferredSize, minSize, maxSize, vertical }: SplitSizeOptions) {
  const reserve = vertical ? MIN_CONTENT_HEIGHT : MIN_CONTENT_WIDTH;
  const available = extent > 0 ? extent - DIVIDER_SIZE - reserve : maxSize;
  const limit = clampSplitSize(available, minSize, maxSize);
  return {
    stacked: !vertical && available < minSize,
    size: clampSplitSize(preferredSize, minSize, limit),
    limit,
  };
}
