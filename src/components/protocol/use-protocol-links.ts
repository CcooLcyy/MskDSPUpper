import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import type { LinkChanges, LinkRestoreProgress } from '../../adapters/types';
import { subscribeManagerRuntimeRefreshed } from '../../utils/manager-runtime-events';
import { formatErrorText } from '../../utils/runtime-restart';
import { createLinkReader, nextSelection, refreshDelay } from './link-sync';
import type { ProtocolLink } from './link-sync';
import type { PointTableOwner } from './point-table-owner';

interface RefreshOptions {
  silent?: boolean;
  deleted?: string;
}

export function useProtocolLinks<T extends ProtocolLink>(
  read: (cursor: string) => Promise<LinkChanges<T>>,
  intervalMs: number,
  setSelectedConn: Dispatch<SetStateAction<string | null>>,
  writing: boolean,
  iec104 = false,
) {
  const [links, setLinks] = useState<T[]>([]);
  const [loading, setLoading] = useState(false);
  const [snapshotStatus, setSnapshotStatus] = useState<'pending' | 'ready' | LinkRestoreProgress>('pending');
  const [linkGeneration, setLinkGeneration] = useState(0);
  const failedPointTable = useRef<{ owner: PointTableOwner; retry?: () => void } | null>(null);
  const markPointTableFailure = useCallback((owner: PointTableOwner | null, retry?: () => void) => {
    failedPointTable.current = owner ? { owner, retry } : null;
  }, []);
  const [failure, setFailure] = useState<{ message: string; lastRefreshAt: number | null } | null>(null);
  const control = useRef<{
    refresh: (options?: RefreshOptions) => Promise<void>;
    invalidate: () => void;
  } | null>(null);
  const paused = useRef(writing);

  useLayoutEffect(() => {
    paused.current = writing;
    if (writing) control.current?.invalidate();
  }, [writing]);

  const refreshLinks = useCallback((options?: RefreshOptions) =>
    control.current?.refresh(options) ?? Promise.resolve(), []);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let failures = 0;
    let lastSuccess: number | null = null;
    let reconnecting = false;
    let manualRetry = false;

    const reader = createLinkReader(read, (list, progress) => {
      // 仅在点表也曾读取失败时随网络恢复补读，正常编辑不因一次列表超时而丢失。
      const failed = failedPointTable.current;
      const retryTable = (failures > 0 || manualRetry) && failed?.owner.isCurrent()
        && list.some((link) => link.conn_id === failed.owner.connId && link.config?.conn_name === failed.owner.connName);
      manualRetry = false;
      failures = 0;
      setFailure(null);
      setSnapshotStatus(progress ?? 'ready');
      // 进度达到总数时仍需等待设备正式发布列表，期间不展示旧连接或开放空表编辑。
      if (progress) {
        lastSuccess = null;
        failedPointTable.current = null;
        setLinks([]);
        return;
      }
      lastSuccess = Date.now();
      setLinks(list);
      if (reconnecting || retryTable) {
        failedPointTable.current = null;
        if (!reconnecting && failed?.retry) failed.retry();
        else setLinkGeneration((value) => value + 1);
        reconnecting = false;
      }
      setSelectedConn((current) => nextSelection(current, list, iec104));
    }, (error) => {
      failures++;
      if (iec104) setLinks((current) => current.map((link) => ({ ...link, connection_state: 0 })));
      setFailure({ message: formatErrorText(error) || '连接列表读取失败', lastRefreshAt: lastSuccess });
    });

    const schedule = () => {
      window.clearTimeout(timer);
      if (active && document.visibilityState !== 'hidden') {
        timer = window.setTimeout(refreshWhenActive, refreshDelay(intervalMs, failures));
      }
    };

    const refresh = async (options?: RefreshOptions, automatic = false) => {
      if (!active) return;
      window.clearTimeout(timer);
      if (options?.deleted) {
        // 业务删除已明确成功，后台核对无需阻塞下一次操作。
        setLinks((current) => current.filter((link) => link.config?.conn_name !== options.deleted));
      }
      if (!options?.silent) {
        setLoading(true);
        if (!automatic && !paused.current) manualRetry = true;
      }
      await reader.refresh(!automatic && (paused.current || Boolean(options?.deleted)));
      if (!active) return;
      if (!options?.silent) setLoading(false);
      schedule();
    };

    function refreshWhenActive() {
      if (!active || document.visibilityState === 'hidden') return;
      if (paused.current) schedule();
      else void refresh({ silent: true }, true);
    }
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'hidden') window.clearTimeout(timer);
      else refreshWhenActive();
    };
    control.current = { refresh, invalidate: reader.invalidate };
    const unsubscribe = subscribeManagerRuntimeRefreshed(() => {
      reader.invalidate(true);
      reconnecting = true;
      lastSuccess = null;
      failures = 0;
      setLinks([]);
      setSnapshotStatus('pending');
      setFailure(null);
      refreshWhenActive();
    });
    window.addEventListener('focus', refreshWhenActive);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    queueMicrotask(() => {
      if (active && document.visibilityState !== 'hidden') void refresh(undefined, true);
    });
    return () => {
      active = false;
      control.current = null;
      reader.invalidate(true);
      unsubscribe();
      window.clearTimeout(timer);
      window.removeEventListener('focus', refreshWhenActive);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [read, intervalMs, setSelectedConn, iec104]);

  const hasSnapshot = snapshotStatus === 'ready';
  let restoreMessage: string | undefined;
  if (!failure && typeof snapshotStatus === 'object') {
    const { processed, total } = snapshotStatus;
    restoreMessage = total > 0 ? `正在恢复连接 ${processed}/${total}` : '正在恢复连接…';
  }
  return {
    links, refreshLinks, linkGeneration, markPointTableFailure, restoreMessage,
    // 静默轮询、首次挂载和重连时不能根据数组长度判定设备没有连接。
    loading: loading || (!hasSnapshot && !failure),
    linksReady: hasSnapshot && !failure,
    refreshError: failure?.message ?? null,
    lastRefreshAt: failure?.lastRefreshAt ?? null,
  };
}
