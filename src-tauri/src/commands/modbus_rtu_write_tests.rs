use super::*;
use std::cell::Cell;

fn fixture() -> (ModbusRtuWriteInput, rtu::LinkInfo, rtu::PointTable) {
    let config = rtu::LinkConfig {
        conn_name: "NB11".into(),
        serial_port: "RS485-3".into(),
        device_id: 11,
        address_base: 1,
        ..Default::default()
    };
    let point = rtu::Point {
        tag: "加载速率".into(),
        function: 4,
        address: 20,
        r#type: 2,
        reg_count: 1,
        scale: 0.1,
        scale_decimal: "0.10000000000000000000".into(),
        ..Default::default()
    };
    let input = ModbusRtuWriteInput {
        runtime_generation: "0".into(),
        conn_id: 22,
        expected_config: config.clone().into(),
        expected_revision: "3".into(),
        point: point.clone().into(),
        engineering_value: "100".into(),
    };
    let link = rtu::LinkInfo {
        config: Some(config),
        conn_id: 22,
        state: rtu::LinkState::Running as i32,
        ..Default::default()
    };
    let table = rtu::PointTable {
        conn_name: "NB11".into(),
        points: vec![point],
        revision: 3,
        ..Default::default()
    };
    (input, link, table)
}

// 写入的是工程量原文，不能把 100% 预先换算为 1000 再让下位机反算。
#[test]
fn confirms_live_point_and_preserves_engineering_value() {
    let (mut input, link, mut table) = fixture();
    let request = input.command(&link, &table).unwrap();
    let dst = request.dst.unwrap();
    assert_eq!(
        (dst.module_name.as_str(), dst.conn_name.as_str(), dst.conn_id, dst.tag.as_str()),
        ("ModbusRTU", "NB11", 22, "加载速率")
    );
    assert_eq!(request.value.unwrap().kind, Some(Kind::DecimalValue("100".into())));
    assert!(!request.request_id.is_empty());

    for invalid in ["", "NaN", "inf", "true", "1.2.3", " 1", "1e-21", "1e100"] {
        input.engineering_value = invalid.into();
        assert!(input.command(&link, &table).is_err(), "{invalid}");
    }
    for (function, data_type, count, value, expected) in [
        (6, 1, 1, "true", Kind::BoolValue(true)),
        (4, 1, 1, "false", Kind::BoolValue(false)),
        (4, 4, 1, "-10e-21", Kind::DecimalValue("-10e-21".into())),
        (5, 5, 2, "-0.00000000000000000001", Kind::DecimalValue("-0.00000000000000000001".into())),
    ] {
        let point = &mut table.points[0];
        point.function = function;
        point.r#type = data_type;
        point.reg_count = count;
        input.point = point.clone().into();
        input.engineering_value = value.into();
        let command = input.command(&link, &table).unwrap();
        assert_eq!(command.value.unwrap().kind, Some(expected));
    }
}

// 即使请求与设备一致，也要拒绝只读点、非法组合、含位索引的点或含糊的布尔值。
#[test]
fn rejects_non_writable_points_and_invalid_values() {
    let (mut input, link, mut table) = fixture();
    for (function, data_type, value) in [
        (1, 1, "true"), (2, 2, "10"), (3, 4, "10"), (0, 2, "10"),
        (6, 2, "10"), (6, 1, "1"), (4, 3, "10"), (4, 1, "0"), (5, 1, "true"),
    ] {
        table.points[0].function = function;
        table.points[0].r#type = data_type;
        input.point = table.points[0].clone().into();
        input.engineering_value = value.into();
        assert!(input.command(&link, &table).is_err());
    }
    let (mut input, link, mut table) = fixture();
    table.points[0].bit_index = Some(0);
    input.point = table.points[0].clone().into();
    assert!(input.command(&link, &table).is_err());
    let (mut input, mut link, table) = fixture();
    for address in [0, 248] {
        input.expected_config.device_id = address;
        link.config.as_mut().unwrap().device_id = address;
        assert!(input.command(&link, &table).is_err());
    }
}

// 确认之后，同名连接改从站、停运或点表版本/点位语义变化都不允许下发。
#[test]
fn rejects_stale_confirmation_even_on_legacy_tables() {
    let (mut input, link, mut table) = fixture();
    let mut moved = link.clone();
    moved.config.as_mut().unwrap().device_id = 12;
    for other in [
        moved,
        rtu::LinkInfo { conn_id: 21, ..link.clone() },
        rtu::LinkInfo { state: rtu::LinkState::Stopped as i32, ..link.clone() },
    ] {
        assert!(input.command(&other, &table).is_err());
    }
    table.revision = 0;
    assert!(input.command(&link, &table).is_err());
    input.expected_revision = "0".into();
    assert!(input.command(&link, &table).is_ok());
    table.points[0].scale_decimal = "0.10000000000000000001".into();
    assert!(input.command(&link, &table).is_err());
    table.points[0] = input.point.to_proto();
    table.points.push(input.point.to_proto());
    assert!(input.command(&link, &table).is_err());
    table.points.clear();
    assert!(input.command(&link, &table).is_err());
}

// 切换设备后立即拒绝原确认，不能尝试从新设备上匹配一个同名点。
#[tokio::test]
async fn checks_generation_before_opening_channel() {
    let (input, _, _) = fixture();
    let manager = ConnectionManager::new("原设备".into());
    let auth = PlatformAuthManager::test_session("localhost".into());
    manager.clear_runtime_cache();
    assert_eq!(execute(&manager, &auth, &input).await.unwrap_err(), CHANGED);
}

// 只有目标一致的明确应答才可显示成功或拒绝。超时、断链、回执错位或切换设备都不能重发。
#[tokio::test]
async fn single_attempt_distinguishes_feedback_and_stale_target() {
    let (input, link, table) = fixture();
    let command = || input.command(&link, &table).unwrap();
    let calls = Cell::new(0);
    let manager = ConnectionManager::new("原设备".into());
    manager.update_module_addr(MODULE, "原地址");
    let snapshot = manager.runtime_operation_snapshot().unwrap();
    let current = || target_current(&manager, &snapshot);
    let auth = PlatformAuthManager::test_session("localhost".into());
    let (_, _, generation) = auth.remote_credentials().unwrap();
    let expired = send_once(
        command(),
        || auth.remote_generation_valid(generation + 1) && current(),
        |_| async {
            calls.set(calls.get() + 1);
            Err(Status::unavailable("登录已切换，不应发送"))
        },
    )
    .await;
    assert_eq!(expired.status, "not_sent");
    assert_eq!(calls.get(), 0);
    for (code, expected) in [
        (CommandStatus::CommandAccepted, "accepted"),
        (CommandStatus::CommandRejected, "rejected"),
        (CommandStatus::CommandTimeout, "unknown"),
        (CommandStatus::CommandTargetUnavailable, "unknown"),
    ] {
        let request = command();
        let id = request.request_id.clone();
        let result = send_once(request, current, |wire| {
            calls.set(calls.get() + 1);
            async move {
                Ok(Response::new(ExecuteCommandResponse {
                    status: code as i32,
                    dst: wire.into_inner().dst,
                    reason: "下位机应答".into(),
                    ..Default::default()
                }))
            }
        })
        .await;
        assert_eq!(result.status, expected);
        assert_eq!(result.request_id, id);
        assert!(result.reason.contains("下位机应答"));
    }
    for (error, expected) in [
        (Status::unavailable("断链"), "unknown"),
        (Status::deadline_exceeded("超时"), "unknown"),
        (Status::unimplemented("不支持"), "not_sent"),
        (Status::invalid_argument("参数错误"), "rejected"),
    ] {
        let result = send_once(command(), current, |_| {
            calls.set(calls.get() + 1);
            async move { Err(error) }
        })
        .await;
        assert_eq!(result.status, expected);
    }
    for change_address in [false, true] {
        let result = send_once(command(), current, |wire| {
            calls.set(calls.get() + 1);
            let mut dst = wire.into_inner().dst.unwrap();
            if change_address {
                manager.update_module_addr(MODULE, "新地址");
            } else {
                dst.conn_id += 1;
            }
            async move {
                Ok(Response::new(ExecuteCommandResponse {
                    status: CommandStatus::CommandAccepted as i32,
                    dst: Some(dst),
                    ..Default::default()
                }))
            }
        })
        .await;
        assert_eq!(result.status, "unknown");
    }
    let stale = send_once(command(), current, |_| async {
        calls.set(calls.get() + 1);
        Err(Status::unavailable("不应发送"))
    })
    .await;
    assert_eq!(stale.status, "not_sent");
    assert_eq!(calls.get(), 10);
}
