use super::*;
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{codegen::BoxStream, Request, Response, Status};

fn ready(instance: &str, sequence: u64) -> FrameEvent {
    FrameEvent {
        kind: FrameEventKind::Ready as i32,
        capture_id: instance.into(),
        sequence,
        ..Default::default()
    }
}

fn frame(conn_id: u32, sequence: u64) -> FrameEvent {
    FrameEvent {
        conn_id,
        conn_name: format!("连接{conn_id}"),
        kind: FrameEventKind::Tx as i32,
        sequence,
        apdu: vec![0x68, 4, 1, 0, 0, 0],
        ..Default::default()
    }
}

#[test]
fn history_preserves_interleaved_links_and_renames_but_not_other_ids() {
    let mut history = History::default();
    history.begin(ready("设备", 42)).unwrap();
    for (id, sequence) in [(1, 43), (2, 44), (1, 45)] {
        history.accept(frame(id, sequence)).unwrap();
    }
    let a = history.page(1, "改名后", None, None);
    assert_eq!((a.total, a.oldest_id, a.latest_id), (2, 1, 2));
    assert_eq!(a.records[0].apdu, [0x68, 4, 1, 0, 0, 0]);
    assert_eq!(history.page(2, "连接2", None, None).total, 1);
    assert_eq!(history.page(3, "连接1", None, None).total, 0);
    assert!(history.page(1, "改名后", Some(2), None).records.is_empty());
}

#[test]
fn hundred_thousand_window_pages_both_ways_and_reports_real_gaps_separately() {
    let mut history = History::default();
    history.begin(ready("采集", 0)).unwrap();
    for sequence in 1..=100_002 {
        history.accept(frame(4, sequence)).unwrap();
    }
    let last = history.page(4, "", None, None);
    assert_eq!((last.total, last.oldest_id, last.latest_id), (100_000, 3, 100_002));
    assert_eq!(last.records.len(), 1000);
    assert_eq!(last.records[0].id, 99_003);
    let older = history.page(4, "", None, Some(99_003));
    assert_eq!(older.records.first().unwrap().id, 98_003);
    assert_eq!(older.records.last().unwrap().id, 99_002);
    let more = history.page(4, "", Some(2), None);
    assert_eq!((more.records[0].id, more.records.len()), (3, 1000));
    assert_eq!(history.page(4, "", Some(1), None).records[0].id, 99_003);
    assert!(history.page(4, "", None, Some(3)).records.is_empty());
    assert_eq!((last.dropped, last.stream_dropped), (0, 0));
}

#[test]
fn resume_uses_only_saved_sequences_and_distinguishes_unknown_interruptions() {
    let mut history = History::default();
    history.begin(ready("甲", 7)).unwrap();
    history.accept(frame(7, 8)).unwrap();
    let resume = history.cursor.clone();
    assert_eq!((resume.capture_id.as_str(), resume.after_sequence), ("甲", 8));
    history.begin(ready("甲", 8)).unwrap();
    history.accept(FrameEvent {
        kind: FrameEventKind::Heartbeat as i32,
        ..Default::default()
    }).unwrap();
    assert_eq!(history.cursor, resume);
    assert_eq!(history.page(7, "", None, None).total, 1);
    history.accept(frame(7, 8)).unwrap();
    // 未声明的跳号必须请求续传，不能将缺失的记录当成已经接收。
    assert!(history.accept(frame(7, 10)).is_err());
    assert_eq!(history.cursor.after_sequence, 8);
    history.accept(FrameEvent {
        kind: FrameEventKind::Dropped as i32,
        sequence: 11,
        dropped_count: 3,
        detail: "监看缓冲已覆盖".into(),
        timestamp_ms: 4567,
        ..Default::default()
    }).unwrap();
    history.accept(FrameEvent {
        kind: FrameEventKind::Dropped as i32,
        sequence: 13,
        dropped_count: 2,
        ..frame(7, 13)
    }).unwrap();
    let page = history.page(7, "", None, None);
    assert_eq!((page.total, page.dropped, page.stream_dropped), (2, 2, 3));
    assert!(page.stream_gap.contains("9–11"));
    assert!(page.stream_gap.contains("监看缓冲已覆盖"));
    assert_eq!(page.stream_gap_ms, 4567);
    assert!(!page.interrupted);
    assert!(history.accept(FrameEvent {
        capture_id: "迟到".into(),
        ..frame(7, 14)
    }).is_err());
    assert_eq!(history.cursor.after_sequence, 13);
    history.begin(ready("乙", 0)).unwrap();
    history.accept(frame(7, 1)).unwrap();
    let page = history.page(7, "", Some(2), None);
    assert!(page.interrupted);
    assert_eq!(page.records.len(), 1);
    assert_eq!(page.records[0].id, 3);
}

// 与增量读取测试共用随机环回端口和 tonic 默认桩，验证真实流的建立与断线游标。
#[allow(dead_code)]
mod mock {
    tonic::include_proto!("iec104_proto");
}

#[derive(Default, Clone)]
struct Device {
    requests: Arc<Mutex<Vec<mock::SubscribeAllFramesRequest>>>,
    legacy: bool,
}

fn response(start: u64, end: u64, close: bool) -> Response<BoxStream<mock::FrameEvent>> {
    use tokio_stream::StreamExt;
    let ready = mock::FrameEvent {
        capture_id: "本轮".into(),
        sequence: start,
        kind: 1,
        ..Default::default()
    };
    let frames = (start + 1..=end).map(|sequence| Ok(mock::FrameEvent {
        conn_name: "电站".into(),
        conn_id: 5,
        sequence,
        kind: 2,
        apdu: vec![0x68, 4, 7, 0, 0, 0],
        ..Default::default()
    }));
    // 续传时在 READY 与第一条数据之间插入保活，不能影响后续采集序号。
    let heartbeat = (start > 0).then(|| Ok(mock::FrameEvent {
        kind: mock::FrameEventKind::Heartbeat as i32,
        ..Default::default()
    }));
    let stream = tokio_stream::once(Ok(ready))
        .chain(tokio_stream::iter(heartbeat))
        .chain(tokio_stream::iter(frames));
    if close {
        Response::new(Box::pin(stream))
    } else {
        Response::new(Box::pin(stream.chain(tokio_stream::pending())))
    }
}

#[tonic::async_trait]
impl mock::iec104_service_server::Iec104Service for Device {
    async fn subscribe_all_frames(
        &self,
        request: Request<mock::SubscribeAllFramesRequest>,
    ) -> Result<Response<BoxStream<mock::FrameEvent>>, Status> {
        let mut calls = self.requests.lock();
        let after = request.get_ref().after_sequence;
        calls.push(request.into_inner());
        if self.legacy {
            return Err(Status::unimplemented("旧设备"));
        }
        Ok(if calls.len() == 1 { response(0, 150, true) } else { response(after, after + 2, false) })
    }

    async fn subscribe_frames(
        &self,
        request: Request<mock::SubscribeFramesRequest>,
    ) -> Result<Response<BoxStream<mock::FrameEvent>>, Status> {
        assert_eq!(request.into_inner().conn_name, "电站");
        Ok(response(0, 1, false))
    }
}

#[tokio::test]
async fn automatic_capture_before_first_view_resumes_without_page_or_duplicate_subscription() {
    let (manager, auth, tasks, device, server, monitor) = fixture(false).await;
    // 从未读取过报文页。重复刷新模块信息不应重置订阅。
    tasks.ready(manager.runtime_generation(), true);
    wait_for(|| tasks.session.lock().as_ref().is_some_and(|session| {
        session.history.lock().cursor.after_sequence == 152
    })).await;
    let page = tasks.read(&manager, &auth, 5, "电站", None, None, None).unwrap();
    assert_eq!(page.total, 152);
    assert_eq!(page.records.last().unwrap().id, 152);
    assert!(!page.interrupted);
    {
        let calls = device.requests.lock();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].capture_id, "本轮");
        assert_eq!(calls[1].after_sequence, 150);
    }
    assert_eq!(tasks.read(&manager, &auth, 5, "电站", Some(page.epoch), Some(151), None)
        .unwrap().records.len(), 1);
    manager.select_direct("127.0.0.1:17001".into()).await;
    assert_eq!(tasks.read(&manager, &auth, 5, "电站", Some(page.epoch), None, None)
        .unwrap().total, 0);
    tasks.enable(None);
    assert!(tasks.session.lock().is_none());
    monitor.abort();
    server.abort();
}

// 第二条流一直保持打开，但不再返回数据或心跳。沿用真实超时，避免只测试显式 EOF。
#[tokio::test]
async fn silent_stream_reconnects_with_saved_cursor_and_keeps_history() {
    let (manager, auth, tasks, device, server, monitor) = fixture(false).await;
    wait_for(|| tasks.session.lock().as_ref().is_some_and(|session| {
        session.history.lock().cursor.after_sequence == 152
    })).await;
    let saved = tasks.read(&manager, &auth, 5, "电站", None, None, None).unwrap();
    timeout(IDLE_TIMEOUT + Duration::from_secs(6), async {
        while device.requests.lock().len() < 3 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.expect("静默断流后未按时重订");
    wait_for(|| tasks.session.lock().as_ref().is_some_and(|session| {
        session.history.lock().cursor.after_sequence == 154
    })).await;
    let page = tasks.read(&manager, &auth, 5, "电站", Some(saved.epoch), Some(152), None).unwrap();
    assert_eq!((page.epoch, page.total, page.records.len()), (saved.epoch, 154, 2));
    assert_eq!(device.requests.lock()[2].after_sequence, 152);
    assert!(!page.interrupted);
    tasks.enable(None);
    monitor.abort();
    server.abort();
}

#[tokio::test]
async fn old_device_accepts_only_the_viewed_link_and_discloses_the_limit() {
    let (manager, auth, tasks, _, server, monitor) = fixture(true).await;
    wait_for(|| {
        let page = tasks.read(&manager, &auth, 5, "电站", None, None, None).unwrap();
        page.status == "legacy" && !page.message.is_empty() && page.total == 1
    }).await;
    tasks.enable(None);
    assert!(tasks.session.lock().is_none());
    monitor.abort();
    server.abort();
}

// 复用现有平台隧道替身。首次读流之前没有任何页面请求，重连也不能落到直连地址。
#[tokio::test]
async fn remote_capture_reopens_the_device_tunnel_with_saved_cursor() {
    let (address, device, server) = serve_device(false).await;
    let (remote, opens, _platform) =
        crate::remote_access::tests::remote_device(address, 0).await;
    let manager = Arc::new(ConnectionManager::new("127.0.0.1:1".into()));
    manager.select_remote(Some(remote)).await;
    let (auth, tasks, monitor) = start_monitor(&manager);
    wait_for(|| tasks.session.lock().as_ref().is_some_and(|s| {
        s.history.lock().cursor.after_sequence == 152
    })).await;
    let page = tasks.read(&manager, &auth, 5, "电站", None, None, None).unwrap();
    assert_eq!((page.total, opens()), (152, 2));
    assert_eq!(device.requests.lock()[1].after_sequence, 150);
    tasks.enable(None);
    monitor.abort();
    server.abort();
}

#[tokio::test]
async fn remote_capture_distinguishes_revocation_from_temporary_unavailability() {
    for (mode, status, reason, minimum_opens) in [
        (10, "error", "服务授权已撤销", 1),
        (15, "reconnecting", "设备当前离线", 2),
        (16, "reconnecting", "设备未开放指定服务", 2),
    ] {
        let (address, device, server) = serve_device(false).await;
        let (remote, opens, _platform) =
            crate::remote_access::tests::remote_device(address, mode).await;
        let manager = Arc::new(ConnectionManager::new("127.0.0.1:1".into()));
        manager.select_remote(Some(remote)).await;
        let (auth, tasks, monitor) = start_monitor(&manager);
        wait_for(|| {
            let page = tasks.read(&manager, &auth, 5, "电站", None, None, None).unwrap();
            page.status == status && page.message.contains(reason) && opens() >= minimum_opens
        }).await;
        if mode == 10 {
            assert_eq!(opens(), 1);
        }
        assert!(device.requests.lock().is_empty());
        tasks.enable(None);
        monitor.abort();
        server.abort();
    }
}

async fn wait_for(expectation: impl Fn() -> bool) {
    timeout(Duration::from_secs(8), async {
        while !expectation() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("未等到预期的监看状态");
}

async fn fixture(legacy: bool) -> (
    Arc<ConnectionManager>, Arc<PlatformAuthManager>, Arc<FrameMonitors>, Device,
    tokio::task::JoinHandle<()>, tokio::task::JoinHandle<()>,
) {
    let (address, device, server) = serve_device(legacy).await;
    let manager = Arc::new(ConnectionManager::new(address.clone()));
    manager.update_module_addr("IEC104", &address);
    let (auth, tasks, monitor) = start_monitor(&manager);
    (manager, auth, tasks, device, server, monitor)
}

async fn serve_device(legacy: bool) -> (String, Device, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let device = Device { legacy, ..Default::default() };
    let service = mock::iec104_service_server::Iec104ServiceServer::new(device.clone());
    let server = tokio::spawn(async move {
        tonic::transport::Server::builder()
            .add_service(service)
            .serve_with_incoming(TcpListenerStream::new(listener))
            .await
            .unwrap();
    });
    (address, device, server)
}

fn start_monitor(manager: &Arc<ConnectionManager>) -> (
    Arc<PlatformAuthManager>, Arc<FrameMonitors>, tokio::task::JoinHandle<()>,
) {
    let tasks = Arc::new(FrameMonitors::default());
    let auth = Arc::new(PlatformAuthManager::test_session(manager.manager_addr()));
    tasks.enable(Some(auth.remote_credentials().unwrap().2));
    tasks.ready(manager.runtime_generation(), true);
    let monitor = tokio::spawn(run_monitor(tasks.clone(), manager.clone(), auth.clone()));
    (auth, tasks, monitor)
}
