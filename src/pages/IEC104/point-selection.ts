/** 远程表的局部下标会随缓存换入换出变化。连选须在同一修订的完整筛选结果中按标签定位。 */
export function selectPointRange(
  sorted: readonly { tag: string }[], selected: string[], anchor: string, target: string, checked: boolean,
) {
  const start = sorted.findIndex(point => point.tag === anchor);
  const end = sorted.findIndex(point => point.tag === target);
  if (start < 0 || end < 0) return selected;
  const next = new Set(selected);
  for (let index = Math.min(start, end); index <= Math.max(start, end); index++) {
    const { tag } = sorted[index];
    if (checked) next.add(tag);
    else next.delete(tag);
  }
  return [...next];
}
