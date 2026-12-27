use anyhow::{ensure, Context, Result};
use std::time::Duration;
use tokio::time::timeout;

use crate::grpc::connection::ConnectionManager;
use crate::grpc::read::ReadSession;
use crate::proto::iec104_proto::{
    iec104_service_client::Iec104ServiceClient, CommunicationMode, DeleteLinkRequest, Empty, GetLinkRequest,
    GetPointTableRequest, LinkConfig, LinkInfo, Point, PointTable, RenameLinkRequest,
    SendTimeSyncRequest, SetSimulationValuesRequest, SimulationPeriodicReportRequest,
    SimulationPeriodicStatus, SimulationPoint, SimulationRequest, SimulationSelection, SimulationSnapshot, StartLinkRequest, StopLinkRequest, UpsertLinkRequest,
    UpsertPointTableRequest, QuerySoeRequest, QuerySoeResponse,
};
use crate::proto::iec104_proto::{FrameEvent, SubscribeAllFramesRequest, SubscribeFramesRequest};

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
                let response = read
                    .unary("ListLinks", Empty {}, |channel, request| async move {
                        Iec104ServiceClient::new(channel)
                            .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                            .list_links(request)
                            .await
                    })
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
    }

    type Calls = Vec<(Option<SocketAddr>, Call)>;

    struct Device {
        supported: Option<bool>,
        returned: Result<Option<i32>, tonic::Code>,
        calls: Arc<Mutex<Calls>>,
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
                links: Vec::new(),
                supports_communication_mode: supported,
                total_links: None,
            }))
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
    async fn save(
        mode: Option<i32>,
        create_only: bool,
        supported: Option<bool>,
        returned: Result<Option<i32>, tonic::Code>,
    ) -> (Result<LinkInfo>, Calls) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let manager = ConnectionManager::new(address.clone());
        manager.update_module_addr("IEC104", &address);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let device = Device { supported, returned, calls: calls.clone() };
        let server = tokio::spawn(tonic::transport::Server::builder()
            .add_service(wire::iec104_service_server::Iec104ServiceServer::new(device))
            .serve_with_incoming(TcpListenerStream::new(listener)));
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
