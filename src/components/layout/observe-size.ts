// 首帧与 ResizeObserver 都以内容区为准。隐藏页签的零尺寸不应覆盖上一次有效布局。
export function observeContentSize(element: HTMLElement, onSize: (width: number, height: number) => void) {
  const measure = () => {
    const css = getComputedStyle(element);
    const width = element.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
    const height = element.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
    if (width > 0) onSize(width, height);
  };
  measure();
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }
  const observer = new ResizeObserver(([entry]) => {
    if (entry && entry.contentRect.width > 0) onSize(entry.contentRect.width, entry.contentRect.height);
  });
  observer.observe(element);
  return () => observer.disconnect();
}

export function observeInlineSize(element: HTMLElement, onWidth: (width: number) => void) {
  let lastWidth = 0;
  return observeContentSize(element, width => {
    if (width === lastWidth) return;
    lastWidth = width;
    onWidth(width);
  });
}

// 表格只需要知道当前达到的最大断点，不必在拖动分隔条时逐像素重建列。
export function observeWidthBreakpoints(element: HTMLElement, breakpoints: readonly number[], onChange: (limit: number) => void) {
  let previous: number | undefined;
  return observeInlineSize(element, width => {
    const current = breakpoints.reduce((limit, value) => value <= width && value > limit ? value : limit, 0);
    if (current === previous) return;
    previous = current;
    onChange(current);
  });
}
