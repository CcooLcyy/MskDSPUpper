import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, Button, Descriptions, Input, Modal, Space, Tag, Tooltip, Typography } from 'antd';
import { api } from '../../adapters';
import type { AgcGroupInfo, AgvcSetpointResult, AvcGroupInfo } from '../../adapters';
import { useAppMode } from '../../offline/app-mode-context';
import { getAppMode } from '../../offline/mode';
import CapabilityGate from '../../offline/ui/CapabilityGate';
import {
  describeSetpoint, getSetpointBlockReason, getSetpointReadings, getSetpointReceipt,
  getSetpointTarget, runSetpointOperation, setpointSessionKey,
} from '../../utils/agvc-setpoint';
import type { SetpointOperation } from '../../utils/agvc-setpoint';
import type { ControlRuntimeUpdates } from '../../utils/control-runtime-values';
import { getDecimalTextError } from '../../utils/decimal-input';
import { getModuleOpsConnectionChange, subscribeModuleOpsConnectionChange } from '../../utils/module-ops-connection';
import { formatErrorText } from '../../utils/runtime-restart';

interface Props {
  group: AgcGroupInfo | AvcGroupInfo;
  publishedUpdates: ControlRuntimeUpdates;
  maxAgeMs: number;
  nowMs: number;
  functionEnabled: boolean;
  remoteEnabled: boolean | null;
  tuning?: boolean;
  busy: boolean;
  offline: boolean;
  operation: SetpointOperation;
  onRefresh: () => void;
}

type Phase = 'closed' | 'editing' | 'review' | 'sending' | 'done';

const { Text } = Typography;

function SetpointSession(props: Props & { revision: number }) {
  const { group, publishedUpdates, nowMs, maxAgeMs, offline, revision } = props;
  const [phase, setPhase] = useState<Phase>('closed');
  const [value, setValue] = useState('');
  const [result, setResult] = useState<AgvcSetpointResult | null>(null);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  const submitting = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const target = getSetpointTarget(group);
  const blocked = !target ? '请先为控制组配置有效的调节命令。' : getSetpointBlockReason({
    currentDevice: props.operation.deviceRevision === revision,
    state: group.state, functionEnabled: props.functionEnabled, remoteEnabled: props.remoteEnabled,
    busy: props.busy, tuning: !!props.tuning, offline,
  });
  const isCurrent = () => {
    const device = getModuleOpsConnectionChange();
    return mounted.current && device.revision === revision && props.operation.deviceRevision === revision
      && !device.pending && getAppMode() === 'online';
  };
  const open = () => {
    if (blocked || !isCurrent() || submitting.current) return;
    setValue('');
    setResult(null);
    setError('');
    setPhase('editing');
  };
  const button = <Tooltip title={blocked || undefined}>
    <span><Button size="small" disabled={!!blocked} onClick={open}>下发调节指令</Button></span>
  </Tooltip>;
  if (!target || phase === 'closed') return button;

  const description = describeSetpoint(target, group);
  const readings = getSetpointReadings(group, publishedUpdates, nowMs, maxAgeMs, offline);
  const validation = getDecimalTextError(value, '工程量');
  const receipt = result && getSetpointReceipt(target, result);
  const sending = phase === 'sending';
  const close = () => { if (!submitting.current) setPhase('closed'); };
  const submit = async () => {
    if (phase !== 'review' || validation || blocked || submitting.current || !isCurrent()) return;
    submitting.current = true;
    setPhase('sending');
    const context = {
      模块: target.module_name, 控制组: target.group_name, 指令: description.label, 模式: description.mode,
      工程量: value, 单位: description.unit,
    };
    try {
      const response = await runSetpointOperation(target, value, {
        ...props.operation,
        isCurrent,
        execute: input => api.executeAgvcSetpoint(input),
      });
      console.info('调节指令返回', { ...context, 请求编号: response.request_id, 结果: response.status, 原因: response.reason });
      if (!isCurrent()) return;
      setResult(response);
      props.onRefresh();
    } catch (cause) {
      const message = formatErrorText(cause);
      console.error('调节请求异常', { ...context, 原因: message });
      if (isCurrent()) setError(message);
    } finally {
      submitting.current = false;
      if (isCurrent()) setPhase('done');
    }
  };

  return <>
    {button}
    <Modal
      open centered width={680} className="control-config-modal agvc-setpoint-modal"
      title="下发调节指令" maskClosable={false} keyboard={!sending} closable={!sending} onCancel={close}
      footer={phase === 'done' ? <Button type="primary" onClick={close}>关闭</Button> : <Space>
        <Button onClick={close} disabled={sending}>取消</Button>
        {phase === 'editing' ? (
          <Button type="primary" disabled={!!validation || !!blocked} onClick={() => setPhase('review')}>核对指令</Button>
        ) : <>
          <Button type="primary" danger loading={sending} disabled={!!blocked || !!validation} onClick={() => void submit()}>确认下发</Button>
          <Button onClick={() => setPhase('editing')} disabled={sending}>返回修改</Button>
        </>}
      </Space>}
    >
      <Space orientation="vertical" size={14} style={{ width: '100%' }}>
        <Space wrap>
          <Tag color="blue">{target.module_name}</Tag>
          <Text strong>{target.group_name}</Text>
          <Text>{description.label} · {description.mode}</Text>
          <Text type="secondary">{target.control_mode === 2 ? '周期分配' : '事件触发'}</Text>
        </Space>
        {description.unitNotice && <Alert showIcon type="warning" title={description.unitNotice} />}
        {phase === 'editing' ? <div>
          <label>
            <Text>{description.label}{target.delta ? '增量' : ''}（{description.unit}）</Text>
            <Input
              autoFocus autoComplete="off" placeholder="请输入工程量" value={value}
              status={value && validation ? 'error' : undefined}
              onChange={event => setValue(event.target.value)}
            />
          </label>
          {value && validation && <Text type="danger">{validation}</Text>}
        </div> : <div className="agvc-setpoint-input">
          <Text>{phase === 'review' ? '即将下发' : '本次输入'}</Text>
          <Text strong>{value} {description.unit}</Text>
        </div>}
        {phase !== 'done' && !sending && <Alert showIcon type={blocked ? 'error' : 'warning'}
          title={blocked || '无需连接 IEC 104 主站。上位机和主站共用远方控制，后续受理的指令可能覆盖本次目标。'}
        />}
        {error && <Alert showIcon type="error" title="调节请求异常"
          description={<>{error}<br />若无法确认执行情况，请先核对指令回显和实测，避免重复下发。</>}
        />}
        {result && receipt && <div role="status">
          <Alert
            showIcon type={result.status === 'accepted' ? 'info' : result.status === 'rejected' ? 'error' : 'warning'}
            title={receipt.title}
            description={<Space orientation="vertical" size={4}>
              {result.reason && <Text>{result.reason}</Text>}
              {result.status === 'accepted' && <Text>
                {target.control_mode === 2 && '下位机按控制周期处理。'}请观察已发布设定和实测反馈，确认设备执行情况。
              </Text>}
              {result.status === 'unknown' && <Text>请先核对指令回显和实测，避免重复下发。</Text>}
              {result.request_id && <Text type="secondary" copyable={{ text: result.request_id }}>请求编号 {result.request_id}</Text>}
            </Space>}
          />
          {receipt.values.length > 0 && <Descriptions size="small" column={{ xs: 1, sm: 2 }} style={{ marginTop: 10 }}>
            {receipt.values.map(item => <Descriptions.Item key={item.label} label={item.label}>{item.value}</Descriptions.Item>)}
          </Descriptions>}
        </div>}
        <section aria-label="控制组运行反馈">
          <Text strong>控制组运行反馈</Text>
          <div className="agvc-setpoint-values">
            {readings.map(item => <div key={item.label}>
              <Text type="secondary">{item.label}</Text>
              <Text strong type={item.value === '闭锁' ? 'warning' : undefined}>{item.value}</Text>
              <Text type={item.state === '新鲜 · 有效' ? 'secondary' : 'warning'}>{item.state}</Text>
            </div>)}
          </div>
        </section>
      </Space>
    </Modal>
  </>;
}

/** 换组、切换设备或变更命令配置时卸载旧会话，旧输入和迟到的回执不会跨组复用。 */
export default function AgvcSetpointButton(props: Props) {
  const { switching } = useAppMode();
  const connection = useSyncExternalStore(subscribeModuleOpsConnectionChange, getModuleOpsConnectionChange);
  const key = useMemo(() => setpointSessionKey(props.group, connection.revision), [props.group, connection.revision]);
  return <CapabilityGate need="runtime.control">
    {switching || connection.pending ? <Button size="small" disabled>下发调节指令</Button>
      : <SetpointSession key={key} {...props} revision={connection.revision} />}
  </CapabilityGate>;
}
