use super::*;
use protocol::remote_access_service_server::{RemoteAccessService, RemoteAccessServiceServer};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use tokio::sync::Notify;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{Response, Status};

#[derive(Clone, Default)]
pub(crate) struct Platform {
    mode: Arc<AtomicU8>,
    revoke: Arc<Notify>,
    devices: Vec<Device>,
    lists: Arc<AtomicUsize>,
    queries: Arc<parking_lot::Mutex<Vec<ListDevicesRequest>>>,
    opens: Arc<parking_lot::Mutex<Vec<TunnelOpen>>>,
    relay: Option<String>,
}

// 供同一平台端口同时提供业务测试服务和现有模块隧道。
pub(crate) fn module_relay(address: String) -> RemoteAccessServiceServer<Platform> {
    RemoteAccessServiceServer::new(Platform { relay: Some(address), ..Default::default() })
}
#[tonic::async_trait]
impl RemoteAccessService for Platform {
    async fn list_devices(
        &self,
        request: Request<ListDevicesRequest>,
    ) -> std::result::Result<Response<ListDevicesResponse>, Status> {
        let attempt = self.lists.fetch_add(1, Ordering::SeqCst);
        self.queries.lock().push(request.into_inner());
        match self.mode.load(Ordering::SeqCst) {
            12 if attempt == 0 => return Err(Status::unknown("transport error")),
            13 => return Err(Status::permission_denied("无设备列表权限")),
            14 => return Err(Status::unknown("h2 protocol error: connection reset")),
            _ => {}
        }
        Ok(Response::new(ListDevicesResponse {
            devices: self.devices.clone(),
            ..Default::default()
        }))
    }
    type OpenTunnelStream = ReceiverStream<std::result::Result<TunnelFrame, Status>>;
    async fn open_tunnel(
        &self,
        request: Request<tonic::Streaming<TunnelFrame>>,
    ) -> std::result::Result<Response<Self::OpenTunnelStream>, Status> {
        assert_eq!(
            request.metadata().get("authorization").unwrap(),
            "Bearer test-session"
        );
        let mut input = request.into_inner();
        let (tx, rx) = mpsc::channel(8);
        let mode = self.mode.load(Ordering::SeqCst);
        let revoke = self.revoke.clone();
        let opens = self.opens.clone();
        let relay = self.relay.clone();
        tokio::spawn(async move {
            let Some(Payload::Open(open)) = input.message().await.unwrap().unwrap().payload else {
                panic!("隧道首帧必须为 Open");
            };
            let first = {
                let mut opens = opens.lock();
                opens.push(open);
                opens.len() == 1
            };
            if mode == 10 {
                let _ = tx.send(Err(Status::permission_denied("服务授权已撤销"))).await;
                return;
            }
            if mode == 15 {
                let _ = tx.send(Err(Status::unavailable("设备当前离线"))).await;
                return;
            }
            if mode == 16 {
                let _ = tx.send(Err(Status::not_found("设备未开放指定服务"))).await;
                return;
            }
            if mode == 4 {
                tx.send(Ok(frame(Payload::Data(vec![1])))).await.unwrap();
                return;
            }
            if tx
                .send(Ok(frame(Payload::Ready(TunnelReady {}))))
                .await
                .is_err()
            {
                return;
            }
            if mode == 1 {
                tx.send(Ok(frame(Payload::HalfClose(TunnelHalfClose {}))))
                    .await
                    .unwrap();
                revoke.notified().await;
                let _ = tx.send(Err(Status::permission_denied("授权撤销"))).await;
                return;
            }
            if mode == 2 {
                let _ = tx.send(Ok(frame(Payload::Data(vec![])))).await;
                return;
            }
            if mode == 3 {
                let _ = tx
                    .send(Ok(frame(Payload::HalfClose(TunnelHalfClose {}))))
                    .await;
                let _ = tx.send(Ok(frame(Payload::Data(vec![1])))).await;
                return;
            }
            if mode == 5 {
                let _ = tx
                    .send(Ok(frame(Payload::Data(vec![0; FRAME_LIMIT + 1]))))
                    .await;
                return;
            }
            if mode == 6 {
                let _ = tx.send(Ok(TunnelFrame { payload: None })).await;
                return;
            }
            if mode == 7 || mode == 8 {
                revoke.notified().await;
                let status = if mode == 7 { Status::cancelled("设备更新时关闭隧道") } else { Status::permission_denied("授权撤销") };
                let _ = tx.send(Err(status)).await;
                return;
            }
            if (mode == 9 && first) || mode == 11 {
                // 第一次收到业务字节后丢失连接，模拟已就绪的旧连接中断。
                let _ = input.message().await;
                let _ = tx.send(Err(Status::unknown("h2 protocol error: error reading a body from connection"))).await;
                return;
            }
            if let Some(address) = relay {
                let socket = TcpStream::connect(address).await.unwrap();
                let (mut read, mut write) = socket.into_split();
                let mut buffer = vec![0; FRAME_LIMIT];
                loop {
                    tokio::select! {
                        _ = revoke.notified() => return,
                        next = input.message() => match next {
                            Ok(Some(TunnelFrame { payload: Some(Payload::Data(bytes)) })) => {
                                if write.write_all(&bytes).await.is_err() { break; }
                            }
                            _ => break,
                        },
                        result = read.read(&mut buffer) => match result {
                            Ok(0) | Err(_) => break,
                            Ok(count) => {
                                if tx.send(Ok(frame(Payload::Data(buffer[..count].to_vec())))).await.is_err() { break; }
                            }
                        }
                    }
                }
                return;
            }
            while let Ok(Some(message)) = input.message().await {
                match message.payload.unwrap() {
                    Payload::Data(bytes) => {
                        assert!(bytes.len() <= FRAME_LIMIT);
                        if tx.send(Ok(frame(Payload::Data(bytes)))).await.is_err() {
                            break;
                        }
                    }
                    Payload::HalfClose(_) => {
                        let _ = tx.send(Ok(frame(Payload::Data(b"tail".to_vec())))).await;
                        let _ = tx
                            .send(Ok(frame(Payload::HalfClose(TunnelHalfClose {}))))
                            .await;
                        break;
                    }
                    _ => panic!("不合法的上位机隧道帧"),
                }
            }
        });
        Ok(Response::new(ReceiverStream::new(rx)))
    }
}

async fn platform(mode: u8) -> (String, Platform, JoinHandleAbort) {
    platform_with_devices(mode, Vec::new()).await
}

async fn platform_with_devices(
    mode: u8,
    devices: Vec<Device>,
) -> (String, Platform, JoinHandleAbort) {
    serve_platform(Platform { devices, ..Platform::default() }, mode).await
}

async fn serve_platform(service: Platform, mode: u8) -> (String, Platform, JoinHandleAbort) {
    service.mode.store(mode, Ordering::SeqCst);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(
        tonic::transport::Server::builder()
            .add_service(RemoteAccessServiceServer::new(service.clone()))
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    (endpoint, service, JoinHandleAbort(server.abort_handle()))
}

// 复用隧道服务和实际业务 gRPC 替身，计数的是 OpenTunnel 而不是本地函数调用。
pub(crate) async fn remote_device(
    address: String,
    mode: u8,
) -> (Arc<RemoteConnection>, impl Fn() -> usize, impl Drop) {
    let (remote, opens, _, server) = interruptible_remote_device(address, mode).await;
    (remote, opens, server)
}

pub(crate) async fn interruptible_remote_device(
    address: String,
    mode: u8,
) -> (Arc<RemoteConnection>, impl Fn() -> usize, Arc<Notify>, impl Drop) {
    let (remote, opens, interrupt, server) = recorded_remote_device(address, mode).await;
    (remote, move || opens.lock().len(), interrupt, server)
}

pub(crate) async fn recorded_remote_device(
    address: String,
    mode: u8,
) -> (Arc<RemoteConnection>, Arc<parking_lot::Mutex<Vec<TunnelOpen>>>, Arc<Notify>, impl Drop) {
    let (endpoint, platform, server) =
        serve_platform(Platform { relay: Some(address), ..Platform::default() }, mode).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    let interrupt = platform.revoke.clone();
    (remote, platform.opens, interrupt, server)
}

#[tokio::test]
async fn device_list_reconnects_once_for_transport_only() {
    for (mode, attempts, success) in [(12, 2, true), (13, 1, false), (14, 2, false)] {
        let (endpoint, platform, _server) = platform(mode).await;
        let auth = PlatformAuthManager::test_session(endpoint);
        let result = list_devices(&auth).await;
        assert_eq!(result.is_ok(), success);
        assert_eq!(platform.lists.load(Ordering::SeqCst), attempts);
    }
}

// 历史平台忽略请求字段时仍按完整授权目录筛选。精确校验不能取错设备。
#[tokio::test]
async fn legacy_directory_is_filtered_before_slicing_and_exact_lookup() {
    let devices = ["a", "b", "c"].into_iter().map(|id| Device {
        device_id: id.into(),
        device_sn: format!("000-{id}"),
        display_name: if id == "a" { "其他" } else { "同名" }.into(),
        ..Default::default()
    }).collect();
    let (endpoint, server, _guard) = platform_with_devices(0, devices).await;
    let auth = PlatformAuthManager::test_session(endpoint);
    let page = device_page(&auth, 1, 1, " 同名 ").await.unwrap();
    assert_eq!(page.total, 2);
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].device_id, "c");
    assert_eq!(server.queries.lock()[0], ListDevicesRequest {
        offset: 1, limit: 1, search: "同名".into(), ..Default::default()
    });
    let exact = devices_by_id(&auth, "b").await.unwrap();
    assert_eq!(exact.len(), 1);
    assert_eq!(exact[0].device_id, "b");
    assert_eq!(server.queries.lock()[1].device_id, "b");
    assert_eq!(server.queries.lock()[1].limit, 1);
    assert!(devices_by_id(&auth, "B").await.unwrap().is_empty());
    assert_eq!(device_page(&auth, 0, 4, "000-B").await.unwrap().total, 1);
    assert!(device_page(&auth, 0, 0, "").await.is_err());
    assert!(device_page(&auth, 0, 257, "").await.is_err());
    assert_eq!(server.queries.lock().len(), 4);
}

// 新平台已经按 offset 取过页，不能再把本页当成全量做第二次切片。
#[test]
fn directory_respects_explicit_total_including_zero() {
    let query = ListDevicesRequest { offset: 100, limit: 1, ..Default::default() };
    let reply = ListDevicesResponse {
        devices: vec![Device { device_id: "last".into(), ..Default::default() }],
        total: Some(101),
        revision: "v1".into(),
    };
    let page = directory_page(reply, &query).unwrap();
    assert_eq!(page.total, 101);
    assert_eq!(page.items[0].device_id, "last");
    assert_eq!(page.revision, "v1");
    let empty = ListDevicesResponse { total: Some(0), ..Default::default() };
    assert_eq!(directory_page(empty, &query).unwrap().total, 0);
}

// 铭牌编号按字符串传到上位机，老设备缺省编号时仍保留用于连接的设备 ID。
#[tokio::test]
async fn device_list_keeps_nameplate_separate_from_connection_identity() {
    let devices = vec![
        Device { device_id: "field-a".into(), device_sn: "00042-X".into(), online: true, via_relay: true, ..Default::default() },
        Device { device_id: "field-b".into(), ..Default::default() },
    ];
    let (endpoint, _, _server) = platform_with_devices(0, devices).await;
    let auth = PlatformAuthManager::test_session(endpoint);
    let values = serde_json::to_value(list_devices(&auth).await.unwrap()).unwrap();
    assert_eq!(values[0]["device_id"], "field-a");
    assert_eq!(values[0]["device_sn"], "00042-X");
    assert_eq!(values[0]["via_relay"], true);
    assert_eq!(values[1]["device_id"], "field-b");
    assert_eq!(values[1]["device_sn"], "");
    assert_eq!(values[1]["via_relay"], false);
}

#[test]
fn business_errors_are_not_transport_failures() {
    for status in [
        Status::invalid_argument("transport error"),
        Status::permission_denied("h2 protocol error: forbidden"),
        Status::unavailable("设备当前离线"),
        Status::unknown("设备拒绝操作"),
        Status::unimplemented("旧版本"),
    ] {
        assert!(!is_transport_failure(&status.into()));
    }
}

struct JoinHandleAbort(tokio::task::AbortHandle);
impl Drop for JoinHandleAbort {
    fn drop(&mut self) {
        self.0.abort();
    }
}
async fn pair() -> (TcpStream, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let local = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    (local, listener.accept().await.unwrap().0)
}
pub(crate) fn device() -> RemoteDevice {
    RemoteDevice {
        device_id: "field".into(),
        display_name: "现场".into(),
        online: true,
        allow_grpc: true,
        allow_ssh: true,
        services: vec!["ModuleManager".into(), "ssh".into()],
        device_sn: String::new(),
        via_relay: false,
        agent_version: "test".into(),
    }
}

fn vertical_device(id: &str) -> Device {
    Device {
        device_id: id.into(),
        display_name: id.into(),
        online: true,
        allow_grpc: true,
        allow_ssh: true,
        services: vec!["ModuleManager".into(), "vertical-security".into()],
        device_sn: String::new(),
        via_relay: false,
        agent_version: "test".into(),
    }
}

async fn wait_for_nss3000_status(remote: &RemoteConnection, state: &str) -> serde_json::Value {
    timeout(Duration::from_secs(3), async {
        loop {
            let status = serde_json::to_value(remote.nss3000_forward_status()).unwrap();
            if status["state"].as_str() == Some(state) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| {
        let status = serde_json::to_value(remote.nss3000_forward_status()).unwrap();
        panic!("等待转发状态 {state} 超时，实际为 {status}");
    })
}

async fn assert_tunnel_echo(socket: &mut TcpStream, bytes: &[u8]) {
    socket.write_all(bytes).await.unwrap();
    let mut actual = vec![0; bytes.len()];
    timeout(Duration::from_secs(3), socket.read_exact(&mut actual))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(actual.as_slice(), bytes);
}

// 外部和内置纵密连接相互独立，切换 DSP 及注销会关闭原外部连接。
#[tokio::test]
async fn nss3000_forward_switches_device_and_closes_old_local_socket() {
    let (endpoint, platform, _server) =
        platform_with_devices(0, vec![vertical_device("first"), vertical_device("second")]).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let devices = list_devices(&auth).await.unwrap();
    let first = RemoteConnection::new(devices[0].clone(), auth.clone()).unwrap();
    let second = RemoteConnection::new(devices[1].clone(), auth.clone()).unwrap();
    let owner = Arc::new(Semaphore::new(1));
    first.start_nss3000_forward_on(owner.clone(), SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0));
    let first_status = wait_for_nss3000_status(&first, "listening").await;
    let address: SocketAddrV4 = first_status["local_addr"].as_str().unwrap().parse().unwrap();
    assert_eq!(*address.ip(), Ipv4Addr::LOCALHOST);
    let mut old_external = TcpStream::connect(address).await.unwrap();
    assert_tunnel_echo(&mut old_external, b"first binary \0\xff").await;

    let (mut built_in, built_in_tunnel) = first.vertical_security_socket().await.unwrap();
    assert_tunnel_echo(&mut built_in, b"built-in session").await;
    drop(built_in_tunnel);
    drop(built_in);
    assert_tunnel_echo(&mut old_external, b"external session still open").await;

    second.start_nss3000_forward_on(owner.clone(), address);
    wait_for_nss3000_status(&second, "pending").await;
    assert_tunnel_echo(&mut old_external, b"first target until switch").await;
    first.cancel();
    let mut byte = [0];
    assert_eq!(
        timeout(Duration::from_secs(3), old_external.read(&mut byte))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    drop(old_external);

    let second_status = wait_for_nss3000_status(&second, "listening").await;
    assert_eq!(second_status["local_addr"], first_status["local_addr"]);
    let mut new_external = TcpStream::connect(address).await.unwrap();
    assert_tunnel_echo(&mut new_external, b"second target").await;
    let opens = platform.opens.lock().clone();
    assert_eq!(
        opens
            .iter()
            .map(|open| (open.device_id.as_str(), open.service.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("first", "vertical-security"),
            ("first", "vertical-security"),
            ("second", "vertical-security"),
        ]
    );

    auth.logout().await.unwrap();
    assert_eq!(
        timeout(Duration::from_secs(3), new_external.read(&mut byte))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    let _permit = timeout(Duration::from_secs(3), owner.acquire())
        .await
        .unwrap()
        .unwrap();
    assert!(TcpStream::connect(address).await.is_err());
    assert!(!second.active());
}

// 本机转发端口占用只影响 NSS3000，DSP 运维和内置纵密仍可收发。
#[tokio::test]
async fn nss3000_forward_port_conflict_preserves_dsp_and_built_in_access() {
    let occupied = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let std::net::SocketAddr::V4(address) = occupied.local_addr().unwrap() else {
        panic!("测试要求 IPv4 环回地址");
    };
    let (endpoint, platform, _server) =
        platform_with_devices(0, vec![vertical_device("field")]).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let mut devices = list_devices(&auth).await.unwrap();
    let remote = RemoteConnection::new(devices.pop().unwrap(), auth).unwrap();
    remote.start_nss3000_forward_on(Arc::new(Semaphore::new(1)), address);
    let status = wait_for_nss3000_status(&remote, "port_in_use").await;
    assert!(status["message"]
        .as_str()
        .is_some_and(|message| !message.is_empty()));
    assert_eq!(
        occupied.local_addr().unwrap(),
        std::net::SocketAddr::V4(address)
    );
    assert!(remote.active());

    let mut dsp = TcpStream::connect(remote.adapter("ModuleManager").await.unwrap())
        .await
        .unwrap();
    assert_tunnel_echo(&mut dsp, b"DSP unaffected").await;
    let (mut built_in, _tunnel) = remote.vertical_security_socket().await.unwrap();
    assert_tunnel_echo(&mut built_in, b"built-in unaffected").await;
    let opens = platform.opens.lock().clone();
    assert_eq!(
        opens.iter().map(|open| open.service.as_str()).collect::<Vec<_>>(),
        vec!["ModuleManager", "vertical-security"]
    );
}

// 固定纵密探测必须等平台Ready，非法首帧不能被环回连接误报为成功。
#[tokio::test]
async fn vertical_probe_socket_waits_for_actual_ready_and_rejects_invalid_first_frame() {
    for mode in [0, 4] {
        let (endpoint, _, _server) = platform(mode).await;
        let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
        let remote = RemoteConnection::new(device(), auth).unwrap();
        let result = timeout(Duration::from_secs(3), remote.vertical_security_socket())
            .await
            .unwrap();
        assert_eq!(result.is_ok(), mode == 0);
        remote.cancel();
    }
}

// 注销或主动取消后不得创建新的纵密探测连接。
#[tokio::test]
async fn vertical_probe_rejects_canceled_connection() {
    let auth = Arc::new(PlatformAuthManager::test_session(
        "http://127.0.0.1:1".into(),
    ));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    remote.cancel();
    assert!(remote.vertical_security_socket().await.is_err());
}

// 远程重启的排空条件要求正常双向半关闭；平台撤权提前关闭不能报已转发。
#[tokio::test]
async fn vertical_management_drain_distinguishes_orderly_close_and_revocation() {
    let (endpoint, _, _server) = platform(0).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    let (mut socket, tunnel) = remote.vertical_security_socket().await.unwrap();
    socket.write_all(b"fixture-management").await.unwrap();
    socket.shutdown().await.unwrap();
    let mut received = Vec::new();
    timeout(Duration::from_secs(3), socket.read_to_end(&mut received))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(received.as_slice(), b"fixture-managementtail");
    assert!(tunnel.drain().await);

    let (endpoint, platform, _server) = platform(8).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    let (_socket, tunnel) = remote.vertical_security_socket().await.unwrap();
    platform.revoke.notify_one();
    assert!(!tunnel.drain().await);
}

#[test]
fn remote_control_accepts_validated_http_and_https_endpoints_only() {
    for endpoint in [
        "http://60.208.15.90:50000",
        "http://example.com:50000",
        "http://192.168.1.2:50000",
        "http://localhost:50000",
        "http://127.0.0.1:50000",
        "http://[::1]:50000",
        "https://example.com:50000",
        "https://60.208.15.90",
    ] {
        validate_remote_endpoint(endpoint).unwrap();
    }
    for endpoint in [
        "https://name:password@example.com",
        "http://name:password@localhost:50000",
        "file:///tmp/socket",
        "http://example.com/rpc",
        "http://example.com?token=secret",
        "http://example.com#fragment",
        "not-a-url",
    ] {
        assert!(validate_remote_endpoint(endpoint).is_err());
    }
}

#[test]
fn only_the_registered_tls_origin_can_represent_the_existing_field_platform() {
    let target = "60.208.15.90:50000";
    for origin in ["http://60.208.15.90:50000", "https://60.208.15.90", "https://60.208.15.90:443/"] {
        assert!(same_device_platform(origin, target));
        assert!(!same_device_platform(origin, "other:50000"));
    }
    for origin in ["https://60.208.15.90:50000", "https://60.208.15.90.example", "http://60.208.15.90"] {
        assert!(!same_device_platform(origin, target));
    }
    assert!(!same_device_platform("http://", ""));
}

#[tokio::test]
async fn remote_connection_can_select_existing_public_plaintext_endpoint() {
    let auth = Arc::new(PlatformAuthManager::test_session(
        "http://60.208.15.90:50000".into(),
    ));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    assert!(remote.active());
    assert_eq!(remote.endpoint, "http://60.208.15.90:50000");
}

#[tokio::test]
async fn binary_echo_preserves_tail_after_local_half_close() {
    let (endpoint, _, _server) = platform(0).await;
    let (mut local, socket) = pair().await;
    let transfer = tokio::spawn(async move {
        tunnel(socket, &endpoint, "test-session", "field", "ModuleManager").await
    });
    let bytes: Vec<u8> = (0..100_000).map(|i| (i % 256) as u8).collect();
    local.write_all(&bytes).await.unwrap();
    local.shutdown().await.unwrap();
    let mut actual = Vec::new();
    timeout(Duration::from_secs(3), local.read_to_end(&mut actual))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(actual, [bytes, b"tail".to_vec()].concat());
    timeout(Duration::from_secs(3), transfer)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn remote_half_close_still_observes_revocation_while_local_input_idle() {
    let (endpoint, platform, _server) = platform(1).await;
    let (mut local, socket) = pair().await;
    let transfer =
        tokio::spawn(
            async move { tunnel(socket, &endpoint, "test-session", "field", "ssh").await },
        );
    let mut byte = [0];
    assert_eq!(
        timeout(Duration::from_secs(3), local.read(&mut byte))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    platform.revoke.notify_one();
    assert!(timeout(Duration::from_secs(3), transfer)
        .await
        .unwrap()
        .unwrap()
        .is_err());
    // local 的写方向仍未关闭；撤销必须独立终止隧道。
    drop(local);
}

#[tokio::test]
async fn invalid_ready_empty_oversize_and_data_after_halfclose_are_rejected() {
    for mode in [2, 3, 4, 5, 6] {
        let (endpoint, _, _server) = platform(mode).await;
        let (_local, socket) = pair().await;
        assert!(
            timeout(
                Duration::from_secs(3),
                tunnel(socket, &endpoint, "test-session", "field", "ssh")
            )
            .await
            .unwrap()
            .is_err(),
            "mode {mode}"
        );
    }
}

#[tokio::test]
async fn switching_modes_cancels_listener_and_preserves_remote_when_restoring_direct_address() {
    let (endpoint, _, _server) = platform(0).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    let manager = crate::grpc::connection::ConnectionManager::new("192.0.2.1:17000".into());
    let old_generation = manager.runtime_generation();
    manager.select_remote(Some(remote.clone())).await;
    assert!(manager.is_remote());
    assert!(!manager.set_manager_addr("192.0.2.2:17000".into()));
    assert_eq!(manager.manager_addr(), "192.0.2.1:17000");
    assert!(!manager.update_module_addrs_if_generation(old_generation, HashMap::new()));
    let address = remote.adapter("ssh").await.unwrap();
    assert!(TcpStream::connect(&address).await.is_ok());
    manager.select_remote(None).await;
    assert!(!remote.active());
    timeout(Duration::from_secs(3), async {
        while TcpStream::connect(&address).await.is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(manager.set_manager_addr("192.0.2.2:17000".into()));
}

#[tokio::test]
async fn newly_loaded_module_is_not_blocked_by_initial_device_services() {
    let (endpoint, _, _server) = platform(0).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    // 初始列表不包含 Calc，新增服务访问交由平台使用当前白名单授权。
    assert!(remote.adapter("Calc").await.is_ok());
    assert!(remote.adapter("192.0.2.1:22").await.is_err());
}

#[tokio::test]
async fn cancellation_before_subscribe_is_observed_immediately() {
    let (cancel, _) = watch::channel(false);
    cancel.send_replace(true);
    timeout(
        Duration::from_millis(100),
        wait_canceled(cancel.subscribe()),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn logout_invalidates_remote_access_and_closes_listener() {
    let (endpoint, _, _server) = platform(0).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth.clone()).unwrap();
    let address = remote.adapter("ssh").await.unwrap();
    auth.logout().await.unwrap();
    assert!(!remote.active());
    timeout(Duration::from_secs(3), wait_canceled(remote.subscribe()))
        .await
        .unwrap();
    assert!(remote.adapter("ssh").await.is_err());
    timeout(Duration::from_secs(3), async {
        while TcpStream::connect(&address).await.is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn closing_one_service_does_not_cancel_other_service_or_device_selection() {
    let (endpoint, _, _server) = platform(0).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    let first = remote.adapter("Calc").await.unwrap();
    let second = remote.adapter("ModuleManager").await.unwrap();
    let mut closing = TcpStream::connect(first).await.unwrap();
    closing.shutdown().await.unwrap();
    let mut tail = Vec::new();
    closing.read_to_end(&mut tail).await.unwrap();
    assert!(remote.active());
    let mut other = TcpStream::connect(second).await.unwrap();
    other.write_all(b"still-online").await.unwrap();
    let mut bytes = [0; 12];
    timeout(Duration::from_secs(3), other.read_exact(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&bytes, b"still-online");
}

// 会话专属关闭通知必须打断挂起输入，不等待原任务30秒时限。
#[tokio::test]
async fn update_tunnel_interrupts_pending_input_and_keeps_permission_errors_permanent() {
    for mode in [7, 8] {
        let (endpoint, service, _server) = platform(mode).await;
        let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
        let remote = RemoteConnection::new(device(), auth).unwrap();
        let (_socket, mut guard) = remote.update_ssh_socket().await.unwrap();
        tokio::time::sleep(Duration::from_millis(40)).await;
        service.revoke.notify_one();
        let result: Result<(), String> = timeout(Duration::from_secs(2), guard.run(std::future::pending(), || None)).await.unwrap();
        assert_eq!(result.unwrap_err().contains("LOWER_UPDATE_TUNNEL_INTERRUPTED:"), mode == 7);
        assert!(remote.active());
    }
}

// 已有完整结果优先于同时到达的关闭信号，认证拒绝也不得变为可重试。
#[tokio::test]
async fn update_tunnel_preserves_complete_result_and_identity_rejection() {
    let (endpoint, service, _server) = platform(7).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    let (_socket, mut guard) = remote.update_ssh_socket().await.unwrap();
    service.revoke.notify_one();
    timeout(Duration::from_secs(2), async {
        while guard.closed.borrow().is_none() { guard.closed.changed().await.unwrap(); }
    }).await.unwrap();
    assert_eq!(guard.run(async { Ok::<_,String>(42) }, || None).await.unwrap(), 42);
    let error = guard.run(async { Err::<(),_>("连接已关闭".to_string()) }, || Some("SSH 主机指纹已变化".into())).await.unwrap_err();
    assert_eq!(error, "SSH 主机指纹已变化");
    let error = guard.run(async { Err::<(),_>("未收到命令退出状态".into()) }, || None).await.unwrap_err();
    assert!(error.contains(UPDATE_TUNNEL_INTERRUPTED));
    assert_eq!(guard.run(async { Ok::<_,String>((1, "sudo 权限拒绝")) }, || None).await.unwrap(), (1, "sudo 权限拒绝"));
}

// 等待关闭原因期间才确认的协议拒绝，仍必须优先于可恢复断线。
#[tokio::test]
async fn update_tunnel_rechecks_late_permanent_rejection() {
    let (endpoint, service, _server) = platform(7).await;
    let auth = Arc::new(PlatformAuthManager::test_session(endpoint));
    let remote = RemoteConnection::new(device(), auth).unwrap();
    let (_socket, mut guard) = remote.update_ssh_socket().await.unwrap();
    let rejection = Arc::new(parking_lot::Mutex::new(None));
    let checked = Arc::new(Notify::new());
    let deferred_rejection = rejection.clone();
    let deferred_checked = checked.clone();
    let report = tokio::spawn(async move {
        deferred_checked.notified().await;
        *deferred_rejection.lock() = Some("SSH 响应协议失败".to_string());
        service.revoke.notify_one();
    });
    let result: std::result::Result<(), String> = timeout(
        Duration::from_secs(2),
        guard.run(async { Err("SSH 响应暂时结束".into()) }, || {
            let current = rejection.lock().clone();
            checked.notify_one();
            current
        }),
    ).await.unwrap();
    assert_eq!(result.unwrap_err(), "SSH 响应协议失败");
    report.await.unwrap();
}
