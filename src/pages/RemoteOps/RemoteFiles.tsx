import { useCallback, useLayoutEffect, useRef, useState, type ComponentPropsWithRef } from 'react';
import { Alert, Button, Dropdown, Empty, Input, Table, Typography } from 'antd';
import { DownloadOutlined, FileOutlined, FolderOutlined, ReloadOutlined, UploadOutlined, UpOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { sshUiError } from '../../utils/remote-ssh-ui-error';

type EntryKind = 'directory' | 'file' | 'symlink' | 'other';
interface DirectoryEntry { name: string; kind: EntryKind; size: number | null; modified_at: number | null }
interface DirectoryListing { path: string; entries: DirectoryEntry[] }
interface TextPreview { text: string; truncated: boolean }
type TransferKind = 'download' | 'upload';
type TransferFeedback = { type: 'success' | 'error'; title: string; path?: string };
type RemoteFileRowProps = ComponentPropsWithRef<'tr'> & { downloadAction?: { disabled: boolean; run: () => void } };

const entryKinds: Record<EntryKind, string> = {
  directory: '目录',
  file: '文件',
  symlink: '符号链接',
  other: '其他',
};

function joinPath(directory: string, name: string) {
  return directory === '/' ? '/' + name : directory + '/' + name;
}

function parentPath(directory: string) {
  return directory.slice(0, directory.lastIndexOf('/')) || '/';
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
const sizeUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
const fractionalSize = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function formatSize(bytes: number) {
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < sizeUnits.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value.toLocaleString('zh-CN') : fractionalSize.format(value)} ${sizeUnits[unit]}`;
}

function RemoteFileRow({ downloadAction, ...rowProps }: RemoteFileRowProps) {
  const row = <tr {...rowProps} />;
  if (!downloadAction) return row;

  return <Dropdown trigger={['contextMenu']} autoFocus destroyOnHidden
    menu={{
      items: [{ key: 'download', label: '下载', icon: <DownloadOutlined aria-hidden />, disabled: downloadAction.disabled }],
      onClick: downloadAction.run,
    }}>
    {row}
  </Dropdown>;
}

const fileTableComponents = { body: { row: RemoteFileRow } };

export default function RemoteFiles({ sessionId }: { sessionId: string }) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [directoryError, setDirectoryError] = useState('');
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [preview, setPreview] = useState<(TextPreview & { path: string }) | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [transferKind, setTransferKind] = useState<TransferKind | null>(null);
  const [transferFeedback, setTransferFeedback] = useState<TransferFeedback | null>(null);
  const directoryGeneration = useRef(0);
  const previewGeneration = useRef(0);
  const transferToken = useRef<symbol | null>(null);
  const listBusy = directoryBusy || transferKind !== null;
  const transferBlocked = listBusy || previewBusy;

  const readDirectory = useCallback(async (path: string | null) => {
    const generation = ++directoryGeneration.current;
    previewGeneration.current += 1;
    setDirectoryBusy(true);
    setDirectoryError('');
    setPreview(null);
    setPreviewError('');
    setPreviewBusy(false);
    try {
      const result = await invoke<DirectoryListing>('remote_ssh_read_dir', { sessionId, path });
      if (generation !== directoryGeneration.current) return;
      setListing(result);
      setPathInput(result.path);
    } catch (error) {
      if (generation === directoryGeneration.current) setDirectoryError(`读取目录失败：${sshUiError(error)}`);
    } finally {
      if (generation === directoryGeneration.current) setDirectoryBusy(false);
    }
  }, [sessionId]);

  useLayoutEffect(() => {
    const generation = directoryGeneration.current;
    queueMicrotask(() => {
      if (generation === directoryGeneration.current) void readDirectory(null);
    });
    return () => {
      directoryGeneration.current += 1;
      previewGeneration.current += 1;
      transferToken.current = null;
    };
  }, [readDirectory]);

  async function readPreview(path: string) {
    if (transferToken.current) return;
    const generation = ++previewGeneration.current;
    setPreview(null);
    setPreviewError('');
    setPreviewBusy(true);
    try {
      const result = await invoke<TextPreview>('remote_ssh_read_text', { sessionId, path });
      if (generation === previewGeneration.current) setPreview({ ...result, path });
    } catch (error) {
      if (generation === previewGeneration.current) setPreviewError(`预览文件失败：${sshUiError(error)}`);
    } finally {
      if (generation === previewGeneration.current) setPreviewBusy(false);
    }
  }

  function startTransfer(kind: TransferKind) {
    if (transferToken.current || directoryBusy || previewBusy) return null;
    const token = Symbol();
    transferToken.current = token;
    setTransferKind(kind);
    setTransferFeedback(null);
    return token;
  }

  function endTransfer(token: symbol) {
    if (transferToken.current !== token) return;
    transferToken.current = null;
    setTransferKind(null);
  }

  async function download(path: string) {
    const token = startTransfer('download');
    if (!token) return;
    try {
      const localPath = await invoke<string>('remote_ssh_download', { sessionId, path });
      if (transferToken.current === token) setTransferFeedback({ type: 'success', title: '已保存到系统下载目录', path: localPath });
    } catch (error) {
      if (transferToken.current === token) setTransferFeedback({ type: 'error', title: `下载失败：${sshUiError(error)}` });
    } finally {
      endTransfer(token);
    }
  }

  async function upload(directory: string, selectDirectory: boolean) {
    const token = startTransfer('upload');
    if (!token) return;
    let requested = false;
    try {
      const selected = selectDirectory
        ? await open({ title: '选择要上传的文件夹', directory: true, multiple: false })
        : await open({ title: '选择要上传的文件', directory: false, multiple: true });
      if (!selected || transferToken.current !== token) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (!paths.length) return;

      requested = true;
      const count = await invoke<number>('remote_ssh_upload', { sessionId, directory, paths });
      if (transferToken.current === token) setTransferFeedback({ type: 'success', title: `已上传 ${count} 项` });
    } catch (error) {
      if (transferToken.current === token) {
        const action = requested ? '上传失败' : '选择本地上传项失败';
        setTransferFeedback({ type: 'error', title: `${action}：${sshUiError(error)}` });
      }
    } finally {
      if (requested && transferToken.current === token) await readDirectory(directory);
      endTransfer(token);
    }
  }

  function openDirectory(path: string | null) {
    if (!transferToken.current) void readDirectory(path);
  }

  return <section aria-label="远程文件浏览">
    <form className="remote-ops-controls" onSubmit={event => {
      event.preventDefault();
      if (!listBusy && pathInput.trim()) openDirectory(pathInput);
    }}>
      <Button icon={<UpOutlined />} disabled={!listing || listing.path === '/' || listBusy}
        onClick={() => { if (listing) openDirectory(parentPath(listing.path)); }}>上级目录</Button>
      <Input aria-label="远程目录路径" className="remote-ops-path" placeholder="输入目录路径" value={pathInput}
        disabled={listBusy} onChange={event => setPathInput(event.target.value)} />
      <Button htmlType="submit" disabled={!pathInput.trim() || listBusy} loading={directoryBusy}>打开目录</Button>
      <Button icon={<ReloadOutlined />} disabled={listBusy} onClick={() => openDirectory(listing?.path ?? null)}>刷新</Button>
      <Button icon={<UploadOutlined />} disabled={!listing || transferBlocked}
        onClick={() => { if (listing) void upload(listing.path, false); }}>上传文件</Button>
      <Button icon={<UploadOutlined />} disabled={!listing || transferBlocked}
        onClick={() => { if (listing) void upload(listing.path, true); }}>上传文件夹</Button>
    </form>
    {listing && <Typography.Text className="remote-ops-current-path" type="secondary">当前目录 {listing.path}</Typography.Text>}
    {transferKind && <Typography.Text className="remote-ops-current-path" type="secondary" role="status">
      {transferKind === 'download' ? '正在下载，请稍候' : '正在处理上传，请稍候'}
    </Typography.Text>}
    {transferFeedback && <Alert className="remote-ops-alert" type={transferFeedback.type} showIcon title={transferFeedback.title}
      description={transferFeedback.path && <Typography.Text className="remote-ops-identity" copyable>{transferFeedback.path}</Typography.Text>} />}
    {directoryError && <Alert className="remote-ops-alert" type="error" showIcon title={directoryError} />}
    <Table<DirectoryEntry> key={listing?.path ?? ''} className="remote-ops-list" size="small" rowKey="name" loading={directoryBusy}
      dataSource={listing?.entries ?? []} pagination={{ defaultPageSize: 50, showSizeChanger: false, hideOnSinglePage: true }}
      components={fileTableComponents}
      onRow={(entry): RemoteFileRowProps => {
        if (!listing || (entry.kind !== 'directory' && entry.kind !== 'file')) return {};
        const path = joinPath(listing.path, entry.name);
        return { downloadAction: { disabled: transferBlocked, run: () => void download(path) } };
      }}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={listing ? '目录为空' : '暂无目录内容'} /> }}
      columns={[
        {
          title: '名称', dataIndex: 'name',
          render: (name: string, entry) => {
            if (!listing || (entry.kind !== 'directory' && entry.kind !== 'file')) return name;
            const isDirectory = entry.kind === 'directory';
            const path = joinPath(listing.path, name);
            return <Button type="link" icon={isDirectory ? <FolderOutlined /> : <FileOutlined />}
              disabled={listBusy} aria-label={`${isDirectory ? '打开' : '预览'} ${name}`}
              title={isDirectory ? '打开文件夹，右键下载' : '预览文件，右键下载'}
              onClick={() => { if (isDirectory) openDirectory(path); else void readPreview(path); }}>{name}</Button>;
          },
        },
        { title: '类型', dataIndex: 'kind', width: 100, render: (kind: EntryKind) => entryKinds[kind] },
        { title: '大小', dataIndex: 'size', width: 120, render: (size: number | null) =>
          size === null ? '—' : <span title={`${size.toLocaleString('zh-CN')} B`}>{formatSize(size)}</span> },
        { title: '修改时间', dataIndex: 'modified_at', width: 180, render: (mtime: number | null) => mtime === null ? '—' : dateFormat.format(mtime * 1000) },
      ]} />
    {previewBusy && <Typography.Text type="secondary">正在读取文件预览</Typography.Text>}
    {previewError && <Alert className="remote-ops-alert" type="error" showIcon title={previewError} />}
    {preview && <section className="remote-ops-preview" aria-label="文件预览">
      <Typography.Text strong>{preview.path}</Typography.Text>
      {preview.truncated && <Alert className="remote-ops-alert" type="info" showIcon title="仅显示文件开头" />}
      <pre>{preview.text || '文件为空'}</pre>
    </section>}
  </section>;
}
