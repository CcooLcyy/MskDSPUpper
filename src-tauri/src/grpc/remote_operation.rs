use std::future::Future;
use std::time::Duration;

use tonic::transport::Channel;
use tonic::{Code, Request, Status};

use crate::grpc::connection::ConnectionManager;
use crate::proto::data_center_proto::{
    command_executor_client::CommandExecutorClient, point_value, CommandStatus, Endpoint,
    ExecuteCommandRequest, PointValue,
};

const RPC_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn set_remote_operation<T, F>(
    manager: &ConnectionManager,
    module: &'static str,
    tag: &'static str,
    group_name: String,
    remote_enabled: bool,
    get_group: impl Fn(Channel, Request<String>) -> F,
) -> Result<T, String>
where
    F: Future<Output = Result<(T, Option<bool>), Status>>,
{
    if group_name.trim().is_empty() {
        return Err("控制组名称不能为空".into());
    }

    let snapshot = manager
        .runtime_operation_snapshot()
        .map_err(|_| "设备连接已变化，请刷新控制组后再切换远方／就地".to_string())?;
    let channel = tokio::time::timeout(RPC_TIMEOUT, snapshot.connection.module_channel(module))
        .await
        .map_err(|_| format!("连接 {module} 模块超时，未发送切换命令"))?
        .map_err(|error| format!("无法连接 {module} 模块，未发送切换命令：{error}"))?;
    let group_request = || {
        let mut request = Request::new(group_name.clone());
        request.set_timeout(RPC_TIMEOUT);
        request
    };
    // 旧版执行器可能把同名的普通目标点接收为数值命令，先确认这个点是内建切换点。
    let (_, current_mode) =
        tokio::time::timeout(RPC_TIMEOUT, get_group(channel.clone(), group_request()))
            .await
            .map_err(|_| "读取控制组超时，未发送切换命令".to_string())?
            .map_err(|status| format!("未能读取控制组，未发送切换命令。{}", status.message()))?;
    if current_mode.is_none() {
        return Err("当前下位机不支持此控制组的远方／就地切换".into());
    }
    if !manager.runtime_refresh_is_current(&snapshot) {
        return Err("设备连接已变化，请刷新控制组后再切换远方／就地".into());
    }

    let mut request = Request::new(ExecuteCommandRequest {
        dst: Some(Endpoint {
            module_name: module.into(),
            conn_name: group_name.clone(),
            tag: tag.into(),
            ..Default::default()
        }),
        value: Some(PointValue {
            kind: Some(point_value::Kind::BoolValue(remote_enabled)),
        }),
        ..Default::default()
    });
    request.set_timeout(RPC_TIMEOUT);
    let mut executor = CommandExecutorClient::new(channel.clone());
    let response = tokio::time::timeout(RPC_TIMEOUT, executor.execute_command(request))
        .await
        .map_err(|_| "切换命令超时，结果未确认，请先刷新控制组".to_string())?
        .map_err(|status| match status.code() {
            Code::Unimplemented => "当前下位机不支持远方／就地切换".into(),
            Code::DeadlineExceeded => "切换命令超时，结果未确认，请先刷新控制组".into(),
            _ => format!("无法确认切换结果，请先刷新控制组：{}", status.message()),
        })?
        .into_inner();
    match CommandStatus::try_from(response.status) {
        Ok(CommandStatus::CommandAccepted) => {}
        Ok(CommandStatus::CommandRejected) => {
            return Err(format!("下位机拒绝切换远方／就地：{}", response.reason));
        }
        Ok(CommandStatus::CommandTimeout) => {
            return Err("切换命令超时，结果未确认，请先刷新控制组".into());
        }
        _ => {
            return Err(format!("下位机未确认切换结果，请先刷新控制组：{}", response.reason));
        }
    }
    if !manager.runtime_refresh_is_current(&snapshot) {
        return Err("原设备已接受切换命令，设备连接已变化，请刷新控制组".into());
    }

    let (group, actual_mode) = tokio::time::timeout(RPC_TIMEOUT, get_group(channel, group_request()))
        .await
        .map_err(|_| "下位机已接受切换命令，状态回读超时，请刷新控制组".to_string())?
        .map_err(|status| format!("下位机已接受切换命令，状态回读失败。{}", status.message()))?;
    if !manager.runtime_refresh_is_current(&snapshot) {
        return Err("原设备已接受切换命令，设备连接已变化，请刷新控制组".into());
    }
    let actual_remote_enabled = actual_mode
        .ok_or_else(|| "下位机已接受切换命令，回读未确认远方／就地状态，请刷新控制组".to_string())?;
    if actual_remote_enabled != remote_enabled {
        let actual_mode = if actual_remote_enabled { "远方" } else { "就地" };
        return Err(format!("下位机已接受切换命令，回读状态为{actual_mode}，与请求不一致"));
    }
    Ok(group)
}
