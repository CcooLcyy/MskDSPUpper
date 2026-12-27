import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Checkbox, Drawer, Space, Tag, Typography } from 'antd';
import { HistoryOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { platformDeviceLabel } from '../../utils/platform-device-identity';
import { backupDevices, backupVersions, viaLabel, type BackupPage, type BackupVersion } from '../../utils/config-backup-history';
import { startReadPolling } from '../../utils/read-polling';
import { backupError, restoreBlocked, watchRestoreReceipt, type RestoreExtension, type RestoreReceipt, type RestoreResult } from '../../utils/config-restore-receipt';
import {
  captureAdvice, captureIncomplete, captureSummary, defaultScope, previewMatches, scopeLimits,
  type CaptureStatus, type RestoreScope, type TargetCaptureStatus,
} from '../../utils/config-restore-scope';
import BackupHistory from './BackupHistory';
import RestoreChoices from './RestoreChoices';
import RestoreStatus from './RestoreStatus';
import { usePlatformDevices } from './usePlatformDevices';

interface TargetKey {
  session: string;
  generation: string;
  revision: string;
  remote: boolean;
  device_id: string;
}

interface Target extends TargetCaptureStatus {
  key: TargetKey;
  has_backup: boolean;
  synchronized: boolean;
  last_request_id?: string | null;
  last_backup_at_ms: number | null;
  last_via: BackupVersion['via'] | null;
}

interface Preview extends CaptureStatus, RestoreScope {
  request_id: string;
  source_sn: string;
  target_sn: string;
  changes: string[];
  network_changed: boolean;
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
  const [preview, setPreview] = useState<{ row: BackupVersion; detail: Preview; scope: RestoreScope; dirty: boolean }>();
  const [replace, setReplace] = useState(false);
  const [receipt, setReceipt] = useState<RestoreReceipt>();
  const stopLookup = useRef<() => void>(undefined);
  const [refreshAfterApply, setRefreshAfterApply] = useState(false);
  const mounted = useRef(false);
  const running = useRef(false);

  const observe = useCallback((key: TargetKey, requestId: string, origin: RestoreReceipt['origin'],
    initial?: RestoreResult['state'], pendingSeen = false, extension?: RestoreExtension) => {
    stopLookup.current?.();
    stopLookup.current = watchRestoreReceipt({
      requestId, origin, initial, pendingSeen, extension,
      read: id => invoke<RestoreResult>('get_config_restore_result', { target: key, requestId: id }),
      publish: next => {
        setReceipt(next);
        if (!next.polling && !next.error && (next.state === 'applied' || next.state === 'rolled_back'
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
      || busy || preview || receipt?.polling) return;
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
        } else if (refreshAfterApply || next.synchronized !== target.synchronized || next.has_backup !== target.has_backup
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
        if (current && refreshAfterApply) setError(backupError(reason));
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
  }, [target, busy, preview, receipt?.polling, refreshAfterApply]);

  const previewId = preview?.detail.request_id;
  useEffect(() => {
    if (!previewId) return;
    const timer = window.setTimeout(() => {
      if (!running.current) {
        setPreview(undefined);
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
  const prepare = (row: BackupVersion, scope: RestoreScope = defaultScope) => {
    if (!target || waiting || refreshAfterApply) return;
    if (page.kind !== 'versions' || page.query.device_id !== row.device_id) return;
    const limits = scopeLimits(row, target);
    if ((scope.include_dispatch && limits.dispatch) || (scope.include_vertical && limits.vertical)) return;
    void run('preview', async () => {
      setReplace(false);
      clearReceipt();
      const detail = await invoke<Preview>('preview_config_restore', { selection: {
        target: target.key, source_device_id: row.device_id, snapshot_id: row.snapshot_id, ...scope,
      } });
      if (!previewMatches(detail, row, scope)) throw '预演结果与所选范围或来源状态不一致，请刷新版本后重试。';
      if (mounted.current) setPreview({ row, detail, scope, dirty: false });
    });
  };

  const replacement = Boolean(preview && target && preview.row.device_id !== target.key.device_id);
  const apply = () => {
    if (!preview || preview.dirty || !target || (replacement && !replace)
      || !previewMatches(preview.detail, preview.row, preview.scope)) return;
    void run('apply', async () => {
      const request_id = preview.detail.request_id;
      const pending: RestoreExtension | undefined = preview.scope.include_dispatch || preview.scope.include_vertical
        ? { state: 'pending', message: '正在核对已选择的附加配置结果。' } : undefined;
      try {
        const response = await invoke<RestoreResult>('apply_config_restore', { confirmation: {
          request_id, confirmed: true, confirm_replacement: replacement && replace,
          include_network: false, ...preview.scope,
        } });
        if (!mounted.current) return;
        // 仅采信与预演相同的请求，回执错配时也只复查原请求。
        const match = response.request_id === request_id;
        const state = match ? response.state : 'uncertain';
        const fallback = state === 'applied' || state === 'pending' || state === 'uncertain' ? pending : undefined;
        observe(target.key, request_id, 'current', state, false, (match && response.extension) || fallback);
      } finally {
        if (mounted.current) setPreview(undefined);
      }
    });
  };

  const retryPreview = receipt?.state === 'not_found' || receipt?.state === 'not_accepted'
    || receipt?.state === 'uncertain' || receipt?.error;
  const disabled = Boolean(busy) || refreshAfterApply;
  return <Space orientation="vertical" size="middle" style={{ width: '100%', overflowWrap: 'anywhere' }}>
    <Space wrap>
      <Typography.Text strong>恢复目标</Typography.Text>
      {!ready ? '请在模块运维连接目标设备。恢复后请重连同一台下位机，再打开配置备份自动查询结果。' : target ? <>
        <Tag>{target.key.remote ? '平台远程' : '现场直连'}</Tag>
        {identity && <Typography.Text strong>{platformDeviceLabel(identity)}</Typography.Text>}
        <Typography.Text copyable>{target.key.device_id}</Typography.Text>
        {!target.key.remote && identity?.online === false && <Tag color="processing">下位机未连平台 · 上位机自动代传</Tag>}
        {!target.key.remote && identity?.online === true && <Tag>下位机已连接平台</Tag>}
        {!receipt?.polling && <Tag color={target.synchronized && !captureIncomplete(target) ? 'success' : 'warning'}>
          {target.synchronized ? (captureIncomplete(target) ? 'DSP 业务已备份 · 附加配置未采集完整' : '当前配置已备份')
            : target.has_backup ? '当前配置待同步' : '尚无首份备份'}
        </Tag>}
      </> : targetError ? <Typography.Text type="warning">
        {targetError.message} {targetError.retrying ? '正在重试读取目标。' : '请重连同一台下位机后刷新。'}
      </Typography.Text> : '正在核对设备身份与备份状态…'}
      {!preview && <Button size="small" disabled={disabled || waiting} onClick={() => {
        setRevision(value => value + 1);
        setTarget(undefined);
        setTargetError(undefined);
        setPage(backupDevices());
        clearReceipt();
        setError('');
      }}>刷新状态和历史</Button>}
    </Space>
    {target && <Typography.Text type={captureIncomplete(target) ? 'warning' : 'secondary'}>
      目标采集情况 · {captureSummary(target)}
    </Typography.Text>}
    {target && captureIncomplete(target) && <Typography.Text>{captureAdvice(target)}</Typography.Text>}
    {target?.last_backup_at_ms != null && <Typography.Text type="secondary">
      最近备份 {new Date(target.last_backup_at_ms).toLocaleString()}{target.last_via ? ' · ' + viaLabel(target.last_via) : ''}
    </Typography.Text>}
    {error && <Alert showIcon type="error" title={error} />}
    {preview && target ? <>
      <Alert type="warning" showIcon title={replacement ? '换机恢复预演' : '原机恢复预演'} description={
        <Space orientation="vertical" size={4}>
          <span>来源铭牌 {preview.detail.source_sn} · {preview.row.display_name} · {preview.row.device_id}</span>
          <span>来源版本 {new Date(preview.row.created_at_ms).toLocaleString()} · {preview.row.snapshot_id}</span>
          <span>目标铭牌 {preview.detail.target_sn} · {target.key.device_id}</span>
          <span>来源采集情况 · {captureSummary(preview.row)}</span>
          <strong>恢复前会核对并按需同步目标当前备份。确认后将重启下位机应用，采集、调节和远程连接将短时中断，请先确认现场允许停运。</strong>
        </Space>
      } />
      <RestoreChoices source={preview.row} target={target} disabled={disabled} scope={preview.scope}
        onChange={scope => {
          setPreview({ ...preview, scope, dirty: true });
          setReplace(false);
          setError('');
        }} />
      {preview.dirty ? <Alert type="info" showIcon
        title="恢复范围已改变，请更新预演后再确认。"
        description="勾选附加配置后，更新预演会先同步目标当前备份，并核对来源和目标的维护权限。"
        action={<Button type="primary" disabled={disabled} loading={busy === 'preview'}
          onClick={() => prepare(preview.row, preview.scope)}>更新预演</Button>} /> : <>
        <Typography.Text strong>预演结果</Typography.Text>
        {preview.detail.changes.length
          ? <ul style={{ margin: 0 }}>{preview.detail.changes.map((change, index) => <li key={index}>{change}</li>)}</ul>
          : <Typography.Text type="secondary">未发现 DSP 业务配置差异。</Typography.Text>}
        {preview.scope.include_dispatch ? <Typography.Text>
          {preview.detail.network_changed ? '专网拨号或自启配置有差异，将按来源恢复。' : '专网拨号及自启配置无差异。'}
        </Typography.Text> : preview.detail.network_changed && <Typography.Text type="secondary">
          未选择调度专网，保留目标的拨号及自启设置。
        </Typography.Text>}
        <Typography.Text type="danger">
          请核对来源版本和目标铭牌。预演十分钟内有效，仅在确认后覆盖所选范围。
        </Typography.Text>
      </>}
      {replacement && <Checkbox checked={replace} disabled={disabled || preview.dirty}
        onChange={event => setReplace(event.target.checked)}>已核对两台设备铭牌，确认换机恢复</Checkbox>}
      <Space>
        <Button danger type="primary" disabled={disabled || preview.dirty || (replacement && !replace)}
          loading={busy === 'apply'} onClick={apply}>确认恢复</Button>
        <Button disabled={disabled} onClick={() => setPreview(undefined)}>取消预演</Button>
      </Space>
      {busy === 'apply' && <Typography.Text type="secondary">
        {preview.scope.include_dispatch || preview.scope.include_vertical
          ? '正在核对恢复许可并等待 DSP 重启和附加配置写回，可能需要数分钟。请保持连接，勿重复操作。'
          : '正在核实目标当前配置备份和恢复许可，请勿重复操作。'}
      </Typography.Text>}
    </> : <>
      {target && <RestoreStatus key={receipt?.requestId ?? target.last_request_id ?? ''}
        receipt={receipt} savedId={target.last_request_id} disabled={disabled}
        onLookup={id => {
          if (running.current || refreshAfterApply || receipt?.polling || (waiting && id !== receipt?.requestId)) return;
          setError('');
          const previous = receipt?.requestId === id ? receipt : undefined;
          observe(target.key, id, 'manual', previous?.state, previous?.pendingSeen, previous?.extension);
        }} />}
      {!identifying && <BackupHistory key={revision + page.kind} page={page} onPage={setPage}
        targetId={target?.key.device_id} hasBackup={target?.has_backup}
        disabled={disabled} waiting={waiting} previewing={busy === 'preview'}
        previewLabel={retryPreview ? '重新预演' : '预演'} onPreview={prepare} />}
    </>}
  </Space>;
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
