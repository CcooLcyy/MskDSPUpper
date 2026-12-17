use super::*;
use std::cell::Cell;

fn input() -> AgvcSetpointInput {
    serde_json::from_value(serde_json::json!({
        "module_name": "AGC", "group_name": "场站", "conn_id": 72, "tag": "总指令",
        "kind": "active_power", "delta": true, "delta_base": 3, "base_tag": "基准",
        "unit": "kW", "scale_decimal": "0.10000000000000000001", "offset_decimal": "-2",
        "control_mode": 2, "engineering_value_decimal": "-0.00000000000000000001"
    })).unwrap()
}

fn active_group() -> agc::GroupInfo {
    agc::GroupInfo {
        state: agc::GroupState::Running as i32,
        remote_enabled: true,
        function_enabled: true,
        conn_id: 72,
        config: Some(agc::GroupConfig {
            group_name: "场站".into(),
            control_mode: agc::ControlMode::DirectCyclic as i32,
            p_cmd: Some(agc::ValueSpec {
                signal: Some(agc::SignalSpec {
                    tag: "总指令".into(),
                    unit: "kW".into(),
                    scale_decimal: "0.10000000000000000001".into(),
                    offset: -2.0,
                    ..Default::default()
                }),
                mode: agc::ValueMode::Delta as i32,
                delta_base: agc::DeltaBase::BaseTag as i32,
                base_tag: "基准".into(),
            }),
            ..Default::default()
        }),
        ..Default::default()
    }
}

// 验证确认记录与实际组一致才允许提交，工程量及倍率不能经浮点中转。
#[test]
fn active_command_preserves_decimal_and_checks_live_target() {
    let group = active_group();
    let request = input().agc_request(&group).unwrap();
    let dst = request.dst.unwrap();
    assert_eq!((dst.module_name.as_str(), dst.conn_id, dst.tag.as_str()), ("AGC", 72, "总指令"));
    let spec = request.spec.unwrap();
    assert_eq!(spec.kind, Kind::ActivePower as i32);
    assert!(spec.delta && spec.delta_base == 3 && spec.base_tag == "基准");
    assert_eq!(spec.scale_decimal, "0.10000000000000000001");
    assert_eq!(request.engineering_value_decimal, "-0.00000000000000000001");
    assert!(!request.request_id.is_empty());

    for invalid in [
        AgvcSetpointInput { conn_id: 99, ..input() },
        AgvcSetpointInput { group_name: "同名旧组".into(), ..input() },
        AgvcSetpointInput { tag: "AGC远方操作".into(), ..input() },
        AgvcSetpointInput { unit: "MW".into(), ..input() },
        AgvcSetpointInput { control_mode: 1, ..input() },
        AgvcSetpointInput { scale_decimal: "0.1".into(), ..input() },
        AgvcSetpointInput { base_tag: "旧基准".into(), ..input() },
        AgvcSetpointInput { delta: false, ..input() },
    ] {
        assert!(invalid.agc_request(&group).is_err());
    }
    for disabled in [
        agc::GroupInfo { state: agc::GroupState::Stopped as i32, ..active_group() },
        agc::GroupInfo { function_enabled: false, ..active_group() },
        agc::GroupInfo { remote_enabled: false, ..active_group() },
    ] {
        assert!(input().agc_request(&disabled).is_err());
    }
}

// 旧点表以 double 保存倍率，界面可能用科学计数法传回；有精确字段时严禁降为浮点比较。
#[test]
fn legacy_decimal_notation_is_distinct_from_exact_configuration() {
    assert!(same_number("1e-7", "", 0.0000001));
    assert!(same_number("1e+21", "", 1e21));
    assert!(same_number("0", "", -0.0));
    assert!(!same_number("0.1", "0.10000000000000000001", 0.1));
    assert!(!same_number("0.10000000000000000001", "", 0.1));
}

// 同一个标签从电压模式切换为总无功时也必须拒绝旧确认。
#[test]
fn voltage_and_reactive_power_cannot_share_a_confirmation() {
    use avc::group_config::Command;
    let signal = avc::SignalSpec {
        tag: "总指令".into(), unit: "kV".into(), scale: 1.0, ..Default::default()
    };
    let mut group = avc::GroupInfo {
        conn_id: 72, state: avc::GroupState::Running as i32,
        remote_enabled: true, function_enabled: true,
        config: Some(avc::GroupConfig {
            group_name: "场站".into(), control_mode: 2,
            command: Some(Command::VoltageCmd(signal.clone())),
            ..Default::default()
        }),
        ..Default::default()
    };
    let voltage = || AgvcSetpointInput {
        module_name: "AVC".into(), kind: "voltage".into(), unit: "kV".into(),
        scale_decimal: "1".into(), offset_decimal: "0".into(),
        delta: false, delta_base: 0, base_tag: String::new(),
        engineering_value_decimal: "10.5".into(), ..input()
    };
    assert_eq!(voltage().avc_request(&group).unwrap().spec.unwrap().kind, Kind::Voltage as i32);
    assert!(AgvcSetpointInput { delta: true, ..voltage() }.avc_request(&group).is_err());
    group.config.as_mut().unwrap().command = Some(Command::QTotalCmd(avc::ValueSpec {
        signal: Some(signal), mode: avc::ValueMode::Absolute as i32, ..Default::default()
    }));
    assert!(voltage().avc_request(&group).is_err());
    let reactive = AgvcSetpointInput {
        kind: "reactive_power".into(), engineering_value_decimal: "0".into(), ..voltage()
    };
    assert_eq!(reactive.avc_request(&group).unwrap().spec.unwrap().kind, Kind::ReactivePower as i32);
}

// 已接受须核对返回目标。拒绝保留原因和范围，不能把候选设定当作已执行。
#[tokio::test]
async fn preserves_command_receipt_without_claiming_execution() {
    for (code, expected) in [
        (CommandStatus::CommandAccepted, "accepted"),
        (CommandStatus::CommandRejected, "rejected"),
        (CommandStatus::CommandInternalError, "unknown"),
        (CommandStatus::CommandTimeout, "unknown"),
    ] {
        let request = input().agc_request(&active_group()).unwrap();
        let id = request.request_id.clone();
        let result = send_once(request, || true, |wire| async move {
            Ok(Response::new(ExecuteCommandResponse {
                status: code as i32,
                dst: wire.into_inner().dst,
                reason: "原始原因".into(),
                upper_limit_decimal: "99.99999999999999999999".into(),
                ..Default::default()
            }))
        }).await.unwrap();
        assert_eq!(result.status, expected);
        assert_eq!(result.request_id, id);
        assert!(result.reason.contains("原始原因"));
        if expected == "rejected" {
            assert_eq!(result.upper_limit_decimal, "99.99999999999999999999");
        }
    }
    let request = input().agc_request(&active_group()).unwrap();
    let result = send_once(request, || true, |wire| async move {
        let mut dst = wire.into_inner().dst.unwrap();
        dst.conn_id += 1;
        Ok(Response::new(ExecuteCommandResponse {
            status: CommandStatus::CommandAccepted as i32,
            dst: Some(dst),
            ..Default::default()
        }))
    }).await.unwrap();
    assert_eq!(result.status, "unknown");
}

// 模块地址变更、连接切换与旧设备不触发重发。参数错误与传输中断严格区分。
#[tokio::test]
async fn no_retry_or_fallback_after_uncertain_result() {
    let manager = ConnectionManager::new("原设备".into());
    manager.update_module_addr("DataCenter", "原地址");
    let snapshot = manager.runtime_operation_snapshot().unwrap();
    let current = || target_current(&manager, &snapshot, "AGC");
    let calls = Cell::new(0);
    let request = || input().agc_request(&active_group()).unwrap();
    for (code, expected) in [
        (Code::DeadlineExceeded, "unknown"),
        (Code::Unavailable, "unknown"),
        (Code::InvalidArgument, "rejected"),
        (Code::Unimplemented, "升级"),
    ] {
        let result = send_once(request(), current, |_| async {
            calls.set(calls.get() + 1);
            Err(Status::new(code, "下位机提示"))
        }).await;
        if code == Code::Unimplemented {
            assert!(result.unwrap_err().contains(expected));
        } else {
            assert_eq!(result.unwrap().status, expected);
        }
    }
    let result = send_once(request(), current, |wire| {
        calls.set(calls.get() + 1);
        manager.update_module_addr("DataCenter", "新地址");
        async move {
            Ok(Response::new(ExecuteCommandResponse {
                status: CommandStatus::CommandAccepted as i32,
                dst: wire.into_inner().dst,
                ..Default::default()
            }))
        }
    }).await.unwrap();
    assert_eq!(result.status, "unknown");
    let stale = send_once(request(), current, |_| async {
        calls.set(calls.get() + 1);
        Err(Status::unavailable("过期设备不能下发"))
    }).await;
    assert!(stale.unwrap_err().contains("未下发"));
    assert_eq!(calls.get(), 5);
}
