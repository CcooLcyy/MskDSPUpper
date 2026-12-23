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
    pub(super) last_backup_at_ms: Option<i64>,
    pub(super) last_via: Option<String>,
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

// 只在确定未写入时撤销本次占位。保留上一条可能仍待查询的记录，避免覆盖其他会话。
fn undo_receipt(path: &Path, id: &str, previous: Option<&str>) {
    if previous == Some(id) || recall(path).as_deref() != Some(id) {
        return;
    }
    let restored = match previous {
        Some(old) => remember(path, old).is_ok(),
        None => fs::remove_file(path).is_ok(),
    };
    if !restored {
        tracing::warn!("恢复请求未下发或被拒绝，上位机未能还原此前的查询记录");
    }
}

pub(super) async fn inspect(state: &AppState) -> Outcome<TargetDto> {
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    let _lock = state.backups.foreground(&context).await?;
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
        last_backup_at_ms: latest.as_ref().map(|record| record.created_at_ms),
        last_via: latest.map(|record| record.via),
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
    let _lock = state.backups.foreground(&context).await?;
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
        .map_err(|err| Step::Prepare.error(err))?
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
                .map_err(|err| Step::Preview.error(err))?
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
    tracing::info!(
        request = %&status.request_id[..8],
        remote = request.target.remote,
        bytes = header.byte_count,
        changes = preview.changes.len(),
        "下位机已完成恢复预演，等待人工确认"
    );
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
            .map_err(|err| Step::Authorize.error(err))?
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
    let _lock = state.backups.foreground(&context).await?;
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
    // 预演生成的请求 ID 已严格检查为 32 位十六进制，只记录前缀以关联下位机日志。
    let prefix = &prepared.selection.request_id[..8];
    let permit = timeout(TRANSFER_BUDGET, prepared.authorize(&mut job, &request))
        .await
        .unwrap_or(Err("恢复前备份或平台授权超时，未下发恢复，请重新预演"))
        .inspect_err(|reason| {
            tracing::warn!(request = %prefix, reason = %reason, "恢复前检查未通过，未下发恢复");
        })?;
    context.require(&prepared.target)?;
    let receipt = state.backups.receipt(
        &context.session.endpoint,
        &context.session.account_id,
        &prepared.target.device_id,
    );
    let previous = recall(&receipt);
    remember(&receipt, &request.request_id)?;
    if let Err(reason) = context.require(&prepared.target) {
        undo_receipt(&receipt, &request.request_id, previous.as_deref());
        return Err(reason);
    }
    // 从此处起 RPC 可能已生效。保留查询句柄，不能借普通读取的自动重连逻辑重发。
    tracing::info!(request = %prefix, "目标配置已备份且平台已授权，开始向下位机提交恢复");
    let reply = timeout(RPC_BUDGET, job.relay.apply_restore(permit)).await;
    if context.verify().is_ok() {
        match reply {
            Ok(Ok(response)) => {
                if let Ok(result) =
                    checked_result(response.into_inner(), &prepared.target, &request.request_id)
                {
                    tracing::info!(request = %prefix, state = %result.state, "已收到下位机恢复回执");
                    return Ok(result);
                }
                tracing::warn!(request = %prefix, "下位机恢复回执与原请求不符");
            }
            Ok(Err(status)) if busy_before_write(&status) => {
                undo_receipt(&receipt, &request.request_id, previous.as_deref());
                tracing::warn!(request = %prefix, "下位机忙，本次恢复未受理");
                return Ok(ResultDto {
                    request_id: request.request_id,
                    state: "not_accepted".into(),
                });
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
                undo_receipt(&receipt, &request.request_id, previous.as_deref());
                tracing::warn!(request = %prefix, code = ?status.code(), "下位机明确拒绝恢复");
                return Err("恢复请求已被拒绝，请核对目标配置、权限和设备版本后重新预演");
            }
            Ok(Err(status)) => {
                tracing::warn!(request = %prefix, code = ?status.code(), "恢复回执未确认，保留查询记录");
            }
            Err(_) => tracing::warn!(request = %prefix, "恢复回执超时，保留查询记录"),
        }
    } else {
        tracing::warn!(request = %prefix, "提交恢复后连接已变化，保留查询记录");
    }
    Ok(ResultDto {
        request_id: request.request_id,
        state: "uncertain".into(),
    })
}

pub(super) async fn lookup(
    state: &AppState,
    mut target: TargetKey,
    request_id: String,
) -> Outcome<ResultDto> {
    if !valid_hex(&request_id, 32) {
        return Err("请输入原恢复请求 ID");
    }
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    // 仅查询允许同一目标在两次调用之间重建通道。会话、地址修订、连接模式必须一致，
    // 本次调用开始后再发生任何变化仍按旧连接失效处理。
    target.generation = context.target.generation.to_string();
    context.require(&target)?;
    let _lock = state.backups.foreground(&context).await?;
    let mut job = context.job().await?;
    // 同地址可能换机，重新读取实际设备 ID 并核对该账号当前授权。
    job.probe(&target.device_id, false).await?;
    job.head(&target.device_id).await?;
    let result = job
        .relay
        .get_restore_result(RestoreLookup {
            device_id: target.device_id.clone(),
            request_id: request_id.clone(),
        })
        .await;
    context.require(&target)?;
    let result = match result {
        Ok(response) => checked_result(response.into_inner(), &target, &request_id)?,
        // 仅目标下位机对这次查询返回的 NOT_FOUND 表示暂无记录，不据此推断写入失败。
        Err(status) if status.code() == Code::NotFound => ResultDto {
            request_id,
            state: "not_found".into(),
        },
        Err(status) => return Err(Step::Lookup.error(status)),
    };
    tracing::info!(request = %&result.request_id[..8], state = %result.state, "已查询下位机恢复结果");
    Ok(result)
}
