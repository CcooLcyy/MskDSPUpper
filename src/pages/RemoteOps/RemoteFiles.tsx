import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, Empty, Input, Table, Typography } from 'antd';
import { FileOutlined, FolderOutlined, ReloadOutlined, UpOutlined } from '@ant-design/icons';
import { invoke } from '@tauri-apps/api/core';
import { sshUiError } from '../../utils/remote-ssh-ui-error';

type EntryKind = 'directory' | 'file' | 'symlink' | 'other';
interface DirectoryEntry { name: string; kind: EntryKind; size: number | null; modified_at: number | null }
interface DirectoryListing { path: string; entries: DirectoryEntry[] }
interface TextPreview { text: string; truncated: boolean }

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

export default function RemoteFiles({ sessionId }: { sessionId: string }) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [directoryError, setDirectoryError] = useState('');
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [preview, setPreview] = useState<(TextPreview & { path: string }) | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const directoryGeneration = useRef(0);
  const previewGeneration = useRef(0);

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
    };
  }, [readDirectory]);

  async function readPreview(path: string) {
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

  return <section aria-label="远程文件浏览">
    <form className="remote-ops-controls" onSubmit={event => {
      event.preventDefault();
      if (pathInput.trim()) void readDirectory(pathInput);
    }}>
      <Button icon={<UpOutlined />} disabled={!listing || listing.path === '/' || directoryBusy}
        onClick={() => { if (listing) void readDirectory(parentPath(listing.path)); }}>上级目录</Button>
      <Input aria-label="远程目录路径" className="remote-ops-path" placeholder="输入目录路径" value={pathInput}
        onChange={event => setPathInput(event.target.value)} />
      <Button htmlType="submit" disabled={!pathInput.trim()} loading={directoryBusy}>打开目录</Button>
      <Button icon={<ReloadOutlined />} disabled={directoryBusy} onClick={() => void readDirectory(listing?.path ?? null)}>刷新</Button>
    </form>
    {listing && <Typography.Text className="remote-ops-current-path" type="secondary">当前目录 {listing.path}</Typography.Text>}
    {directoryError && <Alert className="remote-ops-alert" type="error" showIcon title={directoryError} />}
    <Table<DirectoryEntry> key={listing?.path ?? ''} className="remote-ops-list" size="small" rowKey="name" loading={directoryBusy}
      dataSource={listing?.entries ?? []} pagination={{ defaultPageSize: 50, showSizeChanger: false, hideOnSinglePage: true }}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={listing ? '目录为空' : '暂无目录内容'} /> }}
      columns={[
        {
          title: '名称', dataIndex: 'name',
          render: (name: string, entry) => {
            if (listing && entry.kind === 'directory') {
              return <Button type="link" icon={<FolderOutlined />} disabled={directoryBusy}
                onClick={() => void readDirectory(joinPath(listing.path, name))}>{name}</Button>;
            }
            if (listing && entry.kind === 'file') {
              return <Button type="link" icon={<FileOutlined />} disabled={directoryBusy}
                onClick={() => void readPreview(joinPath(listing.path, name))}>{name}</Button>;
            }
            return name;
          },
        },
        { title: '类型', dataIndex: 'kind', width: 100, render: (kind: EntryKind) => entryKinds[kind] },
        { title: '大小', dataIndex: 'size', width: 120, render: (size: number | null) => size === null ? '—' : `${size.toLocaleString()} B` },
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
