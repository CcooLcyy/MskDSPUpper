import { useEffect, useState, useSyncExternalStore } from 'react';
import { Alert, Card, InputNumber, Tag, Typography } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { validateManagerAddress } from '../../utils/network';
import { sshUiError } from '../../utils/remote-ssh-ui-error';
import SshWorkspace from './SshWorkspace';
import type { SshTarget } from './SshWorkspace';
import './index.css';

interface ConnectionStatus {
  remote: boolean;
  device_id: string | null;
  endpoint: string | null;
  active: boolean;
  manager_addr: string;
}

interface ConnectionRead {
  revision: number;
  status: ConnectionStatus | null;
  error: string;
}

function RemoteOpsView({ platformAvailable }: { platformAvailable: boolean }) {
  const { pending, revision } = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [connection, setConnection] = useState<ConnectionRead | null>(null);
  const [port, setPort] = useState<number | null>(10022);

  useEffect(() => {
    if (pending) return;
    let current = true;
    let reading = false;
    async function loadConnection() {
      if (reading) return;
      reading = true;
      try {
        const status = await invoke<ConnectionStatus>('remote_connection_status');
        if (current) setConnection({ revision, status, error: '' });
      } catch (error) {
        if (current) setConnection({ revision, status: null, error: sshUiError(error) });
      } finally {
        reading = false;
      }
    }

    queueMicrotask(() => { if (current) void loadConnection(); });
    const interval = window.setInterval(() => { void loadConnection(); }, 10000);
    return () => {
      current = false;
      window.clearInterval(interval);
    };
  }, [pending, revision]);

  // 模块运维正在切换时，或新连接还未读到时，立即作废旧 SSH 目标。
  const selected = !pending && connection?.revision === revision ? connection : null;
  const status = selected?.status;
  const directAddress = status && !status.remote ? validateManagerAddress(status.manager_addr) : null;
  const host = directAddress?.ok ? directAddress.normalized.split(':')[0] : '';
  let target: SshTarget | null = null;
  if (status?.remote) {
    if (status.active && status.device_id) {
      target = { mode: 'remote', device_id: status.device_id };
    }
  } else if (host && port !== null && Number.isInteger(port) && port >= 1 && port <= 65535) {
    target = { mode: 'direct', host, port };
  }

  const targetKey = JSON.stringify([revision, status?.endpoint, target]);
  const canOpen = target?.mode === 'direct' || platformAvailable;

  return <div className="remote-ops-page">
    <Card size="small">
      {!selected && <Typography.Text type="secondary">正在读取模块运维的连接</Typography.Text>}
      {selected?.error && <Alert type="error" showIcon title={`读取模块运维连接失败：${selected.error}`} />}
      {status && <div className="remote-ops-controls">
        <Typography.Text type="secondary">模块运维当前连接</Typography.Text>
        <Tag>{status.remote ? '平台远程' : '直连'}</Tag>
        <Typography.Text>{status.remote ? status.device_id : host}</Typography.Text>
        {!status.remote && host && <>
          <label htmlFor="remote-ops-ssh-port">SSH 端口</label>
          <InputNumber<number> id="remote-ops-ssh-port" aria-label="SSH 端口" min={1} max={65535} precision={0}
            value={port} onChange={setPort} className="remote-ops-port" />
        </>}
      </div>}
      {status?.remote && (!platformAvailable || !target) && <Alert className="remote-ops-alert" type="warning" showIcon
        title={platformAvailable ? '请先在模块运维连接目标设备' : '平台暂不可用，可在模块运维切换为直连'} />}
      {status && !status.remote && !host && <Alert className="remote-ops-alert" type="warning" showIcon title="请先在模块运维连接目标设备" />}
    </Card>
    <SshWorkspace key={targetKey} target={target} canOpen={canOpen} />
  </div>;
}

export default function RemoteOps() {
  const { snapshot } = usePlatformAuth();
  if (!isPlatformDesktop() || snapshot.phase !== 'authenticated') return null;

  return <RemoteOpsView platformAvailable={snapshot.status?.connection_state === 'online'} />;
}
