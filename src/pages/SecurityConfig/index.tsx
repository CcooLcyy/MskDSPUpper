import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Modal,
  message,
  Segmented,
  Select,
  Space,
  Switch,
  Tag,
} from 'antd';
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseCircleFilled,
  FileTextOutlined,
  LoadingOutlined,
  MinusCircleOutlined,
  PlayCircleOutlined,
} from '@ant-design/icons';
import './index.css';
import { api } from '../../adapters';
import type {
  LowerUpdateRemoteTarget,
  VerticalSecurityDeployResult,
  VerticalSecurityStatusRequest,
  VerticalSecurityStatusResult,
  VerticalSecurityStepResult,
  VerticalSecurityStepState,
} from '../../adapters';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import {
  buildVerticalSecurityScript,
  deployVerticalSecurityScript,
  isValidIpv4Address,
} from '../../utils/vertical-security-script';
import { clearSecurityDspConnection, getSecurityDspTarget, rememberSecurityDspConnection } from '../../utils/vertical-security-auto-config';
import { getSecurityExecutionOutcome } from '../../utils/vertical-security-execution';
import { lowerUpdateCredentialCoordinator } from '../../utils/lower-update-connection';

type SecurityAuthMethod = 'password' | 'certificate';

type SecurityConfigValues = {
  device?: string;
  uploadAccount: string;
  installDir: string;
  authMethod: SecurityAuthMethod;
  sshPassword?: string;
  remoteSshUser?: string;
  remoteSshPassword?: string;
  remoteSudoPassword?: string;
  reuseSshPasswordForSudo: boolean;
  sudoPassword?: string;
  localRtuAddress: string;
  localSecurityAddress: string;
  localGatewayAddress: string;
  remoteRtuAddress: string;
  remoteSecurityAddress: string;
  remoteGatewayAddress: string;
};

type ModuleOpsConnection =
  | { mode: 'direct' }
  | { mode: 'remote'; target: LowerUpdateRemoteTarget; name: string; unavailableReason?: string };

type ModuleOpsConnectionView = {
  revision: number;
  connection?: ModuleOpsConnection;
  error?: string;
};

type PlatformDevice = {
  device_id: string;
  display_name: string;
  online: boolean;
  allow_ssh: boolean;
  services: string[];
};

const DIRECT_CONNECTION: ModuleOpsConnection = { mode: 'direct' };
const SSH_USER_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const ADDRESS_RULES = [
  { required: true, whitespace: true, message: '请输入地址' },
  {
    validator: (_rule: unknown, value: string | undefined) => {
      if (!value?.trim()) {
        return Promise.resolve();
      }
      return isValidIpv4Address(value)
        ? Promise.resolve()
        : Promise.reject(new Error('请输入合法 IPv4 地址'));
    },
  },
];
const DEVICE_OPTIONS = [{ value: 'MskDSP', label: 'MskDSP' }];
const DEVICE_CONNECTION_DEFAULTS: Record<string, Partial<SecurityConfigValues>> = {
  MskDSP: {
    uploadAccount: 'megsky@192.168.1.219:10022',
    authMethod: 'password',
    reuseSshPasswordForSudo: true,
  },
};
const SCRIPT_PREVIEW_FIELDS: Array<keyof SecurityConfigValues> = [
  'device',
  'localRtuAddress',
  'localSecurityAddress',
  'localGatewayAddress',
  'remoteRtuAddress',
  'remoteSecurityAddress',
  'remoteGatewayAddress',
];
const STATUS_POLL_INTERVAL_MS = 2000;
const EXECUTION_STEPS = [
  { id: 'precheck', name: '系统预检查' },
  { id: 'forwarding', name: '业务 IPv4 转发' },
  { id: 'local_security', name: '107 本地纵密链路' },
  { id: 'ppp_policy', name: '107 PPP 分流' },
  { id: 'local_rtu', name: '108 本地 RTU 链路' },
  { id: 'ppp0_wait', name: 'PPP 链路' },
  { id: 'remote_security_route', name: '远程纵密路由' },
  { id: 'dnat', name: 'DNAT 规则' },
  { id: 'snat', name: 'SNAT 规则' },
  { id: 'conntrack', name: '连接跟踪超时' },
  { id: 'save_config', name: '配置保存' },
] as const;

type ExecutionStepState = VerticalSecurityStepState | 'pending';

const STEP_STATE_PRESENTATION: Record<ExecutionStepState, {
  label: string;
  color: string;
  icon: React.ReactNode;
}> = {
  pending: {
    label: '待执行',
    color: 'default',
    icon: <MinusCircleOutlined />,
  },
  running: {
    label: '执行中',
    color: 'processing',
    icon: <LoadingOutlined spin />,
  },
  waiting: {
    label: '等待中',
    color: 'warning',
    icon: <ClockCircleOutlined />,
  },
  success: {
    label: '成功',
    color: 'success',
    icon: <CheckCircleFilled />,
  },
  failed: {
    label: '失败',
    color: 'error',
    icon: <CloseCircleFilled />,
  },
};

function formatStepTimestamp(timestamp: number): string {
  if (!timestamp) {
    return '--';
  }

  const milliseconds = timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) {
    return '--';
  }
  return date.toLocaleString('zh-CN', { hour12: false });
}

const SecurityConfig: React.FC = () => {
  const [form] = Form.useForm<SecurityConfigValues>();
  const [messageApi, contextHolder] = message.useMessage();
  const desktop = isPlatformDesktop();
  const targetChange = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [connectionView, setConnectionView] = useState<ModuleOpsConnectionView>();
  const currentView = !targetChange.pending && connectionView?.revision === targetChange.revision
    ? connectionView : undefined;
  const moduleConnection = desktop ? currentView?.connection : DIRECT_CONNECTION;
  const remote = moduleConnection?.mode === 'remote' ? moduleConnection : undefined;
  const isDirect = moduleConnection?.mode === 'direct';
  const connectionHint = currentView?.error ?? remote?.unavailableReason;
  const [initialTarget] = useState(getSecurityDspTarget);
  const selectedDevice = Form.useWatch('device', form);
  const uploadAccount = Form.useWatch('uploadAccount', form) ?? '';
  const authMethod = Form.useWatch('authMethod', form) ?? 'password';
  const sshPassword = Form.useWatch('sshPassword', form) ?? '';
  const reuseSshPasswordForSudo = Form.useWatch('reuseSshPasswordForSudo', form) ?? true;
  const [isGenerating, setIsGenerating] = useState(false);
  const [deployment, setDeployment] = useState<{ result: VerticalSecurityDeployResult; remoteName?: string } | null>(null);
  const deployResult = deployment?.result;
  const deployedRemoteName = deployment?.remoteName;
  const [executionStatus, setExecutionStatus] = useState<VerticalSecurityStatusResult | null>(null);
  const [statusQueryError, setStatusQueryError] = useState<string | null>(null);
  const [isPollingStatus, setIsPollingStatus] = useState(false);
  const [connectionOptionsOpen, setConnectionOptionsOpen] = useState(false);
  const [scriptPreview, setScriptPreview] = useState<string | null>(null);
  const statusPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusPollGenerationRef = useRef(0);
  const mountedRef = useRef(false);
  const deploymentGenerationRef = useRef(0);
  const [credentialReadRevision, setCredentialReadRevision] = useState(0);
  const credentialStateRef = useRef({ revision: 0, sshEdited: false, sudoEdited: false });

  useEffect(() => {
    if (!desktop || targetChange.pending) return;
    let current = true;
    const revision = targetChange.revision;
    async function loadConnection() {
      try {
        const status = await invoke<{
          remote: boolean; device_id: string | null; endpoint: string | null; active: boolean;
        }>('remote_connection_status');
        if (!current) return;
        if (!status.remote) {
          setConnectionView({ revision, connection: DIRECT_CONNECTION });
          return;
        }
        if (!status.device_id || !status.endpoint) throw new Error('当前平台设备身份不完整');
        const devices = await invoke<PlatformDevice[]>('remote_list_devices');
        if (!current) return;
        const device = devices.find(item => item.device_id === status.device_id);
        const unavailableReason = !status.active || !device?.online
          ? '平台设备离线或连接已失效，请在模块运维重新连接。'
          : !device.allow_ssh || !device.services.includes('ssh')
            ? '当前平台设备未开放或未授权 SSH。'
            : undefined;
        setConnectionView({ revision, connection: {
          mode: 'remote', target: { endpoint: status.endpoint, device_id: status.device_id },
          name: device?.display_name || status.device_id, unavailableReason,
        } });
      } catch (error) {
        if (!current) return;
        console.warn('[DSP 纵密网络配置] 无法读取模块运维连接', error);
        setConnectionView({ revision, error: '无法确认模块运维连接，请返回模块运维检查后重试。' });
      }
    }
    void loadConnection();
    return () => { current = false; };
  }, [desktop, targetChange]);

  useEffect(() => {
    form.setFieldsValue({ remoteSshUser: '', remoteSshPassword: '', remoteSudoPassword: '' });
  }, [form, remote?.target.endpoint, remote?.target.device_id]);

  useEffect(() => {
    // Form 初次挂载尚未发布字段，不以这个瞬时空值清除已有目标。
    if (!isDirect || !selectedDevice) return;
    try {
      rememberSecurityDspConnection({ upload_account: uploadAccount, auth: authMethod === 'certificate'
        ? { method: 'certificate' } : { method: 'password', password: sshPassword } });
    } catch {
      messageApi.warning('无法关联 DSP 连接，请检查本地存储；自动配置前需要重新填写连接信息。');
    }
  }, [isDirect, selectedDevice, uploadAccount, authMethod, sshPassword, messageApi]);

  useEffect(() => {
    const account = uploadAccount.trim();
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)@([^@:\s]+):(\d+)$/.exec(account);
    if (!isDirect || !selectedDevice || !match || Number(match[3]) < 1 || Number(match[3]) > 65535) return;
    const needsSsh = authMethod === 'password';
    const needsSudo = !needsSsh || !reuseSshPasswordForSudo;

    let cancelled = false;
    const state = credentialStateRef.current;
    const revision = state.revision;
    const savedRevision = lowerUpdateCredentialCoordinator.revision(account);
    const isCurrent = () => !cancelled && state.revision === revision
      && lowerUpdateCredentialCoordinator.revision(account) === savedRevision;

    // 读取现有系统凭据；迟到结果不得覆盖手工输入或带到其他目标。
    void api.getLowerUpdateCredentials(account).then(credentials => {
      if (!isCurrent()) return;
      const fields: Partial<SecurityConfigValues> = {};
      if (needsSsh && !state.sshEdited && !form.getFieldValue('sshPassword') && credentials?.ssh_password) {
        fields.sshPassword = credentials.ssh_password;
      }
      if (needsSudo && !state.sudoEdited && !form.getFieldValue('sudoPassword') && credentials?.sudo_password) {
        fields.sudoPassword = credentials.sudo_password;
      }
      form.setFieldsValue(fields);
    }).catch(() => {
      if (isCurrent()) messageApi.warning('读取已保存密码失败，请手动输入');
    });
    return () => { cancelled = true; };
  }, [isDirect, selectedDevice, uploadAccount, authMethod, reuseSshPasswordForSudo, credentialReadRevision, form, messageApi]);

  const clearConnectionCredentials = () => {
    const state = credentialStateRef.current;
    state.revision += 1;
    state.sshEdited = false;
    state.sudoEdited = false;
    form.setFieldsValue({ sshPassword: '', sudoPassword: '' });
  };

  const handleValuesChange = (changed: Partial<SecurityConfigValues>) => {
    const state = credentialStateRef.current;
    if ('uploadAccount' in changed || 'authMethod' in changed || 'device' in changed || 'remoteSshUser' in changed) {
      deploymentGenerationRef.current += 1;
      setIsGenerating(false);
      stopStatusPolling(); setDeployment(null); setExecutionStatus(null); setStatusQueryError(null);
    }
    if ('remoteSshUser' in changed) form.setFieldsValue({ remoteSshPassword: '', remoteSudoPassword: '' });
    if ('uploadAccount' in changed || 'authMethod' in changed) {
      clearConnectionCredentials();
    } else if ('reuseSshPasswordForSudo' in changed) {
      state.revision += 1;
      state.sudoEdited = false;
      form.setFieldsValue({ sudoPassword: '', remoteSudoPassword: '' });
    }
    // 清空也算手工编辑，后续读取不能重新填回被用户删除的内容。
    if ('sshPassword' in changed) state.sshEdited = true;
    if ('sudoPassword' in changed) state.sudoEdited = true;
  };

  const executionOutcome = useMemo(
    () => getSecurityExecutionOutcome(executionStatus, EXECUTION_STEPS.map(step => step.id), Boolean(statusQueryError)),
    [executionStatus, statusQueryError],
  );
  const executionSteps = useMemo(() => {
    const resultsById = new Map(
      executionStatus?.steps.map((step) => [step.step_id, step]) ?? [],
    );
    return EXECUTION_STEPS.map((step) => ({
      ...step,
      result: resultsById.get(step.id),
    }));
  }, [executionStatus]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      deploymentGenerationRef.current += 1;
      statusPollGenerationRef.current += 1;
      if (statusPollTimerRef.current !== null) clearTimeout(statusPollTimerRef.current);
    };
  }, []);

  const stopStatusPolling = () => {
    statusPollGenerationRef.current += 1;
    if (statusPollTimerRef.current !== null) {
      clearTimeout(statusPollTimerRef.current);
      statusPollTimerRef.current = null;
    }
    setIsPollingStatus(false);
  };

  const startStatusPolling = (request: VerticalSecurityStatusRequest) => {
    stopStatusPolling();
    const generation = statusPollGenerationRef.current;
    setExecutionStatus(null);
    setStatusQueryError(null);
    setIsPollingStatus(true);

    const poll = async () => {
      let keepPolling = true;
      try {
        const status = await api.getVerticalSecurityStatus(request);
        if (statusPollGenerationRef.current !== generation) {
          return;
        }

        setExecutionStatus(status);
        setStatusQueryError(null);
        const outcome = getSecurityExecutionOutcome(status, EXECUTION_STEPS.map(step => step.id));
        if (outcome.completed) {
          keepPolling = false;
          setIsPollingStatus(false);
          messageApi.success('纵密配置全部步骤执行完成');
        } else if (outcome.failed) {
          keepPolling = false;
          setIsPollingStatus(false);
          messageApi.error(outcome.failedStep
            ? `${outcome.failedStep.name}执行失败：${outcome.failedStep.message}`
            : `纵密服务执行失败，退出码：${status.exit_code ?? '未知'}`);
        }
      } catch (error) {
        if (statusPollGenerationRef.current !== generation) {
          return;
        }
        setStatusQueryError(String(error));
      } finally {
        if (keepPolling && statusPollGenerationRef.current === generation) {
          statusPollTimerRef.current = setTimeout(poll, STATUS_POLL_INTERVAL_MS);
        }
      }
    };

    void poll();
  };

  const handlePreview = async () => {
    try {
      const values = await form.validateFields(SCRIPT_PREVIEW_FIELDS);
      setScriptPreview(buildVerticalSecurityScript({
        ...values,
        device: remote ? 'MskDSP' : values.device ?? '',
      }));
    } catch {
      // 表单校验错误由 Form.Item 展示。
    }
  };

  const handleDeviceChange = (device?: string) => {
    clearConnectionCredentials();
    if (!device) clearSecurityDspConnection();
    const defaults = device ? DEVICE_CONNECTION_DEFAULTS[device] : undefined;
    if (defaults) {
      form.setFieldsValue(defaults);
    }
    setCredentialReadRevision(revision => revision + 1);
  };

  const handleApply = async (values: SecurityConfigValues) => {
    if (!moduleConnection || connectionHint || getModuleOpsConnectionChange().revision !== targetChange.revision) {
      messageApi.error('请先在模块运维确认当前连接，再应用 DSP 网络配置。');
      return;
    }
    const remoteSshUser = values.remoteSshUser?.trim() ?? '';
    if (remote && (!SSH_USER_PATTERN.test(remoteSshUser) || !values.remoteSshPassword
      || (!values.reuseSshPasswordForSudo && !values.remoteSudoPassword))) {
      setConnectionOptionsOpen(true);
      messageApi.error('请输入当前平台设备的 SSH 账号和所需密码。');
      return;
    }
    const generation = ++deploymentGenerationRef.current;
    const current = () => mountedRef.current && deploymentGenerationRef.current === generation;
    setIsGenerating(true);
    stopStatusPolling();
    setDeployment(null);
    setExecutionStatus(null);
    setStatusQueryError(null);

    try {
      const sshPassword = (remote ? values.remoteSshPassword : values.sshPassword) ?? '';
      const certificate = !remote && values.authMethod === 'certificate';
      const connection: VerticalSecurityStatusRequest = {
        ...(remote ? { remote_target: remote.target } : {}),
        upload_account: remote ? `${remoteSshUser}@remote:22` : values.uploadAccount,
        auth: certificate
          ? { method: 'certificate' }
          : { method: 'password', password: sshPassword },
        sudo_password: !certificate && values.reuseSshPasswordForSudo
          ? sshPassword
          : (remote ? values.remoteSudoPassword : values.sudoPassword) ?? '',
      };
      if (!remote) rememberSecurityDspConnection({ upload_account: connection.upload_account, auth: connection.auth });
      const result = await deployVerticalSecurityScript({
        ...values,
        device: remote ? 'MskDSP' : values.device ?? '',
      }, {
        uploadAccount: connection.upload_account,
        installDir: values.installDir,
        auth: connection.auth,
        sudoPassword: connection.sudo_password,
        ...(connection.remote_target ? { remoteTarget: connection.remote_target } : {}),
      });
      if (!current()) return;
      if (!result.success) {
        throw new Error(result.stderr || `远端服务执行失败，退出码：${result.exit_code ?? '未知'}`);
      }
      setDeployment({ result, remoteName: remote?.name });
      console.info('[DSP 纵密网络配置] 脚本已部署，执行进度与装置自动配置独立');
      messageApi.success(remote
        ? `已向 ${remote.name} 提交纵密服务启动请求，正在检查执行状态`
        : `纵密服务启动请求已提交: ${result.service_name}；脚本已部署，可继续纵密装置自动配置`);
      startStatusPolling(connection);
    } catch (error) {
      if (current()) messageApi.error(`下发纵密配置失败: ${error}`);
    } finally {
      if (current()) setIsGenerating(false);
    }
  };

  const handleReset = () => {
    deploymentGenerationRef.current += 1;
    setIsGenerating(false);
    stopStatusPolling();
    clearConnectionCredentials();
    form.resetFields();
    setCredentialReadRevision(revision => revision + 1);
    setDeployment(null);
    setExecutionStatus(null);
    setStatusQueryError(null);
    setScriptPreview(null);
    setConnectionOptionsOpen(false);
    messageApi.info('已重置地址输入');
  };

  return (
    <div className="security-config-page">
      {contextHolder}
      <div className="security-config-workspace">
      <header className="security-config-heading"><h1>DSP 纵密网络配置</h1><p>配置目标 DSP 设备的纵密业务地址、路由与转发规则。</p></header>
        {deployResult ? (
          <Card className="security-config-execution-card">
          <Alert
            className="security-config-deploy-result"
            type={executionOutcome.failed ? 'error' : executionOutcome.completed ? 'success' : 'info'}
            showIcon
            message={executionOutcome.failed
              ? '脚本已部署，DSP 网络配置执行失败'
              : executionOutcome.completed
                ? 'DSP 网络配置全部执行完成'
                : executionOutcome.phase === 'waiting_ppp'
                  ? '脚本已部署，等待 PPP 地址'
                  : executionOutcome.phase === 'unknown'
                    ? '脚本已部署，当前执行状态未确认'
                    : executionOutcome.phase === 'deployed'
                      ? '脚本已部署，正在查询执行状态'
                      : '脚本已部署，正在配置 DSP 业务网络'}
            description={executionOutcome.failedStep
              ? `${executionOutcome.failedStep.name}：${executionOutcome.failedStep.message}`
              : `${deployedRemoteName ? `平台设备：${deployedRemoteName}。` : '可继续纵密装置自动配置。'}DSP 会在后台等待 PPP 地址并补齐路由和 NAT。远端脚本：${deployResult.remote_path}`}
          />
          <section
            className="security-config-execution"
            aria-labelledby="security-config-execution-title"
          >
            <div className="security-config-execution-heading">
              <div>
                <h2 id="security-config-execution-title" className="security-config-section-title">
                  执行流程
                </h2>
                <div className="security-config-service-state">
                  systemd：{executionStatus
                    ? `${executionStatus.active_state} / ${executionStatus.sub_state}`
                    : '正在查询'}
                  {executionStatus?.restart_count
                    ? `，已重启 ${executionStatus.restart_count} 次`
                    : ''}
                </div>
              </div>
              {isPollingStatus ? <Tag color="processing" icon={<LoadingOutlined spin />}>持续刷新</Tag> : null}
            </div>
            {statusQueryError ? (
              <Alert
                className="security-config-status-error"
                type="warning"
                showIcon
                message="暂时无法获取执行状态，正在重试"
                description={statusQueryError}
              />
            ) : null}
            <div className="security-config-step-list">
              {executionSteps.map((step, index) => {
                const result: VerticalSecurityStepResult | undefined = step.result;
                const state: ExecutionStepState = result?.state ?? 'pending';
                const presentation = STEP_STATE_PRESENTATION[state];
                return (
                  <div
                    className={`security-config-step security-config-step-${state}`}
                    key={step.id}
                  >
                    <div className="security-config-step-index">{index + 1}</div>
                    <div className="security-config-step-body">
                      <div className="security-config-step-name">{result?.name ?? step.name}</div>
                      <div className="security-config-step-message">
                        {result?.message ?? '等待前一步完成'}
                      </div>
                    </div>
                    <div className="security-config-step-meta">
                      <Tag color={presentation.color} icon={presentation.icon}>
                        {presentation.label}
                      </Tag>
                      <time dateTime={result?.updated_at
                        ? new Date(result.updated_at < 1_000_000_000_000
                          ? result.updated_at * 1000
                          : result.updated_at).toISOString()
                        : undefined}
                      >
                        {formatStepTimestamp(result?.updated_at ?? 0)}
                      </time>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
          </Card>
        ) : null}
        <Form
          className="security-config-form"
          form={form}
          layout="vertical"
          autoComplete="off"
          initialValues={{
            ...DEVICE_CONNECTION_DEFAULTS.MskDSP,
            authMethod: 'password',
            reuseSshPasswordForSudo: true,
            installDir: '/home/megsky',
            device: 'MskDSP',
            ...(initialTarget ? { uploadAccount: initialTarget.upload_account, authMethod: initialTarget.auth_method } : {}),
          }}
          disabled={isGenerating}
          onFinish={handleApply}
          onValuesChange={handleValuesChange}
          onFinishFailed={() => setConnectionOptionsOpen(true)}
        >
          <Card className="security-config-target-card">
          <section className="security-config-target">
          <h2 className="security-config-section-title">配置目标</h2>
          <div className="security-config-target-row">
          {isDirect && <div className="security-config-device">
            <Form.Item
              name="device"
              label="目标设备"
              rules={[{ required: true, message: '请选择目标设备' }]}
            >
              <Select
                allowClear
                options={DEVICE_OPTIONS}
                placeholder="请选择目标设备"
                onChange={handleDeviceChange}
              />
            </Form.Item>
          </div>}
          <div className="security-config-target-summary">
            <span>{remote ? `平台远程 · ${remote.name}` : isDirect ? 'SSH 直连 DSP' : connectionHint ? '当前连接未知' : '正在确认当前连接'}</span>
            <span>连接方式跟随「模块运维」</span>
          </div>
          </div>
          {connectionHint && <Alert className="security-config-network-alert" type="warning" showIcon message={connectionHint} />}
          {moduleConnection && <details className="security-config-auth" open={connectionOptionsOpen} onToggle={event => setConnectionOptionsOpen(event.currentTarget.open)}>
            <summary>连接认证与部署选项</summary>
            <div className="security-config-grid">
              {remote ? <Form.Item
                key="remote-ssh-user"
                name="remoteSshUser"
                label="设备 SSH 用户名"
                rules={[
                  { required: true, whitespace: true, message: '请输入设备 SSH 用户名' },
                  { pattern: SSH_USER_PATTERN, transform: value => value?.trim(), message: '请输入合法的 SSH 用户名' },
                ]}
              >
                <Input autoComplete="username" />
              </Form.Item> : <Form.Item
                key="direct-ssh-account"
                name="uploadAccount"
                label="SSH 上传账号"
                rules={[{ required: true, whitespace: true, message: '请输入 SSH 上传账号' }]}
              >
                <Input placeholder="例如 user@192.168.1.219:10022" />
              </Form.Item>}
              <Form.Item
                name="installDir"
                label="远端临时目录"
                rules={[{ required: true, whitespace: true, message: '请输入远端临时目录' }]}
              >
                <Input placeholder="例如 /home/user" />
              </Form.Item>
              {!remote && <Form.Item
                name="authMethod"
                label="SSH 认证方式"
                rules={[{ required: true, message: '请选择 SSH 认证方式' }]}
              >
                <Segmented
                  block
                  options={[
                    { label: '密码', value: 'password' },
                    { label: '证书', value: 'certificate' },
                  ]}
                />
              </Form.Item>}
              {(remote || authMethod === 'password') ? (
                <Form.Item
                  key={remote ? 'remote-ssh-password' : 'direct-ssh-password'}
                  name={remote ? 'remoteSshPassword' : 'sshPassword'}
                  preserve={!remote}
                  label="SSH 密码"
                  rules={[{ required: true, message: '请输入 SSH 密码' }]}
                >
                  <Input.Password autoComplete="current-password" placeholder="请输入 SSH 密码" />
                </Form.Item>
              ) : null}
              <Form.Item label="sudo 密码">
                <Space>
                  <Form.Item name="reuseSshPasswordForSudo" valuePropName="checked" noStyle>
                    <Switch disabled={!remote && authMethod === 'certificate'} />
                  </Form.Item>
                  <span>与 SSH 密码相同</span>
                </Space>
              </Form.Item>
              {((!remote && authMethod === 'certificate') || !reuseSshPasswordForSudo) ? (
                <Form.Item
                  key={remote ? 'remote-sudo-password' : 'direct-sudo-password'}
                  name={remote ? 'remoteSudoPassword' : 'sudoPassword'}
                  preserve={!remote}
                  label="独立 sudo 密码"
                  rules={[{ required: true, message: '请输入 sudo 密码' }]}
                >
                  <Input.Password autoComplete="new-password" placeholder="请输入 sudo 密码" />
                </Form.Item>
              ) : null}
            </div>
          </details>}
          </section>
          </Card>
          <Card className="security-config-card">
          <section className="security-config-business">
          <div className="security-config-business-heading"><h2 className="security-config-section-title">纵密业务地址</h2><span>本端 / 对端表示业务两端</span></div>
          <div className="security-config-address-columns">
          <section className="security-config-section" aria-labelledby="security-config-local-title">
            <h2 id="security-config-local-title" className="security-config-section-title">本端 · 现场</h2>
            <div className="security-config-grid">
              <Form.Item name="localRtuAddress" label="本端 RTU 地址" rules={ADDRESS_RULES}>
                <Input placeholder="请输入本地 RTU 地址" />
              </Form.Item>
              <Form.Item name="localSecurityAddress" label="本端纵密地址" rules={ADDRESS_RULES}>
                <Input placeholder="请输入本地纵密地址" />
              </Form.Item>
              <Form.Item name="localGatewayAddress" label="本端网关地址" rules={ADDRESS_RULES}>
                <Input placeholder="请输入本地网关地址" />
              </Form.Item>
            </div>
          </section>
          <section className="security-config-section" aria-labelledby="security-config-remote-title">
            <h2 id="security-config-remote-title" className="security-config-section-title">对端</h2>
            <div className="security-config-grid">
              <Form.Item name="remoteRtuAddress" label="对端 RTU 地址" rules={ADDRESS_RULES}>
                <Input placeholder="请输入远程 RTU 地址" />
              </Form.Item>
              <Form.Item name="remoteSecurityAddress" label="对端纵密地址" rules={ADDRESS_RULES}>
                <Input placeholder="请输入远程纵密地址" />
              </Form.Item>
              <Form.Item name="remoteGatewayAddress" label="对端网关地址" extra="当前脚本仅保存此字段，不参与网络命令。" rules={ADDRESS_RULES}>
                <Input placeholder="请输入远程网关地址" />
              </Form.Item>
            </div>
          </section>
          </div>
          <div className="security-config-actions">
            <span>应用后修改目标 DSP 设备的纵密网络，并设置开机自动应用；PPP 重拨后自动更新业务路由和双向地址转换。</span>
            <Space wrap>
              <Button htmlType="button" onClick={handleReset}>
                重置
              </Button>
              <Button
                htmlType="button"
                icon={<FileTextOutlined />}
                onClick={handlePreview}
              >
                配置预览
              </Button>
              <Button
                type="primary"
                htmlType="submit"
                icon={<PlayCircleOutlined />}
                loading={isGenerating}
                disabled={!moduleConnection || Boolean(connectionHint) || (isDirect && !selectedDevice)}
              >
                应用 DSP 网络配置
              </Button>
            </Space>
          </div>
          </section>
          </Card>
        </Form>
      </div>
      <Modal
        title="纵密配置脚本预览"
        open={scriptPreview !== null}
        onCancel={() => setScriptPreview(null)}
        footer={null}
        width={860}
        destroyOnHidden
      >
        <pre className="security-config-script-preview">{scriptPreview}</pre>
      </Modal>
    </div>
  );
};

export default SecurityConfig;
