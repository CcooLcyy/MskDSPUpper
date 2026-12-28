use anyhow::{ensure, Context, Result};
use std::time::Duration;
use tokio::time::timeout;

use crate::grpc::connection::ConnectionManager;
use crate::grpc::read::ReadSession;
use crate::proto::iec104_proto::{
    iec104_service_client::Iec104ServiceClient, CommunicationMode, DeleteLinkRequest, Empty, GetLinkRequest,
    GetPointTableRequest, LinkConfig, LinkInfo, ListLinksResponse, Point, PointTable, RenameLinkRequest,
    SendTimeSyncRequest, SetSimulationValuesRequest, SimulationPeriodicReportRequest,
    SimulationPeriodicStatus, SimulationPoint, SimulationRequest, SimulationSelection, SimulationSnapshot, StartLinkRequest, StopLinkRequest, UpsertLinkRequest,
    UpsertPointTableRequest, QuerySoeRequest, QuerySoeResponse,
};
use crate::proto::iec104_proto::{FrameEvent, SubscribeAllFramesRequest, SubscribeFramesRequest};

#[path = "iec104_mode.rs"]
mod online_mode;

pub struct Iec104Client<'a> {
    conn: &'a ConnectionManager,
}

fn verify_saved_mode(
    link: &LinkInfo,
    conn_name: &str,
    requested: Option<CommunicationMode>,
) -> Result<()> {
    let saved = link.config.as_ref()
        .filter(|saved| saved.conn_name == conn_name)
        .context("IEC104 保存回执缺少目标连接配置，请刷新核对")?;
    let actual = saved.communication_mode
        .map(CommunicationMode::try_from)
        .transpose()
        .context("下位机返回了未知的 IEC104 通信模式，请刷新核对实际配置")?;
    match requested {
        Some(CommunicationMode::Compatible) => ensure!(
            actual == requested,
            "未回读到 IEC104 兼容模式，配置可能已按标准模式保存，请刷新核对实际配置"
        ),
        // 仅支持标准模式的旧下位机会省略该字段。旧备份未指定时允许保留原模式。
        Some(CommunicationMode::Standard) => ensure!(
            actual.is_none() || actual == requested,
            "下位机回读的 IEC104 通信模式与所选标准模式不符，请刷新核对实际配置"
        ),
        None => {}
    }
    Ok(())
}

// 长订阅独立持有通道，重连时不复用可能已经静默中断的业务连接。
pub(crate) async fn subscribe_all_frames(
    channel: tonic::transport::Channel,
    cursor: SubscribeAllFramesRequest,
) -> Result<tonic::Streaming<FrameEvent>> {
    let mut client = Iec104ServiceClient::new(channel);
    Ok(client.subscribe_all_frames(cursor).await?.into_inner())
}

pub(crate) async fn subscribe_frames(
    channel: tonic::transport::Channel,
    conn_name: String,
) -> Result<tonic::Streaming<FrameEvent>> {
    let mut client = Iec104ServiceClient::new(channel);
    let response = client.subscribe_frames(SubscribeFramesRequest { conn_name }).await?;
    Ok(response.into_inner())
}

impl<'a> Iec104Client<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    // 静态配置与在线切换共享同一设备快照读取，各自核对独立能力标志。
    async fn mode_snapshot(read: &ReadSession<'_>) -> Result<ListLinksResponse> {
        read.unary("ListLinks", Empty {}, |channel, request| async move {
            Iec104ServiceClient::new(channel)
                .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                .list_links(request)
                .await
        }).await
    }

    pub async fn upsert_link(&self, config: LinkConfig, create_only: bool) -> Result<LinkInfo> {
        let mode = config.communication_mode
            .map(CommunicationMode::try_from)
            .transpose()
            .context("未知的 IEC104 通信模式，未写入配置")?;
        let conn_name = config.conn_name.clone();
        let budget = Duration::from_secs(if self.conn.is_remote() { 30 } else { 5 });
        let session = timeout(budget, async {
            let read = ReadSession::open(self.conn, "IEC104").await?;
            if mode == Some(CommunicationMode::Compatible) {
                // 旧设备可能原样透传不认识的配置字段，必须先确认独立能力标志。
                let response = Self::mode_snapshot(&read)
                    .await
                    .context("无法确认下位机是否支持 IEC104 兼容模式，未写入配置")?;
                ensure!(
                    response.supports_communication_mode,
                    "当前下位机未声明支持 IEC104 兼容模式，未写入配置，请先升级下位机"
                );
            }
            Ok::<_, anyhow::Error>(read)
        })
        .await
        .context("IEC104 保存前检查超时，未写入配置")??;

        // 使用最后一次成功核对的通道，写操作不经过只读重试逻辑。
        let mut client = Iec104ServiceClient::new(session.checked_channel()?);
        let mut request = tonic::Request::new(UpsertLinkRequest {
            config: Some(config),
            create_only,
        });
        let write_timeout = Duration::from_secs(30);
        request.set_timeout(write_timeout);
        let link = timeout(write_timeout, client.upsert_link(request))
            .await
            .context("IEC104 配置保存超时，写入结果未确认，请刷新核对原设备")?
            .map_err(|status| match status.code() {
                tonic::Code::DeadlineExceeded | tonic::Code::Cancelled | tonic::Code::Unavailable => {
                    anyhow::Error::new(status).context("IEC104 配置保存回执中断，写入结果未确认，请刷新核对原设备")
                }
                _ => anyhow::Error::new(status),
            })?
            .into_inner();
        session.checked_channel().context("设备连接已变化，请刷新核对原设备上的 IEC104 配置")?;
        verify_saved_mode(&link, &conn_name, mode)?;
        Ok(link)
    }

    pub async fn rename_link(
        &self,
        old_conn_name: String,
        new_conn_name: String,
    ) -> Result<LinkInfo> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        let resp = client
            .rename_link(RenameLinkRequest {
                old_conn_name,
                new_conn_name,
            })
            .await?;
        Ok(resp.into_inner())
    }

    pub async fn get_link(&self, conn_name: String) -> Result<LinkInfo> {
        super::read::read_rpc!(
            self.conn, "IEC104", Iec104ServiceClient, get_link,
            GetLinkRequest { conn_name },
        )
    }

    super::read::protocol_reads!(
        "IEC104", iec104_proto, Iec104ServiceClient, 64 * 1024 * 1024
    );

    pub async fn delete_link(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client.delete_link(DeleteLinkRequest { conn_name }).await?;
        Ok(())
    }

    pub async fn start_link(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client.start_link(StartLinkRequest { conn_name }).await?;
        Ok(())
    }

    pub async fn stop_link(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client.stop_link(StopLinkRequest { conn_name }).await?;
        Ok(())
    }

    pub async fn upsert_point_table(
        &self,
        conn_name: String,
        points: Vec<Point>,
        replace: bool,
        expected_revision: Option<String>,
    ) -> Result<Option<String>> {
        let read = ReadSession::open(self.conn, "IEC104").await?;
        if let Some(expected) = expected_revision.as_deref() {
            let page = super::read::PointPageQuery::first_row();
            let actual = Self::read_point_table(&read, conn_name.clone(), Some(page)).await?;
            super::read::check_revision(actual.page.as_ref().map(|p| p.revision.as_str()), expected)?;
        }
        let response = Iec104ServiceClient::new(read.checked_channel()?)
            .max_encoding_message_size(64 * 1024 * 1024)
            .upsert_point_table(UpsertPointTableRequest {
                conn_name,
                points,
                replace,
                expected_revision,
            })
            .await?;
        Ok(super::read::saved_revision(&response))
    }

    pub async fn send_time_sync(&self, conn_name: String, ts_ms: i64) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client
            .send_time_sync(SendTimeSyncRequest { conn_name, ts_ms })
            .await?;
        Ok(())
    }

    pub async fn generate_simulation_values(
        &self,
        conn_name: String,
        mode: i32,
        bool_mode: i32,
    ) -> Result<SimulationSnapshot> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel)
            .max_decoding_message_size(64 * 1024 * 1024);
        Ok(client
            .generate_simulation_values(SimulationRequest { conn_name, mode, bool_mode, selection: None })
            .await?
            .into_inner())
    }

    pub async fn set_simulation_values(
        &self,
        conn_name: String,
        points: Vec<SimulationPoint>,
    ) -> Result<SimulationSnapshot> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel)
            .max_encoding_message_size(64 * 1024 * 1024)
            .max_decoding_message_size(64 * 1024 * 1024);
        Ok(client
            .set_simulation_values(SetSimulationValuesRequest { conn_name, points })
            .await?
            .into_inner())
    }

    pub async fn get_simulation_snapshot(
        &self,
        conn_name: String,
        tags: Option<Vec<String>>,
    ) -> Result<SimulationSnapshot> {
        let request = SimulationRequest {
            conn_name,
            selection: tags.map(|tags| SimulationSelection { tags }),
            ..Default::default()
        };
        let read = ReadSession::open(self.conn, "IEC104").await?;
        read.unary("GetSimulationSnapshot", request, |channel, request| async move {
            Iec104ServiceClient::new(channel)
                .max_decoding_message_size(64 * 1024 * 1024)
                .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                .get_simulation_snapshot(request)
                .await
        }).await
    }

    pub async fn apply_simulation_values(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client.apply_simulation_values(SimulationRequest { conn_name, ..Default::default() }).await?;
        Ok(())
    }

    pub async fn clear_simulation_values(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client.clear_simulation_values(SimulationRequest { conn_name, ..Default::default() }).await?;
        Ok(())
    }

    pub async fn set_simulation_periodic_report(
        &self,
        conn_name: String,
        enabled: bool,
        interval_seconds: u32,
    ) -> Result<SimulationPeriodicStatus> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        Ok(client.set_simulation_periodic_report(SimulationPeriodicReportRequest {
            conn_name,
            enabled,
            interval_seconds,
        }).await?.into_inner())
    }

    pub async fn get_simulation_periodic_status(&self, conn_name: String) -> Result<SimulationPeriodicStatus> {
        super::read::read_rpc!(
            self.conn, "IEC104", Iec104ServiceClient, get_simulation_periodic_status,
            SimulationRequest { conn_name, ..Default::default() },
        )
    }

    pub async fn query_soe(&self, request: QuerySoeRequest) -> Result<QuerySoeResponse> {
        let read = ReadSession::open(self.conn, "IEC104").await?;
        read.unary("QuerySoe", request, |channel, request| async move {
            Iec104ServiceClient::new(channel)
                .max_decoding_message_size(64 * 1024 * 1024)
                .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                .query_soe(request)
                .await
        }).await
    }
}

#[cfg(test)]
mod communication_mode_tests {
    use super::*;
    use parking_lot::Mutex;
    use std::{net::SocketAddr, sync::Arc};
    use tokio::net::TcpListener;
    use tokio_stream::wrappers::TcpListenerStream;
    use tonic::{Request, Response, Status};

    #[allow(dead_code)]
    mod wire {
        tonic::include_proto!("iec104_proto");
    }

    #[derive(Debug, PartialEq)]
    enum Call {
        List,
        Save(Option<i32>, bool),
        Switch(String, u32, Option<i32>, Option<i32>),
        Read(String),
    }

    type Calls = Vec<(Option<SocketAddr>, Call)>;

    struct Device {
        supported: Option<bool>,
        returned: Result<Option<i32>, tonic::Code>,
        online: Option<SwitchCase>,
        calls: Arc<Mutex<Calls>>,
    }

    struct SwitchCase {
        supported: bool,
        current: wire::LinkInfo,
        receipt: Result<wire::LinkInfo, tonic::Code>,
        readback: Result<wire::LinkInfo, tonic::Code>,
    }

    fn live_link(configured: i32, active: i32) -> wire::LinkInfo {
        wire::LinkInfo {
            config: Some(wire::LinkConfig {
                conn_name: "电站".into(),
                communication_mode: Some(configured),
                ..Default::default()
            }),
            conn_id: 1,
            state: wire::LinkState::Running as i32,
            connection_state: wire::ConnectionState::Connected as i32,
            mode_status: Some(wire::CommunicationModeStatus {
                active_mode: Some(active),
                automatic: active != configured,
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    impl SwitchCase {
        fn new(target: i32) -> Self {
            Self {
                supported: true,
                current: live_link(0, 1),
                receipt: Ok(live_link(target, target)),
                readback: Ok(live_link(target, target)),
            }
        }
    }

    #[tonic::async_trait]
    impl wire::iec104_service_server::Iec104Service for Device {
        async fn list_links(
            &self,
            request: Request<wire::Empty>,
        ) -> Result<Response<wire::ListLinksResponse>, Status> {
            self.calls.lock().push((request.remote_addr(), Call::List));
            let supported = self.supported.ok_or_else(|| Status::unavailable("设备暂时不可用"))?;
            Ok(Response::new(wire::ListLinksResponse {
                links: self.online.iter().map(|case| case.current.clone()).collect(),
                supports_communication_mode: supported,
                supports_online_mode_switch: self.online.as_ref().is_some_and(|case| case.supported),
                total_links: None,
            }))
        }

        async fn set_communication_mode(
            &self,
            request: Request<wire::SetCommunicationModeRequest>,
        ) -> Result<Response<wire::LinkInfo>, Status> {
            let peer = request.remote_addr();
            let input = request.into_inner();
            self.calls.lock().push((peer, Call::Switch(
                input.conn_name, input.conn_id, input.mode, input.expected_configured_mode,
            )));
            self.online.as_ref().unwrap().receipt.clone()
                .map(Response::new)
                .map_err(|code| Status::new(code, "远端错误正文"))
        }

        async fn get_link(
            &self,
            request: Request<wire::GetLinkRequest>,
        ) -> Result<Response<wire::LinkInfo>, Status> {
            let peer = request.remote_addr();
            self.calls.lock().push((peer, Call::Read(request.into_inner().conn_name)));
            self.online.as_ref().unwrap().readback.clone()
                .map(Response::new)
                .map_err(|code| Status::new(code, "远端错误正文"))
        }

        async fn upsert_link(
            &self,
            request: Request<wire::UpsertLinkRequest>,
        ) -> Result<Response<wire::LinkInfo>, Status> {
            let peer = request.remote_addr();
            let request = request.into_inner();
            let mut config = request.config.unwrap();
            self.calls.lock().push((peer, Call::Save(config.communication_mode, request.create_only)));
            config.communication_mode = self.returned.map_err(|code| Status::new(code, "远端错误正文"))?;
            Ok(Response::new(wire::LinkInfo {
                config: Some(config),
                conn_id: 1,
                ..Default::default()
            }))
        }
    }

    // 复用报文订阅测试的随机环回端口和 tonic 默认桩，记录真实读取与写入顺序。
    async fn serve(
        supported: Option<bool>,
        returned: Result<Option<i32>, tonic::Code>,
        online: Option<SwitchCase>,
    ) -> (ConnectionManager, Arc<Mutex<Calls>>, tokio::task::AbortHandle) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let manager = ConnectionManager::new(address.clone());
        manager.update_module_addr("IEC104", &address);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let device = Device { supported, returned, online, calls: calls.clone() };
        let server = tokio::spawn(tonic::transport::Server::builder()
            .add_service(wire::iec104_service_server::Iec104ServiceServer::new(device))
            .serve_with_incoming(TcpListenerStream::new(listener)));
        (manager, calls, server.abort_handle())
    }

    async fn save(
        mode: Option<i32>,
        create_only: bool,
        supported: Option<bool>,
        returned: Result<Option<i32>, tonic::Code>,
    ) -> (Result<LinkInfo>, Calls) {
        let (manager, calls, server) = serve(supported, returned, None).await;
        let config = LinkConfig {
            conn_name: "电站".into(),
            communication_mode: mode,
            ..Default::default()
        };
        let result = Iec104Client::new(&manager).upsert_link(config, create_only).await;
        server.abort();
        let calls = std::mem::take(&mut *calls.lock());
        (result, calls)
    }

    async fn switch(case: SwitchCase, target: i32, generation: u64) -> (Result<LinkInfo>, Calls) {
        let (manager, calls, server) = serve(Some(true), Ok(None), Some(case)).await;
        let result = Iec104Client::new(&manager)
            .set_communication_mode("电站".into(), 1, target, 0, generation, || true)
            .await;
        server.abort();
        let calls = std::mem::take(&mut *calls.lock());
        (result, calls)
    }

    // 配置标准、运行兼容时，两种选择都必须实际下发，完整回读后显示当前真实模式。
    #[tokio::test]
    async fn switches_even_when_configured_or_active_value_already_matches() {
        for (target, auto_again) in [(0, false), (1, false), (0, true)] {
            let mut case = SwitchCase::new(target);
            if auto_again {
                case.readback = Ok(live_link(0, 1));
            }
            let (result, calls) = switch(case, target, 0).await;
            let peer = calls[0].0;
            assert!(peer.is_some());
            assert_eq!(calls, [
                (peer, Call::List),
                (peer, Call::Switch("电站".into(), 1, Some(target), Some(0))),
                (peer, Call::Read("电站".into())),
            ]);
            let link = result.unwrap();
            assert_eq!(link.config.unwrap().communication_mode, Some(target));
            let status = link.mode_status.unwrap();
            assert_eq!(status.active_mode, Some(if auto_again { 1 } else { target }));
            assert_eq!(status.automatic, auto_again);
        }
    }

    // 尚未建立 TCP 时也能更新下一次连接的初始模式，不把无会话误判为切换失败。
    #[tokio::test]
    async fn manual_mode_change_without_tcp_keeps_the_link_state() {
        for (state, connection) in [
            (wire::LinkState::Stopped, wire::ConnectionState::Disconnected),
            (wire::LinkState::Running, wire::ConnectionState::Disconnected),
            (wire::LinkState::Running, wire::ConnectionState::Connecting),
        ] {
            let idle = |mode| {
                let mut link = live_link(mode, mode);
                link.state = state as i32;
                link.connection_state = connection as i32;
                link.mode_status.as_mut().unwrap().active_mode = None;
                link
            };
            let case = SwitchCase {
                current: idle(1),
                receipt: Ok(idle(0)),
                readback: Ok(idle(0)),
                supported: true,
            };
            let (manager, calls, server) = serve(Some(true), Ok(None), Some(case)).await;
            let link = Iec104Client::new(&manager)
                .set_communication_mode("电站".into(), 1, 0, 1, manager.runtime_generation(), || true)
                .await.unwrap();
            server.abort();
            assert_eq!(calls.lock()[1].1, Call::Switch("电站".into(), 1, Some(0), Some(1)));
            assert_eq!(link.state, state as i32);
            assert_eq!(link.connection_state, connection as i32);
            assert_eq!(link.mode_status.unwrap().active_mode, None);
        }
    }

    // 仅支持停链修改、连接被替换、编辑依据过期或设备已重选时不发写请求。
    #[tokio::test]
    async fn online_switch_never_writes_to_legacy_or_stale_targets() {
        let mut old = SwitchCase::new(1);
        old.supported = false;
        let mut replaced = SwitchCase::new(1);
        replaced.current.conn_id = 2;
        let mut changed = SwitchCase::new(1);
        changed.current = live_link(1, 1);
        let mut unknown = SwitchCase::new(1);
        unknown.current.mode_status = None;
        let mut inconsistent = SwitchCase::new(1);
        inconsistent.current.mode_status.as_mut().unwrap().active_mode = None;
        let mut deleting = SwitchCase::new(1);
        deleting.current.state = wire::LinkState::PendingDelete as i32;
        for case in [old, replaced, changed, unknown, inconsistent, deleting] {
            let (result, calls) = switch(case, 1, 0).await;
            assert!(result.unwrap_err().to_string().contains("未发送"));
            assert_eq!(calls, [(calls[0].0, Call::List)]);
        }
        for (target, generation) in [(7, 0), (0, 1)] {
            let (result, calls) = switch(SwitchCase::new(0), target, generation).await;
            assert!(result.unwrap_err().to_string().contains("未发送"));
            assert!(calls.is_empty());
        }
    }

    // 设备连接不变时，预检中退出登录也必须阻止写入。下发后登录失效则不能确认成功。
    #[tokio::test]
    async fn revoked_login_stops_the_switch_after_each_rpc() {
        for revoked_after in 1..=3 {
            let (manager, calls, server) = serve(Some(true), Ok(None), Some(SwitchCase::new(1))).await;
            let generation = manager.runtime_generation();
            let result = Iec104Client::new(&manager)
                .set_communication_mode("电站".into(), 1, 1, 0, generation, || {
                    calls.lock().len() < revoked_after
                })
                .await;
            server.abort();
            assert_eq!(manager.runtime_generation(), generation);
            let message = result.unwrap_err().to_string();
            assert!(message.contains("登录"));
            assert!(message.contains(if revoked_after == 1 { "未发送" } else { "结果未确认" }));
            let calls = calls.lock();
            let peer = calls[0].0;
            let expected = [
                (peer, Call::List),
                (peer, Call::Switch("电站".into(), 1, Some(1), Some(0))),
                (peer, Call::Read("电站".into())),
            ];
            assert_eq!(calls.as_slice(), &expected[..revoked_after]);
        }
    }

    // 回执丢失时即使回读结果碰巧与目标一致也不能当成操作成功。绝不重试写入。
    #[tokio::test]
    async fn ambiguous_switch_reads_once_and_never_replays_the_write() {
        let mut missing = SwitchCase::new(0);
        missing.receipt = Err(tonic::Code::DeadlineExceeded);
        let mut malformed = SwitchCase::new(0);
        malformed.receipt.as_mut().unwrap().mode_status = None;
        let mut stale = SwitchCase::new(0);
        stale.readback.as_mut().unwrap().conn_id = 2;
        let mut unknown = SwitchCase::new(0);
        unknown.readback.as_mut().unwrap().mode_status = None;
        let mut unreadable = SwitchCase::new(0);
        unreadable.readback = Err(tonic::Code::Unavailable);
        let mut wrong_mode = SwitchCase::new(0);
        wrong_mode.readback = Ok(live_link(1, 1));
        for case in [missing, malformed, stale, unknown, unreadable, wrong_mode] {
            let (result, calls) = switch(case, 0, 0).await;
            let error = result.unwrap_err().to_string();
            assert!(error.contains("结果未确认"));
            assert!(!error.contains("远端错误正文"));
            assert_eq!(calls.len(), 3);
            assert_eq!(calls[2].1, Call::Read("电站".into()));
        }
        let mut rejected = SwitchCase::new(0);
        rejected.receipt = Err(tonic::Code::FailedPrecondition);
        let (result, calls) = switch(rejected, 0, 0).await;
        assert!(result.unwrap_err().to_string().contains("拒绝"));
        assert_eq!(calls.len(), 2);
    }

    // 空列表也应能声明能力。旧设备即使可能原样回显模式，也不能收到兼容写入。
    #[tokio::test]
    async fn compatible_requires_support_on_the_same_connection_before_writing() {
        for create_only in [true, false] {
            for supported in [None, Some(false), Some(true)] {
                let (result, calls) = save(Some(1), create_only, supported, Ok(Some(1))).await;
                let peer = calls[0].0;
                assert!(peer.is_some());
                if supported == Some(true) {
                    assert_eq!(result.unwrap().config.unwrap().communication_mode, Some(1));
                    assert_eq!(calls, [(peer, Call::List), (peer, Call::Save(Some(1), create_only))]);
                } else {
                    assert!(result.unwrap_err().to_string().contains("未写入"));
                    assert_eq!(calls, [(peer, Call::List)]);
                }
            }
        }
    }

    // 保存回执缺失或模式不符时不重试、不显示成功。未知输入不得到达下位机。
    #[tokio::test]
    async fn mode_mismatch_never_retries_and_unknown_mode_never_writes() {
        for returned in [Ok(None), Ok(Some(0)), Ok(Some(7)), Err(tonic::Code::DeadlineExceeded)] {
            let (result, calls) = save(Some(1), false, Some(true), returned).await;
            let message = result.unwrap_err().to_string();
            assert!(message.contains("核对"));
            assert!(!message.contains("远端错误正文"));
            assert_eq!(calls.len(), 2);
        }
        let (result, calls) = save(Some(0), false, Some(true), Ok(Some(1))).await;
        assert!(result.is_err());
        assert_eq!(calls.len(), 1);
        let (result, calls) = save(Some(7), true, Some(true), Ok(Some(7))).await;
        assert!(result.is_err());
        assert!(calls.is_empty());
    }

    // 旧备份和标准模式沿用单次写入。旧设备可以省略回读字段。
    #[tokio::test]
    async fn standard_and_legacy_configs_do_not_depend_on_capability_query() {
        for mode in [None, Some(0)] {
            let (result, calls) = save(mode, false, None, Ok(None)).await;
            assert!(result.is_ok());
            assert_eq!(calls, [(calls[0].0, Call::Save(mode, false))]);
        }
    }
}
