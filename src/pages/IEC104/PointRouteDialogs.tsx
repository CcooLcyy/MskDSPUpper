import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, App, Button, Input, Modal, Select, Space, Table, Typography } from 'antd';
import { UNSAFE_DataRouterContext, useBlocker } from 'react-router-dom';
import { invoke } from '@tauri-apps/api/core';
import type { DcEndpoint, DcRoute, Iec104Point } from '../../adapters';
import { useAppMode } from '../../offline/app-mode-context';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText } from '../../utils/runtime-restart';
import { modeDeviceLabel, type ModeDevice } from './communication-mode';
import { canChangeSource, isRoutablePoint, type RouteEdit, type RouteTarget } from './point-routes';
import { PointReportPreview, type PreviewContext } from './PointRouteCells';
import { sameSources, sourceLabel, validateSources, type SourceChoice } from './route-workspace';
import RouteSourcePicker, { RouteSourcePreview } from './RouteSourcePicker';

const { Text } = Typography;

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

type SourceLine = { id: number; value?: SourceChoice; locked: boolean };

export function RouteDetails({ target, point, routes, initial, preview, editable, busy, joinDraft, onStage, onClose }: {
  target: RouteTarget; point: Iec104Point; routes: DcRoute[]; initial?: SourceChoice[]; preview: PreviewContext;
  editable: boolean; busy: boolean; joinDraft: boolean; onStage: (after: DcEndpoint[]) => void; onClose: () => void;
}) {
  const { modal } = App.useApp();
  const original = routes.map(route => route.src);
  const [lines, setLines] = useState<SourceLine[]>(() => {
    const values = initial ?? original;
    return values.length ? values.map((value, id) => ({
      id, value, locked: 'tag' in value && routes.some(route => !canChangeSource(route) && sameSources([route.src], [value])),
    })) : initial ? [] : [{ id: 0, locked: false }];
  });
  const nextId = useRef(lines.length);
  const [dirty, setDirty] = useState(false);
  const after = lines.flatMap(({ value }) => value && 'tag' in value ? [value] : []);
  const writable = editable && isRoutablePoint(point);
  const invalid = after.length !== lines.length ? '请选择完整的连接和标签，或移除未填完的来源。'
    : validateSources(routes, after);
  const cancel = () => {
    if (busy) return;
    if (!dirty) return onClose();
    modal.confirm({
      title: '放弃本次来源修改？', content: '之前加入的路由草稿不会改变。', mask: { closable: false },
      okText: '放弃修改', cancelText: '继续编辑', autoFocusButton: 'cancel', onOk: onClose,
    });
  };
  const change = (next: SourceLine[]) => { setDirty(true); setLines(next); };
  const unchanged = !initial && sameSources(original, after);
  return <Modal open centered width={740} title={writable ? '编辑路由' : '查看路由'} onCancel={cancel}
    style={{ maxWidth: 'calc(100vw - 16px)' }} styles={{ body: { maxHeight: '60dvh', overflowY: 'auto' } }}
    mask={{ closable: false }} keyboard={!busy} closable={!busy}
    footer={<Space wrap>
      {writable && <Button type="primary" loading={busy} disabled={!!invalid || unchanged || !dirty}
        onClick={() => onStage(after)}>{joinDraft ? '加入路由草稿' : '核对变更'}</Button>}
      <Button disabled={busy} onClick={cancel}>{writable ? '取消' : '关闭'}</Button>
    </Space>}>
    <div className="iec104-route-detail">
      <Text strong>{target.connName} / {point.tag} · IOA {point.ioa}</Text>
      {initial && <Text type="secondary">以下为本次草稿中的来源，尚未保存。</Text>}
      <div className="iec104-route-comparison"><Text type="secondary">上送值预览</Text>
        <PointReportPreview point={point} context={preview} />
      </div>
      {lines.length > 1 && <Alert type="warning" showIcon title="多个来源写入同一点，后到的值会覆盖前值。" />}
      {lines.map((line, i) =>
        <div className="iec104-route-item" key={line.id}>
          <div className="iec104-route-comparison">
            <Text strong>来源 {i + 1}{line.locked && ' · 受保护'}</Text>
            {writable && !line.locked && <Button danger type="text" size="small" disabled={busy}
              onClick={() => change(lines.filter(row => row !== line))}>移除此来源</Button>}
          </div>
          {writable && !line.locked ? <RouteSourcePicker target={target} unassigned={0} label={'来源 ' + (i + 1) + '，'}
            disabled={busy} realtime={preview.available} value={line.value}
            onChange={value => change(lines.map(row => row === line ? { ...row, value } : row))} />
            : line.value && 'tag' in line.value && <>
              <Text>{sourceLabel(line.value)}</Text>
              <RouteSourcePreview value={line.value} realtime={preview.available} />
            </>}
        </div>)}
      {writable && <div>
        <Button disabled={busy} onClick={() => change([...lines, { id: nextId.current++, locked: false }])}>添加来源</Button>
      </div>}
      {writable && !lines.length && original.length > 0 && <Text type="danger">保存后将移除此点的全部路由。</Text>}
      {writable && dirty && invalid && <Text type="danger" role="alert">{invalid}</Text>}
      <Text type="secondary">上送值取自目的端最新数据，换源后可能暂时保留旧值。请核对数据时间，主站接收情况需另行确认。</Text>
    </div>
  </Modal>;
}

function editKind(change: RouteEdit) {
  return !change.before.length ? '新增' : !change.after.length ? '移除' : '修改';
}

function Sources({ values, other, before }: { values: DcEndpoint[]; other: DcEndpoint[]; before?: boolean }) {
  if (!values.length) return <Text type="secondary">未配置</Text>;
  return <div className="iec104-route-cell">{values.map((value, i) => {
    const kept = other.some(item => sameSources([value], [item]));
    return <div key={i}>
      <Text type={kept ? 'secondary' : before ? 'danger' : 'success'}>{kept ? '保留' : before ? '移除' : '新增'}</Text>
      {' '}{sourceLabel(value)}
    </div>;
  })}</div>;
}

export function RouteReview({ target, generation, changes, total, hiddenCount, busy, reading, allowed, error: planError, onClose, onSubmit }: {
  target: RouteTarget; generation?: string; changes: RouteEdit[]; total: number; hiddenCount: number;
  busy: boolean; reading: boolean; allowed: boolean; error?: string; onClose: () => void; onSubmit: () => void;
}) {
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('全部变更');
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
  const keyword = search.trim().toLocaleLowerCase();
  const kinds = ['移除', '修改', '新增'];
  const matchesSource = (source: DcEndpoint) => sourceLabel(source).toLocaleLowerCase().includes(keyword);
  const filtered = changes.filter(change => (kind === '全部变更' || kind === editKind(change))
    && (!keyword || change.point.tag.toLocaleLowerCase().includes(keyword) || String(change.point.ioa).includes(keyword)
      || change.before.some(route => matchesSource(route.src)) || change.after.some(matchesSource)));
  const sorted = kinds.flatMap(k => filtered.filter(item => editKind(item) === k));
  const removeCount = changes.reduce((n, row) => n + row.before.filter(old =>
    !row.after.some(next => sameSources([old.src], [next]))).length, 0);
  const additions = changes.reduce((n, row) => n + row.after.length - row.before.length, removeCount);

  return <Modal open centered width={1020} title="核对路由变更"
    style={{ maxWidth: 'calc(100vw - 16px)' }} styles={{ body: { maxHeight: '65dvh', overflowY: 'auto' } }}
    mask={{ closable: false }} closable={!busy} keyboard={!busy} onCancel={() => { if (!busy) onClose(); }}
    footer={<Space wrap>
      <Button type="primary" loading={busy} disabled={!allowed || !same || !deviceName || !!error || !!planError || !changes.length}
        onClick={onSubmit}>{local ? '保存到工作区' : '确认保存全部 ' + changes.length + ' 个点的路由'}</Button>
      <Button autoFocus disabled={busy} onClick={onClose}>返回编辑</Button>
    </Space>}>
    {router && busy && <RouteWriteGuard />}
    <div className="iec104-route-detail">
      {!same || error ? <Alert type="error" showIcon title={error || '目标设备已变化，请返回重新核对'} />
        : <Text strong>{deviceName || '正在核对设备…'} / {target.connName}（ID {target.connId}）</Text>}
      {planError && <Alert type="error" showIcon title={planError} />}
      {reading ? <Text role="status">正在核对当前连接的路由…</Text>
        : <Text>已选 {total} 个点位，其中 {hiddenCount} 个在原筛选外。变更 {changes.length} 个，保持原样 {total - changes.length} 个。</Text>}
      {!!removeCount && <Alert type="warning" showIcon title={'将移除 ' + removeCount + ' 条原路由'}
        description={additions ? '先添加新来源并回读核对，再精确移除。期间可能同时收到多个来源的值。'
          : '移除后这些来源将停止向对应点位转发，目的端可能暂时保留旧值。'} />}
      <Space wrap>
        <Input allowClear aria-label="搜索变更点和来源" placeholder="搜索 Tag、IOA 或来源" value={search}
          onChange={event => { setSearch(event.target.value); setPage(1); }} />
        <Select aria-label="筛选变更" value={kind} style={{ minWidth: 132 }}
          options={['全部变更', ...kinds].map(value => ({ value, label: value + ' · '
            + (value === '全部变更' ? changes.length : changes.filter(row => editKind(row) === value).length) }))}
          onChange={v => { setKind(v); setPage(1); }} />
        <Text type="secondary">显示 {sorted.length} / {changes.length}，筛选不改变保存范围</Text>
      </Space>
      <Table<RouteEdit> size="small" scroll={{ x: 720, y: '32dvh' }} rowKey={row => row.point.tag}
        dataSource={sorted} pagination={{ current: page, onChange: setPage, pageSize: 30, showSizeChanger: false, hideOnSinglePage: true }}
        loading={reading} locale={{ emptyText: reading ? '正在核对路由…' : '没有符合条件的变更' }}
        columns={[
          { title: '104 点位', width: 190, render: (_, row) => <div className="iec104-route-cell">
            <Text strong>{row.point.tag}</Text><Text type="secondary">IOA {row.point.ioa}</Text></div> },
          { title: '操作', width: 64, render: (_, row) => editKind(row) },
          { title: '原来源', render: (_, row) => <Sources before values={row.before.map(r => r.src)} other={row.after} /> },
          { title: '新来源', render: (_, row) => <Sources values={row.after} other={row.before.map(r => r.src)} /> },
        ]} />
      <Text type="secondary">{local ? '仅更新本地工作区，未下发到设备。' : '仅更新数据总线路由，保留 104 点表和连接运行状态。'}</Text>
    </div>
  </Modal>;
}
