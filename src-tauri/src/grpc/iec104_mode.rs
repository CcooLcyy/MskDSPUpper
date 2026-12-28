//! 仅切换 IEC104 通信模式。设备预检、单次写入和状态回读共用本次设备会话。
use super::{CommunicationMode, GetLinkRequest, Iec104Client, Iec104ServiceClient, LinkInfo};
use crate::grpc::read::ReadSession;
use crate::proto::iec104_proto::{ConnectionState, LinkState, SetCommunicationModeRequest};
use anyhow::{bail, ensure, Context, Result};
use std::time::Duration;
use tokio::time::timeout;
use tonic::{Code, Request};

// 配置标准时，回读前可能再次触发兼容。返回真实状态，不能用人工目标值覆盖运行结果。
fn matches_link(link: &LinkInfo, name: &str, id: u32, configured: i32) -> bool {
    let (Some(config), Some(status)) = (&link.config, &link.mode_status) else {
        return false;
    };
    if link.conn_id != id
        || config.conn_name != name
        || config.communication_mode != Some(configured)
        || !matches!(link.state(), LinkState::Running | LinkState::Stopped)
    {
        return false;
    }
    match link.connection_state() {
        ConnectionState::Connected if link.state() == LinkState::Running => {
            if status.automatic {
                configured == CommunicationMode::Standard as i32
                    && status.active_mode == Some(CommunicationMode::Compatible as i32)
            } else {
                status.active_mode == Some(configured)
            }
        }
        ConnectionState::Connecting if link.state() == LinkState::Stopped => false,
        ConnectionState::Disconnected | ConnectionState::Connecting => {
            status.active_mode.is_none() && !status.automatic
        }
        _ => false,
    }
}

impl Iec104Client<'_> {
    pub async fn set_communication_mode(
        &self,
        conn_name: String,
        conn_id: u32,
        mode: i32,
        expected_configured_mode: i32,
        runtime_generation: u64,
        login_current: impl Fn() -> bool,
    ) -> Result<LinkInfo> {
        ensure!(
            !conn_name.trim().is_empty()
                && conn_id != 0
                && CommunicationMode::try_from(mode).is_ok()
                && CommunicationMode::try_from(expected_configured_mode).is_ok(),
            "连接标识或通信模式无效，未发送切换请求，请刷新连接详情"
        );
        let changed = "设备连接已变化，未发送切换请求，请重新核对目标设备";
        ensure!(self.conn.runtime_generation() == runtime_generation, changed);
        let budget = Duration::from_secs(if self.conn.is_remote() { 30 } else { 5 });
        let session = timeout(budget, async {
            let read = ReadSession::open(self.conn, "IEC104")
                .await
                .context("无法连接 IEC104 模块，未发送切换请求，请检查设备连接")?;
            ensure!(self.conn.runtime_generation() == runtime_generation, changed);
            let snapshot = Self::mode_snapshot(&read)
                .await
                .context("无法核对 IEC104 连接，未发送切换请求，请刷新连接详情")?;
            ensure!(
                snapshot.supports_online_mode_switch,
                "下位机未声明支持在线切换通信模式，未发送切换请求，请核对下位机版本"
            );
            ensure!(
                snapshot.links.iter().any(|link| {
                    matches_link(link, &conn_name, conn_id, expected_configured_mode)
                }),
                "连接、配置或运行状态已变化，未发送切换请求，请刷新连接详情"
            );
            Ok::<_, anyhow::Error>(read)
        })
        .await
        .context("核对设备超时，未发送切换请求，请检查设备连接")??;

        let mut request = Request::new(SetCommunicationModeRequest {
            conn_name: conn_name.clone(),
            conn_id,
            mode: Some(mode),
            expected_configured_mode: Some(expected_configured_mode),
        });
        let write_timeout = Duration::from_secs(30);
        request.set_timeout(write_timeout);
        // 设备预检可能耗时。紧邻单次写入复核原登录及设备通道，写入不进入只读重试流程。
        ensure!(login_current(), "平台登录已变化，未发送切换请求，请重新登录后核对目标设备");
        let mut client = Iec104ServiceClient::new(session.checked_channel().context(changed)?);
        let receipt = timeout(write_timeout, client.set_communication_mode(request)).await;
        let login_changed = "平台登录已变化，切换结果未确认，请重新登录后核对原设备";
        ensure!(login_current(), login_changed);
        let confirmed = match receipt {
            Ok(Ok(receipt)) => matches_link(receipt.get_ref(), &conn_name, conn_id, mode),
            Ok(Err(status)) => {
                tracing::warn!(%conn_name, conn_id, code = ?status.code(), "IEC104 模式切换未收到成功回执");
                match status.code() {
                    Code::InvalidArgument | Code::NotFound | Code::FailedPrecondition | Code::Aborted => {
                        bail!("下位机拒绝切换，连接或配置已变化，请刷新连接详情")
                    }
                    Code::PermissionDenied | Code::Unauthenticated => {
                        bail!("下位机拒绝切换，请检查登录状态和设备操作权限")
                    }
                    Code::Unimplemented => bail!("下位机拒绝切换，当前版本不支持在线切换，请核对下位机版本"),
                    _ => false,
                }
            }
            Err(_) => false,
        };
        let readback = session.read_only(
            "GetLink",
            GetLinkRequest { conn_name: conn_name.clone() },
            |channel, request| async move {
                Iec104ServiceClient::new(channel).get_link(request).await
            },
        );
        let current = timeout(budget, readback)
            .await
            .context("回读通信模式超时，切换结果未确认，请在原设备刷新连接详情")?
            .context("未能回读通信模式，切换结果未确认，请在原设备刷新连接详情")?;
        ensure!(login_current(), login_changed);
        ensure!(
            matches_link(&current, &conn_name, conn_id, mode),
            "回读的连接或通信模式与目标不符，切换结果未确认，请在原设备核对"
        );
        ensure!(
            confirmed,
            "切换结果未确认。当前读到的配置与目标相同，但未取得有效回执，请核对原设备"
        );
        Ok(current)
    }
}
