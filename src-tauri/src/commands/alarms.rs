use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;
use tonic::{transport::Channel, Code, Request, Status};

use crate::grpc::connection::ConnectionTarget;
use crate::proto::alarm_proto::{
    alarm_service_client::AlarmServiceClient, AcknowledgeAlarmRequest, AlarmRecord,
    ListAlarmsRequest,
};
use crate::state::AppState;

const TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Debug, Serialize)]
pub struct AlarmError {
    code: &'static str,
    message: String,
}

impl AlarmError {
    fn request(message: impl Into<String>) -> Self {
        Self {
            code: "request_failed",
            message: message.into(),
        }
    }

    fn target_changed() -> Self {
        Self {
            code: "target_changed",
            message: "设备连接已变化，请刷新后重试".into(),
        }
    }
}

impl From<Status> for AlarmError {
    fn from(status: Status) -> Self {
        if status.code() == Code::Unimplemented {
            return Self {
                code: "unsupported",
                message: "当前下位机版本暂不支持告警日志".into(),
            };
        }
        tracing::warn!(code = ?status.code(), message = %status.message(), "告警请求失败");
        Self::request(status.to_string())
    }
}

// Protobuf uint64 使用字符串跨 IPC 传输，避免 JavaScript 数值截断告警编号和分页游标。
#[derive(Serialize)]
pub struct AlarmDto {
    id: String,
    module: String,
    connection: String,
    kind: i32,
    opened_at_ms: i64,
    last_at_ms: i64,
    occurrences: String,
    detail: String,
    closed_at_ms: i64,
    end_reason: i32,
    acknowledged_at_ms: i64,
    acknowledged_by: String,
}

impl From<AlarmRecord> for AlarmDto {
    fn from(record: AlarmRecord) -> Self {
        Self {
            id: record.id.to_string(),
            module: record.module,
            connection: record.connection,
            kind: record.kind,
            opened_at_ms: record.opened_at_ms,
            last_at_ms: record.last_at_ms,
            occurrences: record.occurrences.to_string(),
            detail: record.detail,
            closed_at_ms: record.closed_at_ms,
            end_reason: record.end_reason,
            acknowledged_at_ms: record.acknowledged_at_ms,
            acknowledged_by: record.acknowledged_by,
        }
    }
}

#[derive(Deserialize)]
pub struct AlarmQuery {
    active_only: bool,
    module: String,
    from_ms: i64,
    to_ms: i64,
    before_id: Option<String>,
    limit: u32,
}

#[derive(Serialize)]
pub struct AlarmPage {
    alarms: Vec<AlarmDto>,
    next_before_id: Option<String>,
    target_revision: String,
    target_label: String,
}

fn check_target(target: &ConnectionTarget) -> Result<(), AlarmError> {
    if *target.changes.borrow() != target.revision {
        return Err(AlarmError::target_changed());
    }
    Ok(())
}

async fn alarm_client(
    state: &AppState,
    target: &ConnectionTarget,
) -> Result<AlarmServiceClient<Channel>, AlarmError> {
    let channel = tokio::time::timeout(TIMEOUT, state.conn_manager.manager_channel()).await;
    check_target(target)?;
    let channel = channel
        .map_err(|_| AlarmError::request("连接下位机告警服务超时"))?
        .map_err(|error| AlarmError::request(error.to_string()))?;
    Ok(AlarmServiceClient::new(channel))
}

#[tauri::command]
pub async fn list_alarms(
    state: State<'_, AppState>,
    query: AlarmQuery,
    target_revision: Option<String>,
) -> Result<AlarmPage, AlarmError> {
    let target = state.conn_manager.connection_target();
    let revision = target.revision.to_string();
    if target_revision.is_some_and(|expected| expected != revision) {
        return Err(AlarmError::target_changed());
    }
    let before_id = query
        .before_id
        .as_deref()
        .unwrap_or("0")
        .parse()
        .map_err(|_| AlarmError::request("告警分页游标无效"))?;
    let query = ListAlarmsRequest {
        active_only: query.active_only,
        module: query.module,
        from_ms: query.from_ms,
        to_ms: query.to_ms,
        before_id,
        limit: query.limit,
    };
    let response = if target.remote.is_some() {
        let result = crate::grpc::read::read_only(
            &state.conn_manager, "ModuleManager", "ListAlarms", query,
            |channel, query| async move { AlarmServiceClient::new(channel).list_alarms(query).await },
        ).await;
        check_target(&target)?;
        result.map_err(|error| match error.downcast::<Status>() {
            Ok(status) => AlarmError::from(status),
            Err(error) => AlarmError::request(error.to_string()),
        })?
    } else {
        let mut request = Request::new(query);
        request.set_timeout(TIMEOUT);
        let mut client = alarm_client(&state, &target).await?;
        let result = tokio::time::timeout(TIMEOUT, client.list_alarms(request)).await;
        check_target(&target)?;
        result.map_err(|_| AlarmError::request("读取下位机告警超时"))??.into_inner()
    };
    let target_label = match target.remote {
        Some(remote) => format!("平台远程 · {}", remote.device.device_id),
        None => format!("直连 · {}", target.manager_addr),
    };
    Ok(AlarmPage {
        alarms: response.alarms.into_iter().map(AlarmDto::from).collect(),
        next_before_id: (response.next_before_id != 0).then(|| response.next_before_id.to_string()),
        target_revision: revision,
        target_label,
    })
}

#[tauri::command]
pub async fn acknowledge_alarm(
    state: State<'_, AppState>,
    id: String,
    target_revision: String,
) -> Result<AlarmDto, AlarmError> {
    let target = state.conn_manager.connection_target();
    if target_revision != target.revision.to_string() {
        return Err(AlarmError::target_changed());
    }
    let id = id
        .parse::<u64>()
        .map_err(|_| AlarmError::request("告警编号无效"))?;
    let operator_name = state
        .platform_auth
        .status()
        .username
        .ok_or_else(|| AlarmError::request("请先登录平台后再确认告警"))?;
    let mut request = Request::new(AcknowledgeAlarmRequest { id, operator_name });
    request.set_timeout(TIMEOUT);
    let mut client = alarm_client(&state, &target).await?;
    let result = tokio::time::timeout(TIMEOUT, client.acknowledge_alarm(request)).await;
    check_target(&target)?;
    Ok(result
        .map_err(|_| AlarmError::request("确认告警超时，请刷新查看结果"))??
        .into_inner()
        .into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grpc::connection::ConnectionManager;

    #[test]
    fn only_unimplemented_is_reported_as_unsupported() {
        assert_eq!(AlarmError::from(Status::unimplemented("")).code, "unsupported");
        assert_eq!(AlarmError::from(Status::unavailable("")).code, "request_failed");
        assert_eq!(AlarmError::from(Status::permission_denied("")).code, "request_failed");
    }

    #[test]
    fn stale_target_is_rejected_even_after_reselecting_the_original_address() {
        let address = "127.0.0.1:17000";
        let manager = ConnectionManager::new(address.into());
        let target = manager.connection_target();
        assert!(check_target(&target).is_ok());
        manager.set_manager_addr("127.0.0.2:17000".into());
        manager.set_manager_addr(address.into());
        assert_eq!(check_target(&target).unwrap_err().code, "target_changed");
    }

    #[test]
    fn alarm_identifier_retains_full_integer_precision_in_json() {
        let record = AlarmRecord {
            id: u64::MAX,
            occurrences: u64::MAX,
            ..Default::default()
        };
        let value = serde_json::to_value(AlarmDto::from(record)).unwrap();
        let expected = u64::MAX.to_string();
        assert_eq!(value["id"].as_str(), Some(expected.as_str()));
        assert_eq!(value["occurrences"].as_str(), Some(expected.as_str()));
    }
}
