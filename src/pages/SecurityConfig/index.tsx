import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Link } from 'react-router-dom';
import {
  Alert,
  Button,
  Card,
  Form,
  Input,
  Modal,
  message,
  Space,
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
  VerticalSecurityDeployResult,
  VerticalSecurityStatusRequest,
  VerticalSecurityStatusResult,
  VerticalSecurityStepResult,
  VerticalSecurityStepState,
} from '../../adapters';
import type { VerticalSecurityNetworkAddresses } from '../../adapters/types';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { getModuleOpsMaintenance, resolveModuleOpsMaintenance } from '../../utils/module-ops-maintenance';
import type { ModuleOpsMaintenanceState } from '../../utils/module-ops-maintenance';
import {
  buildVerticalSecurityScript,
  deployVerticalSecurityScript,
  isValidIpv4Address,
} from '../../utils/vertical-security-script';
import { getSecurityExecutionOutcome } from '../../utils/vertical-security-execution';

type SecurityConfigValues = {
  localRtuAddress: string;
  localSecurityAddress: string;
  localGatewayAddress: string;
  remoteRtuAddress: string;
  remoteSecurityAddress: string;
  remoteGatewayAddress: string;
};

type ModuleOpsConnectionView = {
  revision: number;
  maintenance?: ModuleOpsMaintenanceState;
  name?: string;
  error?: string;
};

type NetworkReadResult =
  | { state: 'configured'; addresses: VerticalSecurityNetworkAddresses }
  | { state: 'missing' }
  | { state: 'incomplete'; missing_file: 'service' | 'script' };

type NetworkReadView = {
  revision: number;
  state: 'filled' | 'edited' | 'missing' | 'incomplete' | 'failed' | 'cleared';
  description?: string;
};

const NETWORK_READ_ALERTS = {
  loading: { type: 'info', message: '正在读取 DSP 已保存的业务地址' },
  filled: { type: 'success', message: '已读取 DSP 业务地址' },
  edited: { type: 'info', message: '已读取 DSP 业务地址，保留当前编辑内容' },
  missing: { type: 'info', message: '当前 DSP 尚未配置纵密网络' },
  incomplete: { type: 'warning', message: '当前 DSP 纵密网络配置不完整' },
  failed: { type: 'warning', message: '读取 DSP 业务地址失败' },
} as const;

const MISSING_NETWORK_FILE_DESCRIPTION = {
  service: '设备缺少纵密 systemd 服务文件。',
  script: '设备缺少纵密网络配置脚本。',
} as const;

type PlatformDevice = {
  device_id: string;
  display_name: string;
  online: boolean;
  allow_ssh: boolean;
  services: string[];
};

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
const SCRIPT_PREVIEW_FIELDS: Array<keyof SecurityConfigValues> = [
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
  const [readAttempt, setReadAttempt] = useState(0);
  const currentView = !targetChange.pending && connectionView?.revision === targetChange.revision
    ? connectionView : undefined;
  const maintenance = currentView?.maintenance;
  const target = maintenance?.target;
  const targetKey = target?.mode === 'direct' ? JSON.stringify(['direct', target.manager_addr])
    : target?.mode === 'remote' ? JSON.stringify(['remote', target.endpoint, target.device_id]) : null;
  const remoteName = target?.mode === 'remote' ? currentView?.name || target.device_id : undefined;
  const connectionHint = currentView?.error;
  const canReadNetwork = Boolean(maintenance?.profile && !connectionHint);
  const [networkRead, setNetworkRead] = useState<NetworkReadView>();
  const currentNetworkRead = networkRead?.revision === targetChange.revision ? networkRead : undefined;
  const networkReadState = canReadNetwork ? currentNetworkRead?.state ?? 'loading' : undefined;
  const networkReadAlert = networkReadState && networkReadState !== 'cleared'
    ? NETWORK_READ_ALERTS[networkReadState] : undefined;
  const formTargetRef = useRef<string | null>(null);
  const addressesEdited = useRef(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [deployment, setDeployment] = useState<{ result: VerticalSecurityDeployResult; remoteName?: string } | null>(null);
  const deployResult = deployment?.result;
  const deployedRemoteName = deployment?.remoteName;
  const [executionStatus, setExecutionStatus] = useState<VerticalSecurityStatusResult | null>(null);
  const [statusQueryError, setStatusQueryError] = useState<string | null>(null);
  const [isPollingStatus, setIsPollingStatus] = useState(false);
  const [scriptPreview, setScriptPreview] = useState<{ targetKey: string | null; script: string } | null>(null);
  const visiblePreview = scriptPreview && scriptPreview.targetKey === targetKey ? scriptPreview.script : undefined;
  const statusPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusPollGenerationRef = useRef(0);
  const mountedRef = useRef(false);
  const deploymentGenerationRef = useRef(0);

  useEffect(() => {
    if (!desktop || targetChange.pending) return;
    let current = true;
    const revision = targetChange.revision;
    async function loadConnection() {
      try {
        const maintenance = await getModuleOpsMaintenance();
        if (!current) return;
        const { target } = maintenance;
        if (target.mode === 'direct') {
          setConnectionView({ revision, maintenance });
          return;
        }
        const devices = await invoke<PlatformDevice[]>('remote_list_devices', { deviceId: target.device_id });
        if (!current) return;
        const device = devices.find(item => item.device_id === target.device_id);
        const error = !device?.online
          ? '平台设备离线或连接已失效，请在模块运维重新连接。'
          : !device.allow_ssh || !device.services.includes('ssh')
            ? '当前平台设备未开放或未授权 SSH。'
            : undefined;
        setConnectionView({ revision, maintenance, name: device?.display_name, error });
      } catch (error) {
        if (!current) return;
        console.warn('[DSP 纵密网络配置] 无法读取模块运维连接');
        setConnectionView({ revision, error: String(error) });
      }
    }
    queueMicrotask(() => { if (current) void loadConnection(); });
    return () => { current = false; };
  }, [desktop, targetChange, readAttempt]);

  function retryRead() {
    setConnectionView(undefined);
    setNetworkRead(undefined);
    setReadAttempt(value => value + 1);
  }

  useEffect(() => {
    if (!target || !targetKey) return;
    if (formTargetRef.current && formTargetRef.current !== targetKey) {
      form.resetFields();
      addressesEdited.current = false;
    }
    formTargetRef.current = targetKey;
    if (!canReadNetwork) return;

    let active = true;
    const revision = targetChange.revision;
    const isCurrent = () => active && getModuleOpsConnectionChange().revision === revision;
    queueMicrotask(() => {
      if (!isCurrent()) return;
      void invoke<NetworkReadResult>('read_module_ops_vertical_security_network', { target }).then(result => {
        if (!isCurrent()) return;
        if (result.state !== 'configured') {
          if (!addressesEdited.current) form.resetFields();
          const description = result.state === 'incomplete'
            ? MISSING_NETWORK_FILE_DESCRIPTION[result.missing_file]
            : undefined;
          setNetworkRead({ revision, state: result.state, description });
          return;
        }
        if (addressesEdited.current) {
          setNetworkRead({ revision, state: 'edited' });
          return;
        }
        const values: Partial<SecurityConfigValues> = {};
        for (const name of SCRIPT_PREVIEW_FIELDS) values[name] = result.addresses[name];
        form.setFieldsValue(values);
        setNetworkRead({ revision, state: 'filled' });
      }).catch(error => {
        if (!isCurrent()) return;
        if (!addressesEdited.current) form.resetFields();
        setNetworkRead({ revision, state: 'failed', description: String(error) });
      });
    });
    return () => { active = false; };
  }, [canReadNetwork, form, target, targetKey, targetChange.revision]);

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
      setScriptPreview({ targetKey, script: buildVerticalSecurityScript({ ...values, device: 'MskDSP' }) });
    } catch {
      // 表单校验错误由 Form.Item 展示。
    }
  };

  const handleEditAddresses = () => {
    addressesEdited.current = true;
    setNetworkRead(previous => previous?.state === 'filled' ? { ...previous, state: 'edited' } : previous);
  };

  const handleApply = async (values: SecurityConfigValues) => {
    if (!target || connectionHint || formTargetRef.current !== targetKey
      || getModuleOpsConnectionChange().revision !== targetChange.revision) {
      messageApi.error('请先在模块运维确认当前连接，再应用 DSP 网络配置。');
      return;
    }
    if (!maintenance?.profile) {
      messageApi.error('请先在模块运维配置当前 DSP 的设备维护凭据。');
      return;
    }
    addressesEdited.current = true;
    const generation = ++deploymentGenerationRef.current;
    const current = () => mountedRef.current && deploymentGenerationRef.current === generation;
    setIsGenerating(true);
    stopStatusPolling();
    setDeployment(null);
    setExecutionStatus(null);
    setStatusQueryError(null);

    try {
      const connection = await resolveModuleOpsMaintenance(target);
      if (!current()) return;
      if (getModuleOpsConnectionChange().revision !== targetChange.revision) {
        throw new Error('模块运维的设备连接已变化，请确认目标后重新提交。');
      }
      const result = await deployVerticalSecurityScript({
        ...values,
        device: 'MskDSP',
      }, {
        uploadAccount: connection.upload_account,
        installDir: '',
        auth: connection.auth,
        sudoPassword: connection.sudo_password,
        ...(target.mode === 'remote'
          ? { remoteTarget: { endpoint: target.endpoint, device_id: target.device_id } }
          : { managerAddr: target.manager_addr }),
      });
      if (!current()) return;
      if (!result.success) {
        throw new Error(result.stderr || `远端服务执行失败，退出码：${result.exit_code ?? '未知'}`);
      }
      setDeployment({ result, remoteName });
      console.info('[DSP 纵密网络配置] 脚本已部署，执行进度与装置自动配置独立');
      messageApi.success(remoteName
        ? `已向 ${remoteName} 提交纵密服务启动请求，正在检查执行状态`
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
    addressesEdited.current = true;
    setNetworkRead(previous => previous ? { revision: previous.revision, state: 'cleared' } : previous);
    form.resetFields();
    setDeployment(null);
    setExecutionStatus(null);
    setStatusQueryError(null);
    setScriptPreview(null);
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
          disabled={isGenerating || (desktop && !currentView)}
          onFinish={handleApply}
          onValuesChange={handleEditAddresses}
        >
          <Card className="security-config-target-card">
          <section className="security-config-target">
          <h2 className="security-config-section-title">配置目标</h2>
          <div className="security-config-target-row">
          <div className="security-config-target-summary">
            <span>{remoteName ? `平台远程 · ${remoteName}` : target?.mode === 'direct'
              ? `直连 DSP · ${target.manager_addr}`
              : connectionHint ? '当前连接未知' : desktop ? '正在确认当前连接' : '桌面版支持应用配置'}</span>
            <span>连接和设备维护凭据跟随「模块运维」</span>
          </div>
          {connectionHint && <Button size="small" onClick={retryRead}>重新读取连接</Button>}
          </div>
          {(connectionHint || (maintenance && !maintenance.profile)) && (
            <Alert
              className="security-config-network-alert"
              type="warning"
              showIcon
              message={connectionHint ?? '当前 DSP 尚未配置设备维护凭据'}
              action={<Link to="/module-ops">前往模块运维</Link>}
            />
          )}
          </section>
          </Card>
          <Card className="security-config-card">
          <section className="security-config-business">
          <div className="security-config-business-heading"><h2 className="security-config-section-title">纵密业务地址</h2><span>本端 / 对端表示业务两端</span></div>
          {networkReadAlert && (
            <Alert
              {...networkReadAlert}
              className="security-config-network-alert"
              showIcon
              icon={networkReadState === 'loading' ? <LoadingOutlined /> : undefined}
              description={currentNetworkRead?.description}
              action={networkReadState === 'failed' && <Button size="small" onClick={retryRead}>重新读取地址</Button>}
            />
          )}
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
                disabled={!maintenance?.profile || Boolean(connectionHint)}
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
        open={visiblePreview !== undefined}
        onCancel={() => setScriptPreview(null)}
        footer={null}
        width={860}
        destroyOnHidden
      >
        <pre className="security-config-script-preview">{visiblePreview}</pre>
      </Modal>
    </div>
  );
};

export default SecurityConfig;
