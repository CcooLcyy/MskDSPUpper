import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Form, Input, Modal, Segmented, Space, Spin, Switch, Tag, Typography, message } from 'antd';
import { KeyOutlined } from '@ant-design/icons';
import type { LowerUpdateSshAuth } from '../../adapters/types';
import {
  getModuleOpsConnectionChange,
  notifyModuleOpsConnectionChange,
  subscribeModuleOpsConnectionChange,
} from '../../utils/module-ops-connection';
import {
  clearModuleOpsMaintenance,
  getModuleOpsMaintenance,
  saveModuleOpsMaintenance,
  type ModuleOpsMaintenanceState,
} from '../../utils/module-ops-maintenance';

const SSH_USER = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const SSH_ACCOUNT = /^[A-Za-z_][A-Za-z0-9_-]*@[^@:\s/\\]+:(\d+)$/;
const AUTH_METHODS = [{ label: '密码', value: 'password' }, { label: '证书', value: 'certificate' }];

type MaintenanceFields = {
  sshAccount: string;
  authMethod?: LowerUpdateSshAuth['method'];
  sshPassword?: string;
  reuseSshPasswordForSudo: boolean;
  sudoPassword?: string;
};

function MaintenanceEditor({ revision, busy, onBusyChange, onSaved }: {
  revision: number;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSaved: (message: string) => void;
}) {
  const [form] = Form.useForm<MaintenanceFields>();
  const [settings, setSettings] = useState<ModuleOpsMaintenanceState>();
  const [editing, setEditing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const writing = useRef(false);
  const profile = settings?.profile;
  const remote = settings?.target.mode === 'remote';
  const selectedAccount = Form.useWatch('sshAccount', form);
  const chosenAuthMethod = Form.useWatch('authMethod', form);
  const passwordAuth = remote || (chosenAuthMethod ?? profile?.auth_method) !== 'certificate';
  const reusePassword = Form.useWatch('reuseSshPasswordForSudo', form)
    ?? profile?.reuse_ssh_password_for_sudo ?? true;

  useEffect(() => {
    let active = true;
    mounted.current = true;
    queueMicrotask(() => {
      if (!active || getModuleOpsConnectionChange().revision !== revision) return;
      void getModuleOpsMaintenance().then(value => {
        if (active) setSettings(value);
      }).catch(() => {
        if (active) setLoadFailed(true);
      });
    });
    return () => { active = false; mounted.current = false; };
  }, [loadAttempt, revision]);

  const run = async (operation: () => Promise<void>, success: string, failure: string) => {
    const isCurrent = () => mounted.current && getModuleOpsConnectionChange().revision === revision;
    if (busy || writing.current || !isCurrent()) return;
    writing.current = true;
    onBusyChange(true);
    setError('');
    form.setFieldsValue({ sshPassword: '', sudoPassword: '' });
    try {
      await operation();
      if (isCurrent()) onSaved(success);
      notifyModuleOpsConnectionChange();
    } catch {
      if (isCurrent()) setError(failure);
    } finally {
      writing.current = false;
      onBusyChange(false);
    }
  };

  if (loadFailed) {
    return <Alert type="error" showIcon title="无法读取当前设备的维护凭据"
      action={<Button size="small" onClick={() => { setLoadFailed(false); setLoadAttempt(value => value + 1); }}>重试</Button>} />;
  }
  if (!settings) return <Space><Spin size="small" />正在读取当前设备凭据</Space>;

  const { target } = settings;
  const defaultAccount = settings.platform_default_ssh_account;
  const usesPackagedDefault = settings.uses_packaged_default_ssh;
  const initialSshAccount = profile?.ssh_account ?? defaultAccount ?? settings.suggested_ssh_account ?? (remote ? 'megsky' : '');
  const canSaveSystemDefault = !remote && !profile && !usesPackagedDefault;
  const canUseDefaultPassword = canSaveSystemDefault && passwordAuth
    && (selectedAccount ?? initialSshAccount).trim() === defaultAccount;
  const save = (values: MaintenanceFields) => {
    const sshAccount = values.sshAccount.trim();
    const auth: LowerUpdateSshAuth = target.mode === 'remote' || values.authMethod !== 'certificate'
      ? { method: 'password', password: values.sshPassword ?? '' }
      : { method: 'certificate' };
    const useDefaultSshPassword = canSaveSystemDefault && sshAccount === defaultAccount
      && auth.method === 'password' && !auth.password;
    const reuseSshPasswordForSudo = auth.method === 'password' && values.reuseSshPasswordForSudo;
    return run(() => saveModuleOpsMaintenance({
      target,
      sshAccount,
      auth,
      sudoPassword: reuseSshPasswordForSudo ? '' : values.sudoPassword ?? '',
      reuseSshPasswordForSudo,
      ...(useDefaultSshPassword ? { useDefaultSshPassword } : {}),
    }), '已保存设备维护凭据', '保存凭据失败，请确认模块运维仍连接该设备并重新输入密码。');
  };

  return <>
    <Typography.Paragraph>
      <Space wrap>
        <Typography.Text strong>
          {target.mode === 'remote' ? `平台设备 ${target.device_id}` : `直连设备 ${target.manager_addr}`}
        </Typography.Text>
        <Tag color={profile || defaultAccount ? 'success' : 'default'}>
          {profile ? '已保存凭据' : usesPackagedDefault ? '随包默认凭据'
            : defaultAccount ? (remote ? '平台默认凭据' : '默认 SSH 凭据') : '未配置凭据'}
        </Tag>
      </Space>
    </Typography.Paragraph>
    {(remote || usesPackagedDefault) && defaultAccount && !editing ? <Space wrap>
      <Typography.Text>{remote ? 'SSH 用户名' : 'SSH 上传账号'} {defaultAccount}</Typography.Text>
      <Button onClick={() => setEditing(true)}>设置专用凭据</Button>
    </Space> : <Form form={form} layout="vertical" disabled={busy} autoComplete="off" initialValues={{
      sshAccount: initialSshAccount,
      authMethod: profile?.auth_method ?? 'password',
      reuseSshPasswordForSudo: profile?.reuse_ssh_password_for_sudo ?? true,
    }} onFinish={save} onValuesChange={changed => {
      if ('sshAccount' in changed || 'authMethod' in changed) form.setFieldsValue({ sshPassword: '', sudoPassword: '' });
      if ('reuseSshPasswordForSudo' in changed) form.setFieldValue('sudoPassword', '');
    }}>
      <Form.Item name="sshAccount" label={remote ? 'SSH 用户名' : 'SSH 上传账号'} rules={[{
        required: true, whitespace: true, message: remote ? '请输入 SSH 用户名' : '请输入 SSH 上传账号',
      }, {
        validator: async (_, value?: string) => {
          const account = value?.trim();
          if (!account) return;
          if (remote) {
            if (!SSH_USER.test(account)) throw new Error('请输入合法的 SSH 用户名');
          } else {
            const match = SSH_ACCOUNT.exec(account);
            if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) {
              throw new Error('请输入 user@设备地址:SSH端口 格式的上传账号');
            }
          }
        },
      }]}>
        <Input autoComplete="off" placeholder={remote ? undefined : 'user@设备地址:SSH端口'} />
      </Form.Item>
      {!remote && <Form.Item name="authMethod" label="SSH 认证方式"><Segmented options={AUTH_METHODS} /></Form.Item>}
      {passwordAuth && <Form.Item name="sshPassword" label="SSH 密码" preserve={false}
        rules={[{ required: !canUseDefaultPassword, message: '请输入 SSH 密码' }]}>
        <Input.Password autoComplete="new-password"
          placeholder={canUseDefaultPassword ? '使用系统默认 SSH 密码' : profile ? '修改凭据时请重新输入密码' : undefined} />
      </Form.Item>}
      {passwordAuth && <Form.Item name="reuseSshPasswordForSudo" label="sudo 使用 SSH 密码" valuePropName="checked">
        <Switch aria-label="sudo 使用 SSH 密码" />
      </Form.Item>}
      {(!passwordAuth || !reusePassword) && <Form.Item name="sudoPassword" label="独立 sudo 密码" preserve={false}
        rules={[{ required: true, message: '请输入 sudo 密码' }]}>
        <Input.Password autoComplete="new-password" />
      </Form.Item>}
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} />}
      <Space wrap>
        <Button type="primary" htmlType="submit" loading={busy}>保存凭据</Button>
        {profile && <Button danger onClick={() => void run(() => clearModuleOpsMaintenance(target),
          '已清除设备维护凭据', '清除凭据失败，请确认模块运维仍连接该设备。')}>清除已保存凭据</Button>}
      </Space>
    </Form>}
  </>;
}

export default function ModuleOpsMaintenance() {
  const connection = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [messageApi, contextHolder] = message.useMessage();

  return <>
    {contextHolder}
    <Button icon={<KeyOutlined />} disabled={connection.pending > 0} onClick={() => setOpen(true)}>设备维护凭据</Button>
    <Modal title="设备维护凭据" open={open} onCancel={() => setOpen(false)} closable={!busy}
      mask={{ closable: !busy }} keyboard={!busy} destroyOnHidden footer={null}
      styles={{ body: { maxHeight: 'calc(100vh - 180px)', overflowY: 'auto' } }}>
      {open && (connection.pending > 0
        ? <Space><Spin size="small" />正在确认当前设备</Space>
        : <MaintenanceEditor key={connection.revision} revision={connection.revision} busy={busy}
            onBusyChange={setBusy} onSaved={success => { messageApi.success(success); setOpen(false); }} />)}
    </Modal>
  </>;
}
