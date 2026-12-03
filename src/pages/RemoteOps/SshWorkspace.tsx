import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Tabs, Typography } from 'antd';
import { Channel, invoke } from '@tauri-apps/api/core';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { ModuleOpsMaintenanceTarget } from '../../utils/module-ops-maintenance';
import { createSshOutputAcks } from '../../utils/remote-ssh-output';
import { sshUiError } from '../../utils/remote-ssh-ui-error';
import RemoteFiles from './RemoteFiles';

type SshEvent = { type: 'connected' } | { type: 'data'; bytes: number[] }
  | { type: 'closed'; message: string };

const connectingNotice = { message: '正在连接并认证 SSH', ended: false };

export default function SshWorkspace({ target, canOpen, visible }: {
  target: ModuleOpsMaintenanceTarget | null;
  canOpen: boolean;
  visible: boolean;
}) {
  const [connectionEnabled, setConnectionEnabled] = useState(false);
  const [activeTab, setActiveTab] = useState('terminal');
  const shouldConnect = canOpen && (visible || connectionEnabled);
  // 隐藏页面时继续使用现有会话，新目标等到页面可见后再连接。
  if (shouldConnect !== connectionEnabled) setConnectionEnabled(shouldConnect);
  const [sshSessionId, setSshSessionId] = useState<string | null>(null);
  const [sshConnected, setSshConnected] = useState(false);
  const [sshNotice, setSshNotice] = useState(connectingNotice);
  const [sshError, setSshError] = useState<string | null>(null);
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [terminalElement, setTerminalElement] = useState<HTMLDivElement | null>(null);
  const [terminal, setTerminal] = useState<Terminal | null>(null);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const [terminalRevision, setTerminalRevision] = useState(0);
  const session = useRef<string | null>(null);
  const sessionEpoch = useRef(0);
  const inputChain = useRef(Promise.resolve());
  const connected = useRef(false);

  const invalidateSsh = useCallback(() => {
    sessionEpoch.current += 1;
    const current = session.current;
    session.current = null;
    connected.current = false;
    inputChain.current = Promise.resolve();
    if (current) void invoke('remote_ssh_close', { sessionId: current }).catch(() => {});
  }, []);

  const resetSsh = useCallback(() => {
    invalidateSsh();
    setSshConnected(false);
    setSshSessionId(null);
    setSshError(null);
    setSshNotice(connectingNotice);
  }, [invalidateSsh]);

  const resizeSsh = useCallback(({ cols, rows }: Terminal) => {
    const current = session.current;
    if (!current || !connected.current) return;
    const epoch = sessionEpoch.current;
    void invoke('remote_ssh_resize', { sessionId: current, cols, rows }).catch(() => {
      if (epoch === sessionEpoch.current) setSshError('SSH 窗口调整失败，请检查连接');
    });
  }, []);

  useEffect(() => {
    if (!terminalElement) return;
    let term: Terminal | null = null;
    let observer: ResizeObserver | null = null;
    let listener: { dispose(): void } | null = null;
    let disposed = false;

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      listener?.dispose();
      observer?.disconnect();
      term?.dispose();
    };

    // 等本次挂载稳定后再初始化，已清理的挂载不创建终端。
    queueMicrotask(() => {
      if (disposed) return;

      try {
        const currentTerm = new Terminal({ cursorBlink: true, convertEol: false, scrollback: 2000, fontSize: 14 });
        term = currentTerm;
        const fit = new FitAddon();
        currentTerm.loadAddon(fit);
        currentTerm.open(terminalElement);
        if (terminalElement.clientWidth && terminalElement.clientHeight) fit.fit();

        observer = new ResizeObserver(() => {
          if (disposed || !terminalElement.clientWidth || !terminalElement.clientHeight) return;
          const previousCols = currentTerm.cols;
          const previousRows = currentTerm.rows;
          fit.fit();
          if (currentTerm.cols !== previousCols || currentTerm.rows !== previousRows) {
            resizeSsh(currentTerm);
          }
        });
        observer.observe(terminalElement);

        listener = currentTerm.onData(data => {
          const current = session.current;
          const epoch = sessionEpoch.current;
          if (!current || !connected.current) return;
          const chunks = data.match(/[\s\S]{1,8000}/gu) ?? [];
          inputChain.current = inputChain.current.then(async () => {
            for (const chunk of chunks) {
              if (session.current !== current || epoch !== sessionEpoch.current) return;
              await invoke('remote_ssh_input', { sessionId: current, data: chunk });
            }
          }).catch(() => {
            if (epoch !== sessionEpoch.current || session.current !== current) return;
            resetSsh();
            setSshError('SSH 输入失败，连接已关闭');
          });
        });
        setTerminalError(null);
        setTerminal(currentTerm);
      } catch {
        dispose();
        setTerminal(null);
        setTerminalError('终端初始化失败，请重试');
      }
    });

    return dispose;
  }, [resetSsh, resizeSsh, terminalElement, terminalRevision]);

  const openSsh = useEffectEvent(async (currentTerm: Terminal) => {
    if (!target) return;
    const epoch = sessionEpoch.current;
    const { cols, rows } = currentTerm;
    const syncTerminalSize = () => {
      if (currentTerm.cols !== cols || currentTerm.rows !== rows) resizeSsh(currentTerm);
    };

    const outputAcks = createSshOutputAcks(
      id => { void invoke('remote_ssh_ack', { sessionId: id }).catch(() => {}); },
      () => epoch === sessionEpoch.current,
    );
    const events = new Channel<SshEvent>();
    events.onmessage = event => {
      if (epoch !== sessionEpoch.current) return;

      switch (event.type) {
        case 'connected':
          connected.current = true;
          setSshConnected(true);
          syncTerminalSize();
          break;
        case 'data':
          currentTerm.write(new Uint8Array(event.bytes), outputAcks.consumed);
          break;
        case 'closed': {
          const closedMessage = sshUiError(event.message);
          currentTerm.writeln(`\r\n${closedMessage}`);
          resetSsh();
          if (event.message !== 'SSH 会话已结束') setSshError(closedMessage);
          setSshNotice({ message: closedMessage, ended: true });
          break;
        }
      }
    };

    try {
      currentTerm.reset();
      const id = await invoke<string>('remote_ssh_open', { target, cols, rows, events });
      if (epoch !== sessionEpoch.current) {
        void invoke('remote_ssh_close', { sessionId: id }).catch(() => {});
        return;
      }
      session.current = id;
      setSshSessionId(id);
      outputAcks.bind(id);
      syncTerminalSize();
    } catch (error) {
      if (epoch === sessionEpoch.current) {
        resetSsh();
        setSshError(`打开 SSH 失败：${sshUiError(error)}`);
      }
    }
  });

  useLayoutEffect(() => {
    const epoch = sessionEpoch.current;
    // 父页面按设备身份重新挂载。推迟到本次挂载稳定后再发起连接。
    queueMicrotask(() => {
      if (epoch !== sessionEpoch.current) return;
      resetSsh();
      if (shouldConnect && terminal) void openSsh(terminal);
    });
    return invalidateSsh;
  }, [shouldConnect, connectionRevision, invalidateSsh, resetSsh, terminal]);

  const connectedToDevice = canOpen && sshConnected;
  const statusText = !terminal ? '终端初始化中，请稍候' : !canOpen ? 'SSH 未连接'
    : connectedToDevice ? 'SSH 已连接' : sshNotice.message;
  const connectionError = canOpen ? sshError : null;
  const retryConnection = canOpen && !connectedToDevice && (Boolean(connectionError) || sshNotice.ended);

  return <Card size="small" className="remote-ops-workspace">
    <Alert className="remote-ops-alert" showIcon type={terminalError || connectionError ? 'error' : connectedToDevice ? 'success' : 'info'}
      title={terminalError || connectionError || statusText}
      action={terminalError ? <Button size="small" onClick={() => setTerminalRevision(value => value + 1)}>重试</Button>
        : retryConnection && <Button size="small" onClick={() => setConnectionRevision(value => value + 1)}>重试连接</Button>} />
    <Tabs className="remote-ops-tabs" activeKey={activeTab} onChange={setActiveTab} destroyOnHidden={false} items={[
      { key: 'terminal', label: 'SSH 终端', children: <div ref={setTerminalElement} className="remote-ops-terminal" /> },
      { key: 'files', label: '远程文件', children: connectedToDevice && sshSessionId
        ? <RemoteFiles key={sshSessionId} sessionId={sshSessionId} visible={visible && activeTab === 'files'} />
        : <Typography.Text type="secondary">SSH 连接建立后可浏览远程文件</Typography.Text> },
    ]} />
  </Card>;
}
