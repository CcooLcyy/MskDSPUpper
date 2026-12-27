import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { startReadPolling } from '../../utils/read-polling';

interface Snapshot<T> {
  source: object;
  data?: T;
  loading: boolean;
  error?: string;
}

/** read 必须稳定。目标变更时旧结果立即不可见，同一目标失败时可明确标注旧数据。 */
export function usePolledRead<T>(read: (() => Promise<T>) | null, scope: string | number, intervalMs = 10000) {
  const source = useMemo(() => ({ read, scope }), [read, scope]);
  const [snapshot, setSnapshot] = useState<Snapshot<T>>();
  const refresh = useRef<() => void>(undefined);
  const retry = useCallback(() => refresh.current?.(), []);

  useEffect(() => {
    const { read } = source;
    if (!read) return;
    let current = true;
    let stop: (() => void) | undefined;
    const visible = () => globalThis.document?.visibilityState !== 'hidden';
    const resume = () => { if (visible()) refresh.current?.(); };
    globalThis.document?.addEventListener('visibilitychange', resume);
    queueMicrotask(() => {
      if (!current) return;
      const poll = startReadPolling({
        intervalMs,
        isCurrent: () => current && visible(),
        read,
        onStart: () => setSnapshot(previous => previous?.source === source
          ? { ...previous, loading: true } : { source, loading: true }),
        onValue: data => setSnapshot({ source, data, loading: false }),
        onError: error => setSnapshot(previous => ({
          source, data: previous?.source === source ? previous.data : undefined,
          loading: false, error: String(error) || '读取失败',
        })),
      });
      refresh.current = poll.refresh;
      stop = poll.stop;
    });
    return () => {
      current = false;
      refresh.current = undefined;
      globalThis.document?.removeEventListener('visibilitychange', resume);
      stop?.();
    };
  }, [source, intervalMs]);

  const result = snapshot?.source === source ? snapshot : undefined;
  return { data: result?.data, loading: result?.loading ?? Boolean(read), error: result?.error, retry };
}
