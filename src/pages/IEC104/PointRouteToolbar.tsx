import { Button, Popconfirm, Typography } from 'antd';
import { ApartmentOutlined, LinkOutlined } from '@ant-design/icons';
import type { useRouteEditor } from './use-route-editor';

interface Props {
  editor: ReturnType<typeof useRouteEditor>;
  disabled: boolean;
  busy: boolean;
  hidden: number;
  selected: string[];
  beforeBegin: () => void;
}

export default function PointRouteToolbar({ editor, disabled, busy, hidden, selected, beforeBegin }: Props) {
  const { draft, retained, plan, error, canSubmit } = editor;
  if (!draft) {
    const existing = new Set(retained?.targets.map(p => p.tag));
    const extra = retained ? selected.filter(t => !existing.has(t)).length : 0;
    return <>
      <Button size="small" type="primary" icon={<LinkOutlined />} disabled={disabled}
        onClick={() => { beforeBegin(); editor.begin(); }}>{retained ? '继续编辑路由草稿（' + retained.targets.length + ' 点）' : '配置路由'}</Button>
      {extra > 0 && !editor.stale && <Button size="small" disabled={disabled} onClick={() => { beforeBegin(); editor.begin(true); }}>
        追加 {extra} 个勾选点到草稿
      </Button>}
    </>;
  }
  return <>
    <Typography.Text strong>配置路由</Typography.Text>
    <Typography.Text type="secondary">
      已选 {draft.targets.length} 个{hidden > 0 ? ' · 原筛选外 ' + hidden + ' 个' : ''}
      {plan && ' · 变更 ' + plan.changes.length + ' 个 · 保留 ' + plan.unchanged + ' 个'}
      {plan && plan.unassigned + plan.skipped > 0 && '（含留空 ' + (plan.unassigned + plan.skipped) + ' 个）'}
    </Typography.Text>
    {!!plan?.pending && <Typography.Text type="warning">待补全 {plan.pending} 个换源，请选标签或撤销</Typography.Text>}
    {!!plan?.confirmed && <Typography.Text>已回读一致 {plan.confirmed} 个，无需重发</Typography.Text>}
    {draft.targets.length > 1 && plan?.protectedCount !== draft.targets.length && <Button icon={<ApartmentOutlined />} size="small"
      disabled={busy || disabled || !!error || !plan} onClick={() => editor.setMatching(true)}>按设备匹配</Button>}
    <Button size="small" type="primary" disabled={!canSubmit} loading={busy} onClick={() => editor.setReview(true)}>核对变更</Button>
    <Button size="small" disabled={busy} onClick={() => editor.close(false)}>
      {editor.finished ? '完成核对并收起' : retained ? '暂存并收起' : '返回点表'}
    </Button>
    {retained && !editor.finished && <Popconfirm title="放弃本次路由草稿？"
      description="尚未保存的配对将被清除，已有路由保持不变。" okText="放弃草稿" cancelText="继续编辑"
      disabled={busy} onConfirm={() => editor.close(true)}>
      <Button size="small" type="text" disabled={busy}>放弃草稿</Button>
    </Popconfirm>}
  </>;
}
