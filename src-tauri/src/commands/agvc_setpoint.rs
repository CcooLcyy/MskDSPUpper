//! 仅允许确认过的控制组数值命令。远方／就地切换仍走各自的控制点。
use std::{future::Future, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::State;
use tonic::{Code, Request, Response, Status};

use crate::grpc::{
    agc::AgcClient,
    avc::AvcClient,
    connection::{ConnectionManager, RuntimeRefreshSnapshot},
};
use crate::proto::{
    agc_proto as agc, avc_proto as avc,
    data_center_proto::{
        agvc_setpoint_spec::Kind, data_center_service_client::DataCenterServiceClient,
        AgvcSetpointRequest, AgvcSetpointSpec, CommandStatus, Endpoint, ExecuteCommandResponse,
    },
};
use crate::state::AppState;

#[cfg(test)]
#[path = "agvc_setpoint_tests.rs"]
mod tests;

const CHANGED: &str = "控制组或调节参数已变化，未下发指令，请刷新后重新确认";
// 对齐 IEC104 同步命令的上游截止时间，覆盖 DataCenter 的 8 秒目标调用预算。
const COMMAND_TIMEOUT: Duration = Duration::from_secs(9);

#[derive(Deserialize)]
pub struct AgvcSetpointInput {
    module_name: String,
    group_name: String,
    conn_id: u32,
    tag: String,
    kind: String,
    delta: bool,
    delta_base: u32,
    base_tag: String,
    unit: String,
    scale_decimal: String,
    offset_decimal: String,
    control_mode: u32,
    engineering_value_decimal: String,
}

#[derive(Debug, Default, Serialize)]
pub struct AgvcSetpointResult {
    status: &'static str,
    reason: String,
    request_id: String,
    reject_code: i32,
    requested_value_decimal: String,
    accepted_value_decimal: String,
    lower_limit_decimal: String,
    upper_limit_decimal: String,
}

// 有精确配置时直接比较原文。旧配置只有 double，兼容页面对极小值使用的科学计数法。
fn same_number(expected: &str, decimal: &str, legacy: f64) -> bool {
    if !decimal.is_empty() {
        return expected == decimal;
    }
    if legacy == 0.0 {
        return expected == "0";
    }
    legacy.is_finite()
        && (expected == legacy.to_string() || expected.replace("e+", "e") == format!("{legacy:e}"))
}

impl AgvcSetpointInput {
    fn check_group(
        &self,
        conn_id: u32,
        running: bool,
        enabled: bool,
        remote: bool,
    ) -> Result<(), String> {
        if conn_id == 0 || self.conn_id != conn_id {
            return Err(CHANGED.into());
        }
        if !running || !enabled || !remote {
            return Err("控制组必须运行、功能投入并允许远方操作，未下发指令".into());
        }
        Ok(())
    }

    fn same_mode(&self, mode: i32, delta_base: i32, base_tag: &str) -> bool {
        // AGC 和 AVC 的功率命令沿用相同的模式及基准编号，未指定模式按绝对值处理。
        let Ok(mode) = agc::ValueMode::try_from(mode) else {
            return false;
        };
        let delta = mode == agc::ValueMode::Delta;
        let base = if delta { delta_base } else { 0 };
        let tag = match agc::DeltaBase::try_from(base) {
            Ok(agc::DeltaBase::BaseTag) if base_tag.trim().is_empty() => return false,
            Ok(agc::DeltaBase::BaseTag) => base_tag,
            Ok(_) => "",
            Err(_) => return false,
        };
        self.delta == delta && self.delta_base == base as u32 && self.base_tag == tag
    }

    fn agc_request(self, group: &agc::GroupInfo) -> Result<AgvcSetpointRequest, String> {
        self.check_group(
            group.conn_id,
            group.state() == agc::GroupState::Running,
            group.function_enabled,
            group.remote_enabled,
        )?;
        let config = group.config.as_ref().ok_or(CHANGED)?;
        let command = config.p_cmd.as_ref().ok_or(CHANGED)?;
        let signal = command.signal.as_ref().ok_or(CHANGED)?;
        if self.module_name != "AGC"
            || self.kind != "active_power"
            || self.group_name != config.group_name
            || self.control_mode != config.control_mode as u32
            || !self.same_mode(command.mode, command.delta_base, &command.base_tag)
            || self.tag != signal.tag
            || self.unit != signal.unit
            || !same_number(&self.scale_decimal, &signal.scale_decimal, signal.scale)
            || !same_number(&self.offset_decimal, &signal.offset_decimal, signal.offset)
        {
            return Err(CHANGED.into());
        }
        self.request(Kind::ActivePower)
    }

    fn avc_request(self, group: &avc::GroupInfo) -> Result<AgvcSetpointRequest, String> {
        use avc::group_config::Command;
        self.check_group(
            group.conn_id,
            group.state() == avc::GroupState::Running,
            group.function_enabled,
            group.remote_enabled,
        )?;
        let config = group.config.as_ref().ok_or(CHANGED)?;
        let (kind, signal) = match config.command.as_ref() {
            Some(Command::VoltageCmd(signal))
                if self.kind == "voltage"
                    && self.same_mode(avc::ValueMode::Absolute as i32, 0, "") =>
            {
                (Kind::Voltage, signal)
            }
            Some(Command::QTotalCmd(command))
                if self.kind == "reactive_power"
                    && self.same_mode(command.mode, command.delta_base, &command.base_tag) =>
            {
                (Kind::ReactivePower, command.signal.as_ref().ok_or(CHANGED)?)
            }
            _ => return Err(CHANGED.into()),
        };
        if self.module_name != "AVC"
            || self.group_name != config.group_name
            || self.control_mode != config.control_mode as u32
            || self.tag != signal.tag
            || self.unit != signal.unit
            || !same_number(&self.scale_decimal, &signal.scale_decimal, signal.scale)
            || !same_number(&self.offset_decimal, &signal.offset_decimal, signal.offset)
        {
            return Err(CHANGED.into());
        }
        self.request(kind)
    }

    fn request(self, kind: Kind) -> Result<AgvcSetpointRequest, String> {
        let mut bytes = [0_u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| "生成调节请求标识失败，未下发指令")?;
        Ok(AgvcSetpointRequest {
            request_id: format!("MskDSPUpper:{:032x}", u128::from_be_bytes(bytes)),
            dst: Some(Endpoint {
                module_name: self.module_name,
                conn_name: self.group_name,
                conn_id: self.conn_id,
                tag: self.tag,
            }),
            spec: Some(AgvcSetpointSpec {
                kind: kind as i32,
                delta: self.delta,
                delta_base: self.delta_base,
                base_tag: self.base_tag,
                unit: self.unit,
                scale_decimal: self.scale_decimal,
                offset_decimal: self.offset_decimal,
                control_mode: self.control_mode,
            }),
            engineering_value_decimal: self.engineering_value_decimal,
        })
    }
}

fn target_current(
    manager: &ConnectionManager,
    snapshot: &RuntimeRefreshSnapshot,
    module: &str,
) -> bool {
    manager.runtime_refresh_is_current(snapshot)
        && (snapshot.connection.is_remote()
            || [module, "DataCenter"].into_iter().all(|name| {
                manager.get_module_addr(name) == snapshot.connection.get_module_addr(name)
            }))
}

// 写操作不能沿用只读请求的重试和降级。发出后连接切换、超时或回执异常均保留未知状态。
async fn send_once<F>(
    command: AgvcSetpointRequest,
    current: impl Fn() -> bool,
    send: impl FnOnce(Request<AgvcSetpointRequest>) -> F,
) -> Result<AgvcSetpointResult, String>
where
    F: Future<Output = Result<Response<ExecuteCommandResponse>, Status>>,
{
    let request_id = command.request_id.clone();
    let dst = command.dst.clone();
    let mut wire = Request::new(command);
    wire.set_timeout(COMMAND_TIMEOUT);
    if !current() {
        return Err("设备连接已变化，未下发调节指令，请刷新控制组".into());
    }
    let reply = tokio::time::timeout(COMMAND_TIMEOUT, send(wire)).await;
    let unknown = |reason: &str| AgvcSetpointResult {
        status: "unknown",
        reason: format!("{reason}，调节结果未确认，请先核实当前目标和实测值"),
        request_id: request_id.clone(),
        ..Default::default()
    };
    if !current() {
        return Ok(unknown("下发后设备连接已变化"));
    }
    let response = match reply {
        Err(_) => return Ok(unknown("等待调节回执超时")),
        Ok(Err(error)) if error.code() == Code::Unimplemented => {
            return Err("当前下位机不支持上位机远方调节，请升级下位机".into());
        }
        Ok(Err(error)) if error.code() == Code::InvalidArgument => {
            return Ok(AgvcSetpointResult {
                status: "rejected",
                reason: format!("下位机拒绝调节参数：{}", error.message()),
                request_id,
                ..Default::default()
            });
        }
        Ok(Err(error)) => return Ok(unknown(&format!("调节通信异常：{}", error.message()))),
        Ok(Ok(response)) => response.into_inner(),
    };
    if response.dst != dst {
        return Ok(unknown("调节回执与目标控制组不符"));
    }
    let status = match response.status() {
        CommandStatus::CommandAccepted => "accepted",
        CommandStatus::CommandRejected => "rejected",
        _ if response.reason.is_empty() => return Ok(unknown("下位机未返回明确的受理结果")),
        _ => return Ok(unknown(&response.reason)),
    };
    Ok(AgvcSetpointResult {
        status,
        reason: response.reason,
        request_id,
        reject_code: response.reject_code,
        requested_value_decimal: response.requested_value_decimal,
        accepted_value_decimal: response.accepted_value_decimal,
        lower_limit_decimal: response.lower_limit_decimal,
        upper_limit_decimal: response.upper_limit_decimal,
    })
}

async fn execute(
    manager: &ConnectionManager,
    input: AgvcSetpointInput,
) -> Result<AgvcSetpointResult, String> {
    let module = match input.module_name.as_str() {
        "AGC" => "AGC",
        "AVC" => "AVC",
        _ => return Err("仅支持 AGC 和 AVC 控制组调节".into()),
    };
    if input.group_name.trim().is_empty()
        || input.tag.trim().is_empty()
        || input.engineering_value_decimal.trim().is_empty()
    {
        return Err("调节指令缺少控制组、命令点或工程量".into());
    }
    let snapshot = manager.runtime_operation_snapshot().map_err(|_| CHANGED)?;
    let connection = &snapshot.connection;
    // 平台远程设备需要分别建立控制模块与数据中心隧道，建连不占用命令本身的超时。
    let budget = Duration::from_secs(if connection.is_remote() { 35 } else { 5 });
    let (request, channel) = tokio::time::timeout(budget, async {
        let channel = connection
            .module_channel("DataCenter")
            .await
            .map_err(|error| format!("无法连接数据中心，未下发调节指令：{error}"))?;
        let name = input.group_name.clone();
        let read_error = |error| format!("无法核对控制组，未下发调节指令：{error}");
        let request = if module == "AGC" {
            let group = AgcClient::new(connection)
                .get_group(name)
                .await
                .map_err(read_error)?;
            input.agc_request(&group)?
        } else {
            let group = AvcClient::new(connection)
                .get_group(name)
                .await
                .map_err(read_error)?;
            input.avc_request(&group)?
        };
        Ok::<_, String>((request, channel))
    })
    .await
    .map_err(|_| "调节前连接或读取控制组超时，未下发指令")??;
    let mut client = DataCenterServiceClient::new(channel);
    send_once(
        request,
        || target_current(manager, &snapshot, module),
        |wire| async move { client.execute_agvc_setpoint(wire).await },
    )
    .await
}

#[tauri::command]
pub async fn execute_agvc_setpoint(
    state: State<'_, AppState>,
    input: AgvcSetpointInput,
) -> Result<AgvcSetpointResult, String> {
    let module = input.module_name.clone();
    let group = input.group_name.clone();
    let result = execute(&state.conn_manager, input).await;
    match &result {
        Ok(receipt) => tracing::info!(%module, %group, request_id = %receipt.request_id,
            status = receipt.status, reason = %receipt.reason, "上位机远方调节返回"),
        Err(error) => tracing::warn!(%module, %group, %error, "上位机远方调节未提交"),
    }
    result
}
