import { useSyncExternalStore } from 'react';
import { Alert, Card, Tag, Typography } from 'antd';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { getModuleOpsMaintenance } from '../../utils/module-ops-maintenance';
import RemoteReadState from '../../components/RemoteReadState';
import { usePolledRead } from '../../components/remote/usePolledRead';
import { sshUiError } from '../../utils/remote-ssh-ui-error';
import SshWorkspace from './SshWorkspace';
import './index.css';


function RemoteOpsView({ platformAvailable, visible }: { platformAvailable: boolean; visible: boolean }) {
  const { pending, revision } = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const maintenance = usePolledRead(pending ? null : getModuleOpsMaintenance, revision);
  // 切换设备或无法核实维护凭据时禁止沿用旧目标。
  const settings = maintenance.error ? undefined : maintenance.data;
  const target = settings?.target ?? null;
  const profile = settings?.profile ?? null;
  const defaultAccount = settings?.platform_default_ssh_account;
  const sshAccount = profile?.ssh_account ?? defaultAccount;
  const targetKey = JSON.stringify([revision, target, sshAccount, profile?.auth_method]);
  const hasPassword = profile ? profile.auth_method === 'password' : Boolean(defaultAccount);
  const canOpen = hasPassword && (target?.mode === 'direct' || platformAvailable);

  return <div className="remote-ops-page">
    <Card size="small">
      <RemoteReadState label="模块运维设备维护凭据" compact
        loading={Boolean(pending) || (maintenance.loading && !settings)}
        error={maintenance.error && sshUiError(maintenance.error)} onRetry={maintenance.retry} />
      {target && <div className="remote-ops-controls">
        <Typography.Text type="secondary">模块运维当前连接</Typography.Text>
        <Tag>{target.mode === 'remote' ? '平台远程' : '直连'}</Tag>
        <Typography.Text className="remote-ops-identity">{target.mode === 'remote' ? target.device_id : target.manager_addr}</Typography.Text>
        {sshAccount && <>
          <Typography.Text type="secondary">SSH 账号</Typography.Text>
          <Typography.Text className="remote-ops-identity">{sshAccount}</Typography.Text>
          {defaultAccount && !profile && <Tag>{settings?.uses_packaged_default_ssh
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
