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
import { backupError, restoreBlocked, watchRestoreReceipt, type RestoreReceipt, type RestoreResult } from '../../utils/config-restore-receipt';
import BackupHistory from './BackupHistory';
import RestoreStatus from './RestoreStatus';
import { usePlatformDevices } from './usePlatformDevices';

interface TargetKey {
  session: string;
  generation: string;
  revision: string;
  remote: boolean;
  device_id: string;
}

interface Target {
  key: TargetKey;
  has_backup: boolean;
  synchronized: boolean;
  last_request_id?: string | null;
  last_backup_at_ms: number | null;
  last_via: BackupVersion['via'] | null;
}

interface Preview {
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
  const [preview, setPreview] = useState<{ row: BackupVersion; detail: Preview }>();
  const [replace, setReplace] = useState(false);
  const [network, setNetwork] = useState(false);
  const [receipt, setReceipt] = useState<RestoreReceipt>();
  const stopLookup = useRef<() => void>(undefined);
  const [refreshAfterApply, setRefreshAfterApply] = useState(false);
  const mounted = useRef(false);
  const running = useRef(false);

  const observe = useCallback((key: TargetKey, requestId: string, origin: RestoreReceipt['origin'],
    initial?: RestoreResult['state'], pendingSeen = false) => {
    stopLookup.current?.();
    stopLookup.current = watchRestoreReceipt({
      requestId, origin, initial, pendingSeen,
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
    if (!target || (target.synchronized && !refreshAfterApply) || busy || preview || receipt?.polling) return;
    let current = true;
    let pending = false;
    const update = async () => {
      if (pending || running.current) return;
      pending = true;
      try {
        const next = await invoke<Target>('get_config_backup_target');
        if (!current || running.current) return;
        if (!sameTarget(target.key, next.key, refreshAfterApply)) {
          setTarget(undefined);
          setTargetError({ message: '设备已切换，请重新确认恢复目标。', retrying: false });
          setReceipt(undefined);
          setPage(backupDevices());
        } else if (refreshAfterApply || next.synchronized || next.has_backup !== target.has_backup
          || next.last_backup_at_ms !== target.last_backup_at_ms || next.last_via !== target.last_via) {
          setTarget(next);
          // 目标首备完成只刷新本机历史，保留换机时的原设备与两级页码。
          setPage(previous => previous.kind === 'versions' && !previous.back
            ? backupVersions(next.key.device_id) : previous);
        }
      } catch (reason) {
        if (current && refreshAfterApply) setError(backupError(reason));
      } finally {
        pending = false;
        if (current && refreshAfterApply) setRefreshAfterApply(false);
      }
    };
    const timer = refreshAfterApply ? window.setTimeout(update, 0) : window.setInterval(update, 10000);
    return () => {
      current = false;
      if (refreshAfterApply) window.clearTimeout(timer);
      else window.clearInterval(timer);
    };
  }, [target, busy, preview, receipt?.polling, refreshAfterApply]);

  useEffect(() => {
    if (!preview) return;
    const timer = window.setTimeout(() => {
      if (!running.current) {
        setPreview(undefined);
        setError('预演已过期，请重新预演。');
      }
    }, 600000);
    return () => window.clearTimeout(timer);
  }, [preview]);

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
  const prepare = (row: BackupVersion) => {
    if (!target || waiting || refreshAfterApply) return;
    if (page.kind !== 'versions' || page.query.device_id !== row.device_id) return;
    void run('preview', async () => {
      setReplace(false);
      setNetwork(false);
      clearReceipt();
      const detail = await invoke<Preview>('preview_config_restore', { selection: {
        target: target.key, source_device_id: row.device_id, snapshot_id: row.snapshot_id,
      } });
      if (mounted.current) setPreview({ row, detail });
    });
  };

  const replacement = Boolean(preview && target && preview.row.device_id !== target.key.device_id);
  const apply = () => {
    if (!preview || !target || (replacement && !replace)) return;
    void run('apply', async () => {
      const request_id = preview.detail.request_id;
      try {
        const response = await invoke<RestoreResult>('apply_config_restore', { confirmation: {
          request_id, confirmed: true, confirm_replacement: replacement && replace,
          include_network: !target.key.remote && preview.detail.network_changed && network,
        } });
        if (!mounted.current) return;
        // 仅采信与预演相同的请求，回执错配时也只复查原请求。
        observe(target.key, request_id, 'current', response.request_id === request_id ? response.state : 'uncertain');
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
        {!receipt?.polling && <Tag color={target.synchronized ? 'success' : 'warning'}>
          {target.synchronized ? '当前配置已备份' : target.has_backup ? '当前配置待同步' : '尚无首份备份'}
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
          <strong>确认后先备份目标当前配置，再重启下位机应用进程。采集、调节和远程连接将短时中断，请先确认现场允许停运。</strong>
        </Space>
      } />
      <Typography.Text strong>目标机业务配置的变化</Typography.Text>
      {preview.detail.changes.length
        ? <ul style={{ margin: 0 }}>{preview.detail.changes.map((change, index) => <li key={index}>{change}</li>)}</ul>
        : <Typography.Text type="secondary">未发现业务配置差异。</Typography.Text>}
      <Typography.Text>
        范围包括 DSP 业务及自身管理的平台接入、普通外网、SSH 和蜂窝设置。
        不含宿主机独立静态地址、纵密脚本及纵密装置内部设置。目标机身份和接入凭据保持不变。
      </Typography.Text>
      <Typography.Text>
        {preview.detail.network_changed ? '网络设置有差异。' : '网络设置无差异。'}
        {target.key.remote ? '远程恢复始终保留目标网络。' : '默认保留目标网络。'}
      </Typography.Text>
      {!target.key.remote && preview.detail.network_changed && <Checkbox checked={network} disabled={disabled}
        onChange={event => setNetwork(event.target.checked)}>同时恢复网络设置，可能导致现场连接中断</Checkbox>}
      <Typography.Text type="danger">
        请核对来源版本和目标铭牌。预演十分钟内有效，仅在确认后覆盖所选范围。
      </Typography.Text>
      {replacement && <Checkbox checked={replace} disabled={disabled}
        onChange={event => setReplace(event.target.checked)}>已核对两台设备铭牌，确认换机恢复</Checkbox>}
      <Space>
        <Button danger type="primary" disabled={disabled || (replacement && !replace)}
          loading={busy === 'apply'} onClick={apply}>确认恢复</Button>
        <Button disabled={disabled} onClick={() => setPreview(undefined)}>取消预演</Button>
      </Space>
      {busy === 'apply' && <Typography.Text type="secondary">
        正在核实目标当前配置备份和恢复许可，请勿重复操作。
      </Typography.Text>}
    </> : <>
      {target && <RestoreStatus key={receipt?.requestId ?? target.last_request_id ?? ''}
        receipt={receipt} savedId={target.last_request_id} disabled={disabled}
        onLookup={id => {
          if (running.current || refreshAfterApply || receipt?.polling || (waiting && id !== receipt?.requestId)) return;
          setError('');
          const previous = waiting && receipt?.requestId === id ? receipt : undefined;
          observe(target.key, id, 'manual', previous?.state, previous?.pendingSeen);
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
