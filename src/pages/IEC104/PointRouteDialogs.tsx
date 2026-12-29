import { useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { Alert, App, Button, Modal, Pagination, Space, Typography } from 'antd';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';
import { invoke } from '@tauri-apps/api/core';
import type { DcEndpoint, DcRoute, Iec104Point } from '../../adapters';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText } from '../../utils/runtime-restart';
import { modeDeviceLabel, type ModeDevice } from './communication-mode';
import { canChangeSource, isRoutablePoint, type RouteChange, type RouteTarget } from './point-routes';
import { PointReportPreview, type PreviewContext } from './PointRouteCells';
import { RouteSourcePreview } from './RouteSourcePicker';

const { Text } = Typography;
const pageSize = 6;
const sourceLabel = (source: DcEndpoint) => [source.module_name, source.conn_name, source.tag].join(' / ');

function RouteWriteGuard() {
  const blocker = useBlocker(true);
  const { message } = App.useApp();
  useEffect(() => {
    if (blocker.state === 'blocked') {
      blocker.reset();
      message.warning('正在保存路由，请等待本次操作完成后切页');
    }
  }, [blocker, message]);
  return null;
}

export function RouteDetails({ target, point, routes, preview, editable, onChange, onClose }: {
  target: RouteTarget; point: Iec104Point; routes: DcRoute[]; preview: PreviewContext;
  editable: boolean; onChange: (previous: DcRoute) => void; onClose: () => void;
}) {
  const [page, setPage] = useState(1);
  const changeable = routes.length === 1 && isRoutablePoint(point) && canChangeSource(routes[0]);
  return <Modal open centered width={620} title="查看路由" onCancel={onClose}
    style={{ maxWidth: 'calc(100vw - 16px)' }} styles={{ body: { maxHeight: '60dvh', overflowY: 'auto' } }}
    footer={<Space wrap>
      {changeable && <Button disabled={!editable} onClick={() => onChange(routes[0])}>更换来源</Button>}
      <Button onClick={onClose}>关闭</Button>
    </Space>}>
    <div className="iec104-route-detail">
      <Text strong>{target.connName} / {point.tag} · IOA {point.ioa}</Text>
      <div className="iec104-route-comparison"><Text type="secondary">上送值预览</Text>
        <PointReportPreview point={point} context={preview} />
      </div>
      {routes.length > 1 && <Alert type="warning" showIcon title="有多个来源，后到的值会覆盖前值。请在数据总线核对后处理。" />}
      {changeable && !editable && <Text type="secondary">请先处理路由草稿或核对连接状态，再更换来源。</Text>}
      {routes.slice((page - 1) * pageSize, page * pageSize).map((route, i) =>
        <div className="iec104-route-item" key={JSON.stringify([sourceLabel(route.src), i])}>
          <Text>{sourceLabel(route.src)}</Text>
          <RouteSourcePreview value={route.src} realtime={preview.available} />
        </div>)}
      <Pagination current={page} pageSize={pageSize} total={routes.length} onChange={setPage}
        size="small" hideOnSinglePage showSizeChanger={false} />
      <Text type="secondary">上送值取自目的端最新数据。更换来源后可能暂时保留旧值，请核对数据时间。预览不代表主站已接收。</Text>
    </div>
  </Modal>;
}

export function RouteReview({ target, generation, changes, protectedCount, hiddenCount, busy, allowed, onClose, onSubmit }: {
  target: RouteTarget; generation?: string; changes: RouteChange[]; protectedCount: number; hiddenCount: number;
  busy: boolean; allowed: boolean; onClose: () => void; onSubmit: () => void;
}) {
  const [page, setPage] = useState(1);
  const router = useContext(UNSAFE_DataRouterContext);
  const { can, workspace, desktopRuntime, switching } = useAppMode();
  const local = can('workspace.manage');
  const device = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const [initial] = useState(() => ({ device, generation, local }));
  const [label, setLabel] = useState('');
  const [error, setError] = useState('');
  const same = device === initial.device && !device.pending && !switching && generation === initial.generation && local === initial.local;
  useEffect(() => {
    if (!same || local || !desktopRuntime) return;
    let cancelled = false;
    void invoke<ModeDevice>('remote_connection_status').then(status => {
      if (!cancelled) setLabel(modeDeviceLabel(status, generation));
    }).catch(cause => {
      if (!cancelled) setError(formatErrorText(cause) || '无法核对当前设备');
    });
    return () => { cancelled = true; };
  }, [same, local, desktopRuntime, generation]);
  const deviceName = local ? '离线工作区 · ' + (workspace?.workspace_name ?? '未命名工作区')
    : desktopRuntime ? label : '浏览器模拟 · 不向设备发送';
  const replace = !!changes[0]?.previous;
  const action = replace ? '确认更换来源' : '确认添加 ' + changes.length + ' 条路由';
  return <Modal open centered width={760} title={replace ? '核对来源变更' : '核对新增路由'}
    style={{ maxWidth: 'calc(100vw - 16px)' }} styles={{ body: { maxHeight: '60dvh', overflowY: 'auto' } }}
    mask={{ closable: false }} closable={!busy} keyboard={!busy} onCancel={() => { if (!busy) onClose(); }}
    footer={<Space wrap>
      <Button type="primary" loading={busy} disabled={!allowed || !same || !deviceName || !!error || !changes.length}
        onClick={onSubmit}>{local ? '保存到工作区' : action}</Button>
      <Button autoFocus disabled={busy} onClick={onClose}>返回编辑</Button>
    </Space>}>
    {router && busy && <RouteWriteGuard />}
    <div className="iec104-route-detail">
      {!same || error ? <Alert type="error" showIcon title={error || '目标设备已变化，请返回重新核对'} />
        : <Text strong>{deviceName || '正在核对设备…'}　/　{target.connName}（ID {target.connId}）</Text>}
      <Text>已选 {changes.length + protectedCount} 个点位，其中 {hiddenCount} 个在原筛选外。保留 {protectedCount} 个点位的原配置。</Text>
      {replace && <Alert type="warning" showIcon title="先添加新来源，核对成功后再移除原来源"
        description="两步之间可能同时收到两个来源的值。若删除失败，请在数据总线核对两条路由。" />}
      {changes.slice((page - 1) * pageSize, page * pageSize).map(({ point, source, previous }) =>
        <div className="iec104-route-item" key={point.tag}>
          <Text strong>IOA {point.ioa}　{point.tag}</Text>
          {previous && <Text type="secondary">原来源　{sourceLabel(previous.src)}</Text>}
          <Text>{previous ? '新来源' : '来源'}　{sourceLabel(source)}</Text>
        </div>)}
      <Pagination current={page} pageSize={pageSize} total={changes.length} onChange={setPage}
        size="small" hideOnSinglePage showSizeChanger={false} />
      <Text type="secondary">{local ? '仅更新本地工作区，未下发到设备。' : '仅更新数据总线路由，保留 104 点表和连接运行状态。'}</Text>
    </div>
  </Modal>;
}
