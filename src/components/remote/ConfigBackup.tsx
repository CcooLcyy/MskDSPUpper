import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Checkbox, Drawer, Input, Space, Table, Tag, Typography } from 'antd';
import { HistoryOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { platformDeviceLabel, type PlatformDeviceIdentity } from '../../utils/platform-device-identity';
import { startReadPolling } from '../../utils/read-polling';
import { backupError, restoreBlocked, watchRestoreReceipt, type RestoreReceipt, type RestoreResult } from '../../utils/config-restore-receipt';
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
  last_via: RecordRow['via'] | null;
}

interface RecordRow extends PlatformDeviceIdentity {
  snapshot_id: string;
  byte_count: number;
  section_count: number;
  created_at_ms: number;
  via: 'direct' | 'relay';
  retired: boolean;
}

interface History {
  records: RecordRow[];
  has_more: boolean;
}

interface Preview {
  request_id: string;
  source_sn: string;
  target_sn: string;
  changes: string[];
  network_changed: boolean;
}

const viaLabel = (via: RecordRow['via']) => via === 'direct' ? '下位机直传' : '上位机代传';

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
  const [query, setQuery] = useState({ all: false, search: '', offset: 0 });
  const [history, setHistory] = useState<History>();
  const [historyError, setHistoryError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'preview' | 'apply'>();
  const [preview, setPreview] = useState<{ row: RecordRow; detail: Preview }>();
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
  const scopeId = !query.all && target ? target.key.device_id : '';
  useEffect(() => {
    if (identifying) return;
    let current = true;
    const filter = { device_id: scopeId, search: query.search, offset: query.offset };
    void invoke<History>('list_config_backups', { query: filter }).then(value => {
      if (current) setHistory(value);
    }).catch((reason: unknown) => { if (current) setHistoryError(backupError(reason)); });
    return () => { current = false; };
  }, [identifying, scopeId, query, revision]);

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
          setHistory(undefined);
          setHistoryError('');
          setQuery({ all: false, search: '', offset: 0 });
        } else if (refreshAfterApply || next.synchronized || next.has_backup !== target.has_backup
          || next.last_backup_at_ms !== target.last_backup_at_ms || next.last_via !== target.last_via) {
          setTarget(next);
          setHistoryError('');
          setQuery(previous => ({ ...previous, offset: 0 }));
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

  const updateQuery = (change: Partial<typeof query>) => {
    setHistory(undefined);
    setHistoryError('');
    setQuery(value => ({ ...value, ...change }));
  };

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
  const prepare = (row: RecordRow) => {
    if (!target || waiting || refreshAfterApply) return;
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
        updateQuery({ all: false, offset: 0 });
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
      <Space wrap>
        <Typography.Text strong>备份历史</Typography.Text>
        <Input.Search allowClear maxLength={128} placeholder="搜索名称、铭牌编号或设备 ID"
          style={{ width: 300 }} disabled={disabled} onSearch={search => {
            updateQuery({ search: search.trim(), offset: 0 });
          }} />
        {target && <Checkbox disabled={disabled} checked={query.all}
          onChange={event => updateQuery({ all: event.target.checked, offset: 0 })}>查看全部授权设备（换机）</Checkbox>}
        {query.all && <Typography.Text type="secondary">选择原设备的备份，恢复到上方目标机。</Typography.Text>}
      </Space>
      {target && !target.has_backup && !query.all && <Alert type="info" showIcon
        title="设备连接平台或上位机现场直连后会自动上传首份配置。上传完成前，本机没有可恢复的版本。" />}
      {historyError ? <Alert showIcon type="error" title={historyError} /> : <Table<RecordRow>
        size="small" pagination={false} loading={!history || busy === 'preview'} rowKey={row => JSON.stringify([row.device_id, row.snapshot_id])}
        dataSource={history?.records ?? []} locale={{ emptyText: '暂无符合条件的授权备份' }} scroll={{ x: 690 }}
        columns={[
          { title: '来源设备', render: (_, row) => <>
            <div>{platformDeviceLabel(row)} {row.retired && <Tag>已注销</Tag>}</div>
            <Typography.Text type="secondary" copyable>{row.device_id}</Typography.Text>
          </> },
          { title: '备份时间', width: 205, render: (_, row) => <>
            <div title={row.snapshot_id}>{new Date(row.created_at_ms).toLocaleString()}</div>
            <Typography.Text type="secondary">{viaLabel(row.via)}</Typography.Text>
          </> },
          { title: '内容', width: 106, render: (_, row) =>
            <span>{row.section_count} 项<br />{(row.byte_count / 1024).toFixed(1)} KiB</span> },
          { title: '恢复', width: 104, render: (_, row) => <Button size="small" disabled={!target || disabled || waiting}
            onClick={() => prepare(row)}>{retryPreview ? '重新预演' : '预演'}</Button> },
        ]} />}
      <Space>
        <Button disabled={!query.offset || disabled} onClick={() => updateQuery({ offset: Math.max(0, query.offset - 20) })}>上一页</Button>
        <span>第 {query.offset / 20 + 1} 页</span>
        <Button disabled={!history?.has_more || disabled} onClick={() => updateQuery({ offset: query.offset + 20 })}>下一页</Button>
      </Space>
      <Typography.Text type="secondary">预演只比较配置，不会写入设备。备份不要求铭牌编号，恢复前请在平台补齐来源和目标的编号。</Typography.Text>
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
