import { useLayoutEffect, useRef } from 'react';
import { Alert, Button, Checkbox, Space, Typography } from 'antd';
import type { BackupVersion } from '../../utils/config-backup-history';
import {
  canPreview, captureSummary, scopeMask, selectedSections, type CaptureStatus,
  type RestoreScope, type RestoreTargetKey,
} from '../../utils/config-restore-scope';
import RestoreChoices from './RestoreChoices';
import { RestoreProgress } from './RestoreSectionList';

export interface Preview extends CaptureStatus, RestoreScope {
  request_id: string;
  source_sn: string;
  target_sn: string;
  changes: string[];
  dispatch_changes: string[];
  vertical_changes: string[];
  warnings: string[];
  network_changed: boolean;
}

export interface RestoreDraft {
  row: BackupVersion;
  scope: RestoreScope;
  detail?: Preview;
  needsUpdate?: boolean;
  replacementConfirmed?: boolean;
}

interface Props {
  target: CaptureStatus & { key: RestoreTargetKey };
  draft: RestoreDraft;
  busy?: 'preview' | 'apply';
  error: string;
  disabled: boolean;
  onScope: (scope: RestoreScope) => void;
  onReplace: (confirmed: boolean) => void;
  onPreview: () => void;
  onApply: () => void;
  onCancel: () => void;
}

function Differences({ detail }: { detail: Preview }) {
  const changes = {
    business: detail.changes,
    dispatch: detail.dispatch_changes,
    vertical: detail.vertical_changes,
  };
  return <section aria-label="预演差异" className="restore-differences">
    {selectedSections(scopeMask(detail)).map(({ key, label, summary }) => <div key={key}>
      <Typography.Text strong>{label} · 预演差异</Typography.Text>
      {summary && <div>{summary}</div>}
      {changes[key].length > 0
        ? <ul>{changes[key].map((change, index) => <li key={index}>{change}</li>)}</ul>
        : <div>未发现配置差异。</div>}
      {key === 'dispatch' && detail.address_state === 'missing' && <div>来源未配置六个地址，保留目标地址。</div>}
    </div>)}
    {detail.warnings.map((warning, index) => <Alert key={index} showIcon type="warning" title={warning} />)}
  </section>;
}

export default function RestorePlan({
  target, draft, busy, disabled, error, onScope, onReplace, onPreview, onApply, onCancel,
}: Props) {
  const { row, scope, detail, needsUpdate, replacementConfirmed } = draft;
  const replacement = row.device_id !== target.key.device_id;
  const mask = scopeMask(scope);
  const heading = useRef<HTMLDivElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const applying = busy === 'apply';
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  useLayoutEffect(() => {
    if (detail || error) summary.current?.focus();
  }, [detail, applying, error]);
  return <div className="restore-plan">
    <div tabIndex={-1} ref={heading}>
      <Typography.Text strong>{detail
        ? (replacement ? '换机恢复预演' : '原机恢复预演')
        : (replacement ? '换机恢复 · 选择范围' : '原机恢复 · 选择范围')}</Typography.Text>
      <div>来源设备 {row.display_name} · {row.device_id} · 铭牌 {detail?.source_sn || row.device_sn || '编号待补录'}</div>
      <div>来源版本 {new Date(row.created_at_ms).toLocaleString()} · {row.snapshot_id}</div>
      <div>来源采集情况 · {captureSummary(row)}</div>
      {detail && <div>目标铭牌 {detail.target_sn} · {target.key.device_id}</div>}
    </div>
    {!applying && <RestoreChoices source={row} target={target} disabled={disabled} scope={scope} onChange={onScope} />}
    <div tabIndex={-1} ref={summary} className="restore-summary">
      {error && <Alert showIcon type="error" title={error} description={error.startsWith('恢复冲突：')
        ? '请核对所选业务和保留配置的引用关系，调整范围或更换备份版本后重新预演。' : undefined} />}
      {applying && detail ? <RestoreProgress key={detail.request_id} target={target.key}
        requestId={detail.request_id} mask={mask} /> : <>
        {detail && <Differences detail={detail} />}
        {mask !== 0 && <Alert type="warning" showIcon title="恢复影响" description={<>
          {scope.include_business || scope.include_dispatch
            ? <div>确认后将重启 DSP 应用，采集、调节和远程连接将短时中断。请先确认现场允许停运。</div>
            : <div>仅恢复纵密装置配置，不会重启 DSP 应用。</div>}
          {scope.include_business && <>
            <div>将按备份覆盖所选业务。所选范围内，备份中没有的配置会从目标机删除。</div>
            <div>未选模块的通信也会受重启影响。恢复后部分链路和控制组可能自动运行，请核对现场执行条件。</div>
          </>}
          {scope.include_dispatch && <div>专网重拨可能中断调度通信。目标重新获取 PPP 地址后，请核实路由和通信。</div>}
          {scope.include_vertical && <div>请先确认纵密维护通路和两个角色可用，并退出纵密工作台。装置可能部分写入，表变更后需在维护窗口人工重启纵密装置。</div>}
          {!detail && (scope.include_dispatch || scope.include_vertical) && <div>预演时将核对维护权限，并按需同步目标当前备份。</div>}
        </>} />}
        {detail ? <>
          <div>请核对来源版本和目标铭牌。预演最长有效十分钟，确认前将复核目标备份。</div>
          {replacement && <Checkbox checked={Boolean(replacementConfirmed)} disabled={disabled}
            onChange={event => onReplace(event.target.checked)}>已核对两台设备铭牌，确认换机恢复</Checkbox>}
        </> : needsUpdate && !error && <Typography.Text type="warning">原预演已失效，请更新预演并重新核对。</Typography.Text>}
      </>}
    </div>
    <div className="restore-plan-actions">
      <Space wrap>
        {detail ? <Button danger type="primary" disabled={disabled || (replacement && !replacementConfirmed)}
          loading={applying} onClick={onApply}>确认恢复</Button>
          : <Button type="primary" disabled={disabled || !canPreview(scope, row, target)}
            loading={busy === 'preview'} onClick={onPreview}>{needsUpdate ? '更新预演' : '预演'}</Button>}
        <Button disabled={disabled} onClick={onCancel}>{detail || needsUpdate ? '取消预演' : '取消选择'}</Button>
      </Space>
    </div>
  </div>;
}
