import { useEffect, useState, useSyncExternalStore } from 'react';
import { Alert, Card, Tag, Typography } from 'antd';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { getModuleOpsMaintenance, type ModuleOpsMaintenanceState } from '../../utils/module-ops-maintenance';
import { sshUiError } from '../../utils/remote-ssh-ui-error';
import SshWorkspace from './SshWorkspace';
import './index.css';

interface MaintenanceRead {
  revision: number;
  settings: ModuleOpsMaintenanceState | null;
  error: string;
}

function RemoteOpsView({ platformAvailable, visible }: { platformAvailable: boolean; visible: boolean }) {
  const { pending, revision } = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [maintenance, setMaintenance] = useState<MaintenanceRead | null>(null);

  useEffect(() => {
    if (pending) return;
    let current = true;
    let reading = false;
    async function loadMaintenance() {
      if (reading) return;
      reading = true;
      try {
        const settings = await getModuleOpsMaintenance();
        if (current) setMaintenance({ revision, settings, error: '' });
      } catch (error) {
        if (current) setMaintenance({ revision, settings: null, error: sshUiError(error) });
      } finally {
        reading = false;
      }
    }

    queueMicrotask(() => { if (current) void loadMaintenance(); });
    const interval = window.setInterval(() => { void loadMaintenance(); }, 10000);
    return () => {
      current = false;
      window.clearInterval(interval);
    };
  }, [pending, revision]);

  // 模块运维正在切换时，或新连接还未读到时，立即作废旧 SSH 目标。
  const selected = !pending && maintenance?.revision === revision ? maintenance : null;
  const target = selected?.settings?.target ?? null;
  const profile = selected?.settings?.profile ?? null;
  const defaultAccount = selected?.settings?.platform_default_ssh_account;
  const sshAccount = profile?.ssh_account ?? defaultAccount;
  const targetKey = JSON.stringify([revision, target, sshAccount, profile?.auth_method]);
  const hasPassword = profile ? profile.auth_method === 'password' : Boolean(defaultAccount);
  const canOpen = hasPassword && (target?.mode === 'direct' || platformAvailable);

  return <div className="remote-ops-page">
    <Card size="small">
      {!selected && <Typography.Text type="secondary">正在读取模块运维的设备维护凭据</Typography.Text>}
      {selected?.error && <Alert type="error" showIcon title={`读取模块运维设备维护凭据失败：${selected.error}`} />}
      {target && <div className="remote-ops-controls">
        <Typography.Text type="secondary">模块运维当前连接</Typography.Text>
        <Tag>{target.mode === 'remote' ? '平台远程' : '直连'}</Tag>
        <Typography.Text className="remote-ops-identity">{target.mode === 'remote' ? target.device_id : target.manager_addr}</Typography.Text>
        {sshAccount && <>
          <Typography.Text type="secondary">SSH 账号</Typography.Text>
          <Typography.Text className="remote-ops-identity">{sshAccount}</Typography.Text>
          {defaultAccount && !profile && <Tag>{selected?.settings?.uses_packaged_default_ssh
            ? '随包默认凭据' : target.mode === 'remote' ? '平台默认凭据' : '默认 SSH 凭据'}</Tag>}
        </>}
      </div>}
      {target?.mode === 'remote' && !platformAvailable && <Alert className="remote-ops-alert" type="warning" showIcon
        title="平台暂不可用，可在模块运维切换为直连" />}
      {target && !sshAccount && <Alert className="remote-ops-alert" type="info" showIcon
        title="请在模块运维的「设备维护凭据」配置 SSH 账号和密码" />}
      {profile?.auth_method === 'certificate' && <Alert className="remote-ops-alert" type="warning" showIcon
        title="远程运维需要使用设备密码登录，请在模块运维的「设备维护凭据」中配置" />}
    </Card>
    <SshWorkspace key={targetKey} target={target} canOpen={canOpen} visible={visible} />
  </div>;
}

export default function RemoteOps({ visible = true }: { visible?: boolean }) {
  const { snapshot } = usePlatformAuth();
  if (!isPlatformDesktop() || snapshot.phase !== 'authenticated') return null;

  return <RemoteOpsView platformAvailable={snapshot.status?.connection_state === 'online'} visible={visible} />;
}
