use super::*;
use crate::remote_access::protocol::{
    field_relay_service_server::{FieldRelayService, FieldRelayServiceServer},
    remote_access_service_server::{RemoteAccessService, RemoteAccessServiceServer},
    Device, ListDevicesRequest, ListDevicesResponse, RelayPacket, TunnelFrame,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::{net::TcpListener, sync::mpsc, task::JoinSet};
use tokio_stream::wrappers::{ReceiverStream, TcpListenerStream};
use tonic::{transport::Server, Request, Response, Status, Streaming};

#[allow(dead_code)]
mod manager {
    tonic::include_proto!("module_manager_proto");
}
use manager::module_manage_server::{ModuleManage, ModuleManageServer};

const ID: &str = "field-1";
const TUNNEL: &str = "af1047e5202b4fffa5d0139c1d40224a";
const LIMIT: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct Dsp(Arc<Mutex<manager::PlatformAccessStatus>>, Duration);

// 使用独立的测试管理器，直连通道只能读身份，不能提交平台配置。
#[tonic::async_trait]
impl ModuleManage for Dsp {
    async fn get_platform_access_config(
        &self,
        request: Request<manager::Empty>,
    ) -> Result<Response<manager::PlatformAccessStatus>, Status> {
        assert!(request.metadata().get("authorization").is_none());
        if !self.1.is_zero() {
            sleep(self.1).await;
        }
        Ok(Response::new(self.0.lock().clone()))
    }
    async fn set_platform_access_config(
        &self,
        _: Request<manager::SetPlatformAccessConfigRequest>,
    ) -> Result<Response<manager::PlatformAccessStatus>, Status> {
        panic!("中继不能写入设备配置")
    }
    async fn get_module_info(
        &self,
        _: Request<manager::Empty>,
    ) -> Result<Response<manager::ModuleInfos>, Status> {
        Err(Status::unimplemented("未使用"))
    }
    async fn get_running_module_info(
        &self,
        _: Request<manager::Empty>,
    ) -> Result<Response<manager::ModuleRunningInfos>, Status> {
        Err(Status::unimplemented("未使用"))
    }
    async fn start_module(
        &self,
        _: Request<manager::ModuleInfo>,
    ) -> Result<Response<manager::Empty>, Status> {
        Err(Status::unimplemented("未使用"))
    }
    async fn stop_module(
        &self,
        _: Request<manager::ModuleInfo>,
    ) -> Result<Response<manager::Empty>, Status> {
        Err(Status::unimplemented("未使用"))
    }
    async fn upload_module(
        &self,
        _: Request<manager::Empty>,
    ) -> Result<Response<manager::Empty>, Status> {
        Err(Status::unimplemented("未使用"))
    }
    async fn delete_module(
        &self,
        _: Request<manager::ModuleInfo>,
    ) -> Result<Response<manager::Empty>, Status> {
        Err(Status::unimplemented("未使用"))
    }
    async fn save_module_start_config(
        &self,
        _: Request<manager::ModuleInfos>,
    ) -> Result<Response<manager::Empty>, Status> {
        Err(Status::unimplemented("未使用"))
    }
}

#[derive(Clone)]
struct Directory {
    devices: Arc<Mutex<Vec<Device>>>,
    queries: Arc<AtomicUsize>,
}

#[tonic::async_trait]
impl RemoteAccessService for Directory {
    async fn list_devices(
        &self,
        request: Request<ListDevicesRequest>,
    ) -> Result<Response<ListDevicesResponse>, Status> {
        assert_eq!(
            request.metadata().get("authorization").unwrap(),
            "Bearer test-session"
        );
        self.queries.fetch_add(1, Ordering::SeqCst);
        Ok(Response::new(ListDevicesResponse {
            devices: self.devices.lock().clone(),
            ..Default::default()
        }))
    }
    type OpenTunnelStream = ReceiverStream<Result<TunnelFrame, Status>>;
    async fn open_tunnel(
        &self,
        _: Request<Streaming<TunnelFrame>>,
    ) -> Result<Response<Self::OpenTunnelStream>, Status> {
        panic!("现场中继不能反向选择平台设备")
    }
}

type Replies = ReceiverStream<Result<RelayPacket, Status>>;

struct Call {
    input: Streaming<RelayPacket>,
    output: mpsc::Sender<Result<RelayPacket, Status>>,
    data: bool,
    platform: bool,
}

impl Call {
    async fn expect(&mut self, packet: RelayPacket) {
        let got = timeout(LIMIT, self.input.message())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(got, packet);
    }
    async fn reply(&self, packet: RelayPacket) {
        timeout(LIMIT, self.output.send(Ok(packet)))
            .await
            .unwrap()
            .unwrap();
    }
    async fn closed(mut self) {
        timeout(LIMIT, async {
            tokio::select! {
                _ = self.output.closed() => {},
                result = self.input.message() => assert!(!matches!(result, Ok(Some(_)))),
            }
        })
        .await
        .expect("旧流未及时关闭");
    }
}

#[derive(Clone)]
struct Peer {
    platform: bool,
    incoming: mpsc::UnboundedSender<Call>,
}
impl Peer {
    fn open(&self, request: Request<Streaming<RelayPacket>>, data: bool) -> Response<Replies> {
        let credential = request.metadata().get("authorization");
        if self.platform {
            assert_eq!(credential.unwrap(), "Bearer test-session");
        } else {
            assert!(credential.is_none(), "不可将登录会话发给 DSP");
        }
        let (output, receiver) = mpsc::channel(4);
        self.incoming
            .send(Call {
                input: request.into_inner(),
                output,
                data,
                platform: self.platform,
            })
            .unwrap();
        Response::new(ReceiverStream::new(receiver))
    }
}

#[tonic::async_trait]
impl FieldRelayService for Peer {
    type ConnectRelayStream = Replies;
    type AttachRelayStream = Replies;
    async fn connect_relay(
        &self,
        request: Request<Streaming<RelayPacket>>,
    ) -> Result<Response<Self::ConnectRelayStream>, Status> {
        Ok(self.open(request, false))
    }
    async fn attach_relay(
        &self,
        request: Request<Streaming<RelayPacket>>,
    ) -> Result<Response<Self::AttachRelayStream>, Status> {
        Ok(self.open(request, true))
    }
}

fn protected(value: u8) -> RelayPacket {
    RelayPacket {
        sealed: vec![value; 32],
        ..Default::default()
    }
}

struct Fixture {
    manager: Arc<ConnectionManager>,
    auth: Arc<PlatformAuthManager>,
    monitor: Arc<FieldRelayMonitor>,
    dsp: Dsp,
    directory: Directory,
    incoming: mpsc::UnboundedReceiver<Call>,
    _tasks: JoinSet<()>,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_read_delay(Duration::ZERO).await
    }

    async fn with_read_delay(delay: Duration) -> Self {
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let manager = Arc::new(ConnectionManager::new(
            local.local_addr().unwrap().to_string(),
        ));
        let platform_target = remote.local_addr().unwrap().to_string();
        let auth = Arc::new(PlatformAuthManager::test_session(format!(
            "http://{platform_target}"
        )));
        let dsp = Dsp(
            Arc::new(Mutex::new(manager::PlatformAccessStatus {
                enabled: true,
                device_id: ID.into(),
                token_configured: true,
                platform_target,
                ..Default::default()
            })),
            delay,
        );
        let directory = Directory {
            devices: Arc::new(Mutex::new(vec![Device {
                device_id: ID.into(),
                allow_grpc: true,
                ..Default::default()
            }])),
            queries: Arc::default(),
        };
        let mut tasks = JoinSet::new();
        let (sender, incoming) = mpsc::unbounded_channel();
        let local_service = Peer {
            platform: false,
            incoming: sender.clone(),
        };
        let remote_service = Peer {
            platform: true,
            incoming: sender,
        };
        let local_server = Server::builder()
            .add_service(ModuleManageServer::new(dsp.clone()))
            .add_service(FieldRelayServiceServer::new(local_service));
        let remote_server = Server::builder()
            .add_service(RemoteAccessServiceServer::new(directory.clone()))
            .add_service(FieldRelayServiceServer::new(remote_service));
        tasks.spawn(async move {
            local_server
                .serve_with_incoming(TcpListenerStream::new(local))
                .await
                .unwrap();
        });
        tasks.spawn(async move {
            remote_server
                .serve_with_incoming(TcpListenerStream::new(remote))
                .await
                .unwrap();
        });
        let monitor = Arc::new(FieldRelayMonitor::default());
        tasks.spawn(run_with_interval(
            monitor.clone(),
            manager.clone(),
            auth.clone(),
            Duration::from_millis(100),
        ));
        Self {
            manager,
            auth,
            monitor,
            dsp,
            directory,
            incoming,
            _tasks: tasks,
        }
    }

    fn start(&self) {
        self.monitor
            .enable(Some(self.auth.remote_credentials().unwrap().2));
        self.monitor
            .ready(&self.manager, self.manager.runtime_generation());
    }
    fn status(&self) -> FieldRelayStatus {
        self.monitor.status(&self.manager, &self.auth)
    }
    async fn wait(&self, phase: Phase) {
        timeout(LIMIT, async {
            while self.status().state != phase {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("期望 {phase:?}，当前为 {:?}", self.status().state));
    }
    async fn call(&mut self, platform: bool, data: bool, initial: RelayPacket) -> Call {
        let mut call = timeout(LIMIT, self.incoming.recv()).await.unwrap().unwrap();
        assert_eq!((call.platform, call.data), (platform, data));
        call.expect(initial).await;
        call
    }
    async fn connect(&mut self) -> (Call, Call) {
        let first = RelayPacket {
            device_id: ID.into(),
            ..Default::default()
        };
        let mut dsp = self.call(false, false, first.clone()).await;
        let challenge = RelayPacket {
            nonce: vec![7; 32],
            ..first
        };
        dsp.reply(challenge.clone()).await;
        let mut platform = self.call(true, false, challenge).await;
        let welcome = RelayPacket {
            device_id: ID.into(),
            nonce: vec![8; 32],
            ..protected(1)
        };
        platform.reply(welcome.clone()).await;
        dsp.expect(welcome).await;
        dsp.reply(protected(2)).await;
        platform.expect(protected(2)).await;
        assert_eq!(self.status().state, Phase::Connecting);
        platform.reply(protected(3)).await;
        dsp.expect(protected(3)).await;
        self.wait(Phase::Relaying).await;
        (dsp, platform)
    }
    async fn attach(&mut self, control: &Call) -> (Call, Call) {
        let hint = RelayPacket {
            tunnel_id: TUNNEL.into(),
            ..Default::default()
        };
        control.reply(hint.clone()).await;
        let open = RelayPacket {
            device_id: ID.into(),
            nonce: vec![8; 32],
            ..hint
        };
        let mut dsp = self.call(false, true, open.clone()).await;
        let ticket = RelayPacket {
            sealed: vec![5; 64],
            ..open
        };
        dsp.reply(ticket.clone()).await;
        let platform = self.call(true, true, ticket).await;
        platform.reply(protected(6)).await;
        dsp.expect(protected(6)).await;
        (dsp, platform)
    }
}

// 只有同时满足在线工作台、当前直连就绪、现场身份和平台模块授权才允许申请中继。
#[tokio::test]
async fn checks_live_identity_and_authorization_before_requesting_a_relay() {
    let mut fixture = Fixture::new().await;
    fixture
        .monitor
        .ready(&fixture.manager, fixture.manager.runtime_generation());
    tokio::task::yield_now().await;
    assert_eq!(fixture.directory.queries.load(Ordering::SeqCst), 0);
    let saved = fixture.dsp.0.lock().clone();
    fixture.dsp.0.lock().device_id.clear();
    fixture.start();
    fixture.wait(Phase::Unregistered).await;
    *fixture.dsp.0.lock() = manager::PlatformAccessStatus {
        enabled: false,
        ..saved.clone()
    };
    fixture.wait(Phase::Disabled).await;
    fixture.dsp.0.lock().enabled = true;
    fixture.dsp.0.lock().token_configured = false;
    fixture.wait(Phase::Unregistered).await;
    *fixture.dsp.0.lock() = manager::PlatformAccessStatus {
        platform_target: "different:50000".into(),
        ..saved.clone()
    };
    fixture.wait(Phase::Mismatch).await;
    assert_eq!(fixture.directory.queries.load(Ordering::SeqCst), 0);
    fixture.directory.devices.lock()[0].allow_grpc = false;
    *fixture.dsp.0.lock() = saved;
    fixture.wait(Phase::Unauthorized).await;
    fixture.directory.devices.lock().clear();
    timeout(LIMIT, async {
        while fixture.status().message != "请核对平台备案、设备启用状态和账号授权"
        {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(fixture.status().state, Phase::Unauthorized);
    assert!(fixture.incoming.try_recv().is_err());
}

// 下位机可能用满 6 秒核验原出口。等到身份回读后，出口失败不能阻止中继申请。
#[tokio::test]
async fn slow_failed_egress_check_allows_relay_within_the_config_read_deadline() {
    let mut fixture = Fixture::with_read_delay(Duration::from_secs(6)).await;
    fixture.dsp.0.lock().network_error = "普通外网不可用".into();
    fixture.start();
    let mut local = timeout(Duration::from_secs(9), fixture.incoming.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(!local.platform && !local.data);
    local
        .expect(RelayPacket {
            device_id: ID.into(),
            ..Default::default()
        })
        .await;
    assert_eq!(fixture.directory.queries.load(Ordering::SeqCst), 1);
}

// 验证原模块优先、其他现场电脑不抢占、离线时自动接管、原通道恢复后释放所有关联流。
#[tokio::test]
async fn original_route_preempts_the_relay_without_interrupting_direct_work() {
    let mut fixture = Fixture::new().await;
    fixture.directory.devices.lock()[0].online = true;
    fixture.start();
    fixture.wait(Phase::Direct).await;
    // 原远程保持在线且设备 ID 不变时也应重新发布换证后的精确修订。
    fixture.dsp.0.lock().revision = 9_007_199_254_740_993;
    timeout(LIMIT, async {
        while fixture.status().config_revision != "9007199254740993" {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(fixture.status().state, Phase::Direct);
    fixture.directory.devices.lock()[0].via_relay = true;
    fixture.wait(Phase::OtherRelay).await;
    assert!(fixture.incoming.try_recv().is_err());
    fixture.directory.devices.lock()[0].online = false;
    let (control, mut platform_control) = fixture.connect().await;
    let (mut dsp, mut platform) = fixture.attach(&control).await;
    // 通知只能被本机消费，平台控制流下一条收到的仍应是 DSP 心跳。
    control.reply(protected(7)).await;
    platform_control.expect(protected(7)).await;
    let large = RelayPacket {
        sealed: (0..65_600).map(|i| i as u8).collect(),
        ..Default::default()
    };
    dsp.reply(large.clone()).await;
    platform.expect(large).await;
    platform.reply(protected(8)).await;
    dsp.expect(protected(8)).await;
    let address = fixture.manager.manager_addr();
    assert!(!fixture.manager.set_manager_addr(address.clone()));
    fixture.start();
    control.reply(protected(9)).await;
    platform_control.expect(protected(9)).await;
    {
        let mut devices = fixture.directory.devices.lock();
        devices[0].online = true;
        devices[0].via_relay = false;
    }
    platform_control
        .output
        .send(Err(Status::unavailable("preempted")))
        .await
        .unwrap();
    fixture.wait(Phase::Direct).await;
    control.closed().await;
    dsp.closed().await;
    platform.closed().await;
    assert_eq!(fixture.manager.manager_addr(), address);
    assert!(!fixture.manager.is_remote());
    assert!(fixture.incoming.try_recv().is_err());
}

// 同址重连、工作台切换、换址、远程选择和登出均作废早先的中继。新直连单独握手。
#[tokio::test]
async fn invalidation_cancels_open_and_pending_streams_before_another_ready_event() {
    let mut fixture = Fixture::new().await;
    fixture.start();
    let (old, _platform) = fixture.connect().await;
    let previous = fixture.manager.runtime_generation();
    fixture.manager.clear_runtime_cache();
    fixture.monitor.invalidate_old_runtime(&fixture.manager);
    fixture.monitor.ready(&fixture.manager, previous);
    assert_eq!(fixture.status().state, Phase::Idle);
    old.closed().await;
    assert!(fixture.incoming.try_recv().is_err());
    fixture.start();
    let first = RelayPacket {
        device_id: ID.into(),
        ..Default::default()
    };
    let waiting = fixture.call(false, false, first).await;
    fixture.monitor.enable(None);
    waiting.closed().await;
    assert_eq!(fixture.status().state, Phase::Idle);
    fixture.start();
    let (old, _platform) = fixture.connect().await;
    let address = fixture.manager.manager_addr();
    fixture.manager.set_manager_addr("127.0.0.1:1".into());
    old.closed().await;
    assert_eq!(fixture.status().state, Phase::Idle);
    fixture.manager.select_direct(address.clone()).await;
    fixture.start();
    let (old, _platform) = fixture.connect().await;
    let remote = crate::remote_access::RemoteConnection::new(
        crate::remote_access::tests::device(),
        fixture.auth.clone(),
    )
    .unwrap();
    fixture.manager.select_remote(Some(remote)).await;
    old.closed().await;
    fixture.start();
    assert_eq!(fixture.status().state, Phase::Idle);
    fixture.manager.select_direct(address).await;
    fixture.start();
    let (old, _platform) = fixture.connect().await;
    fixture.auth.logout().await.unwrap();
    old.closed().await;
    assert_eq!(fixture.status().state, Phase::Idle);
    assert!(fixture.status().device_id.is_empty());
}

// 失效登录代次无法建立中继。直连仍有效时，新登录和快速重新进入工作台都要重新握手。
#[tokio::test]
async fn resumed_workspace_rechecks_login_without_requiring_another_module_refresh() {
    let mut fixture = Fixture::new().await;
    fixture.start();
    let (old, _old_platform) = fixture.connect().await;
    let login = fixture.auth.remote_credentials().unwrap().2;
    fixture.monitor.enable(Some(login.wrapping_add(1)));
    old.closed().await;
    assert_eq!(fixture.status().state, Phase::Idle);
    assert!(fixture.incoming.try_recv().is_err());
    fixture.monitor.enable(Some(login));
    let (current, _current_platform) = fixture.connect().await;
    fixture.monitor.enable(None);
    fixture.monitor.enable(Some(login));
    assert_eq!(fixture.status().state, Phase::Idle);
    current.closed().await;
    let (_new, _new_platform) = fixture.connect().await;
    assert_eq!(
        fixture.status().manager_address,
        fixture.manager.manager_addr()
    );
    assert_eq!(
        fixture.status().connection_generation,
        fixture.manager.runtime_generation().to_string(),
    );
}

// 第一条隧道迟迟没有首帧，心跳和第二条隧道仍能前进。超大包只终止相应的业务流。
#[tokio::test]
async fn pending_duplicate_and_oversized_data_streams_do_not_block_control() {
    let mut fixture = Fixture::new().await;
    fixture.start();
    let (control, mut platform) = fixture.connect().await;
    let hint = RelayPacket {
        tunnel_id: "waiting".into(),
        ..Default::default()
    };
    control.reply(hint.clone()).await;
    let initial = RelayPacket {
        device_id: ID.into(),
        nonce: vec![8; 32],
        ..hint.clone()
    };
    let stalled = fixture.call(false, true, initial).await;
    control.reply(hint).await;
    control.reply(protected(10)).await;
    platform.expect(protected(10)).await;
    let (mut local_data, mut remote_data) = fixture.attach(&control).await;
    local_data.reply(protected(11)).await;
    remote_data.expect(protected(11)).await;
    remote_data.reply(protected(12)).await;
    local_data.expect(protected(12)).await;
    local_data
        .reply(RelayPacket {
            sealed: vec![13; 128 * 1024 + 1],
            ..Default::default()
        })
        .await;
    remote_data.closed().await;
    control.reply(protected(14)).await;
    platform.expect(protected(14)).await;
    assert_eq!(fixture.status().state, Phase::Relaying);
    assert!(fixture.incoming.try_recv().is_err());
    fixture.monitor.enable(None);
    stalled.closed().await;
}

// 平台只接收 DSP 回读身份对应的随机数。错误身份或混合字段的首包不能触发平台注册。
#[tokio::test]
async fn rejects_changed_device_identity_before_sending_a_platform_challenge() {
    let mut fixture = Fixture::new().await;
    fixture.start();
    let first = RelayPacket {
        device_id: ID.into(),
        ..Default::default()
    };
    let dsp = fixture.call(false, false, first.clone()).await;
    dsp.reply(RelayPacket {
        device_id: "other-device".into(),
        nonce: vec![7; 32],
        ..Default::default()
    })
    .await;
    dsp.closed().await;
    let dsp = fixture.call(false, false, first.clone()).await;
    fixture.directory.devices.lock()[0].online = true;
    dsp.reply(RelayPacket {
        nonce: vec![7; 32],
        sealed: vec![0; 64],
        ..first
    })
    .await;
    dsp.closed().await;
    fixture.wait(Phase::Direct).await;
    assert!(fixture.incoming.try_recv().is_err());
}

// 错误的会话随机数不能通过本机附着校验，单条流失败不能打断控制心跳。
#[tokio::test]
async fn stale_ticket_and_invalid_control_envelope_never_cross_peer_boundaries() {
    let mut fixture = Fixture::new().await;
    fixture.start();
    let (control, mut platform) = fixture.connect().await;
    let hint = RelayPacket {
        tunnel_id: TUNNEL.into(),
        ..Default::default()
    };
    control.reply(hint.clone()).await;
    let initial = RelayPacket {
        device_id: ID.into(),
        nonce: vec![8; 32],
        ..hint
    };
    let dsp = fixture.call(false, true, initial.clone()).await;
    dsp.reply(RelayPacket {
        nonce: vec![99; 32],
        sealed: vec![4; 24],
        ..initial
    })
    .await;
    dsp.closed().await;
    assert!(fixture.incoming.try_recv().is_err());
    control.reply(protected(22)).await;
    platform.expect(protected(22)).await;
    fixture.directory.devices.lock()[0].online = true;
    platform
        .reply(RelayPacket {
            tunnel_id: TUNNEL.into(),
            ..Default::default()
        })
        .await;
    control.closed().await;
    fixture.wait(Phase::Direct).await;
    assert!(fixture.incoming.try_recv().is_err());
}

// 缺少接口或授权已撤销时只展示本地固定提示，远端异常正文和会话令牌不会进入 IPC。
#[tokio::test]
async fn legacy_device_and_revoked_grant_report_only_sanitized_status() {
    let mut fixture = Fixture::new().await;
    fixture.start();
    let first = RelayPacket {
        device_id: ID.into(),
        ..Default::default()
    };
    let dsp = fixture.call(false, false, first.clone()).await;
    dsp.output
        .send(Err(Status::unimplemented("hidden-detail")))
        .await
        .unwrap();
    fixture.wait(Phase::Unsupported).await;
    assert!(!serde_json::to_string(&fixture.status())
        .unwrap()
        .contains("hidden-detail"));
    let dsp = fixture.call(false, false, first.clone()).await;
    let challenge = RelayPacket {
        nonce: vec![1; 32],
        ..first
    };
    dsp.reply(challenge.clone()).await;
    let platform = fixture.call(true, false, challenge).await;
    platform
        .output
        .send(Err(Status::permission_denied("hidden-detail")))
        .await
        .unwrap();
    fixture.wait(Phase::Unauthorized).await;
    let value = serde_json::to_string(&fixture.status()).unwrap();
    assert!(!value.contains("hidden-detail") && !value.contains("test-session"));
}
