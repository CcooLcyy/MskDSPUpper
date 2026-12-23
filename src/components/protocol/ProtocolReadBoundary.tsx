import type { ReactNode } from 'react';
import RemoteReadState from '../RemoteReadState';

interface Props {
  label: string;
  loading: boolean;
  loadingText?: string;
  error?: string | null;
  hasData: boolean;
  lastRefreshAt?: number | null;
  onRetry?: () => void;
  children: ReactNode;
}

/** 首次读取没有可展示的结果。只有收到有效的空表后才挂载配置页原有的空状态与新增入口。 */
export default function ProtocolReadBoundary({ label, loading, loadingText, error, hasData, lastRefreshAt, onRetry, children }: Props) {
  const blocked = !hasData && (loading || !!error);
  const message = error && lastRefreshAt ? `${error}，上次成功刷新于 ${new Date(lastRefreshAt).toLocaleTimeString()}` : error;
  return (
    <>
      {(blocked || error) && (
        <RemoteReadState label={label} loading={loading} loadingText={loadingText} error={message}
          onRetry={onRetry} compact={hasData} stale={hasData} />
      )}
      {!blocked && children}
    </>
  );
}
