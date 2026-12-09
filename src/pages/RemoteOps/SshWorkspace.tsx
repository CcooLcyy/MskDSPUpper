import { useCallback, useReducer, useState } from 'react';
import { Alert, Button, Card, Modal, Tabs, Typography } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import type { ModuleOpsMaintenanceTarget } from '../../utils/module-ops-maintenance';
import { initialSshTabs, sshTabsReducer, type SshTerminalStatus } from '../../utils/remote-ssh-tabs';
import RemoteFiles from './RemoteFiles';
import SshTerminal from './SshTerminal';

interface TerminalNotice {
  type: 'info' | 'error' | 'success';
  title: string;
  retry?: string;
}

function terminalNotice(status: SshTerminalStatus | undefined, canOpen: boolean): TerminalNotice {
  if (status?.kind === 'initializing') return { type: 'info', title: '终端初始化中，请稍候' };
  if (status?.kind === 'init-error') return { type: 'error', title: status.message, retry: '重试' };
  if (!canOpen) return { type: 'info', title: 'SSH 未连接' };
  switch (status?.kind) {
    case 'connecting':
      return { type: 'info', title: '正在连接并认证 SSH' };
    case 'connected':
      return { type: status.message ? 'error' : 'success', title: status.message ?? 'SSH 已连接' };
    case 'error':
      return { type: 'error', title: status.message, retry: '重试连接' };
    case 'closed':
      return { type: 'info', title: status.message, retry: '重试连接' };
    default:
      return { type: 'info', title: 'SSH 未连接' };
  }
}

export default function SshWorkspace({ target, canOpen, visible }: {
  target: ModuleOpsMaintenanceTarget | null;
  canOpen: boolean;
  visible: boolean;
}) {
  const [connectionEnabled, setConnectionEnabled] = useState(false);
  const [section, setSection] = useState('terminal');
  const [{ tabs, activeKey, fileSessionId }, dispatch] = useReducer(sshTabsReducer, initialSshTabs);
  const [pendingClose, setPendingClose] = useState<string | null>(null);
  const [transferSessionId, setTransferSessionId] = useState<string | null>(null);
  const shouldConnect = target !== null && canOpen && (visible || connectionEnabled);
  // 页面隐藏时保留已打开的会话，切换设备后等页面可见再连接。
  if (shouldConnect !== connectionEnabled) setConnectionEnabled(shouldConnect);

  const reportStatus = useCallback((key: string, revision: number, status: SshTerminalStatus) => {
    dispatch({ type: 'status', key, revision, status });
  }, []);
  const reportTransfer = useCallback((id: string, active: boolean) => {
    setTransferSessionId(current => active ? id : current === id ? null : current);
  }, []);

  function requestClose(key: string) {
    const status = tabs.find(tab => tab.key === key)?.status;
    if (status?.kind === 'connected' && status.sessionId === fileSessionId && status.sessionId === transferSessionId) {
      setPendingClose(key);
    } else {
      dispatch({ type: 'close', key });
    }
  }

  const filesId = shouldConnect ? fileSessionId : null;
  const active = tabs.find(tab => tab.key === activeKey);
  const displayedStatus = section === 'files' && filesId ? { kind: 'connected' as const, sessionId: filesId } : active?.status;
  const notice = terminalNotice(displayedStatus, shouldConnect);

  return <Card size="small" className="remote-ops-workspace">
    <Alert className="remote-ops-alert" showIcon type={notice.type} title={notice.title}
      action={active && notice.retry && <Button size="small"
        onClick={() => dispatch({ type: 'retry', key: active.key })}>{notice.retry}</Button>} />
    <Tabs className="remote-ops-tabs" activeKey={section} onChange={setSection} destroyOnHidden={false} items={[
      { key: 'terminal', label: 'SSH 终端', children: <Tabs className="remote-ops-terminal-tabs"
        type="editable-card" size="small" activeKey={activeKey} animated={false} destroyOnHidden={false}
        hideAdd locale={{ removeAriaLabel: '关闭 SSH 标签' }}
        tabBarExtraContent={{ right: <Button size="small" icon={<PlusOutlined />} aria-label="新建 SSH 标签"
          title="新建 SSH 标签" disabled={!shouldConnect} onClick={() => dispatch({ type: 'add' })} /> }}
        onChange={key => dispatch({ type: 'select', key })}
        onEdit={(key, action) => {
          if (action === 'remove' && typeof key === 'string') requestClose(key);
        }}
        items={tabs.map(tab => ({
          key: tab.key,
          label: `SSH ${tab.number}`,
          forceRender: true,
          children: <SshTerminal key={tab.revision} target={target} enabled={shouldConnect}
            tabKey={tab.key} revision={tab.revision} onStatus={reportStatus} />,
        }))} /> },
      { key: 'files', label: '远程文件', children: filesId
        ? <RemoteFiles key={filesId} sessionId={filesId}
          visible={visible && section === 'files'} onTransferChange={reportTransfer} />
        : <Typography.Text type="secondary">SSH 连接建立后可浏览远程文件</Typography.Text> },
    ]} />
    <Modal open={visible && pendingClose !== null} title="关闭 SSH 标签？"
      okText="关闭标签" cancelText="取消" okButtonProps={{ danger: true }}
      onCancel={() => setPendingClose(null)} onOk={() => {
        if (pendingClose !== null) dispatch({ type: 'close', key: pendingClose });
        setPendingClose(null);
      }}>
      关闭此标签会中断正在进行的文件传输。
    </Modal>
  </Card>;
}
