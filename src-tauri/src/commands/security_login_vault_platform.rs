//! 只允许已验证的 HTTPS 平台人员会话；不向前端或日志转交协议对象、令牌及服务端消息。
use super::{
    automatic_account, owner_id, valid_proof, Action, AppState, Entry, Fault, Outcome, Record,
};
use crate::remote_access;
use std::time::Duration;
use tonic::{transport::Channel, Code, Request};
use zeroize::Zeroizing;

pub(super) mod wire {
    tonic::include_proto!("mskdsp.platform.vertical.v1");
}
use wire::vertical_credential_service_client::VerticalCredentialServiceClient as Client;
use wire::{
    CredentialReceipt, CredentialState, GetCredentialRequest, InvalidateCredentialRequest,
    PutCredentialRequest, ResetBindingRequest,
};

#[derive(Clone)]
pub(super) struct Session {
    pub(super) origin: String,
    pub(super) owner: String,
    pub(super) generation: u64,
}

impl Session {
    pub(super) fn capture(state: &AppState) -> Outcome<Self> {
        let auth = &state.platform_auth;
        let (origin, token, generation) = auth.remote_credentials().map_err(|_| Fault::Denied)?;
        drop(Zeroizing::new(token));
        let account = auth
            .account_id_for_session(generation)
            .ok_or(Fault::Denied)?;
        if account.is_empty() {
            return Err(Fault::Denied);
        }
        Ok(Self {
            owner: owner_id(&origin, &account),
            origin,
            generation,
        })
    }

    pub(super) fn secure(&self) -> bool {
        self.origin.starts_with("https://")
    }

    pub(super) fn check(&self, state: &AppState) -> Outcome<()> {
        if !state.platform_auth.remote_generation_valid(self.generation) {
            return Err(Fault::Denied);
        }
        Ok(())
    }

    async fn client(&self, state: &AppState) -> Outcome<Client<Channel>> {
        self.check(state)?;
        if !self.secure() {
            return Err(Fault::Insecure);
        }
        let channel = remote_access::platform_channel(&self.origin)
            .await
            .map_err(|_| Fault::Unavailable)?;
        Ok(Client::new(channel).max_decoding_message_size(4096))
    }

    fn request<T>(&self, state: &AppState, body: T) -> Outcome<Request<T>> {
        let (origin, token, generation) = state
            .platform_auth
            .remote_credentials()
            .map_err(|_| Fault::Denied)?;
        let token = Zeroizing::new(token);
        if generation != self.generation || origin != self.origin || !self.secure() {
            return Err(Fault::Denied);
        }
        let mut result = remote_access::authorized(body, &token).map_err(|_| Fault::Denied)?;
        if let Some(value) = result.metadata_mut().get_mut("authorization") {
            value.set_sensitive(true);
        }
        result.set_timeout(Duration::from_secs(4));
        Ok(result)
    }

    pub(super) async fn get(&self, state: &AppState, device: &str, role: u8) -> Outcome<Record> {
        let access_epoch = state.security_login.vault.epoch(self, device);
        let result = bounded(async {
            let mut client = self.client(state).await?;
            let request = self.request(
                state,
                GetCredentialRequest {
                    device_id: device.into(),
                    role: role.into(),
                },
            )?;
            let raw = client
                .get_credential(request)
                .await
                .map_err(classify)?
                .into_inner();
            let value = decode(raw, device, role)?;
            self.check(state)?;
            Ok(value)
        })
        .await;
        match &result {
            Ok(record) => {
                state
                    .security_login
                    .vault
                    .observe(state, self, device, record, access_epoch)?
            }
            Err(Fault::Revoked) => state.security_login.vault.revoke(state, self, device)?,
            _ => {}
        }
        result
    }

    pub(super) async fn submit(&self, state: &AppState, item: &Entry) -> Outcome<()> {
        if item.owner != self.owner || !item.valid() {
            return Err(Fault::Storage);
        }
        bounded(async {
            let mut client = self.client(state).await?;
            let (username, _) = automatic_account(item.role).ok_or(Fault::Storage)?;
            let receipt = match item.action {
                Action::Save => {
                    let request = self.request(
                        state,
                        PutCredentialRequest {
                            device_id: item.device.clone(),
                            role: item.role.into(),
                            expected_generation: item.version.generation,
                            expected_revision: item.version.revision,
                            request_id: item.id.clone(),
                            username: username.to_owned(),
                            auth_value: item.proof.clone(),
                            confirmed_at_ms: item.confirmed_at_ms,
                        },
                    )?;
                    client
                        .put_credential(request)
                        .await
                        .map_err(classify)?
                        .into_inner()
                }
                Action::Reject => {
                    let request = self.request(
                        state,
                        InvalidateCredentialRequest {
                            device_id: item.device.clone(),
                            role: item.role.into(),
                            expected_generation: item.version.generation,
                            expected_revision: item.version.revision,
                            request_id: item.id.clone(),
                        },
                    )?;
                    client
                        .invalidate_credential(request)
                        .await
                        .map_err(classify)?
                        .into_inner()
                }
                _ => return Err(Fault::Storage),
            };
            self.check(state)?;
            check_receipt(
                &receipt,
                &item.device,
                item.role,
                &item.id,
                item.version.generation,
                item.version
                    .revision
                    .checked_add(1)
                    .ok_or(Fault::Conflict)?,
            )
        })
        .await
    }

    pub(super) async fn reset(
        &self,
        state: &AppState,
        device: &str,
        current: &Record,
        id: &str,
    ) -> Outcome<()> {
        let result = bounded(async {
            let mut client = self.client(state).await?;
            let request = self.request(
                state,
                ResetBindingRequest {
                    device_id: device.into(),
                    expected_generation: current.generation,
                    expected_administrator_revision: current.revisions[0],
                    expected_operator_revision: current.revisions[1],
                    request_id: id.into(),
                },
            )?;
            let receipt = client
                .reset_binding(request)
                .await
                .map_err(classify)?
                .into_inner();
            self.check(state)?;
            check_receipt(
                &receipt,
                device,
                0,
                id,
                current.generation.checked_add(1).ok_or(Fault::Conflict)?,
                0,
            )
        })
        .await;
        if matches!(result, Err(Fault::Revoked)) {
            state.security_login.vault.revoke(state, self, device)?;
        }
        result
    }
}

pub(super) fn check_receipt(
    receipt: &CredentialReceipt,
    device: &str,
    role: u8,
    id: &str,
    generation: u64,
    revision: u64,
) -> Outcome<()> {
    if receipt.device_id != device
        || receipt.role != u32::from(role)
        || receipt.request_id != id
        || receipt.binding_generation != generation
        || receipt.revision != revision
    {
        // 不可信的回执既不能确认提交，也不能据此认定换机、停用本机已验证值。
        return Err(Fault::Unavailable);
    }
    Ok(())
}

async fn bounded<T>(operation: impl std::future::Future<Output = Outcome<T>>) -> Outcome<T> {
    tokio::time::timeout(Duration::from_secs(6), operation)
        .await
        .unwrap_or(Err(Fault::Unavailable))
}

pub(super) fn classify(status: tonic::Status) -> Fault {
    match status.code() {
        Code::Unauthenticated => Fault::Denied,
        Code::PermissionDenied | Code::NotFound => Fault::Revoked,
        // 服务端仅用 Aborted 表示绑定或版本已更新。参数错误或错误回执不证明本机凭据失效。
        Code::Aborted => Fault::Conflict,
        _ => Fault::Unavailable,
    }
}

pub(super) fn decode(mut value: CredentialState, device: &str, role: u8) -> Outcome<Record> {
    let proof = Zeroizing::new(std::mem::take(&mut value.auth_value));
    let (username, _) = automatic_account(role).ok_or(Fault::Conflict)?;
    let revisions = [value.administrator_revision, value.operator_revision];
    if value.device_id != device
        || value.role != u32::from(role)
        || value.binding_generation == 0
        || revisions[usize::from(role - 1)] != value.revision
    {
        return Err(Fault::Conflict);
    }
    let proof = if proof.is_empty() && value.username.is_empty() && value.verified_at_ms == 0 {
        None
    } else if username == value.username
        && value.revision > 0
        && value.verified_at_ms > 0
        && valid_proof(&proof)
    {
        Some(proof)
    } else {
        return Err(Fault::Conflict);
    };
    Ok(Record {
        role,
        generation: value.binding_generation,
        revisions,
        confirmed_at_ms: value.verified_at_ms,
        proof,
    })
}
