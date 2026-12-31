import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Input,
  message,
  Modal,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { PlayCircleOutlined, ReloadOutlined, StopOutlined } from '@ant-design/icons';
import type { ColumnsType } from 'antd/es/table';
import { api } from '../../adapters';
import type { ModuleInfo, ModuleRunningInfo } from '../../adapters';
import { invoke } from '@tauri-apps/api/core';
import { isPlatformDesktop } from '../../auth/platform-auth-api';
import {
  createModuleActionScope, createModuleOpsRequestScope, moduleActionKey, moduleTargetKey,
  moduleTargetMatches, verifyModuleSession, type ModuleConnectionStatus, type ModuleTarget,
} from '../../utils/module-ops-request';
import { subscribeManagerRuntimeRefreshed } from '../../utils/manager-runtime-events';
import { validateManagerAddress } from '../../utils/network';
import { getStoredManagerAddress, saveManagerAddress } from '../../utils/app-settings';
import './index.css';
import RemoteReadState from '../../components/RemoteReadState';
import RemoteAccessPanel from '../../components/remote/RemoteAccessPanel';
import DevicePlatformAccessCard from '../../components/remote/DevicePlatformAccessCard';
import ModuleOpsMaintenance from '../../components/remote/ModuleOpsMaintenance';
import ConfigBackup from '../../components/remote/ConfigBackup';
import { observeWidthBreakpoints } from '../../components/layout/observe-size';

const { Text } = Typography;

const DEFAULT_MANAGER_ADDR = '127.0.0.1:17000';
const moduleActions = createModuleActionScope();

const tableBreakpoints = { status: 368, version: 540, library: 700, details: 760, address: 920, dependencies: 1140 };

function renderDependencies(dependencies: ModuleInfo['dependencies']) {
  return dependencies.length > 0 ? dependencies.map((dependency) => (
    <Tag key={dependency.module_name} color="blue">
      {dependency.module_name} {dependency.version_range}
    </Tag>
  )) : <Text type="secondary">无</Text>;
}

type RefreshOptions = {
  target: ModuleTarget;
  applyAddress?: boolean;
  connecting?: boolean;
  generation?: string;
};

type ModuleSnapshot = {
  target: ModuleTarget;
  generation?: string;
  readAt: string;
  modules: ModuleInfo[];
  runningModules: ModuleRunningInfo[];
};

function targetLabel(target: ModuleTarget) {
  return target.remote ? `远程设备 ${target.deviceId}` : `直连设备 ${target.address}`;
}

function readConnectionStatus() {
  return invoke<ModuleConnectionStatus>('remote_connection_status');
}

const ModuleOps: React.FC = () => {
  const desktop = isPlatformDesktop();
  const [managerAddr, setManagerAddr] = useState(
    () => getStoredManagerAddress(DEFAULT_MANAGER_ADDR),
  );
  const inputAddress = useRef(managerAddr);
  const requestEpoch = useRef(0);
  const mounted = useRef(false);
  const [requests] = useState(createModuleOpsRequestScope);
  const lastRead = useRef<{ target: ModuleTarget; done: Promise<void> } | null>(null);
  const verified = useRef<ModuleSnapshot | null>(null);
  const [snapshot, setSnapshot] = useState<ModuleSnapshot | null>(null);
  const [currentAddress, setCurrentAddress] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [failure, setFailure] = useState<{ detail: string; retry?: RefreshOptions } | null>(null);
  const [actionError, setActionError] = useState<{ moduleName: string; detail: string } | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(moduleActions.snapshot);
  const [stopCandidate, setStopCandidate] = useState<ModuleInfo | null>(null);
  const cancelStop = useRef<React.ComponentRef<typeof Button>>(null);
  const connected = Boolean(snapshot && !loading && !failure);
  const [remoteMode, setRemoteMode] = useState(false);
  const [platformConnectionKey, setPlatformConnectionKey] = useState(0);
  const [messageApi, contextHolder] = message.useMessage();
  const tableRegion = useRef<HTMLDivElement>(null);
  const [tableWidth, setTableWidth] = useState(0);
  useLayoutEffect(() => {
    if (tableRegion.current) {
      return observeWidthBreakpoints(tableRegion.current, Object.values(tableBreakpoints), setTableWidth);
    }
  }, []);
  const managerAddrValidation = validateManagerAddress(managerAddr);
  const managerAddrError = managerAddrValidation.ok ? null : managerAddrValidation.error;

  const isRunning = useCallback(
    (moduleName: string) => snapshot?.runningModules.some((item) => item.module_name === moduleName),
    [snapshot],
  );

  const getRunningInfo = useCallback(
    (moduleName: string) => snapshot?.runningModules.find((item) => item.module_name === moduleName),
    [snapshot],
  );

  const abandonRequest = useCallback(() => {
    requestEpoch.current += 1;
    requests.cancel();
    lastRead.current = null;
    verified.current = null;
    setSnapshot(null);
    setStopCandidate(null);
    setLoading(false);
    setConnecting(false);
    setFailure(null);
    setActionError(null);
  }, [requests]);

  const handleStatusChange = useCallback((status: ModuleConnectionStatus | null) => {
    if (status) setRemoteMode(status.remote);
    setCurrentAddress(status && !status.remote ? status.manager_addr : null);
    const source = verified.current;
    if (source && (!status || !moduleTargetMatches(source.target, status)
      || status.runtime_generation !== source.generation)) {
      verified.current = null;
      setStopCandidate(null);
      setFailure({
        detail: `无法确认${targetLabel(source.target)}的原会话，请核对连接后重新读取。`,
        retry: { target: source.target },
      });
    }
  }, []);

  const readModules = useCallback(async (options: RefreshOptions) => {
    if (!mounted.current) return;
    const epoch = ++requestEpoch.current;
    let target = options.target;
    let needsConnection = Boolean(options.applyAddress);
    verified.current = null;
    setStopCandidate(null);
    setLoading(true);
    setConnecting(Boolean(options.connecting));
    setFailure(null);
    try {
      const result = await requests.run(async signal => {
        if (!target.remote) {
          const validation = validateManagerAddress(target.address);
          if (!validation.ok) throw new Error(validation.error);
          const address = validation.normalized;
          target = { remote: false, address };
          if (options.applyAddress) {
            await saveManagerAddress(address);
            signal.throwIfAborted();
            setCurrentAddress(null);
            await api.setManagerAddr(address, options.connecting, signal);
            signal.throwIfAborted();
            if (!desktop) setCurrentAddress(address);
          }
        }
        const checkSession = async (expected?: string) => {
          if (!desktop) return undefined;
          const status = await readConnectionStatus();
          signal.throwIfAborted();
          handleStatusChange(status);
          return verifyModuleSession(target, status, expected);
        };
        const generation = await checkSession(options.generation);
        signal.throwIfAborted();
        needsConnection = false;
        const runningModules = await api.getRunningModuleInfo();
        signal.throwIfAborted();
        const modules = await api.getModuleInfo();
        signal.throwIfAborted();
        await checkSession(generation);
        return { target, generation, modules, runningModules, readAt: new Date().toLocaleString('zh-CN', { hour12: false }) };
      }, target.remote ? undefined : 5000);
      if (!result.current || epoch !== requestEpoch.current) return;
      verified.current = result.value;
      setSnapshot(result.value);
      setPlatformConnectionKey(value => value + 1);
      if (options.connecting) messageApi.success(`已连接${targetLabel(target)}`);
    } catch (error) {
      if (epoch !== requestEpoch.current) return;
      // 地址尚未应用时只能明确重新连接该地址。列表重读不写设置、不切换会话。
      setFailure({
        detail: `${targetLabel(target)} · ${String(error) || '无法连接或读取模块列表'}`,
        retry: needsConnection ? { target, applyAddress: true, connecting: true } : { target },
      });
      console.warn('[模块运维] 连接或读取失败', { error: String(error) });
    } finally {
      if (epoch === requestEpoch.current) {
        setLoading(false);
        setConnecting(false);
      }
    }
  }, [desktop, handleStatusChange, messageApi, requests]);

  const refresh = useCallback((options: RefreshOptions) => {
    const done = readModules(options);
    lastRead.current = { target: options.target, done };
    return done;
  }, [readModules]);

  const readInitialConnection = useCallback(async () => {
    const epoch = requestEpoch.current;
    try {
      const status = desktop ? await readConnectionStatus() : null;
      if (!mounted.current || epoch !== requestEpoch.current) return;
      if (status) handleStatusChange(status);
      if (status?.remote) {
        if (!status.device_id || !status.endpoint) throw new Error('请重新选择远程设备。');
        await refresh({ target: { remote: true, endpoint: status.endpoint, deviceId: status.device_id } });
      } else {
        await refresh({ target: { remote: false, address: inputAddress.current }, applyAddress: true });
      }
    } catch (error) {
      if (!mounted.current || epoch !== requestEpoch.current) return;
      setLoading(false);
      setFailure({ detail: String(error) || '请先确认连接方式和目标设备。' });
    }
  }, [desktop, handleStatusChange, refresh]);

  useEffect(() => {
    mounted.current = true;
    void readInitialConnection();
    return () => {
      mounted.current = false;
      verified.current = null;
      requestEpoch.current += 1;
      requests.cancel();
    };
  }, [readInitialConnection, requests]);

  useEffect(() => subscribeManagerRuntimeRefreshed(() => {
    // 升级会更换代次。仅重新读取已核对的同一设备，不应用尚未连接的候选地址。
    if (verified.current) void refresh({ target: verified.current.target });
  }), [refresh]);

  useEffect(() => moduleActions.subscribe(async (keys, completedTarget) => {
    setPending(keys);
    const read = lastRead.current;
    if (!completedTarget || !read) return;
    const target = verified.current?.target ?? read.target;
    if (moduleTargetKey(target) !== moduleTargetKey(completedTarget)) return;
    // 手动刷新或切回页面的首次读取可能早于回执，不能用它解除操作锁。
    await read.done;
    const source = verified.current;
    if (mounted.current && source && lastRead.current === read) {
      await refresh({ target: source.target, generation: source.generation });
    }
  }), [refresh]);

  const handleConnect = () => {
    if (!managerAddrValidation.ok) return;
    const address = managerAddrValidation.normalized;
    inputAddress.current = address;
    setManagerAddr(address);
    setActionError(null);
    void refresh({ target: { remote: false, address }, applyAddress: true, connecting: true });
  };

  const operateModule = (moduleInfo: ModuleInfo, action: '启动' | '停止') => {
    if (!snapshot || verified.current !== snapshot || moduleInfo.manifest_error) return;
    const { target, generation } = snapshot;
    const name = moduleInfo.module_name;
    setStopCandidate(null);
    void moduleActions.run(target, name, async () => {
      setActionError(previous => previous?.moduleName === name ? null : previous);
      let dispatched = false;
      try {
        if (desktop) {
          const status = await readConnectionStatus();
          if (verified.current !== snapshot) return;
          verifyModuleSession(target, status, generation);
        }
        dispatched = true;
        if (action === '启动') await api.startModule(moduleInfo, generation);
        else await api.stopModule(moduleInfo, generation);
        if (verified.current === snapshot) messageApi.success(`模块 ${name} ${action}请求已发送`);
        await new Promise(resolve => window.setTimeout(resolve, 1000));
      } catch (error) {
        if (verified.current === snapshot) {
          const result = dispatched ? '未确认成功，请核对运行状态' : '未发送，请核对设备连接';
          setActionError({ moduleName: name, detail: `${targetLabel(target)} · ${action}模块 ${name} ${result}。${error}` });
        }
      }
    });
  };

  // 模块名、状态和启停始终保留，收起的字段可在同一行展开核对。
  const inlineStatus = tableWidth < tableBreakpoints.status;
  const showVersion = tableWidth >= tableBreakpoints.version;
  const showLibrary = tableWidth >= tableBreakpoints.library;
  const showAddress = tableWidth >= tableBreakpoints.address;
  const showDependencies = tableWidth >= tableBreakpoints.dependencies;
  const renderStatus = (record: ModuleInfo) => {
    if (record.manifest_error) return <Tag color="error">不可用</Tag>;
    return isRunning(record.module_name)
      ? <Tag color="success">运行中</Tag>
      : <Tag color="default">已停止</Tag>;
  };
  const columns: ColumnsType<ModuleInfo> = [
    {
      title: '模块名',
      dataIndex: 'module_name',
      key: 'module_name',
      fixed: inlineStatus ? false : 'left',
      render: (name: string, record) => <>
        <Text strong>{name}</Text>
        {inlineStatus && <div>{renderStatus(record)}</div>}
      </>,
    },
    {
      title: '模块版本',
      dataIndex: 'version',
      key: 'version',
      hidden: !showVersion,
      width: 120,
      render: (version: ModuleInfo['version']) => version?.version || '-',
    },
    {
      title: '库名',
      dataIndex: 'lib_name',
      key: 'lib_name',
      hidden: !showLibrary,
      width: 160,
    },
    {
      title: '依赖',
      dataIndex: 'dependencies',
      key: 'dependencies',
      hidden: !showDependencies,
      width: 220,
      render: renderDependencies,
    },
    {
      title: '状态',
      key: 'status',
      hidden: inlineStatus,
      width: 96,
      render: (_, record) => renderStatus(record),
    },
    {
      title: 'gRPC 地址',
      key: 'grpc_addr',
      hidden: !showAddress,
      width: 220,
      render: (_: unknown, record: ModuleInfo) => {
        const info = getRunningInfo(record.module_name);

        return info ? (
          <Text code>
            {info.outer_grpc_server}
          </Text>
        ) : (
          <Text type="secondary">-</Text>
        );
      },
    },
    {
      title: '操作',
      key: 'action',
      width: 124,
      fixed: 'right',
      render: (_: unknown, record: ModuleInfo) => {
        if (record.manifest_error) {
          return <Text type="secondary">manifest 错误</Text>;
        }

        const running = isRunning(record.module_name);
        const busy = Boolean(snapshot && pending.has(moduleActionKey(snapshot.target, record.module_name)));
        return (
          <Button size="small" danger={running} disabled={!connected || busy} loading={busy}
            icon={running ? <StopOutlined /> : <PlayCircleOutlined />}
            onClick={() => running ? setStopCandidate(record) : operateModule(record, '启动')}>
            {running ? '停止模块' : '启动模块'}
          </Button>
        );
      },
    },
  ];

  const retry = failure?.retry;
  return (
    <div className="module-ops-page">
      {contextHolder}
      <RemoteAccessPanel directAddress={managerAddrValidation.ok ? managerAddrValidation.normalized : managerAddr}
        currentAddress={currentAddress} connectionKey={platformConnectionKey} onStatusChange={handleStatusChange}
        onConnectionIntent={abandonRequest} onConnected={target => refresh({ target })} actions={target => <>
          {desktop && <ModuleOpsMaintenance />}
          {desktop && <ConfigBackup ready={connected} connectionKey={platformConnectionKey} />}
          <Button icon={<ReloadOutlined />} disabled={!target || target.remote !== remoteMode || (!target.remote && Boolean(managerAddrError))}
            onClick={() => { if (target) void refresh({ target, applyAddress: !target.remote }); }} loading={loading}>刷新模块</Button>
        </>} directControls={<>
          <label className="module-ops-address-label" htmlFor="module-manager-address">{connected ? '直连地址' : '待连接地址'}</label>
          <div className="module-ops-address-input">
            <Input
              id="module-manager-address"
              aria-label="ModuleManager 地址"
              value={managerAddr}
              disabled={remoteMode}
              onChange={(event) => {
                abandonRequest();
                inputAddress.current = event.target.value;
                setManagerAddr(event.target.value);
              }}
              status={managerAddrError ? 'error' : undefined}
              aria-invalid={Boolean(managerAddrError)}
              aria-describedby={managerAddrError ? 'module-address-error' : undefined}
              placeholder="host:port"
            />
            {managerAddrError && (
              <Text id="module-address-error" type="danger" style={{ display: 'block', marginTop: 4 }}>
                {managerAddrError}
              </Text>
            )}
          </div>
          <Button type="primary" loading={connecting} onClick={handleConnect} disabled={remoteMode || loading || Boolean(managerAddrError)}>
            {connecting ? '正在连接…' : '连接'}
          </Button>
      </>} />

      {!remoteMode && <DevicePlatformAccessCard connectionKey={platformConnectionKey} ready={connected} />}

      {actionError && <Alert className="module-ops-message" type="warning" showIcon title={actionError.detail}
        closable onClose={() => setActionError(null)} />}
      {failure && !retry && <Alert className="module-ops-message" type="error" showIcon
        title="无法确认连接方式" description={failure.detail}
        action={<Button size="small" onClick={() => {
          setFailure(null);
          setLoading(true);
          void readInitialConnection();
        }}>重新确认连接</Button>} />}
      {retry?.applyAddress && <Alert className="module-ops-message" type="error" showIcon
        title="直连失败" description={failure?.detail}
        action={<Button size="small" disabled={remoteMode || Boolean(managerAddrError)}
          onClick={() => void refresh(retry)}>重新连接</Button>} />}
      <RemoteReadState label="模块列表" loading={loading} stale={Boolean(snapshot)}
        error={retry && !retry.applyAddress ? failure?.detail : undefined}
        onRetry={retry && !retry.applyAddress ? () => void refresh(retry) : undefined} />
      <Card title={<div className="module-ops-list-title">
        模块列表
        {snapshot && !connected && <Tag color="warning">上次读取，当前未连接</Tag>}
        {snapshot && <Text type="secondary">
          {connected ? '当前' : '上次读取自'}{targetLabel(snapshot.target)} · {snapshot.readAt}
        </Text>}
      </div>} size="small" bordered className="module-ops-list-card">
        <div className="module-ops-table-scroll" ref={tableRegion}>
          {!snapshot && !loading && !failure && <Text type="secondary">请选择设备并连接，或刷新当前连接的模块列表。</Text>}
          {snapshot && <Table
            locale={{ emptyText: '当前设备暂无模块' }}
            rowKey="module_name"
            columns={columns}
            dataSource={snapshot.modules}
            pagination={false}
            size="small"
            tableLayout="fixed"
            scroll={{ x: inlineStatus ? 272 : tableBreakpoints.status }}
            expandable={{
              fixed: inlineStatus ? false : 'left',
              columnWidth: 36,
              expandedRowRender: (record) => {
                const info = getRunningInfo(record.module_name);
                const listVersion = record.version?.version || '-';
                const runningVersion = info?.version?.version || '-';

                return (
                  <Descriptions size="small" column={tableWidth >= tableBreakpoints.details ? 2 : 1}>
                    {!info && <Descriptions.Item label="状态">
                      <Text type="secondary">模块未运行</Text>
                    </Descriptions.Item>}
                    {info && <Descriptions.Item label="内部 gRPC (unix socket)">
                      {info.inner_grpc_server || '-'}
                    </Descriptions.Item>}
                    {info && <Descriptions.Item label="外部 gRPC (TCP)">
                      {info.outer_grpc_server || '-'}
                    </Descriptions.Item>}
                    <Descriptions.Item label="模块版本">{info ? runningVersion : listVersion}</Descriptions.Item>
                    {!showVersion && info && listVersion !== runningVersion && (
                      <Descriptions.Item label="模块列表版本">{listVersion}</Descriptions.Item>
                    )}
                    <Descriptions.Item label="库名">{info?.lib_name ?? record.lib_name}</Descriptions.Item>
                    {!showLibrary && info && info.lib_name !== record.lib_name && (
                      <Descriptions.Item label="模块列表库名">{record.lib_name}</Descriptions.Item>
                    )}
                    {!showDependencies && <Descriptions.Item label="依赖">
                      <Space wrap size={4}>{renderDependencies(record.dependencies)}</Space>
                    </Descriptions.Item>}
                  </Descriptions>
                );
              },
            }}
          />}
        </div>
      </Card>
      {snapshot && stopCandidate && <Modal open centered title="停止模块" width={440}
        afterOpenChange={open => { if (open) cancelStop.current?.focus(); }}
        onCancel={() => setStopCandidate(null)}
        footer={[
          <Button key="stop" type="primary" danger disabled={!connected || pending.has(moduleActionKey(snapshot.target, stopCandidate.module_name))}
            onClick={() => operateModule(stopCandidate, '停止')}>停止模块</Button>,
          <Button key="cancel" ref={cancelStop} autoFocus onClick={() => setStopCandidate(null)}>取消</Button>,
        ]}>
        <div className="module-ops-message">
          <Typography.Paragraph>将停止{targetLabel(snapshot.target)} 上的模块 <Text strong>{stopCandidate.module_name}</Text>。</Typography.Paragraph>
          依赖该模块的上游模块也会被级联停止，相关业务将中断。
        </div>
      </Modal>}
    </div>
  );
};

export default ModuleOps;
