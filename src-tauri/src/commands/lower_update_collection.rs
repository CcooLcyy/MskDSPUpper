//! 只有原更新目标的运行镜像已经确认，才准备宿主机只读采集。
use super::*;

#[cfg(test)]
#[path = "lower_update_collection_tests.rs"]
mod tests;

const VALID_FOR: Duration = Duration::from_secs(180);
const PREPARE_TIMEOUT: Duration = Duration::from_secs(90);
static CONFIRMED: parking_lot::Mutex<Option<Confirmation>> = parking_lot::Mutex::new(None);
static PREPARING: Mutex<()> = Mutex::const_new(());

// 只保存连接身份，不持有密码、会话令牌、SSH 会话或前端传入的路径。
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Deployment {
    endpoint: String,
    generation: u64,
    device_id: Option<String>,
    account: String,
    method: &'static str,
}

struct Confirmation {
    deployment: Deployment,
    image: String,
    observed: Instant,
}

impl Deployment {
    pub(crate) fn begin(
        state: &AppState,
        account: &str,
        remote: Option<&LowerUpdateRemoteTargetDto>,
        auth: &LowerUpdateSshAuthDto,
        recovery: Option<&str>,
    ) -> Option<Self> {
        Self::from_login(
            || {
                let (endpoint, _, generation) = state.platform_auth.remote_credentials().ok()?;
                Some((endpoint, generation))
            },
            account, remote, auth, recovery,
        )
    }

    fn from_login(
        login: impl FnOnce() -> Option<(String, u64)>,
        account: &str,
        remote: Option<&LowerUpdateRemoteTargetDto>,
        auth: &LowerUpdateSshAuthDto,
        recovery: Option<&str>,
    ) -> Option<Self> {
        if recovery.is_some() {
            return None;
        }
        let (endpoint, generation) = login()?;
        let target = parse_upload_account(account).ok()?;
        if let Some(remote) = remote {
            validate_remote_update_target(remote, auth, &endpoint).ok()?;
        } else if target.host.trim_end_matches('.').eq_ignore_ascii_case("remote")
            || !target.host.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_'))
        {
            return None;
        }
        Some(Self {
            endpoint,
            generation,
            device_id: remote.map(|value| value.device_id.clone()),
            account: credential_target(&target),
            method: auth_method(auth),
        })
    }

    fn record(self, state: &AppState, image: String) {
        if state.platform_auth.remote_generation_valid(self.generation) {
            *CONFIRMED.lock() = Some(Confirmation { deployment: self, image, observed: Instant::now() });
        }
    }

    pub(super) fn runtime(self, state: &AppState, runtime: &LowerUpdateRuntimeInfoDto) {
        if runtime.exists && runtime.running {
            if let Some(image) = runtime.image_id.as_deref().and_then(normalize_image_id) {
                self.record(state, image);
            }
        }
    }

    pub(crate) fn task(
        self,
        state: &AppState,
        status: &crate::commands::lower_update_task::LowerUpdateTaskStatus,
    ) {
        if self.device_id.is_none() {
            return;
        }
        if let Some(image) = task_image(
            &status.phase, status.exit_code, &status.expected_image_id, status.actual_image_id.as_deref(),
        ) {
            self.record(state, image);
        }
    }
}

fn task_image(phase: &str, exit_code: Option<i32>, expected: &str, actual: Option<&str>) -> Option<String> {
    if phase != "succeeded" || exit_code != Some(0) {
        return None;
    }
    let expected = normalize_image_id(expected)?;
    (normalize_image_id(actual?)? == expected).then_some(expected)
}

fn consume(record: &mut Option<Confirmation>, deployment: &Deployment, image: &str, now: Instant) -> bool {
    record.take().is_some_and(|item| {
        item.deployment == *deployment && item.image == image && now.duration_since(item.observed) < VALID_FOR
    })
}

pub(super) fn accept_direct_host(
    known: bool,
    strict: bool,
    learn: impl FnOnce() -> Result<(), russh::Error>,
) -> Result<bool, russh::Error> {
    if !known && !strict {
        learn()?;
    }
    Ok(known || !strict)
}

pub(super) fn host_key_options(strict: bool) -> &'static [&'static str] {
    if strict {
        &[
            "-o", "StrictHostKeyChecking=yes",
            "-o", "VerifyHostKeyDNS=no",
            "-o", "UpdateHostKeys=no",
            "-o", "ControlMaster=no",
            "-o", "ControlPath=none",
        ]
    } else {
        &["-o", "StrictHostKeyChecking=accept-new"]
    }
}

fn published_id(local_import: bool, id: Option<&str>) -> Option<&str> {
    id.filter(|value| !local_import && !value.trim().is_empty())
}

async fn confirm_package(state: &AppState, manifest: &LowerUpdateManifestDto) -> Result<(), String> {
    let id = published_id(manifest.local_import, manifest.platform_package_id.as_deref())
        .ok_or("缺少平台软件包来源")?;
    let package = crate::platform_software::configured_catalog(state)?
        .get_expected(id, LOWER_UPDATE_PRODUCT, &manifest.platform, &manifest.channel)
        .await?;
    let published = manifest_from_platform(&package, &manifest.channel)?;
    let encode = |value: &LowerUpdateManifestDto| serde_json::to_value(value).map_err(|_| "清单检查失败");
    if encode(&published)? != encode(manifest)? {
        return Err("平台软件包清单已变化".into());
    }
    Ok(())
}

async fn prepare(state: &AppState, request: &LowerUpdateInstallRequestDto) -> Result<bool, String> {
    let Ok(_exclusive) = PREPARING.try_lock() else {
        return Ok(false);
    };
    let Some(deployment) = Deployment::begin(
        state, &request.upload_account, request.remote_target.as_ref(), &request.auth, None,
    ) else {
        return Ok(false);
    };
    let expected = normalize_image_id(&request.expected_image_id).ok_or("无效的镜像摘要")?;
    if !consume(&mut CONFIRMED.lock(), &deployment, &expected, Instant::now()) {
        return Ok(false);
    }
    normalize_package_cleanup_dir(&request.install_dir, &request.package_name)?;
    let _cache = LOWER_UPDATE_CACHE_LOCK.lock().await;
    let package = find_verified_update_package(
        &state.runtime_paths.lower_update_dir(), env!("CARGO_PKG_VERSION"), &request.package_name,
        Some(&expected), None, None, None,
    ).await?;
    confirm_package(state, &package.manifest).await?;
    let Some(collector) = package.collector_digest.as_deref() else {
        return Ok(false);
    };
    drop(_cache);
    if !state.platform_auth.remote_generation_valid(deployment.generation) {
        return Ok(false);
    }
    let mut target = resolve_update_target(
        state, &request.upload_account, request.remote_target.as_ref(), &request.auth,
    ).await?;
    target.strict_known_host = true;
    let active = || state.platform_auth.remote_generation_valid(deployment.generation)
        && target.remote.as_ref().is_none_or(|remote| remote.connection.active());
    if !active() {
        return Ok(false);
    }
    let observer = UpdateSshObserver::new("", "纵密采集部署核验", "原更新设备", &[]);
    let runtime = query_lower_update_runtime_info_observed(
        &target, &request.auth, &request.sudo_password, &observer,
    ).await?;
    let raw_image = verified_package_cleanup_raw_image(&expected, &runtime)?;
    if !active() {
        return Ok(false);
    }
    super::collection_transport::prepare(
        &target, &request.auth, &request.sudo_password, &raw_image, collector, active,
    ).await
}

async fn bounded(
    budget: Duration,
    operation: impl std::future::Future<Output = Result<bool, String>>,
) -> Result<bool, String> {
    tokio::time::timeout(budget, operation)
        .await
        .map_err(|_| "采集准备超时，原升级结果不变")?
        .map_err(|_| "采集准备未完成，原升级结果不变".into())
}

#[tauri::command]
pub async fn prepare_lower_backup_collection(
    state: State<'_, AppState>,
    request: LowerUpdateInstallRequestDto,
) -> Result<bool, String> {
    bounded(PREPARE_TIMEOUT, prepare(&state, &request)).await
}
