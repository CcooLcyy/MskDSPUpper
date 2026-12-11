use anyhow::Result;

use crate::grpc::connection::ConnectionManager;
use crate::proto::iec104_proto::{
    iec104_service_client::Iec104ServiceClient, DeleteLinkRequest, Empty, GetLinkRequest,
    GetPointTableRequest, LinkConfig, LinkInfo, Point, PointTable, RenameLinkRequest,
    SendTimeSyncRequest, SetSimulationValuesRequest, SimulationPeriodicReportRequest,
    SimulationPeriodicStatus, SimulationPoint, SimulationRequest, SimulationSnapshot, StartLinkRequest, StopLinkRequest, UpsertLinkRequest,
    UpsertPointTableRequest, QuerySoeRequest, QuerySoeResponse,
};
use crate::proto::iec104_proto::{FrameEvent, SubscribeFramesRequest};

pub struct Iec104Client<'a> {
    conn: &'a ConnectionManager,
}

impl<'a> Iec104Client<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    pub async fn subscribe_frames(&self, conn_name: String) -> Result<tonic::Streaming<FrameEvent>> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        // 只由调用方限制订阅建立时间，给流设置 gRPC 请求期限会中断空闲链路的监看。
        let response = client
            .subscribe_frames(SubscribeFramesRequest { conn_name })
            .await?;
        Ok(response.into_inner())
    }

    pub async fn upsert_link(&self, config: LinkConfig, create_only: bool) -> Result<LinkInfo> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        let resp = client
            .upsert_link(UpsertLinkRequest {
                config: Some(config),
                create_only,
            })
            .await?;
        Ok(resp.into_inner())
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
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        let resp = client.get_link(GetLinkRequest { conn_name }).await?;
        Ok(resp.into_inner())
    }

    pub async fn list_links(&self) -> Result<Vec<LinkInfo>> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        let resp = client.list_links(Empty {}).await?;
        Ok(resp.into_inner().links)
    }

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
    ) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client
            .upsert_point_table(UpsertPointTableRequest {
                conn_name,
                points,
                replace,
            })
            .await?;
        Ok(())
    }

    pub async fn get_point_table(&self, conn_name: String) -> Result<PointTable> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        let resp = client
            .get_point_table(GetPointTableRequest { conn_name })
            .await?;
        Ok(resp.into_inner())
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
        let mut client = Iec104ServiceClient::new(channel);
        Ok(client
            .generate_simulation_values(SimulationRequest { conn_name, mode, bool_mode })
            .await?
            .into_inner())
    }

    pub async fn set_simulation_values(
        &self,
        conn_name: String,
        points: Vec<SimulationPoint>,
    ) -> Result<SimulationSnapshot> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        Ok(client
            .set_simulation_values(SetSimulationValuesRequest { conn_name, points })
            .await?
            .into_inner())
    }

    pub async fn get_simulation_snapshot(&self, conn_name: String) -> Result<SimulationSnapshot> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        Ok(client.get_simulation_snapshot(SimulationRequest { conn_name, mode: 0, bool_mode: 0 }).await?.into_inner())
    }

    pub async fn apply_simulation_values(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client.apply_simulation_values(SimulationRequest { conn_name, mode: 0, bool_mode: 0 }).await?;
        Ok(())
    }

    pub async fn clear_simulation_values(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        client.clear_simulation_values(SimulationRequest { conn_name, mode: 0, bool_mode: 0 }).await?;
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
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        Ok(client.get_simulation_periodic_status(SimulationRequest {
            conn_name,
            mode: 0,
            bool_mode: 0,
        }).await?.into_inner())
    }

    pub async fn query_soe(&self, request: QuerySoeRequest) -> Result<QuerySoeResponse> {
        let channel = self.conn.module_channel("IEC104").await?;
        let mut client = Iec104ServiceClient::new(channel);
        Ok(client.query_soe(request).await?.into_inner())
    }
}
