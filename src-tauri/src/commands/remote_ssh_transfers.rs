use super::{close_handle, sftp_error, validate_path, FileError};
use russh_sftp::{
    client::{error::Error as SftpError, RawSftpSession},
    protocol::{FileAttributes, FileType, OpenFlags, StatusCode},
};
use serde::Serialize;
use std::{
    collections::HashSet,
    fs::Metadata,
    io,
    path::{Component, Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncWriteExt},
    task::spawn_blocking,
};

const BLOCK: usize = 32 * 1024;
const DOWNLOAD_PREFIX: &str = ".mskdsp-download-";
const UPLOAD_PREFIX: &str = ".mskdsp-upload-";
const WINDOWS_COMPONENT_LIMIT: usize = 255;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

#[derive(Clone, Default, Serialize)]
pub struct DownloadProgress {
    downloaded_bytes: u64,
    completed_files: u64,
    current_file: Option<DownloadFileProgress>,
    saving: bool,
}

#[derive(Clone, Serialize)]
struct DownloadFileProgress {
    path: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
}

struct DownloadReporter {
    channel: Channel<DownloadProgress>,
    progress: DownloadProgress,
    last_sent: Instant,
}

impl DownloadReporter {
    fn new(channel: Channel<DownloadProgress>) -> Self {
        let mut reporter = Self {
            channel,
            progress: DownloadProgress::default(),
            last_sent: Instant::now(),
        };
        reporter.send();
        reporter
    }

    fn start_file(&mut self, path: &str, total_bytes: Option<u64>) {
        self.progress.current_file = Some(DownloadFileProgress {
            path: path.to_owned(),
            downloaded_bytes: 0,
            total_bytes,
        });
        self.send_if_due();
    }

    fn record_write(&mut self, bytes: u64, file_offset: u64) {
        self.progress.downloaded_bytes += bytes;
        self.progress
            .current_file
            .as_mut()
            .expect("已开始下载当前文件")
            .downloaded_bytes = file_offset;
        self.send_if_due();
    }

    fn finish_file(&mut self) {
        self.progress.completed_files += 1;
        self.progress.current_file = None;
        self.send_if_due();
    }

    fn start_saving(&mut self) {
        self.progress.saving = true;
        self.send();
    }

    fn send_if_due(&mut self) {
        if self.last_sent.elapsed() >= PROGRESS_INTERVAL {
            self.send();
        }
    }

    fn send(&mut self) {
        let _ = self.channel.send(self.progress.clone());
        self.last_sent = Instant::now();
    }
}

pub(super) async fn download(
    sftp: &RawSftpSession,
    remote: &str,
    downloads: &Path,
    progress: Channel<DownloadProgress>,
) -> Result<PathBuf, FileError> {
    let name = remote_name(remote)?;
    validate_windows_component(name)?;
    let mut reporter = DownloadReporter::new(progress);
    let parent = remote.rsplit_once('/').expect("已校验绝对远程路径").0;
    require_remote_directory(sftp, if parent.is_empty() { "/" } else { parent }).await?;

    let downloads_root = downloads.to_owned();
    let stage = spawn_blocking(move || DownloadStage::create(&downloads_root))
        .await
        .map_err(|_| "创建本地下载暂存目录失败")??;
    let source = stage.path.join("payload");
    let copied = download_tree(sftp, remote, &source, &stage.path, &mut reporter).await;
    if copied.is_ok() {
        reporter.start_saving();
    }
    let name = name.to_owned();
    let saved = spawn_blocking(move || {
        let result = copied.and_then(|kind| publish_download(&stage, &source, &name, kind));
        stage.finish(result)
    })
    .await
    .map_err(|_| "整理本地下载结果失败")??;
    let saved_name = saved.file_name().ok_or("无法确定下载文件名称")?;
    Ok(downloads.join(saved_name))
}

#[derive(Clone, Copy)]
enum Kind {
    File,
    Directory,
}

fn remote_kind(attrs: &FileAttributes) -> Result<Kind, FileError> {
    match attrs.file_type() {
        FileType::File => Ok(Kind::File),
        FileType::Dir => Ok(Kind::Directory),
        _ => Err("仅支持普通文件和目录，无法传输链接或特殊文件".into()),
    }
}

fn local_kind(metadata: &Metadata) -> Result<Kind, FileError> {
    if !is_local_link(metadata) {
        if metadata.is_file() {
            return Ok(Kind::File);
        }
        if metadata.is_dir() {
            return Ok(Kind::Directory);
        }
    }
    Err("仅支持普通文件和目录，无法传输链接、重解析点或特殊文件".into())
}

fn is_local_link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn local_error(action: &str, error: io::Error) -> FileError {
    FileError {
        message: format!("{action}：{error}"),
        reset: false,
    }
}

fn remote_name(path: &str) -> Result<&str, FileError> {
    validate_remote_path(path)?;
    let name = path
        .rsplit('/')
        .next()
        .filter(|name| !name.is_empty())
        .ok_or("请选择要传输的文件或目录")?;
    Ok(name)
}

fn validate_remote_path(path: &str) -> Result<(), FileError> {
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

fn validate_windows_component(name: &str) -> Result<(), FileError> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let numbered_device = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|number| {
            matches!(
                number,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        });
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.encode_utf16().count() > WINDOWS_COMPONENT_LIMIT
        || name.chars().any(|ch| {
            ch <= '\u{1f}' || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
        )
        || numbered_device
    {
        return Err("文件名包含 Windows 不支持的字符、长度或保留名称".into());
    }
    Ok(())
}

async fn download_tree(
    sftp: &RawSftpSession,
    remote: &str,
    local: &Path,
    stage: &Path,
    reporter: &mut DownloadReporter,
) -> Result<Kind, FileError> {
    let attrs = sftp
        .lstat(remote)
        .await
        .map_err(|error| sftp_error("读取远程条目属性失败", error))?
        .attrs;
    let kind = remote_kind(&attrs)?;
    let parent = local.parent().ok_or("无法确定下载目录")?;
    let location = fs::canonicalize(parent)
        .await
        .map_err(|error| local_error("解析本地暂存路径失败", error))?;
    if location != parent || !location.starts_with(stage) {
        return Err("本地暂存路径超出下载目录或经过了链接".into());
    }
    match kind {
        Kind::File => download_file(sftp, remote, local, reporter).await?,
        Kind::Directory => {
            fs::create_dir(local)
                .await
                .map_err(|error| local_error("创建本地目录失败", error))?;
            let handle = sftp
                .opendir(remote)
                .await
                .map_err(|error| sftp_error("打开远程目录失败", error))?
                .handle;
            let result = async {
                loop {
                    let page = match sftp.readdir(handle.as_str()).await {
                        Ok(page) if !page.files.is_empty() => page,
                        Ok(_) => break,
                        Err(error) if has_status(&error, StatusCode::Eof) => break,
                        Err(error) => return Err(sftp_error("读取远程目录失败", error)),
                    };
                    for entry in page.files {
                        let name = entry.filename;
                        if name == "." || name == ".." {
                            continue;
                        }
                        validate_windows_component(&name)?;
                        let child = remote_child(remote, &name)?;
                        let destination = local.join(name);
                        Box::pin(download_tree(sftp, &child, &destination, stage, reporter)).await?;
                    }
                }
                Ok(())
            }
            .await;
            finish_remote_handle(sftp, handle, result).await?;
        }
    }
    Ok(kind)
}

async fn download_file(
    sftp: &RawSftpSession,
    remote: &str,
    local: &Path,
    reporter: &mut DownloadReporter,
) -> Result<(), FileError> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(local)
        .await
        .map_err(|error| local_error("创建本地文件失败", error))?;
    let handle = sftp
        .open(remote, OpenFlags::READ, FileAttributes::empty())
        .await
        .map_err(|error| sftp_error("打开远程文件失败", error))?
        .handle;
    let result = async {
        let before = sftp
            .fstat(handle.as_str())
            .await
            .map_err(|error| sftp_error("核对远程文件属性失败", error))?
            .attrs;
        if before.file_type() != FileType::File {
            return Err("只能下载普通文件".into());
        }
        reporter.start_file(remote, before.size);
        let mut offset = 0_u64;
        loop {
            match sftp.read(handle.as_str(), offset, BLOCK as u32).await {
                Ok(response) if response.data.is_empty() => break,
                Ok(response) if response.data.len() <= BLOCK => {
                    let next = offset
                        .checked_add(response.data.len() as u64)
                        .ok_or("远程文件过大")?;
                    if before.size.is_some_and(|size| next > size) {
                        return Err("远程文件在下载期间发生变化，请重试".into());
                    }
                    file.write_all(&response.data)
                        .await
                        .map_err(|error| local_error("写入本地文件失败", error))?;
                    reporter.record_write(next - offset, next);
                    offset = next;
                }
                Ok(_) => return Err("远程返回的数据超过请求长度".into()),
                Err(error) if has_status(&error, StatusCode::Eof) => break,
                Err(error) => return Err(sftp_error("读取远程文件失败", error)),
            }
        }
        let after = sftp
            .fstat(handle.as_str())
            .await
            .map_err(|error| sftp_error("核对远程文件属性失败", error))?
            .attrs;
        if before.size.is_some_and(|size| size != offset)
            || before.size != after.size
            || before.mtime != after.mtime
        {
            return Err("远程文件在下载期间发生变化，请重试".into());
        }
        file.flush()
            .await
            .map_err(|error| local_error("完成本地文件写入失败", error))?;
        Ok(())
    }
    .await;
    finish_remote_handle(sftp, handle, result).await?;
    reporter.finish_file();
    Ok(())
}

async fn finish_remote_handle<T>(
    sftp: &RawSftpSession,
    handle: String,
    result: Result<T, FileError>,
) -> Result<T, FileError> {
    let closed = close_handle(sftp, handle).await;
    match result {
        Ok(value) => closed.map(|()| value),
        Err(mut error) => {
            error.reset |= closed.is_err();
            Err(error)
        }
    }
}

fn has_status(error: &SftpError, code: StatusCode) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == code)
}

fn temporary_name(prefix: &str) -> Result<String, FileError> {
    let mut random = [0_u8; 16];
    getrandom::fill(&mut random).map_err(|_| "无法生成传输暂存目录名称")?;
    Ok(format!("{prefix}{:032x}", u128::from_be_bytes(random)))
}

struct DownloadStage {
    root: PathBuf,
    path: PathBuf,
    clean_on_drop: bool,
}

impl DownloadStage {
    fn create(downloads: &Path) -> Result<Self, FileError> {
        let attrs = match std::fs::symlink_metadata(downloads) {
            Ok(attrs) => attrs,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                std::fs::create_dir_all(downloads)
                    .map_err(|error| local_error("创建系统下载目录失败", error))?;
                std::fs::symlink_metadata(downloads)
                    .map_err(|error| local_error("读取系统下载目录失败", error))?
            }
            Err(error) => return Err(local_error("读取系统下载目录失败", error)),
        };
        if !matches!(local_kind(&attrs)?, Kind::Directory) {
            return Err("系统下载目录不可用".into());
        }
        let root = std::fs::canonicalize(downloads)
            .map_err(|error| local_error("解析系统下载目录失败", error))?;
        let path = loop {
            let path = root.join(temporary_name(DOWNLOAD_PREFIX)?);
            match std::fs::create_dir(&path) {
                Ok(()) => break path,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(local_error("创建本地下载暂存目录失败", error)),
            }
        };
        Ok(Self {
            root,
            path,
            clean_on_drop: true,
        })
    }

    fn finish(mut self, result: Result<PathBuf, FileError>) -> Result<PathBuf, FileError> {
        let cleaned = remove_download_stage(&self.root, &self.path);
        self.clean_on_drop = false;
        if cleaned.is_ok() {
            return result;
        }
        let warning = format!("未能清理本地暂存目录「{}」", self.path.display());
        match result {
            Ok(path) => Err(FileError {
                message: format!("下载已保存至「{}」，{warning}", path.display()),
                reset: false,
            }),
            Err(mut error) => {
                error.message = format!("{}。{warning}", error.message);
                Err(error)
            }
        }
    }
}

impl Drop for DownloadStage {
    fn drop(&mut self) {
        if self.clean_on_drop {
            let root = self.root.clone();
            let path = self.path.clone();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn_blocking(move || {
                    let _ = remove_download_stage(&root, &path);
                });
            } else {
                let _ = remove_download_stage(&root, &path);
            }
        }
    }
}

fn remove_download_stage(root: &Path, path: &Path) -> io::Result<()> {
    let attrs = match std::fs::symlink_metadata(path) {
        Ok(attrs) => attrs,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if !attrs.is_dir()
        || is_local_link(&attrs)
        || path.parent() != Some(root)
        || !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(DOWNLOAD_PREFIX))
        || std::fs::canonicalize(path)? != path
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "本地暂存目录位置已变化",
        ));
    }
    std::fs::remove_dir_all(path)
}

fn publish_download(
    stage: &DownloadStage,
    source: &Path,
    name: &str,
    kind: Kind,
) -> Result<PathBuf, FileError> {
    let actual = std::fs::canonicalize(source)
        .map_err(|error| local_error("解析本地下载文件失败", error))?;
    if actual != source || actual.parent() != Some(stage.path.as_path()) {
        return Err("本地暂存路径在下载期间发生变化".into());
    }
    let attrs = std::fs::symlink_metadata(source)
        .map_err(|error| local_error("读取本地下载文件属性失败", error))?;
    if !matches!(
        (kind, local_kind(&attrs)?),
        (Kind::File, Kind::File) | (Kind::Directory, Kind::Directory)
    ) {
        return Err("本地暂存文件类型在下载期间发生变化".into());
    }
    for number in 0..=u32::MAX {
        let target = stage.root.join(download_name(name, kind, number));
        match publish_without_overwrite(source, &target, kind) {
            Ok(()) => return Ok(target),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(local_error("保存到系统下载目录失败", error)),
        }
    }
    Err("系统下载目录没有可用的同类文件名".into())
}

fn download_name(name: &str, kind: Kind, number: u32) -> String {
    if number == 0 {
        return name.to_owned();
    }
    let suffix = format!(" ({number})");
    let (stem, extension) = match kind {
        Kind::File => name
            .rfind('.')
            .filter(|index| *index != 0)
            .map(|index| name.split_at(index)),
        Kind::Directory => None,
    }
    .filter(|(_, extension)| {
        extension.encode_utf16().count() + suffix.len() < WINDOWS_COMPONENT_LIMIT
    })
    .unwrap_or((name, ""));
    let mut spare = WINDOWS_COMPONENT_LIMIT - extension.encode_utf16().count() - suffix.len();
    let mut result: String = stem
        .chars()
        .take_while(|ch| {
            if let Some(remaining) = spare.checked_sub(ch.len_utf16()) {
                spare = remaining;
                true
            } else {
                false
            }
        })
        .collect();
    result.push_str(&suffix);
    result.push_str(extension);
    result
}

#[cfg(windows)]
fn publish_without_overwrite(source: &Path, target: &Path, _kind: Kind) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};

    let source: Vec<_> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let destination: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    // Both buffers are NUL-terminated and remain alive for the call.
    if unsafe {
        MoveFileExW(
            source.as_ptr(),
            destination.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    } != 0
    {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if std::fs::symlink_metadata(target).is_ok() {
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, error));
    }
    Err(error)
}

#[cfg(not(windows))]
fn publish_without_overwrite(source: &Path, target: &Path, kind: Kind) -> io::Result<()> {
    if matches!(kind, Kind::File) {
        return std::fs::hard_link(source, target);
    }
    std::fs::create_dir(target)?;
    let mut created = vec![(target.to_owned(), Kind::Directory)];
    if let Err(error) = publish_local_children(source, target, &mut created) {
        for (path, kind) in created.into_iter().rev() {
            let _ = match kind {
                Kind::Directory => std::fs::remove_dir(path),
                Kind::File => std::fs::remove_file(path),
            };
        }
        return Err(io::Error::other(error));
    }
    Ok(())
}

#[cfg(not(windows))]
fn publish_local_children(
    source: &Path,
    target: &Path,
    created: &mut Vec<(PathBuf, Kind)>,
) -> io::Result<()> {
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let source = entry.path();
        let target = target.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            std::fs::create_dir(&target)?;
            created.push((target.clone(), Kind::Directory));
            publish_local_children(&source, &target, created)?;
        } else if file_type.is_file() {
            std::fs::hard_link(source, &target)?;
            created.push((target, Kind::File));
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "本地暂存目录包含链接或特殊条目",
            ));
        }
    }
    Ok(())
}

pub(super) async fn upload(
    sftp: &RawSftpSession,
    directory: &str,
    sources: &[PathBuf],
) -> Result<usize, FileError> {
    require_remote_directory(sftp, directory).await?;
    if sources.is_empty() {
        return Err("请选择要上传的文件或目录".into());
    }
    let mut names = HashSet::new();
    let mut destinations = Vec::with_capacity(sources.len());
    for source in sources {
        let name = require_local_source(source).await?;
        let target = remote_child(directory, name)?;
        if !names.insert(name) {
            return Err(FileError {
                message: format!("所选条目有同名项「{name}」"),
                reset: false,
            });
        }
        require_absent(sftp, &target).await?;
        destinations.push((source, name, target));
    }

    let mut stage = UploadStage::create(sftp, directory).await?;
    let mut published = 0;
    let result: Result<(), FileError> = async {
        let mut staged = Vec::with_capacity(destinations.len());
        for (source, name, target) in destinations {
            let temporary = remote_child(&stage.path, name)?;
            upload_tree(sftp, source, &temporary, &mut stage.paths).await?;
            staged.push((temporary, target));
        }
        require_remote_directory(sftp, directory).await?;
        for (temporary, target) in staged {
            require_absent(sftp, &target).await?;
            // SFTP v3 base rename rejects existing destinations. Do not use posix-rename.
            if let Err(error) = sftp.rename(temporary.as_str(), target.as_str()).await {
                let mut error = sftp_error("保存上传条目失败", error);
                if error.reset {
                    error.message =
                        format!("{}。未能确认远程目标「{target}」是否已保存", error.message);
                } else if sftp.lstat(target.as_str()).await.is_ok() {
                    error.message = format!("远程目录已存在同名条目「{target}」");
                }
                return Err(error);
            }
            published += 1;
            stage.paths.retain(|(path, _)| {
                path != &temporary
                    && !path
                        .strip_prefix(&temporary)
                        .is_some_and(|remaining| remaining.starts_with('/'))
            });
        }
        Ok(())
    }
    .await;

    let cleaned = stage.cleanup(sftp, directory).await;
    match (result, cleaned) {
        (Ok(()), Ok(())) => Ok(published),
        (Ok(()), Err(error)) => Err(FileError {
            message: format!("已上传 {published} 个条目。{}", stage.cleanup_warning()),
            reset: error.reset,
        }),
        (Err(mut error), cleaned) => {
            if published != 0 {
                error.message =
                    format!("已上传 {published} 个条目，后续传输失败。{}", error.message);
            }
            if let Err(cleanup) = cleaned {
                error.message = format!("{}。{}", error.message, stage.cleanup_warning());
                error.reset |= cleanup.reset;
            }
            Err(error)
        }
    }
}

async fn require_absent(sftp: &RawSftpSession, path: &str) -> Result<(), FileError> {
    match sftp.lstat(path).await {
        Ok(_) => Err(FileError {
            message: format!("远程目录已存在同名条目「{path}」"),
            reset: false,
        }),
        Err(error) if has_status(&error, StatusCode::NoSuchFile) => Ok(()),
        Err(error) => Err(sftp_error("检查远程同名条目失败", error)),
    }
}

struct UploadStage {
    path: String,
    paths: Vec<(String, Kind)>,
}

impl UploadStage {
    async fn create(sftp: &RawSftpSession, directory: &str) -> Result<Self, FileError> {
        let attrs = FileAttributes {
            permissions: Some(0o700),
            ..FileAttributes::empty()
        };
        let path = remote_child(directory, &temporary_name(UPLOAD_PREFIX)?)?;
        sftp.mkdir(path.as_str(), attrs).await.map_err(|error| {
            let mut error = sftp_error("创建远程上传暂存目录失败", error);
            if error.reset {
                error.message = format!("{}。请检查设备是否保留暂存目录「{path}」", error.message);
            }
            error
        })?;
        Ok(Self {
            path,
            paths: Vec::new(),
        })
    }

    async fn cleanup(&self, sftp: &RawSftpSession, directory: &str) -> Result<(), FileError> {
        require_remote_directory(sftp, directory).await?;
        match sftp.lstat(self.path.as_str()).await {
            Ok(response) if response.attrs.file_type() == FileType::Dir => {}
            Ok(_) => return Err("远程暂存目录的条目类型已变化".into()),
            Err(error) if has_status(&error, StatusCode::NoSuchFile) => return Ok(()),
            Err(error) => return Err(sftp_error("核对远程暂存目录失败", error)),
        }
        let mut failed = None;
        for (path, kind) in self.paths.iter().rev() {
            let removed = match kind {
                Kind::File => sftp.remove(path.as_str()).await,
                Kind::Directory => sftp.rmdir(path.as_str()).await,
            };
            if let Err(error) = removed {
                if has_status(&error, StatusCode::NoSuchFile) {
                    continue;
                }
                let error = sftp_error("清理远程上传暂存条目失败", error);
                if error.reset {
                    return Err(error);
                }
                failed = Some(error);
            }
        }
        match sftp.rmdir(self.path.as_str()).await {
            Ok(_) => Ok(()),
            Err(error) if has_status(&error, StatusCode::NoSuchFile) => Ok(()),
            Err(error) => {
                let last = sftp_error("清理远程上传暂存目录失败", error);
                if last.reset {
                    Err(last)
                } else {
                    Err(failed.unwrap_or(last))
                }
            }
        }
    }

    fn cleanup_warning(&self) -> String {
        format!("未能确认已清理设备上的暂存目录「{}」", self.path)
    }
}

async fn require_local_source(source: &Path) -> Result<&str, FileError> {
    if !source.is_absolute()
        || source
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir))
    {
        return Err("上传源必须是有效的本地绝对路径".into());
    }
    #[cfg(windows)]
    if matches!(source.components().next(), Some(Component::Prefix(prefix))
        if matches!(prefix.kind(), std::path::Prefix::DeviceNS(_) | std::path::Prefix::Verbatim(_)))
    {
        return Err("无法从 Windows 设备命名空间上传".into());
    }
    let name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("无法读取选中条目的名称")?;
    validate_windows_component(name)?;
    let mut ancestors = source.ancestors().collect::<Vec<_>>();
    ancestors.reverse();
    for ancestor in ancestors {
        let metadata = fs::symlink_metadata(ancestor)
            .await
            .map_err(|error| local_error("读取上传源路径失败", error))?;
        let kind = local_kind(&metadata)?;
        if ancestor != source && !matches!(kind, Kind::Directory) {
            return Err("上传源路径包含非目录条目".into());
        }
    }
    Ok(name)
}

async fn upload_tree(
    sftp: &RawSftpSession,
    local: &Path,
    remote: &str,
    created: &mut Vec<(String, Kind)>,
) -> Result<(), FileError> {
    let attrs = fs::symlink_metadata(local)
        .await
        .map_err(|error| local_error("读取上传源属性失败", error))?;
    match local_kind(&attrs)? {
        Kind::File => upload_file(sftp, local, remote, created).await?,
        Kind::Directory => {
            let mut entries = fs::read_dir(local)
                .await
                .map_err(|error| local_error("读取本地目录失败", error))?;
            sftp.mkdir(remote, FileAttributes::empty())
                .await
                .map_err(|error| sftp_error("创建远程目录失败", error))?;
            created.push((remote.to_owned(), Kind::Directory));
            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|error| local_error("读取本地目录条目失败", error))?
            {
                let name = entry.file_name();
                let name = name.to_str().ok_or("无法读取本地目录条目的名称")?;
                validate_windows_component(name)?;
                let target = remote_child(remote, name)?;
                let source = entry.path();
                Box::pin(upload_tree(sftp, &source, &target, created)).await?;
            }
        }
    }
    Ok(())
}

async fn upload_file(
    sftp: &RawSftpSession,
    local: &Path,
    remote: &str,
    created: &mut Vec<(String, Kind)>,
) -> Result<(), FileError> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    let mut file = options
        .open(local)
        .await
        .map_err(|error| local_error("打开本地文件失败", error))?;
    let before = file
        .metadata()
        .await
        .map_err(|error| local_error("读取本地文件属性失败", error))?;
    if !matches!(local_kind(&before)?, Kind::File) {
        return Err("只能上传普通文件".into());
    }
    let handle = sftp
        .open(
            remote,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            FileAttributes::empty(),
        )
        .await
        .map_err(|error| sftp_error("创建远程文件失败", error))?
        .handle;
    created.push((remote.to_owned(), Kind::File));
    let result = async {
        let mut block = vec![0; BLOCK];
        let mut offset = 0_u64;
        loop {
            let count = file
                .read(&mut block)
                .await
                .map_err(|error| local_error("读取本地文件失败", error))?;
            if count == 0 {
                break;
            }
            let next = offset.checked_add(count as u64).ok_or("本地文件过大")?;
            if next > before.len() {
                return Err("本地文件在上传期间发生变化，请重试".into());
            }
            sftp.write(handle.as_str(), offset, block[..count].to_vec())
                .await
                .map_err(|error| sftp_error("写入远程文件失败", error))?;
            offset = next;
        }
        let after = file
            .metadata()
            .await
            .map_err(|error| local_error("核对本地文件属性失败", error))?;
        if offset != before.len()
            || before.len() != after.len()
            || before.modified().ok() != after.modified().ok()
        {
            return Err("本地文件在上传期间发生变化，请重试".into());
        }
        Ok(())
    }
    .await;
    finish_remote_handle(sftp, handle, result).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transfer_paths_reject_escape_and_windows_aliases() {
        for unsafe_name in [
            "..",
            "\\abs",
            "a/b",
            "a:stream",
            "regular.",
            "CON.txt",
            "lpt¹.log",
            "COM1 .log",
        ] {
            assert!(
                validate_windows_component(unsafe_name).is_err(),
                "{unsafe_name}"
            );
        }
        for safe_name in ["运行日志.bin", ".config", "CONTEXT.txt", "device COM1"] {
            assert!(validate_windows_component(safe_name).is_ok(), "{safe_name}");
        }
        for path in ["file", "/a/../b", "/a//b", "/a/"] {
            assert!(validate_remote_path(path).is_err(), "{path}");
        }
        assert_eq!(remote_child("/", "日志").ok().unwrap(), "/日志");
    }

    #[test]
    fn numbered_download_names_preserve_extension_and_component_limit() {
        assert_eq!(download_name("a.bin", Kind::File, 1), "a (1).bin");
        assert_eq!(download_name("a.bin", Kind::Directory, 1), "a.bin (1)");
        let long = format!("{}.bin", "𠮷".repeat(125));
        let target = download_name(&long, Kind::File, 15);
        assert!(target.ends_with(" (15).bin"));
        assert!(validate_windows_component(&target).is_ok());
    }
}
