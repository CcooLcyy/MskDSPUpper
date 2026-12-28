import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Descriptions, Modal, Space, Typography } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { api, type Iec104LinkInfo } from '../../adapters';
import { useAppMode } from '../../offline/app-mode-context';
import { getAppMode } from '../../offline/mode';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText } from '../../utils/runtime-restart';
import {
  activeModeLabel, applyCommunicationMode, communicationModeLabel, modeDeviceLabel, sameModeTarget,
  type ModeAction, type ModeDevice,
} from './communication-mode';

export interface ModeRequest {
  link: Iec104LinkInfo;
  action: ModeAction;
  revision: number;
}

interface Props {
  request: ModeRequest;
  current: Iec104LinkInfo;
  ready: boolean;
  onWriting: (writing: boolean) => void;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}

export default function CommunicationModeDialog({ request, current, ready, onWriting, onRefresh, onClose }: Props) {
  const { link, action, revision } = request;
  const { can, desktopRuntime, switching } = useAppMode();
  const connection = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [device, setDevice] = useState('');
  const [identityError, setIdentityError] = useState('');
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const submitting = useRef(false);
  const active = useRef(false);
  const sameDevice = connection.revision === revision && !connection.pending && !switching
    && can('runtime.control') && current.runtime_generation === link.runtime_generation;
  const unchanged = sameDevice && sameModeTarget(link, current);
  const isCurrent = () => active.current && getAppMode() === 'online'
    && getModuleOpsConnectionChange().revision === revision && !getModuleOpsConnectionChange().pending;
  const disabled = !ready || !unchanged || !device || !!identityError || sending || !!result;

  useLayoutEffect(() => {
    active.current = sameDevice;
    return () => { active.current = false; };
  }, [sameDevice]);
  useEffect(() => {
    if (!sameDevice) return;
    let cancelled = false;
    queueMicrotask(async () => {
      if (cancelled || getAppMode() !== 'online' || getModuleOpsConnectionChange().revision !== revision) return;
      try {
        const label = desktopRuntime
          ? modeDeviceLabel(await invoke<ModeDevice>('remote_connection_status'), link.runtime_generation)
          : '浏览器模拟 · 不向设备发送';
        if (!cancelled) setDevice(label);
      } catch (cause) {
        if (!cancelled) setIdentityError(formatErrorText(cause));
      }
    });
    return () => { cancelled = true; };
  }, [desktopRuntime, link.runtime_generation, revision, sameDevice]);

  const close = () => { if (!submitting.current) onClose(); };
  const refresh = async () => {
    if (!isCurrent() || !sameDevice || refreshing) return;
    setRefreshing(true);
    try { await onRefresh(); }
    finally { setRefreshing(false); }
  };
  const submit = async () => {
    if (disabled || submitting.current || !isCurrent()) return;
    submitting.current = true;
    setSending(true);
    onWriting(true);
    try {
      const text = await applyCommunicationMode(link, action.mode, api.iec104SetCommunicationMode);
      if (isCurrent()) setResult({ ok: true, text });
    } catch (cause) {
      if (isCurrent()) setResult({ ok: false, text: formatErrorText(cause) });
    } finally {
      // 回执中断也只刷新原连接；直到本次写完才允许下一次人工确认。
      try { if (isCurrent()) await onRefresh(); }
      finally {
        submitting.current = false;
        onWriting(false);
        setSending(false);
      }
    }
  };

  const showModes = ready && sameDevice && !sending && !refreshing;
  const pending = sending || refreshing ? '正在核对…' : '未确认';
  return <Modal
    open centered width={400} style={{ maxWidth: 'calc(100vw - 16px)' }}
    title={<span className="iec104-mode-title">{action.label} · {link.config?.conn_name}</span>}
    mask={{ closable: false }} keyboard={!sending} closable={!sending} onCancel={close}
    focusable={{ focusTriggerAfterClose: false }}
    afterOpenChange={open => { if (open) cancelRef.current?.focus({ preventScroll: true }); }}
    footer={<Space wrap>
      {!result && <Button type="primary" loading={sending} disabled={disabled} onClick={() => void submit()}>
        确认写入{communicationModeLabel(action.mode)}
      </Button>}
      {result && (!result.ok || !ready) && sameDevice && <Button loading={refreshing} disabled={sending} onClick={() => void refresh()}>
        刷新状态
      </Button>}
      <Button ref={cancelRef} autoFocus disabled={sending} onClick={close}>{result || sending ? '关闭' : '取消'}</Button>
    </Space>}
  >
    <Space orientation="vertical" size={12} style={{ width: '100%' }}>
      <Descriptions size="small" column={1} colon={false}>
        <Descriptions.Item label="目标 DSP">{device || (identityError ? '未确认' : '正在核对设备…')}</Descriptions.Item>
        <Descriptions.Item label="IEC104 连接">{link.config?.conn_name}（ID {link.conn_id}）</Descriptions.Item>
        <Descriptions.Item label="配置模式">{showModes ? communicationModeLabel(current.config?.communication_mode) : pending}</Descriptions.Item>
        <Descriptions.Item label="当前运行模式">{showModes ? activeModeLabel(current.mode_status) : pending}</Descriptions.Item>
      </Descriptions>
      {!sameDevice ? <Alert type="warning" showIcon title="设备连接已变化，请在原设备核对通信模式。" />
        : identityError ? <Alert type="error" showIcon title="无法核对目标设备" description={identityError} />
        : result ? <Alert showIcon type={result.ok ? 'success' : 'warning'} title={result.text}
            description={!result.ok && '请核对原设备。刷新只查询状态，不会重复写入。'} />
        : !ready || !unchanged ? <Alert type="warning" showIcon title="连接状态或模式已变化，请关闭后重新核对。" />
        : <Typography.Text>
          核对期间 TCP 状态可能变化。提交时若有 TCP 会话，下位机立即切换并保存配置，无会话时只保存配置。
          后续连接从保存的模式开始。切换不会启停链路或主动断开 TCP。
          {action.mode === 0 && '后续遇到符合条件的异常仍会自动进入兼容模式。'}
        </Typography.Text>}
    </Space>
  </Modal>;
}
