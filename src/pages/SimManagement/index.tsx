import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Card, Descriptions, Flex, Form, Input, InputNumber, Space, Spin, Switch, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { ConfigDraftContext } from '../../drafts/config-drafts';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import {
  asCellularError, getCellularTarget, readCellularDialer, saveCellularDialer,
  type CellularError, type CellularRead, type CellularTarget,
} from './api';
import CellularStatusCard from './CellularStatusCard';
import {
  createCellularDraft, isCurrentCellularResult, matchesCellularConfig, prepareCellularSave,
  type CellularConfigValues, type CellularDraft, type DirectCellularTarget,
} from './model';

const PAGE = '/sim-management';
const DRAFT_KEY = 'cellular-config';
const POLL_INTERVAL_MS = 4000;

function CellularConnectionError({ error }: { error: CellularError }) {
  const warning = ['unsupported', 'not_running', 'no_endpoint'].includes(error.code);
  return <Alert type={warning ? 'warning' : 'error'} showIcon title={error.message} />;
}

function CellularDevice({
  target,
  connection,
  onTargetChanged,
}: {
  target: DirectCellularTarget;
  connection: ReturnType<typeof getModuleOpsConnectionChange>;
  onTargetChanged: () => void;
}) {
  const { store } = useContext(ConfigDraftContext);
  const draftScope = JSON.stringify(['direct', target.manager_addr]);
  const [draft, setDraft] = useState(() => store.read<CellularDraft>(draftScope, PAGE, DRAFT_KEY));
  const [snapshot, setSnapshot] = useState<CellularRead | null>(null);
  const [readError, setReadError] = useState<CellularError | null>(null);
  const [saveError, setSaveError] = useState<CellularError | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const active = useRef(false);
  const reading = useRef(false);
  const writing = useRef(false);
  const operation = useRef(0);
  const config = snapshot?.config && 'Ok' in snapshot.config ? snapshot.config.Ok : null;
  const status = snapshot?.status && 'Ok' in snapshot.status ? snapshot.status.Ok : null;

  const current = useCallback((issued: number) => {
    const selected = active.current && connection === getModuleOpsConnectionChange() ? target : null;
    return isCurrentCellularResult(target, selected, issued, operation.current);
  }, [connection, target]);

  const clearDraft = useCallback(() => {
    store.clear(draftScope, PAGE, DRAFT_KEY);
    setDraft(undefined);
  }, [draftScope, store]);

  const refresh = useCallback(async () => {
    const issued = operation.current;
    if (reading.current || writing.current || !current(issued)) return;
    reading.current = true;
    try {
      const result = await readCellularDialer(target);
      if (!current(issued)) return;
      const retained = store.read<CellularDraft>(draftScope, PAGE, DRAFT_KEY);
      if (retained && 'Ok' in result.config && matchesCellularConfig(result.config.Ok, retained.values)) clearDraft();
      setReadError(null);
      setSnapshot(result);
    } catch (error) {
      if (!current(issued)) return;
      const failure = asCellularError(error);
      if (failure.code === 'target_changed') onTargetChanged();
      setSnapshot(null);
      setReadError(failure);
    } finally {
      reading.current = false;
    }
  }, [clearDraft, current, draftScope, onTargetChanged, store, target]);

  useEffect(() => {
    active.current = true;
    queueMicrotask(() => { void refresh(); });
    const timer = window.setInterval(() => { void refresh(); }, POLL_INTERVAL_MS);
    return () => {
      active.current = false;
      operation.current += 1;
      window.clearInterval(timer);
    };
  }, [refresh]);

  function changeDraft(values: CellularConfigValues, rebase = false) {
    if (!config || writing.current || !current(operation.current)) return;
    setSaved(false);
    setSaveError(null);
    if (matchesCellularConfig(config, values)) {
      clearDraft();
      return;
    }
    const next = createCellularDraft(config, rebase ? undefined : draft, values);
    store.write(draftScope, PAGE, DRAFT_KEY, next);
    setDraft(next);
  }

  async function submit() {
    if (!config || !draft || writing.current || !current(operation.current)) return;
    const result = prepareCellularSave(config, draft);
    if ('error' in result) {
      setSaveError({ code: 'invalid_config', message: result.error });
      return;
    }

    const issued = ++operation.current;
    writing.current = true;
    setSaving(true);
    setSaved(false);
    setSaveError(null);
    try {
      const savedConfig = await saveCellularDialer(target, result.request);
      if (!current(issued)) return;
      clearDraft();
      setSnapshot(previous => previous && ({ ...previous, config: { Ok: savedConfig } }));
      setSaved(true);
    } catch (error) {
      if (!current(issued)) return;
      const failure = asCellularError(error);
      if (failure.code === 'target_changed') onTargetChanged();
      setSaveError(failure);
    } finally {
      writing.current = false;
      if (current(issued)) {
        setSaving(false);
        void refresh();
      }
    }
  }

  const values = draft?.values ?? config;
  const configChanged = !!config && !!draft && draft.baseRevision !== config.revision;
  const configPending = !!config && !!status && config.revision !== status.config_revision;
  const statusError = snapshot?.status && 'Err' in snapshot.status ? snapshot.status.Err : null;
  const configError = snapshot?.config && 'Err' in snapshot.config ? snapshot.config.Err : null;

  return <>
    <Card size="small">
      <Flex justify="space-between" align="center" gap={12} wrap>
        <Space wrap><Tag color="blue">直连</Tag><Typography.Text copyable>{target.manager_addr}</Typography.Text></Space>
        <Button icon={<ReloadOutlined />} onClick={() => void refresh()} disabled={saving}>刷新</Button>
      </Flex>
    </Card>
    {readError && <CellularConnectionError error={readError} />}
    {!snapshot && !readError && <Card size="small"><Spin /> 正在读取下位机拨号配置与状态</Card>}
    {statusError && <CellularConnectionError error={statusError} />}
    {status && <CellularStatusCard status={status} />}
    {configError && configError.message !== statusError?.message && <CellularConnectionError error={configError} />}
    {config && values && <Card title="拨号配置" size="small">
      <Flex vertical gap={12}>
        {saved && <Alert type="success" showIcon title="下位机已保存拨号配置" />}
        {configPending && <Alert type="info" showIcon title="下位机正在应用已保存的配置" />}
        {!config.apn && <Alert type="info" showIcon title="下位机尚未配置 APN" />}
        {configChanged && <Alert type="warning" showIcon title="设备配置已变化，请核对下方已保存配置"
          action={<Space wrap>
            <Button size="small" onClick={() => changeDraft(values, true)}>沿用草稿</Button>
            <Button size="small" onClick={() => { clearDraft(); setSaveError(null); }}>放弃草稿</Button>
          </Space>} />}
        {saveError && <CellularConnectionError error={saveError} />}
        <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} items={[
          { key: 'enabled', label: '已保存拨号配置', children: config.enabled ? '已启用' : '已禁用' },
          { key: 'apn', label: '已保存 APN', children: config.apn || '未配置' },
          { key: 'probe', label: '已保存探测目标', children: config.probe_address ? `${config.probe_address}:${config.probe_port}` : '未配置' },
        ]} />
        <Form layout="vertical" onFinish={() => void submit()} disabled={saving} style={{ maxWidth: 600 }}>
          <Form.Item label="启用蜂窝拨号" htmlFor="cellular-enabled">
            <Switch id="cellular-enabled" checked={values.enabled} onChange={enabled => changeDraft({ ...values, enabled })} />
          </Form.Item>
          <Form.Item label="专网 APN" htmlFor="cellular-apn" required={values.enabled}>
            <Input id="cellular-apn" value={values.apn} onChange={event => changeDraft({ ...values, apn: event.target.value })} />
          </Form.Item>
          <Form.Item label="探测 IPv4 地址" htmlFor="cellular-address" extra="可选。仅填写现场授权进行 TCP 探测的专网端点。">
            <Input id="cellular-address" value={values.probe_address} onChange={event => changeDraft({ ...values, probe_address: event.target.value })} />
          </Form.Item>
          <Form.Item label="探测 TCP 端口" htmlFor="cellular-port">
            <InputNumber<number> id="cellular-port" value={values.probe_port || null} min={1} max={65535} precision={0}
              style={{ width: '100%' }} onChange={port => changeDraft({ ...values, probe_port: port ?? 0 })} />
          </Form.Item>
          <Space>
            <Button type="primary" htmlType="submit" loading={saving} disabled={!draft || configChanged}>保存并应用</Button>
            {draft && !configChanged && <Button onClick={() => { clearDraft(); setSaveError(null); }}>放弃草稿</Button>}
          </Space>
        </Form>
      </Flex>
    </Card>}
  </>;
}

function SimManagementView() {
  const connection = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [reload, setReload] = useState(0);
  const [selection, setSelection] = useState<{
    connection: typeof connection;
    reload: number;
    target?: CellularTarget;
    error?: CellularError;
  }>();
  const reloadTarget = useCallback(() => setReload(count => count + 1), []);
  const selected = !connection.pending && selection?.connection === connection && selection.reload === reload
    ? selection : null;

  useEffect(() => {
    if (connection.pending) return;
    let current = true;
    void getCellularTarget().then(target => {
      if (current) setSelection({ connection, reload, target });
    }).catch(error => {
      if (current) setSelection({ connection, reload, error: asCellularError(error) });
    });
    return () => { current = false; };
  }, [connection, reload]);

  return <Flex vertical gap={12} style={{ padding: 16, minWidth: 0 }}>
    {!selected && <Card size="small"><Spin /> 正在确认当前下位机连接</Card>}
    {selected?.error && <Alert type="error" showIcon title={selected.error.message}
      action={<Button size="small" onClick={reloadTarget}>重试</Button>} />}
    {selected?.target?.mode === 'remote' && <Alert type="info" showIcon
      title="SIM卡管理需要直连下位机" action={<Link to="/module-ops">前往模块运维</Link>} />}
    {selected?.target?.mode === 'direct' && <CellularDevice
      key={JSON.stringify([connection.revision, reload, selected.target.target])}
      target={selected.target.target} connection={connection} onTargetChanged={reloadTarget} />}
  </Flex>;
}

export default function SimManagement() {
  const { can } = useAppMode();
  if (!isPlatformDesktop() || !can('module.ops')) return null;
  return <SimManagementView />;
}
