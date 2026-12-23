use super::*;
use crate::remote_access::protocol::RestorePermit;
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

#[derive(Serialize)]
pub struct TargetDto {
    pub(super) key: TargetKey,
    pub(super) has_backup: bool,
    synchronized: bool,
    pub(super) last_request_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    pub(super) target: TargetKey,
    pub(super) source_device_id: String,
    pub(super) snapshot_id: String,
}

#[derive(Serialize)]
pub struct PreviewDto {
    request_id: String,
    source_sn: String,
    pub(super) target_sn: String,
    changes: Vec<String>,
    network_changed: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Confirm {
    pub(super) request_id: String,
    pub(super) confirmed: bool,
    pub(super) confirm_replacement: bool,
    pub(super) include_network: bool,
}

#[derive(Serialize)]
pub struct ResultDto {
    request_id: String,
    pub(super) state: String,
}

// 保存一次性预演的身份和公开摘要，不信任界面回传的来源、编号或目标代次。
pub(super) struct Prepared {
    target: TargetKey,
    selection: RestoreSelection,
    source_sn: String,
    target_sn: String,
    network_changed: bool,
    started: Instant,
}

pub(super) fn recall(path: &Path) -> Option<String> {
    let mut id = String::new();
    fs::File::open(path)
        .ok()?
        .take(33)
        .read_to_string(&mut id)
        .ok()?;
    valid_hex(&id, 32).then_some(id)
}

pub(super) fn remember(path: &Path, id: &str) -> Outcome<()> {
    const ERROR: &str = "无法保存恢复请求 ID，未下发恢复，请检查上位机运行目录";
    if !valid_hex(id, 32) {
        return Err(INVALID);
    }
    let directory = path.parent().ok_or(ERROR)?;
    fs::create_dir_all(directory).map_err(|_| ERROR)?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory).map_err(|_| ERROR)?;
    temporary.write_all(id.as_bytes()).map_err(|_| ERROR)?;
    temporary.as_file().sync_all().map_err(|_| ERROR)?;
    let temporary = temporary.into_temp_path();
    crate::commands::app_storage::atomic_replace(temporary.as_ref(), path).map_err(|_| ERROR)
}

pub(super) async fn inspect(state: &AppState) -> Outcome<TargetDto> {
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    let mut job = context.job().await?;
    let status = job.probe("", false).await?;
    let latest = job.head(&status.device_id).await?;
    let last_request_id = recall(&state.backups.receipt(
        &context.session.endpoint,
        &context.session.account_id,
        &status.device_id,
    ));
    context.verify()?;
    Ok(TargetDto {
        key: context.key(&status.device_id),
        has_backup: latest.is_some(),
        synchronized: synchronized(latest.as_ref(), &status)?,
        last_request_id,
    })
}

pub(super) async fn prepare(state: &AppState, request: Selection) -> Outcome<PreviewDto> {
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    context.require(&request.target)?;
    if !valid_id(&request.source_device_id)
        || request.snapshot_id.is_empty()
        || !text(&request.snapshot_id, 256)
    {
        return Err("请选择有效的来源设备和备份版本");
    }
    let _lock = state.backups.transfer.try_lock().map_err(|_| BUSY)?;
    state.backups.prepared.lock().take();
    let mut job = context.job().await?;
    let started = Instant::now();
    let status = job.probe(&request.target.device_id, true).await?;
    let selection = RestoreSelection {
        source_device_id: request.source_device_id,
        snapshot_id: request.snapshot_id,
        target_device_id: status.device_id,
        current_sha256: status.sha256,
        request_id: status.request_id.clone(),
    };
    let frames = job
        .platform
        .prepare_restore(context.session.request(selection.clone())?)
        .await
        .map_err(rpc)?
        .into_inner();
    let (header, preview) = forward(
        &context,
        frames,
        Transfer::Restore(&selection),
        |stream| async move {
            Ok(job
                .relay
                .preview_restore(stream)
                .await
                .map_err(rpc)?
                .into_inner())
        },
    )
    .await?;
    context.require(&request.target)?;
    if preview.selection.as_ref() != Some(&selection)
        || preview.source_sn != header.source_sn
        || preview.target_sn != header.target_sn
        || preview.changes.len() > 256
        || preview.changes.iter().any(|item| !text(item, 1024))
    {
        return Err(INVALID);
    }
    *state.backups.prepared.lock() = Some(Prepared {
        target: request.target,
        selection,
        source_sn: header.source_sn,
        target_sn: header.target_sn,
        network_changed: preview.network_changed,
        started,
    });
    Ok(PreviewDto {
        request_id: status.request_id,
        source_sn: preview.source_sn,
        target_sn: preview.target_sn,
        changes: preview.changes,
        network_changed: preview.network_changed,
    })
}

const EXPIRED: &str = "预演不存在或已过期，请重新预演";

impl Prepared {
    fn confirm(&self, request: &Confirm) -> Outcome<RestoreConfirmation> {
        if self.started.elapsed() >= Duration::from_secs(600)
            || request.request_id != self.selection.request_id
        {
            return Err(EXPIRED);
        }
        let replacement = self.selection.source_device_id != self.selection.target_device_id;
        if !request.confirmed || (replacement && !request.confirm_replacement) {
            return Err("请先核对来源和目标，并明确确认恢复或换机");
        }
        if request.include_network && (self.target.remote || !self.network_changed) {
            return Err("仅现场直连且网络有变化时可以选择恢复网络");
        }
        Ok(RestoreConfirmation {
            selection: Some(self.selection.clone()),
            source_sn: self.source_sn.clone(),
            target_sn: self.target_sn.clone(),
            confirmed: true,
            confirm_replacement: replacement,
            include_network: request.include_network,
        })
    }

    async fn recheck(&self, job: &mut Job<'_>) -> Outcome<BackupStatus> {
        job.context.require(&self.target)?;
        let current = job.probe(&self.target.device_id, false).await?;
        if current.sha256 != self.selection.current_sha256 {
            return Err("目标配置已变化，请重新预演");
        }
        Ok(current)
    }

    async fn authorize(&self, job: &mut Job<'_>, request: &Confirm) -> Outcome<RestorePermit> {
        let confirmation = self.confirm(request)?;
        let current = self.recheck(job).await?;
        // 确认后才留存目标当前配置。远程与现场都使用预演所选设备，绝不回退到直连地址。
        job.sync(&current).await?;
        self.recheck(job).await?;
        let request = job.context.session.request(confirmation.clone())?;
        let permit = job
            .platform
            .authorize_restore(request)
            .await
            .map_err(rpc)?
            .into_inner();
        if permit.mac.len() != 32
            || permit.confirmation.len() > 4096
            || RestoreConfirmation::decode(permit.confirmation.as_slice()).map_err(|_| INVALID)?
                != confirmation
        {
            return Err(INVALID);
        }
        self.recheck(job).await?;
        if self.started.elapsed() >= Duration::from_secs(600) {
            return Err(EXPIRED);
        }
        Ok(permit)
    }
}

fn checked_result(result: RestoreResult, key: &TargetKey, request_id: &str) -> Outcome<ResultDto> {
    if result.device_id != key.device_id
        || result.request_id != request_id
        || !matches!(
            result.state.as_str(),
            "pending" | "applied" | "rolled_back" | "failed" | "rollback_failed"
        )
    {
        return Err(INVALID);
    }
    Ok(ResultDto {
        request_id: result.request_id,
        state: result.state,
    })
}

pub(super) async fn apply(state: &AppState, request: Confirm) -> Outcome<ResultDto> {
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    let _lock = state.backups.transfer.try_lock().map_err(|_| BUSY)?;
    let prepared = {
        let mut slot = state.backups.prepared.lock();
        if slot
            .as_ref()
            .is_none_or(|item| item.selection.request_id != request.request_id)
        {
            return Err(EXPIRED);
        }
        slot.take().ok_or(EXPIRED)?
    };
    context.require(&prepared.target)?;
    prepared.confirm(&request)?;
    let mut job = timeout(RPC_BUDGET, context.job())
        .await
        .map_err(|_| TIMEOUT)??;
    let permit = timeout(TRANSFER_BUDGET, prepared.authorize(&mut job, &request))
        .await
        .map_err(|_| TIMEOUT)??;
    context.require(&prepared.target)?;
    let receipt = state.backups.receipt(
        &context.session.endpoint,
        &context.session.account_id,
        &prepared.target.device_id,
    );
    remember(&receipt, &request.request_id)?;
    context.require(&prepared.target)?;
    // 从此处起 RPC 可能已生效。保留查询句柄，不能借普通读取的自动重连逻辑重发。
    let reply = timeout(RPC_BUDGET, job.relay.apply_restore(permit)).await;
    if context.verify().is_ok() {
        match reply {
            Ok(Ok(response)) => {
                if let Ok(result) =
                    checked_result(response.into_inner(), &prepared.target, &request.request_id)
                {
                    return Ok(result);
                }
            }
            // 这些拒绝只会发生在下位机持久化请求前。断线、超时、已有任务和存储错误仍须查询。
            Ok(Err(status))
                if matches!(
                    status.code(),
                    Code::Aborted
                        | Code::FailedPrecondition
                        | Code::PermissionDenied
                        | Code::Unauthenticated
                        | Code::InvalidArgument
                        | Code::Unimplemented
                ) =>
            {
                return Err("恢复请求已被拒绝，请核对目标配置、权限和设备版本后重新预演");
            }
            _ => {}
        }
    }
    Ok(ResultDto {
        request_id: request.request_id,
        state: "uncertain".into(),
    })
}

pub(super) async fn lookup(
    state: &AppState,
    target: TargetKey,
    request_id: String,
) -> Outcome<ResultDto> {
    if !valid_hex(&request_id, 32) {
        return Err("请输入原恢复请求 ID");
    }
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    context.require(&target)?;
    let mut job = context.job().await?;
    // 允许重启后的新代次，但必须重新确认同一设备及账号当前授权。
    job.probe(&target.device_id, false).await?;
    job.head(&target.device_id).await?;
    let result = job
        .relay
        .get_restore_result(RestoreLookup {
            device_id: target.device_id.clone(),
            request_id: request_id.clone(),
        })
        .await
        .map_err(rpc)?
        .into_inner();
    context.require(&target)?;
    checked_result(result, &target, &request_id)
}
