use anyhow::{anyhow, bail, ensure, Context, Result};
use std::{collections::HashMap, future::Future, time::Duration};

use crate::grpc::connection::ConnectionManager;
use crate::proto::module_manager_proto::{
    module_manage_client::ModuleManageClient, Empty, ModuleInfo,
};

#[cfg(test)]
#[path = "module_manager_tests.rs"]
mod tests;

/// 直连读取的建连和 RPC 共用同一个五秒预算。
const DIRECT_MODULE_LIST_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) fn resolve_outer_address(address: &str, manager_host: &str) -> String {
    if address.starts_with("0.0.0.0:") {
        address.replacen("0.0.0.0", manager_host, 1)
    } else {
        address.to_owned()
    }
}

/// 封装 ModuleManager gRPC 调用
pub struct ModuleManagerClient<'a> {
    conn: &'a ConnectionManager,
}

impl<'a> ModuleManagerClient<'a> {
    pub fn new(conn: &'a ConnectionManager) -> Self {
        Self { conn }
    }

    async fn read_module_list<T>(
        &self,
        operation: &'static str,
        request: impl Future<Output = Result<T>>,
    ) -> Result<T> {
        // 远程读的建连和恢复由公共只读入口限时；直连保留五秒总预算。
        if self.conn.is_remote() {
            return request.await;
        }
        tokio::time::timeout(DIRECT_MODULE_LIST_TIMEOUT, request)
            .await
            .map_err(|_| {
                tracing::warn!(operation, timeout_seconds = 5, "直连读取模块列表超时");
                anyhow!(
                    "直连{}超时（5 秒），请检查网络或切换平台远程",
                    operation
                )
            })?
    }

    /// 获取可用模块列表（扫描 ./module 目录）
    pub async fn get_module_info(&self) -> Result<Vec<ModuleInfo>> {
        self.read_module_list("读取可用模块列表", async {
            let response = super::read::read_rpc!(
                self.conn, "ModuleManager", ModuleManageClient, get_module_info, Empty {},
            )?;
            Ok(response.module_info)
        })
        .await
    }

    /// 获取运行中模块的信息，同时刷新模块地址缓存
    pub async fn get_running_module_info(
        &self,
    ) -> Result<Vec<crate::proto::module_manager_proto::ModuleRunningInfo>> {
        self.read_module_list("读取运行模块列表", self.get_running_module_info_inner())
            .await
    }

    async fn get_running_module_info_inner(
        &self,
    ) -> Result<Vec<crate::proto::module_manager_proto::ModuleRunningInfo>> {
        let request_generation = self.conn.runtime_generation();
        let response = super::read::read_rpc!(
            self.conn, "ModuleManager", ModuleManageClient, get_running_module_info, Empty {},
        )?;
        let infos = response.module_running_info;

        // 刷新模块地址缓存
        // 模块上报的 outer_grpc_server 可能是 "0.0.0.0:port"（监听所有网卡），
        // 上位机无法直连 0.0.0.0，需替换为 ModuleManager 的实际 IP。
        let manager_host = self.conn.manager_host();
        let mut addrs = HashMap::new();
        for info in &infos {
            if !info.outer_grpc_server.is_empty() {
                let resolved = resolve_outer_address(&info.outer_grpc_server, &manager_host);
                addrs.insert(info.module_name.clone(), resolved);
            }
        }
        let mut mappings = addrs
            .iter()
            .map(|(module_name, address)| format!("{module_name}={address}"))
            .collect::<Vec<_>>();
        mappings.sort();
        let module_count = addrs.len();
        if !self
            .conn
            .update_module_addrs_if_generation(request_generation, addrs)
        {
            tracing::warn!(
                request_generation,
                current_generation = self.conn.runtime_generation(),
                "丢弃过期的运行模块地址响应"
            );
            return Err(anyhow!("ModuleManager 连接已切换，运行模块地址响应已过期"));
        }
        tracing::info!(
            generation = request_generation,
            module_count,
            module_addresses = %mappings.join(","),
            "刷新模块 gRPC 地址完成"
        );

        Ok(infos)
    }

    /// 启动模块
    pub async fn start_module(
        &self,
        module_info: ModuleInfo,
        expected_generation: Option<&str>,
    ) -> Result<()> {
        self.change_module_state(module_info, expected_generation, true)
            .await
    }

    /// 停止模块
    pub async fn stop_module(
        &self,
        module_info: ModuleInfo,
        expected_generation: Option<&str>,
    ) -> Result<()> {
        self.change_module_state(module_info, expected_generation, false)
            .await
    }

    async fn change_module_state(
        &self,
        module_info: ModuleInfo,
        expected_generation: Option<&str>,
        start: bool,
    ) -> Result<()> {
        let (channel, target) = if let Some(expected) = expected_generation {
            let snapshot = self.conn.runtime_refresh_snapshot();
            let changed = "设备连接已变化或失效，未发送模块启停请求，请重新连接并刷新模块列表";
            ensure!(
                expected == snapshot.generation().to_string()
                    && self.conn.runtime_refresh_is_current(&snapshot),
                changed
            );
            // 只按列表所属的地址或远程代次获取通道，等待期间换机也不能重新选路。
            let channel = if snapshot.connection.is_remote() {
                self.conn
                    .remote_service(snapshot.generation(), "ModuleManager")
                    .await
                    .map(|service| service.channel.clone())
            } else {
                self.conn
                    .get_channel(&snapshot.connection.manager_addr())
                    .await
            };
            ensure!(self.conn.runtime_refresh_is_current(&snapshot), changed);
            let channel = channel.context("无法连接模块管理服务，未发送启停请求，请检查连接")?;
            (channel, Some(snapshot))
        } else {
            // 配置导入等未携带列表代次的入口维持原调用方式。
            (self.conn.manager_channel().await?, None)
        };

        let mut client = ModuleManageClient::new(channel);
        let result = if start {
            client.start_module(module_info).await
        } else {
            client.stop_module(module_info).await
        };
        if let Some(snapshot) = target {
            if !self.conn.runtime_refresh_is_current(&snapshot) {
                let receipt = if result.is_ok() {
                    "原设备已应答"
                } else {
                    "原设备的执行结果未确认"
                };
                bail!("设备连接已变化或失效，{receipt}，请在原设备核对模块状态");
            }
            if let Err(status) = result {
                bail!(
                    "未收到模块启停的成功应答，请刷新核对模块状态：{}",
                    status.message()
                );
            }
        } else {
            result?;
        }
        Ok(())
    }
}
