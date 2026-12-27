use anyhow::Result;

use super::read::ReadSession;
use crate::grpc::connection::ConnectionManager;
use crate::proto::control_orchestrator_proto::{
    control_orchestrator_service_client::ControlOrchestratorServiceClient, DeleteSequenceRequest,
    ExecuteSequenceRequest, ExecuteSequenceResponse, GetSequenceRequest, ListSequencesRequest,
    ListSequencesResponse, QuerySequencesRequest, QuerySequencesResponse, UpsertSequenceRequest, WorkflowConfig,
};
use crate::proto::data_center_proto::{Endpoint, PointValue};

pub struct ControlOrchestratorClient<'a> {
    conn: &'a ConnectionManager,
}

impl<'a> ControlOrchestratorClient<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    pub async fn upsert_sequence(&self, config: WorkflowConfig, create_only: bool) -> Result<WorkflowConfig> {
        let channel = self.conn.module_channel("ControlOrchestrator").await?;
        let mut client = ControlOrchestratorServiceClient::new(channel);
        Ok(client
            .upsert_sequence(UpsertSequenceRequest { config: Some(config), create_only })
            .await?
            .into_inner())
    }

    pub async fn get_sequence(&self, sequence_name: String) -> Result<WorkflowConfig> {
        super::read::read_rpc!(
            self.conn, "ControlOrchestrator", ControlOrchestratorServiceClient, get_sequence,
            GetSequenceRequest { sequence_name },
        )
    }

    pub async fn list_sequences(&self) -> Result<ListSequencesResponse> {
        super::read::read_rpc!(
            self.conn, "ControlOrchestrator", ControlOrchestratorServiceClient, list_sequences,
            ListSequencesRequest {},
        )
    }

    pub(crate) async fn query_sequences(&self, query: QuerySequencesRequest) -> Result<Option<QuerySequencesResponse>> {
        let read = ReadSession::open(self.conn, "ControlOrchestrator").await?;
        let page = read.unary("QuerySequences", query, |channel, request| async move {
            ControlOrchestratorServiceClient::new(channel)
                .accept_compressed(tonic::codec::CompressionEncoding::Gzip)
                .query_sequences(request)
                .await
        });
        read.incremental("QuerySequences", page).await
    }

    pub async fn delete_sequence(&self, sequence_name: String) -> Result<()> {
        let channel = self.conn.module_channel("ControlOrchestrator").await?;
        let mut client = ControlOrchestratorServiceClient::new(channel);
        client.delete_sequence(DeleteSequenceRequest { sequence_name }).await?;
        Ok(())
    }

    pub async fn execute_sequence(
        &self,
        sequence_name: String,
        trigger: Option<Endpoint>,
        trigger_value: Option<PointValue>,
        request_id: String,
        timeout_ms: u32,
    ) -> Result<ExecuteSequenceResponse> {
        let channel = self.conn.module_channel("ControlOrchestrator").await?;
        let mut client = ControlOrchestratorServiceClient::new(channel);
        Ok(client
            .execute_sequence(ExecuteSequenceRequest {
                sequence_name,
                trigger,
                trigger_value,
                request_id,
                timeout_ms,
            })
            .await?
            .into_inner())
    }
}
