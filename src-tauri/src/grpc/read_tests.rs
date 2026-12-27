use super::*;
use crate::grpc::{agc::AgcClient, data_center::DataCenterClient, modbus_rtu::ModbusRtuClient};
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{codec::CompressionEncoding, Code};

#[allow(dead_code)]
mod dc {
    tonic::include_proto!("data_center_proto");
}
#[allow(dead_code)]
mod rtu {
    tonic::include_proto!("modbus_rtu_proto");
}
#[allow(dead_code)]
mod agc {
    tonic::include_proto!("agc_proto");
}
use agc::agc_service_server::{AgcService, AgcServiceServer};
use dc::data_center_service_server::{DataCenterService, DataCenterServiceServer};
use rtu::modbus_rtu_service_server::{ModbusRtuService, ModbusRtuServiceServer};

#[derive(Clone, Default)]
struct Device {
    points: Arc<Mutex<Vec<dc::ReadVisiblePointsRequest>>>,
    pages: Arc<Mutex<Vec<dc::QueryPageRequest>>>,
    links: Arc<Mutex<Vec<String>>>,
    writes: Arc<AtomicU64>,
    route_requests: Arc<Mutex<Vec<dc::ListRoutesRequest>>>,
    connection_reads: Arc<AtomicU64>,
    stall_next_read: Arc<AtomicBool>,
    interrupt_write: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
    interrupt_group_read: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
    group_reads: Arc<AtomicU64>,
}

#[tonic::async_trait]
impl AgcService for Device {
    async fn list_groups(
        &self,
        request: Request<agc::Empty>,
    ) -> Result<Response<agc::ListGroupsResponse>, Status> {
        self.group_reads.fetch_add(1, Ordering::Relaxed);
        let interrupt = self.interrupt_group_read.lock().take();
        if let Some(interrupt) = interrupt {
            interrupt.notify_one();
            std::future::pending::<()>().await;
        }
        let mut group = agc::GroupInfo { conn_id: 81, ..Default::default() };
        if let Some(value) = request.metadata().get("x-msk-group-summary") {
            assert_eq!(value, "1");
            group.summary_member_count = Some(3000);
        }
        Ok(Response::new(agc::ListGroupsResponse { groups: vec![group] }))
    }
}

fn check_metadata<T>(request: &Request<T>) {
    assert_eq!(request.metadata().get("x-msk-accept-gzip").unwrap(), "1");
    assert!(request.metadata().get("grpc-encoding").is_none());
}

#[tonic::async_trait]
impl DataCenterService for Device {
    async fn query_page(
        &self,
        request: Request<dc::QueryPageRequest>,
    ) -> Result<Response<dc::QueryPageResponse>, Status> {
        check_metadata(&request);
        let query = request.into_inner();
        self.pages.lock().push(query.clone());
        if query.search == "旧设备" {
            return Err(Status::unimplemented("设备没有分页接口"));
        }
        if query.limit > 512 {
            return Err(Status::invalid_argument("窗口过大"));
        }
        let mut response = dc::QueryPageResponse {
            total: 614,
            available: 614,
            revision: "1/4".into(),
            ..Default::default()
        };
        for i in query.offset..query.offset.saturating_add(query.limit).min(response.total) {
            response.points.push(dc::Endpoint {
                conn_id: query.conn_ids[0],
                module_name: "RTU".into(),
                conn_name: "逆变器".into(),
                tag: format!("目标点位{i}"),
            });
        }
        Ok(Response::new(response))
    }

    async fn list_connections(
        &self,
        request: Request<dc::Empty>,
    ) -> Result<Response<dc::ListConnectionsResponse>, Status> {
        check_metadata(&request);
        self.connection_reads.fetch_add(1, Ordering::Relaxed);
        if self.stall_next_read.swap(false, Ordering::SeqCst) {
            std::future::pending::<()>().await;
        }
        Ok(Response::new(dc::ListConnectionsResponse {
            conns: vec![dc::ConnectionInfo {
                conn_id: 1,
                module_name: "A".into(),
                conn_name: "a".into(),
                tag_count: Some(614),
            }],
        }))
    }

    async fn get_conn_tags(
        &self,
        request: Request<dc::GetConnTagsRequest>,
    ) -> Result<Response<dc::ConnTags>, Status> {
        check_metadata(&request);
        Ok(Response::new(dc::ConnTags {
            conn_id: request.into_inner().conn_id,
            tags: (0..614).map(|i| format!("目标点位{i}")).collect(),
            ..Default::default()
        }))
    }

    async fn list_routes(
        &self,
        request: Request<dc::ListRoutesRequest>,
    ) -> Result<Response<dc::ListRoutesResponse>, Status> {
        use sha2::{Digest, Sha256};

        check_metadata(&request);
        let request = request.into_inner();
        self.route_requests.lock().push(request.clone());
        // 与下位机共用固定线格式样例，源 (1, A/a, x) 到目标 (2, B/b, y)。
        let bytes = b"\x0a\x1a\x0a\x0b\x08\x01\x12\x01x\x1a\x01A\x22\x01a\x12\x0b\x08\x02\x12\x01y\x1a\x01B\x22\x01b";
        let mut response = dc::ListRoutesResponse::decode(bytes.as_slice()).unwrap();
        if request.src_conn_id == 1 {
            // 旧端点仅含编号和标签，模拟按需补查连接注册表。
            let source = response.routes[0].src.as_mut().unwrap();
            source.module_name.clear();
            source.conn_name.clear();
        } else if request.known_routes_sha256 == Sha256::digest(bytes).to_vec() {
            response.routes.clear();
            response.not_modified = true;
        }
        Ok(Response::new(response))
    }

    async fn read_visible_points(
        &self,
        request: Request<dc::ReadVisiblePointsRequest>,
    ) -> Result<Response<dc::ReadVisiblePointsResponse>, Status> {
        check_metadata(&request);
        let request = request.into_inner();
        self.points.lock().push(request.clone());
        match request.conn_id {
            2 => return Err(Status::unimplemented("旧设备")),
            3 => return Err(Status::unavailable("连接中断")),
            6 if request.cursor == "失效" => tokio::time::sleep(Duration::from_secs(2)).await,
            6 => std::future::pending::<()>().await,
            _ => {}
        }
        let mut response = dc::ReadVisiblePointsResponse::default();
        if request.cursor == "失效" || request.conn_id == 4 {
            response.reset_required = true;
        } else {
            response.cursor = "下一页".into();
            response.changes.push(dc::VisiblePointChange {
                index: 1,
                ts_ms: 10,
                quality_flags: Some(0),
                sequence: if request.destination { 0 } else { 7 },
                value: Some(dc::PointValue {
                    kind: Some(dc::point_value::Kind::StringValue("测量".repeat(2000))),
                }),
                ..Default::default()
            });
            if !request.cursor.is_empty() {
                response.changes.push(dc::VisiblePointChange {
                    index: 0,
                    removed: true,
                    ..Default::default()
                });
                response.times.push(dc::VisibleTimeChange {
                    index: if request.conn_id == 5 { 1 } else { 2 },
                    ts_ms: 12,
                });
            }
        }
        Ok(Response::new(response))
    }

    async fn get_source_latest(
        &self,
        request: Request<dc::GetSourceLatestRequest>,
    ) -> Result<Response<dc::GetSourceLatestResponse>, Status> {
        check_metadata(&request);
        let request = request.into_inner();
        Ok(Response::new(dc::GetSourceLatestResponse {
            updates: vec![dc::SourcePointUpdate {
                conn_id: request.conn_id,
                tag: request.tags[0].clone(),
                sequence: 42,
                ..Default::default()
            }],
        }))
    }

    async fn get_latest(
        &self,
        request: Request<dc::GetLatestRequest>,
    ) -> Result<Response<dc::GetLatestResponse>, Status> {
        check_metadata(&request);
        let request = request.into_inner();
        Ok(Response::new(dc::GetLatestResponse {
            updates: vec![dc::PointUpdate {
                src_tag: "源".into(),
                dst_conn_id: request.conn_id,
                dst_tag: request.tags[0].clone(),
                quality_flags: Some(256),
                ..Default::default()
            }],
        }))
    }
}

#[tonic::async_trait]
impl ModbusRtuService for Device {
    async fn get_point_table(
        &self,
        request: Request<rtu::GetPointTableRequest>,
    ) -> Result<Response<rtu::PointTable>, Status> {
        check_metadata(&request);
        let request = request.into_inner();
        let page = if request.conn_name == "分页" {
            let page = request.page.expect("缺少点表分页参数");
            assert_eq!(page.offset, 17000);
            assert_eq!(page.limit, 80);
            assert_eq!(page.function, Some(3));
            assert_eq!(page.data_type, Some(2));
            assert_eq!(page.search, "功率");
            assert_eq!(page.sort, "descend");
            assert_eq!(page.selection.unwrap().tags, vec!["功率A", "功率B"]);
            Some(rtu::PointPageInfo {
                offset: 17000,
                total: 24000,
                unfiltered_total: 50000,
                point_count: 50000,
                revision: "9".into(),
                ..Default::default()
            })
        } else {
            None
        };
        Ok(Response::new(rtu::PointTable {
            conn_name: request.conn_name,
            page,
            revision: 9,
            ..Default::default()
        }))
    }

    async fn upsert_point_table(
        &self,
        request: Request<rtu::UpsertPointTableRequest>,
    ) -> Result<Response<rtu::Empty>, Status> {
        self.writes.fetch_add(1, Ordering::Relaxed);
        assert!(request.metadata().get("x-msk-accept-gzip").is_none());
        assert!(request.metadata().get("grpc-encoding").is_none());
        if request.get_ref().conn_name == "版本回执" {
            assert_eq!(request.get_ref().expected_revision, Some(9));
            let mut response = Response::new(rtu::Empty {});
            response.metadata_mut().insert("x-msk-point-table-revision", "10".parse().unwrap());
            return Ok(response);
        }
        let interrupt = self.interrupt_write.lock().take();
        if let Some(interrupt) = interrupt {
            interrupt.notify_one();
            std::future::pending::<()>().await;
        }
        Err(Status::unimplemented("不支持写入"))
    }

    async fn list_link_changes(
        &self,
        request: Request<rtu::ListLinkChangesRequest>,
    ) -> Result<Response<rtu::ListLinkChangesResponse>, Status> {
        check_metadata(&request);
        let cursor = request.into_inner().cursor;
        self.links.lock().push(cursor.clone());
        if cursor == "慢旧设备" {
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        if cursor == "旧" || cursor == "慢旧设备" || cursor == "全量恢复" {
            return Err(Status::unimplemented("旧设备"));
        }
        if cursor == "恢复中" {
            return Ok(Response::new(rtu::ListLinkChangesResponse {
                cursor,
                restore_progress: Some(rtu::LinkRestoreProgress { processed: 101, total: 134 }),
                ..Default::default()
            }));
        }
        Ok(Response::new(rtu::ListLinkChangesResponse {
            cursor: "状态".into(),
            full: false,
            links: vec![rtu::LinkInfo { conn_id: 8, state: 2, ..Default::default() }],
            removed_conn_ids: vec![6],
            restore_progress: None,
        }))
    }

    async fn list_links(
        &self,
        request: Request<rtu::Empty>,
    ) -> Result<Response<rtu::ListLinksResponse>, Status> {
        check_metadata(&request);
        let stall = self.links.lock().last().is_some_and(|cursor| cursor == "慢旧设备");
        if stall {
            self.links.lock().push("已回退".into());
            std::future::pending::<()>().await;
        }
        if self.links.lock().last().is_some_and(|cursor| cursor == "全量恢复") {
            return Ok(Response::new(rtu::ListLinksResponse {
                restore_progress: Some(rtu::LinkRestoreProgress::default()),
                ..Default::default()
            }));
        }
        if let Some(value) = request.metadata().get("x-msk-link-count-only") {
            assert_eq!(value, "1");
            if self.links.lock().is_empty() {
                return Ok(Response::new(rtu::ListLinksResponse {
                    total_links: Some(8000),
                    ..Default::default()
                }));
            }
        }
        Ok(Response::new(rtu::ListLinksResponse {
            links: vec![rtu::LinkInfo { conn_id: 8, ..Default::default() }],
            restore_progress: None,
            total_links: None,
        }))
    }
}

// 沿用模块管理器测试的随机环回端口，保留真实 tonic 元数据、压缩与解码行为。
async fn device(gzip: bool) -> (ConnectionManager, Device) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    let manager = ConnectionManager::new(address.clone());
    manager.update_module_addr("DataCenter", &address);
    manager.update_module_addr("ModbusRTU", &address);
    let device = Device::default();
    let mut dc = DataCenterServiceServer::new(device.clone());
    if gzip {
        dc = dc.send_compressed(CompressionEncoding::Gzip);
    }
    tokio::spawn(tonic::transport::Server::builder()
        .add_service(dc)
        .add_service(AgcServiceServer::new(device.clone()))
        .add_service(ModbusRtuServiceServer::new(device.clone()))
        .serve_with_incoming(TcpListenerStream::new(listener)));
    (manager, device)
}

fn tags() -> Vec<String> {
    ["投运", "功率", "电压"].map(str::to_owned).into()
}

// 同一读取入口保留压缩协商、分页条件、版本和总数，旧设备的整表不能冒充一页。
#[tokio::test]
async fn point_table_pages_preserve_filters_and_legacy_presence() {
    let (manager, _) = device(false).await;
    let client = ModbusRtuClient::new(&manager);
    let input: PointPageQuery = serde_json::from_value(serde_json::json!({
        "offset": 17000, "limit": 80, "function": 3,
        "data_type": 2, "search": "功率", "sort": "descend", "tags": ["功率A", "功率B"]
    })).unwrap();
    let table = client.get_point_table_page("分页".into(), Some(input.clone())).await.unwrap();
    let page = PointPageInfo::from(table.page.unwrap());
    assert_eq!(page.total, 24000);
    assert_eq!(page.point_count, 50000);
    assert_eq!(page.revision, "9");
    let legacy = client.get_point_table_page("旧设备".into(), Some(input)).await.unwrap();
    assert!(legacy.page.is_none());
    assert_eq!(legacy.revision, 9);
}

// 保存以服务端回执为准，预读只能给出更新前的版本。
#[tokio::test]
async fn point_table_save_returns_committed_revision() {
    let (manager, device) = device(false).await;
    let client = ModbusRtuClient::new(&manager);
    let saved = client
        .upsert_point_table("版本回执".into(), vec![], true, Some(9), None)
        .await
        .unwrap();
    assert_eq!(saved.as_deref(), Some("10"));
    assert_eq!(device.writes.load(Ordering::Relaxed), 1);
    assert!(saved_revision(&Response::new(rtu::Empty {})).is_none());
    assert!(check_revision(None, "9").is_err());
    assert!(check_revision(Some("10"), "9").is_err());
}

// 未分类是显式的零值，缺省筛选与选择未分类不能互换。
#[test]
fn point_page_maps_iec104_and_dlt645_filters() {
    let input: PointPageQuery = serde_json::from_value(serde_json::json!({
        "offset": 0, "limit": 100, "ioa_category": "unclassified", "point_type": 2
    })).unwrap();
    let iec: crate::proto::iec104_proto::PointPageQuery = input.into();
    assert_eq!(iec.ioa_category, Some(0));
    assert_eq!(iec.point_type, Some(2));
    let input: PointPageQuery = serde_json::from_value(serde_json::json!({
        "offset": 200, "limit": 50, "di": "ff00", "blocks": true, "access": 1
    })).unwrap();
    let dlt: crate::proto::dlt645_proto::PointPageQuery = input.into();
    assert!(dlt.blocks);
    assert_eq!(dlt.di, "ff00");
    assert_eq!(dlt.access, Some(1));
}

// 计数读取保留旧设备的列表降级和 RTU 恢复提示，不能改变原始列表行为。
#[tokio::test]
async fn link_counts_accept_legacy_lists_and_reject_partial_restore() {
    let (manager, device) = device(false).await;
    let client = ModbusRtuClient::new(&manager);
    assert_eq!(client.link_count().await.unwrap(), 8000);
    assert_eq!(client.list_links().await.unwrap().len(), 1);
    device.links.lock().push("旧设备".into());
    assert_eq!(client.link_count().await.unwrap(), 1);
    device.links.lock().push("全量恢复".into());
    assert!(client.link_count().await.unwrap_err().to_string().contains("正在恢复"));
}

// 只有摘要请求附带元数据，连续的常规列表仍读完整配置。
#[tokio::test]
async fn group_summaries_do_not_change_full_reads() {
    let (manager, _) = device(false).await;
    manager.update_module_addr("AGC", &manager.manager_addr());
    let client = AgcClient::new(&manager);
    let summary = client.list_group_summaries().await.unwrap();
    assert_eq!(summary.groups[0].summary_member_count, Some(3000));
    assert_eq!(client.list_groups().await.unwrap().groups[0].summary_member_count, None);
}

// 进入控制策略、离开再返回，第二次请求已经送达，但原隧道在回包前关闭。
#[tokio::test]
async fn agc_list_groups_reopens_a_previously_useful_tunnel_after_losing_the_reply() {
    let (manager, device) = device(false).await;
    let (remote, opens, interrupt, _server) =
        crate::remote_access::tests::interruptible_remote_device(manager.manager_addr(), 0).await;
    manager.select_remote(Some(remote)).await;
    let agc = AgcClient::new(&manager);
    assert_eq!(agc.list_groups().await.unwrap().groups[0].conn_id, 81);
    assert_eq!(opens(), 1);
    *device.interrupt_group_read.lock() = Some(interrupt);
    let after = tokio::time::timeout(Duration::from_secs(15), agc.list_groups()).await.unwrap().unwrap();
    assert_eq!(after.groups[0].conn_id, 81);
    assert_eq!(device.group_reads.load(Ordering::Relaxed), 3);
    assert_eq!(opens(), 2);
}

// 远程压缩读遇到已建隧道中断，重建一次并保留原请求。随后复用恢复后的连接。
#[tokio::test]
async fn remote_retry_keeps_compression_and_reuses_the_replacement() {
    let (manager, device) = device(true).await;
    let (remote, opens, _server) =
        crate::remote_access::tests::remote_device(manager.manager_addr(), 9).await;
    manager.select_remote(Some(remote)).await;
    let generation = manager.runtime_generation();
    let client = DataCenterClient::new(&manager);
    let list = client.list_connections().await.unwrap();
    assert_eq!(list.conns[0].tag_count, Some(614));
    assert_eq!(opens(), 2);
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 1);
    let tags = client.get_conn_tags(91).await.unwrap();
    assert_eq!(tags.conn_id, 91);
    assert_eq!(tags.tags.len(), 614);
    assert_eq!(opens(), 2);
    assert_eq!(generation, manager.runtime_generation());
}

// 第一次读已经成功。第二次在已复用的连接上不再返回，其他服务的通道保持不变。
#[tokio::test]
async fn silent_cached_channel_is_replaced_without_resetting_other_modules() {
    let (manager, device) = device(false).await;
    let (remote, opens, _server) =
        crate::remote_access::tests::remote_device(manager.manager_addr(), 0).await;
    manager.select_remote(Some(remote)).await;
    let generation = manager.runtime_generation();
    let dc = DataCenterClient::new(&manager);
    dc.list_connections().await.unwrap();
    let old = manager.remote_service(generation, "DataCenter").await.unwrap();
    let rtu = manager.remote_service(generation, "ModbusRTU").await.unwrap();
    ModbusRtuClient::new(&manager).list_links().await.unwrap();
    device.stall_next_read.store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(20), dc.list_connections())
        .await.unwrap().unwrap();
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 3);
    assert_eq!(opens(), 3);
    let recovered = manager.remote_service(generation, "DataCenter").await.unwrap();
    assert!(!Arc::ptr_eq(&old, &recovered));
    // 第二个并发读现在才收到旧通道的错误。
    manager.discard_remote_service(generation, "DataCenter", &old).await;
    assert!(Arc::ptr_eq(&recovered, &manager.remote_service(generation, "DataCenter").await.unwrap()));
    assert!(Arc::ptr_eq(&rtu, &manager.remote_service(generation, "ModbusRTU").await.unwrap()));
}

#[tokio::test]
async fn late_success_or_failure_after_switch_never_retries_against_new_device() {
    for success in [true, false] {
        let (manager, _) = device(false).await;
        let (first, _, _first_server) =
            crate::remote_access::tests::remote_device(manager.manager_addr(), 0).await;
        let (second, opens, _second_server) =
            crate::remote_access::tests::remote_device(manager.manager_addr(), 0).await;
        manager.select_remote(Some(first)).await;
        let session = ReadSession::open(&manager, "DataCenter").await.unwrap();
        let calls = AtomicU64::new(0);
        let result = session.invoke("ListConnections", (), None, |_, _| async {
            calls.fetch_add(1, Ordering::Relaxed);
            manager.select_remote(Some(second.clone())).await;
            if success { Ok(()) } else { Err(Status::unknown("transport error")) }
        }).await;
        assert!(result.unwrap_err().to_string().contains("切换"));
        assert_eq!(calls.load(Ordering::Relaxed), 1);
        assert_eq!(opens(), 0);
    }
}

#[tokio::test]
async fn lost_ack_after_device_recorded_a_write_is_not_replayed() {
    let (manager, device) = device(false).await;
    let (remote, opens, interrupt, _server) =
        crate::remote_access::tests::interruptible_remote_device(manager.manager_addr(), 0).await;
    manager.select_remote(Some(remote)).await;
    *device.interrupt_write.lock() = Some(interrupt);
    let client = ModbusRtuClient::new(&manager);
    let result = tokio::time::timeout(Duration::from_secs(10),
        client.upsert_point_table("总线".into(), vec![], true, Some(9), Some("{}".into())),
    ).await.unwrap();
    assert!(result.is_err());
    assert_eq!(device.writes.load(Ordering::Relaxed), 1);
    assert_eq!(opens(), 1);
}

// 外层平台拒绝授权和业务端未实现都不能被当作连接故障重复打开隧道。
#[tokio::test]
async fn remote_denial_and_legacy_fallback_do_not_reopen_tunnels() {
    let (manager, device) = device(false).await;
    let (denied, denied_opens, _denied_server) =
        crate::remote_access::tests::remote_device(manager.manager_addr(), 10).await;
    manager.select_remote(Some(denied)).await;
    let dc = DataCenterClient::new(&manager);
    let error = dc.list_connections().await.unwrap_err();
    assert!(error.to_string().contains("授权"));
    assert_eq!(denied_opens(), 1);
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 0);

    let (offline, offline_opens, _offline_server) =
        crate::remote_access::tests::remote_device(manager.manager_addr(), 15).await;
    manager.select_remote(Some(offline)).await;
    assert!(dc.list_connections().await.unwrap_err().to_string().contains("离线"));
    assert_eq!(offline_opens(), 1);

    let (remote, opens, _server) =
        crate::remote_access::tests::remote_device(manager.manager_addr(), 0).await;
    manager.select_remote(Some(remote)).await;
    let values = dc.read_visible_points(2, tags(), false, String::new()).await.unwrap();
    assert!(values.full && values.cursor.is_empty());
    assert_eq!(device.points.lock().len(), 1);
    assert_eq!(opens(), 1);
}

// 持续断流时每个只读调用最多两次。名字带 Get 的创建操作也绝不能重发。
#[tokio::test]
async fn broken_remote_read_has_one_retry_but_mutations_have_none() {
    let (manager, _) = device(false).await;
    let (remote, opens, _server) =
        crate::remote_access::tests::remote_device(manager.manager_addr(), 11).await;
    manager.select_remote(Some(remote)).await;
    let dc = DataCenterClient::new(&manager);
    assert!(dc.list_connections().await.is_err());
    assert_eq!(opens(), 2);
    assert!(dc.get_or_create_connection("A".into(), "B".into()).await.is_err());
    assert_eq!(opens(), 3);
}

// 模板预检可恢复，后续写使用恢复成功的通道且没有读取协商元数据。
#[tokio::test]
async fn remote_template_check_recovers_before_one_uncompressed_write() {
    let (manager, device) = device(false).await;
    let (remote, opens, _server) =
        crate::remote_access::tests::remote_device(manager.manager_addr(), 9).await;
    manager.select_remote(Some(remote)).await;
    let error = ModbusRtuClient::new(&manager)
        .upsert_point_table("总线".into(), vec![], true, Some(9), Some("{}".into()))
        .await.unwrap_err();
    assert_eq!(error.downcast_ref::<Status>().unwrap().code(), Code::Unimplemented);
    assert_eq!(opens(), 2);
    assert_eq!(device.writes.load(Ordering::Relaxed), 1);
}

// 只读窗口按偏移取数，不补查完整连接表。参数错误不降级，明确不支持才按会话记忆。
#[tokio::test]
async fn data_center_page_queries_keep_window_and_fallback_only_on_unimplemented() {
    use crate::proto::data_center_proto::{query_page_request::Kind, QueryPageRequest};
    let (manager, device) = device(true).await;
    let client = DataCenterClient::new(&manager);
    let mut query = QueryPageRequest {
        kind: Kind::Tags as i32,
        conn_ids: vec![91],
        offset: 610,
        limit: 513,
        ..Default::default()
    };
    let error = client.query_page(query.clone()).await.unwrap_err();
    assert_eq!(error.downcast_ref::<Status>().unwrap().code(), Code::InvalidArgument);
    query.limit = 10;
    let page = client.query_page(query.clone()).await.unwrap().unwrap();
    assert_eq!(page.total, 614);
    assert_eq!(page.points.len(), 4);
    assert_eq!(page.points[0].tag, "目标点位610");
    assert_eq!(page.points[3].conn_id, 91);
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 0);
    query.search = "旧设备".into();
    assert!(client.query_page(query.clone()).await.unwrap().is_none());
    assert!(client.query_page(query).await.unwrap().is_none());
    assert_eq!(device.pages.lock().len(), 3);
    assert_eq!(manager.read_state.entries.lock()[&("DataCenter", "QueryPage")].totals.calls, 1);
}

// 验证路由摘要跨端一致，完整端点不重复查连接，旧格式只补查一次，三种只读请求均可计量。
#[tokio::test]
async fn route_reads_confirm_predictions_and_resolve_only_legacy_connections() {
    let (manager, device) = device(true).await;
    let client = DataCenterClient::new(&manager);
    let (routes, lookup) = client.list_routes(Default::default(), None).await.unwrap();
    assert!(lookup.is_empty());
    assert_eq!(routes[0].src.as_ref().unwrap().module_name, "A");
    let (confirmed, _) = client.list_routes(Default::default(), Some(routes.clone())).await.unwrap();
    assert_eq!(confirmed, routes);
    let (actual, _) = client.list_routes(Default::default(), Some(Vec::new())).await.unwrap();
    assert_eq!(actual, routes);
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 0);

    let filter = crate::proto::data_center_proto::ListRoutesRequest {
        src_conn_id: 1,
        ..Default::default()
    };
    let (_, lookup) = client.list_routes(filter, Some(routes)).await.unwrap();
    assert_eq!(device.connection_reads.load(Ordering::Relaxed), 1);
    assert_eq!(lookup[0].tag_count, Some(614));
    assert_eq!(client.get_conn_tags(1).await.unwrap().tags.len(), 614);
    let requests = device.route_requests.lock();
    assert_eq!(requests.len(), 4);
    assert!(requests[0].known_routes_sha256.is_empty());
    assert_eq!(requests[1].known_routes_sha256.len(), 32);
    assert_eq!(requests[2].known_routes_sha256.len(), 32);
    assert!(requests[3].known_routes_sha256.is_empty());
    let stats = manager.read_state.entries.lock();
    let totals = &stats[&("DataCenter", "ListRoutes")].totals;
    // 两次完整响应 28 字节、摘要命中 2 字节、一次旧端点响应 22 字节。
    assert_eq!(totals.response_bytes, 28 * 2 + 2 + 22);
    assert_eq!(stats[&("DataCenter", "ListConnections")].totals.calls, 1);
    let tags = &stats[&("DataCenter", "GetConnTags")].totals;
    assert_eq!(tags.compressed, 1);
    assert!(tags.received_bytes < tags.response_bytes);
}

// 首次带标签，后续只传游标。对照普通响应与 gzip 响应的真实消息体大小。
#[tokio::test]
async fn points_keep_order_and_measure_received_bytes() {
    for compressed in [false, true] {
        let (manager, device) = device(compressed).await;
        let client = DataCenterClient::new(&manager);
        let first = client.read_visible_points(1, tags(), true, String::new()).await.unwrap();
        assert!(first.full);
        assert_eq!(first.updates[0].tag, "功率");
        assert_eq!(first.updates[0].quality_flags, Some(0));
        assert_eq!(first.updates[0].sequence, 0);
        let next = client.read_visible_points(1, tags(), true, first.cursor).await.unwrap();
        assert!(!next.full);
        assert_eq!(next.removed, ["投运"]);
        assert_eq!(next.times, vec![("电压".to_owned(), 12)]);
        let requests = device.points.lock();
        assert_eq!(requests[0].tags, tags());
        assert!(requests[1].destination && requests[1].tags.is_empty());
        assert_eq!(requests[1].cursor, "下一页");
        let stats = manager.read_state.entries.lock();
        let totals = &stats[&("DataCenter", "ReadVisiblePoints")].totals;
        assert_eq!(totals.calls, 2);
        if compressed {
            assert_eq!(totals.compressed, 2);
            assert!(totals.received_bytes < totals.response_bytes);
        } else {
            assert_eq!(totals.compressed, 0);
            assert_eq!(totals.received_bytes, totals.response_bytes + 10);
        }
    }
}

// RTU 行没有变化时保留恢复进度，完成后不再输出字段。回退全量读取也保留未知总数。
#[tokio::test]
async fn rtu_restore_progress_reaches_dto_without_link_changes() {
    let (manager, _) = device(false).await;
    let client = ModbusRtuClient::new(&manager);
    let read = |cursor: &str| client.list_link_changes(cursor.to_owned());
    let changes = read("恢复中").await.unwrap();
    assert_eq!(changes.cursor, "恢复中");
    assert!(!changes.full && changes.links.is_empty());
    let dto = changes.into_dto::<crate::commands::modbus_rtu::ModbusLinkInfoDto>();
    assert_eq!(serde_json::to_value(dto).unwrap()["restore_progress"],
               serde_json::json!({"processed": 101, "total": 134}));
    let ready = serde_json::to_value(read("状态").await.unwrap()
        .into_dto::<crate::commands::modbus_rtu::ModbusLinkInfoDto>()).unwrap();
    assert!(ready.get("restore_progress").is_none());
    let fallback = read("全量恢复").await.unwrap();
    assert!(fallback.full && fallback.links.is_empty());
    assert_eq!(fallback.restore_progress.unwrap().total, 0);
    // 总览及导入导出只接收完整列表，不能把暂时没有连接行当作有效空配置。
    let error = client.list_links().await.unwrap_err();
    assert!(error.to_string().contains("正在恢复连接"));
}

// 只有明确不支持时切回带标签的原请求。缓存按模块隔离，重连后重新探测。
#[tokio::test]
async fn fallback_is_scoped_to_method_and_generation() {
    let (manager, device) = device(false).await;
    let dc = DataCenterClient::new(&manager);
    let error = dc.read_visible_points(3, tags(), false, String::new()).await.unwrap_err();
    assert_eq!(error.downcast_ref::<Status>().unwrap().code(), Code::Unavailable);
    let src = dc.read_visible_points(2, tags(), false, "原游标".into()).await.unwrap();
    assert!(src.full && src.cursor.is_empty());
    assert_eq!(src.updates[0].sequence, 42);
    let dst = dc.read_visible_points(2, tags(), true, String::new()).await.unwrap();
    assert_eq!(dst.updates[0].tag, "投运");
    assert_eq!(dst.updates[0].conn_id, 2);
    assert_eq!(dst.updates[0].sequence, 0);
    assert_eq!(dst.updates[0].quality_flags, Some(256));
    assert_eq!(device.points.lock().len(), 2);
    let rtu = ModbusRtuClient::new(&manager);
    let links = rtu.list_link_changes("原游标".into()).await.unwrap();
    assert_eq!(links.removed_conn_ids, [6]);
    assert!(links.links[0].config.is_none());
    assert!(!links.full);
    let dto = links.into_dto::<crate::commands::modbus_rtu::ModbusLinkInfoDto>();
    let json = serde_json::to_value(dto).unwrap();
    assert_eq!(json["links"][0]["config"], serde_json::Value::Null);
    assert_eq!(json["links"][0]["state"], 2);
    assert_eq!(json["removed_conn_ids"][0], 6);
    for _ in 0..2 {
        let full = rtu.list_link_changes("旧".into()).await.unwrap();
        assert!(full.full && full.cursor.is_empty());
        assert!(full.restore_progress.is_none());
        assert_eq!(full.links[0].conn_id, 8);
    }
    assert_eq!(device.links.lock().len(), 2);
    manager.clear_runtime_cache();
    manager.update_module_addr("DataCenter", &manager.manager_addr());
    assert!(!dc.read_visible_points(1, tags(), false, String::new()).await.unwrap().cursor.is_empty());
    assert_eq!(device.points.lock().len(), 3);
}

// 常规模块发现可在设备代次不变时更新地址，不能沿用旧地址的降级结论或迟到响应。
#[tokio::test]
async fn direct_module_address_change_reprobes_capabilities() {
    let (manager, old) = device(false).await;
    let (replacement, new) = device(false).await;
    let dc = DataCenterClient::new(&manager);
    let first = dc.read_visible_points(2, tags(), false, String::new()).await.unwrap();
    assert!(first.cursor.is_empty());
    let previous = ReadSession::open(&manager, "DataCenter").await.unwrap();
    manager.update_module_addr("DataCenter", &replacement.manager_addr());
    assert!(previous.ensure_current().is_err());
    let second = dc.read_visible_points(1, tags(), false, String::new()).await.unwrap();
    assert!(!second.cursor.is_empty());
    assert_eq!(old.points.lock().len(), 1);
    assert_eq!(new.points.lock().len(), 1);
}

// 游标失效时仅补拉一次。越界、重复索引不能把值配给错误的点。
#[tokio::test]
async fn reset_is_bounded_and_invalid_indices_are_rejected() {
    let (manager, device) = device(false).await;
    let client = DataCenterClient::new(&manager);
    let full = client.read_visible_points(1, tags(), false, "失效".into()).await.unwrap();
    assert!(full.full);
    assert_eq!(full.updates[0].sequence, 7);
    assert_eq!(device.points.lock()[1].tags, tags());
    assert!(client.read_visible_points(4, tags(), false, "失效".into()).await.is_err());
    assert_eq!(device.points.lock().len(), 4);
    assert!(client.read_visible_points(1, vec!["点".into()], false, String::new()).await.is_err());
    assert!(client.read_visible_points(5, tags(), false, "重复".into()).await.is_err());
}

// 平台打开隧道已有 15 秒时限，不能套用直连的短时限。
#[test]
fn polling_budget_depends_on_transport() {
    assert_eq!(poll_budget(false), Duration::from_secs(5));
    assert_eq!(poll_budget(true), Duration::from_secs(30));
}

// 两秒后需要重拉或回退，下一次 RPC 不应再获得完整的五秒预算。
#[tokio::test]
async fn reset_and_fallback_share_the_original_poll_budget() {
    let (manager, device) = device(false).await;
    let dc = DataCenterClient::new(&manager);
    let rtu = ModbusRtuClient::new(&manager);
    let (points, links) = tokio::time::timeout(Duration::from_secs(6), async {
        tokio::join!(
            dc.read_visible_points(6, tags(), false, "失效".into()),
            rtu.list_link_changes("慢旧设备".into()),
        )
    })
    .await
    .expect("点位重拉或连接列表回退未在总时限内退出");
    for error in [points.unwrap_err(), links.err().expect("回退应超时")] {
        let message = error.to_string();
        assert!(message.contains("直连") && message.contains("超时"));
    }
    assert_eq!(device.points.lock()[1].tags, tags());
    assert_eq!(*device.links.lock(), ["慢旧设备", "已回退"]);
    // 只有明确的 UNIMPLEMENTED 会被记住，超时不会禁用点位增量。
    let next = dc.read_visible_points(1, tags(), false, String::new()).await.unwrap();
    assert!(!next.cursor.is_empty());
    assert!(rtu.list_link_changes(String::new()).await.unwrap().full);
    assert_eq!(device.links.lock().len(), 2);
}

// 空集不能向旧下位机发全点读取，大集合走过滤快照，不把设备标记为不支持增量。
#[tokio::test]
async fn visible_tag_bounds_guard_full_snapshot_semantics() {
    let (manager, device) = device(false).await;
    let client = DataCenterClient::new(&manager);
    let empty = client.read_visible_points(1, vec![], false, String::new()).await.unwrap();
    assert!(empty.full && empty.updates.is_empty());
    for invalid in [vec![String::new()], vec!["点".into(), "点".into()]] {
        assert!(client.read_visible_points(1, invalid, false, String::new()).await.is_err());
    }
    let mut many: Vec<_> = (0..513).map(|n| n.to_string()).collect();
    let full = client.read_visible_points(1, many.clone(), false, String::new()).await.unwrap();
    assert!(full.full && full.cursor.is_empty());
    assert_eq!(full.updates[0].tag, "0");
    assert!(device.points.lock().is_empty());
    many.pop();
    client.read_visible_points(1, many, false, String::new()).await.unwrap();
    assert_eq!(device.points.lock()[0].tags.len(), 512);
}

// 原请求迟到的 UNIMPLEMENTED 不得使新设备失去增量能力。
#[tokio::test]
async fn stale_unsupported_reply_does_not_disable_new_device() {
    let (manager, _) = device(false).await;
    let old = ReadSession::open(&manager, "DataCenter").await.unwrap();
    let result = old.incremental::<()>("ReadVisiblePoints", async {
        manager.clear_runtime_cache();
        Err(Status::unimplemented("旧设备").into())
    }).await;
    assert!(result.is_err());
    manager.update_module_addr("DataCenter", &manager.manager_addr());
    let current = DataCenterClient::new(&manager)
        .read_visible_points(1, tags(), false, String::new()).await.unwrap();
    assert!(!current.cursor.is_empty());
}

// 模板预检继续比较版本。预检通过后，写入不带读取元数据，不自动降级或重试。
#[tokio::test]
async fn template_check_and_write_have_separate_compression_policies() {
    let (manager, device) = device(false).await;
    let rtu = ModbusRtuClient::new(&manager);
    for (revision, expected_writes) in [(8, 0), (9, 1)] {
        let error = rtu
            .upsert_point_table("总线".into(), vec![], true, Some(revision), Some("{}".into()))
            .await
            .unwrap_err();
        if revision == 9 {
            assert_eq!(error.downcast_ref::<Status>().unwrap().code(), Code::Unimplemented);
        } else {
            assert!(error.to_string().contains("已变化"));
        }
        assert_eq!(device.writes.load(Ordering::Relaxed), expected_writes);
    }
}
