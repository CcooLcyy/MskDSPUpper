import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button, Drawer, Space, Tag, Typography } from 'antd';
import { HistoryOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { platformDeviceLabel } from '../../utils/platform-device-identity';
import { backupDevices, backupVersions, viaLabel, type BackupPage, type BackupVersion } from '../../utils/config-backup-history';
import { startReadPolling } from '../../utils/read-polling';
import {
  backupError, matchesReceiptScope, restoreBlocked, watchRestoreReceipt, type RestoreReceipt, type RestoreResult,
} from '../../utils/config-restore-receipt';
import {
  canPreview, captureAdvice, captureIncomplete, captureSummary, defaultScope, previewMatches, scopeMask,
  type RestoreTargetKey as TargetKey, type TargetCaptureStatus,
} from '../../utils/config-restore-scope';
import BackupHistory from './BackupHistory';
import RestorePlan, { type Preview, type RestoreDraft } from './RestorePlan';
import RestoreStatus from './RestoreStatus';
import { usePlatformDevices } from './usePlatformDevices';

interface Target extends TargetCaptureStatus {
  key: TargetKey;
  has_backup: boolean;
  synchronized: boolean;
  last_request_id?: string | null;
  last_backup_at_ms: number | null;
  last_via: BackupVersion['via'] | null;
}

function sameTarget(current: TargetKey, next: TargetKey, afterRestore: boolean) {
  return current.session === next.session && current.device_id === next.device_id
    && current.remote === next.remote && current.revision === next.revision
    && (afterRestore || current.generation === next.generation);
}

function HistoryPanel({ ready, onBusy }: { ready: boolean; onBusy: (busy: boolean) => void }) {
  const [target, setTarget] = useState<Target>();
  const devices = usePlatformDevices(Boolean(target), target?.key.device_id);
  const identity = devices.data?.find(device => device.device_id === target?.key.device_id);
  const [targetError, setTargetError] = useState<{ message: string; retrying: boolean }>();
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<BackupPage>(() => backupDevices());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'preview' | 'apply'>();
  const [draft, setDraft] = useState<RestoreDraft>();
  const trigger = useRef<HTMLElement>(null);
  const [receipt, setReceipt] = useState<RestoreReceipt>();
  const result = useRef<HTMLDivElement>(null);
  const stopLookup = useRef<() => void>(undefined);
  const [refreshAfterApply, setRefreshAfterApply] = useState(false);
  const mounted = useRef(false);
  const running = useRef(false);

  // 只在本次回执或提交错误首次出现时移入焦点，取消后续预演时焦点仍返回原版本。
  const currentRequestId = receipt?.origin === 'current' ? receipt.requestId : undefined;
  const applyFailed = !draft && !receipt && Boolean(error);
  useLayoutEffect(() => {
    if (currentRequestId || applyFailed) result.current?.focus({ preventScroll: true });
  }, [currentRequestId, applyFailed]);

  // 同一请求的最终回执和随后的目标采集信息都可能改变结果位置。
  useLayoutEffect(() => {
    if (currentRequestId || applyFailed) result.current?.scrollIntoView({ block: 'start', inline: 'nearest' });
  }, [currentRequestId, applyFailed, receipt?.polling, refreshAfterApply]);

  const observe = useCallback((key: TargetKey, requestId: string, origin: RestoreReceipt['origin'],
    previous?: Partial<RestoreReceipt>) => {
    stopLookup.current?.();
    stopLookup.current = watchRestoreReceipt({
      requestId, origin, initial: previous?.state, pendingSeen: previous?.pendingSeen, extension: previous?.extension,
      scopeMask: previous?.scopeMask, sections: previous?.sections, notes: previous?.notes,
      read: id => invoke<RestoreResult>('get_config_restore_result', { target: key, requestId: id }),
      publish: next => {
        setReceipt(next);
        if (!next.polling && !next.error && (next.state === 'applied' || next.state === 'authorized' || next.state === 'rolled_back'
          || next.state === 'failed' || next.state === 'rollback_failed')) {
          setRefreshAfterApply(true);
        }
      },
    });
  }, []);

  const clearReceipt = () => {
    stopLookup.current?.();
    setReceipt(undefined);
    setRefreshAfterApply(false);
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stopLookup.current?.();
      onBusy(false);
    };
  }, [onBusy]);

  // 模块页仍显示已连接时，下位机可能正在重启。重新确认身份后才读取该目标保存的请求。
  useEffect(() => {
    if (!ready) return;
    let current = true;
    let remaining = 6;
    let stop: (() => void) | undefined;
    queueMicrotask(() => {
      if (!current) return;
      stop = startReadPolling({
        intervalMs: 5000,
        isCurrent: () => current,
        read: () => invoke<Target>('get_config_backup_target'),
        onValue: value => {
          current = false;
          setTargetError(undefined);
          setTarget(value);
          setPage(backupVersions(value.key.device_id));
          if (value.last_request_id) observe(value.key, value.last_request_id, 'previous');
        },
        onError: reason => {
          current = --remaining > 0;
          setTargetError({ message: backupError(reason), retrying: current });
        },
      }).stop;
    });
    return () => { current = false; stop?.(); };
  }, [ready, revision, observe]);

  const identifying = ready && !target && (!targetError || targetError.retrying);

  // 观察首备和恢复后产生的新版本。只在确认结果后接纳同一目标重启产生的新代次。
  useEffect(() => {
    if (!target || (target.synchronized && !refreshAfterApply && !captureIncomplete(target))
      || busy || draft || receipt?.polling) return;
    let current = true;
    let pending = false;
    const update = async () => {
      if (pending || running.current || (!refreshAfterApply && document.hidden)) return;
      pending = true;
      try {
        const next = await invoke<Target>('get_config_backup_target');
        if (!current || running.current) return;
        if (!sameTarget(target.key, next.key, refreshAfterApply)) {
          setTarget(undefined);
          setTargetError({ message: '设备已切换，请重新确认恢复目标。', retrying: false });
          setReceipt(undefined);
          setPage(backupDevices());
          return;
        }
        setTargetError(undefined);
        if (refreshAfterApply || next.synchronized !== target.synchronized || next.has_backup !== target.has_backup
          || next.schema_version !== target.schema_version || next.address_state !== target.address_state
          || next.device_state !== target.device_state
          || next.last_backup_at_ms !== target.last_backup_at_ms || next.last_via !== target.last_via) {
          setTarget(next);
          // 目标首备完成只刷新本机历史，保留换机时的原设备与两级页码。
          setPage(previous => previous.kind === 'versions' && !previous.back
            ? backupVersions(next.key.device_id) : previous);
        } else if (next.schema_version === 2 && next.device_state === 'unauthorized'
          && next.device_reason !== target.device_reason) {
          // 诊断与备份版本无关，保留原来的同步状态、回执及历史页。
          setTarget({ ...target, device_reason: next.device_reason });
        }
      } catch (reason) {
        if (current && refreshAfterApply) setTargetError({ message: backupError(reason), retrying: false });
      } finally {
        pending = false;
        if (current && refreshAfterApply) setRefreshAfterApply(false);
      }
    };
    const timer = refreshAfterApply ? window.setTimeout(update, 0) : window.setInterval(update, target.synchronized ? 30000 : 10000);
    return () => {
      current = false;
      if (refreshAfterApply) window.clearTimeout(timer);
      else window.clearInterval(timer);
    };
  }, [target, busy, draft, receipt?.polling, refreshAfterApply]);

  const previewId = draft?.detail?.request_id;
  useEffect(() => {
    if (!previewId) return;
    const timer = window.setTimeout(() => {
      if (!running.current) {
        setDraft(previous => previous?.detail?.request_id === previewId
          ? { row: previous.row, scope: previous.scope, needsUpdate: true } : previous);
        setError('预演已过期，请重新预演。');
      }
    }, 600000);
    return () => window.clearTimeout(timer);
  }, [previewId]);

  const run = async (action: NonNullable<typeof busy>, work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(action);
    onBusy(true);
    setError('');
    try {
      await work();
    } catch (reason) {
      if (mounted.current) setError(backupError(reason));
    } finally {
      running.current = false;
      if (mounted.current) { setBusy(undefined); onBusy(false); }
    }
  };

  const waiting = restoreBlocked(receipt);
  const choose = (row: BackupVersion, button: HTMLElement) => {
    if (!target || running.current || waiting || refreshAfterApply) return;
    if (page.kind !== 'versions' || page.query.device_id !== row.device_id) return;
    trigger.current = button;
    setError('');
    setDraft({ row, scope: defaultScope });
  };

  const cancel = () => {
    if (running.current) return;
    setDraft(undefined);
    setError('');
    const button = trigger.current;
    requestAnimationFrame(() => { if (button?.isConnected) button.focus(); });
  };

  const prepare = () => {
    if (!target || !draft || draft.detail || waiting || refreshAfterApply) return;
    const { row, scope } = draft;
    if (page.kind !== 'versions' || page.query.device_id !== row.device_id || !canPreview(scope, row, target)) return;
    void run('preview', async () => {
      const detail = await invoke<Preview>('preview_config_restore', { selection: {
        target: target.key, source_device_id: row.device_id, snapshot_id: row.snapshot_id, ...scope,
      } });
      if (!previewMatches(detail, row, scope)
        || ![detail.changes, detail.dispatch_changes, detail.vertical_changes, detail.warnings].every(Array.isArray)
        || detail.network_changed !== (detail.dispatch_changes.length > 0)) {
        throw '预演结果与所选范围或来源状态不一致，请刷新版本后重试。';
      }
      if (mounted.current) setDraft({ row, detail, scope });
    });
  };

  const apply = () => {
    if (!draft?.detail || !target || waiting || refreshAfterApply) return;
    const { scope, detail, row, replacementConfirmed } = draft;
    const replacement = row.device_id !== target.key.device_id;
    if ((replacement && !replacementConfirmed) || !canPreview(scope, row, target)
      || !previewMatches(detail, row, scope)) return;
    void run('apply', async () => {
      const requestId = detail.request_id;
      const mask = scopeMask(scope);
      clearReceipt();
      try {
        const response = await invoke<RestoreResult>('apply_config_restore', { confirmation: {
          request_id: requestId, confirmed: true, confirm_replacement: replacement && Boolean(replacementConfirmed),
          include_network: false, ...scope,
        } });
        if (!mounted.current) return;
        // 仅采信本次预演的请求和范围。错配时保留原请求，仅查询原目标。
        const match = response.request_id === requestId && matchesReceiptScope(response, mask);
        observe(target.key, requestId, 'current', match ? {
          state: response.state, pendingSeen: response.pending_seen, scopeMask: mask,
          sections: response.sections ?? undefined, extension: response.extension ?? undefined, notes: response.notes,
        } : { state: 'uncertain', scopeMask: mask, pendingSeen: response.request_id === requestId && response.pending_seen });
      } finally {
        if (mounted.current) setDraft(undefined);
      }
    });
  };

  const disabled = Boolean(busy) || refreshAfterApply;
  const incomplete = target && captureIncomplete(target);
  return <>
    <div className="restore-target">
      <Space wrap>
        <Typography.Text strong>恢复目标</Typography.Text>
        {!ready ? '请在模块运维连接目标设备。恢复后请重连同一台下位机，再打开配置备份自动查询结果。' : target ? <>
          <Tag>{target.key.remote ? '平台远程' : '现场直连'}</Tag>
          {identity && <Typography.Text strong>{platformDeviceLabel(identity)}</Typography.Text>}
          <Typography.Text copyable>{target.key.device_id}</Typography.Text>
          {!target.key.remote && identity?.online === false && <Tag color="processing">下位机未连平台 · 上位机自动代传</Tag>}
          {identity?.online && identity.via_relay && <Tag>上位机中继</Tag>}
          {!target.key.remote && identity?.online && !identity.via_relay && <Tag>下位机已连接平台</Tag>}
        </> : targetError ? <Typography.Text type="warning">
          {targetError.message} {targetError.retrying ? '正在重试读取目标。' : '请重连同一台下位机后刷新。'}
        </Typography.Text> : '正在核对设备身份与备份状态…'}
      </Space>
      {!draft && <div className="restore-backup-status">
        {target && !receipt?.polling && !refreshAfterApply && <>
          <Typography.Text strong>当前备份状态</Typography.Text>
          {targetError ? <Tag color="error">刷新失败</Tag> : <Tag color={target.synchronized && !incomplete ? 'success' : 'warning'}>
            {target.synchronized ? (incomplete ? 'DSP 业务已备份 · 采集不完整' : '当前配置已备份')
              : target.has_backup ? '当前配置待同步' : '尚无首份备份'}
          </Tag>}
        </>}
        <Button size="small" disabled={disabled || waiting} onClick={() => {
          setRevision(value => value + 1);
          setTarget(undefined);
          setTargetError(undefined);
          setPage(backupDevices());
          clearReceipt();
          setError('');
        }}>刷新状态和历史</Button>
      </div>}
    </div>
    <div className="restore-panel">
      {target && <Typography.Text type={incomplete ? 'warning' : 'secondary'}>
        {targetError ? '上次读取的目标采集情况' : '目标采集情况'} · {captureSummary(target)}
      </Typography.Text>}
      {target && incomplete && <Typography.Text>{captureAdvice(target)}</Typography.Text>}
      {!draft && target?.last_backup_at_ms != null && <Typography.Text type="secondary">
        最近备份 {new Date(target.last_backup_at_ms).toLocaleString()}{target.last_via ? ' · ' + viaLabel(target.last_via) : ''}
      </Typography.Text>}
      {draft && target && <RestorePlan
        draft={draft} target={target} disabled={disabled || waiting} busy={busy} error={error}
        onScope={scope => {
          setDraft({ row: draft.row, scope, needsUpdate: Boolean(draft.detail || draft.needsUpdate) });
          setError('');
        }}
        onReplace={replacementConfirmed => setDraft({ ...draft, replacementConfirmed })}
        onPreview={prepare} onApply={apply} onCancel={cancel}
      />}
      {!draft && target && <RestoreStatus key={receipt?.requestId ?? target.last_request_id ?? ''}
        resultRef={result} receipt={receipt} error={error} refreshError={targetError?.message}
        savedId={target.last_request_id} disabled={disabled}
        onLookup={id => {
          if (running.current || refreshAfterApply || receipt?.polling || (waiting && id !== receipt?.requestId)) return;
          setError('');
          const previous = receipt?.requestId === id ? receipt : undefined;
          observe(target.key, id, 'manual', previous);
        }} />}
      {!identifying && <div hidden={Boolean(draft)}>
        <BackupHistory key={revision + page.kind} page={page} onPage={setPage}
          targetId={target?.key.device_id} hasBackup={target?.has_backup}
          disabled={disabled} waiting={waiting} onSelect={choose} />
      </div>}
    </div>
  </>;
}

export default function ConfigBackup({ ready, connectionKey }: { ready: boolean; connectionKey: number }) {
  const connection = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const { snapshot } = usePlatformAuth();
  const { mode, switching } = useAppMode();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  if (mode !== 'online' || switching || snapshot.phase !== 'authenticated' || snapshot.endingSession) return null;
  const scope = JSON.stringify([snapshot.settings?.grpc_endpoint, snapshot.owner, snapshot.status?.expires_at,
    snapshot.status?.username, snapshot.status?.role, connection.revision, connectionKey, ready]);
  return <>
    <Button aria-label="配置备份" icon={<HistoryOutlined />} disabled={connection.pending > 0} onClick={() => setOpen(true)}>配置备份</Button>
    <Drawer title="配置备份与恢复" size="min(900px, 100vw)" open={open} onClose={() => setOpen(false)}
      rootClassName="config-backup-drawer" destroyOnHidden closable={!busy} keyboard={!busy} mask={{ closable: !busy }}>
      {open && !connection.pending && <HistoryPanel key={scope} ready={ready} onBusy={setBusy} />}
    </Drawer>
  </>;
}
