//! 仅在已授权预演中取回所选范围。明文留在 Rust 后端，确认后按一次性计划执行。
use super::progress::{Live, Record, Stage, DISPATCH, VERTICAL};
use super::*;
use crate::commands::{
    lower_update::dispatch_backup as dispatch, security_login::backup as vertical,
};
use crate::remote_access::protocol::RestoreSupplementRequest;
use ring::{aead, hmac};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::{future::Future, path::Path};
use zeroize::Zeroizing;

const LIMIT: usize = 2 * 32 * 1024 * 1024 + 1024 + 16;

#[derive(Default)]
pub(super) struct Plans {
    pub dispatch: Option<dispatch::Plan>,
    pub vertical: Option<vertical::Plan>,
    pub warnings: Vec<String>,
}

impl Plans {
    pub fn selected(&self) -> bool {
        self.dispatch.is_some() || self.vertical.is_some()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair<'a> {
    #[serde(borrow)]
    source: &'a RawValue,
    #[serde(borrow)]
    target: &'a RawValue,
    alignment: &'a str,
}

pub(super) fn alignment_warnings(alignment: &str) -> Outcome<Vec<String>> {
    match alignment {
        "match" => Ok(Vec::new()),
        "mismatch" => Ok(vec![
            "按本次选择恢复后，调度专网地址与纵密配置可能不一致，通信可能中断。请确认两侧配置。".into(),
        ]),
        "unknown" => Ok(vec![
            "无法完整核对恢复后的调度专网与纵密配置，请人工确认地址、隧道和策略是否匹配。".into(),
        ]),
        _ => Err(INVALID),
    }
}

pub(super) fn require_ready(
    version: u32,
    address: &str,
    device: &str,
    dispatch: bool,
    vertical: bool,
) -> Outcome<()> {
    if version != 2 {
        return Err("专网和纵密恢复需要来源、目标均为新版备份");
    }
    if dispatch && !matches!(address, "ready" | "missing") {
        return Err("专网地址尚未读回，无法确认是否可覆盖");
    }
    if vertical && device != "ready" {
        return Err("纵密装置尚未完整备份，不能覆盖装置");
    }
    Ok(())
}

pub(super) fn unseal(
    token: &str,
    request: &RestoreSupplementRequest,
    nonce: [u8; 12],
    body: &mut Vec<u8>,
) -> Outcome<()> {
    let id = &request.selection.as_ref().ok_or(INVALID)?.request_id;
    let verifier = Zeroizing::new(format!("{:x}", Sha256::digest(token.as_bytes())));
    let key = hmac::Key::new(hmac::HMAC_SHA256, verifier.as_bytes());
    let secret = hmac::sign(
        &key,
        format!("mskdsp/config-backup/v1/supplement/{id}").as_bytes(),
    );
    let key = aead::UnboundKey::new(&aead::AES_256_GCM, secret.as_ref()).map_err(|_| INVALID)?;
    let length = aead::LessSafeKey::new(key)
        .open_in_place(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::from(request.encode_to_vec()),
            body,
        )
        .map_err(|_| "附加配置校验失败，请重新预演")?
        .len();
    body.truncate(length);
    Ok(())
}

async fn receive(
    job: &mut Job<'_>,
    request: &RestoreSupplementRequest,
) -> Outcome<Zeroizing<Vec<u8>>> {
    let mut input = job
        .platform
        .get_restore_supplement(job.context.session.request(request.clone())?)
        .await
        .map_err(|error| match error.code() {
            Code::PermissionDenied => "请核对来源与目标设备的维护权限",
            Code::Unimplemented => "请先升级平台，再预演专网或纵密恢复",
            Code::FailedPrecondition => "附加配置预演已失效或目标备份已变化，请刷新并重新预演",
            _ => Step::Prepare.error(error),
        })?
        .into_inner();
    let first = input
        .message()
        .await
        .map_err(|e| Step::Prepare.error(e))?
        .ok_or(INVALID)?;
    if !first.data.is_empty() {
        return Err(INVALID);
    }
    let nonce = first.header.try_into().map_err(|_| INVALID)?;
    let mut body = Zeroizing::new(Vec::new());
    while let Some(frame) = input.message().await.map_err(|e| Step::Prepare.error(e))? {
        job.context.verify()?;
        if !frame.header.is_empty()
            || !(1..=262_144).contains(&frame.data.len())
            || body.len() + frame.data.len() > LIMIT
        {
            return Err(INVALID);
        }
        body.extend_from_slice(&frame.data);
    }
    job.context.verify()?;
    unseal(&job.context.session.token, request, nonce, &mut body)?;
    Ok(body)
}

pub(super) async fn preview(
    state: &AppState,
    job: &mut Job<'_>,
    target: &TargetKey,
    selection: &RestoreSelection,
    include_dispatch: bool,
    include_vertical: bool,
) -> Result<Plans, String> {
    job.context.require(target)?;
    let request = RestoreSupplementRequest {
        selection: Some(selection.clone()),
        include_dispatch,
        include_vertical,
    };
    let bytes = receive(job, &request).await?;
    let pair: Pair<'_> = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let source = pair.source.get().as_bytes();
    let before = pair.target.get().as_bytes();
    let remote = target.remote.then_some(target.device_id.as_str());
    let mut plans = Plans {
        warnings: alignment_warnings(pair.alignment)?,
        ..Default::default()
    };
    if include_dispatch {
        plans.dispatch = Some(dispatch::preview(state, remote, source, before).await?);
        job.context.require(target)?;
    }
    if include_vertical {
        plans.vertical = Some(vertical::preview(state, remote, source, before).await?);
        job.context.require(target)?;
    }
    if job.probe(&target.device_id, false).await?.sha256 != selection.current_sha256 {
        return Err("预演期间目标配置发生变化，请重新预演".into());
    }
    Ok(plans)
}

#[derive(Serialize, Deserialize)]
pub(super) struct Report {
    state: String,
    message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) scope: Option<Record>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) notes: Vec<String>,
}

impl Report {
    pub fn incomplete(reason: impl Into<String>) -> Self {
        Self {
            state: "incomplete".into(),
            message: reason.into(),
            scope: None,
            notes: Vec::new(),
        }
    }

    pub fn with_scope(mut self, scope: Record) -> Self {
        self.scope = Some(scope);
        self
    }

    // 仅在已确认尚未写入时清掉这一次新建的占位，不接触其他 ID 的结果。
    pub fn discard(receipt: &Path, id: &str) {
        if valid_hex(id, 32) {
            let path = receipt.with_extension(format!("{id}.scope"));
            if let Err(e) = std::fs::remove_file(path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!("未能撤销扩展恢复占位记录");
                }
            }
        }
    }

    // 回执仅保存完成分类，不包含登录信息、配置、错误详情或可执行计划。
    pub fn save(&self, receipt: &Path, id: &str) -> Outcome<()> {
        if !valid_hex(id, 32) || self.scope.is_some_and(|s| !progress::valid_receipt_mask(s.mask)) {
            return Err(INVALID);
        }
        let path = receipt.with_extension(format!("{id}.scope"));
        let directory = receipt.parent().ok_or(INVALID)?;
        std::fs::create_dir_all(directory).map_err(|_| SAVE_FAILED)?;
        let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| SAVE_FAILED)?;
        serde_json::to_writer(file.as_file_mut(), self).map_err(|_| SAVE_FAILED)?;
        file.as_file().sync_all().map_err(|_| SAVE_FAILED)?;
        let temporary = file.into_temp_path();
        crate::commands::app_storage::atomic_replace(temporary.as_ref(), &path)
            .map_err(|_| SAVE_FAILED)
    }

    pub fn read(receipt: &Path, id: &str) -> Option<Self> {
        use std::io::Read;
        if !valid_hex(id, 32) {
            return None;
        }
        let path = receipt.with_extension(format!("{id}.scope"));
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => return Some(Self::incomplete("无法读取本地扩展恢复记录，请核实装置状态")),
        };
        let report = serde_json::from_reader::<_, Self>(file.take(4096)).ok();
        Some(
            report
                .filter(|r| {
                    matches!(r.state.as_str(), "incomplete" | "completed")
                        && r.scope.is_none_or(|s| progress::valid_receipt_mask(s.mask))
                })
                .unwrap_or_else(|| Self::incomplete("本地扩展恢复记录不完整，请核实装置状态")),
        )
    }
}

const SAVE_FAILED: &str = "扩展恢复记录无法保存，请检查本机运行目录";

/// 任何阶段都不跨越登录、目标、地址或模式变更。仅允许同一 DSP 应用进程重启后的通道重建。
async fn current<'a>(state: &'a AppState, target: &TargetKey) -> Outcome<Context<'a>> {
    let context = Context::capture(&state.conn_manager, &state.platform_auth)?;
    let mut key = target.clone();
    key.generation = context.target.generation.to_string();
    context.require(&key)?;
    let mut job = context.job().await?;
    job.probe(&key.device_id, false).await?;
    job.head(&key.device_id).await?;
    context.require(&key)?;
    Ok(context)
}

// 记录实际进入的阶段。取消执行或超时不会抹掉已经发生的维护操作。
#[derive(Default)]
pub(super) struct Progress {
    pub(super) done: Vec<&'static str>,
    pub(super) dispatch_write_pending: bool,
    pub(super) vertical_started: bool,
    pub(super) scope: Option<Record>,
}

async fn execute(
    state: &AppState,
    target: &TargetKey,
    plans: Plans,
    progress: &mut Progress,
    live: &mut Live<'_>,
    receipt: &Path,
    id: &str,
) -> Result<(), String> {
    let remote = target.remote.then_some(target.device_id.as_str());
    if let Some(plan) = plans.dispatch {
        let context = current(state, target).await?;
        live.step(DISPATCH, Stage::Running);
        // 部署中断时也可能已写入，保持原来的即时刷新策略。
        progress.dispatch_write_pending = !plan.changes.is_empty();
        let deployed = dispatch::apply(state, remote, plan)
            .await
            .map_err(|reason| format!("调度专网核对或部署失败，{reason}"))?;
        if context.verify().is_err() {
            current(state, target).await?;
        }
        progress.done.push(if deployed {
            "专网脚本已部署，获取 PPP 地址后自动生效"
        } else {
            "调度拨号已核对，未改写地址脚本"
        });
        live.step(
            DISPATCH,
            if deployed { Stage::Changed } else { Stage::Unchanged },
        );
        // 后续装置写入可能中断，先保存已完成的专网结果。
        if plans.vertical.is_some() {
            Report::incomplete("专网已核对，纵密尚无完成回执，请核实装置状态")
                .with_scope(live.record)
                .save(receipt, id)?;
        }
    }
    if let Some(plan) = plans.vertical {
        let context = current(state, target).await?;
        // 在进入装置操作前设置。即使写入失败、计时到期或先部署了专网，也要等保护结束。
        progress.vertical_started = true;
        live.step(VERTICAL, Stage::Running);
        let changed = vertical::apply(state, remote, plan)
            .await
            .map_err(|reason| format!("纵密恢复未完成，{reason}"))?;
        if context.verify().is_err() {
            current(state, target).await?;
        }
        progress.done.push(if changed {
            "纵密已回读，请在系统管理员工作台确认重启装置"
        } else {
            "纵密配置和证书已核对"
        });
        live.step(
            VERTICAL,
            if changed { Stage::Changed } else { Stage::Unchanged },
        );
    }
    Ok(())
}

pub(super) async fn refresh_dispatch(
    state: &AppState,
    target: &TargetKey,
    trigger: impl Future<Output = Result<(), String>>,
) -> Result<(), String> {
    let context = current(state, target).await?;
    trigger.await?;
    // systemctl 启动成功时装置仍可能正在让行。专网写入只确认同一目标的六地址采集状态。
    let mut job = context.job().await?;
    let status = job.probe(&target.device_id, false).await?;
    if status.schema_version != 2 || status.address_state != "ready" {
        return Err("尚未确认专网六地址已重新采集".into());
    }
    Ok(())
}

// 只由首次人工确认的调用栈执行。结果查询永远只读，断线、超时、退出均不会隐式重放。
pub(super) async fn apply_once(
    state: &AppState,
    target: &TargetKey,
    plans: Plans,
    receipt: &Path,
    id: &str,
    live: &mut Live<'_>,
) -> Report {
    let mut progress = Progress::default();
    let outcome = timeout(
        Duration::from_secs(420),
        execute(state, target, plans, &mut progress, live, receipt, id),
    )
    .await;
    let error = match outcome {
        Ok(Ok(())) => None,
        Ok(Err(reason)) => Some(reason),
        Err(_) => Some("扩展恢复超时".into()),
    };
    if error.is_some() {
        live.record.interrupt();
        live.publish_applied();
    }
    progress.scope = Some(live.record);
    let remote = target.remote.then_some(target.device_id.as_str());
    let refresh = refresh_dispatch(state, target, dispatch::refresh(state, remote));
    progress.finish(receipt, id, error, refresh).await
}

impl Progress {
    pub(super) async fn finish(
        self,
        receipt: &Path,
        id: &str,
        error: Option<String>,
        refresh: impl Future<Output = Result<(), String>>,
    ) -> Report {
        let mut done = self.done;
        let first_note = done.len();
        if error.is_some() {
            done.push("扩展恢复未完成，部分设置可能已写入，请核对现场状态，勿重复提交");
        }
        // 纵密连接退出后 DSP 还会继续保护一段时间。此时强制刷新可能把主快照写成 busy。
        if self.vertical_started {
            done.push("请等待纵密维护保护结束后的下一轮定时采集。尚未确认新备份，请稍后刷新备份状态");
        } else if self.dispatch_write_pending
            && !matches!(timeout(Duration::from_secs(110), refresh).await, Ok(Ok(())))
        {
            done.push("尚未确认专网六地址已重新采集，请稍后刷新备份状态");
        }
        let mut report = if error.is_some() {
            Report::incomplete(done.join("。"))
        } else {
            Report {
                state: "completed".into(),
                message: done.join("。"),
                scope: None,
                notes: Vec::new(),
            }
        };
        report.scope = self.scope;
        report.notes = done[first_note..].iter().map(|s| (*s).to_owned()).collect();
        // 只持久化已完成的阶段和固定提示，不在回执中落盘远端错误。
        let saved = report.save(receipt, id);
        if let Some(reason) = error {
            report.message.push_str(&format!("。{reason}"));
        }
        if saved.is_err() {
            report.message.push_str("。本机未能保存最新扩展回执");
            report.notes.push("本机未能保存最新分项回执".into());
        }
        report
    }
}
