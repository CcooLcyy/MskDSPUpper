use super::*;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{Request, Response, Status};

#[allow(dead_code)]
mod service {
    tonic::include_proto!("module_manager_proto");
}
use service::module_manage_server::{ModuleManage, ModuleManageServer};

type ModuleCall = (&'static str, String, oneshot::Sender<()>);

#[derive(Clone)]
struct Manager {
    stall: bool,
    calls: mpsc::UnboundedSender<ModuleCall>,
}

impl Manager {
    async fn command(
        &self,
        action: &'static str,
        request: Request<service::ModuleInfo>,
    ) -> Result<Response<service::Empty>, Status> {
        let (reply, wait) = oneshot::channel();
        self.calls
            .send((action, request.into_inner().module_name, reply))
            .map_err(|_| Status::unimplemented("测试未使用此操作"))?;
        wait.await.map_err(|_| Status::cancelled("测试已结束"))?;
        Ok(Response::new(service::Empty {}))
    }
}

#[tonic::async_trait]
impl ModuleManage for Manager {
    async fn get_module_info(
        &self,
        _: Request<service::Empty>,
    ) -> Result<Response<service::ModuleInfos>, Status> {
        if self.stall {
            std::future::pending::<()>().await;
        }
        Ok(Response::new(service::ModuleInfos::default()))
    }
    async fn get_running_module_info(
        &self,
        _: Request<service::Empty>,
    ) -> Result<Response<service::ModuleRunningInfos>, Status> {
        if self.stall {
            std::future::pending::<()>().await;
        }
        Ok(Response::new(service::ModuleRunningInfos {
            module_running_info: vec![service::ModuleRunningInfo {
                module_name: "IEC104".into(),
                outer_grpc_server: "0.0.0.0:17234".into(),
                ..Default::default()
            }],
        }))
    }
    async fn start_module(
        &self,
        request: Request<service::ModuleInfo>,
    ) -> Result<Response<service::Empty>, Status> {
        self.command("启动", request).await
    }
    async fn stop_module(
        &self,
        request: Request<service::ModuleInfo>,
    ) -> Result<Response<service::Empty>, Status> {
        self.command("停止", request).await
    }
    async fn upload_module(
        &self,
        _: Request<service::Empty>,
    ) -> Result<Response<service::Empty>, Status> {
        Err(Status::unimplemented("测试未使用此操作"))
    }
    async fn delete_module(
        &self,
        _: Request<service::ModuleInfo>,
    ) -> Result<Response<service::Empty>, Status> {
        Err(Status::unimplemented("测试未使用此操作"))
    }
    async fn save_module_start_config(
        &self,
        _: Request<service::ModuleInfos>,
    ) -> Result<Response<service::Empty>, Status> {
        Err(Status::unimplemented("测试未使用此操作"))
    }
    async fn get_platform_access_config(
        &self,
        _: Request<service::Empty>,
    ) -> Result<Response<service::PlatformAccessStatus>, Status> {
        Err(Status::unimplemented("测试未使用此操作"))
    }
    async fn set_platform_access_config(
        &self,
        _: Request<service::SetPlatformAccessConfigRequest>,
    ) -> Result<Response<service::PlatformAccessStatus>, Status> {
        Err(Status::unimplemented("测试未使用此操作"))
    }
}

struct Server(tokio::task::AbortHandle);
impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn manager(stall: bool) -> (ConnectionManager, Server) {
    let (connection, server, _) = recording_manager(stall).await;
    (connection, server)
}

async fn recording_manager(
    stall: bool,
) -> (ConnectionManager, Server, mpsc::UnboundedReceiver<ModuleCall>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let connection = ConnectionManager::new(listener.local_addr().unwrap().to_string());
    let (calls, received) = mpsc::unbounded_channel();
    let server = tokio::spawn(
        tonic::transport::Server::builder()
            .add_service(ModuleManageServer::new(Manager { stall, calls }))
            .serve_with_incoming(TcpListenerStream::new(listener)),
    );
    (connection, Server(server.abort_handle()), received)
}

fn module() -> ModuleInfo {
    ModuleInfo {
        module_name: "IEC104".into(),
        ..Default::default()
    }
}

// 非规范代次、同址强制重连、换址都不能借用当前设备的通道执行旧列表的命令。
#[tokio::test]
async fn stale_module_commands_never_reach_either_manager() {
    let (connection, _first, mut first) = recording_manager(false).await;
    let (other, _second, mut second) = recording_manager(false).await;
    let client = ModuleManagerClient::new(&connection);
    tokio::time::timeout(Duration::from_secs(3), async {
        for invalid in ["", "00", "+0", " 0", "0 ", "1"] {
            assert!(client.start_module(module(), Some(invalid)).await.is_err());
        }
        connection.clear_runtime_cache();
        assert!(client.stop_module(module(), Some("0")).await.is_err());
        let previous = connection.runtime_generation().to_string();
        connection.set_manager_addr(other.manager_addr());
        assert!(client.start_module(module(), Some(&previous)).await.is_err());
    })
    .await
    .expect("旧列表命令应立即拒绝");
    assert!(first.try_recv().is_err() && second.try_recv().is_err());
}

// 同一会话可提交启停，配置导入等旧入口未传代次时也可正常调用。
#[tokio::test]
async fn module_commands_accept_current_generation_and_legacy_calls() {
    let (connection, _server, mut calls) = recording_manager(false).await;
    let client = ModuleManagerClient::new(&connection);
    let send = async {
        client.start_module(module(), Some("0")).await.unwrap();
        client.stop_module(module(), Some("0")).await.unwrap();
        client.start_module(module(), None).await.unwrap();
    };
    let receive = async {
        for expected in ["启动", "停止", "启动"] {
            let (action, name, reply) = calls.recv().await.unwrap();
            assert_eq!((action, name.as_str()), (expected, "IEC104"));
            reply.send(()).unwrap();
        }
    };
    tokio::time::timeout(Duration::from_secs(3), async { tokio::join!(send, receive) })
        .await
        .expect("同一设备应收到启停请求");
    assert!(calls.try_recv().is_err());
}

// 原设备收到停止命令后才换址。迟到的成功回执不能归到新设备，也不能宣称从未发送。
#[tokio::test]
async fn module_reply_after_switch_is_not_current_or_replayed() {
    let (connection, _first, mut first) = recording_manager(false).await;
    let (other, _second, mut second) = recording_manager(false).await;
    let client = ModuleManagerClient::new(&connection);
    let switch = async {
        let (action, _, reply) = first.recv().await.unwrap();
        assert_eq!(action, "停止");
        connection.set_manager_addr(other.manager_addr());
        reply.send(()).unwrap();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(client.stop_module(module(), Some("0")), switch)
    })
    .await
    .expect("原设备应收到一次停止请求");
    let error = result.unwrap_err().to_string();
    assert!(error.contains("原设备") && !error.contains("未发送"));
    assert!(first.try_recv().is_err() && second.try_recv().is_err());
}

// 远程启停只发往原平台设备。会话失效时代次未变，也不能沿用旧隧道或回退到直连。
#[tokio::test]
async fn module_command_requires_an_active_original_remote() {
    let (connection, _local, mut local_calls) = recording_manager(false).await;
    let (device, _server, mut remote_calls) = recording_manager(false).await;
    let (remote, opens, _platform) =
        crate::remote_access::tests::remote_device(device.manager_addr(), 0).await;
    connection.select_remote(Some(remote.clone())).await;
    let token = connection.runtime_generation().to_string();
    let client = ModuleManagerClient::new(&connection);
    let receive = async {
        let (action, _, reply) = remote_calls.recv().await.unwrap();
        assert_eq!(action, "启动");
        reply.send(()).unwrap();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(client.start_module(module(), Some(&token)), receive)
    })
    .await
    .expect("应通过平台隧道启动远程模块");
    result.unwrap();
    remote.cancel();
    let error = client.stop_module(module(), Some(&token)).await.unwrap_err();
    assert!(error.to_string().contains("未发送"));
    assert_eq!(opens(), 1);
    assert!(local_calls.try_recv().is_err() && remote_calls.try_recv().is_err());
}

// 正常直连仍返回两类列表，并解析模块监听通配地址。
#[tokio::test]
async fn direct_module_lists_still_return_successfully() {
    let (connection, _server) = manager(false).await;
    let client = ModuleManagerClient::new(&connection);
    assert!(client.get_module_info().await.unwrap().is_empty());
    assert_eq!(client.get_running_module_info().await.unwrap().len(), 1);
    assert_eq!(
        connection.get_module_addr("IEC104").as_deref(),
        Some("127.0.0.1:17234")
    );
}

// 设备管理和告警共用的远程管理服务也必须走只读恢复，成功后才更新模块地址。
#[tokio::test]
async fn remote_module_lists_recover_on_the_same_device() {
    let (connection, _server) = manager(false).await;
    let (remote, opens, _platform) =
        crate::remote_access::tests::remote_device(connection.manager_addr(), 9).await;
    connection.select_remote(Some(remote)).await;
    let client = ModuleManagerClient::new(&connection);
    assert_eq!(client.get_running_module_info().await.unwrap().len(), 1);
    assert!(client.get_module_info().await.unwrap().is_empty());
    assert_eq!(opens(), 2);
    assert_eq!(connection.get_module_addr("IEC104").as_deref(), Some("127.0.0.1:17234"));
}

// 服务已经接受 gRPC，但不返回可用模块列表时，直连应在五秒预算后退出。
#[tokio::test]
async fn direct_available_list_has_bounded_rpc_wait() {
    let (connection, _server) = manager(true).await;
    let client = ModuleManagerClient::new(&connection);
    let error = tokio::time::timeout(Duration::from_secs(6), client.get_module_info())
        .await
        .expect("可用模块列表未在六秒内退出")
        .unwrap_err();
    assert!(error.to_string().contains("直连") && error.to_string().contains("超时"));
}

// 服务不返回运行模块列表时，同样应超时，且不能覆盖之前的地址缓存。
#[tokio::test]
async fn direct_running_list_has_bounded_rpc_wait() {
    let (connection, _server) = manager(true).await;
    connection.update_module_addr("old", "127.0.0.1:1");
    let client = ModuleManagerClient::new(&connection);
    let error = tokio::time::timeout(Duration::from_secs(6), client.get_running_module_info())
        .await
        .expect("运行模块列表未在六秒内退出")
        .unwrap_err();
    assert!(error.to_string().contains("直连") && error.to_string().contains("超时"));
    assert_eq!(
        connection.get_module_addr("old").as_deref(),
        Some("127.0.0.1:1")
    );
}

// TCP 接受连接后不应答 HTTP/2 时，建连与读取也受同一个总预算约束。
#[tokio::test]
async fn direct_silent_peer_has_bounded_total_wait() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let connection = ConnectionManager::new(listener.local_addr().unwrap().to_string());
    let peer = tokio::spawn(async move {
        let (_stream, _) = listener.accept().await.unwrap();
        std::future::pending::<()>().await;
    });
    let _peer = Server(peer.abort_handle());
    let client = ModuleManagerClient::new(&connection);
    let error = tokio::time::timeout(Duration::from_secs(6), client.get_module_info())
        .await
        .expect("静默连接未在六秒内退出")
        .unwrap_err();
    assert!(error.to_string().contains("直连") && error.to_string().contains("超时"));
}
