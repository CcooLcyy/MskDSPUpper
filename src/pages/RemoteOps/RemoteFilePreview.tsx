import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, App, Button, Checkbox, Modal, Segmented, Typography } from 'antd';
import { CopyOutlined, DownloadOutlined } from '@ant-design/icons';
import { Channel, invoke } from '@tauri-apps/api/core';
import { sshUiError } from '../../utils/remote-ssh-ui-error';

type PreviewMode = 'follow' | 'head';
type FollowEvent = { type: 'started' } | { type: 'data'; text: string } | { type: 'status'; message: string };
interface TextPreview { text: string; truncated: boolean }

const MAX_LOG_LENGTH = 128 * 1024;
const UPDATE_INTERVAL_MS = 50;

function appendLog(buffer: string, chunk: string) {
  const combined = buffer + chunk;
  const start = combined.length - MAX_LOG_LENGTH;
  if (start <= 0) return combined;

  const newline = combined.indexOf('\n', start);
  if (newline >= 0 && newline - start < 1024 && newline + 1 < combined.length) {
    return combined.slice(newline + 1);
  }
  const first = combined.charCodeAt(start);
  return combined.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

function highlightLogLevels(text: string) {
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} +)(\[(error|warning|fatal)\])/gm)) {
    const start = match.index + match[1].length;
    parts.push(text.slice(offset, start));
    parts.push(<span key={start} className={`remote-ops-log-${match[3]}`}>{match[2]}</span>);
    offset = start + match[2].length;
  }
  parts.push(text.slice(offset));
  return parts;
}

function PreviewText({ sessionId, path, mode, isLog, wrap, toolbar, downloadActivity, onRetry }: {
  sessionId: string;
  path: string;
  mode: PreviewMode;
  isLog: boolean;
  wrap: boolean;
  toolbar: ReactNode;
  downloadActivity: ReactNode;
  onRetry: () => void;
}) {
  const { message } = App.useApp();
  const [preview, setPreview] = useState<TextPreview>({ text: '', truncated: false });
  const [state, setState] = useState<'loading' | 'ready' | 'ended'>('loading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pausedText, setPausedText] = useState<string | null>(null);
  const scroll = useRef<HTMLPreElement>(null);
  const follow = mode === 'follow';

  useEffect(() => {
    let disposed = false;
    let activeFollowId: string | null = null;
    let pendingUpdate: number | undefined;
    let buffer = '';

    function stop(followId: string) {
      void invoke('remote_ssh_stop_follow_log', { sessionId, followId }).catch(() => {});
    }

    function flush() {
      window.clearTimeout(pendingUpdate);
      pendingUpdate = undefined;
      if (!disposed) setPreview({ text: buffer, truncated: false });
    }

    async function load() {
      if (disposed) return;
      try {
        if (!follow) {
          const result = await invoke<TextPreview>('remote_ssh_read_text', { sessionId, path });
          if (!disposed) {
            setPreview(result);
            setState('ready');
          }
          return;
        }

        const followId = crypto.randomUUID();
        activeFollowId = followId;
        const events = new Channel<FollowEvent>();
        events.onmessage = event => {
          if (disposed) {
            if (event.type === 'started') stop(followId);
            return;
          }
          switch (event.type) {
            case 'started':
              setState(current => current === 'ended' ? current : 'ready');
              break;
            case 'data':
              buffer = appendLog(buffer, event.text);
              setNotice('');
              pendingUpdate ??= window.setTimeout(flush, UPDATE_INTERVAL_MS);
              break;
            case 'status':
              setNotice(event.message);
              break;
          }
        };
        await invoke('remote_ssh_follow_log', { sessionId, path, followId, events });
        if (!disposed) setState('ended');
      } catch (error) {
        if (!disposed) {
          setError(`${follow ? '跟随日志失败' : '预览文件失败'}：${sshUiError(error)}`);
          setState('ended');
        }
      } finally {
        activeFollowId = null;
      }
    }

    queueMicrotask(() => void load());
    return () => {
      disposed = true;
      window.clearTimeout(pendingUpdate);
      if (activeFollowId) stop(activeFollowId);
    };
  }, [follow, path, sessionId]);

  const displayedText = pausedText ?? preview.text;
  const content = useMemo(() => isLog ? highlightLogLevels(displayedText) : displayedText, [displayedText, isLog]);

  useLayoutEffect(() => {
    if (follow && pausedText === null && scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
  }, [displayedText, follow, pausedText, wrap]);

  const status = state === 'loading' ? (follow ? '正在连接日志流' : '正在读取文件')
    : state === 'ended' ? (error ? '' : '实时跟随已结束')
      : follow ? notice || (pausedText !== null ? '已暂停滚动，仍在接收新日志' : '实时跟随中 · 显示最近日志')
        : preview.truncated ? '显示文件开头 · 最多 128 KiB' : '显示完整文件';

  async function copyPreview() {
    try {
      await navigator.clipboard.writeText(displayedText);
      void message.success('已复制当前预览');
    } catch {
      void message.error('复制失败，请选中正文手动复制');
    }
  }

  return <div className="remote-ops-preview-reader">
    <div className="remote-ops-controls">
      {toolbar}
      <Button icon={<CopyOutlined />} disabled={!displayedText} onClick={() => void copyPreview()}>复制预览</Button>
      {follow && pausedText !== null && <Button onClick={() => setPausedText(null)}>回到最新</Button>}
      {state === 'ended' && <Button onClick={onRetry}>{follow ? '重新跟随' : '重试预览'}</Button>}
    </div>
    {downloadActivity}
    {status && <Typography.Text type="secondary" role="status">{status}</Typography.Text>}
    {error && <Alert type="error" showIcon title={error} />}
    <pre ref={scroll} tabIndex={0} aria-label="文件正文" className={wrap ? 'remote-ops-preview-wrap' : undefined}
      onScroll={event => {
        if (!follow || state === 'loading') return;
        const viewport = event.currentTarget;
        const atEnd = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 8;
        setPausedText(current => atEnd ? null : current ?? preview.text);
      }}>
      {displayedText ? content : state === 'ready' ? (follow ? '等待日志写入…' : '文件为空') : null}
    </pre>
  </div>;
}

export interface PreviewTarget {
  name: string;
  path: string;
}

function PreviewContent({ target, sessionId, downloadButton, downloadActivity }: {
  target: PreviewTarget;
  sessionId: string;
  downloadButton: ReactNode;
  downloadActivity: ReactNode;
}) {
  const isLog = target.name.toLowerCase().endsWith('.log');
  const archive = target.name.toLowerCase().endsWith('.gz');
  const [mode, setMode] = useState<PreviewMode>(isLog ? 'follow' : 'head');
  const [wrap, setWrap] = useState(!isLog);
  const [attempt, setAttempt] = useState(0);

  return <div className="remote-ops-preview">
    <Typography.Text className="remote-ops-identity" type="secondary">{target.path}</Typography.Text>
    {archive ? <>
      <Typography.Text>下载原文件后可在本地解压查看。</Typography.Text>
      <div className="remote-ops-controls">{downloadButton}</div>
      {downloadActivity}
    </> : <PreviewText key={`${mode}:${attempt}`} sessionId={sessionId} path={target.path} mode={mode}
      isLog={isLog} wrap={wrap} downloadActivity={downloadActivity} onRetry={() => setAttempt(value => value + 1)}
      toolbar={<>
        {isLog && <Segmented<PreviewMode> aria-label="查看范围" value={mode} onChange={setMode} options={[
          { label: '实时跟随', value: 'follow' }, { label: '开头', value: 'head' },
        ]} />}
        <Checkbox checked={wrap} onChange={event => setWrap(event.target.checked)}>自动换行</Checkbox>
        {downloadButton}
      </>} />}
  </div>;
}

export default function RemoteFilePreview({ sessionId, target, onClose, onDownload, downloadDisabled, downloadActivity }: {
  sessionId: string;
  target: PreviewTarget | null;
  onClose: () => void;
  onDownload: () => void;
  downloadDisabled: boolean;
  downloadActivity: ReactNode;
}) {
  return <Modal open={target !== null} title={target?.name} onCancel={onClose} footer={null}
    width="min(92vw, 2000px)" style={{ top: '5vh' }} mask={{ closable: false }}>
    {target && <PreviewContent key={target.path} sessionId={sessionId} target={target} downloadActivity={downloadActivity}
      downloadButton={<Button icon={<DownloadOutlined />} disabled={downloadDisabled} onClick={onDownload}>
        下载原文件
      </Button>} />}
  </Modal>;
}
