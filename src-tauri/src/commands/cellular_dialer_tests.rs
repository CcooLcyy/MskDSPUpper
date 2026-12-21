use super::*;
use crate::remote_access::tests::recorded_remote_device;
use parking_lot::Mutex;
use std::sync::Arc;
use tokio::{net::TcpListener, sync::Notify};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{Request, Response};

#[tokio::test]
async fn cellular_request_does_not_run_for_a_stale_target_even_after_reselecting_its_address() {
    let manager = ConnectionManager::new("192.0.2.1:17000".into());
    let target = CellularTarget::from(&manager.connection_target());
    assert!(manager.set_manager_addr("192.0.2.2:17000".into()));
    assert!(manager.set_manager_addr("192.0.2.1:17000".into()));

    let error = on_target(&manager, &target, |_| -> std::future::Ready<CommandResult<()>> {
        panic!("过期请求不能访问当前下位机")
    })
    .await
    .unwrap_err();
    assert_eq!(error.code, "target_changed");
}

#[tokio::test]
async fn cellular_request_is_cancelled_when_the_selected_device_changes() {
    let manager = ConnectionManager::new("192.0.2.1:17000".into());
    let target = CellularTarget::from(&manager.connection_target());
    assert_eq!(serde_json::to_value(&target).unwrap(), serde_json::json!({
        "mode": "direct", "manager_addr": "192.0.2.1:17000", "revision": "0",
    }));
    let selected = &manager;
    let error = on_target(selected, &target, |verified| async move {
        assert_eq!(verified.manager_addr, "192.0.2.1:17000");
        assert!(verified.remote.is_none());
        assert!(selected.set_manager_addr("192.0.2.2:17000".into()));
        std::future::pending::<CommandResult<()>>().await
    })
    .await
    .unwrap_err();
    assert_eq!(error.code, "target_changed");
}

#[allow(dead_code)]
mod fixture {
    tonic::include_proto!("cellular_dialer_proto");
}
use fixture::cellular_dialer_service_server::{CellularDialerService, CellularDialerServiceServer};

const REVISION: u64 = 9_007_199_254_740_993;

#[derive(Default, Clone)]
struct Dialer {
    config: Arc<Mutex<fixture::DialerConfig>>,
    writes: Arc<Mutex<Vec<fixture::SetConfigRequest>>>,
    save_failure: Arc<Mutex<Option<Status>>>,
    interrupt: Arc<Mutex<Option<Arc<Notify>>>>,
}

#[tonic::async_trait]
impl CellularDialerService for Dialer {
    async fn get_config(
        &self,
        _: Request<fixture::Empty>,
    ) -> Result<Response<fixture::DialerConfig>, Status> {
        Ok(Response::new(self.config.lock().clone()))
    }

    async fn get_status(
        &self,
        _: Request<fixture::Empty>,
    ) -> Result<Response<fixture::DialerStatus>, Status> {
        let config = self.config.lock();
        Ok(Response::new(fixture::DialerStatus {
            config_revision: config.revision,
            phase: if config.enabled { 2 } else { 1 },
            ..Default::default()
        }))
    }

    async fn set_config(
        &self,
        request: Request<fixture::SetConfigRequest>,
    ) -> Result<Response<fixture::DialerConfig>, Status> {
        let request = request.into_inner();
        self.writes.lock().push(request.clone());
        if let Some(error) = self.save_failure.lock().take() {
            return Err(error);
        }
        let mut next = request.config.ok_or_else(|| Status::invalid_argument("缺少配置"))?;
        {
            let mut config = self.config.lock();
            if request.expected_revision != Some(config.revision) {
                return Err(Status::aborted("配置已变化"));
            }
            next.revision = config.revision + 1;
            *config = next.clone();
        }
        let interrupt = self.interrupt.lock().take();
        if let Some(interrupt) = interrupt {
            interrupt.notify_one();
            std::future::pending::<()>().await;
        }
        Ok(Response::new(next))
    }
}

async fn dialer_service() -> (String, Dialer) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let dialer = Dialer::default();
    dialer.config.lock().revision = REVISION;
    tokio::spawn(tonic::transport::Server::builder()
        .add_service(CellularDialerServiceServer::new(dialer.clone()))
        .serve_with_incoming(TcpListenerStream::new(listener)));
    (address, dialer)
}

fn enable_request() -> CellularSaveRequest {
    serde_json::from_value(serde_json::json!({
        "expected_revision": REVISION.to_string(),
        "config": {"enabled": true, "apn": "pv.example", "probe_address": "10.2.3.4", "probe_port": 2404},
    })).unwrap()
}

// 选择设备时的服务列表可能尚未收到最新心跳。实际访问按名称开隧道，不依赖直连地址或 PPP。
#[tokio::test]
async fn remote_dialer_reads_and_saves_without_a_ppp_address() {
    let (address, dialer) = dialer_service().await;
    let (remote, opens, _, _server) = recorded_remote_device(address, 0).await;
    let manager = ConnectionManager::new("127.0.0.1:1".into());
    manager.select_remote(Some(remote.clone())).await;
    let wire = serde_json::to_value(CellularTarget::from(&manager.connection_target())).unwrap();
    assert_eq!(wire, serde_json::json!({
        "mode": "remote", "endpoint": remote.endpoint, "device_id": "field",
        "display_name": "现场", "revision": "1",
    }));
    let target = serde_json::from_value(wire).unwrap();
    let read = read_dialer(&manager, &target).await.unwrap();
    assert_eq!(read.config.unwrap().revision, REVISION.to_string());
    let status = read.status.unwrap();
    assert_eq!(status.phase, 1);
    assert!(status.ipv4.is_empty());

    let saved = save_dialer(&manager, &target, enable_request()).await.unwrap();
    assert_eq!(saved.revision, (REVISION + 1).to_string());
    let current = dialer.config.lock().clone();
    assert!(current.enabled);
    assert_eq!(current.apn, "pv.example");
    assert_eq!(current.probe_address, "10.2.3.4");
    assert_eq!(current.probe_port, 2404);
    let stale = save_dialer(&manager, &target, enable_request()).await.err().unwrap();
    assert_eq!(stale.code, "conflict");
    assert_eq!(dialer.writes.lock().len(), 2);
    let opens = opens.lock();
    assert_eq!(opens.len(), 1);
    assert_eq!(opens[0].device_id, "field");
    assert_eq!(opens[0].service, "CellularDialer");
}

// 两个并发读取共享重建后的隧道。设备明确返回的持久化错误不能误报为通信中断。
#[tokio::test]
async fn remote_dialer_recovers_reads_and_preserves_device_save_failures() {
    let (address, dialer) = dialer_service().await;
    let (remote, opens, _, _server) = recorded_remote_device(address, 9).await;
    let manager = ConnectionManager::new("127.0.0.1:1".into());
    manager.select_remote(Some(remote)).await;
    let target = CellularTarget::from(&manager.connection_target());
    let read = read_dialer(&manager, &target).await.unwrap();
    assert_eq!(read.config.unwrap().revision, REVISION.to_string());
    assert_eq!(read.status.unwrap().config_revision, REVISION.to_string());
    assert_eq!(opens.lock().len(), 2);

    *dialer.save_failure.lock() = Some(Status::internal("创建配置数据库目录失败"));
    let error = save_dialer(&manager, &target, enable_request()).await.err().unwrap();
    assert_eq!(error.code, "rpc_error");
    assert!(error.message.contains("创建配置数据库目录失败"));
    assert_eq!(dialer.config.lock().revision, REVISION);
    assert_eq!(dialer.writes.lock().len(), 1);
    assert_eq!(opens.lock().len(), 2);
}

// 下位机已经写入，但回执未到。只读回核对，不再次保存。
#[tokio::test]
async fn lost_dialer_ack_is_read_back_without_replaying_the_write() {
    let (address, dialer) = dialer_service().await;
    let (remote, opens, interrupt, _server) = recorded_remote_device(address, 0).await;
    *dialer.interrupt.lock() = Some(interrupt);
    let manager = ConnectionManager::new("127.0.0.1:1".into());
    manager.select_remote(Some(remote)).await;
    let target = CellularTarget::from(&manager.connection_target());
    let error = tokio::time::timeout(Duration::from_secs(10), save_dialer(&manager, &target, enable_request()))
        .await.unwrap().err().unwrap();
    assert_eq!(error.code, "save_uncertain");
    assert_eq!(opens.lock().len(), 1);
    let read = read_dialer(&manager, &target).await.unwrap();
    assert_eq!(read.config.unwrap().revision, (REVISION + 1).to_string());
    assert_eq!(read.status.unwrap().phase, 2);
    assert_eq!(dialer.writes.lock().len(), 1);
}

#[tokio::test]
async fn remote_dialer_rejects_stale_identity_before_opening_a_tunnel() {
    let (remote, opens, _, _server) = recorded_remote_device("127.0.0.1:1".into(), 10).await;
    let manager = ConnectionManager::new("127.0.0.1:1".into());
    let direct = CellularTarget::from(&manager.connection_target());
    manager.select_remote(Some(remote)).await;
    let selected = manager.connection_target();
    let target = CellularTarget::from(&selected);
    let wire = serde_json::to_value(&target).unwrap();
    for property in ["device_id", "endpoint", "revision"] {
        let mut other = wire.clone();
        other[property] = "other".into();
        let other = serde_json::from_value(other).unwrap();
        let error = save_dialer(&manager, &other, enable_request()).await.err().unwrap();
        assert_eq!(error.code, "target_changed");
    }
    assert_eq!(read_dialer(&manager, &direct).await.err().unwrap().code, "target_changed");
    assert_eq!(read_direct_status(&manager, &selected).await.unwrap_err().code, "target_changed");
    manager.select_direct("127.0.0.1:1".into()).await;
    assert_eq!(save_dialer(&manager, &target, enable_request()).await.err().unwrap().code, "target_changed");
    assert!(opens.lock().is_empty());
}

// 连接已经换代时，迟到的读写均不能在新选择上打开通道。
#[tokio::test]
async fn remote_dialer_does_not_route_an_in_flight_operation_to_another_device() {
    let (first, first_opens, _, _first_server) = recorded_remote_device("127.0.0.1:1".into(), 10).await;
    let (second, second_opens, _, _second_server) = recorded_remote_device("127.0.0.1:1".into(), 10).await;
    let manager = ConnectionManager::new("127.0.0.1:1".into());
    manager.select_remote(Some(first)).await;
    let verified = manager.connection_target();
    manager.select_remote(Some(second)).await;
    assert!(ReadSession::open_remote(&manager, MODULE_NAME, verified.generation).await.is_err());
    let error = save_remote(&manager, verified.generation, SetConfigRequest::default()).await.unwrap_err();
    assert_eq!(error.code, "remote_unavailable");
    let target = CellularTarget::from(&verified);
    let error = read_dialer(&manager, &target).await.err().unwrap();
    assert_eq!(error.code, "target_changed");
    assert!(first_opens.lock().is_empty());
    assert!(second_opens.lock().is_empty());
}

// 平台明确拒绝时，配置和状态都给出原因，不尝试旧的直连设备。
#[tokio::test]
async fn remote_dialer_reports_unavailable_service_offline_and_denied_access() {
    for (mode, reason) in [(16, "未开放"), (15, "离线"), (10, "授权")] {
        let (remote, opens, _, _server) = recorded_remote_device("127.0.0.1:1".into(), mode).await;
        let manager = ConnectionManager::new("127.0.0.1:1".into());
        manager.select_remote(Some(remote)).await;
        let target = CellularTarget::from(&manager.connection_target());
        let read = read_dialer(&manager, &target).await.unwrap();
        for error in [read.config.err().unwrap(), read.status.err().unwrap()] {
            assert!(error.message.contains(reason), "{}", error.message);
            if mode == 16 {
                assert!(error.message.contains("CellularDialer"));
                assert!(error.message.contains("版本"));
            }
        }
        assert_eq!(opens.lock().len(), 1);
    }
}
