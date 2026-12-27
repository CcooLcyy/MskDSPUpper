use anyhow::Result;

use crate::grpc::connection::ConnectionManager;
use crate::grpc::remote_operation;
use crate::proto::agc_proto::{
    agc_service_client::AgcServiceClient, ConfirmControlProfileRequest, DefaultPointKind,
    DeleteGroupRequest, Empty, GetControlProfileRequest, GetGroupRequest, GetTuningStatusRequest,
    GroupConfig, GroupControlProfile, GroupInfo, ListGroupsResponse, StartGroupRequest,
    StartTuningRequest, StopGroupRequest, StopTuningRequest, TuningStatus, TuningConfig,
    UpsertGroupRequest,
};

const REMOTE_OPERATION_TAG: &str = "AGC远方操作";

pub struct AgcClient<'a> {
    conn: &'a ConnectionManager,
}

impl<'a> AgcClient<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    pub async fn upsert_group(&self, config: GroupConfig, create_only: bool) -> Result<GroupInfo> {
        let channel = self.conn.module_channel("AGC").await?;
        let mut client = AgcServiceClient::new(channel);
        let resp = client
            .upsert_group(UpsertGroupRequest {
                config: Some(config),
                create_only,
            })
            .await?;
        Ok(resp.into_inner())
    }

    pub async fn get_group(&self, group_name: String) -> Result<GroupInfo> {
        super::read::read_rpc!(
            self.conn, "AGC", AgcServiceClient, get_group,
            GetGroupRequest { group_name },
        )
    }

    pub async fn set_remote_operation(
        &self,
        group_name: String,
        remote_enabled: bool,
    ) -> Result<GroupInfo, String> {
        remote_operation::set_remote_operation(
            self.conn,
            "AGC",
            REMOTE_OPERATION_TAG,
            group_name,
            remote_enabled,
            |channel, request| async move {
                let mut client = AgcServiceClient::new(channel);
                let request = request.map(|group_name| GetGroupRequest { group_name });
                let group = client.get_group(request).await?.into_inner();
                let mode = group
                    .default_points
                    .iter()
                    .any(|point| {
                        point.kind() == DefaultPointKind::RemoteOperation
                            && point.tag == REMOTE_OPERATION_TAG
                    })
                    .then_some(group.remote_enabled);
                Ok((group, mode))
            },
        )
        .await
    }

    pub async fn list_groups(&self) -> Result<ListGroupsResponse> {
        super::read::read_rpc!(
            self.conn, "AGC", AgcServiceClient, list_groups,
            Empty {},
        )
    }

    pub async fn list_group_summaries(&self) -> Result<ListGroupsResponse> {
        let read = super::read::ReadSession::open(self.conn, "AGC").await?;
        read.unary("ListGroups", Empty {}, |channel, mut request| async move {
            request.metadata_mut().insert("x-msk-group-summary", tonic::metadata::MetadataValue::from_static("1"));
            AgcServiceClient::new(channel)
                .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                .list_groups(request)
                .await
        })
        .await
    }

    pub async fn delete_group(&self, group_name: String) -> Result<()> {
        let channel = self.conn.module_channel("AGC").await?;
        let mut client = AgcServiceClient::new(channel);
        client
            .delete_group(DeleteGroupRequest { group_name })
            .await?;
        Ok(())
    }

    pub async fn start_group(&self, group_name: String) -> Result<()> {
        let channel = self.conn.module_channel("AGC").await?;
        let mut client = AgcServiceClient::new(channel);
        client.start_group(StartGroupRequest { group_name }).await?;
        Ok(())
    }

    pub async fn stop_group(&self, group_name: String) -> Result<()> {
        let channel = self.conn.module_channel("AGC").await?;
        let mut client = AgcServiceClient::new(channel);
        client.stop_group(StopGroupRequest { group_name }).await?;
        Ok(())
    }

    pub async fn start_tuning(&self, group_name: String, config: TuningConfig) -> Result<TuningStatus> {
        let channel = self.conn.module_channel("AGC").await?;
        let mut client = AgcServiceClient::new(channel);
        Ok(client
            .start_tuning(StartTuningRequest { group_name, config: Some(config) })
            .await?
            .into_inner())
    }

    pub async fn stop_tuning(&self, group_name: String) -> Result<TuningStatus> {
        let channel = self.conn.module_channel("AGC").await?;
        let mut client = AgcServiceClient::new(channel);
        Ok(client.stop_tuning(StopTuningRequest { group_name }).await?.into_inner())
    }

    pub async fn get_tuning_status(&self, group_name: String) -> Result<TuningStatus> {
        super::read::read_rpc!(
            self.conn, "AGC", AgcServiceClient, get_tuning_status,
            GetTuningStatusRequest { group_name },
        )
    }

    pub async fn get_control_profile(&self, group_name: String) -> Result<GroupControlProfile> {
        super::read::read_rpc!(
            self.conn, "AGC", AgcServiceClient, get_control_profile,
            GetControlProfileRequest { group_name },
        )
    }

    pub async fn confirm_control_profile(&self, profile: GroupControlProfile) -> Result<GroupControlProfile> {
        let channel = self.conn.module_channel("AGC").await?;
        let mut client = AgcServiceClient::new(channel);
        Ok(client
            .confirm_control_profile(ConfirmControlProfileRequest { profile: Some(profile) })
            .await?
            .into_inner())
    }
}
