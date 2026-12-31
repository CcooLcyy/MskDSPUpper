import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Button, Checkbox, Input, Modal, Select, Space, Table, Tabs, Typography } from 'antd';
import type { Iec104Point } from '../../adapters';
import { captureModbusTarget, type RouteOriginDevice } from '../../features/modbus-templates/route-origin';
import { formatErrorText } from '../../utils/runtime-restart';
import { readAgcEchoDirectory } from './station-route-directory';
import type { RouteTarget } from './point-route-service';
import { sourceLabel, type PointRouteIndex, type RouteDraft } from './route-workspace';
import {
  AGC_ECHO_FIELD, applyStationEcho, createStationMatch, planStationMatch, pointKind, refreshStationMatch, sectionKinds,
  sectionTitle, stationCatalog, stationRanges, type StationEchoScope,
  type MatchSection, type SectionKind, type StationMatch, type StationPreview, type StationProposal,
} from './station-route-match';
import StationDeviceOrder from './StationDeviceOrder';
import StationDevicePicker from './StationDevicePicker';
import StationSectionEditor from './StationSectionEditor';
import './station-route-match.css';

interface Props {
  target: RouteTarget & { isCurrent: () => boolean };
  draft: RouteDraft;
  points: Iec104Point[];
  index?: PointRouteIndex;
  disabled: boolean;
  hiddenCount: number;
  onApply: (match: StationMatch, proposals: StationProposal[]) => void;
  onClose: () => void;
}

function MatchPreview({ match, rows, previous }: {
  match: StationMatch; rows: StationPreview[]; previous: number;
}) {
  const [filter, setFilter] = useState('全部');
  const [echoOnly, setEchoOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const keyword = search.trim().toLowerCase();
  const echoes = rows.filter(row => row.echo);
  const scope = echoOnly ? echoes : rows;
  const counts = new Map<string, number>();
  for (const row of scope) counts.set(row.reason, (counts.get(row.reason) ?? 0) + 1);
  const visible = scope.filter(row => (filter === '全部' || (filter === '跳过' ? !row.proposal : row.reason === filter))
    && (!keyword || [row.point?.tag, String(row.ioa), match.devices[row.position].connection.conn_name, row.proposal?.source.tag,
      ...(row.echo?.source ? [row.echo.memberName, row.echo.source.conn_name, row.echo.writeTag] : [])]
      .some(text => text?.toLowerCase().includes(keyword))));
  const add = rows.filter(row => row.reason === '新增').length;
  const replace = rows.filter(row => row.reason === '替换').length;
  const skips = rows.length - add - replace;
  const skippedInScope = scope.filter(row => !row.proposal).length;
  const options = [['全部', scope.length], ['跳过', skippedInScope], ...counts.entries()].map(([value, n]) => ({
    value: String(value), label: value + ' · ' + n,
  }));
  return <div className="iec104-match-stack">
    <Typography.Text strong>预计新增 {add} 个点，替换 {replace} 个点，跳过 {skips} 项</Typography.Text>
    {!!echoes.length && <Typography.Text>
      AGC 单机命令回显共 {echoes.length} 项，预计加入 {echoes.filter(row => row.proposal).length} 项。
      回显是已发布的命令，增量模式上送变化量。设备执行结果请看反馈。
    </Typography.Text>}
    {!!previous && <Alert type="warning" showIcon title={'本次结果将重新生成草稿中的 ' + previous + ' 个批量匹配项'}
      description="不再匹配的批量项会从草稿撤回。已保存的路由、逐点修改和明确撤销的项保持不变。" />}
    <div className="iec104-match-tools">
      <Input size="small" allowClear value={search} style={{ width: 248 }} aria-label="搜索匹配结果"
        placeholder="搜索设备、成员、Tag 或 IOA" onChange={e => { setSearch(e.target.value); setPage(1); }} />
      <Select size="small" style={{ width: 206 }} aria-label="筛选匹配结果" value={filter} options={options}
        onChange={value => { setFilter(value); setPage(1); }} />
      {!!echoes.length && <Checkbox checked={echoOnly} onChange={e => { setEchoOnly(e.target.checked); setFilter('全部'); setPage(1); }}>
        仅看 AGC 回显
      </Checkbox>}
      <Typography.Text type="secondary">显示 {visible.length} / {rows.length} 项，筛选不改变加入范围</Typography.Text>
    </div>
    <Table<StationPreview> size="small" dataSource={visible} rowKey={r => [r.kind, r.position, r.ioa].join('-')}
      pagination={{ current: page, onChange: setPage, pageSize: 30, showQuickJumper: true, showSizeChanger: false }}
      scroll={{ x: 880, y: '35dvh' }}
      locale={{ emptyText: rows.length ? '没有符合条件的结果' : '请在遥信或遥测中指定起始点、每台占用的 IOA 数和来源点' }}
      columns={[
        { title: '采集设备', width: 178, render: (_, r) => (r.position + 1) + ' · ' + match.devices[r.position].connection.conn_name },
        { title: '104 点位', width: 204, render: (_, r) => <div className="iec104-match-cell">
          <span>{sectionTitle(r.kind)} · IOA {r.ioa}</span>{r.point?.tag}</div> },
        { title: '处理', width: echoes.length ? 160 : 122, render: (_, r) => <Typography.Text type={
          r.proposal ? (r.before.length ? 'warning' : 'success') : r.echo?.reason === r.reason ? 'warning' : 'secondary'
        }>{r.reason}</Typography.Text> },
        { title: '原来源', render: (_, r) => r.before.map(row => sourceLabel(row.src)).join('、') || '—' },
        { title: '新来源', render: (_, r) => r.echo?.source ? <div className="iec104-match-cell">
          <span>{r.proposal ? '' : '候选 · '}{sourceLabel(r.echo.source)}</span>
          <Typography.Text type="secondary">{r.echo.memberName} · 写入 {r.echo.writeTag} · {r.echo.delta ? '增量' : '绝对值'} kW</Typography.Text>
        </div> : r.proposal ? sourceLabel(r.proposal.source) : '—' },
      ]} />
  </div>;
}

export default function StationRouteMatcher({ target, draft, points, index, disabled, hiddenCount, onApply, onClose }: Props) {
  const { modal } = App.useApp();
  const [match, setMatch] = useState(() => draft.match ?? createStationMatch([]));
  const [picking, setPicking] = useState(!draft.match);
  const [confirmed, setConfirmed] = useState(!!draft.match);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState('');
  const [echoBusy, setEchoBusy] = useState(false);
  const [echoError, setEchoError] = useState('');
  const echoRequest = useRef<symbol | null>(null);
  useEffect(() => () => { echoRequest.current = null; }, []);
  const [step, setStep] = useState('order');
  const previous = [...draft.rows.values()].filter(row => row.kind === 'group').length;
  const sections = sectionKinds.filter(kind => draft.targets.some(point => pointKind(point) === kind));
  const { devices, manual } = match;
  const hasGroups = useMemo(() => stationCatalog({ devices, manual }).groups.length > 0, [devices, manual]);
  const plan = useMemo(() => step === 'preview' && confirmed && index
    ? planStationMatch(match, draft, points, index) : undefined, [step, confirmed, index, match, draft, points]);

  const cancel = () => {
    if (!dirty) return onClose();
    modal.confirm({
      title: '放弃本次设备匹配修改？', content: '已加入点表的路由草稿会保留。', mask: { closable: false },
      okText: '放弃修改', cancelText: '继续匹配', autoFocusButton: 'cancel', onOk: onClose,
    });
  };
  const updateOrder = (next: Pick<StationMatch, 'devices' | 'manual'>) => {
    const updated = refreshStationMatch(match, next.devices, next.manual);
    const prior = new Map(devices.map(d => [d.connection.conn_id, d.readTableKey]));
    const regrouped = updated.devices.filter(({ connection: c, readTableKey }) => prior.has(c.conn_id)
      && !updated.manual.has(c.conn_id) && prior.get(c.conn_id) !== readTableKey).length;
    const count = (item: StationMatch) => sectionKinds.reduce((n, kind) =>
      n + [...item.sections[kind].fields.values()].reduce((sum, fields) => sum + fields.size, 0), 0);
    const removed = count(match) - count(updated);
    const shifted = sections.filter(kind => {
      const before = stationRanges(match, kind);
      const after = stationRanges(updated, kind);
      return before.starts.some((start, i) => start !== after.starts[i] || before.widths[i] !== after.widths[i]);
    });
    const warnings: string[] = [];
    if (regrouped) warnings.push(regrouped + ' 台设备的读取点配置已变化，请核对新分组和来源。');
    if (shifted.length) warnings.push(shifted.map(sectionTitle).join('、') + '地址范围已变化，请核对每台 IOA 数和起点。');
    if (removed > 0) warnings.push('已清除 ' + removed + ' 个失效的来源选择，请重新核对匹配。');
    if ([...match.sections[2].fields.values()].some(fields => [...fields.values()].includes(AGC_ECHO_FIELD))) {
      warnings.push('设备已重新读取或调整，请重新匹配 AGC 单机命令回显。');
    }
    setNotice(warnings.join(''));
    setEchoError('');
    setMatch(updated);
    setConfirmed(false);
    setDirty(true);
  };
  const loaded = (next: RouteOriginDevice[]) => {
    updateOrder({ devices: next, manual });
    setPicking(false);
  };
  const updateSection = (kind: SectionKind, section: MatchSection) => {
    setEchoError('');
    setDirty(true);
    setMatch({ ...match, sections: { ...match.sections, [kind]: section } });
  };
  const confirmOrder = () => {
    setConfirmed(true);
    setStep(String(sections[0]));
  };
  const blocked = disabled || !index;
  const matchEcho = async (scope: StationEchoScope) => {
    if (blocked || echoRequest.current || !scope.devices.length || !target.isCurrent()) return;
    const request = Symbol();
    echoRequest.current = request;
    const context = captureModbusTarget();
    const current = () => request === echoRequest.current && context() && target.isCurrent();
    setEchoBusy(true);
    setEchoError('');
    try {
      const directory = await readAgcEchoDirectory(scope.devices, current);
      if (!current()) return;
      const result = applyStationEcho(match, scope, directory);
      if (result.match === match) {
        setEchoError(result.warnings.join('。'));
        return;
      }
      setNotice(result.warnings.join('。'));
      setMatch(result.match);
      setDirty(true);
      setStep('preview');
    } catch (cause) {
      if (request === echoRequest.current && target.isCurrent()) setEchoError(formatErrorText(cause) || '读取 AGC 绑定失败，请重试');
    } finally {
      if (request === echoRequest.current) {
        echoRequest.current = null;
        setEchoBusy(false);
      }
    }
  };
  const actions = picking ? (devices.length ? <Button onClick={() => setPicking(false)}>返回原顺序</Button> : null)
    : step === 'order' ? <Button type="primary" disabled={blocked || !hasGroups || !sections.length} onClick={confirmOrder}>
      确认设备顺序
    </Button> : step === 'preview' ?
      <Button type="primary" disabled={blocked || !!plan?.error || !plan || (!plan.proposals.length && !previous)}
        onClick={() => { if (plan && target.isCurrent()) onApply(match, plan.proposals); }}>
        {plan?.proposals.length ? '加入路由草稿（' + plan.proposals.length + ' 点）' : previous ? '撤回原批量匹配项' : '加入路由草稿'}
      </Button> : <>
        {step === '1' && sections.includes(2) && <Button onClick={() => setStep('2')}>继续配遥测</Button>}
        <Button type="primary" disabled={blocked || echoBusy} onClick={() => setStep('preview')}>预览匹配结果</Button>
      </>;
  return <Modal open centered title="按设备匹配路由" width={1100} style={{ maxWidth: 'calc(100vw - 16px)' }}
    styles={{ body: { maxHeight: '66dvh', overflowY: 'auto' } }} mask={{ closable: false }} onCancel={cancel}
    footer={<Space wrap>{actions}<Button onClick={cancel}>取消</Button></Space>}>
    <div className="iec104-match-stack">
      <Typography.Text strong>{target.connName} · 已选 {draft.targets.length} 个点
        {hiddenCount > 0 && '（原筛选外 ' + hiddenCount + ' 个）'}</Typography.Text>
      {blocked && <Alert type="warning" showIcon title="连接或路由数据待核对，请返回点表刷新。" />}
      {echoBusy && <Typography.Text role="status">正在核对 AGC 控制组、写入路由和回显登记…</Typography.Text>}
      {step === '2' && echoError && <Alert type="error" showIcon title={echoError} />}
      {notice && <Alert type="warning" showIcon title={notice} closable onClose={() => setNotice('')} />}
      {picking ? <>
        {!!devices.length && <Typography.Text type="warning">增删设备后需重新配置两个分区，返回原顺序可以取消本次重选。</Typography.Text>}
        <StationDevicePicker target={target} previous={devices} onChange={() => setDirty(true)} onLoaded={loaded} />
      </> : <div inert={echoBusy} aria-busy={echoBusy}><Tabs activeKey={step} onChange={setStep} destroyOnHidden items={[
        { key: 'order', label: '设备对应', children: <div className="iec104-match-stack">
          <StationDeviceOrder match={match} onChange={updateOrder} onPick={() => setPicking(true)} />
          {!hasGroups && <Typography.Text type="warning">请至少为一台设备指定分组。</Typography.Text>}
        </div> },
        ...sections.map(kind => ({
          key: String(kind), label: sectionTitle(kind) + '匹配', disabled: !confirmed,
          children: index && <StationSectionEditor key={kind} kind={kind} match={match} targets={draft.targets}
            echoBusy={echoBusy} echoDisabled={blocked} onEcho={matchEcho}
            points={points} index={index} onChange={section => updateSection(kind, section)} />,
        })),
        { key: 'preview', label: '预览', disabled: !confirmed, children: plan?.error
          ? <Alert type="error" showIcon title={plan.error} />
          : plan && <MatchPreview rows={plan.rows} match={match} previous={previous} /> },
      ]} /></div>}
    </div>
  </Modal>;
}
