import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Collapse, Input, Modal, Space, Tag, Typography, theme } from 'antd';
import { api } from '../../adapters';
import type { AvcGroupInfo, AvcLocalVoltagePolicy, AvcLocalVoltagePolicyInfo } from '../../adapters';
import { useAppMode } from '../../offline/app-mode-context';
import { ConfigDraftContext } from '../../drafts/config-drafts';
import { getAppMode } from '../../offline/mode';
import { makeAvcLocalVoltagePolicy, validateAvcLocalVoltagePolicy } from '../../utils/avc-local-voltage-policy';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText, isRunningState } from '../../utils/runtime-restart';
import RemoteReadState from '../RemoteReadState';
import { readControlPair } from './control-group-read';
import AvcLocalVoltagePolicyChart, { AvcLocalVoltageBandRange } from './AvcLocalVoltagePolicyChart';

const POLL_INTERVAL_MS = 2000;
const READ_TIMEOUT_MS = 10000;

const policyStates: Record<number, { label: string; color: string }> = {
  0: { label: '状态未指定', color: 'default' },
  1: { label: '未启用', color: 'default' },
  2: { label: '区间内', color: 'success' },
  3: { label: '纠偏中', color: 'processing' },
  4: { label: '等待反馈', color: 'processing' },
  5: { label: '调节受限', color: 'warning' },
  6: { label: '已暂停', color: 'warning' },
};

const quantity = (value: string, unit: string) => value ? `${value}${unit ? ` ${unit}` : ''}` : '—';

type Snapshot = { group: AvcGroupInfo; info: AvcLocalVoltagePolicyInfo };

type CachedVoltage = { value: string; unit: string; state: string };

type Props = {
  groupName: string;
  connId: number;
  groupBusy: boolean;
  remoteEnabled: boolean | null;
  cachedVoltage: CachedVoltage | null;
};

function LocalRuntimeCards({ info, unit, cachedVoltage }: { info: AvcLocalVoltagePolicyInfo | undefined; unit: string; cachedVoltage: CachedVoltage | null }) {
  const state = info && (policyStates[info.state] ?? policyStates[0]);
  const band = info?.active_band_index === undefined ? undefined : info.policy?.bands[info.active_band_index];
  const measuredVoltage = info?.measured_voltage;
  const voltageValue = measuredVoltage || cachedVoltage?.value || '—';
  const voltageUnit = measuredVoltage ? unit : cachedVoltage?.unit;
  return <div className="agc-runtime-power-grid">
    <article aria-label="当前电压" className="agc-runtime-power-card">
      <Typography.Text type="secondary">当前电压</Typography.Text>
      <div className="agc-runtime-power-value">{voltageValue} {voltageUnit && <span>{voltageUnit}</span>}</div>
      <Typography.Text type={measuredVoltage || cachedVoltage?.state === '新鲜 · 有效' ? 'secondary' : 'warning'}>
        {measuredVoltage ? '就地策略使用的实测值' : cachedVoltage ? `下位机发布值 · ${cachedVoltage.state}` : '暂无就地策略量测'}
      </Typography.Text>
    </article>
    <article aria-label="生效电压区间" className="agc-runtime-power-card">
      <Typography.Text type="secondary">生效电压区间</Typography.Text>
      <div className="agc-runtime-power-value agc-runtime-power-range">
        {band ? <><bdi>{band.lower_voltage}～</bdi><wbr /><bdi>{band.upper_voltage}</bdi></> : '—'} {band && unit && <span>{unit}</span>}
      </div>
      <Typography.Text type="secondary">{band ? <AvcLocalVoltageBandRange band={band} /> : info?.policy ? '暂无生效时段' : info ? '尚未应用策略' : '暂无策略数据'}</Typography.Text>
    </article>
    <article aria-label="就地策略状态" className="agc-runtime-power-card">
      <Typography.Text type="secondary">就地策略状态</Typography.Text>
      <div className="agc-runtime-power-value">{state ? <Tag color={state.color}>{state.label}</Tag> : '—'}</div>
      <Typography.Text type="secondary">{info?.detail || (state ? '下位机策略状态' : '暂无策略数据')}</Typography.Text>
    </article>
  </div>;
}

function PolicyRuntime({ info, unit }: { info: AvcLocalVoltagePolicyInfo; unit: string }) {
  const state = policyStates[info.state] ?? policyStates[0];
  const activeBand = info.active_band_index === undefined ? undefined : info.policy?.bands[info.active_band_index];
  return <Space orientation="vertical" size={4}>
    <Space wrap size={[8, 4]}>
      <Tag color={state.color}>{state.label}</Tag>
      {activeBand
        ? <Typography.Text>生效时段 <AvcLocalVoltageBandRange band={activeBand} /></Typography.Text>
        : <Typography.Text type="secondary">{info.policy ? '暂无生效时段' : '尚未应用策略'}</Typography.Text>}
    </Space>
    {activeBand && <>
      <Typography.Text>电压区间 {quantity(activeBand.lower_voltage, unit)}～{quantity(activeBand.upper_voltage, unit)}</Typography.Text>
      <Typography.Text>回区间裕量 {quantity(info.margin, unit)}</Typography.Text>
      <Typography.Text>低压／高压停止阈值 {quantity(info.low_stop_voltage, unit)}／{quantity(info.high_stop_voltage, unit)}</Typography.Text>
    </>}
    {info.policy && <Typography.Text>实测电压 {quantity(info.measured_voltage, unit)} · 总无功目标 {quantity(info.target_q_kvar, 'kvar')}</Typography.Text>}
    {info.detail && <Typography.Text type="secondary">{info.detail}</Typography.Text>}
  </Space>;
}

function PolicySession({ groupName, connId, groupBusy, remoteEnabled, cachedVoltage, revision }: Props & { revision: number }) {
  const { token } = theme.useToken();
  const { platformRemote } = useContext(ConfigDraftContext);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  const [applyResult, setApplyResult] = useState<{ error: boolean; text: string } | null>(null);
  const [draft, setDraft] = useState<AvcLocalVoltagePolicy | null>(null);
  const [defaultPolicy] = useState(makeAvcLocalVoltagePolicy);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'draft' | 'applied'>('applied');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(false);
  const applyingRef = useRef(false);
  const readingRef = useRef<{ startedAt: number; expired: boolean } | null>(null);

  const canUseSession = useCallback(() => {
    const target = getModuleOpsConnectionChange();
    return mountedRef.current && target.revision === revision && !target.pending && getAppMode() === 'online';
  }, [revision]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      readingRef.current = null;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!canUseSession() || applyingRef.current || groupBusy) return;
    const pending = readingRef.current;
    if (pending) {
      // 远程由统一读取入口限制总时长，不能在重建通道期间丢弃有效响应。
      if (!platformRemote && !pending.expired && Date.now() - pending.startedAt >= READ_TIMEOUT_MS) {
        pending.expired = true;
        setReadError('下位机策略查询超时，收到新的查询结果后可恢复。');
      }
      return;
    }
    const request = { startedAt: Date.now(), expired: false };
    readingRef.current = request;
    setReading(true);
    const isCurrent = () => canUseSession() && readingRef.current === request && !request.expired;
    try {
      const [group, info] = await readControlPair(
        api.avcGetGroup(groupName, true),
        api.avcGetLocalVoltagePolicy(groupName),
      );
      if (!isCurrent()) return;
      if (group.config?.group_name !== groupName || group.conn_id !== connId) {
        setSnapshot(null);
        throw new Error('控制组已变更，请刷新控制组列表。');
      }
      setSnapshot({ group, info });
      setReadError('');
    } catch (error) {
      if (!isCurrent()) return;
      setReadError(formatErrorText(error) || '读取就地调节策略失败');
    } finally {
      if (readingRef.current === request) {
        readingRef.current = null;
        setReading(false);
      }
    }
  }, [canUseSession, connId, groupBusy, groupName, platformRemote]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (!globalThis.document?.hidden) void refresh(); }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const appliedInfo = snapshot?.info;
  const appliedPolicy = appliedInfo?.policy;
  const unit = snapshot?.group.config?.voltage_meas?.unit?.trim() ?? '';
  const readOnlyReason = groupBusy ? '控制组状态待确认，暂不可编辑。'
    : readError ? '无法确认下位机当前状态，暂不可编辑。'
    : !snapshot ? '正在读取下位机策略与状态…'
    : !isRunningState(snapshot.group.state) ? '控制组未运行，策略只读。'
    : remoteEnabled === true || snapshot.group.remote_enabled !== false ? '确认就地模式后可编辑策略。'
    : '';
  const canEdit = !readOnlyReason && !saving;
  const showDraft = view === 'draft' && (canEdit || saving || !!draft);
  const policy = showDraft ? draft ?? appliedPolicy ?? defaultPolicy : appliedPolicy;
  const index = Math.min(selectedIndex, Math.max(0, (policy?.bands.length ?? 1) - 1));
  const validation = useMemo(() => showDraft && policy ? validateAvcLocalVoltagePolicy(policy) : null, [policy, showDraft]);
  const preview = validation?.thresholds[index];

  const editDraft = (update: (current: AvcLocalVoltagePolicy) => AvcLocalVoltagePolicy) => {
    if (!canEdit || !canUseSession() || applyingRef.current) return;
    setDraft((previous) => {
      const current = previous ?? appliedPolicy ?? defaultPolicy;
      const updated = update(current);
      return updated === current ? previous : updated;
    });
    setApplyResult(null);
  };

  const applyDraft = async () => {
    if (!draft || !canEdit || !canUseSession() || applyingRef.current || !validation || validation.error) return;
    applyingRef.current = true;
    readingRef.current = null;
    setSaving(true);
    setApplyResult(null);
    try {
      const info = await api.avcApplyLocalVoltagePolicy(groupName, draft);
      if (!canUseSession()) return;
      if (!info.policy) throw new Error('下位机未返回已应用的策略。');
      setSnapshot((current) => current && { ...current, info });
      setDraft(null);
      setView('applied');
      setSelectedIndex(info.active_band_index ?? 0);
      setApplyResult({ error: false, text: '下位机已确认应用策略。' });
    } catch (error) {
      if (canUseSession()) {
        setApplyResult({ error: true, text: `未能确认策略应用，已保留草稿：${formatErrorText(error)}` });
      }
    } finally {
      applyingRef.current = false;
      if (canUseSession()) {
        setSaving(false);
        void refresh();
      }
    }
  };

  const openPolicy = () => {
    setView(canEdit || draft ? 'draft' : 'applied');
    setSelectedIndex(appliedInfo?.active_band_index ?? 0);
    setOpen(true);
  };

  const showLocalRuntime = remoteEnabled === false && snapshot?.group.remote_enabled === false;
  const readStatus = <RemoteReadState compact label="AVC 就地调节策略" error={readError}
    loading={readError ? reading : !snapshot && !groupBusy} stale={!!snapshot}
    onRetry={groupBusy ? undefined : refresh} />;
  return <section aria-label="就地调节策略">
    {readStatus}
    {showLocalRuntime && <LocalRuntimeCards info={appliedInfo} unit={unit} cachedVoltage={cachedVoltage} />}
    <Space orientation="vertical" size={8} style={{ width: '100%', paddingTop: 12, marginTop: showLocalRuntime ? 12 : 0, borderTop: `1px solid ${token.colorBorderSecondary}` }}>
      <Space wrap size={8}>
        <Typography.Text strong>就地调节策略</Typography.Text>
        {(snapshot || draft) && <Button size="small" onClick={openPolicy}>{canEdit ? '配置分时电压' : '查看分时电压'}</Button>}
        {saving && <Tag color="processing">正在应用</Tag>}
        {draft && <Tag color="warning">有未应用草稿</Tag>}
      </Space>
      {readOnlyReason && (snapshot || groupBusy) && <Typography.Text type="secondary">{readOnlyReason}</Typography.Text>}
    </Space>
    <Modal
      title={`就地分时电压上下限 · ${groupName}`}
      open={open}
      width={960}
      onCancel={() => setOpen(false)}
      mask={{ closable: false }}
      destroyOnHidden
      footer={<Space wrap>
        {draft && <Button disabled={saving} onClick={() => {
          setDraft(null);
          setApplyResult(null);
        }}>放弃草稿</Button>}
        <Button onClick={() => setOpen(false)}>关闭</Button>
        {showDraft && <Button
          type="primary"
          loading={saving}
          disabled={!canEdit || !draft || !validation || !!validation.error}
          onClick={() => void applyDraft()}
        >保存并应用</Button>}
      </Space>}
    >
      <Space className="avc-voltage-policy-body" orientation="vertical" size={12}>
        <Space wrap>
          <Tag color={showDraft ? 'warning' : 'blue'}>{showDraft ? '编辑草稿 · 不影响运行' : '下位机已应用策略'}</Tag>
          {showDraft && <Button size="small" onClick={() => {
            setSelectedIndex(appliedInfo?.active_band_index ?? 0);
            setView('applied');
          }}>查看已应用策略</Button>}
          {!showDraft && (canEdit || draft) && <Button size="small" onClick={() => setView('draft')}>
            {draft ? '返回草稿' : '编辑策略'}
          </Button>}
        </Space>
        {readStatus}
        {readOnlyReason && !readError && <Alert type="info" showIcon title={readOnlyReason} />}
        {applyResult && <Alert type={applyResult.error ? 'error' : 'success'} showIcon title={applyResult.text} />}
        {policy ? <AvcLocalVoltagePolicyChart
          key={showDraft ? 'draft' : 'applied'}
          policy={policy}
          runtime={showDraft ? undefined : appliedInfo}
          unit={unit}
          selectedIndex={index}
          onSelect={setSelectedIndex}
          onChange={showDraft && canEdit ? editDraft : undefined}
        /> : <Typography.Text type="secondary">{readError ? '下位机策略暂不可读取。' : '尚未应用分时电压策略。'}</Typography.Text>}
        {showDraft && policy ? <>
          <Space className="avc-voltage-policy-fields" wrap size={16} align="start">
            <label>
              比例系数 Kp（kvar/{unit || '电压单位'}）
              <Input value={policy.kp} disabled={!canEdit} onChange={(event) => {
                const kp = event.target.value;
                editDraft((current) => ({ ...current, kp }));
              }} />
            </label>
            {!policy.manual_margin && <label>
              电压量测分辨率{unit ? `（${unit}）` : ''}
              <Input placeholder="填写已核实的工程量分辨率" value={policy.measurement_resolution} disabled={!canEdit}
                onChange={(event) => {
                  const measurement_resolution = event.target.value;
                  editDraft((current) => ({ ...current, measurement_resolution }));
                }} />
            </label>}
          </Space>
          <Collapse size="small" items={[{
            key: 'margin',
            label: '高级：回区间裕量',
            children: <Space wrap>
              <label>
                统一手动裕量{unit ? `（${unit}）` : ''}
                <Input value={policy.manual_margin} placeholder="留空 = 自动裕量" disabled={!canEdit} onChange={(event) => {
                  const manual_margin = event.target.value;
                  editDraft((current) => ({ ...current, manual_margin }));
                }} />
              </label>
              <Typography.Text type="secondary">自动取当前时段宽度的 20%，按量测分辨率向上取整。</Typography.Text>
            </Space>,
          }]} />
          {validation?.error && <Alert type={draft ? 'warning' : 'info'} showIcon title={validation.error} />}
          {preview && <Typography.Text type="secondary">
            草稿预览：裕量 {quantity(preview.margin, unit)}；低压／高压停止阈值 {quantity(preview.low_stop_voltage, unit)}／{quantity(preview.high_stop_voltage, unit)}
          </Typography.Text>}
        </> : appliedInfo && <>
          <PolicyRuntime info={appliedInfo} unit={unit} />
          {appliedPolicy && <Typography.Text type="secondary">
            比例系数 Kp：{appliedPolicy.kp} kvar/{unit || '电压单位'} · {appliedPolicy.manual_margin
              ? `统一手动裕量 ${quantity(appliedPolicy.manual_margin, unit)}`
              : `自动裕量，量测分辨率 ${quantity(appliedPolicy.measurement_resolution, unit)}`}
          </Typography.Text>}
        </>}
      </Space>
    </Modal>
  </section>;
}

export default function AvcLocalVoltagePolicyPanel(props: Props) {
  const { switching } = useAppMode();
  const target = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  if (switching || target.pending) return <Typography.Text type="secondary">连接或工作模式切换中，暂不可配置就地策略。</Typography.Text>;
  return <PolicySession key={JSON.stringify([target.revision, props.groupName, props.connId])} {...props} revision={target.revision} />;
}
