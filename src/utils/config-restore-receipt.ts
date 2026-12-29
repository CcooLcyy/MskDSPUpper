import { startReadPolling } from './read-polling.ts';
import { selectedSections, type SectionKey } from './config-restore-scope.ts';

export type RestoreState = 'pending' | 'uncertain' | 'applied' | 'authorized' | 'rolled_back' | 'failed'
  | 'rollback_failed' | 'not_found' | 'not_accepted';

export interface RestoreSection {
  state: 'waiting' | 'running' | 'completed' | 'incomplete' | 'skipped' | 'failed' | 'rolled_back' | 'uncertain';
  message: string;
}

export type RestoreSections = Partial<Record<SectionKey, RestoreSection | null>>;

export interface RestoreExtension {
  state: 'pending' | 'completed' | 'incomplete';
  message: string;
}

export interface RestoreResult {
  request_id: string;
  state: RestoreState;
  extension?: RestoreExtension | null;
  scope_mask?: number | null;
  pending_seen?: boolean;
  sections?: RestoreSections | null;
  notes?: string[];
}

export interface RestoreReceipt {
  requestId: string;
  origin: 'current' | 'previous' | 'manual';
  state?: RestoreState;
  pendingSeen: boolean;
  polling: boolean;
  error?: string;
  extension?: RestoreExtension;
  scopeMask?: number;
  sections?: RestoreSections;
  notes?: string[];
}

/** 新请求只能用同范围回执确认。查无记录、无法核实或未受理时 DSP 可能不带范围。 */
export function matchesReceiptScope(result: RestoreResult, expected?: number) {
  const mask = result.scope_mask ?? 0;
  if (mask === 0) return !expected || result.state === 'not_found'
    || result.state === 'uncertain' || result.state === 'not_accepted';
  return selectedSections(mask).length > 0 && (!expected || mask === expected);
}

/** DSP 落盘只能证明业务和拨号，脚本与装置写回需要各自的记录。 */
function missingSection(key: SectionKey, state?: RestoreState): RestoreSection {
  if (state === 'pending') return { state: 'waiting', message: '等待下位机回执。' };
  if (state === 'not_accepted') return { state: 'skipped', message: '请求未受理，未执行。' };
  if (state === 'rolled_back') return key === 'vertical'
    ? { state: 'skipped', message: 'DSP 已回滚，未执行装置写回。' }
    : { state: 'rolled_back', message: 'DSP 已回滚。' };
  if (state === 'applied' && key === 'business') {
    return { state: 'completed', message: 'DSP 业务配置已应用并回读一致。' };
  }
  if (state === 'applied' && key === 'dispatch') {
    return { state: 'uncertain', message: '专网拨号已应用。本机缺少六地址脚本记录，请核对目标设置。' };
  }
  if ((state === 'authorized' || state === 'applied') && key === 'vertical') {
    return { state: 'uncertain', message: '本机缺少纵密写回记录，请核对装置。' };
  }
  return { state: 'uncertain', message: '尚无可核实的分项结果，请复查原请求。' };
}

export function resultSections(receipt: RestoreReceipt) {
  return selectedSections(receipt.scopeMask).map(({ key, label, summary }) => ({
    key, label, summary, ...(receipt.sections?.[key] ?? missingSection(key, receipt.state)),
  }));
}

export function restoreComplete(receipt: RestoreReceipt) {
  if (receipt.polling || receipt.error) return false;
  const rows = resultSections(receipt);
  if (!rows.length) {
    return !receipt.scopeMask && receipt.state === 'applied' && receipt.extension?.state === 'completed';
  }
  const expectedState = receipt.scopeMask === 4 ? 'authorized' : 'applied';
  return receipt.state === expectedState && rows.every(row => row.state === 'completed');
}

function writing(receipt: Pick<RestoreReceipt, 'state' | 'extension' | 'sections' | 'scopeMask'>) {
  if (receipt.state !== 'applied' && receipt.state !== 'authorized') return false;
  if (!receipt.sections) return receipt.extension?.state === 'pending';
  return selectedSections(receipt.scopeMask).some(({ key }) => {
    const state = receipt.sections?.[key]?.state;
    return state === 'waiting' || state === 'running';
  });
}

/** 已确认受理的恢复在查到终态前只允许复查同一请求。 */
export function restoreBlocked(receipt?: RestoreReceipt) {
  if (!receipt) return false;
  const { state, pendingSeen, polling } = receipt;
  return polling || state === 'pending' || state === 'uncertain' || state === 'rollback_failed'
    || writing(receipt) || (pendingSeen && (!state || state === 'not_found'))
    || (state === 'not_found' && (receipt.origin === 'current' || Boolean(receipt.scopeMask)));
}

export function backupError(error: unknown) {
  // 桌面后端已筛选并限长的冲突说明可能包含多个连接及点名。
  return typeof error === 'string' && error.length > 0
    && (error.length < 256 || (error.startsWith('恢复冲突：') && error.length <= 1024))
    ? error : '操作未完成，请重新核实设备连接、登录权限及版本。';
}

interface WatchOptions {
  requestId: string;
  origin: RestoreReceipt['origin'];
  initial?: RestoreState;
  extension?: RestoreExtension;
  pendingSeen?: boolean;
  scopeMask?: number;
  sections?: RestoreSections;
  notes?: string[];
  read: (requestId: string) => Promise<RestoreResult>;
  publish: (receipt: RestoreReceipt) => void;
}

/** 只持有原请求的只读查询。新请求给下位机留出重启时间，旧请求和手动复查立即读。 */
export function watchRestoreReceipt(options: WatchOptions) {
  const { requestId, origin, read, publish } = options;
  let state = options.initial;
  let extension = options.extension;
  let sections = options.sections;
  let scopeMask = options.scopeMask;
  let notes = options.notes;
  let pendingSeen = Boolean(options.pendingSeen || state === 'pending' || state === 'applied' || state === 'authorized');
  const limit = origin === 'manual' ? 1 : 12;
  let attempts = 0;
  let misses = 0;
  const waitingForWrite = () => state === 'pending' || state === 'uncertain'
    || writing({ state, extension, sections, scopeMask });
  let active = origin === 'manual' || !state || waitingForWrite();
  const report = (error?: string) => publish({
    requestId, origin, state, extension, sections, scopeMask, notes, pendingSeen, polling: active, error,
  });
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
        if (!matchesReceiptScope(result, scopeMask)) {
          active = false;
          report('回执范围与原请求不一致，请重新核对目标并复查原请求。');
          return;
        }
        if (result.scope_mask) scopeMask = result.scope_mask;
        state = result.state;
        // 同一请求可能在 DSP 重启或换电脑后暂缺本机写回结果，不能抹掉已有分项。
        if (result.sections) sections = result.sections;
        if (result.notes) notes = result.notes;
        if (result.extension) extension = result.extension;
        else if (state === 'not_accepted' || state === 'rolled_back' || state === 'failed' || state === 'rollback_failed') {
          extension = undefined;
        }
        pendingSeen ||= result.pending_seen === true || state === 'pending' || state === 'applied' || state === 'authorized';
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
