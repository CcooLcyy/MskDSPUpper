import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Alert, Badge, Button, Layout, Menu, Space, Spin, Typography } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import {
  AlertOutlined,
  ApiOutlined,
  AppstoreOutlined,
  CalculatorOutlined,
  CloudDownloadOutlined,
  ControlOutlined,
  OrderedListOutlined,
  DashboardOutlined,
  EllipsisOutlined,
  NodeIndexOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import ControlHeaderViewSwitcher from '../components/control/ControlHeaderViewSwitcher';
import DataBusHeaderViewSwitcher from '../components/data-bus/DataBusHeaderViewSwitcher';
import { useAppUpdate } from '../components/app-update/app-update-context';
import SoftwareUpdateHeaderViewSwitcher from '../components/app-update/SoftwareUpdateHeaderViewSwitcher';
import { LowerUpdateDeploymentHeader } from '../components/lower-update/LowerUpdateDeploymentUi';
import ProtocolHeaderViewSwitcher from '../components/protocol/ProtocolHeaderViewSwitcher';
import RemoteOpsHost from '../components/remote/RemoteOpsHost';
import { useAppMode } from '../offline/app-mode-context.ts';
import type { Capability } from '../offline/capabilities.ts';
import OfflineModeControls from '../offline/ui/OfflineModeControls.tsx';
import { PlatformAccountControl } from '../auth/PlatformAccountControl';
import { isPlatformDesktop } from '../auth/platform-auth-api';
import { ConfigDraftContext, createConfigDraftStore, useHasConfigDraft } from '../drafts/config-drafts';
import { getWorkspaceDraftIdentity, subscribeWorkspace } from '../offline/workspace/store';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../utils/module-ops-connection';
import './MainLayout.css';
import '../components/protocol/protocol-page.css';

const { Sider, Header, Content } = Layout;
const { Text } = Typography;
const IEC104_PATH = '/protocol/iec104';
const REMOTE_OPS_PATH = '/remote-ops';
const SIM_MANAGEMENT_PATH = '/sim-management';

const configDraftPages = new Set([
  '/calc', '/data-bus', '/control', '/control-orchestrator',
  IEC104_PATH, '/protocol/iec61850', '/protocol/modbus-rtu', '/protocol/modbus-tcp', '/protocol/dlt645', SIM_MANAGEMENT_PATH,
]);

function DraftMenuLabel({ page, label }: { page: string; label: string }) {
  const hasDraft = useHasConfigDraft(page);
  return <Space size={6}>{label}{hasDraft && <span title="有未保存的草稿" aria-label="有未保存的草稿"><Badge status="warning" /></span>}</Space>;
}

interface MenuItemConfig {
  key: string;
  icon: React.ReactNode;
  label: string;
  /** 该菜单项需要的运行能力；离线工作区缺少能力时会被隐藏。 */
  requires?: Capability;
  children?: Array<{ key: string; label: string; requires?: Capability; desktopOnly?: boolean }>;
}

const menuItems: MenuItemConfig[] = [
  {
    key: '/',
    icon: <DashboardOutlined />,
    label: '系统总览',
    requires: 'runtime.read',
  },
  {
    key: '/ops',
    icon: <AppstoreOutlined />,
    label: '运维',
    requires: 'module.ops',
    children: [
      { key: '/module-ops', label: '模块运维' },
      { key: REMOTE_OPS_PATH, label: '远程运维', desktopOnly: true },
      { key: SIM_MANAGEMENT_PATH, label: 'SIM卡管理', desktopOnly: true },
    ],
  },
  {
    key: '/protocol',
    icon: <ApiOutlined />,
    label: '协议接入',
    children: [
      { key: IEC104_PATH, label: 'IEC104' },
      { key: '/protocol/iec61850', label: 'IEC61850', requires: 'iec61850' },
      { key: '/protocol/modbus-rtu', label: 'Modbus RTU' },
      { key: '/protocol/modbus-tcp', label: 'Modbus TCP' },
      { key: '/protocol/dlt645', label: 'DLT645' },
    ],
  },
  {
    key: '/alerts-logs',
    icon: <AlertOutlined />,
    label: '告警日志',
    requires: 'runtime.read',
  },
  {
    key: '/calc',
    icon: <CalculatorOutlined />,
    label: '数值计算',
  },
  {
    key: '/data-bus',
    icon: <NodeIndexOutlined />,
    label: '数据总线',
  },
  {
    key: '/control',
    icon: <ControlOutlined />,
    label: '控制策略',
  },
  {
    key: '/control-orchestrator',
    icon: <OrderedListOutlined />,
    label: '控制编排',
    requires: 'orchestrator',
  },
  {
    key: '/security',
    icon: <SafetyCertificateOutlined />,
    label: '纵密',
    children: [
      { key: '/security-login', label: '登录' },
      { key: '/security-access', label: '访问通路' },
      { key: '/security-config', label: 'DSP 网络配置' },
    ],
  },
  {
    key: '/software-update',
    icon: <CloudDownloadOutlined />,
    label: '软件更新',
  },
  {
    key: '/settings',
    icon: <EllipsisOutlined />,
    label: '更多',
  },
];

const MainLayout: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { hasAvailableUpdate } = useAppUpdate();
  const { can, mode, desktopRuntime } = useAppMode();
  const desktop = isPlatformDesktop();
  const [draftStore] = useState(createConfigDraftStore);
  const workspaceDraftIdentity = useSyncExternalStore(subscribeWorkspace, getWorkspaceDraftIdentity);
  const connectionChange = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const path = location.pathname;
  const [visit, setVisit] = useState({ path, mode, id: 0 });
  if (visit.path !== path || visit.mode !== mode) setVisit({ path, mode, id: visit.id + 1 });
  const [target, setTarget] = useState<{ visitId: number; revision: number; scope: string | null; remote: boolean }>();
  const [targetRetry, retryTarget] = useState(0);
  const needsOnlineTarget = mode === 'online' && desktopRuntime;
  const visitId = visit.id;
  useEffect(() => {
    if (!needsOnlineTarget || connectionChange.pending) return;
    let current = true;
    void invoke<{ remote: boolean; device_id: string | null; endpoint: string | null; manager_addr: string }>('remote_connection_status')
      .then((status) => {
        if (!current) return;
        const scope = status.remote
          ? status.endpoint && status.device_id && JSON.stringify(['remote', status.endpoint, status.device_id])
          : status.manager_addr && JSON.stringify(['direct', status.manager_addr]);
        setTarget({ visitId, revision: connectionChange.revision, scope: scope || null, remote: status.remote });
      })
      .catch((error: unknown) => {
        if (!current) return;
        console.warn('无法确认配置草稿所属设备', error);
        setTarget({ visitId, revision: connectionChange.revision, scope: null, remote: false });
      });
    return () => { current = false; };
  }, [needsOnlineTarget, connectionChange, targetRetry, visitId]);
  const targetVerified = !connectionChange.pending && target?.visitId === visitId && target.revision === connectionChange.revision;
  const draftScope = mode === 'offline'
    ? workspaceDraftIdentity ? `offline:${workspaceDraftIdentity}` : null
    : needsOnlineTarget ? targetVerified ? target?.scope ?? null : null : 'browser';
  const draftPage = configDraftPages.has(path);
  const targetPending = draftPage && needsOnlineTarget && !targetVerified;
  const [collapsed, setCollapsed] = useState(false);
  // 分组只负责展开，页面级视图切换继续放在顶部。
  const parentMenuKeys = new Set(['/ops', '/protocol', '/security']);
  const renderedMenuItems = useMemo(
    () =>
      menuItems
        .filter((item) => !item.requires || can(item.requires))
        .map((item) => ({
          ...item,
          ...(item.children
            ? {
                children: item.children
                  .filter((child) => (!child.requires || can(child.requires)) && (!child.desktopOnly || desktop))
                  .map(({ key, label }) => ({ key, label })),
              }
            : {}),
          ...(item.key === '/software-update'
            ? {
                icon: (
                  <Badge dot={hasAvailableUpdate} offset={[2, 1]} className="main-layout-update-badge">
                    <CloudDownloadOutlined />
                  </Badge>
                ),
              }
            : {}),
        })),
    [can, desktop, hasAvailableUpdate],
  );

  const selectedKey = location.pathname;
  const navigableKeys = useMemo(
    () =>
      renderedMenuItems.flatMap((item) =>
        item.children ? item.children.map((child) => child.key) : [item.key],
      ),
    [renderedMenuItems],
  );
  const openKeys = renderedMenuItems
    .filter((item) => item.children?.some((child) => selectedKey.startsWith(child.key)))
    .map((item) => item.key);
  const [expandedMenu, setExpandedMenu] = useState({ locationKey: location.key, keys: openKeys });
  // 路由切换时同步外部导航状态；保留同一路由上用户主动收起分组的选择。
  if (expandedMenu.locationKey !== location.key) {
    setExpandedMenu({ locationKey: location.key, keys: [...new Set([...expandedMenu.keys, ...openKeys])] });
  }

  // 当前页面在该模式下不可用时（例如离线模式下的系统总览），跳到第一个可用页面。
  useEffect(() => {
    if (navigableKeys.includes(selectedKey)) {
      return;
    }

    const fallback = navigableKeys.find((key) => key !== '/protocol');

    if (fallback) {
      console.info('[离线工作区] 当前页面在该模式下不可用，已跳转', { from: selectedKey, to: fallback });
      navigate(fallback, { replace: true });
    }
  }, [navigableKeys, navigate, selectedKey]);

  const currentLabel =
    renderedMenuItems.find((item) => item.key === selectedKey)?.label ||
    renderedMenuItems
      .flatMap((item) => ('children' in item ? item.children || [] : []))
      .find((child) => child.key === selectedKey)?.label ||
    'MskDSP';
  const menuWithDraftLabels = useMemo(() => renderedMenuItems.map((item) => ({
    ...item,
    label: configDraftPages.has(item.key) ? <DraftMenuLabel page={item.key} label={item.label} /> : item.label,
    children: item.children?.map((child) => ({
      ...child,
      label: configDraftPages.has(child.key) ? <DraftMenuLabel page={child.key} label={child.label} /> : child.label,
    })),
  })), [renderedMenuItems]);
  const isSecurityPage = renderedMenuItems.some(item => item.key === '/security' && item.children?.some(child => child.key === selectedKey));
  const isProtocolPage = location.pathname.startsWith('/protocol/');
  const isIec61850Page = location.pathname === '/protocol/iec61850';
  const isIec104Page = path === IEC104_PATH;
  const isControlPage = location.pathname === '/control' || location.pathname.startsWith('/control/');
  const isDataBusPage = location.pathname.startsWith('/data-bus');
  const isSoftwareUpdatePage = location.pathname.startsWith('/software-update');
  const isRemoteOpsPage = selectedKey === REMOTE_OPS_PATH;
  const suppressHeaderTitle = isProtocolPage || isControlPage;
  const contentOverflow = location.pathname.startsWith('/module-ops') || isProtocolPage || isControlPage || location.pathname.startsWith('/calc') || location.pathname.startsWith('/control-orchestrator') ? 'hidden' : 'auto';

  return (
    <ConfigDraftContext.Provider value={{
      store: draftStore, scope: draftScope ?? 'unavailable',
      platformRemote: Boolean(needsOnlineTarget && targetVerified && target?.remote),
    }}>
    <Layout style={{ height: '100%', minHeight: 0, overflow: 'hidden' }}>
      <Sider
        collapsible
        collapsed={collapsed}
        onCollapse={value => {
          setCollapsed(value);
          if (!value) setExpandedMenu(previous => ({ locationKey: location.key, keys: [...new Set([...previous.keys, ...openKeys])] }));
        }}
        width={200}
        className="main-layout-sider"
        style={{ borderRight: '1px solid #3e3e42' }}
      >
        <div
          style={{
            height: 48,
            display: 'flex',
            alignItems: 'center',
            justifyContent: collapsed ? 'center' : 'flex-start',
            padding: collapsed ? 0 : '0 16px',
            borderBottom: '1px solid #3e3e42',
          }}
        >
          <Text
            strong
            style={{ color: '#fff', fontSize: collapsed ? 14 : 16, whiteSpace: 'nowrap' }}
          >
            {collapsed ? 'DSP' : 'MskDSP 控制台'}
          </Text>
        </div>
        <div className="main-layout-sider-menu-wrap">
          <Menu
            theme="dark"
            mode="inline"
            selectedKeys={[selectedKey]}
            openKeys={expandedMenu.keys}
            onOpenChange={keys => setExpandedMenu({ locationKey: location.key, keys })}
            items={menuWithDraftLabels}
            className="main-layout-sider-menu"
            onClick={({ key }) => {
              if (!parentMenuKeys.has(key)) {
                if (key.startsWith('/security-')) console.info('[纵密导航] 打开独立页面', { path: key });
                navigate(key);
              }
            }}
          />
        </div>
      </Sider>
      <Layout style={{ minWidth: 0, minHeight: 0 }}>
        <Header
          style={{
            padding: '0 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid #3e3e42',
            height: 48,
          }}
        >
          <div className={`protocol-header-main${suppressHeaderTitle ? ' is-protocol' : ''}`}>
            {!suppressHeaderTitle ? (
              <Text strong className="protocol-header-title-text">
                {isSecurityPage ? `纵密 · ${currentLabel}` : currentLabel}
              </Text>
            ) : null}
            {isProtocolPage && !isIec61850Page ? <ProtocolHeaderViewSwitcher includeSoe={isIec104Page && can('soe')} /> : null}
            {isControlPage ? <ControlHeaderViewSwitcher /> : null}
            {isDataBusPage ? <DataBusHeaderViewSwitcher /> : null}
            {isSoftwareUpdatePage ? <SoftwareUpdateHeaderViewSwitcher /> : null}
          </div>
          <Space size={12} align="center">
            <LowerUpdateDeploymentHeader />
            <OfflineModeControls />
            <PlatformAccountControl />
          </Space>
        </Header>
        <Content
          style={{
            padding: 0,
            overflow: contentOverflow,
            display: 'flex',
            flexDirection: 'column',
            minWidth: 0,
            minHeight: 0,
          }}
        >
          {navigableKeys.includes(REMOTE_OPS_PATH) && <RemoteOpsHost visible={isRemoteOpsPage} />}
          {targetPending ? <Spin style={{ marginTop: 24 }} /> : draftPage && !draftScope
            ? <Alert type="error" showIcon title="无法确认当前配置目标" action={needsOnlineTarget
              ? <Button size="small" onClick={() => { setTarget(undefined); retryTarget((value) => value + 1); }}>重试</Button>
              : undefined} />
            : <Outlet key={draftPage ? draftScope : 'page'} />}
        </Content>
      </Layout>
    </Layout>
    </ConfigDraftContext.Provider>
  );
};

export default MainLayout;
