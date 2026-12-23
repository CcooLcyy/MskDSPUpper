import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Checkbox, Drawer, Input, Space, Table, Tag, Typography } from 'antd';
import { HistoryOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { platformDeviceLabel, type PlatformDeviceIdentity } from '../../utils/platform-device-identity';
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
  last_request_id?: string;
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

const outcomes = {
  uncertain: '回执未确认，请重连同一设备并查询结果，切勿重复恢复。',
  pending: '恢复待应用，设备可能正在重启。重连后请查询结果。',
  applied: '配置已应用并回读校验，请刷新模块并核对运行状态。',
  rolled_back: '恢复未完成，下位机已回滚，请核对原配置。',
  failed: '恢复失败，请核对设备状态和当前配置。',
  rollback_failed: '回滚失败，请停止配置操作并现场排查。',
};
interface RestoreResult { state: keyof typeof outcomes; request_id: string }

const showError = (error: unknown) => typeof error === 'string' && error.length < 256
  ? error : '操作未完成，请重新核实设备连接、登录权限及版本。';

function HistoryPanel({ ready, onBusy }: { ready: boolean; onBusy: (busy: boolean) => void }) {
  const [target, setTarget] = useState<Target>();
  const devices = usePlatformDevices(Boolean(target), target?.key.device_id);
  const identity = devices.data?.find(device => device.device_id === target?.key.device_id);
  const [targetError, setTargetError] = useState('');
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState({ all: false, search: '', offset: 0 });
  const [history, setHistory] = useState<History>();
  const [historyError, setHistoryError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'preview' | 'apply' | 'lookup'>();
  const [preview, setPreview] = useState<{ row: RecordRow; detail: Preview }>();
  const [replace, setReplace] = useState(false);
  const [network, setNetwork] = useState(false);
  const [requestId, setRequestId] = useState('');
  const [result, setResult] = useState<RestoreResult>();
  const mounted = useRef(false);
  const running = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; onBusy(false); };
  }, [onBusy]);

  useEffect(() => {
    if (!ready) return;
    let current = true;
    void invoke<Target>('get_config_backup_target').then(value => {
      if (!current) return;
      setTarget(value);
      setRequestId(value.last_request_id ?? '');
    }).catch((reason: unknown) => { if (current) setTargetError(showError(reason)); });
    return () => { current = false; };
  }, [ready, revision]);

  const identifying = ready && !target && !targetError;
  const scopeId = !query.all && target ? target.key.device_id : '';
  useEffect(() => {
    if (identifying) return;
    let current = true;
    const filter = { device_id: scopeId, search: query.search, offset: query.offset };
    void invoke<History>('list_config_backups', { query: filter }).then(value => {
      if (current) setHistory(value);
    }).catch((reason: unknown) => { if (current) setHistoryError(showError(reason)); });
    return () => { current = false; };
  }, [identifying, scopeId, query, revision]);

  // 首备在后台完成。打开抽屉时可能还没有历史，只刷新观察结果，不另起写请求。
  useEffect(() => {
    if (!target || target.synchronized || busy || preview || result) return;
    let current = true;
    let pending = false;
    const timer = window.setInterval(async () => {
      if (pending || running.current) return;
      pending = true;
      try {
        const next = await invoke<Target>('get_config_backup_target');
        if (!current || running.current) return;
        if (JSON.stringify(next.key) !== JSON.stringify(target.key)) {
          setTarget(undefined);
          setTargetError('设备已切换，请刷新状态和历史。');
          setRequestId('');
          setHistory(undefined);
        } else if (next.synchronized || next.has_backup !== target.has_backup) {
          setTarget(next);
          setHistoryError('');
          setQuery(previous => ({ ...previous, offset: 0 }));
        }
      } catch { /* 后台同步时设备可能正忙，下次轮询再核对。 */ }
      finally { pending = false; }
    }, 10000);
    return () => { current = false; window.clearInterval(timer); };
  }, [target, busy, preview, result]);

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
      if (mounted.current) setError(showError(reason));
    } finally {
      running.current = false;
      if (mounted.current) { setBusy(undefined); onBusy(false); }
    }
  };

  const prepare = (row: RecordRow) => {
    if (!target) return;
    void run('preview', async () => {
      setReplace(false);
      setNetwork(false);
      setResult(undefined);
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
      setRequestId(request_id);
      try {
        const response = await invoke<RestoreResult>('apply_config_restore', { confirmation: {
          request_id, confirmed: true, confirm_replacement: replacement && replace,
          include_network: !target.key.remote && preview.detail.network_changed && network,
        } });
        if (mounted.current) setResult(response);
      } finally {
        if (mounted.current) setPreview(undefined);
      }
    });
  };

  const lookup = () => {
    if (!target) return;
    void run('lookup', async () => {
      const response = await invoke<RestoreResult>('get_config_restore_result', {
        target: target.key, requestId: requestId.trim(),
      });
      if (mounted.current) setResult(response);
    });
  };
  const waiting = result?.state === 'pending' || result?.state === 'uncertain';
  const disabled = Boolean(busy);
  return <Space orientation="vertical" size="middle" style={{ width: '100%', overflowWrap: 'anywhere' }}>
    <Space wrap>
      <Typography.Text strong>恢复目标</Typography.Text>
      {!ready ? '请先连接目标设备，仍可浏览备份历史。' : target ? <>
        <Tag>{target.key.remote ? '平台远程' : '现场直连'}</Tag>
        {!preview && identity && <Typography.Text strong>{platformDeviceLabel(identity)}</Typography.Text>}
        <Typography.Text copyable>{target.key.device_id}</Typography.Text>
        {!result && <Tag color={target.synchronized ? 'success' : 'warning'}>
          {target.synchronized ? '当前配置已备份' : target.has_backup ? '当前配置待同步' : '尚无首份备份'}
        </Tag>}
      </> : targetError || '正在核对设备身份与备份状态…'}
      {!preview && <Button size="small" disabled={disabled} onClick={() => {
        setRevision(value => value + 1);
        setTarget(undefined);
        setTargetError('');
        updateQuery({ all: false, offset: 0 });
        setResult(undefined);
        setError('');
      }}>刷新状态和历史</Button>}
    </Space>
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
      <Typography.Text strong>配置差异</Typography.Text>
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
        确认后将先备份目标当前配置，再覆盖所选范围并重启下位机。请先核对双方铭牌，预演十分钟内有效。
      </Typography.Text>
      {replacement && <Checkbox checked={replace} disabled={disabled}
        onChange={event => setReplace(event.target.checked)}>已核对两台设备铭牌，确认换机恢复</Checkbox>}
      <Space>
        <Button danger type="primary" disabled={disabled || (replacement && !replace)}
          loading={busy === 'apply'} onClick={apply}>确认恢复</Button>
        <Button disabled={disabled} onClick={() => setPreview(undefined)}>取消预演</Button>
      </Space>
      {busy === 'apply' && <Typography.Text type="secondary">
        正在核实目标当前配置备份和恢复许可，请勿重复操作。请求 ID {preview.detail.request_id}
      </Typography.Text>}
    </> : <>
      {result && <Alert showIcon type={result.state === 'applied' ? 'success' : waiting ? 'warning' : 'error'}
        title={outcomes[result.state]} description={<Typography.Text copyable>{result.request_id}</Typography.Text>} />}
      {target && <Space wrap>
        <Typography.Text>恢复请求 ID</Typography.Text>
        <Input aria-label="恢复请求 ID" style={{ width: 330 }} value={requestId} disabled={disabled}
          placeholder="可粘贴原请求 ID" onChange={event => { setRequestId(event.target.value); setResult(undefined); }} />
        <Button disabled={disabled || !/^[0-9a-f]{32}$/.test(requestId.trim())}
          loading={busy === 'lookup'} onClick={lookup}>查询结果</Button>
      </Space>}
      <Space wrap>
        <Typography.Text strong>备份历史</Typography.Text>
        <Input.Search allowClear maxLength={128} placeholder="搜索名称、铭牌编号或设备 ID"
          style={{ width: 300 }} disabled={disabled} onSearch={search => {
            updateQuery({ search: search.trim(), offset: 0 });
          }} />
        {target && <Checkbox disabled={disabled} checked={query.all}
          onChange={event => updateQuery({ all: event.target.checked, offset: 0 })}>查看全部授权设备（换机）</Checkbox>}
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
            <Typography.Text type="secondary">{row.via === 'direct' ? '下位机直传' : '上位机代传'}</Typography.Text>
          </> },
          { title: '内容', width: 106, render: (_, row) =>
            <span>{row.section_count} 项<br />{(row.byte_count / 1024).toFixed(1)} KiB</span> },
          { title: '恢复', width: 88, render: (_, row) => <Button size="small" disabled={!target || disabled || waiting}
            onClick={() => prepare(row)}>预演</Button> },
        ]} />}
      <Space>
        <Button disabled={!query.offset || disabled} onClick={() => updateQuery({ offset: Math.max(0, query.offset - 20) })}>上一页</Button>
        <span>第 {query.offset / 20 + 1} 页</span>
        <Button disabled={!history?.has_more || disabled} onClick={() => updateQuery({ offset: query.offset + 20 })}>下一页</Button>
      </Space>
      <Typography.Text type="secondary">现场直连时自动代传。未补录编号仍能备份，恢复前需在平台补齐来源与目标铭牌编号。</Typography.Text>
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
    connection.revision, connectionKey, ready]);
  return <>
    <Button aria-label="配置备份" icon={<HistoryOutlined />} disabled={connection.pending > 0} onClick={() => setOpen(true)}>配置备份</Button>
    <Drawer title="配置备份与恢复" size="min(900px, 100vw)" open={open} onClose={() => setOpen(false)}
      rootClassName="config-backup-drawer" destroyOnHidden closable={!busy} keyboard={!busy} mask={{ closable: !busy }}>
      {open && !connection.pending && <HistoryPanel key={scope} ready={ready} onBusy={setBusy} />}
    </Drawer>
  </>;
}
