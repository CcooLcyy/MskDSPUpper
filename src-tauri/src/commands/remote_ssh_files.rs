use super::HostVerifier;
use russh::{client::Handle, ChannelMsg};
use russh_sftp::{
    client::{error::Error as SftpError, RawSftpSession},
    protocol::{FileAttributes, FileType, OpenFlags, StatusCode},
};
use serde::Serialize;
use std::{future::Future, path::PathBuf, time::Duration};
use tauri::ipc::Channel;
use tokio::{
    sync::{mpsc, oneshot},
    time::timeout,
};

#[path = "remote_ssh_transfers.rs"]
mod transfers;
pub use transfers::DownloadProgress;
#[path = "remote_ssh_delete.rs"]
mod deletion;
pub use deletion::DeleteKind;

const PREVIEW_LIMIT: usize = 128 * 1024;
const READ_BLOCK: usize = 32 * 1024;
const PATH_LIMIT: usize = 4096;
const ENTRY_LIMIT: usize = 10_000;
const ENTRY_NAMES_LIMIT: usize = 512 * 1024;
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const OPERATION_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Serialize)]
pub struct DirectoryListing {
    path: String,
    entries: Vec<DirectoryEntry>,
}

#[derive(Serialize)]
struct DirectoryEntry {
    name: String,
    kind: EntryKind,
    size: Option<u64>,
    modified_at: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum EntryKind {
    Directory,
    File,
    Symlink,
    Other,
}

#[derive(Serialize)]
pub struct TextPreview {
    text: String,
    truncated: bool,
}

pub(super) enum FileRequest {
    ReadDir {
        path: Option<String>,
        reply: oneshot::Sender<Result<DirectoryListing, String>>,
    },
    ReadText {
        path: String,
        reply: oneshot::Sender<Result<TextPreview, String>>,
    },
    Download {
        path: String,
        downloads: PathBuf,
        progress: Channel<DownloadProgress>,
        reply: oneshot::Sender<Result<PathBuf, String>>,
    },
    Upload {
        directory: String,
        paths: Vec<PathBuf>,
        reply: oneshot::Sender<Result<usize, String>>,
    },
    Delete {
        path: String,
        kind: DeleteKind,
        reply: oneshot::Sender<Result<(), String>>,
    },
}

impl FileRequest {
    fn caller_closed(&self) -> bool {
        match self {
            Self::ReadDir { reply, .. } => reply.is_closed(),
            Self::ReadText { reply, .. } => reply.is_closed(),
            Self::Download { reply, .. } => reply.is_closed(),
            Self::Upload { reply, .. } => reply.is_closed(),
            Self::Delete { reply, .. } => reply.is_closed(),
        }
    }

    fn reject(self, error: String) {
        match self {
            Self::ReadDir { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::ReadText { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Download { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Upload { reply, .. } => {
                let _ = reply.send(Err(error));
            }
            Self::Delete { reply, .. } => {
                let _ = reply.send(Err(error));
            }
        }
    }
}

pub(super) fn validate_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > PATH_LIMIT || path.contains('\0') {
        return Err("文件路径无效".into());
    }
    Ok(())
}

pub(super) fn validate_remote_path(path: &str) -> Result<(), FileError> {
    validate_path(path).map_err(|_| "远程路径无效")?;
    if !path.starts_with('/')
        || (path != "/"
            && path[1..]
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == ".."))
    {
        return Err("需要已解析的远程绝对路径".into());
    }
    Ok(())
}

fn remote_child(directory: &str, name: &str) -> Result<String, FileError> {
    let child = format!("{}/{name}", directory.trim_end_matches('/'));
    validate_remote_path(&child)?;
    Ok(child)
}

async fn require_remote_directory(sftp: &RawSftpSession, directory: &str) -> Result<(), FileError> {
    validate_remote_path(directory)?;
    if directory == "/" {
        return Ok(());
    }
    for (end, _) in directory
        .match_indices('/')
        .skip(1)
        .chain(Some((directory.len(), "")))
    {
        let attrs = sftp
            .lstat(&directory[..end])
            .await
            .map_err(|error| sftp_error("读取远程目录属性失败", error))?
            .attrs;
        if attrs.file_type() != FileType::Dir {
            return Err("远程路径包含链接或非目录条目".into());
        }
    }
    Ok(())
}

pub(super) async fn serve(ssh: &Handle<HostVerifier>, mut requests: mpsc::Receiver<FileRequest>) {
    let mut session = None;
    while let Some(request) = requests.recv().await {
        if request.caller_closed() {
            continue;
        }
        if session.is_none() {
            match open_sftp(ssh).await {
                Ok(sftp) => session = Some(sftp),
                Err(error) => {
                    request.reject(error);
                    continue;
                }
            }
        }
        let Some(sftp) = &session else {
            continue;
        };
        let reset = match request {
            FileRequest::ReadDir { path, reply } => {
                send_result(
                    reply,
                    read_dir(sftp, path.as_deref().unwrap_or(".")),
                    Some(OPERATION_TIMEOUT),
                )
                .await
            }
            FileRequest::ReadText { path, reply } => {
                send_result(reply, read_text(sftp, &path), Some(OPERATION_TIMEOUT)).await
            }
            FileRequest::Download {
                path,
                downloads,
                progress,
                reply,
            } => {
                let download = transfers::download(ssh, sftp, &path, &downloads, progress);
                send_result(reply, download, None).await
            }
            FileRequest::Upload { directory, paths, reply } => {
                send_result(reply, transfers::upload(sftp, &directory, &paths), None).await
            }
            FileRequest::Delete { path, kind, reply } => {
                send_result(reply, deletion::delete(sftp, &path, kind), None).await
            }
        };
        if reset {
            session = None;
        }
    }
}

async fn open_sftp(ssh: &Handle<HostVerifier>) -> Result<RawSftpSession, String> {
    let mut channel = timeout(OPEN_TIMEOUT, ssh.channel_open_session())
        .await
        .map_err(|_| "打开 SFTP 通道超时")?
        .map_err(|_| "设备无法打开 SFTP 通道")?;
    let accepted = timeout(OPEN_TIMEOUT, async {
        channel.request_subsystem(true, "sftp").await.map_err(|_| "无法申请 SFTP 服务")?;
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => return Ok(()),
                Some(ChannelMsg::Failure) => return Err("设备未启用或拒绝了 SFTP 服务"),
                Some(ChannelMsg::Close | ChannelMsg::Eof) | None => return Err("设备已关闭 SFTP 通道"),
                _ => {}
            }
        }
    })
    .await
    .unwrap_or(Err("设备响应 SFTP 请求超时"));
    if let Err(error) = accepted {
        let _ = timeout(Duration::from_secs(1), channel.close()).await;
        return Err(error.into());
    }

    let session = RawSftpSession::new(channel.into_stream());
    let version = timeout(OPEN_TIMEOUT, session.init())
        .await
        .map_err(|_| "SFTP 初始化超时")?
        .map_err(|_| "SFTP 初始化失败")?;
    if version.version != 3 {
        return Err("设备返回不支持的 SFTP 版本".into());
    }
    Ok(session)
}

pub(super) struct FileError {
    pub(super) message: String,
    reset: bool,
}

impl From<&str> for FileError {
    fn from(message: &str) -> Self {
        Self { message: message.into(), reset: false }
    }
}

fn sftp_error(action: &str, error: SftpError) -> FileError {
    let (detail, reset) = match error {
        SftpError::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => ("路径不存在", false),
            StatusCode::PermissionDenied => ("SSH 账号没有访问权限", false),
            StatusCode::NoConnection | StatusCode::ConnectionLost => ("SFTP 通道已断开", true),
            _ => ("设备拒绝了请求", false),
        },
        SftpError::Timeout => ("设备响应超时", true),
        _ => ("SFTP 通信失败", true),
    };
    FileError { message: format!("{action}：{detail}"), reset }
}

async fn send_result<T>(
    mut reply: oneshot::Sender<Result<T, String>>,
    operation: impl Future<Output = Result<T, FileError>>,
    limit: Option<Duration>,
) -> bool {
    let result = match limit {
        Some(limit) => tokio::select! {
            _ = reply.closed() => return true,
            result = timeout(limit, operation) => result.unwrap_or_else(|_| {
                Err(FileError { message: "SFTP 操作超时".into(), reset: true })
            }),
        },
        // 逐次等待 SFTP 请求，避免按整项耗时截断传输或删除。
        None => operation.await,
    };
    let reset = result.as_ref().is_err_and(|error| error.reset);
    let _ = reply.send(result.map_err(|error| error.message));
    reset
}

async fn read_dir(sftp: &RawSftpSession, requested: &str) -> Result<DirectoryListing, FileError> {
    let canonical = sftp.realpath(requested).await.map_err(|error| sftp_error("解析目录失败", error))?;
    let path = canonical.files.into_iter().next().ok_or("设备未返回目录路径")?.filename;
    if validate_path(&path).is_err() {
        return Err("设备返回了无效的目录路径".into());
    }
    let entries = list_entries(sftp, &path, "目录过大，请直接输入要浏览的子目录路径")
        .await?
        .into_iter()
        .map(|(name, attrs)| {
            let kind = match attrs.file_type() {
                FileType::Dir => EntryKind::Directory,
                FileType::File => EntryKind::File,
                FileType::Symlink => EntryKind::Symlink,
                FileType::Other => EntryKind::Other,
            };
            DirectoryEntry { name, kind, size: attrs.size, modified_at: attrs.mtime }
        })
        .collect();
    Ok(DirectoryListing { path, entries })
}

async fn list_entries(
    sftp: &RawSftpSession,
    path: &str,
    limit_error: &str,
) -> Result<Vec<(String, FileAttributes)>, FileError> {
    let handle = sftp.opendir(path).await.map_err(|error| sftp_error("打开目录失败", error))?.handle;
    let entries = async {
        let mut entries = Vec::new();
        let mut name_bytes = 0;
        // Allow single-entry replies, including "." and "..", but bound repeated dot-only replies.
        for _ in 0..=ENTRY_LIMIT + 2 {
            let response = match sftp.readdir(handle.as_str()).await {
                Ok(response) if !response.files.is_empty() => response,
                Ok(_) => return Ok(entries),
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    return Ok(entries);
                }
                Err(error) => return Err(sftp_error("读取目录失败", error)),
            };
            for entry in response.files {
                let name = entry.filename;
                if name == "." || name == ".." {
                    continue;
                }
                if validate_path(&name).is_err() || name.contains('/') {
                    return Err("设备返回了无效的目录条目".into());
                }
                name_bytes += name.len();
                if entries.len() >= ENTRY_LIMIT || name_bytes > ENTRY_NAMES_LIMIT {
                    return Err(limit_error.into());
                }
                entries.push((name, entry.attrs));
            }
        }
        Err(limit_error.into())
    }
    .await;
    close_handle(sftp, handle).await?;
    entries
}

async fn read_text(sftp: &RawSftpSession, path: &str) -> Result<TextPreview, FileError> {
    let file = sftp.lstat(path).await.map_err(|error| sftp_error("读取文件属性失败", error))?;
    if !file.attrs.file_type().is_file() {
        return Err("只有普通文件支持文本预览".into());
    }
    let handle = sftp.open(path, OpenFlags::READ, FileAttributes::empty())
        .await
        .map_err(|error| sftp_error("打开文件失败", error))?
        .handle;
    let result = async {
        let file = sftp.fstat(handle.as_str()).await.map_err(|error| sftp_error("读取文件属性失败", error))?;
        if !file.attrs.file_type().is_file() {
            return Err("只有普通文件支持文本预览".into());
        }
        let mut bytes = Vec::new();
        while bytes.len() <= PREVIEW_LIMIT {
            let length = (PREVIEW_LIMIT + 1 - bytes.len()).min(READ_BLOCK);
            match sftp.read(handle.as_str(), bytes.len() as u64, length as u32).await {
                Ok(response) if response.data.is_empty() => break,
                Ok(response) if response.data.len() <= length => bytes.extend(response.data),
                Ok(_) => return Err("设备返回的文件数据超出请求长度".into()),
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => break,
                Err(error) => return Err(sftp_error("读取文件失败", error)),
            }
        }
        decode_preview(bytes)
    }
    .await;
    close_handle(sftp, handle).await?;
    result
}

async fn close_handle(sftp: &RawSftpSession, handle: String) -> Result<(), FileError> {
    sftp.close(handle).await.map_err(|error| FileError {
        reset: true,
        ..sftp_error("关闭 SFTP 文件句柄失败", error)
    })?;
    Ok(())
}

fn decode_preview(mut bytes: Vec<u8>) -> Result<TextPreview, FileError> {
    let truncated = bytes.len() > PREVIEW_LIMIT;
    bytes.truncate(PREVIEW_LIMIT);
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) if truncated && error.utf8_error().error_len().is_none() => {
            let boundary = error.utf8_error().valid_up_to();
            let mut bytes = error.into_bytes();
            bytes.truncate(boundary);
            String::from_utf8(bytes).map_err(|_| "无法预览非 UTF-8 文本文件")?
        }
        Err(_) => return Err("无法预览非 UTF-8 文本文件".into()),
    };
    validate_preview_text(&text)?;
    Ok(TextPreview { text, truncated })
}

pub(super) fn validate_preview_text(text: &str) -> Result<(), &'static str> {
    if text.chars().any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t')) {
        return Err("无法预览二进制文件");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_preview_rejects_binary_and_preserves_utf8_boundaries() {
        assert!(decode_preview(vec![0, 1, 2]).is_err());
        assert!(decode_preview(vec![0xff]).is_err());
        let text = "日志\n".as_bytes().to_vec();
        let preview = decode_preview(text).ok().unwrap();
        assert_eq!(preview.text, "日志\n");
        assert!(!preview.truncated);

        let mut bytes = vec![b'a'; PREVIEW_LIMIT - 1];
        bytes.extend("é".as_bytes());
        let preview = decode_preview(bytes).ok().unwrap();
        assert!(preview.truncated);
        assert_eq!(preview.text.len(), PREVIEW_LIMIT - 1);
    }
}
