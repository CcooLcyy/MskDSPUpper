import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithRef } from 'react';
import { Alert, Button, Dropdown, Empty, Input, Modal, Progress, Spin, Table, Typography } from 'antd';
import { DeleteOutlined, DownloadOutlined, FileOutlined, FolderOutlined, ReloadOutlined, UploadOutlined, UpOutlined } from '@ant-design/icons';
import { Channel, invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { sshUiError } from '../../utils/remote-ssh-ui-error';
import ResponsiveActions from '../../components/layout/ResponsiveActions';
import { observeInlineSize } from '../../components/layout/observe-size';
import { useWindowPages } from '../../components/use-window-pages';
import RemoteFilePreview from './RemoteFilePreview';

type EntryKind = 'directory' | 'file' | 'symlink' | 'other';
interface DirectoryEntry { name: string; kind: EntryKind; size: number | null; modified_at: number | null }
interface DirectoryListing {
  path: string;
  entries: DirectoryEntry[];
  revision?: string;
  total?: number;
  has_more?: boolean;
}
interface DirectorySnapshot extends DirectoryListing { generation: number; initialSize: number }
interface DirectoryRow extends DirectoryEntry { index: number; gap?: number }
interface DownloadProgress {
  downloaded_bytes: number;
  completed_files: number;
  current_file: { path: string; downloaded_bytes: number; total_bytes: number | null } | null;
  saving: boolean;
}
type ActiveDownload = { kind: 'download'; path: string; name: string; directory: boolean; progress: DownloadProgress | null };
type ActiveOperation = ActiveDownload | { kind: 'upload' | 'delete' };
type OperationFeedback = { type: 'success' | 'error'; title: string; downloadPath?: string };
type DeleteTarget = { path: string; kind: 'file' | 'directory' };
type PreviewSelection = { path: string; entry: DirectoryEntry };
type RemoteFileRowProps = ComponentPropsWithRef<'tr'> & {
  spacerHeight?: number;
  spacerColumns?: number;
  fileActions?: { disabled: boolean; download: () => void; requestDelete: () => void };
};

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

function DownloadStatus({ transfer }: { transfer: ActiveDownload }) {
  const { path, name, directory, progress } = transfer;
  const saving = progress?.saving ?? false;
  const file = saving ? null : progress?.current_file;
  const knownSize = file?.total_bytes != null;
  const currentPath = file?.path.startsWith(`${path}/`) ? file.path.slice(path.length + 1) : file?.path;

  return <section className="remote-ops-download" aria-label="下载进度">
    <div className="remote-ops-controls">
      {!knownSize && <Spin size="small" aria-hidden />}
      <Typography.Text strong role="status">{saving ? '正在保存' : '正在下载'} {name}</Typography.Text>
    </div>
    {(directory || !knownSize) && <Typography.Text type="secondary">
      已下载 {formatSize(progress?.downloaded_bytes ?? 0)}
      {directory && ` · 已完成 ${progress?.completed_files ?? 0} 个文件`}
    </Typography.Text>}
    {directory && currentPath && <Typography.Text type="secondary">当前文件 {currentPath}</Typography.Text>}
    {file?.total_bytes != null && <>
      <Typography.Text type="secondary">{formatSize(file.downloaded_bytes)} / {formatSize(file.total_bytes)}</Typography.Text>
      <Progress status="active" aria-label={directory ? '当前文件下载进度' : '文件下载进度'}
        percent={file.total_bytes === 0 ? 100 : Math.min(100, Math.floor(file.downloaded_bytes / file.total_bytes * 100))} />
    </>}
  </section>;
}

function RemoteFileRow({ fileActions, spacerHeight, spacerColumns, ...rowProps }: RemoteFileRowProps) {
  if (spacerHeight) return <tr aria-hidden><td colSpan={spacerColumns}
    style={{ padding: 0, height: spacerHeight, border: 0 }} /></tr>;
  const row = <tr {...rowProps} />;
  if (!fileActions) return row;

  return <Dropdown trigger={['contextMenu']} autoFocus destroyOnHidden
    menu={{
      items: [
        { key: 'download', label: '下载', icon: <DownloadOutlined aria-hidden />, disabled: fileActions.disabled, onClick: fileActions.download },
        { key: 'delete', label: '删除', icon: <DeleteOutlined aria-hidden />, danger: true, disabled: fileActions.disabled, onClick: fileActions.requestDelete },
      ],
    }}>
    {row}
  </Dropdown>;
}

const fileTableComponents = { body: { row: RemoteFileRow } };

function directoryRows(items: ReadonlyMap<number, DirectoryEntry>, total: number) {
  const rows: DirectoryRow[] = [];
  let next = 0;
  const gapUntil = (end: number) => {
    if (next < end) rows.push({ name: '', kind: 'other', size: null, modified_at: null, index: next, gap: end - next });
  };
  for (const [index, entry] of [...items].sort(([left], [right]) => left - right)) {
    gapUntil(index);
    rows.push({ ...entry, index });
    next = index + 1;
  }
  gapUntil(total);
  return rows;
}

const fileRowHeight = (compact: boolean) => compact ? 60 : 40;

export default function RemoteFiles({ sessionId, visible, onTransferChange }: {
  sessionId: string;
  visible: boolean;
  onTransferChange: (sessionId: string, active: boolean) => void;
}) {
  const [listing, setListing] = useState<DirectorySnapshot | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [directoryError, setDirectoryError] = useState('');
  const filesRegion = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [compactFiles, setCompactFiles] = useState(true);
  useLayoutEffect(() => {
    if (filesRegion.current) return observeInlineSize(filesRegion.current, width => setCompactFiles(width < 640));
  }, []);
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [preview, setPreview] = useState<PreviewSelection | null>(null);
  const [activeOperation, setActiveOperation] = useState<ActiveOperation | null>(null);
  const [operationFeedback, setOperationFeedback] = useState<OperationFeedback | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const directoryGeneration = useRef(0);
  const knownTotal = useRef(0);
  const operationToken = useRef<symbol | null>(null);
  const readWindow = useCallback(async (offset: number, limit: number) => {
    if (!listing) throw new Error('请重新打开目录');
    if (!listing.revision || (offset === 0 && limit <= listing.initialSize)) {
      return { items: listing.entries.slice(offset, offset + limit),
        total: knownTotal.current, revision: listing.revision };
    }
    const result = await invoke<DirectoryListing>('remote_ssh_read_dir', {
      sessionId, path: listing.path, window: { offset, limit, revision: listing.revision },
    });
    if (result.revision !== listing.revision || result.path !== listing.path || result.total === undefined) {
      throw new Error('目录版本已变化，请刷新目录');
    }
    if (listing.generation === directoryGeneration.current) knownTotal.current = result.total;
    return { items: result.entries, total: result.total, revision: result.revision };
  }, [listing, sessionId]);
  const page = useWindowPages({
    enabled: Boolean(listing) && !directoryBusy && !directoryError,
    read: readWindow, initialSize: listing?.initialSize,
  });
  const height = fileRowHeight(compactFiles);
  const { show } = page;
  const reportRows = useCallback(() => {
    if (!viewport.current || !visible) return;
    const { scrollTop, clientHeight } = viewport.current;
    if (!clientHeight) return;
    const first = Math.floor(scrollTop / height);
    show(first, first + Math.ceil(clientHeight / height) - 1);
  }, [show, height, visible]);
  useLayoutEffect(() => {
    const view = viewport.current;
    if (view) view.scrollTop = 0;
  }, [listing]);
  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view || !visible) return;
    const resize = new ResizeObserver(reportRows);
    resize.observe(view);
    reportRows();
    return () => resize.disconnect();
  }, [reportRows, visible]);
  const rows = useMemo(() => directoryRows(page.items, page.total), [page.items, page.total]);
  const listBusy = directoryBusy || activeOperation !== null || deleteTarget !== null;
  const entriesDisabled = listBusy || Boolean(directoryError || page.error || page.loading);
  const deleting = activeOperation?.kind === 'delete';
  const download = activeOperation?.kind === 'download' ? activeOperation : null;
  const downloadInPreview = download !== null && download.path === preview?.path;
  const feedbackInPreview = preview !== null && operationFeedback?.downloadPath === preview.path;
  const feedback = operationFeedback && <Alert className="remote-ops-alert" type={operationFeedback.type}
    showIcon title={operationFeedback.title} />;

  if (!visible && preview) setPreview(null);

  const readDirectory = useCallback(async (path: string | null) => {
    const generation = ++directoryGeneration.current;
    setDirectoryBusy(true);
    setDirectoryError('');
    setPreview(null);
    try {
      const rowHeight = fileRowHeight((filesRegion.current?.clientWidth ?? 0) < 640);
      const initialSize = Math.max(1, Math.min(128, Math.ceil((viewport.current?.clientHeight || 480) / rowHeight)));
      const result = await invoke<DirectoryListing>('remote_ssh_read_dir', {
        sessionId, path, window: { offset: 0, limit: initialSize, revision: null },
      });
      if (generation !== directoryGeneration.current) return;
      knownTotal.current = result.total ?? result.entries.length;
      setListing({ ...result, generation, initialSize });
      setPathInput(result.path);
    } catch (error) {
      if (generation === directoryGeneration.current) setDirectoryError(`读取目录失败：${sshUiError(error)}`);
    } finally {
      if (generation === directoryGeneration.current) setDirectoryBusy(false);
    }
  }, [sessionId]);

  useLayoutEffect(() => {
    if (!visible || listing || directoryBusy || directoryError) return;
    const generation = directoryGeneration.current;
    let current = true;
    queueMicrotask(() => {
      if (current && generation === directoryGeneration.current) void readDirectory(null);
    });
    return () => { current = false; };
  }, [directoryBusy, directoryError, listing, readDirectory, visible]);

  useLayoutEffect(() => {
    return () => {
      directoryGeneration.current += 1;
      operationToken.current = null;
      onTransferChange(sessionId, false);
    };
  }, [onTransferChange, sessionId]);

  function startOperation(operation: ActiveOperation) {
    if (operationToken.current || directoryBusy) return null;
    const token = Symbol();
    operationToken.current = token;
    setActiveOperation(operation);
    setOperationFeedback(null);
    return token;
  }

  function endOperation(token: symbol) {
    if (operationToken.current !== token) return;
    operationToken.current = null;
    setActiveOperation(null);
  }

  async function downloadEntry(path: string, entry: DirectoryEntry) {
    const transfer: ActiveDownload = { kind: 'download', path, name: entry.name, directory: entry.kind === 'directory', progress: null };
    const token = startOperation(transfer);
    if (!token) return;
    onTransferChange(sessionId, true);
    try {
      const progress = new Channel<DownloadProgress>(value => {
        if (operationToken.current === token) setActiveOperation({ ...transfer, progress: value });
      });
      await invoke('remote_ssh_download', { sessionId, path, progress });
    } catch (error) {
      if (operationToken.current === token) {
        setOperationFeedback({ type: 'error', title: `下载失败：${sshUiError(error)}`, downloadPath: path });
      }
    } finally {
      if (operationToken.current === token) onTransferChange(sessionId, false);
      endOperation(token);
    }
  }

  async function upload(directory: string, selectDirectory: boolean) {
    const token = startOperation({ kind: 'upload' });
    if (!token) return;
    let requested = false;
    try {
      const selected = selectDirectory
        ? await open({ title: '选择要上传的文件夹', directory: true, multiple: false })
        : await open({ title: '选择要上传的文件', directory: false, multiple: true });
      if (!selected || operationToken.current !== token) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      if (!paths.length) return;

      requested = true;
      onTransferChange(sessionId, true);
      const count = await invoke<number>('remote_ssh_upload', { sessionId, directory, paths });
      if (operationToken.current === token) setOperationFeedback({ type: 'success', title: `已上传 ${count} 项` });
    } catch (error) {
      if (operationToken.current === token) {
        const action = requested ? '上传失败' : '选择本地上传项失败';
        setOperationFeedback({ type: 'error', title: `${action}：${sshUiError(error)}` });
      }
    } finally {
      if (requested && operationToken.current === token) {
        onTransferChange(sessionId, false);
        await readDirectory(directory);
      }
      endOperation(token);
    }
  }

  async function deleteEntry(target: DeleteTarget) {
    const token = startOperation({ kind: 'delete' });
    if (!token) return;
    try {
      await invoke('remote_ssh_delete', { sessionId, path: target.path, kind: target.kind });
      if (operationToken.current === token) setOperationFeedback({ type: 'success', title: '已删除' });
    } catch (error) {
      if (operationToken.current === token) setOperationFeedback({ type: 'error', title: `删除失败：${sshUiError(error)}` });
    } finally {
      if (operationToken.current === token) {
        setDeleteTarget(null);
        await readDirectory(parentPath(target.path));
      }
      endOperation(token);
    }
  }

  function openDirectory(path: string | null) {
    if (!operationToken.current && !deleteTarget) void readDirectory(path);
  }

  return <section ref={filesRegion} className="dsp-action-region remote-ops-files" aria-label="远程文件浏览">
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
      <ResponsiveActions label="上传" size="middle" breakpoint={760}>
        <Button icon={<UploadOutlined />} disabled={!listing || entriesDisabled}
          onClick={() => { if (listing) void upload(listing.path, false); }}>上传文件</Button>
        <Button icon={<UploadOutlined />} disabled={!listing || entriesDisabled}
          onClick={() => { if (listing) void upload(listing.path, true); }}>上传文件夹</Button>
      </ResponsiveActions>
    </form>
    {listing && <Typography.Text className="remote-ops-current-path" type="secondary">当前目录 {listing.path}</Typography.Text>}
    {download && !downloadInPreview && <DownloadStatus transfer={download} />}
    {activeOperation?.kind === 'upload' && <Typography.Text className="remote-ops-current-path" type="secondary" role="status">
      正在处理上传，请稍候
    </Typography.Text>}
    {!feedbackInPreview && feedback}
    {directoryError && <Alert className="remote-ops-alert" type="error" showIcon title={directoryError} />}
    {page.error && <Alert className="remote-ops-alert" type="error" showIcon title={`读取目录失败：${sshUiError(page.error)}，请刷新目录`} />}
    <div ref={viewport} className="remote-ops-directory-window" onScroll={reportRows}>
    <Table<DirectoryRow> key={listing?.generation ?? 0} className="remote-ops-list" size="small"
      rowKey={entry => (entry.gap ? 'gap-' : 'entry-') + entry.index} loading={directoryBusy || page.loading} tableLayout="fixed"
      dataSource={rows} pagination={false}
      components={fileTableComponents}
      onRow={(entry): RemoteFileRowProps => {
        if (entry.gap) return { spacerHeight: entry.gap * height, spacerColumns: compactFiles ? 2 : 4 };
        const style = { height };
        if (!listing || (entry.kind !== 'directory' && entry.kind !== 'file')) return { style };
        const path = joinPath(listing.path, entry.name);
        const target: DeleteTarget = { path, kind: entry.kind };
        const current = () => !entriesDisabled && listing.generation === directoryGeneration.current && !operationToken.current;
        return { style, fileActions: {
          disabled: entriesDisabled,
          download: () => { if (current()) void downloadEntry(path, entry); },
          requestDelete: () => { if (current()) setDeleteTarget(target); },
        } };
      }}
      locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={page.ready ? '目录为空' : '暂无目录内容'} /> }}
      columns={[
        {
          title: '名称', dataIndex: 'name',
          render: (name: string, entry) => {
            const meta = compactFiles && <Typography.Text type="secondary" className="remote-ops-file-meta">
              {entryKinds[entry.kind]} · 修改时间 {entry.modified_at === null ? '—' : dateFormat.format(entry.modified_at * 1000)}
            </Typography.Text>;
            if (!listing || (entry.kind !== 'directory' && entry.kind !== 'file')) return <>{name}{meta}</>;
            const isDirectory = entry.kind === 'directory';
            const path = joinPath(listing.path, name);
            return <><Button type="link" icon={isDirectory ? <FolderOutlined /> : <FileOutlined />}
              disabled={entriesDisabled} aria-label={`${isDirectory ? '打开' : '预览'} ${name}`}
              title={`${name} · ${isDirectory ? '打开文件夹' : '预览文件'}，右键查看更多操作`}
              onClick={() => {
                if (listing.generation !== directoryGeneration.current) return;
                if (isDirectory) openDirectory(path);
                else if (!operationToken.current) setPreview({ path, entry });
              }}>{name}</Button>{meta}</>;
          },
        },
        { title: '类型', dataIndex: 'kind', hidden: compactFiles, width: 100, render: (kind: EntryKind) => entryKinds[kind] },
        { title: '大小', dataIndex: 'size', width: 120, align: 'right', render: (size: number | null) =>
          size === null ? '—' : <span title={`${size.toLocaleString('zh-CN')} B`}>{formatSize(size)}</span> },
        { title: '修改时间', dataIndex: 'modified_at', hidden: compactFiles, width: 180, render: (mtime: number | null) => mtime === null ? '—' : dateFormat.format(mtime * 1000) },
      ]} />
    </div>
    {visible && <RemoteFilePreview sessionId={sessionId}
      target={preview && { path: preview.path, name: preview.entry.name }}
      onClose={() => setPreview(null)} downloadDisabled={listBusy}
      onDownload={() => { if (preview) void downloadEntry(preview.path, preview.entry); }}
      downloadActivity={<>
        {downloadInPreview && <DownloadStatus transfer={download} />}
        {feedbackInPreview && feedback}
      </>} />}
    <Modal open={visible && deleteTarget !== null}
      title={deleteTarget?.kind === 'directory' ? '确认删除远程文件夹' : '确认删除远程文件'}
      okText="确认删除" cancelText="取消" okButtonProps={{ danger: true }}
      confirmLoading={deleting} cancelButtonProps={{ disabled: deleting, autoFocus: true }}
      closable={!deleting} keyboard={!deleting} mask={{ closable: !deleting }}
      onOk={() => { if (deleteTarget) void deleteEntry(deleteTarget); }}
      onCancel={() => { if (!operationToken.current) setDeleteTarget(null); }}>
      {deleteTarget && <>
        <Typography.Paragraph>
          {deleteTarget.kind === 'directory' ? '将删除该文件夹及其全部内容。' : '将删除该远程文件。'}删除后无法恢复。
        </Typography.Paragraph>
        <Typography.Text className="remote-ops-identity" code>{deleteTarget.path}</Typography.Text>
      </>}
    </Modal>
  </section>;
}
