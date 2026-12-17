export type ReadPollingOptions<T> = {
  isCurrent: () => boolean;
  onStart?: () => void;
  read: () => Promise<T>;
  onValue: (value: T) => void;
  onError: (error: unknown) => void;
  intervalMs: number;
};

/** 地址就绪后串行采样；失败继续重试，刷新代次失效或卸载后忽略迟到结果。 */
export function startReadPolling<T>(options: ReadPollingOptions<T>) {
  let pending = false;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isActive = () => !cancelled && options.isCurrent();

  const poll = async () => {
    if (pending || !isActive()) return;
    pending = true;
    if (timer !== undefined) clearTimeout(timer);
    try {
      options.onStart?.();
      const value = await options.read();
      if (isActive()) options.onValue(value);
    } catch (error) {
      if (isActive()) options.onError(error);
    } finally {
      pending = false;
      if (isActive()) {
        timer = setTimeout(() => { void poll(); }, options.intervalMs);
      }
    }
  };

  const refresh = () => { void poll(); };
  const stop = () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
  };
  refresh();
  return { refresh, stop };
}
