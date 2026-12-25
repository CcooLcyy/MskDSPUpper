use super::*;

#[test]
fn remote_target_rejects_certificate_before_connecting() {
    let remote = LowerUpdateRemoteTargetDto {
        endpoint: "https://platform.example".into(),
        device_id: "field-a".into(),
    };
    assert!(validate_remote_update_target(
        &remote,
        &LowerUpdateSshAuthDto::Certificate,
        "https://platform.example"
    )
    .is_err());
}

#[test]
fn remote_target_never_crosses_platform_or_accepts_empty_device() {
    let mut remote = LowerUpdateRemoteTargetDto {
        endpoint: "https://platform.example".into(),
        device_id: "field-a".into(),
    };
    let auth = LowerUpdateSshAuthDto::Password {
        password: "example".into(),
    };
    assert!(validate_remote_update_target(&remote, &auth, "https://other.example").is_err());
    assert!(validate_remote_update_target(&remote, &auth, "https://platform.example").is_ok());
    remote.device_id.clear();
    assert!(validate_remote_update_target(&remote, &auth, "https://platform.example").is_err());
}

#[test]
fn missing_remote_target_keeps_legacy_request_compatible() {
    let request: LowerUpdateRuntimeInfoRequestDto = serde_json::from_value(serde_json::json!({
        "upload_account":"user@host:22", "auth":{"method":"password","password":"example"}, "sudo_password":""
    })).unwrap();
    assert!(request.remote_target.is_none());
}

#[test]
fn fixed_device_never_falls_back_to_another_available_ssh_device() {
    let device = |id: &str, allow_ssh| remote_access::RemoteDevice {
        device_id: id.into(),
        display_name: id.into(),
        online: true,
        allow_grpc: true,
        allow_ssh,
        services: vec!["ssh".into()],
        device_sn: String::new(),
        via_relay: false,
        agent_version: "test".into(),
    };
    let devices = vec![
        device("currently-selected", true),
        device("original", false),
    ];
    assert!(authorized_update_device(devices.clone(), "original").is_err());
    assert!(authorized_update_device(devices.clone(), "missing-original").is_err());
    assert_eq!(
        authorized_update_device(devices, "currently-selected")
            .unwrap()
            .device_id,
        "currently-selected"
    );
}

// 下发必须与模块运维当前目标一致，直连请求不得进入平台远程模式。
#[tokio::test]
async fn vertical_security_deploy_requires_the_active_module_ops_target() {
    let endpoint = "http://127.0.0.1:50000";
    let auth = Arc::new(crate::platform_auth::PlatformAuthManager::test_session(endpoint.into()));
    let device = remote_access::RemoteDevice {
        device_id: "selected".into(),
        display_name: "当前设备".into(),
        online: true,
        allow_grpc: true,
        allow_ssh: true,
        services: vec!["ssh".into()],
        device_sn: String::new(),
        via_relay: false,
        agent_version: "test".into(),
    };
    let selected = RemoteConnection::new(device, auth.clone()).unwrap();
    let mut requested = LowerUpdateRemoteTargetDto {
        endpoint: endpoint.into(),
        device_id: "selected".into(),
    };

    assert!(validate_vertical_security_deploy_selection(None, None).is_ok());
    assert!(validate_vertical_security_deploy_selection(None, Some(&requested)).is_err());
    assert!(validate_vertical_security_deploy_selection(Some(&selected), None).is_err());
    assert!(validate_vertical_security_deploy_selection(Some(&selected), Some(&requested)).is_ok());

    requested.device_id = "different".into();
    assert!(validate_vertical_security_deploy_selection(Some(&selected), Some(&requested)).is_err());
    requested.device_id = "selected".into();
    requested.endpoint = "http://127.0.0.1:50001".into();
    assert!(validate_vertical_security_deploy_selection(Some(&selected), Some(&requested)).is_err());

    requested.endpoint = endpoint.into();
    let manager_addr = "dsp:17000";
    let manager = ConnectionManager::new(manager_addr.into());
    manager.select_remote(Some(selected.clone())).await;
    let snapshot = manager.runtime_refresh_snapshot();
    assert!(manager.publish_runtime_refresh(&snapshot).await);
    assert!(vertical_security_deploy_selection_is_current(&manager, manager_addr, Some(&selected)));

    let reselected = RemoteConnection::new(selected.device.clone(), auth).unwrap();
    manager.select_remote(Some(reselected)).await;
    assert!(validate_vertical_security_deploy_selection(Some(&selected), Some(&requested)).is_err());
    assert!(!vertical_security_deploy_selection_is_current(&manager, manager_addr, Some(&selected)));
}

// 直连缓存刷新不改变下发目标，切换管理地址时必须拒绝旧下发。
#[tokio::test]
async fn vertical_security_deploy_tracks_the_direct_manager_address() {
    let manager_addr = "dsp-a:17000";
    let manager = ConnectionManager::new(manager_addr.into());
    let snapshot = manager.runtime_refresh_snapshot();
    assert!(manager.publish_runtime_refresh(&snapshot).await);
    assert!(manager.runtime_generation() > snapshot.generation());
    assert!(vertical_security_deploy_selection_is_current(&manager, manager_addr, None));

    manager.set_manager_addr("dsp-b:17000".into());
    assert!(!vertical_security_deploy_selection_is_current(&manager, manager_addr, None));
}

#[tokio::test]
async fn invalidated_remote_connection_is_rejected_before_ssh_dial() {
    let auth = Arc::new(crate::platform_auth::PlatformAuthManager::test_session(
        "http://127.0.0.1:50000".into(),
    ));
    let device = remote_access::RemoteDevice {
        device_id: "original".into(),
        display_name: "原设备".into(),
        online: true,
        allow_grpc: true,
        allow_ssh: true,
        services: vec!["ssh".into()],
        device_sn: String::new(),
        via_relay: false,
        agent_version: "test".into(),
    };
    let connection = RemoteConnection::new(device, auth).unwrap();
    connection.cancel();
    let mut target = parse_upload_account("user@127.0.0.1:1").unwrap();
    target.remote = Some(RemoteUpdateIdentity {
        connection,
        verifier: Arc::new(RemoteSshManager::new(
            std::env::temp_dir().join("unused-update-test-pins"),
        )),
    });
    let result = connect_password_ssh(&target, "example").await;
    assert!(matches!(result, Err(error) if error.contains("已失效")));
}

// SSH 协议错误和认证拒绝不能被同时发生的 socket 断开改判为可重试。
#[test]
fn ssh_protocol_errors_are_recorded_as_permanent_before_tunnel_classification() {
    let rejection = Arc::new(parking_lot::Mutex::new(None));
    let message = observed_ssh_error(russh::Error::Version, "SSH 协议握手失败", &rejection);
    assert_eq!(rejection.lock().as_deref(), Some(message.as_str()));
    let transport = Arc::new(parking_lot::Mutex::new(None));
    observed_ssh_error(russh::Error::Disconnect, "SSH 传输断开", &transport);
    assert!(transport.lock().is_none());
}

// 原设备离线可等待，SSH 授权撤销必须优先拒绝且不产生可重试标记。
#[test]
fn offline_device_is_retryable_only_with_existing_ssh_authorization() {
    for allow_ssh in [true, false] {
        let device = remote_access::RemoteDevice { device_id:"original".into(), device_sn: String::new(), display_name:"原设备".into(), online:false, allow_grpc:true, allow_ssh, services:vec!["ssh".into()], via_relay:false, agent_version:"test".into() };
        let error = match authorized_update_device(vec![device], "original") { Err(error) => error, Ok(_) => panic!("离线设备必须等待或拒绝") };
        assert_eq!(error.contains(remote_access::UPDATE_TUNNEL_INTERRUPTED), allow_ssh);
    }
}

// 非法 SSH 版本必须在有界等待内返回协议错误，不能在分类时再次锁住身份错误缓存。
#[tokio::test]
async fn invalid_ssh_version_returns_without_identity_cache_deadlock() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let _ = socket.write_all(b"SSH-1.0-invalid-test\r\n").await;
        let _ = socket.shutdown().await;
    });
    let target = parse_upload_account(&format!("user@{address}")).unwrap();
    let result = tokio::time::timeout(Duration::from_secs(2), connect_password_ssh(&target, "isolated-secret")).await.expect("协议错误分类不得阻塞");
    let error = match result { Err(error) => error, Ok(_) => panic!("非法版本不应完成SSH握手") };
    assert!(!error.contains(remote_access::UPDATE_TUNNEL_INTERRUPTED));
    server.await.unwrap();
}

fn password_handler() -> (PasswordSshHandler, oneshot::Receiver<()>) {
    let (sender, receiver) = oneshot::channel();
    let handler = PasswordSshHandler {
        host: "127.0.0.1".into(), port: 22, remote: None, recovery_trust: None,
        strict_known_host: false,
        trust_error: Arc::new(parking_lot::Mutex::new(None)), auth_transport_lost: Some(sender),
    };
    (handler, receiver)
}

// 响应阶段后台 SSH 协议错误也必须保留为永久拒绝，不能退化为 EOF 重试。
#[tokio::test]
async fn background_ssh_protocol_failure_keeps_permanent_reason() {
    use russh::client::Handler;
    let (mut handler, mut lost) = password_handler();
    assert!(handler.disconnected(russh::client::DisconnectReason::Error(russh::Error::PacketAuth)).await.is_err());
    assert!(handler.trust_error.lock().as_ref().unwrap().contains("协议"));
    assert!(matches!(lost.try_recv(), Err(oneshot::error::TryRecvError::Closed)));
    assert!(!ssh_transport_error(&russh::Error::IO(io::Error::new(io::ErrorKind::InvalidData, "非法帧"))));
}

// russh 可以先交付空方法的拒绝，再通知会话结束。先轮询认证结果，避免只覆盖回调先到的情况。
#[tokio::test]
async fn empty_password_reply_waits_for_explicit_no_auth_method() {
    use russh::client::{AuthResult, DisconnectReason, Handler};
    let (mut handler, lost) = password_handler();
    let rejection = handler.trust_error.clone();
    let auth = AuthResult::Failure { remaining_methods: russh::MethodSet::empty(), partial_success: false };
    let (result, _) = tokio::join!(
        biased;
        check_password_reply(auth, lost, &rejection),
        handler.disconnected(DisconnectReason::Error(russh::Error::NoAuthMethod)),
    );
    assert_eq!(result.unwrap_err(), SSH_PASSWORD_REJECTED);
    assert_eq!(rejection.lock().as_deref(), Some(SSH_PASSWORD_REJECTED));
}

// 即使回包后立即断线，非空方法或部分成功仍证明收到了认证答复，不能自动重试。
#[tokio::test]
async fn password_auth_reply_takes_precedence_over_simultaneous_transport_loss() {
    use russh::client::{AuthResult, DisconnectReason, Handler};
    for (remaining_methods, partial_success) in [
        (russh::MethodSet::all(), false),
        (russh::MethodSet::empty(), true),
    ] {
        let (mut handler, lost) = password_handler();
        let _ = handler.disconnected(DisconnectReason::Error(russh::Error::Disconnect)).await;
        let auth = AuthResult::Failure { remaining_methods, partial_success };
        let error = check_password_reply(auth, lost, &handler.trust_error).await.unwrap_err();
        assert_eq!(error, SSH_PASSWORD_REJECTED);
        assert_eq!(handler.trust_error.lock().as_deref(), Some(error.as_str()));
    }
}

// 服务端声明连接丢失才交由隧道判定。主动关闭、回调缺失都不能推断为密码错误或自动重试。
#[tokio::test]
async fn ambiguous_password_failure_needs_positive_transport_evidence() {
    use russh::client::{AuthResult, DisconnectReason, Handler, RemoteDisconnectInfo};
    for reason in [Some(russh::Disconnect::ConnectionLost), Some(russh::Disconnect::ByApplication), None] {
        let (mut handler, lost) = password_handler();
        let rejection = handler.trust_error.clone();
        let interrupted = matches!(reason, Some(russh::Disconnect::ConnectionLost));
        if let Some(reason_code) = reason {
            let info = RemoteDisconnectInfo { reason_code, message: String::new(), lang_tag: String::new() };
            handler.disconnected(DisconnectReason::ReceivedDisconnect(info)).await.unwrap();
        }
        drop(handler);
        let auth = AuthResult::Failure { remaining_methods: russh::MethodSet::empty(), partial_success: false };
        let error = check_password_reply(auth, lost, &rejection).await.unwrap_err();
        assert!(!error.contains(remote_access::UPDATE_TUNNEL_INTERRUPTED));
        assert_ne!(error, SSH_PASSWORD_REJECTED);
        if interrupted {
            assert!(rejection.lock().is_none());
        } else {
            assert_eq!(rejection.lock().as_deref(), Some(error.as_str()));
        }
    }
}
