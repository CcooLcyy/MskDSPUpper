use super::*;
use crate::remote_access::protocol::RestorePermit;
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};

#[derive(Serialize)]
pub struct TargetDto {
    schema_version: u32,
    address_state: String,
    device_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_reason: Option<&'static str>,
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
    #[serde(default)]
    pub(super) include_dispatch: bool,
    #[serde(default)]
    pub(super) include_vertical: bool,
}

#[derive(Serialize)]
pub struct PreviewDto {
    schema_version: u32,
    address_state: String,
    device_state: String,
    include_dispatch: bool,
    include_vertical: bool,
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
    #[serde(default)]
    pub(super) include_network: bool,
    #[serde(default)]
    pub(super) include_dispatch: bool,
    #[serde(default)]
    pub(super) include_vertical: bool,
}

#[derive(Serialize)]
pub struct ResultDto {
    request_id: String,
    pub(super) state: String,
    extension: Option<supplement::Report>,
}

// 只在后端保留一次性预演，扩展材料与选择绑定，不信任界面回传的来源和范围。
pub(super) struct Prepared {
    target: TargetKey,
    selection: RestoreSelection,
    source_sn: String,
    target_sn: String,
    extra: supplement::Plans,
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
    let (status, device_reason) = job.probe_with_reason("", false).await?;
    let latest = job.head(&status.device_id).await?;
    let last_request_id = recall(&state.backups.receipt(
        &context.session.endpoint,
        &context.session.account_id,
        &status.device_id,
    ));
    context.verify()?;
    if device_reason.is_some() {
        tracing::debug!("当前设备已返回纵密采集暂停的分类提示");
    }
    Ok(TargetDto {
        schema_version: status.schema_version,
        address_state: status.address_state.clone(),
        device_state: status.device_state.clone(),
        device_reason,
        key: context.key(&status.device_id),
        has_backup: latest.is_some(),
        synchronized: synchronized(latest.as_ref(), &status)?,
        last_backup_at_ms: latest.as_ref().map(|record| record.created_at_ms),
        last_via: latest.map(|record| record.via),
        last_request_id,
    })
}

pub(super) async fn prepare(state: &AppState, request: Selection) -> Result<PreviewDto, String> {
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    context.require(&request.target)?;
    if !valid_id(&request.source_device_id)
        || request.snapshot_id.is_empty()
        || !text(&request.snapshot_id, 256)
    {
        return Err("请选择有效的来源设备和备份版本".into());
    }
    let _lock = state.backups.foreground(&context).await?;
    state.backups.prepared.lock().take();
    let mut job = context.job().await?;
    let started = Instant::now();
    let status = job.probe(&request.target.device_id, true).await?;
    if request.include_dispatch || request.include_vertical {
        supplement::require_ready(
            status.schema_version,
            &status.address_state,
            &status.device_state,
            request.include_dispatch,
            request.include_vertical,
        )?;
        // 预演扩展项需要以实机对照目标安全副本，首次无备份时也走同一代传入口。
        job.sync(&status).await?;
    }
    let selection = RestoreSelection {
        source_device_id: request.source_device_id,
        snapshot_id: request.snapshot_id,
        target_device_id: status.device_id.clone(),
        current_sha256: status.sha256.clone(),
        request_id: status.request_id.clone(),
    };
    let frames = job
        .platform
        .prepare_restore(context.session.request(selection.clone())?)
        .await
        .map_err(|err| Step::Prepare.error(err))?
        .into_inner();
    let (header, mut preview) = forward(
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
        || preview.address_state != header.address_state
        || preview.device_state != header.device_state
        || preview.changes.len() > 256
        || preview.changes.iter().any(|item| !text(item, 1024))
    {
        return Err(INVALID.into());
    }
    let mut extra = supplement::Plans::default();
    if request.include_dispatch || request.include_vertical {
        supplement::require_ready(
            header.schema_version,
            &header.address_state,
            &header.device_state,
            request.include_dispatch,
            request.include_vertical,
        )?;
        let mut current_job = context.job().await?;
        extra = supplement::preview(
            state,
            &mut current_job,
            &request.target,
            &selection,
            request.include_dispatch,
            request.include_vertical,
        )
        .await?;
        context.require(&request.target)?;
        extra.describe(&mut preview.changes);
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
        extra,
        started,
    });
    Ok(PreviewDto {
        schema_version: header.schema_version,
        address_state: header.address_state,
        device_state: header.device_state,
        include_dispatch: request.include_dispatch,
        include_vertical: request.include_vertical,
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
        if request.include_network
            || request.include_dispatch != self.extra.dispatch.is_some()
            || request.include_vertical != self.extra.vertical.is_some()
        {
            return Err("恢复范围与预演不一致，请重新预演");
        }
        Ok(RestoreConfirmation {
            selection: Some(self.selection.clone()),
            source_sn: self.source_sn.clone(),
            target_sn: self.target_sn.clone(),
            confirmed: true,
            confirm_replacement: replacement,
            include_network: false,
            include_dispatch: request.include_dispatch,
            include_vertical: request.include_vertical,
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
        extension: None,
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
    // 预演生成的请求 ID 已严格检查为 32 位十六进制，只记录前缀以关联下位机日志。
    let prefix = &prepared.selection.request_id[..8];
    tracing::info!(
        request = %prefix,
        remote = prepared.target.remote,
        dispatch = request.include_dispatch,
        vertical = request.include_vertical,
        "上位机已收到恢复确认，开始核对目标和备份"
    );
    let mut job = timeout(RPC_BUDGET, context.job())
        .await
        .map_err(|_| TIMEOUT)??;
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
    let selected = prepared.extra.selected();
    if selected {
        // 即使进程退出，也不能仅凭下位机 applied 就推断装置已写回。
        if supplement::Report::read(&receipt, &request.request_id).is_some() {
            return Err("该请求已有扩展恢复记录，请查询原请求或重新预演");
        }
        supplement::Report::incomplete("扩展恢复没有完成回执，请核实现场配置。查询不会再次写入。")
            .save(&receipt, &request.request_id)?;
    }
    let withdraw = || {
        if selected {
            supplement::Report::discard(&receipt, &request.request_id);
        }
        undo_receipt(&receipt, &request.request_id, previous.as_deref());
    };
    if let Err(reason) = remember(&receipt, &request.request_id) {
        withdraw();
        return Err(reason);
    }
    if let Err(reason) = context.require(&prepared.target) {
        withdraw();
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
                    return Ok(finish_selected(
                        state,
                        &prepared.target,
                        prepared.extra,
                        &receipt,
                        result,
                    )
                    .await);
                }
                tracing::warn!(request = %prefix, "下位机恢复回执与原请求不符");
            }
            Ok(Err(status)) if busy_before_write(&status) => {
                withdraw();
                tracing::warn!(request = %prefix, "下位机忙，本次恢复未受理");
                return Ok(ResultDto {
                    request_id: request.request_id,
                    state: "not_accepted".into(),
                    extension: None,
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
                withdraw();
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
    let unknown = ResultDto {
        request_id: request.request_id,
        state: "uncertain".into(),
        extension: None,
    };
    Ok(finish_selected(state, &prepared.target, prepared.extra, &receipt, unknown).await)
}

// 只有本次读取中途重建了相同目标的通道，才允许重试只读查询。设备 ID 仍由每次 probe 实读。
pub(super) fn reconnected(state: &AppState, target: &TargetKey, previous: u64) -> bool {
    let Ok(context) = Context::capture(&state.conn_manager, &state.platform_auth) else {
        return false;
    };
    let mut expected = target.clone();
    expected.generation = context.target.generation.to_string();
    context.target.generation != previous && context.require(&expected).is_ok()
}

// 仅首次确认持有计划。占用同一把前台传输锁，写回前按原请求只读等待确切的 DSP 落盘回执。
async fn finish_selected(
    state: &AppState,
    target: &TargetKey,
    plans: supplement::Plans,
    receipt: &Path,
    mut result: ResultDto,
) -> ResultDto {
    if !plans.selected() {
        return result;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    while matches!(result.state.as_str(), "pending" | "uncertain" | "not_found") {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        let generation = state.conn_manager.runtime_generation();
        let read = read_result(state, target.clone(), result.request_id.clone());
        match tokio::time::timeout_at(deadline, read).await {
            Ok(Ok(next)) => result = next,
            Ok(Err(CHANGED)) if reconnected(state, target, generation) => continue,
            Ok(Err(CHANGED)) | Err(_) => break,
            Ok(Err(_)) => continue,
        }
    }
    result.extension = Some(if result.state == "applied" {
        tracing::info!(request = %&result.request_id[..8], "下位机已回读确认，开始一次性应用所选扩展配置");
        // 在 DSP 确认落盘后才为专网和纵密写回分配任务，避免整段确认流程携带其异步状态。
        Box::pin(supplement::apply_once(
            state,
            target,
            plans,
            receipt,
            &result.request_id,
        ))
        .await
    } else {
        let report = supplement::Report::incomplete(
            "没有收到下位机应用成功的回执，未向纵密写入。请先查询原请求并核实现场。",
        );
        let _ = report.save(receipt, &result.request_id);
        report
    });
    result
}

pub(super) async fn lookup(
    state: &AppState,
    target: TargetKey,
    request_id: String,
) -> Outcome<ResultDto> {
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    let _lock = state.backups.foreground(&context).await?;
    let receipt = state.backups.receipt(
        &context.session.endpoint,
        &context.session.account_id,
        &target.device_id,
    );
    let mut result = read_result(state, target, request_id).await?;
    result.extension = supplement::Report::read(&receipt, &result.request_id);
    Ok(result)
}

async fn read_result(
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
            extension: None,
        },
        Err(status) => return Err(Step::Lookup.error(status)),
    };
    tracing::info!(request = %&result.request_id[..8], state = %result.state, "已查询下位机恢复结果");
    Ok(result)
}
