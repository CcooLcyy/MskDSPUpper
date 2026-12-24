import { startReadPolling } from './read-polling.ts';

export type RestoreState = 'pending' | 'uncertain' | 'applied' | 'rolled_back' | 'failed'
  | 'rollback_failed' | 'not_found' | 'not_accepted';

export interface RestoreExtension {
  state: 'pending' | 'completed' | 'incomplete';
  message: string;
}

export interface RestoreResult {
  request_id: string;
  state: RestoreState;
  extension?: RestoreExtension | null;
}

export interface RestoreReceipt {
  requestId: string;
  origin: 'current' | 'previous' | 'manual';
  state?: RestoreState;
  pendingSeen: boolean;
  polling: boolean;
  error?: string;
  extension?: RestoreExtension;
}

/** 已确认受理的恢复在查到终态前只允许复查同一请求。 */
export function restoreBlocked(receipt?: RestoreReceipt) {
  if (!receipt) return false;
  const { state, pendingSeen, polling } = receipt;
  return polling || state === 'pending' || state === 'rollback_failed'
    || (state === 'applied' && receipt.extension?.state === 'pending')
    || (pendingSeen && (!state || state === 'not_found' || state === 'uncertain'));
}

export function backupError(error: unknown) {
  return typeof error === 'string' && error.length > 0 && error.length < 256
    ? error : '操作未完成，请重新核实设备连接、登录权限及版本。';
}

interface WatchOptions {
  requestId: string;
  origin: RestoreReceipt['origin'];
  initial?: RestoreState;
  extension?: RestoreExtension;
  pendingSeen?: boolean;
  read: (requestId: string) => Promise<RestoreResult>;
  publish: (receipt: RestoreReceipt) => void;
}

/** 只持有原请求的只读查询。新请求给下位机留出重启时间，旧请求和手动复查立即读。 */
export function watchRestoreReceipt(options: WatchOptions) {
  const { requestId, origin, read, publish } = options;
  let state = options.initial;
  let extension = options.extension;
  let pendingSeen = Boolean(options.pendingSeen || state === 'pending' || state === 'applied');
  const limit = origin === 'manual' ? 1 : 12;
  let attempts = 0;
  let misses = 0;
  const waitingForWrite = () => state === 'pending' || state === 'uncertain'
    || (state === 'applied' && extension?.state === 'pending');
  let active = origin === 'manual' || !state || waitingForWrite();
  const report = (error?: string) => publish({ requestId, origin, state, extension, pendingSeen, polling: active, error });
  report();
  if (!active) return () => {};

  let poll: ReturnType<typeof startReadPolling> | undefined;
  const timer = setTimeout(() => {
    poll = startReadPolling({
      isCurrent: () => active,
      intervalMs: 5000,
      read: () => {
        attempts++;
        return read(requestId);
      },
      onValue: result => {
        if (result.request_id !== requestId) {
          active = false;
          report('查询结果与原恢复请求不一致，请重新核对目标。');
          return;
        }
        state = result.state;
        // 只收到 DSP 回执时，不能抹去同一请求此前已知的附加配置状态。
        if (result.extension) extension = result.extension;
        else if (state === 'not_accepted' || state === 'rolled_back' || state === 'failed' || state === 'rollback_failed') {
          extension = undefined;
        }
        pendingSeen ||= state === 'pending' || state === 'applied';
        misses = state === 'not_found' ? misses + 1 : 0;
        const retryMissing = state === 'not_found' && (origin === 'current' || pendingSeen) && misses < 3;
        active = attempts < limit && (waitingForWrite() || retryMissing);
        report();
      },
      onError: error => {
        // 传输或权限错误不等于下位机没有接收记录。保留上一次已知状态。
        misses = 0;
        // 历史记录一直读不到时，短暂重试后让用户自行复查，避免阻塞新的预演。
        active = attempts < (origin === 'previous' && !state ? 3 : limit);
        report(backupError(error));
      },
    });
  }, origin === 'current' ? 2000 : 0);
  return () => {
    active = false;
    clearTimeout(timer);
    poll?.stop();
  };
}
