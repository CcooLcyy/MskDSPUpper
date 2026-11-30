import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Input, Space, Tabs, Typography } from 'antd';
import { Channel, invoke } from '@tauri-apps/api/core';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { createSshOutputAcks } from '../../utils/remote-ssh-output';
import { sshUiError } from '../../utils/remote-ssh-ui-error';
import RemoteFiles from './RemoteFiles';

export type SshTarget = { mode: 'direct'; host: string; port: number } | { mode: 'remote'; device_id: string };
type HostKeyEvent = { type: 'host_key'; fingerprint: string; device_id: string };
type SshEvent = HostKeyEvent | { type: 'connected' } | { type: 'data'; bytes: number[] }
  | { type: 'closed'; message: string };

export default function SshWorkspace({ target, canOpen }: { target: SshTarget | null; canOpen: boolean }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [hostKey, setHostKey] = useState<HostKeyEvent | null>(null);
  const [sshSessionId, setSshSessionId] = useState<string | null>(null);
  const [sshConnected, setSshConnected] = useState(false);
  const [sshStarting, setSshStarting] = useState(false);
  const [sshNotice, setSshNotice] = useState('终端已就绪，请登录');
  const [sshError, setSshError] = useState<string | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);
  const [terminalElement, setTerminalElement] = useState<HTMLDivElement | null>(null);
  const [terminalReady, setTerminalReady] = useState(false);
  const [terminalError, setTerminalError] = useState<string | null>(null);
  const [terminalRevision, setTerminalRevision] = useState(0);
  const terminal = useRef<Terminal | null>(null);
  const session = useRef<string | null>(null);
  const sessionEpoch = useRef(0);
  const inputChain = useRef(Promise.resolve());
  const opening = useRef(false);
  const confirming = useRef(false);
  const connected = useRef(false);

  const invalidateSsh = useCallback(() => {
    sessionEpoch.current += 1;
    const current = session.current;
    session.current = null;
    opening.current = false;
    confirming.current = false;
    connected.current = false;
    inputChain.current = Promise.resolve();
    if (current) void invoke('remote_ssh_close', { sessionId: current }).catch(() => {});
  }, []);

  const disconnect = useCallback(() => {
    invalidateSsh();
    setPassword('');
    setHostKey(null);
    setSshConnected(false);
    setSshStarting(false);
    setSshSessionId(null);
    setTrustBusy(false);
    setSshError(null);
    setSshNotice('SSH 已断开');
  }, [invalidateSsh]);

  useLayoutEffect(() => invalidateSsh, [invalidateSsh]);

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
      if (terminal.current === term) terminal.current = null;
    };

    try {
      const currentTerm = new Terminal({ cursorBlink: true, convertEol: false, scrollback: 2000, fontSize: 14 });
      term = currentTerm;
      const fit = new FitAddon();
      currentTerm.loadAddon(fit);
      currentTerm.open(terminalElement);
      fit.fit();
      terminal.current = currentTerm;

      observer = new ResizeObserver(() => {
        if (disposed || !terminalElement.clientWidth || !terminalElement.clientHeight) return;
        const previousCols = currentTerm.cols;
        const previousRows = currentTerm.rows;
        fit.fit();
        const current = session.current;
        const epoch = sessionEpoch.current;
        if (current && connected.current && (currentTerm.cols !== previousCols || currentTerm.rows !== previousRows)) {
          void invoke('remote_ssh_resize', { sessionId: current, cols: currentTerm.cols, rows: currentTerm.rows }).catch(() => {
            if (epoch === sessionEpoch.current) setSshError('SSH 窗口调整失败，请检查连接');
          });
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
          disconnect();
          setSshError('SSH 输入失败，连接已关闭，请重新登录');
        });
      });
      setTerminalError(null);
      setTerminalReady(true);
    } catch {
      dispose();
      setTerminalReady(false);
      setTerminalError('终端初始化失败，请重试');
    }
    return dispose;
  }, [disconnect, terminalElement, terminalRevision]);

  async function openSsh() {
    const currentTerm = terminal.current;
    if (opening.current || connected.current || !currentTerm || !terminalReady || !target || !canOpen || !username.trim() || !password) return;
    disconnect();
    const epoch = sessionEpoch.current;
    opening.current = true;
    setSshStarting(true);
    setSshNotice('正在连接并认证 SSH');

    let finished = false;
    const outputAcks = createSshOutputAcks(
      id => { void invoke('remote_ssh_ack', { sessionId: id }).catch(() => {}); },
      () => epoch === sessionEpoch.current && !finished,
    );
    const events = new Channel<SshEvent>();
    events.onmessage = event => {
      if (epoch !== sessionEpoch.current || finished) return;

      switch (event.type) {
        case 'host_key':
          setHostKey(event);
          setSshError(null);
          break;
        case 'connected':
          connected.current = true;
          opening.current = false;
          setSshConnected(true);
          setSshStarting(false);
          if (currentTerm.element?.offsetWidth) currentTerm.focus();
          break;
        case 'data':
          currentTerm.write(new Uint8Array(event.bytes), outputAcks.consumed);
          break;
        case 'closed': {
          finished = true;
          const closedMessage = sshUiError(event.message, [password]);
          currentTerm.writeln(`\r\n${closedMessage}`);
          disconnect();
          if (event.message !== 'SSH 会话已结束') setSshError(closedMessage);
          setSshNotice(closedMessage);
          break;
        }
      }
    };

    try {
      currentTerm.reset();
      const id = await invoke<string>('remote_ssh_open', {
        target, username: username.trim(), password, cols: currentTerm.cols, rows: currentTerm.rows, events,
      });
      if (epoch !== sessionEpoch.current) {
        void invoke('remote_ssh_close', { sessionId: id }).catch(() => {});
        return;
      }
      session.current = id;
      setSshSessionId(id);
      outputAcks.bind(id);
    } catch (error) {
      if (epoch === sessionEpoch.current) {
        disconnect();
        setSshError(`打开 SSH 失败：${sshUiError(error, [password])}`);
      }
    } finally {
      if (epoch === sessionEpoch.current) setPassword('');
    }
  }

  async function trustHost(accept: boolean) {
    const current = session.current;
    if (!current || confirming.current) return;
    const epoch = sessionEpoch.current;
    confirming.current = true;
    setTrustBusy(true);
    try {
      await invoke('remote_ssh_trust', { sessionId: current, accept });
      if (epoch === sessionEpoch.current) {
        setHostKey(null);
        setSshError(null);
        setSshNotice(accept ? '主机身份已确认，正在认证 SSH' : '已拒绝主机身份，正在断开');
      }
    } catch {
      if (epoch === sessionEpoch.current) setSshError('确认 SSH 主机失败，请重新连接后核对指纹');
    } finally {
      if (epoch === sessionEpoch.current) {
        confirming.current = false;
        setTrustBusy(false);
      }
    }
  }

  const statusText = !terminalReady ? '终端初始化中，请稍候'
    : hostKey ? sshSessionId ? '等待核对 SSH 主机指纹' : '正在准备身份确认，请稍候'
      : sshConnected ? 'SSH 已连接' : sshStarting ? sshNotice : !target ? '请先设置 SSH 连接目标' : sshNotice;

  return <Card size="small" className="remote-ops-workspace">
    <div className="remote-ops-controls">
      <Input aria-label="SSH 账号" placeholder="SSH 账号" value={username} autoComplete="off"
        disabled={!target || !canOpen || sshConnected || sshStarting} onChange={event => setUsername(event.target.value)} className="remote-ops-username" />
      <Input.Password aria-label="SSH 密码" placeholder="SSH 密码（仅本次连接）" value={password} autoComplete="new-password"
        disabled={!target || !canOpen || sshConnected || sshStarting} onChange={event => setPassword(event.target.value)} onPressEnter={() => void openSsh()} className="remote-ops-password" />
      <Button type="primary" loading={sshStarting} disabled={!target || !canOpen || !terminalReady || !username.trim() || !password || sshConnected}
        onClick={() => void openSsh()}>登录</Button>
      <Button disabled={!sshConnected && !sshStarting} onClick={disconnect}>断开</Button>
    </div>
    <Alert className="remote-ops-alert" showIcon type={terminalError || sshError ? 'error' : sshConnected ? 'success' : 'info'}
      title={terminalError || sshError || statusText}
      action={terminalError && <Button size="small" onClick={() => setTerminalRevision(value => value + 1)}>重试</Button>} />
    {hostKey && <Alert className="remote-ops-alert" type="warning" showIcon title="首次连接，请核对设备 SSH 主机指纹" description={<>
      <Typography.Paragraph copyable>{hostKey.fingerprint}</Typography.Paragraph>
      {!sshSessionId && <Typography.Paragraph>正在准备身份确认，请稍候</Typography.Paragraph>}
      <Space wrap>
        <Button disabled={!sshSessionId || trustBusy} loading={trustBusy} onClick={() => void trustHost(true)}>已核对，信任此设备</Button>
        <Button disabled={!sshSessionId || trustBusy} onClick={() => void trustHost(false)}>拒绝</Button>
      </Space>
    </>} />}
    <Tabs className="remote-ops-tabs" destroyOnHidden={false} items={[
      { key: 'terminal', label: 'SSH 终端', children: <div ref={setTerminalElement} className="remote-ops-terminal" /> },
      { key: 'files', label: '远程文件', children: sshConnected && sshSessionId
        ? <RemoteFiles key={sshSessionId} sessionId={sshSessionId} />
        : <Typography.Text type="secondary">登录设备后可浏览远程文件</Typography.Text> },
    ]} />
  </Card>;
}
