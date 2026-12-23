import { Alert, Button, Space, Spin, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';

interface RemoteReadStateProps {
  label: string;
  loading: boolean;
  loadingText?: string;
  error?: string | null;
  onRetry?: () => void;
  compact?: boolean;
  stale?: boolean;
}

/** 数据为空的业务提示只应在读取成功后由页面渲染。重试按钮只绑定只读操作。 */
export default function RemoteReadState({
  label, loading, loadingText, error, onRetry, compact = false, stale = false,
}: RemoteReadStateProps) {
  if (!error && !loading) return null;
  const style = { padding: compact ? '6px 8px' : '16px', minWidth: 0, overflowWrap: 'anywhere' as const };
  const hint = stale ? '当前显示的是上次读取的结果。' : '';
  if (!error) {
    return (
      <div role="status" style={style}>
        <Space size={8}>
          <Spin size="small" />
          <Typography.Text type="secondary">{loadingText ?? `正在读取${label}…`}{hint}</Typography.Text>
        </Space>
      </div>
    );
  }

  const retry = onRetry && (
    <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={onRetry}>
      {loading ? '正在重读' : '重新读取'}
    </Button>
  );
  const title = `${label}读取失败`;
  return (
    <Alert
      style={style}
      type={stale ? 'warning' : 'error'}
      showIcon={!compact}
      title={title}
      description={<>{hint}{error}{compact && retry && <div style={{ marginTop: 6 }}>{retry}</div>}</>}
      action={compact ? undefined : retry}
    />
  );
}
