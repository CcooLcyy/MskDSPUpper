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
    pub(super) include_business: bool,
    pub(super) business_mask: u32,
    pub(super) include_dispatch: bool,
    pub(super) include_vertical: bool,
}

#[derive(Serialize)]
pub struct PreviewDto {
    schema_version: u32,
    address_state: String,
    device_state: String,
    include_business: bool,
    business_mask: u32,
    include_dispatch: bool,
    include_vertical: bool,
    request_id: String,
    source_sn: String,
    pub(super) target_sn: String,
    changes: Vec<String>,
    dispatch_changes: Vec<String>,
    vertical_changes: Vec<String>,
    warnings: Vec<String>,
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
    pub(super) include_business: bool,
    pub(super) business_mask: u32,
    pub(super) include_dispatch: bool,
    pub(super) include_vertical: bool,
}

#[derive(Serialize)]
pub struct ResultDto {
    request_id: String,
    pub(super) state: String,
    scope_mask: u32,
    pending_seen: bool,
    sections: Option<Sections>,
    notes: Vec<String>,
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
    let mask = progress::mask(
        request.include_business,
        request.include_dispatch,
        request.include_vertical,
        request.business_mask,
    )?;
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
        scope_mask: Some(mask),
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
            match job.relay.preview_restore(stream).await {
                Ok(response) => Ok(Ok(response.into_inner())),
                // 仅在完整传输且原目标仍有效时返回冲突详情，不记录配置原文。
                Err(status) => match error::preview_conflict(&status) {
                    Some(detail) => Ok(Err(detail)),
                    None => Err(Step::Preview.error(status)),
                },
            }
        },
    )
    .await?;
    context.require(&request.target)?;
    let mut preview = preview?;
    if preview.accepted_scope_mask != mask {
        return Err("下位机未确认所选恢复范围，请升级下位机后重新预演".into());
    }
    if preview.selection.as_ref() != Some(&selection)
        || preview.source_sn != header.source_sn
        || preview.target_sn != header.target_sn
        || preview.address_state != header.address_state
        || preview.device_state != header.device_state
        || (!request.include_business && !preview.changes.is_empty())
        || (!request.include_dispatch && preview.network_changed)
        || preview.network_changed == preview.dispatch_changes.is_empty()
        || [&preview.changes, &preview.dispatch_changes]
            .iter()
            .any(|list| list.len() > 256 || list.iter().any(|item| !text(item, 1024)))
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
    }
    let mut vertical_changes = Vec::new();
    if let Some(plan) = &extra.dispatch {
        preview.dispatch_changes.extend(plan.changes.iter().cloned());
    }
    if let Some(plan) = &extra.vertical {
        vertical_changes.clone_from(&plan.changes);
    }
    let warnings = std::mem::take(&mut extra.warnings);
    tracing::info!(
        request = %&status.request_id[..8],
        remote = request.target.remote,
        bytes = header.byte_count,
        scope = mask,
        changes = preview.changes.len() + preview.dispatch_changes.len() + vertical_changes.len(),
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
        include_business: request.include_business,
        business_mask: request.business_mask,
        include_dispatch: request.include_dispatch,
        include_vertical: request.include_vertical,
        request_id: status.request_id,
        source_sn: preview.source_sn,
        target_sn: preview.target_sn,
        changes: preview.changes,
        network_changed: !preview.dispatch_changes.is_empty(),
        dispatch_changes: preview.dispatch_changes,
        vertical_changes,
        warnings,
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
        let mask = progress::mask(
            request.include_business,
            request.include_dispatch,
            request.include_vertical,
            request.business_mask,
        )?;
        if self.selection.scope_mask != Some(mask)
            || request.include_network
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

impl ResultDto {
    pub(super) fn new(request_id: String, state: String, scope_mask: u32, pending_seen: bool) -> Self {
        let sections = (scope_mask != 0)
            .then(|| progress::Record::new(scope_mask).sections(&state, false));
        Self {
            request_id,
            state,
            scope_mask,
            pending_seen,
            sections,
            notes: Vec::new(),
            extension: None,
        }
    }

    // 短暂查不到记录或出现异范围回执时保留原范围与受理证据，不能把已提交请求报成未下发。
    pub(super) fn accept_poll(&mut self, mut next: Self, record: progress::Record) -> bool {
        if next.state == "not_found" {
            next.scope_mask = record.mask;
        }
        if next.request_id != self.request_id || next.scope_mask != record.mask {
            *self = Self::new(
                self.request_id.clone(),
                "uncertain".into(),
                record.mask,
                record.pending_seen,
            );
            return false;
        }
        next.pending_seen |= record.pending_seen;
        *self = next;
        true
    }

    // 原请求的 DSP 回执决定业务、拨号结果。本机记录只能补充同范围的脚本和装置结果。
    fn attach(&mut self, mut report: Option<supplement::Report>) -> Outcome<()> {
        // 换电脑可能没有本机记录。已有记录却缺失或无法识别范围时，不能把它当作匹配的旧回执。
        if self.scope_mask != 0 && report.as_ref().is_some_and(|r| r.scope.is_none()) {
            return Err("无法核对本机保存的恢复范围，请核实原请求和设备结果，勿重复提交");
        }
        if let Some(record) = report.as_mut().and_then(|r| r.scope.take()) {
            if self.state == "not_found" {
                self.scope_mask = record.mask;
            }
            if self.scope_mask != record.mask {
                return Err("恢复回执与本机记录的范围不符，请核对原请求和设备版本");
            }
            self.pending_seen |= record.pending_seen;
            self.sections = Some(record.sections(&self.state, false));
        }
        if !progress::business_only(self.scope_mask) {
            if let Some(info) = &mut report {
                self.notes = std::mem::take(&mut info.notes);
            }
            self.extension = report;
        }
        Ok(())
    }
}

pub(super) fn checked_result(
    result: RestoreResult,
    key: &TargetKey,
    request_id: &str,
) -> Outcome<ResultDto> {
    let valid_state = match result.state.as_str() {
        "authorized" => result.scope_mask == progress::VERTICAL,
        "pending" | "applied" | "rolled_back" | "rollback_failed" => {
            result.scope_mask != progress::VERTICAL
        }
        "failed" => true,
        _ => false,
    };
    if result.device_id != key.device_id
        || result.request_id != request_id
        || (result.scope_mask != 0 && !progress::valid_receipt_mask(result.scope_mask))
        || !valid_state
    {
        return Err(INVALID);
    }
    Ok(ResultDto::new(
        result.request_id,
        result.state,
        result.scope_mask,
        true,
    ))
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
    let mask = prepared.selection.scope_mask.ok_or(INVALID)?;
    let mut live = progress::Live::start(
        &state.backups,
        &prepared.target,
        &request.request_id,
        mask,
    );
    // 预演生成的请求 ID 已严格检查为 32 位十六进制，只记录前缀以关联下位机日志。
    let prefix = &prepared.selection.request_id[..8];
    tracing::info!(
        request = %prefix,
        remote = prepared.target.remote,
        business = request.include_business,
        scope = mask,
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
    // 即使确认回包丢失且上位机退出，仍能区分旧版历史和仅选业务的新请求。
    if supplement::Report::read(&receipt, &request.request_id).is_some() {
        return Err("原请求已有记录或无法核实，未下发恢复，请查询原请求并检查上位机运行目录");
    }
    supplement::Report::incomplete("尚无完成回执，请核实现场配置。查询不会再次写入。")
        .with_scope(live.record)
        .save(&receipt, &request.request_id)
        .map_err(|_| "无法保存原请求的恢复范围，未下发恢复，请检查上位机运行目录")?;
    let withdraw = || {
        supplement::Report::discard(&receipt, &request.request_id);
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
    live.publish("submitting");
    let reply = timeout(RPC_BUDGET, job.relay.apply_restore(permit)).await;
    if context.verify().is_ok() {
        match reply {
            Ok(Ok(response)) => {
                if let Some(result) =
                    checked_result(response.into_inner(), &prepared.target, &request.request_id)
                        .ok()
                        .filter(|result| result.scope_mask == mask)
                {
                    tracing::info!(request = %prefix, state = %result.state, "已收到下位机恢复回执");
                    return finish_selected(
                        state,
                        &prepared.target,
                        prepared.extra,
                        &receipt,
                        result,
                        &mut live,
                    )
                    .await;
                }
                tracing::warn!(request = %prefix, "下位机恢复回执与原请求不符");
            }
            Ok(Err(status)) if busy_before_write(&status) => {
                withdraw();
                tracing::warn!(request = %prefix, "下位机忙，本次恢复未受理");
                return Ok(ResultDto::new(
                    request.request_id,
                    "not_accepted".into(),
                    mask,
                    false,
                ));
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
    let unknown = ResultDto::new(request.request_id, "uncertain".into(), mask, false);
    finish_selected(
        state,
        &prepared.target,
        prepared.extra,
        &receipt,
        unknown,
        &mut live,
    )
    .await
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

// 只记录受理事实。后续暂时查不到原 ID 时，仍不能据此当成未受理。
fn note_acceptance(live: &mut progress::Live<'_>, receipt: &Path, result: &ResultDto) {
    live.publish(&result.state);
    if !result.pending_seen || live.record.pending_seen {
        return;
    }
    live.record.pending_seen = true;
    let saved = supplement::Report::incomplete("DSP 已受理，请按原请求核对执行结果")
        .with_scope(live.record)
        .save(receipt, &result.request_id);
    if saved.is_err() {
        tracing::warn!("无法保存 DSP 已受理记录，请按原请求核对结果");
    }
}

// 仅首次确认持有计划。占用同一把前台传输锁，按原请求等待确切的 DSP 落盘或授权回执。
async fn finish_selected(
    state: &AppState,
    target: &TargetKey,
    plans: supplement::Plans,
    receipt: &Path,
    mut result: ResultDto,
    live: &mut progress::Live<'_>,
) -> Outcome<ResultDto> {
    note_acceptance(live, receipt, &result);
    if !plans.selected() {
        return Ok(result);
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
            Ok(Ok(next)) => {
                if !result.accept_poll(next, live.record) {
                    tracing::warn!("查询回执与确认范围不符，停止脚本和装置操作");
                    break;
                }
                note_acceptance(live, receipt, &result);
            }
            Ok(Err(CHANGED)) if reconnected(state, target, generation) => continue,
            Ok(Err(CHANGED)) | Err(_) => break,
            Ok(Err(_)) => continue,
        }
    }
    let report = if matches!(result.state.as_str(), "applied" | "authorized") {
        tracing::info!(request = %&result.request_id[..8], "下位机已确认原请求，开始一次性应用所选配置");
        Box::pin(supplement::apply_once(
            state,
            target,
            plans,
            receipt,
            &result.request_id,
            live,
        ))
        .await
    } else {
        live.record.interrupt();
        let report = supplement::Report::incomplete(
            "未收到所需的 DSP 成功回执，未执行后续写入。请先查询原请求并核实现场。",
        )
        .with_scope(live.record);
        let _ = report.save(receipt, &result.request_id);
        report
    };
    result.attach(Some(report))?;
    Ok(result)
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
    let mut report = supplement::Report::read(&receipt, &result.request_id);
    // 首次确认的回包丢失后，原请求的受理证据也可能首次出现在查询中。
    // 只更新本机原记录，不覆盖已有执行阶段、旧版回执或其他请求的查询句柄。
    if result.pending_seen && result.scope_mask != 0 {
        if let Some(saved) = &mut report {
            if let Some(scope) = saved
                .scope
                .as_mut()
                .filter(|s| s.mask == result.scope_mask && !s.pending_seen)
            {
                scope.pending_seen = true;
                if saved.save(&receipt, &result.request_id).is_err() {
                    tracing::warn!("本机未能留存原恢复请求的受理记录");
                }
            }
        }
    }
    result.attach(report)?;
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
        Err(status) if status.code() == Code::NotFound => {
            ResultDto::new(request_id, "not_found".into(), 0, false)
        }
        Err(status) => return Err(Step::Lookup.error(status)),
    };
    tracing::info!(
        request = %&result.request_id[..8],
        state = %result.state,
        scope = result.scope_mask,
        "已查询下位机恢复结果"
    );
    Ok(result)
}
