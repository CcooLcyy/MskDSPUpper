use anyhow::Result;

use crate::grpc::connection::ConnectionManager;
use crate::grpc::remote_operation;
use crate::proto::avc_proto::{
    avc_service_client::AvcServiceClient, ApplyLocalVoltagePolicyRequest, DefaultPointKind,
    DeleteGroupRequest, Empty, GetGroupRequest, GroupConfig, GroupInfo, ListGroupsResponse,
    LocalVoltagePolicy, LocalVoltagePolicyInfo, RenameGroupRequest, StartGroupRequest,
    StopGroupRequest, UpsertGroupRequest,
};

const REMOTE_OPERATION_TAG: &str = "AVC远方操作";

pub struct AvcClient<'a> {
    conn: &'a ConnectionManager,
}

impl<'a> AvcClient<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    pub async fn upsert_group(&self, config: GroupConfig, create_only: bool) -> Result<GroupInfo> {
        let channel = self.conn.module_channel("AVC").await?;
        let mut client = AvcServiceClient::new(channel);
        let resp = client
            .upsert_group(UpsertGroupRequest {
                config: Some(config),
                create_only,
            })
            .await?;
        Ok(resp.into_inner())
    }

    pub async fn rename_group(
        &self,
        old_group_name: String,
        new_group_name: String,
    ) -> Result<GroupInfo> {
        let channel = self.conn.module_channel("AVC").await?;
        let mut client = AvcServiceClient::new(channel);
        let resp = client
            .rename_group(RenameGroupRequest {
                old_group_name,
                new_group_name,
            })
            .await?;
        Ok(resp.into_inner())
    }

    pub async fn get_group(&self, group_name: String) -> Result<GroupInfo> {
        self.get_group_view(group_name, false).await
    }

    pub async fn get_group_view(&self, group_name: String, summary_only: bool) -> Result<GroupInfo> {
        let request = GetGroupRequest { group_name, summary_only: summary_only.then_some(true) };
        let read = super::read::ReadSession::open(self.conn, "AVC").await?;
        read.unary("GetGroup", request, |channel, request| async move {
            AvcServiceClient::new(channel)
                .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                .get_group(request)
                .await
        })
        .await
    }

    pub async fn set_remote_operation(
        &self,
        group_name: String,
        remote_enabled: bool,
    ) -> Result<GroupInfo, String> {
        remote_operation::set_remote_operation(
            self.conn,
            "AVC",
            REMOTE_OPERATION_TAG,
            group_name,
            remote_enabled,
            |channel, request| async move {
                let mut client = AvcServiceClient::new(channel);
                let request = request.map(|group_name| GetGroupRequest { group_name, summary_only: None });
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
            self.conn, "AVC", AvcServiceClient, list_groups,
            Empty {},
        )
    }

    pub async fn list_group_summaries(&self) -> Result<ListGroupsResponse> {
        let read = super::read::ReadSession::open(self.conn, "AVC").await?;
        read.unary("ListGroups", Empty {}, |channel, mut request| async move {
            request.metadata_mut().insert("x-msk-group-summary", tonic::metadata::MetadataValue::from_static("1"));
            AvcServiceClient::new(channel)
                .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                .list_groups(request)
                .await
        })
        .await
    }

    pub async fn get_local_voltage_policy(
        &self,
        group_name: String,
    ) -> Result<LocalVoltagePolicyInfo> {
        super::read::read_rpc!(
            self.conn, "AVC", AvcServiceClient, get_local_voltage_policy,
            GetGroupRequest { group_name, summary_only: None },
        )
    }

    pub async fn apply_local_voltage_policy(
        &self,
        group_name: String,
        policy: LocalVoltagePolicy,
    ) -> Result<LocalVoltagePolicyInfo> {
        let channel = self.conn.module_channel("AVC").await?;
        let mut client = AvcServiceClient::new(channel);
        let resp = client
            .apply_local_voltage_policy(ApplyLocalVoltagePolicyRequest {
                group_name,
                policy: Some(policy),
            })
            .await?;
        Ok(resp.into_inner())
    }

    pub async fn delete_group(&self, group_name: String) -> Result<()> {
        let channel = self.conn.module_channel("AVC").await?;
        let mut client = AvcServiceClient::new(channel);
        client
            .delete_group(DeleteGroupRequest { group_name })
            .await?;
        Ok(())
    }

    pub async fn start_group(&self, group_name: String) -> Result<()> {
        let channel = self.conn.module_channel("AVC").await?;
        let mut client = AvcServiceClient::new(channel);
        client.start_group(StartGroupRequest { group_name }).await?;
        Ok(())
    }

    pub async fn stop_group(&self, group_name: String) -> Result<()> {
        let channel = self.conn.module_channel("AVC").await?;
        let mut client = AvcServiceClient::new(channel);
        client.stop_group(StopGroupRequest { group_name }).await?;
        Ok(())
    }
}
