//! 在线手动写入只使用已确认连接的 ModbusRTU 执行器，不修改点表、链路或数据总线路由。
use std::{future::Future, time::Duration};

use serde::{Deserialize, Serialize};
use tauri::State;
use tonic::{Code, Request, Response, Status};

use super::modbus_rtu::{ModbusLinkConfigDto, ModbusPointDto};
use super::modbus_templates::valid_decimal;
use crate::grpc::{
    connection::{ConnectionManager, RuntimeRefreshSnapshot},
    modbus_rtu::ModbusRtuClient,
};
use crate::platform_auth::PlatformAuthManager;
use crate::proto::{
    data_center_proto::{
        command_executor_client::CommandExecutorClient, point_value::Kind, CommandStatus, Endpoint,
        ExecuteCommandRequest, ExecuteCommandResponse, PointValue, Quality,
    },
    modbus_rtu_proto as rtu,
};
use crate::state::AppState;

#[cfg(test)]
#[path = "modbus_rtu_write_tests.rs"]
mod tests;

const MODULE: &str = "ModbusRTU";
const CHANGED: &str = "登录状态、设备、连接或点表已变化，请刷新后重新确认";
// 普通写与同口轮询串行排队。此处仅限制上位机等待时间，超时不能推断为未执行。
const WRITE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
pub struct ModbusRtuWriteInput {
    runtime_generation: String,
    conn_id: u32,
    expected_config: ModbusLinkConfigDto,
    expected_revision: String,
    point: ModbusPointDto,
    engineering_value: String,
}

#[derive(Debug, Serialize)]
pub struct ModbusRtuWriteResult {
    status: &'static str,
    reason: String,
    request_id: String,
}

impl ModbusRtuWriteInput {
    fn value(&self, point: &rtu::Point) -> Result<Kind, String> {
        use rtu::DataType::{Bool, Int16, Int32, Uint16, Uint32};
        use rtu::FunctionCode::{
            FunctionWriteMultipleRegisters, FunctionWriteSingleCoil, FunctionWriteSingleRegister,
        };
        if point.bit_index.is_some() || point.enum_value.is_some() {
            return Err("位索引和枚举点不允许手动写入".into());
        }
        // reg_count=0 使用下位机按类型推导的默认长度。
        match (point.function(), point.r#type(), point.reg_count) {
            (FunctionWriteSingleCoil | FunctionWriteSingleRegister, Bool, 0 | 1) => self
                .engineering_value
                .parse::<bool>()
                .map(Kind::BoolValue)
                .map_err(|_| "布尔写点只能设置 true 或 false".into()),
            (FunctionWriteSingleRegister | FunctionWriteMultipleRegisters, Uint16 | Int16, 0 | 1)
            | (FunctionWriteMultipleRegisters, Uint32 | Int32, 0 | 2) => {
                if !valid_decimal(&self.engineering_value, true) {
                    return Err("工程量不是可精确表示的十进制数，请检查格式及小数位数".into());
                }
                Ok(Kind::DecimalValue(self.engineering_value.clone()))
            }
            _ => Err("目标点不是支持的 Modbus RTU 可写点".into()),
        }
    }

    fn command(
        &self,
        link: &rtu::LinkInfo,
        table: &rtu::PointTable,
    ) -> Result<ExecuteCommandRequest, String> {
        let name = &self.expected_config.conn_name;
        if self.conn_id == 0
            || name.trim().is_empty()
            || self.point.tag.trim().is_empty()
            || link.conn_id != self.conn_id
            || link.config.as_ref() != Some(&self.expected_config.to_proto())
            || table.conn_name != *name
            || self.expected_revision != table.revision.to_string()
        {
            return Err(CHANGED.into());
        }
        if link.state() != rtu::LinkState::Running {
            return Err("目标连接未运行，请先确认连接状态".into());
        }
        if !(1..=247).contains(&self.expected_config.device_id) {
            return Err("从站地址应为 1 至 247".into());
        }
        // 旧设备的版本号恒为 0，也必须逐字段核对现场点，不能只凭同名标签下发。
        let mut matching = table.points.iter().filter(|p| p.tag == self.point.tag);
        let point = matching.next().ok_or(CHANGED)?;
        if matching.next().is_some() || point != &self.point.to_proto() {
            return Err(CHANGED.into());
        }
        let kind = self.value(point)?;
        let mut bytes = [0_u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| "无法生成写入请求标识")?;
        Ok(ExecuteCommandRequest {
            dst: Some(Endpoint {
                module_name: MODULE.into(),
                conn_name: name.clone(),
                conn_id: link.conn_id,
                tag: point.tag.clone(),
            }),
            value: Some(PointValue { kind: Some(kind) }),
            quality: Quality::Good as i32,
            request_id: format!("MskDSPUpper:{:032x}", u128::from_be_bytes(bytes)),
            timeout_ms: WRITE_TIMEOUT.as_millis() as u32,
            ..Default::default()
        })
    }
}

fn target_current(manager: &ConnectionManager, snapshot: &RuntimeRefreshSnapshot) -> bool {
    manager.runtime_refresh_is_current(snapshot)
        && (snapshot.connection.is_remote()
            || manager.get_module_addr(MODULE) == snapshot.connection.get_module_addr(MODULE))
}

// 发送前失效可以确定未发送。发送后目标切换、网络错误或应答错位均禁止自动重试。
async fn send_once<F>(
    command: ExecuteCommandRequest,
    current: impl Fn() -> bool,
    send: impl FnOnce(Request<ExecuteCommandRequest>) -> F,
) -> ModbusRtuWriteResult
where
    F: Future<Output = Result<Response<ExecuteCommandResponse>, Status>>,
{
    let request_id = command.request_id.clone();
    let dst = command.dst.clone();
    let result = |status: &'static str, reason: String| ModbusRtuWriteResult {
        status,
        reason,
        request_id: request_id.clone(),
    };
    let unknown = |reason: &str| {
        result("unknown", format!("{reason}，写入结果未确认，请先核实设备"))
    };
    let mut request = Request::new(command);
    request.set_timeout(WRITE_TIMEOUT);
    if !current() {
        return result("not_sent", CHANGED.into());
    }
    let reply = tokio::time::timeout(WRITE_TIMEOUT, send(request)).await;
    if !current() {
        return unknown("下发后登录状态或设备连接已变化");
    }
    let response = match reply {
        Err(_) => return unknown("等待写入应答超时"),
        Ok(Err(error)) if error.code() == Code::DeadlineExceeded => {
            return unknown("等待写入应答超时");
        }
        Ok(Err(error)) if error.code() == Code::Unimplemented => {
            return result("not_sent", "当前下位机不支持手动写入".into());
        }
        Ok(Err(error)) if error.code() == Code::InvalidArgument => {
            return result("rejected", format!("下位机拒绝参数：{}", error.message()));
        }
        Ok(Err(error)) => return unknown(&format!("写入通信异常：{}", error.message())),
        Ok(Ok(response)) => response.into_inner(),
    };
    if response.dst != dst {
        return unknown("写入应答与目标点不符");
    }
    match response.status() {
        CommandStatus::CommandAccepted => result("accepted", response.reason),
        CommandStatus::CommandRejected => result("rejected", response.reason),
        CommandStatus::CommandTimeout if response.reason.is_empty() => unknown("下位机写入超时"),
        _ if response.reason.is_empty() => unknown("下位机未明确确认写入"),
        _ => unknown(&response.reason),
    }
}

async fn execute(
    manager: &ConnectionManager,
    auth: &PlatformAuthManager,
    input: &ModbusRtuWriteInput,
) -> Result<ModbusRtuWriteResult, String> {
    let (_, _, auth_generation) = auth.remote_credentials()?;
    let snapshot = manager.runtime_operation_snapshot()?;
    if input.runtime_generation != snapshot.generation().to_string() {
        return Err(CHANGED.into());
    }
    let connection = &snapshot.connection;
    let budget = Duration::from_secs(if connection.is_remote() { 35 } else { 5 });
    let (command, channel) = tokio::time::timeout(budget, async {
        let name = &input.expected_config.conn_name;
        let client = ModbusRtuClient::new(connection);
        let (link, table) = tokio::try_join!(
            client.get_link(name.clone()),
            client.get_point_table(name.clone())
        )
        .map_err(|error| format!("读取连接和点表失败：{error}"))?;
        let command = input.command(&link, &table)?;
        let channel = connection
            .module_channel(MODULE)
            .await
            .map_err(|error| format!("连接 Modbus RTU 失败：{error}"))?;
        Ok::<_, String>((command, channel))
    })
    .await
    .map_err(|_| "写入前核对目标超时")??;
    let mut client = CommandExecutorClient::new(channel);
    Ok(send_once(
        command,
        || auth.remote_generation_valid(auth_generation) && target_current(manager, &snapshot),
        |wire| async move { client.execute_command(wire).await },
    )
    .await)
}

#[tauri::command]
pub async fn modbus_rtu_write_point(
    state: State<'_, AppState>,
    input: ModbusRtuWriteInput,
) -> Result<ModbusRtuWriteResult, String> {
    let receipt = execute(&state.conn_manager, &state.platform_auth, &input)
        .await
        .unwrap_or_else(|reason| ModbusRtuWriteResult {
            status: "not_sent",
            reason,
            request_id: String::new(),
        });
    tracing::info!(
        conn_name = %input.expected_config.conn_name, conn_id = input.conn_id,
        tag = %input.point.tag, address = input.point.address, function = input.point.function,
        request_id = %receipt.request_id, status = receipt.status, reason = %receipt.reason,
        "Modbus RTU 手动写入返回"
    );
    Ok(receipt)
}
