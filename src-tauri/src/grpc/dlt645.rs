use anyhow::Result;

use crate::grpc::connection::ConnectionManager;
use crate::proto::dlt645_proto::{
    dlt645_service_client::Dlt645ServiceClient, AppendPointTableRequest, Block, DeleteLinkRequest, Empty, GetLinkRequest,
    GetConfigResponse, GetPointTableRequest, LinkConfig, LinkInfo, MqttConfig,
    Point, PointTable, RenameLinkRequest, StartLinkRequest, StopLinkRequest, UpdateConfigRequest,
    UpdateConfigResponse, UpsertLinkRequest, UpsertPointTableRequest,
};

pub struct Dlt645Client<'a> {
    conn: &'a ConnectionManager,
}

impl<'a> Dlt645Client<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    pub async fn update_config(&self, mqtt: MqttConfig) -> Result<UpdateConfigResponse> {
        let channel = self.conn.module_channel("DLT645").await?;
        let mut client = Dlt645ServiceClient::new(channel);
        let resp = client
            .update_config(UpdateConfigRequest { mqtt: Some(mqtt) })
            .await?;
        Ok(resp.into_inner())
    }

    pub async fn get_config(&self) -> Result<GetConfigResponse> {
        super::read::read_rpc!(
            self.conn, "DLT645", Dlt645ServiceClient, get_config,
            Empty {},
        )
    }

    pub async fn upsert_link(&self, config: LinkConfig, create_only: bool) -> Result<LinkInfo> {
        let channel = self.conn.module_channel("DLT645").await?;
        let mut client = Dlt645ServiceClient::new(channel);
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
        let channel = self.conn.module_channel("DLT645").await?;
        let mut client = Dlt645ServiceClient::new(channel);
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
            self.conn, "DLT645", Dlt645ServiceClient, get_link,
            GetLinkRequest { conn_name },
        )
    }

    super::read::protocol_reads!(
        "DLT645", dlt645_proto, Dlt645ServiceClient, 64 * 1024 * 1024
    );

    pub async fn delete_link(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("DLT645").await?;
        let mut client = Dlt645ServiceClient::new(channel);
        client.delete_link(DeleteLinkRequest { conn_name }).await?;
        Ok(())
    }

    pub async fn start_link(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("DLT645").await?;
        let mut client = Dlt645ServiceClient::new(channel);
        client.start_link(StartLinkRequest { conn_name }).await?;
        Ok(())
    }

    pub async fn stop_link(&self, conn_name: String) -> Result<()> {
        let channel = self.conn.module_channel("DLT645").await?;
        let mut client = Dlt645ServiceClient::new(channel);
        client.stop_link(StopLinkRequest { conn_name }).await?;
        Ok(())
    }

    pub async fn upsert_point_table(
        &self,
        conn_name: String,
        points: Vec<Point>,
        replace: bool,
        blocks: Vec<Block>,
        expected_revision: Option<String>,
    ) -> Result<Option<String>> {
        let read = super::read::ReadSession::open(self.conn, "DLT645").await?;
        if let Some(expected) = expected_revision.as_deref() {
            let page = super::read::PointPageQuery::first_row();
            let actual = Self::read_point_table(&read, conn_name.clone(), Some(page)).await?;
            super::read::check_revision(actual.page.as_ref().map(|p| p.revision.as_str()), expected)?;
        }
        let response = Dlt645ServiceClient::new(read.checked_channel()?)
            .max_encoding_message_size(64 * 1024 * 1024)
            .upsert_point_table(UpsertPointTableRequest {
                conn_name,
                points,
                replace,
                blocks,
                expected_revision,
            })
            .await?;
        Ok(super::read::saved_revision(&response))
    }

    pub async fn append_point_table(&self, request: AppendPointTableRequest) -> Result<()> {
        let channel = self.conn.module_channel("DLT645").await?;
        Dlt645ServiceClient::new(channel)
            .max_encoding_message_size(64 * 1024 * 1024)
            .append_point_table(request).await?;
        Ok(())
    }
}
