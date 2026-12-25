use super::*;
use super::super::{ConnectionContext, ConnectionKind, SecurityLoginManager};
use std::{future::{pending, ready}, sync::Arc};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FAST: Timing = Timing {
    rpc_timeout: Duration::from_millis(50),
    renew: Duration::from_millis(20),
    retry: Duration::from_millis(10),
    window: Duration::from_secs(2),
};

// 用独立回环服务核对 RPC 路径与空请求，不连接实际维护口。
#[tokio::test]
async fn security_login_maintenance_protect_rpc_sends_only_empty_request_with_deadline() {
    use rpc::vertical_maintenance_server::{VerticalMaintenance, VerticalMaintenanceServer};
    use tokio_stream::wrappers::TcpListenerStream;

    struct Fixture;
    #[tonic::async_trait]
    impl VerticalMaintenance for Fixture {
        async fn protect(
            &self,
            request: tonic::Request<rpc::ProtectRequest>,
        ) -> Result<tonic::Response<rpc::ProtectReply>, tonic::Status> {
            assert!(request.metadata().contains_key("grpc-timeout"));
            assert_eq!(request.into_inner(), rpc::ProtectRequest {});
            Ok(tonic::Response::new(rpc::ProtectReply { hold_seconds: 30 }))
        }
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(tonic::transport::Server::builder()
        .add_service(VerticalMaintenanceServer::new(Fixture))
        .serve_with_incoming(TcpListenerStream::new(listener)));
    let channel = Channel::from_shared(format!("http://{address}")).unwrap().connect_lazy();
    assert_eq!(tokio::time::timeout(TIMING.rpc_timeout, protect(channel)).await.unwrap(), Ok(30));
    server.abort();
}

#[tokio::test]
async fn security_login_maintenance_blocks_tcp_before_ack_at_connection_step() {
    for (response, expected) in [
        (Err(Code::ResourceExhausted), "maintenance_busy"),
        (Err(Code::PermissionDenied), "maintenance_rejected"),
        (Err(Code::Unavailable), "maintenance_unavailable"),
        (Ok(0), "maintenance_invalid"),
        (Ok(29), "maintenance_invalid"),
        (Ok(31), "maintenance_invalid"),
    ] {
        let error = before_connect_with(false, move || ready(response), FAST, async {
            panic!("未经保护不得尝试纵密 TCP");
        }).await.err().unwrap();
        assert_eq!(error.code, expected);
        assert_eq!(error.step_index, 0);
        assert!(!error.tcp_connected);
    }
    let error = before_connect_with(false, pending, FAST, async {
        panic!("保护请求超时不得进入握手");
    }).await.err().unwrap();
    assert_eq!(error.code, "maintenance_unavailable");
    let expired = Timing { rpc_timeout: Duration::ZERO, ..FAST };
    for response in [Ok(30), Err(Code::Unimplemented)] {
        let error = before_connect_with(false, move || ready(response), expired, async {
            panic!("过期回复不得放行");
        }).await.err().unwrap();
        assert_eq!(error.code, "maintenance_unavailable");
    }
    for message in [
        "grpc-status header missing, mapped from HTTP status code 404 Not Found",
        "Content is compressed with `example` which isn't supported",
    ] {
        assert_ne!(status_code(tonic::Status::unimplemented(message)), Code::Unimplemented);
    }
}

#[tokio::test]
async fn security_login_maintenance_remote_skips_local_and_only_explicit_legacy_bypasses() {
    fn unexpected() -> std::future::Ready<Result<u32, Code>> {
        panic!("远程隧道不得通知本地 DSP");
    }
    let (_, remote) = before_connect_with(true, unexpected, FAST, ready(())).await.ok().unwrap();
    assert!(remote.0.is_none());
    let legacy = status_code(tonic::Status::unimplemented("Method not found!"));
    let (_, old) = before_connect_with(false, move || ready(Err(legacy)), FAST, ready(()))
        .await.ok().unwrap();
    assert!(old.0.is_none());
}

#[tokio::test]
async fn security_login_maintenance_cancellation_drops_pending_request_without_tcp() {
    let (started, mut requests) = tokio::sync::mpsc::unbounded_channel();
    let task = tokio::spawn(before_connect_with(false, move || {
        started.send(()).unwrap();
        pending()
    }, TIMING, async {
        panic!("取消保护请求不得触碰纵密");
    }));
    assert_eq!(requests.recv().await, Some(()));
    task.abort();
    assert!(task.await.err().unwrap().is_cancelled());
    assert_eq!(requests.recv().await, None);
}

#[tokio::test]
async fn security_login_maintenance_renews_during_handshake_and_until_probe_drops_stream() {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(usize, Instant)>();
    let mut calls = 0;
    let (failed_at, guard) = before_connect_with(false, move || {
        calls += 1;
        tx.send((calls, Instant::now())).unwrap();
        ready(if calls == 2 { Err(Code::Unavailable) } else { Ok(30) })
    }, FAST, async {
        assert_eq!(rx.recv().await.unwrap().0, 1);
        let (attempt, failed_at) = rx.recv().await.unwrap();
        assert_eq!(attempt, 2);
        assert_eq!(rx.recv().await.unwrap().0, 3);
        failed_at
    }).await.ok().unwrap();
    assert!(*guard.0.as_ref().unwrap().deadline.borrow() > failed_at + FAST.window);
    let (client, mut peer) = tokio::io::duplex(16);
    let mut stream = guard.attach(client);
    stream.write_all(b"ok").await.unwrap();
    assert_eq!(tokio::time::timeout(FAST.window, rx.recv()).await.unwrap().unwrap().0, 4);
    super::super::close_probe_stream(stream).await;
    let mut sent = Vec::new();
    peer.read_to_end(&mut sent).await.unwrap();
    assert_eq!(sent, b"ok");
    tokio::time::timeout(FAST.window, async {
        while rx.recv().await.is_some() {}
    }).await.expect("探测流释放后仍有后台任务持有续约通道");
}

// 即使维护人员没有继续操作，连接管理任务也应在失去保护后自行清除身份。
#[tokio::test]
async fn security_login_maintenance_loss_closes_idle_session_and_blocks_late_writes() {
    let timing = Timing { window: Duration::from_millis(100), ..FAST };
    let request = || {
        let mut first = true;
        move || ready(if std::mem::take(&mut first) { Ok(30) } else { Err(Code::Unimplemented) })
    };
    let (_, guard) = before_connect_with(false, request(), timing, ready(())).await.ok().unwrap();
    let manager = Arc::new(SecurityLoginManager::default());
    let (_cancel, _pending) = manager.begin("maintenance-idle").unwrap();
    let context = ConnectionContext {
        request_id: "maintenance-idle".into(),
        username: "fixture".into(),
        role: 1,
        device_version: None,
        activation_serial: None,
        generation: 0,
        kind: ConnectionKind::Authenticated,
        expires_at: std::time::Instant::now() + Duration::from_secs(60),
        remote: None,
        target_changes: None,
    };
    let (client, mut peer) = tokio::io::duplex(16);
    let id = manager.retain_connection(context, guard.attach(client), None, None).unwrap();
    let mut sent = Vec::new();
    tokio::time::timeout(FAST.window, peer.read_to_end(&mut sent)).await.unwrap().unwrap();
    assert!(sent.is_empty());
    assert!(!manager.connection_active(&id));

    let (_, guard) = before_connect_with(false, request(), timing, ready(())).await.ok().unwrap();
    let (client, mut peer) = tokio::io::duplex(16);
    let mut stream = guard.attach(client);
    tokio::time::sleep(timing.window).await;
    assert!(stream.write_all(b"late").await.is_err());
    drop(stream);
    assert_eq!(peer.read_to_end(&mut sent).await.unwrap(), 0);
    let error = before_connect_with(false, request(), timing, pending::<()>()).await.err().unwrap();
    assert_eq!(error.code, "maintenance_expired");
}
