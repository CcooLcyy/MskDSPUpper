import { useState } from 'react';
import { Alert, Button, Input, Space, Typography } from 'antd';
import { restoreBlocked, type RestoreReceipt, type RestoreState } from '../../utils/config-restore-receipt';

const labels = { current: '本次恢复', previous: '上次恢复', manual: '手动查询' };
const outcomes: Record<RestoreState, string> = {
  pending: '已受理，待应用',
  uncertain: '回执未确认',
  applied: 'DSP 业务配置已应用并回读一致',
  rolled_back: '已回滚到恢复前的配置',
  failed: '恢复失败',
  rollback_failed: '回滚失败',
  not_found: '未找到接收记录',
  not_accepted: '明确未受理',
};

function guidance({ state, pendingSeen, polling }: RestoreReceipt) {
  switch (state) {
    case 'pending': return '下位机可能正在重启，请勿重复恢复。';
    case 'uncertain': return '请勿重复恢复，断开后请重连同一台下位机。';
    case 'not_found': return pendingSeen
      ? '下位机曾确认受理，请先核实目标机状态，切勿重复下发。'
      : '暂时查不到接收记录，无法据此判定恢复失败。请先核实目标机状态，切勿重复下发。';
    case 'not_accepted': return '下位机未接受此次请求，待设备就绪后可重新预演。';
    case 'applied': return '请核对模块运行和网络状态。';
    case 'rolled_back': return '请核对原配置和业务运行状态。';
    case 'rollback_failed': return '请停止配置操作，保留查询详情并现场排查。';
    case 'failed': return '请核对目标配置后重新预演。';
    default: return polling ? '' : '请重连同一台下位机后复查。';
  }
}

function StatusNotice({ receipt, disabled, onLookup }: {
  receipt: RestoreReceipt;
  disabled: boolean;
  onLookup: (id: string) => void;
}) {
  const { origin, state, extension, polling, error } = receipt;
  const dspOnly = state === 'applied' && origin !== 'current' && !extension;
  const complete = state === 'applied' && !error && !dspOnly && (!extension || extension.state === 'completed');
  const type = complete ? 'success' : state === 'failed' || state === 'rollback_failed'
    ? 'error' : (!state || dspOnly) && !error ? 'info' : 'warning';
  const needsReview = !polling && (error || state === 'pending' || state === 'uncertain' || state === 'not_found'
    || (extension && extension.state !== 'completed'));
  return <Alert showIcon type={type}
    title={labels[origin] + ' · ' + (state ? outcomes[state] : error ? '查询暂不可用' : '正在查询结果')}
    description={<>
      {dspOnly && <div>本机没有此请求的附加配置记录。此回执仅能确认 DSP 业务，无法确认调度专网或纵密装置的写回结果。</div>}
      {extension && <div>
        <strong>{extension.state === 'completed' ? '附加配置已完成'
          : extension.state === 'pending' ? '附加配置待确认' : '附加配置未完成'}</strong>
        {extension.message && <span> · {extension.message}</span>}
        {extension.state !== 'completed' && <div>请复查原请求并核对现场，系统不会自动重发写入。</div>}
      </div>}
      {guidance(receipt)}
      {polling && origin !== 'manual' && '正在自动查询结果。'}
      {error && <div>{error}</div>}
    </>}
    action={needsReview && <Button size="small" disabled={disabled}
      onClick={() => onLookup(receipt.requestId)}>复查结果</Button>} />;
}

export default function RestoreStatus({ receipt, savedId, disabled, onLookup }: {
  receipt?: RestoreReceipt;
  savedId?: string | null;
  disabled: boolean;
  onLookup: (id: string) => void;
}) {
  const lastId = receipt?.requestId ?? savedId ?? '';
  const [input, setInput] = useState(lastId);
  const requestId = input.trim();
  const busy = disabled || receipt?.polling;
  const locked = restoreBlocked(receipt);
  return <>
    {receipt && <StatusNotice receipt={receipt} disabled={disabled} onLookup={onLookup} />}
    <details>
      <summary style={{ cursor: 'pointer' }}>查询详情</summary>
      <Space orientation="vertical" size="small" style={{ marginTop: 8 }}>
        {lastId && <Typography.Text copyable={{ text: lastId }}>
          恢复请求 ID · {lastId}
        </Typography.Text>}
        <Space wrap>
          <Input aria-label="恢复请求 ID" style={{ width: 320, maxWidth: '75vw' }} value={input}
            disabled={busy || locked} placeholder="粘贴原恢复请求 ID" maxLength={64}
            onChange={event => setInput(event.target.value)} />
          <Button disabled={busy || !/^[0-9a-f]{32}$/.test(requestId)}
            onClick={() => onLookup(requestId)}>查询结果</Button>
        </Space>
      </Space>
    </details>
  </>;
}
