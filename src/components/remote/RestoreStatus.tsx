import { useState, type Ref } from 'react';
import { Alert, Button, Input, Space, Typography } from 'antd';
import { restoreBlocked, restoreComplete, resultSections, type RestoreReceipt, type RestoreState } from '../../utils/config-restore-receipt';
import RestoreSectionList from './RestoreSectionList';

const labels = { current: '本次恢复执行结果', previous: '上次恢复执行结果', manual: '恢复执行结果（手动查询）' };
const outcomes: Record<RestoreState, string> = {
  pending: '已受理，待应用',
  uncertain: '回执未确认',
  applied: 'DSP 已应用并回读配置',
  authorized: 'DSP 已授权纵密写回',
  rolled_back: 'DSP 已回滚到恢复前的配置',
  failed: '恢复失败',
  rollback_failed: '回滚失败',
  not_found: '未找到接收记录',
  not_accepted: '明确未受理',
};

function outcome({ state, scopeMask, error }: RestoreReceipt) {
  if (!state) return error ? '查询暂不可用' : '正在查询结果';
  if (state === 'applied' && scopeMask) {
    switch (scopeMask & 3) {
      case 1: return 'DSP 已应用并回读业务配置';
      case 2: return 'DSP 已应用并回读专网拨号配置';
      case 3: return 'DSP 已应用并回读业务和专网拨号配置';
    }
  }
  return outcomes[state];
}

function guidance({ state, pendingSeen, polling, scopeMask }: RestoreReceipt) {
  switch (state) {
    case 'pending': return scopeMask === 4 ? '等待下位机授权，请勿重复恢复。' : '下位机可能正在重启，请勿重复恢复。';
    case 'uncertain': return '请勿重复恢复，断开后请重连同一台下位机。';
    case 'not_found': return pendingSeen
      ? '下位机曾确认受理，请先核实目标机状态，切勿重复下发。'
      : '暂时查不到接收记录，无法据此判定恢复失败。请先核实目标机状态，切勿重复下发。';
    case 'not_accepted': return '下位机未接受此次请求，待设备就绪后可重新预演。';
    case 'applied': return scopeMask && (scopeMask & 2)
      ? '请核对 PPP 地址、路由及调度通信。' : '请核对模块运行和通信状态。';
    case 'authorized': return '装置写回请以纵密结果为准。';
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
  const { origin, state, polling, error } = receipt;
  const rows = resultSections(receipt);
  const extension = !rows.length ? receipt.extension : undefined;
  const dspOnly = state === 'applied' && !rows.length && !extension;
  const complete = restoreComplete(receipt);
  const type = complete ? 'success' : state === 'failed' || state === 'rollback_failed'
    ? 'error' : (!state || dspOnly) && !error ? 'info' : 'warning';
  const needsReview = !polling && (error || state === 'pending' || state === 'uncertain' || state === 'not_found'
    || ((state === 'applied' || state === 'authorized') && !complete));
  return <Alert showIcon type={type}
    title={labels[origin] + ' · ' + outcome(receipt)}
    description={<>
      {origin === 'previous' && <div>这是历史请求的执行结果，当前备份状态请查看上方目标信息。</div>}
      {dspOnly && <div>旧回执未记录分项。此回执仅能确认 DSP 业务，无法确认调度专网或纵密装置的写回结果。</div>}
      {state === 'authorized' && !rows.length && <div>本机缺少纵密写回记录，请核对装置。</div>}
      {rows.length > 0 && <RestoreSectionList rows={rows} />}
      {receipt.notes?.map((note, index) => <div key={index}>{note}</div>)}
      {rows.some(row => row.state === 'uncertain' || row.state === 'incomplete') &&
        <div>请复查原请求并核对现场，系统不会自动重发写入。</div>}
      {extension && <div>
        <strong>{extension.state === 'completed' ? '附加配置已完成'
          : extension.state === 'pending' ? '附加配置待确认' : '附加配置未完成'}</strong>
        {extension.message && <span> · {extension.message}</span>}
        {extension.state !== 'completed' && <div>请复查原请求并核对现场，系统不会自动重发写入。</div>}
      </div>}
      <div>{guidance(receipt)}</div>
      {polling && origin !== 'manual' && '正在自动查询结果。'}
      {error && <div>{error}</div>}
    </>}
    action={needsReview && <Button size="small" disabled={disabled}
      onClick={() => onLookup(receipt.requestId)}>复查结果</Button>} />;
}

export default function RestoreStatus({ resultRef, receipt, error, refreshError, savedId, disabled, onLookup }: {
  resultRef: Ref<HTMLDivElement>;
  receipt?: RestoreReceipt;
  error: string;
  refreshError?: string;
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
    {(receipt || error || refreshError) && <div ref={resultRef} tabIndex={-1} className="restore-result">
      {receipt && <StatusNotice receipt={receipt} disabled={disabled} onLookup={onLookup} />}
      {error && <Alert showIcon type="error" title={error} />}
      {refreshError && <Alert showIcon type="error" title="刷新当前备份状态失败" description={refreshError} />}
    </div>}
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
          <Button disabled={busy || (locked && requestId !== lastId) || !/^[0-9a-f]{32}$/.test(requestId)}
            onClick={() => onLookup(requestId)}>查询结果</Button>
        </Space>
      </Space>
    </details>
  </>;
}
