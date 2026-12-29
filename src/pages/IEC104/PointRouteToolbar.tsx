import { Button, Popconfirm, Typography } from 'antd';
import { LinkOutlined } from '@ant-design/icons';
import type { useRouteEditor } from './use-route-editor';

interface Props {
  editor: ReturnType<typeof useRouteEditor>;
  disabled: boolean;
  busy: boolean;
  hidden: number;
}

export default function PointRouteToolbar({ editor, disabled, busy, hidden }: Props) {
  const { draft, retained, plan, error, canSubmit } = editor;
  if (!draft) {
    return <Button size="small" type="primary" icon={<LinkOutlined />} disabled={disabled}
      onClick={() => editor.begin()}>{retained ? '继续编辑路由草稿' : '添加路由'}</Button>;
  }
  return <>
    <Typography.Text strong>{draft.previous ? '更换来源' : '添加路由'}</Typography.Text>
    <Typography.Text type="secondary">
      已选 {draft.targets.length} 个{hidden > 0 ? ' · 原筛选外 ' + hidden + ' 个' : ''}
      {plan && !error && ' · 已配对 ' + plan.changes.length + ' 个 · 待选 ' + plan.pending + ' 个'}
      {plan && plan.protectedCount > 0 && ' · 保留原配置 ' + plan.protectedCount + ' 个'}
    </Typography.Text>
    {plan && !plan.pending && !plan.changes.length && !error &&
      <Typography.Text type="warning">没有可新增的路由。请选择未配置来源的遥信或遥测点。</Typography.Text>}
    <Button size="small" type="primary" disabled={!canSubmit} loading={busy}
      onClick={() => editor.setReview(true)}>核对路由</Button>
    <Button size="small" disabled={busy} onClick={() => editor.close(false)}>
      {draft.sources.size ? '暂存并收起' : '返回点表'}
    </Button>
    {!!draft.sources.size && <Popconfirm title="放弃本次路由草稿？"
      description="尚未保存的配对将被清除，已有路由保持不变。" okText="放弃草稿" cancelText="继续编辑"
      disabled={busy} onConfirm={() => editor.close(true)}>
      <Button size="small" type="text" disabled={busy}>放弃草稿</Button>
    </Popconfirm>}
  </>;
}
