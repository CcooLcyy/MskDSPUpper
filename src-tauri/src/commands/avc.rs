use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use tauri::State;
use tonic::{Code, Status};

use crate::grpc::avc::AvcClient;
use crate::proto::avc_proto::{
    group_config, strategy_config, DefaultPointInfo, GroupConfig, GroupInfo, LocalVoltageBand,
    LocalVoltagePolicy, LocalVoltagePolicyInfo, MemberConfig, SignalSpec, StrategyConfig, ValueSpec,
    VoltageControlConfig, WeightedStrategyConfig,
};
use crate::state::AppState;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SignalSpecDto {
    pub tag: String,
    pub unit: String,
    pub scale: f64,
    pub offset: f64,
    #[serde(default)]
    pub scale_decimal: String,
    #[serde(default)]
    pub offset_decimal: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ValueSpecDto {
    pub signal: Option<SignalSpecDto>,
    pub mode: i32,
    pub delta_base: i32,
    pub base_tag: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct VoltageControlConfigDto {
    pub kp: f64,
    pub deadband: f64,
    #[serde(default)]
    pub kp_decimal: String,
    #[serde(default)]
    pub deadband_decimal: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StrategyConfigDto {
    pub strategy_type: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct MemberConfigDto {
    pub member_name: String,
    pub controllable: bool,
    pub weight: f64,
    pub q_min_kvar: f64,
    pub q_max_kvar: f64,
    #[serde(default)]
    pub weight_decimal: String,
    #[serde(default)]
    pub q_min_kvar_decimal: String,
    #[serde(default)]
    pub q_max_kvar_decimal: String,
    pub q_meas: Option<SignalSpecDto>,
    pub q_set: Option<ValueSpecDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GroupConfigDto {
    pub group_name: String,
    /// 控制模式：0 未指定（兼容事件触发），1 事件触发，2 周期分配。
    #[serde(default)]
    pub control_mode: i32,
    /// 周期分配模式的计算执行周期，单位秒。
    #[serde(default)]
    pub calculation_execution_period_seconds: f64,
    /// 周期分配模式的命令控制最小间隔，单位秒。
    #[serde(default)]
    pub command_control_period_seconds: f64,
    pub voltage_meas: Option<SignalSpecDto>,
    pub voltage_cmd: Option<SignalSpecDto>,
    pub q_total_cmd: Option<ValueSpecDto>,
    pub voltage_control: Option<VoltageControlConfigDto>,
    pub strategy: Option<StrategyConfigDto>,
    pub members: Vec<MemberConfigDto>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DefaultPointInfoDto {
    pub kind: i32,
    pub tag: String,
    pub name: String,
    pub description: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GroupInfoDto {
    pub config: Option<GroupConfigDto>,
    #[serde(default)]
    pub member_count: u32,
    #[serde(default)]
    pub summary_only: bool,
    pub conn_id: u32,
    pub state: i32,
    pub last_error: String,
    pub default_points: Vec<DefaultPointInfoDto>,
    pub function_enabled: bool,
    pub remote_enabled: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LocalVoltageBandDto {
    pub start_minute: u32,
    pub end_minute: u32,
    pub lower_voltage: String,
    pub upper_voltage: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct LocalVoltagePolicyDto {
    pub bands: Vec<LocalVoltageBandDto>,
    pub kp: String,
    #[serde(default)]
    pub measurement_resolution: String,
    #[serde(default)]
    pub manual_margin: String,
}

#[derive(Debug, Serialize)]
pub struct LocalVoltagePolicyInfoDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub policy: Option<LocalVoltagePolicyDto>,
    pub state: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_band_index: Option<u32>,
    pub margin: String,
    pub low_stop_voltage: String,
    pub high_stop_voltage: String,
    pub measured_voltage: String,
    pub target_q_kvar: String,
    pub detail: String,
}

impl From<LocalVoltageBand> for LocalVoltageBandDto {
    fn from(band: LocalVoltageBand) -> Self {
        Self {
            start_minute: band.start_minute,
            end_minute: band.end_minute,
            lower_voltage: band.lower_voltage,
            upper_voltage: band.upper_voltage,
        }
    }
}

impl From<LocalVoltageBandDto> for LocalVoltageBand {
    fn from(band: LocalVoltageBandDto) -> Self {
        Self {
            start_minute: band.start_minute,
            end_minute: band.end_minute,
            lower_voltage: band.lower_voltage,
            upper_voltage: band.upper_voltage,
        }
    }
}

impl From<LocalVoltagePolicy> for LocalVoltagePolicyDto {
    fn from(policy: LocalVoltagePolicy) -> Self {
        Self {
            bands: policy.bands.into_iter().map(Into::into).collect(),
            kp: policy.kp,
            measurement_resolution: policy.measurement_resolution,
            manual_margin: policy.manual_margin,
        }
    }
}

impl From<LocalVoltagePolicyDto> for LocalVoltagePolicy {
    fn from(policy: LocalVoltagePolicyDto) -> Self {
        Self {
            bands: policy.bands.into_iter().map(Into::into).collect(),
            kp: policy.kp,
            measurement_resolution: policy.measurement_resolution,
            manual_margin: policy.manual_margin,
        }
    }
}

impl From<LocalVoltagePolicyInfo> for LocalVoltagePolicyInfoDto {
    fn from(info: LocalVoltagePolicyInfo) -> Self {
        Self {
            policy: info.policy.map(Into::into),
            state: info.state,
            active_band_index: info.active_band_index,
            margin: info.margin,
            low_stop_voltage: info.low_stop_voltage,
            high_stop_voltage: info.high_stop_voltage,
            measured_voltage: info.measured_voltage,
            target_q_kvar: info.target_q_kvar,
            detail: info.detail,
        }
    }
}

impl From<SignalSpec> for SignalSpecDto {
    fn from(signal: SignalSpec) -> Self {
        Self {
            tag: signal.tag,
            unit: signal.unit,
            scale: signal.scale,
            offset: signal.offset,
            scale_decimal: signal.scale_decimal,
            offset_decimal: signal.offset_decimal,
        }
    }
}

impl From<ValueSpec> for ValueSpecDto {
    fn from(value: ValueSpec) -> Self {
        Self {
            signal: value.signal.map(Into::into),
            mode: value.mode,
            delta_base: value.delta_base,
            base_tag: value.base_tag,
        }
    }
}

impl From<VoltageControlConfig> for VoltageControlConfigDto {
    fn from(config: VoltageControlConfig) -> Self {
        Self {
            kp: config.kp,
            deadband: config.deadband,
            kp_decimal: config.kp_decimal,
            deadband_decimal: config.deadband_decimal,
        }
    }
}

impl From<StrategyConfig> for StrategyConfigDto {
    fn from(strategy: StrategyConfig) -> Self {
        let strategy_type = match strategy.strategy {
            Some(strategy_config::Strategy::Weighted(_)) => "weighted".to_string(),
            None => String::new(),
        };

        Self { strategy_type }
    }
}

impl From<MemberConfig> for MemberConfigDto {
    fn from(member: MemberConfig) -> Self {
        Self {
            member_name: member.member_name,
            controllable: member.controllable,
            weight: member.weight,
            q_min_kvar: member.q_min_kvar,
            q_max_kvar: member.q_max_kvar,
            weight_decimal: member.weight_decimal,
            q_min_kvar_decimal: member.q_min_kvar_decimal,
            q_max_kvar_decimal: member.q_max_kvar_decimal,
            q_meas: member.q_meas.map(Into::into),
            q_set: member.q_set.map(Into::into),
        }
    }
}

impl From<GroupConfig> for GroupConfigDto {
    fn from(config: GroupConfig) -> Self {
        let (voltage_cmd, q_total_cmd) = match config.command {
            Some(group_config::Command::VoltageCmd(signal)) => (Some(signal.into()), None),
            Some(group_config::Command::QTotalCmd(value)) => (None, Some(value.into())),
            None => (None, None),
        };

        Self {
            group_name: config.group_name,
            control_mode: config.control_mode,
            calculation_execution_period_seconds: config.calculation_execution_period_seconds,
            command_control_period_seconds: config.command_control_period_seconds,
            voltage_meas: config.voltage_meas.map(Into::into),
            voltage_cmd,
            q_total_cmd,
            voltage_control: config.voltage_control.map(Into::into),
            strategy: config.strategy.map(Into::into),
            members: config.members.into_iter().map(Into::into).collect(),
        }
    }
}

impl From<DefaultPointInfo> for DefaultPointInfoDto {
    fn from(point: DefaultPointInfo) -> Self {
        Self {
            kind: point.kind,
            tag: point.tag,
            name: point.name,
            description: point.description,
        }
    }
}

impl From<GroupInfo> for GroupInfoDto {
    fn from(group: GroupInfo) -> Self {
        Self {
            member_count: group.summary_member_count.unwrap_or_else(|| {
                group.config.as_ref().map_or(0, |config| config.members.len() as u32)
            }),
            summary_only: group.summary_member_count.is_some(),
            config: group.config.map(Into::into),
            conn_id: group.conn_id,
            state: group.state,
            last_error: group.last_error,
            default_points: group.default_points.into_iter().map(Into::into).collect(),
            function_enabled: group.function_enabled,
            remote_enabled: group.remote_enabled,
        }
    }
}

impl SignalSpecDto {
    pub(crate) fn to_proto(&self) -> SignalSpec {
        SignalSpec {
            tag: self.tag.trim().to_string(),
            unit: self.unit.trim().to_string(),
            scale: self.scale,
            offset: self.offset,
            scale_decimal: self.scale_decimal.clone(),
            offset_decimal: self.offset_decimal.clone(),
        }
    }
}

impl ValueSpecDto {
    pub(crate) fn to_proto(&self) -> ValueSpec {
        ValueSpec {
            signal: self.signal.as_ref().map(SignalSpecDto::to_proto),
            mode: self.mode,
            delta_base: self.delta_base,
            base_tag: self.base_tag.trim().to_string(),
        }
    }
}

impl VoltageControlConfigDto {
    pub(crate) fn to_proto(&self) -> VoltageControlConfig {
        VoltageControlConfig {
            kp: self.kp,
            deadband: self.deadband,
            kp_decimal: self.kp_decimal.clone(),
            deadband_decimal: self.deadband_decimal.clone(),
        }
    }
}

impl StrategyConfigDto {
    pub(crate) fn to_proto(&self) -> StrategyConfig {
        let strategy = match self.strategy_type.trim() {
            "weighted" => Some(strategy_config::Strategy::Weighted(
                WeightedStrategyConfig {},
            )),
            _ => None,
        };

        StrategyConfig { strategy }
    }
}

impl MemberConfigDto {
    pub(crate) fn to_proto(&self) -> MemberConfig {
        MemberConfig {
            member_name: self.member_name.trim().to_string(),
            controllable: self.controllable,
            weight: self.weight,
            q_min_kvar: self.q_min_kvar,
            q_max_kvar: self.q_max_kvar,
            weight_decimal: self.weight_decimal.clone(),
            q_min_kvar_decimal: self.q_min_kvar_decimal.clone(),
            q_max_kvar_decimal: self.q_max_kvar_decimal.clone(),
            q_meas: self.q_meas.as_ref().map(SignalSpecDto::to_proto),
            q_set: self.q_set.as_ref().map(ValueSpecDto::to_proto),
        }
    }
}

impl GroupConfigDto {
    pub(crate) fn to_proto(&self) -> GroupConfig {
        let command = match (&self.voltage_cmd, &self.q_total_cmd) {
            (Some(signal), None) => Some(group_config::Command::VoltageCmd(signal.to_proto())),
            (None, Some(value)) => Some(group_config::Command::QTotalCmd(value.to_proto())),
            _ => None,
        };

        GroupConfig {
            group_name: self.group_name.trim().to_string(),
            control_mode: self.control_mode,
            calculation_execution_period_seconds: self.calculation_execution_period_seconds,
            command_control_period_seconds: self.command_control_period_seconds,
            voltage_meas: self.voltage_meas.as_ref().map(SignalSpecDto::to_proto),
            command,
            voltage_control: self
                .voltage_control
                .as_ref()
                .map(VoltageControlConfigDto::to_proto),
            strategy: self.strategy.as_ref().map(StrategyConfigDto::to_proto),
            members: self.members.iter().map(MemberConfigDto::to_proto).collect(),
            local_voltage_policy: None,
        }
    }
}

fn validate_non_empty_name(value: &str, field_name: &str) -> Result<(), String> {
    if value.trim().is_empty() {
        Err(format!("{field_name}不能为空"))
    } else {
        Ok(())
    }
}

fn validate_signal_spec(signal: &SignalSpecDto, field_name: &str) -> Result<(), String> {
    if signal.tag.trim().is_empty() {
        return Err(format!("{field_name}的 tag 不能为空"));
    }

    Ok(())
}

fn validate_value_spec(value: &ValueSpecDto, field_name: &str) -> Result<(), String> {
    if let Some(signal) = &value.signal {
        validate_signal_spec(signal, field_name)?;
    }

    let base_tag = value.base_tag.trim();
    let uses_base_tag = value.delta_base == 3;

    if uses_base_tag && base_tag.is_empty() {
        return Err(format!(
            "{field_name}使用 BASE_TAG 模式时，base_tag 不能为空"
        ));
    }

    if !uses_base_tag && !base_tag.is_empty() {
        return Err(format!(
            "{field_name}仅在 delta_base=BASE_TAG 时才能填写 base_tag"
        ));
    }

    Ok(())
}

fn collect_group_tag_owner(
    tag_owners: &mut BTreeMap<String, Vec<String>>,
    tag: Option<&str>,
    owner: impl Into<String>,
) {
    let normalized_tag = tag.map(str::trim).filter(|tag| !tag.is_empty());
    if let Some(normalized_tag) = normalized_tag {
        tag_owners
            .entry(normalized_tag.to_string())
            .or_default()
            .push(owner.into());
    }
}

fn collect_value_spec_tags(
    tag_owners: &mut BTreeMap<String, Vec<String>>,
    value: &ValueSpecDto,
    owner_prefix: &str,
) {
    collect_group_tag_owner(
        tag_owners,
        value.signal.as_ref().map(|signal| signal.tag.as_str()),
        format!("{owner_prefix}.signal"),
    );

    if value.delta_base == 3 {
        collect_group_tag_owner(
            tag_owners,
            Some(value.base_tag.as_str()),
            format!("{owner_prefix}.base_tag"),
        );
    }
}

fn validate_group_tag_uniqueness(config: &GroupConfigDto) -> Result<(), String> {
    let mut tag_owners = BTreeMap::<String, Vec<String>>::new();

    collect_group_tag_owner(
        &mut tag_owners,
        config
            .voltage_meas
            .as_ref()
            .map(|signal| signal.tag.as_str()),
        "voltage_meas",
    );
    collect_group_tag_owner(
        &mut tag_owners,
        config
            .voltage_cmd
            .as_ref()
            .map(|signal| signal.tag.as_str()),
        "voltage_cmd",
    );
    if let Some(value) = &config.q_total_cmd {
        collect_value_spec_tags(&mut tag_owners, value, "q_total_cmd");
    }

    for (index, member) in config.members.iter().enumerate() {
        let member_label = if member.member_name.trim().is_empty() {
            format!("member #{}", index + 1)
        } else {
            member.member_name.trim().to_string()
        };
        collect_group_tag_owner(
            &mut tag_owners,
            member.q_meas.as_ref().map(|signal| signal.tag.as_str()),
            format!("{member_label}.q_meas"),
        );
        if let Some(value) = &member.q_set {
            collect_value_spec_tags(&mut tag_owners, value, &format!("{member_label}.q_set"));
        }
    }

    let duplicate_tags = tag_owners
        .into_iter()
        .filter(|(_, owners)| owners.len() > 1)
        .map(|(tag, owners)| format!("{tag} ({})", owners.join("、")))
        .collect::<Vec<_>>();

    if duplicate_tags.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "同一 AVC 控制组内的 DataBus tag 不能重复：{}",
            duplicate_tags.join("；")
        ))
    }
}

fn validate_group_config(config: &GroupConfigDto) -> Result<(), String> {
    validate_non_empty_name(&config.group_name, "组名")?;

    if !matches!(config.control_mode, 0 | 1 | 2) {
        return Err("AVC 控制模式无效，必须选择事件触发或周期分配".into());
    }
    if config.calculation_execution_period_seconds != 0.0
        && (!config.calculation_execution_period_seconds.is_finite()
            || !(1.0..=15.0).contains(&config.calculation_execution_period_seconds))
    {
        return Err("AVC 计算执行周期必须在 1～15 秒范围内".into());
    }
    if config.command_control_period_seconds != 0.0
        && (!config.command_control_period_seconds.is_finite()
            || !(4.0..=30.0).contains(&config.command_control_period_seconds))
    {
        return Err("AVC 命令控制周期必须在 4～30 秒范围内".into());
    }

    if config.control_mode == 2 {
        if !config.calculation_execution_period_seconds.is_finite()
            || !(1.0..=15.0).contains(&config.calculation_execution_period_seconds)
        {
            return Err("AVC 周期分配模式的计算执行周期必须在 1～15 秒范围内".into());
        }
        if !config.command_control_period_seconds.is_finite()
            || !(4.0..=30.0).contains(&config.command_control_period_seconds)
        {
            return Err("AVC 周期分配模式的命令控制周期必须在 4～30 秒范围内".into());
        }
    }

    match (&config.voltage_cmd, &config.q_total_cmd) {
        (Some(signal), None) => validate_signal_spec(signal, "voltage_cmd")?,
        (None, Some(value)) => validate_value_spec(value, "q_total_cmd")?,
        (Some(_), Some(_)) => {
            return Err("AVC 控制组只能配置一种命令：`voltage_cmd` 或 `q_total_cmd`".into())
        }
        (None, None) => {
            return Err("AVC 控制组必须配置一种命令：`voltage_cmd` 或 `q_total_cmd`".into())
        }
    }

    if let Some(signal) = &config.voltage_meas {
        validate_signal_spec(signal, "voltage_meas")?;
    }

    if let Some(strategy) = &config.strategy {
        let strategy_type = strategy.strategy_type.trim();
        if strategy_type.is_empty() {
            return Err("AVC 策略类型不能为空".into());
        }
        if strategy_type != "weighted" {
            return Err(format!(
                "AVC 暂不支持策略类型 `{strategy_type}`，当前仅支持 `weighted`"
            ));
        }
    }

    if config.members.is_empty() {
        return Err("AVC 控制组至少需要一个成员".into());
    }

    let mut seen_member_names = BTreeSet::new();

    for (index, member) in config.members.iter().enumerate() {
        let member_name = member.member_name.trim();
        validate_non_empty_name(member_name, &format!("成员 #{} 名称", index + 1))?;

        if !seen_member_names.insert(member_name.to_string()) {
            return Err(format!("AVC 控制组成员名不能重复：`{member_name}`"));
        }

        if member.q_min_kvar > member.q_max_kvar {
            return Err(format!(
                "成员 `{member_name}` 的 q_min_kvar 不能大于 q_max_kvar"
            ));
        }

        if let Some(signal) = &member.q_meas {
            validate_signal_spec(signal, &format!("成员 `{member_name}` 的 q_meas"))?;
        }

        if member.controllable && member.q_set.is_none() {
            return Err(format!("可控成员 `{member_name}` 必须配置 q_set"));
        }

        if let Some(q_set) = &member.q_set {
            validate_value_spec(q_set, &format!("成员 `{member_name}` 的 q_set"))?;
        }
    }

    validate_group_tag_uniqueness(config)
}

fn validate_group_name_argument(group_name: &str) -> Result<(), String> {
    validate_non_empty_name(group_name, "组名")
}

fn validate_rename_group_arguments(
    old_group_name: &str,
    new_group_name: &str,
) -> Result<(), String> {
    validate_non_empty_name(old_group_name, "原组名")?;
    validate_non_empty_name(new_group_name, "新组名")?;

    if old_group_name.trim() == new_group_name.trim() {
        return Err("原组名和新组名不能相同".into());
    }

    Ok(())
}

fn format_avc_error(error: anyhow::Error) -> String {
    if let Some(status) = error.downcast_ref::<Status>() {
        format_avc_status(status)
    } else {
        error.to_string()
    }
}

fn format_local_voltage_policy_error(error: anyhow::Error) -> String {
    if error
        .downcast_ref::<Status>()
        .is_some_and(|status| status.code() == Code::Unimplemented)
    {
        return "当前下位机不支持 AVC 就地分时电压策略，请升级下位机。".into();
    }
    format_avc_error(error)
}

fn format_avc_status(status: &Status) -> String {
    let prefix = match status.code() {
        Code::InvalidArgument => "AVC 参数不合法",
        Code::NotFound => "AVC 控制组不存在",
        Code::AlreadyExists => "AVC 控制组已存在",
        Code::FailedPrecondition => "AVC 当前状态不允许执行该操作",
        Code::Unavailable => "AVC 服务不可用",
        Code::DeadlineExceeded => "AVC 请求超时",
        Code::PermissionDenied => "AVC 操作被拒绝",
        _ => "AVC 请求失败",
    };

    let message = status.message().trim();
    if message.is_empty() {
        prefix.to_string()
    } else {
        format!("{prefix}: {message}")
    }
}

#[tauri::command]
pub async fn avc_upsert_group(
    state: State<'_, AppState>,
    config: GroupConfigDto,
    create_only: bool,
) -> Result<GroupInfoDto, String> {
    validate_group_config(&config)?;
    let group_name = config.group_name.clone();
    tracing::info!(
        control = "AVC",
        group_name = %group_name,
        create_only,
        control_mode = config.control_mode,
        calculation_execution_period_seconds = config.calculation_execution_period_seconds,
        command_control_period_seconds = config.command_control_period_seconds,
        "开始保存控制组配置"
    );
    let client = AvcClient::new(&state.conn_manager);
    let group = client
        .upsert_group(config.to_proto(), create_only)
        .await
        .map_err(|status| {
            let error = format_avc_error(status);
            tracing::error!(control = "AVC", group_name = %group_name, error = %error, "保存控制组配置失败");
            error
        })?;
    tracing::info!(control = "AVC", group_name = %group_name, "保存控制组配置完成");
    Ok(group.into())
}

#[tauri::command]
pub async fn avc_rename_group(
    state: State<'_, AppState>,
    old_group_name: String,
    new_group_name: String,
) -> Result<GroupInfoDto, String> {
    validate_rename_group_arguments(&old_group_name, &new_group_name)?;
    tracing::info!(control = "AVC", old_group_name = %old_group_name, new_group_name = %new_group_name, "开始重命名控制组");
    let client = AvcClient::new(&state.conn_manager);
    let group = client
        .rename_group(
            old_group_name.trim().to_string(),
            new_group_name.trim().to_string(),
        )
        .await
        .map_err(|status| {
            let error = format_avc_error(status);
            tracing::error!(control = "AVC", old_group_name = %old_group_name, new_group_name = %new_group_name, error = %error, "重命名控制组失败");
            error
        })?;
    Ok(group.into())
}

#[tauri::command]
pub async fn avc_get_group(
    state: State<'_, AppState>,
    group_name: String,
    summary_only: Option<bool>,
) -> Result<GroupInfoDto, String> {
    validate_group_name_argument(&group_name)?;
    let client = AvcClient::new(&state.conn_manager);
    let group = client
        .get_group_view(group_name.trim().to_string(), summary_only.unwrap_or_default())
        .await
        .map_err(|status| {
            let error = format_avc_error(status);
            tracing::error!(control = "AVC", group_name = %group_name, error = %error, "获取控制组失败");
            error
        })?;
    Ok(group.into())
}

#[tauri::command]
pub async fn avc_set_remote_operation(
    state: State<'_, AppState>,
    group_name: String,
    remote_enabled: bool,
) -> Result<GroupInfoDto, String> {
    validate_group_name_argument(&group_name)?;
    let group = AvcClient::new(&state.conn_manager)
        .set_remote_operation(group_name.trim().to_string(), remote_enabled)
        .await
        .map_err(|error| {
            tracing::warn!(control = "AVC", %group_name, remote_enabled, %error, "切换远方／就地失败");
            error
        })?;
    tracing::info!(control = "AVC", %group_name, remote_enabled, "已确认控制组远方／就地状态");
    Ok(group.into())
}

#[tauri::command]
pub async fn avc_get_local_voltage_policy(
    state: State<'_, AppState>,
    group_name: String,
) -> Result<LocalVoltagePolicyInfoDto, String> {
    validate_group_name_argument(&group_name)?;
    AvcClient::new(&state.conn_manager)
        .get_local_voltage_policy(group_name.trim().to_string())
        .await
        .map(Into::into)
        .map_err(format_local_voltage_policy_error)
}

#[tauri::command]
pub async fn avc_apply_local_voltage_policy(
    state: State<'_, AppState>,
    group_name: String,
    policy: LocalVoltagePolicyDto,
) -> Result<LocalVoltagePolicyInfoDto, String> {
    validate_group_name_argument(&group_name)?;
    AvcClient::new(&state.conn_manager)
        .apply_local_voltage_policy(group_name.trim().to_string(), policy.into())
        .await
        .map(Into::into)
        .map_err(format_local_voltage_policy_error)
}

#[tauri::command]
pub async fn avc_list_groups(
    state: State<'_, AppState>,
    summary_only: Option<bool>,
) -> Result<Vec<GroupInfoDto>, String> {
    let client = AvcClient::new(&state.conn_manager);
    let summary_only = summary_only.unwrap_or_default();
    let groups = if summary_only {
        client.list_group_summaries().await
    } else {
        client.list_groups().await
    }
    .map_err(|status| {
        let error = format_avc_error(status);
        tracing::error!(control = "AVC", error = %error, "获取控制组列表失败");
        error
    })?;
    tracing::info!(
        control = "AVC",
        group_count = groups.groups.len(),
        summary_only,
        "获取控制组列表完成"
    );
    Ok(groups.groups.into_iter().map(Into::into).collect())
}

#[tauri::command]
pub async fn avc_delete_group(
    state: State<'_, AppState>,
    group_name: String,
) -> Result<(), String> {
    validate_group_name_argument(&group_name)?;
    tracing::info!(control = "AVC", group_name = %group_name, "开始删除控制组");
    let client = AvcClient::new(&state.conn_manager);
    client
        .delete_group(group_name.trim().to_string())
        .await
        .map_err(|status| {
            let error = format_avc_error(status);
            tracing::error!(control = "AVC", group_name = %group_name, error = %error, "删除控制组失败");
            error
        })?;
    tracing::info!(control = "AVC", group_name = %group_name, "删除控制组完成");
    Ok(())
}

#[tauri::command]
pub async fn avc_start_group(state: State<'_, AppState>, group_name: String) -> Result<(), String> {
    validate_group_name_argument(&group_name)?;
    tracing::info!(control = "AVC", group_name = %group_name, "开始启动控制组");
    let client = AvcClient::new(&state.conn_manager);
    client
        .start_group(group_name.trim().to_string())
        .await
        .map_err(|status| {
            let error = format_avc_error(status);
            tracing::error!(control = "AVC", group_name = %group_name, error = %error, "启动控制组失败");
            error
        })?;
    tracing::info!(control = "AVC", group_name = %group_name, "启动控制组请求完成");
    Ok(())
}

#[tauri::command]
pub async fn avc_stop_group(state: State<'_, AppState>, group_name: String) -> Result<(), String> {
    validate_group_name_argument(&group_name)?;
    tracing::info!(control = "AVC", group_name = %group_name, "开始停止控制组");
    let client = AvcClient::new(&state.conn_manager);
    client
        .stop_group(group_name.trim().to_string())
        .await
        .map_err(|status| {
            let error = format_avc_error(status);
            tracing::error!(control = "AVC", group_name = %group_name, error = %error, "停止控制组失败");
            error
        })?;
    tracing::info!(control = "AVC", group_name = %group_name, "停止控制组请求完成");
    Ok(())
}

#[cfg(test)]
mod tests {
    // 零成员摘要与旧下位机完整配置有不同含义，旧设备仍从成员数组取数量。
    #[test]
    fn group_dto_marks_only_explicit_summaries() {
        let summary = super::GroupInfoDto::from(super::GroupInfo {
            summary_member_count: Some(0),
            config: Some(super::GroupConfig {
                group_name: "就地".into(),
                voltage_meas: Some(super::SignalSpec { unit: "kV".into(), ..Default::default() }),
                ..Default::default()
            }),
            remote_enabled: true,
            ..Default::default()
        });
        assert!(summary.summary_only);
        assert_eq!(summary.member_count, 0);
        assert!(summary.remote_enabled);
        let config = summary.config.unwrap();
        assert_eq!(config.group_name, "就地");
        assert_eq!(config.voltage_meas.unwrap().unit, "kV");
        let full = super::GroupInfoDto::from(super::GroupInfo {
            config: Some(super::GroupConfig {
                members: vec![Default::default(), Default::default()],
                ..Default::default()
            }),
            ..Default::default()
        });
        assert!(!full.summary_only);
        assert_eq!(full.member_count, 2);
    }

    use super::{
        format_local_voltage_policy_error, validate_group_config, GroupConfigDto, LocalVoltagePolicy,
        LocalVoltagePolicyDto, LocalVoltagePolicyInfo, LocalVoltagePolicyInfoDto,
    };
    use tonic::Status;

    #[test]
    fn local_voltage_policy_transport_preserves_decimal_text_and_band_zero() {
        let policy = serde_json::json!({
            "bands": [{
                "start_minute": 0,
                "end_minute": 1440,
                "lower_voltage": "228.00000000000000000001",
                "upper_voltage": "235"
            }],
            "kp": "2.00",
            "measurement_resolution": "0.1",
            "manual_margin": ""
        });
        let request: LocalVoltagePolicyDto = serde_json::from_value(policy.clone()).unwrap();
        let response = LocalVoltagePolicyInfoDto::from(LocalVoltagePolicyInfo {
            policy: Some(LocalVoltagePolicy::from(request)),
            state: 4,
            active_band_index: Some(0),
            ..Default::default()
        });
        let json = serde_json::to_value(response).unwrap();

        assert_eq!(json["policy"], policy);
        assert_eq!(json["state"], 4);
        assert_eq!(json["active_band_index"], 0);
    }

    #[test]
    fn local_voltage_policy_transport_omits_absent_fields() {
        let response = LocalVoltagePolicyInfoDto::from(LocalVoltagePolicyInfo::default());
        let json = serde_json::to_value(response).unwrap();

        assert!(json.get("policy").is_none());
        assert!(json.get("active_band_index").is_none());
    }

    #[test]
    fn local_voltage_policy_unimplemented_suggests_upgrade() {
        assert!(format_local_voltage_policy_error(Status::unimplemented("").into())
            .contains("请升级下位机"));
        assert!(format_local_voltage_policy_error(Status::not_found("").into())
            .contains("控制组不存在"));
    }

    #[test]
    fn voltage_command_supports_cyclic_control() {
        let config: GroupConfigDto = serde_json::from_value(serde_json::json!({
            "group_name": "avc_voltage",
            "control_mode": 2,
            "calculation_execution_period_seconds": 1.0,
            "command_control_period_seconds": 4.0,
            "voltage_meas": { "tag": "bus_voltage", "unit": "V", "scale": 1.0, "offset": 0.0 },
            "voltage_cmd": { "tag": "voltage_target", "unit": "V", "scale": 1.0, "offset": 0.0 },
            "voltage_control": { "kp": 2.0, "deadband": 0.5 },
            "members": [{
                "member_name": "inverter",
                "controllable": true,
                "weight": 1.0,
                "q_min_kvar": 0.0,
                "q_max_kvar": 100.0,
                "q_set": {
                    "signal": { "tag": "inverter_q_target", "unit": "kVar", "scale": 1.0, "offset": 0.0 },
                    "mode": 1,
                    "delta_base": 0,
                    "base_tag": ""
                }
            }]
        }))
        .expect("定压周期分配配置应能反序列化");

        validate_group_config(&config).expect("定压命令应允许使用周期分配");

        let restored = GroupConfigDto::from(config.to_proto());
        assert_eq!(restored.control_mode, 2);
        assert_eq!(restored.calculation_execution_period_seconds, 1.0);
        assert_eq!(restored.command_control_period_seconds, 4.0);
        assert!(restored.q_total_cmd.is_none());
        assert_eq!(
            restored.voltage_cmd.expect("应保留目标电压命令").tag,
            "voltage_target"
        );
        let voltage_control = restored.voltage_control.expect("应保留电压控制参数");
        assert_eq!(voltage_control.kp, 2.0);
        assert_eq!(voltage_control.deadband, 0.5);
    }
}
