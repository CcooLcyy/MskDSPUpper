import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Channel, invoke } from '@tauri-apps/api/core';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { ModuleOpsMaintenanceTarget } from '../../utils/module-ops-maintenance';
import { createSshOutputAcks } from '../../utils/remote-ssh-output';
import type { SshTerminalStatus } from '../../utils/remote-ssh-tabs';
import { sshUiError } from '../../utils/remote-ssh-ui-error';

type SshEvent = { type: 'connected' } | { type: 'data'; bytes: number[] }
  | { type: 'closed'; message: string };

export default function SshTerminal({ target, enabled, tabKey, revision, onStatus }: {
  target: ModuleOpsMaintenanceTarget | null;
  enabled: boolean;
  tabKey: string;
  revision: number;
  onStatus: (key: string, revision: number, status: SshTerminalStatus) => void;
}) {
  const [terminalElement, setTerminalElement] = useState<HTMLDivElement | null>(null);
  const [terminal, setTerminal] = useState<Terminal | null>(null);
  const session = useRef<string | null>(null);
  const sessionEpoch = useRef(0);
  const inputChain = useRef(Promise.resolve());
  const connected = useRef(false);

  const reportStatus = useCallback((status: SshTerminalStatus) => {
    onStatus(tabKey, revision, status);
  }, [onStatus, revision, tabKey]);

  const invalidateSsh = useCallback(() => {
    sessionEpoch.current += 1;
    const current = session.current;
    session.current = null;
    connected.current = false;
    inputChain.current = Promise.resolve();
    if (current) void invoke('remote_ssh_close', { sessionId: current }).catch(() => {});
  }, []);

  const resizeSsh = useCallback(({ cols, rows }: Terminal) => {
    const current = session.current;
    if (!current || !connected.current) return;
    const epoch = sessionEpoch.current;
    void invoke('remote_ssh_resize', { sessionId: current, cols, rows }).catch(() => {
      if (epoch === sessionEpoch.current) {
        reportStatus({ kind: 'connected', sessionId: current, message: 'SSH 窗口调整失败，请检查连接' });
      }
    });
  }, [reportStatus]);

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
            invalidateSsh();
            reportStatus({ kind: 'error', message: 'SSH 输入失败，连接已关闭' });
          });
        });
        setTerminal(currentTerm);
      } catch {
        dispose();
        reportStatus({ kind: 'init-error', message: '终端初始化失败，请重试' });
      }
    });

    return dispose;
  }, [invalidateSsh, reportStatus, resizeSsh, terminalElement]);

  const openSsh = useEffectEvent(async (currentTerm: Terminal) => {
    if (!target) return;
    reportStatus({ kind: 'connecting' });
    const epoch = sessionEpoch.current;
    const { cols, rows } = currentTerm;
    const finishConnection = () => {
      const sessionId = session.current;
      if (!connected.current || !sessionId) return;
      reportStatus({ kind: 'connected', sessionId });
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
          finishConnection();
          break;
        case 'data':
          currentTerm.write(new Uint8Array(event.bytes), outputAcks.consumed);
          break;
        case 'closed': {
          const closedMessage = sshUiError(event.message);
          currentTerm.writeln(`\r\n${closedMessage}`);
          invalidateSsh();
          reportStatus({ kind: event.message === 'SSH 会话已结束' ? 'closed' : 'error', message: closedMessage });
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
      outputAcks.bind(id);
      finishConnection();
    } catch (error) {
      if (epoch === sessionEpoch.current) {
        invalidateSsh();
        reportStatus({ kind: 'error', message: `打开 SSH 失败：${sshUiError(error)}` });
      }
    }
  });

  useLayoutEffect(() => {
    if (!terminal) return;
    const epoch = sessionEpoch.current;
    // 等标签挂载稳定后再连接，清理时使尚未返回的会话失效。
    queueMicrotask(() => {
      if (epoch !== sessionEpoch.current) return;
      if (enabled) void openSsh(terminal);
      else reportStatus({ kind: 'idle' });
    });
    return invalidateSsh;
  }, [enabled, invalidateSsh, reportStatus, terminal]);

  return <div ref={setTerminalElement} className="remote-ops-terminal" />;
}
