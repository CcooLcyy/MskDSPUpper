import { useEffect, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Card, Checkbox, Descriptions, Drawer, Form, Input, InputNumber, Space, Switch, Tag, Typography } from 'antd';
import { SettingOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { usePlatformAuth } from '../../auth/platform-auth-context';
import { useCapability } from '../../offline/use-capability';
import { platformDeviceLabel, sameDevicePlatform } from '../../utils/platform-device-identity';
import { usePlatformDevices } from './usePlatformDevices';
import { useFieldRelayStatus } from './useFieldRelayStatus';
import { createPlatformAccessController, FACTORY_PLATFORM_TARGET, isOrdinaryNetworkApplied, normalizeDeviceArchitecture, ordinaryNetworkPreset, type PlatformAccessRequest, type PlatformAccessStatus } from '../../utils/lower-platform-access';
import './DevicePlatformAccessCard.css';

const api = {
  read: () => invoke<PlatformAccessStatus>('get_lower_platform_access_config'),
  save: (request: PlatformAccessRequest) => invoke<PlatformAccessStatus>('set_lower_platform_access_config', { request }),
};

function DirectDeviceIdentity({ status, connectionKey }: { status: PlatformAccessStatus; connectionKey: number }) {
  const { snapshot } = usePlatformAuth();
  const samePlatform = sameDevicePlatform(snapshot.settings?.grpc_endpoint, status.platform_target);
  const scope = JSON.stringify([connectionKey, status.connection_generation, status.manager_address, status.device_id]);
  const list = usePlatformDevices(samePlatform, status.device_id, scope);
  if (!status.device_id) return <Typography.Text type="secondary">未配置设备 ID</Typography.Text>;
  const device = list.data?.find(item => item.device_id === status.device_id);
  const label = !samePlatform ? '登录平台与设备接入平台不同'
    : device ? platformDeviceLabel(device)
      : list.error ? '平台设备身份未核实' : list.loading ? '正在识别设备' : '未找到授权设备';
  return <Typography.Text type={device ? undefined : 'secondary'} title={`设备 ID：${status.device_id}`}>
    {label}
  </Typography.Text>;
}

export default function DevicePlatformAccessCard({ connectionKey, ready }: { connectionKey: number; ready: boolean }) {
  const canRead = useCapability('module.ops');
  const canWrite = useCapability('runtime.control');
  const desktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [controller] = useState(() => createPlatformAccessController(api));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const { form, status } = state;
  const current = desktop && ready && canRead && state.statusCurrent ? status : null;
  const relay = useFieldRelayStatus(current, connectionKey);
  const disabled = !desktop || !ready || !canRead || !canWrite || !status || state.loading || state.saving || state.needsReload;
  const connectionStatus = !status ? '未读取' : !status.enabled ? '未启用' : status.online ? '在线' : status.last_error ? '连接异常' : '正在连接';
  const connectionColor = status?.online ? 'green' : status?.enabled ? 'orange' : 'default';
  const networkSupported = Boolean(status?.network_config);
  const fixedNetwork = ordinaryNetworkPreset();
  const architecture = normalizeDeviceArchitecture(status?.device_architecture);
  const networkApplied = isOrdinaryNetworkApplied(status);
  const networkLabel = !status ? '未读取' : !networkSupported ? '当前下位机不支持' : !architecture ? '仅保存平台参数'
    : networkApplied ? '已应用' : architecture === 'arm64' && !status.network_config?.interface_name ? '未配置 684 出口' : '待应用';
  const notice = state.error ? `配置操作：${state.error}` : relay?.note
    || (!relay?.online && current?.last_error ? `下位机主动接入：${current.last_error}` : '');
  const architectureLabel = !status ? '未读取' : architecture === 'arm64' ? 'ARM64（DSP 设备）'
    : architecture === 'x64' ? 'x64（测试环境）' : status.device_architecture ? `${status.device_architecture}（未知架构）` : '未报告架构';

  useEffect(() => {
    controller.reset();
    if (!desktop || !ready || !canRead) return;
    let current = true;
    queueMicrotask(() => { if (current) void controller.read(); });
    const timer = window.setInterval(() => { if (!document.hidden) void controller.refreshRuntime(); }, 3000);
    return () => { current = false; window.clearInterval(timer); controller.reset(); };
  }, [controller, desktop, ready, canRead, connectionKey]);

  const openConfiguration = () => {
    console.info('[模块运维] 打开设备平台接入配置抽屉');
    setDrawerOpen(true);
  };

  return <>
    <Card size="small" className="device-platform-access-summary">
      <div className="device-platform-access-summary-row">
        <Space size={8} wrap>
          <Typography.Text strong>平台接入</Typography.Text>
          {current && <DirectDeviceIdentity status={current} connectionKey={connectionKey} />}
          <Typography.Text type="secondary">{current ? current.enabled ? '已启用' : '已停用' : '启用状态未读取'}</Typography.Text>
          {relay ? <Tag color={relay.color}>{relay.label}</Tag>
            : <Tag color={current ? connectionColor : 'default'}>{current ? `下位机主动接入 · ${connectionStatus}` : '远程状态未读取'}</Tag>}
        </Space>
        <Button icon={<SettingOutlined />} onClick={openConfiguration}>平台配置</Button>
      </div>
      {notice && <Typography.Paragraph
        className="device-platform-access-summary-error"
        type={state.error ? 'danger' : 'warning'}
        ellipsis={{ rows: 1, tooltip: true }}
      >{notice}</Typography.Paragraph>}
    </Card>
    <Drawer
      title="设备平台接入配置"
      open={drawerOpen}
      onClose={() => setDrawerOpen(false)}
      size={624}
      rootClassName="device-platform-access-drawer"
      destroyOnHidden={false}
      footer={<div className="device-platform-access-footer">
        <Typography.Text type="secondary">仅保存平台参数会保留下位机现有网络。配置断电后保留。</Typography.Text>
        <Space wrap>
          <Button loading={state.loading} disabled={!desktop || !ready || !canRead || state.saving} onClick={() => void controller.read()}>重新读取</Button>
          {architecture && networkSupported && <Button disabled={disabled} onClick={() => void controller.save('platform-and-network')}>
            {architecture === 'arm64' ? '保存并应用 684 出口' : '保存并使用系统网络'}
          </Button>}
          <Button type="primary" loading={state.saving} disabled={disabled} onClick={() => void controller.save('platform')}>保存平台参数</Button>
        </Space>
      </div>}
    >
      <Typography.Paragraph type="secondary">
        请先在平台备案并授权，填入设备 ID 和令牌，启用平台接入。远程模块离线时，已登录且直连设备的上位机会自动中继。模块恢复后自动切回。
      </Typography.Paragraph>
      {!desktop || !canRead ? <Alert type="info" title="请通过桌面上位机直连设备后配置平台接入" showIcon /> : <>
        <Descriptions size="small" column={1} className="device-platform-access-details">
          <Descriptions.Item label="平台地址">{FACTORY_PLATFORM_TARGET}</Descriptions.Item>
          <Descriptions.Item label="当前现场设备">{status?.manager_address ?? '请先连接并读取配置'}</Descriptions.Item>
          <Descriptions.Item label="设备架构">{architectureLabel}</Descriptions.Item>
          <Descriptions.Item label="当前远程通路">{relay ? <Tag color={relay.color}>{relay.label}</Tag> : '暂未核实'}</Descriptions.Item>
          <Descriptions.Item label="下位机主动接入">{current ? <Tag color={connectionColor}>{connectionStatus}</Tag> : '未读取'}</Descriptions.Item>
          <Descriptions.Item label="已有设备令牌">{status ? status.token_configured ? '已配置（不显示明文）' : '未配置' : '未读取'}</Descriptions.Item>
        </Descriptions>
        <div className="device-platform-access-messages">
          {state.error && <Alert type="error" title={state.error} showIcon />}
          {state.saved && <Alert type="success" title={state.savedWithNetwork ? '配置已持久保存并应用' : '平台参数已持久保存'} description="平台连接状态会持续刷新，是否连接成功请以当前状态为准。" showIcon />}
          {relay?.note && <Alert type="info" title={relay.note} showIcon />}
          {current?.last_error && <Alert type="warning" title="下位机主动接入异常" description={current.last_error} showIcon />}
          {status?.network_error && <Alert type="error" title="普通外网出口异常" description={status.network_error} showIcon />}
        </div>
        <Form layout="vertical" className="device-platform-access-form">
          <Form.Item label="启用平台接入">
            <Switch checked={form.enabled} disabled={disabled} onChange={enabled => controller.update({ enabled })} aria-label="启用设备平台接入" />
          </Form.Item>
          <Form.Item label="设备 ID" htmlFor="platform-access-device-id">
            <Input id="platform-access-device-id" value={form.device_id} disabled={disabled} maxLength={128} placeholder="平台分配的设备 ID" aria-label="平台设备 ID"
              onChange={event => controller.update({ device_id: event.target.value })} />
          </Form.Item>
          <Form.Item label="新设备令牌" htmlFor="platform-access-device-token" extra="留空保留已有令牌；更换设备 ID 时需提供新令牌，或关闭接入后清除旧令牌。">
            <Input.Password id="platform-access-device-token" value={form.device_token} disabled={disabled || form.clear_device_token} maxLength={4096} autoComplete="new-password"
              placeholder={status?.token_configured ? '留空保留已有令牌' : '输入平台分配的设备令牌'} aria-label="新设备令牌"
              onChange={event => controller.update({ device_token: event.target.value })} />
          </Form.Item>
          <Form.Item>
            <Checkbox checked={form.clear_device_token} disabled={disabled || !status?.token_configured}
              onChange={event => controller.update({ clear_device_token: event.target.checked, ...(event.target.checked ? { device_token: '' } : {}) })}>
              显式清除已有设备令牌（需先关闭平台接入）
            </Checkbox>
          </Form.Item>
          <Typography.Title level={5} className="device-platform-access-section-title">设备普通外网出口</Typography.Title>
          <Typography.Paragraph type="secondary">
            {architecture === 'arm64' ? '仅在使用 684 时选择“保存并应用 684 出口”。普通 IPv4 外网将通过 102 口连接 684，关闭平台接入后仍有效。纵密业务网络由纵密页面独立维护。'
              : architecture === 'x64' ? '选择“保存并使用系统网络”将清理本功能可能遗留的 DSP 出口配置，沿用服务器现有网络。'
                : '确认设备架构后才可配置普通外网出口。当前仅保存平台参数。'}
          </Typography.Paragraph>
          {status && !networkSupported && <Alert className="device-platform-access-network-notice" type="info" showIcon
            title="当前下位机不支持普通外网出口配置，请升级下位机。已有平台设置仍可保存。" />}
          {status && networkSupported && !architecture && <Alert className="device-platform-access-network-notice" type="info" showIcon
            title="当前下位机未报告受支持的架构，仅保存平台参数，不下发网络配置。" />}
          <Descriptions size="small" column={1} className="device-platform-access-network-status">
            {architecture === 'arm64' && <Descriptions.Item label="固定出口网口">102 口（{fixedNetwork.interface_name}）</Descriptions.Item>}
            {architecture === 'arm64' && <Descriptions.Item label="固定 IPv4 网关">{fixedNetwork.gateway}</Descriptions.Item>}
            {architecture === 'x64' && <Descriptions.Item label="普通外网出口">使用服务器现有网络</Descriptions.Item>}
            <Descriptions.Item label="DNS">沿用设备已有 DNS</Descriptions.Item>
            <Descriptions.Item label="普通出口状态">{networkLabel}</Descriptions.Item>
            <Descriptions.Item label="设备当前源地址">{status?.network_source_address || '--'}</Descriptions.Item>
          </Descriptions>
          <Typography.Paragraph type="secondary">上位机中继使用电脑现有网络，无需改动下位机普通外网出口。</Typography.Paragraph>
          <Typography.Title level={5} className="device-platform-access-section-title">远程 SSH</Typography.Title>
          <Form.Item label="允许远程 SSH">
            <Switch checked={form.ssh_enabled} disabled={disabled} onChange={ssh_enabled => controller.update({ ssh_enabled })} aria-label="允许远程 SSH" />
          </Form.Item>
          <Form.Item label="本机 SSH 端口" htmlFor="platform-access-ssh-port">
            <InputNumber id="platform-access-ssh-port" value={form.ssh_port || null} min={1} max={65535} precision={0} disabled={disabled || !form.ssh_enabled} placeholder="默认 10022"
              aria-label="下位机本机 SSH 端口" onChange={port => controller.update({ ssh_port: port ?? 0 })} />
          </Form.Item>
        </Form>
      </>}
    </Drawer>
  </>;
}
