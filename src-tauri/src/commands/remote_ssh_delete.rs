use super::{
    list_entries, remote_child, require_remote_directory, sftp_error, validate_remote_path,
    FileError, ENTRY_LIMIT,
};
use russh_sftp::{client::RawSftpSession, protocol::FileType};
use serde::Deserialize;
use std::collections::HashSet;

const DELETE_DEPTH_LIMIT: usize = 64;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeleteKind {
    File,
    Directory,
}

pub(super) async fn delete(
    sftp: &RawSftpSession,
    path: &str,
    kind: DeleteKind,
) -> Result<(), FileError> {
    validate_remote_path(path)?;
    if path == "/" {
        return Err("不能删除远程根目录".into());
    }
    let kind = match kind {
        DeleteKind::File => FileType::File,
        DeleteKind::Directory => FileType::Dir,
    };

    // Build a bounded plan before changing anything. Reversing it removes children first.
    let mut pending = vec![(path.to_owned(), kind, 0)];
    let mut plan = Vec::new();
    while let Some((path, kind, depth)) = pending.pop() {
        check_entry(sftp, &path, &kind)
            .await
            .map_err(|error| entry_error(&path, error, 0))?;
        if kind == FileType::Dir {
            let entries = list_entries(sftp, &path, "目录条目过多，无法删除")
                .await
                .map_err(|error| entry_error(&path, error, 0))?;
            if plan.len() + pending.len() + entries.len() + 1 > ENTRY_LIMIT {
                return Err("目录树条目过多，无法删除".into());
            }
            if depth >= DELETE_DEPTH_LIMIT && !entries.is_empty() {
                return Err("目录树层级过深，无法删除".into());
            }
            let mut names = HashSet::with_capacity(entries.len());
            for (name, attrs) in &entries {
                let child = remote_child(&path, name)?;
                if !names.insert(name.as_str()) {
                    return Err(entry_error(&child, "设备返回了重复的目录条目".into(), 0));
                }
                let child_kind = attrs.file_type();
                if child_kind == FileType::Other {
                    return Err(entry_error(&child, "无法删除特殊或未知类型的条目".into(), 0));
                }
                pending.push((child, child_kind, depth + 1));
            }
        }
        plan.push((path, kind));
    }

    for (removed, (path, kind)) in plan.into_iter().rev().enumerate() {
        remove_entry(sftp, &path, &kind)
            .await
            .map_err(|error| entry_error(&path, error, removed))?;
    }
    Ok(())
}

async fn check_entry(sftp: &RawSftpSession, path: &str, kind: &FileType) -> Result<(), FileError> {
    let (parent, _) = path.rsplit_once('/').ok_or("远程路径无效")?;
    require_remote_directory(sftp, if parent.is_empty() { "/" } else { parent }).await?;
    let attrs = sftp
        .lstat(path)
        .await
        .map_err(|error| sftp_error("核对远程条目失败", error))?
        .attrs;
    if &attrs.file_type() != kind {
        return Err("远程条目类型已变化，请刷新目录后重试".into());
    }
    Ok(())
}

async fn remove_entry(sftp: &RawSftpSession, path: &str, kind: &FileType) -> Result<(), FileError> {
    // SFTP v3 resolves paths on each request, so recheck the target and ancestors before removal.
    check_entry(sftp, path, kind).await?;
    let result = if *kind == FileType::Dir {
        sftp.rmdir(path).await
    } else {
        // REMOVE unlinks nested symbolic links without resolving their targets.
        sftp.remove(path).await
    };
    result.map(|_| ()).map_err(|error| {
        let mut error = sftp_error("远程删除失败", error);
        if error.reset {
            error.message = format!("{}。无法确认本次删除请求是否已执行", error.message);
        }
        error
    })
}

fn entry_error(path: &str, mut error: FileError, removed: usize) -> FileError {
    error.message = format!("「{path}」{}", error.message);
    if removed > 0 {
        error.message = format!("已删除 {removed} 个条目，后续删除未完成。{}", error.message);
    }
    error
}
