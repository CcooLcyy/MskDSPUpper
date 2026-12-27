import type { PointPageInfo, PointPageQuery } from '../../adapters/types';

export const initialPointQuery: PointPageQuery = { offset: 0, limit: 24 };

// 虚拟表的测高缓存会把数字键转换为字符串。业务标签和占位索引必须使用不同的命名空间。
export const pointKey = (tag: string) => 'row:' + tag;
export const pointTag = (key: string) => key.startsWith('row:') ? key.slice(4) : undefined;
export const pendingKey = (index: number) => 'pending:' + index;

export type PointIdentity = { tag: string } | { block_di: string };

export function locateLocalPoint<T extends PointIdentity>(rows: readonly T[], anchor?: T) {
  if (!anchor) return -1;
  return rows.findIndex(row => 'tag' in row
    ? 'tag' in anchor && row.tag === anchor.tag
    : 'block_di' in anchor && row.block_di === anchor.block_di);
}

// 按 Unicode 码点顺序比较，与设备端 UTF-8 字节顺序一致，包含扩展汉字。
export function comparePointTags(a: { tag: string }, b: { tag: string }) {
  let i = 0;
  while (i < a.tag.length && i < b.tag.length) {
    const left = a.tag.codePointAt(i)!;
    const right = b.tag.codePointAt(i)!;
    if (left !== right) return left - right;
    i += left > 0xffff ? 2 : 1;
  }
  return a.tag.length - b.tag.length;
}

export interface PointTableData<P, B = never> {
  conn_name: string;
  page?: PointPageInfo;
  points: P[];
  blocks?: B[];
}

/** 无 page 是旧设备或离线快照。已建立分页基线后不接受中途失去版本的结果。 */
export function checkPointTable<P, B>(
  table: PointTableData<P, B>, name: string, complete: boolean, revision?: string,
) {
  const { page } = table;
  if (table.conn_name !== name) throw new Error('下位机返回的点表连接不匹配');
  if (revision !== undefined && page?.revision !== revision) throw new Error('点表已变化，请重新读取后再操作');
  if (!page) return;
  if (!page.revision || ![page.total, page.point_count, page.block_count, page.unfiltered_total, page.offset]
    .every(n => Number.isSafeInteger(n) && n >= 0) || page.total > page.unfiltered_total) {
    throw new Error('点表分页信息不完整');
  }
  if (complete && (page.offset || page.total !== page.point_count || page.unfiltered_total !== page.point_count
    || table.points.length !== page.point_count
    || (table.blocks?.length ?? 0) !== page.block_count)) throw new Error('完整点表尚未读完，已取消编辑');
}

export function pointPageSlice<P, B>(table: PointTableData<P, B>, offset: number, blocks: boolean, limit?: number) {
  const { page } = table;
  if (!page) throw new Error('设备分页能力已变化，请重新读取');
  if (page.offset !== offset) throw new Error('点表分页偏移不匹配');
  const items = blocks ? table.blocks ?? [] : table.points;
  if (page.unfiltered_total !== (blocks ? page.block_count : page.point_count)
    || (limit !== undefined && items.length !== Math.max(0, Math.min(limit, page.total - offset)))) {
    throw new Error('点表分页数量与查询不匹配');
  }
  return {
    items,
    total: page.total,
    revision: page.revision,
    available: page.unfiltered_total,
  };
}

/** 不同筛选条件各有独立缓存，但共享同一条读取队列。旧查询不再进入远程通道。 */
export function latestPointPage<Q, T>(read: (query: Q) => Promise<T>) {
  let active: Promise<T> | undefined;
  let generation = 0;
  return async (query: Q) => {
    const id = ++generation;
    if (active) await active.catch(() => undefined);
    if (generation !== id) throw new Error('点表筛选已更新');
    const operation = read(query);
    active = operation;
    try {
      return await operation;
    } finally {
      if (active === operation) active = undefined;
    }
  };
}

/** 一段尚未读取的行只占一个表格记录。即使跳到最后一页，分配和排序也只随缓存大小变化。 */
export function compactPointRows<T, Gap>(items: ReadonlyMap<number, T>, total: number, gap: (first: number, count: number) => Gap) {
  const rows: (T | Gap)[] = [];
  let first = 0;
  for (const [index, row] of [...items].sort(([a], [b]) => a - b)) {
    if (index > first) rows.push(gap(first, index - first));
    rows.push(row);
    first = index + 1;
  }
  if (total > first) rows.push(gap(first, total - first));
  return rows;
}

export interface PointRowSpan {
  first: number;
  count: number;
  y: number;
  height: number;
}

/** 只在已挂载的几十个行段中查找。展开行的高度计入它所属的数据块。 */
export function locatePointRow(spans: readonly PointRowSpan[], y: number) {
  let low = 0;
  let high = spans.length;
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (spans[middle].y <= y) low = middle;
    else high = middle;
  }
  const span = spans[low];
  if (!span) return { index: 0, within: 0 };
  const size = span.height / span.count;
  const delta = Math.min(span.height - 1, Math.max(0, y - span.y));
  const row = Math.floor(delta / size);
  return { index: span.first + row, within: delta - row * size };
}

export function pointRowOffset(spans: readonly PointRowSpan[], anchor: { index: number; within: number }) {
  const span = spans.find(item => anchor.index >= item.first && anchor.index < item.first + item.count);
  if (!span) return;
  const size = span.height / span.count;
  return span.y + (anchor.index - span.first) * size + Math.min(anchor.within, size - 1);
}
