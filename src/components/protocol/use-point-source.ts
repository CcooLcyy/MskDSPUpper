import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { PointPageQuery, PointWriteGuard } from '../../adapters/types';
import type { WindowPage } from '../use-window-pages';
import { latestPointPage, checkPointTable, initialPointQuery, pointPageSlice, type PointTableData } from './point-page.ts';
import { usePointTableState, type PointTableOwner } from './point-table-owner';

export type PointPageReader<T> = (query: PointPageQuery) => Promise<WindowPage<T>>;
export type CompleteAction = (action: () => void) => void;

interface SourceOptions<P, B> {
  owner: PointTableOwner | null;
  request: { current: number };
  canAct: boolean;
  get: (name: string, page?: PointPageQuery) => Promise<PointTableData<P, B>>;
  normalize: (point: P) => P;
  normalizeBlock?: (block: B) => B;
  setPoints: (points: P[]) => void;
  setBlocks?: (blocks: B[]) => void;
  defaultSort?: PointPageQuery['sort'];
}

interface Base<P, B> {
  first: PointTableData<P, B>;
  complete: boolean;
  id: number;
}

/**
 * 浏览窗口与可写数组分开保存。只有完整读取成功后，才给现有编辑器传入数据。
 * 旧端忽略分页参数并返回整表，一次接收后转为本地查询。
 */
export function usePointSource<P, B = never>({
  owner, request, canAct, get, normalize, normalizeBlock, setPoints, setBlocks, defaultSort,
}: SourceOptions<P, B>) {
  const [base, setBase] = usePointTableState<Base<P, B> | null>(owner, null);
  const [preparing, setPreparing] = usePointTableState(owner, false);
  const [error, setError] = usePointTableState<string | null>(owner, null);
  const pending = useRef<{ owner: PointTableOwner; id: number; action: () => void } | null>(null);
  const version = useRef<{ owner: PointTableOwner; revision?: string } | null>(null);

  const accept = useCallback((first: PointTableData<P, B>, id: number, complete: boolean) => {
    if (!owner?.isCurrent() || request.current !== id) return;
    const points = complete ? first.points.map(normalize) : [];
    const blocks = complete && normalizeBlock ? (first.blocks ?? []).map(normalizeBlock) : [];
    setPoints(points);
    setBlocks?.(blocks);
    version.current = { owner, revision: first.page?.revision };
    setBase({ first, complete, id });
    setError(null);
    setPreparing(false);
  }, [normalize, normalizeBlock, owner, request, setBase, setBlocks, setError, setPoints, setPreparing]);

  const readPoints = useCallback(async (name: string, id: number) => {
    pending.current = null;
    setPreparing(false);
    setError(null);
    const first = await get(name, { ...initialPointQuery, sort: defaultSort });
    if (id !== request.current || !owner?.isCurrent()) return;
    checkPointTable(first, name, false);
    if (first.page && (first.page.offset !== 0 || first.page.total !== first.page.point_count
      || first.page.unfiltered_total !== first.page.point_count
      || first.points.length !== Math.min(initialPointQuery.limit, first.page.point_count))) {
      throw new Error('点表首页与设备声明的数量不符');
    }
    const complete = !first.page || (first.page.point_count === first.points.length && !first.page.block_count);
    accept(first, id, complete);
  }, [accept, defaultSort, get, owner, request, setError, setPreparing]);

  const readers = useMemo(() => {
    if (!owner || !base || base.complete || !base.first.page) return {};
    const { first, id } = base;
    const load = latestPointPage(async (query: PointPageQuery) => {
      if (!owner.isCurrent() || id !== request.current) throw new Error('点表已切换');
      const reuseFirst = query.offset === 0 && query.limit === initialPointQuery.limit
        && query.sort === defaultSort && !query.blocks && !query.search && !query.di
        && query.point_type === undefined && query.ioa_category === undefined
        && query.function === undefined && query.data_type === undefined && query.access === undefined;
      const table = reuseFirst ? first : await get(owner.connName, query);
      if (!owner.isCurrent() || id !== request.current) throw new Error('点表已切换');
      checkPointTable(table, owner.connName, false, first.page?.revision);
      return table;
    });
    const read: PointPageReader<P> = async query => {
      const table = await load(query);
      return { ...pointPageSlice(table, query.offset, false, query.limit), items: table.points.map(normalize) };
    };
    const readBlocks: PointPageReader<B> = async query => {
      const table = await load({ ...query, blocks: true });
      return { ...pointPageSlice(table, query.offset, true, query.limit), items: (table.blocks ?? []).map(normalizeBlock ?? (v => v)) };
    };
    return { read, readBlocks };
  }, [base, owner, request, defaultSort, get, normalize, normalizeBlock]);

  // 失去连接确认或离开配置页后，不再执行先前等待的操作，恢复连接也不重放。
  useLayoutEffect(() => {
    if (canAct || !pending.current || pending.current.owner !== owner) return;
    pending.current = null;
    setPreparing(false);
  }, [canAct, owner, setPreparing]);

  const run = useCallback<CompleteAction>(action => {
    if (!canAct || !owner?.isCurrent() || !base || base.id !== request.current || pending.current?.owner === owner) return;
    if (base.complete) {
      action();
      return;
    }
    const job = { owner, id: base.id, action };
    pending.current = job;
    setPreparing(true);
    setError(null);
    void get(owner.connName).then(table => {
      if (pending.current !== job || !owner.isCurrent() || base.id !== request.current) return;
      checkPointTable(table, owner.connName, true, base.first.page?.revision);
      accept(table, base.id, true);
    }).catch(reason => {
      if (pending.current !== job || !owner.isCurrent()) return;
      pending.current = null;
      setError(String(reason) || '完整点表读取失败');
      setPreparing(false);
    });
  }, [accept, base, canAct, get, owner, request, setError, setPreparing]);

  useEffect(() => {
    const job = pending.current;
    if (!job || !owner || job.owner !== owner || !base?.complete || base.id !== job.id) return;
    pending.current = null;
    if (canAct && owner.isCurrent() && request.current === job.id) job.action();
  }, [canAct, owner, base, request]);

  const setRevision = useCallback((revision?: string | null) => {
    if (owner?.isCurrent() && version.current?.owner === owner && revision) version.current.revision = revision;
  }, [owner]);
  const adopt = useCallback((table: PointTableData<P, B> & { revision?: string }) => {
    if (!owner?.isCurrent() || !base || request.current !== base.id) return;
    checkPointTable(table, owner.connName, true);
    accept(table, base.id, true);
    setRevision(table.revision);
  }, [owner, base, request, accept, setRevision]);
  const writeGuard = useCallback((): PointWriteGuard => {
    if (!owner?.isCurrent() || !base?.complete || request.current !== base.id || version.current?.owner !== owner) {
      throw new Error('请先读取当前连接的完整点表');
    }
    return { expectedRevision: version.current.revision, committed: setRevision };
  }, [base, owner, request, setRevision]);

  return {
    ...readers, run, preparing, error, readPoints, writeGuard, setRevision, adopt,
    page: !base?.complete ? base?.first.page : undefined,
    complete: base?.complete ?? false,
  };
}

/** 补齐数据以后从本次提交的 React 视图取回调，避免旧闭包以局部数组执行删除等操作。 */
export function useCompleteAction<A extends unknown[]>(run: CompleteAction, action: (...args: A) => void) {
  const latest = useRef<typeof action | null>(null);
  useLayoutEffect(() => {
    latest.current = action;
    return () => { latest.current = null; };
  }, [action]);
  return useCallback((...args: A) => run(() => latest.current?.(...args)), [run]);
}
