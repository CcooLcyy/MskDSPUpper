import { useEffect, useState } from 'react';
import { Typography } from 'antd';
import { invoke } from '@tauri-apps/api/core';
import { selectedSections, type RestoreTargetKey } from '../../utils/config-restore-scope';
import type { RestoreSection, RestoreSections } from '../../utils/config-restore-receipt';
import { startReadPolling } from '../../utils/read-polling';

const statuses: Record<RestoreSection['state'], string> = {
  waiting: '等待执行', running: '执行中', completed: '已完成', incomplete: '未完成',
  skipped: '未执行', failed: '失败', rolled_back: '已回滚', uncertain: '待核实',
};

type Row = RestoreSection & { key: string; label: string; summary?: string };

export default function RestoreSectionList({ rows }: { rows: Row[] }) {
  return <ul className="restore-section-list">
    {rows.map(({ key, label, state, message, summary }) => <li key={key}>
      <Typography.Text strong type={state === 'failed' ? 'danger'
        : state === 'uncertain' || state === 'incomplete' ? 'warning' : undefined}>
        {label} · {statuses[state]}
      </Typography.Text>
      {summary && <div>{summary}</div>}
      {message && <div>{message}</div>}
    </li>)}
  </ul>;
}

/** 确认命令运行期间只读取当前请求的本机进度，不查询设备回执，不触发写入。 */
export function RestoreProgress({ target, requestId, mask }: {
  target: RestoreTargetKey;
  requestId: string;
  mask: number;
}) {
  const [progress, setProgress] = useState<RestoreSections>();
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let current = true;
    let stop: (() => void) | undefined;
    queueMicrotask(() => {
      if (!current) return;
      stop = startReadPolling({
        intervalMs: 1000,
        isCurrent: () => current,
        read: () => invoke<RestoreSections | null>('get_config_restore_progress', { target, requestId }),
        onValue: value => {
          if (value) {
            setProgress(value);
            setUnavailable(false);
          }
        },
        onError: () => setUnavailable(true),
      }).stop;
    });
    return () => { current = false; stop?.(); };
  }, [target, requestId]);

  const rows: Row[] = selectedSections(mask).map(({ key, label, summary }) => ({
    key, label, summary, ...(progress?.[key] ?? { state: 'waiting' as const, message: '等待核对恢复许可和目标配置。' }),
  }));
  return <section role="status" aria-label="恢复进度">
    <Typography.Text strong>恢复进度</Typography.Text>
    <RestoreSectionList rows={rows} />
    {unavailable && <Typography.Text type="warning">进度暂不可用，保留上次读取的状态。正在等待本次恢复回执。</Typography.Text>}
    <div>请保持连接，勿重复操作。</div>
  </section>;
}
