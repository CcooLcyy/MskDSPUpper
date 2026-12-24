import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Button,
  Card,
  Descriptions,
  Input,
  message,
  Popconfirm,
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
import { createModuleOpsRequestScope } from '../../utils/module-ops-request';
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

const tableBreakpoints = { status: 368, version: 540, library: 700, details: 760, address: 920, dependencies: 1140 };

function renderDependencies(dependencies: ModuleInfo['dependencies']) {
  return dependencies.length > 0 ? dependencies.map((dependency) => (
    <Tag key={dependency.module_name} color="blue">
      {dependency.module_name} {dependency.version_range}
    </Tag>
  )) : <Text type="secondary">无</Text>;
}

type RefreshOptions = {
  address?: string;
  forceReconnect?: boolean;
  connecting?: boolean;
  direct?: boolean;
};

const ModuleOps: React.FC = () => {
  const desktop = isPlatformDesktop();
  const [managerAddr, setManagerAddr] = useState(
    () => getStoredManagerAddress(DEFAULT_MANAGER_ADDR),
  );
  const initialManagerAddrRef = useRef(managerAddr);
  const requestEpoch = useRef(0);
  const mounted = useRef(false);
  const remoteModeRef = useRef(false);
  const connectionInitialized = useRef(false);
  const [requests] = useState(createModuleOpsRequestScope);
  const [modules, setModules] = useState<ModuleInfo[]>([]);
  const [runningModules, setRunningModules] = useState<ModuleRunningInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(false);
  const [hasSnapshot, setHasSnapshot] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [remoteMode, setRemoteMode] = useState(false);
  const [platformConnectionKey, setPlatformConnectionKey] = useState(0);
  const [platformConfigReady, setPlatformConfigReady] = useState(false);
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
    (moduleName: string) => runningModules.some((item) => item.module_name === moduleName),
    [runningModules],
  );

  const getRunningInfo = useCallback(
    (moduleName: string) => runningModules.find((item) => item.module_name === moduleName),
    [runningModules],
  );

  const normalizeManagerAddr = useCallback((addr: string) => {
    const validation = validateManagerAddress(addr);

    if (!validation.ok) {
      throw new Error(validation.error);
    }

    return validation.normalized;
  }, []);

  const abandonRequest = useCallback(() => {
    requestEpoch.current += 1;
    requests.cancel();
    setModules([]);
    setRunningModules([]);
    setHasSnapshot(false);
    setLoading(false);
    setConnecting(false);
    setConnected(false);
    setConnectionError(null);
    setPlatformConfigReady(false);
    console.info('[模块运维] 已结束旧连接的界面等待');
  }, [requests]);

  const refresh = useCallback(async (options: RefreshOptions = {}) => {
    if (!mounted.current) return;
    const epoch = ++requestEpoch.current;
    const direct = options.direct ?? !remoteModeRef.current;
    setLoading(true);
    setConnecting(Boolean(options.connecting));
    setConnected(false);
    setConnectionError(null);
    setPlatformConfigReady(false);
    console.info('[模块运维] 开始连接并读取模块列表', { direct });
    try {
      const result = await requests.run(async signal => {
        if (options.address !== undefined) {
          const address = normalizeManagerAddr(options.address);
          await saveManagerAddress(address);
          signal.throwIfAborted();
          await api.setManagerAddr(address, options.forceReconnect ?? false, signal);
          signal.throwIfAborted();
        }
        const runningInfo = await api.getRunningModuleInfo();
        signal.throwIfAborted();
        const moduleInfo = await api.getModuleInfo();
        signal.throwIfAborted();
        return { runningInfo, moduleInfo };
      }, direct ? 5000 : undefined);
      if (!result.current || epoch !== requestEpoch.current) return;
      setModules(result.value.moduleInfo);
      setRunningModules(result.value.runningInfo);
      setHasSnapshot(true);
      setConnected(true);
      setPlatformConfigReady(true);
      setPlatformConnectionKey(value => value + 1);
      console.info('[模块运维] 连接与模块列表读取完成');
      if (options.connecting) messageApi.success('ModuleManager 已连接');
    } catch (error) {
      if (epoch !== requestEpoch.current) return;
      const detail = String(error) || '无法连接或读取模块列表';
      setConnectionError(detail);
      console.warn('[模块运维] 连接或读取失败', { error: String(error) });
    } finally {
      if (epoch === requestEpoch.current) {
        setLoading(false);
        setConnecting(false);
      }
    }
  }, [messageApi, normalizeManagerAddr, requests]);

  const readInitialConnection = useCallback(async () => {
    const epoch = requestEpoch.current;
    try {
      // 远程目标不依赖保存在本机的直连地址，也不能套用直连超时。
      const remote = desktop
        ? (await invoke<{ remote: boolean }>('remote_connection_status')).remote : false;
      if (!mounted.current || epoch !== requestEpoch.current) return;
      connectionInitialized.current = true;
      remoteModeRef.current = remote;
      setRemoteMode(remote);
      await refresh({ address: remote ? undefined : initialManagerAddrRef.current, direct: !remote });
    } catch (error) {
      if (!mounted.current || epoch !== requestEpoch.current) return;
      setLoading(false);
      setConnectionError(`读取连接状态失败：${error}`);
    }
  }, [desktop, refresh]);

  useEffect(() => {
    mounted.current = true;
    void readInitialConnection();
    return () => {
      mounted.current = false;
      requestEpoch.current += 1;
      requests.cancel();
    };
  }, [readInitialConnection, requests]);

  useEffect(() => subscribeManagerRuntimeRefreshed(() => {
    void refresh();
  }), [refresh]);

  const handleModeChange = useCallback((remote: boolean) => {
    if (connectionInitialized.current && remoteModeRef.current !== remote) abandonRequest();
    remoteModeRef.current = remote;
    setRemoteMode(remote);
  }, [abandonRequest]);

  const handleConnect = useCallback(async () => {
    const validation = validateManagerAddress(managerAddr);
    if (!validation.ok) return;
    setManagerAddr(validation.normalized);
    await refresh({ address: validation.normalized, forceReconnect: true, connecting: true, direct: true });
  }, [managerAddr, refresh]);

  const handleStart = useCallback(
    async (moduleInfo: ModuleInfo) => {
      if (!connected || loading) return;
      const epoch = requestEpoch.current;
      const isCurrent = () => mounted.current && epoch === requestEpoch.current;
      try {
        await api.startModule(moduleInfo);
        if (!isCurrent()) return;
        messageApi.success(`模块 ${moduleInfo.module_name} 启动请求已发送`);

        setTimeout(() => {
          if (isCurrent()) void refresh();
        }, 1000);
      } catch (error) {
        if (isCurrent()) messageApi.error(`启动失败: ${error}`);
      }
    },
    [connected, loading, messageApi, refresh],
  );

  const handleStop = useCallback(
    async (moduleInfo: ModuleInfo) => {
      if (!connected || loading) return;
      const epoch = requestEpoch.current;
      const isCurrent = () => mounted.current && epoch === requestEpoch.current;
      try {
        await api.stopModule(moduleInfo);
        if (!isCurrent()) return;
        messageApi.success(`模块 ${moduleInfo.module_name} 停止请求已发送`);

        setTimeout(() => {
          if (isCurrent()) void refresh();
        }, 1000);
      } catch (error) {
        if (isCurrent()) messageApi.error(`停止失败: ${error}`);
      }
    },
    [connected, loading, messageApi, refresh],
  );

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
      width: 104,
      fixed: 'right',
      render: (_: unknown, record: ModuleInfo) => {
        if (record.manifest_error) {
          return <Text type="secondary">manifest 错误</Text>;
        }

        const running = isRunning(record.module_name);

        return (
          <Space>
            {!running && (
              <Button
                type="primary"
                disabled={!connected || loading}
                size="small"
                icon={<PlayCircleOutlined />}
                onClick={() => void handleStart(record)}
              >
                启动
              </Button>
            )}
            {running && (
              <Popconfirm
                title="确认停止该模块？"
                description="依赖该模块的上游模块也会被级联停止。"
                onConfirm={() => handleStop(record)}
              >
                <Button danger size="small" disabled={!connected || loading} icon={<StopOutlined />}>
                  停止
                </Button>
              </Popconfirm>
            )}
          </Space>
        );
      },
    },
  ];

  return (
    <div className="module-ops-page">
      {contextHolder}
      <RemoteAccessPanel directAddress={managerAddr} onModeChange={handleModeChange}
        onConnectionIntent={abandonRequest} onConnected={async () => { await refresh(); }} actions={<>
        {desktop && <ModuleOpsMaintenance />}
        {desktop && <ConfigBackup ready={connected && !loading} connectionKey={platformConnectionKey} />}
        <Button icon={<ReloadOutlined />} disabled={!remoteMode && Boolean(managerAddrError)}
          onClick={() => void refresh({ address: remoteMode ? undefined : managerAddr })} loading={loading}>刷新模块</Button>
      </>} directControls={<>
          <Text className="module-ops-address-label">ModuleManager</Text>
          <div className="module-ops-address-input">
            <Input
              aria-label="ModuleManager 地址"
              value={managerAddr}
              disabled={remoteMode}
              onChange={(event) => { abandonRequest(); setManagerAddr(event.target.value); }}
              status={managerAddrError ? 'error' : undefined}
              placeholder="host:port"
            />
            {managerAddrError && (
              <Text type="danger" style={{ display: 'block', marginTop: 4 }}>
                {managerAddrError}
              </Text>
            )}
          </div>
          <Button type="primary" loading={connecting} onClick={() => void handleConnect()} disabled={remoteMode || loading || Boolean(managerAddrError)}>
            {connecting ? '正在连接…' : '连接'}
          </Button>
      </>} />

      {!remoteMode && <DevicePlatformAccessCard connectionKey={platformConnectionKey} ready={platformConfigReady} />}

      <RemoteReadState label="模块列表" loading={loading} error={connectionError} stale={hasSnapshot}
        onRetry={() => {
          if (connectionInitialized.current) void refresh();
          else { setLoading(true); void readInitialConnection(); }
        }} />
      <Card title={<Space wrap>模块列表{hasSnapshot && !connected && <Tag color="warning">上次读取，当前未连接</Tag>}</Space>} size="small" bordered className="module-ops-list-card">
        <div className="module-ops-table-scroll" ref={tableRegion}>
          {!hasSnapshot && !loading && !connectionError && <Text type="secondary">请选择设备并连接，或刷新当前连接的模块列表。</Text>}
          {hasSnapshot && <Table
            locale={{ emptyText: '当前设备暂无模块' }}
            rowKey="module_name"
            columns={columns}
            dataSource={modules}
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
    </div>
  );
};

export default ModuleOps;
