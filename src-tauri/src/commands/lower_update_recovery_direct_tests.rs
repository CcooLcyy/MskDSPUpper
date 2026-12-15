use super::*;
use russh::keys::ssh_key::{private::Ed25519Keypair, PrivateKey};
use std::sync::atomic::{AtomicUsize, Ordering};

fn original() -> LowerUpdateRemoteTargetDto {
    LowerUpdateRemoteTargetDto {
        endpoint: "https://original.example".into(),
        device_id: "original-device".into(),
    }
}

fn verifier() -> (Arc<RemoteSshManager>, std::path::PathBuf) {
    static NEXT_ID: AtomicUsize = AtomicUsize::new(0);
    let path = std::env::temp_dir().join(format!(
        "upper-recovery-pin-{}-{}-{}.json",
        std::process::id(),
        NEXT_ID.fetch_add(1, Ordering::Relaxed),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    (Arc::new(RemoteSshManager::new(path.clone())), path)
}

// 恢复只替换通信地址，原用户和设备身份仍固定，且无需平台认证对象。
#[test]
fn recovery_direct_target_preserves_original_identity_without_platform() {
    let (verifier, _) = verifier();
    let target = recovery_direct_target(
        "megsky@remote:22",
        Some(&original()),
        &LowerUpdateSshAuthDto::Password {
            password: "example".into(),
        },
        "megsky@192.168.1.219:10022",
        verifier,
    )
    .unwrap();
    assert_eq!(target.user, "megsky");
    assert_eq!(target.host, "192.168.1.219");
    assert_eq!(target.port, 10022);
    assert!(target.remote.is_none());
    let trust = target.recovery_trust.unwrap();
    assert_eq!(trust.endpoint, original().endpoint);
    assert_eq!(trust.device_id, original().device_id);
}

// 无原身份、换用户、占位地址及非法地址不能成为恢复连接目标。
#[test]
fn recovery_direct_target_rejects_identity_or_address_changes() {
    let (verifier, _) = verifier();
    let auth = LowerUpdateSshAuthDto::Password {
        password: "example".into(),
    };
    for account in [
        "other@192.168.1.219:10022",
        "megsky@remote:22",
        "megsky@REMOTE:22",
        "megsky@:22",
        "megsky@192.168.1.219:0",
        "megsky@bad host:22",
        "megsky@192.168.1.219",
    ] {
        assert!(recovery_direct_target(
            "megsky@remote:22",
            Some(&original()),
            &auth,
            account,
            verifier.clone()
        )
        .is_err());
    }
    assert!(recovery_direct_target(
        "megsky@remote:22",
        None,
        &auth,
        "megsky@192.168.1.219:10022",
        verifier.clone()
    )
    .is_err());
    assert!(recovery_direct_target(
        "megsky@remote:22",
        Some(&original()),
        &LowerUpdateSshAuthDto::Certificate,
        "megsky@192.168.1.219:10022",
        verifier
    )
    .is_err());
}

// 普通安装包上传不能接受恢复通信地址，防止恢复能力扩大到新安装路径。
#[test]
fn ordinary_upload_rejects_recovery_direct_override() {
    let request = serde_json::json!({"upload_account":"megsky@remote:22","auth":{"method":"password","password":"example"},
        "sudo_password":"example","remote_target":original(),"install_dir":"/home/megsky", "package_name":"package",
        "package_path":"package", "package_size":1, "package_sha256":"a".repeat(64),
        "recovery_direct_account":"megsky@192.168.1.219:10022"});
    assert!(serde_json::from_value::<LowerUpdateUploadRequestDto>(request).is_err());
}

// 共享运行镜像请求保留兼容性，同时允许传递只在恢复时使用的地址。
#[test]
fn runtime_recovery_account_is_optional() {
    let value = serde_json::json!({"upload_account":"megsky@remote:22", "auth":{"method":"password","password":"example"},"sudo_password":"example"});
    let old: LowerUpdateRuntimeInfoRequestDto = serde_json::from_value(value.clone()).unwrap();
    assert!(old.recovery_direct_account.is_none());
    let request: LowerUpdateRuntimeInfoRequestDto = serde_json::from_value(serde_json::json!({
        "recovery_direct_account":"megsky@192.168.1.219:10022", "remote_target":original(),
        "upload_account":value["upload_account"],"auth":value["auth"],"sudo_password":value["sudo_password"]})).unwrap();
    assert_eq!(
        request.recovery_direct_account.as_deref(),
        Some("megsky@192.168.1.219:10022")
    );
}

struct AuthenticationCounter {
    count: Arc<AtomicUsize>,
    reply: Option<Result<russh::server::Auth, russh::Error>>,
}

impl russh::server::Handler for AuthenticationCounter {
    type Error = russh::Error;
    async fn auth_password(
        &mut self,
        _user: &str,
        _password: &str,
    ) -> Result<russh::server::Auth, Self::Error> {
        self.count.fetch_add(1, Ordering::SeqCst);
        self.reply.take().expect("单个会话不得重复提交密码")
    }
}

fn pin_original_key(path: &Path, key: &PrivateKey) -> Vec<u8> {
    let identity = format!(
        "{:x}",
        Sha256::digest(format!("{}\0{}", original().endpoint, original().device_id).as_bytes())
    );
    let fingerprint = key.public_key().fingerprint(russh::keys::ssh_key::HashAlg::Sha256);
    let pins = std::collections::HashMap::from([(identity, fingerprint.to_string())]);
    let bytes = serde_json::to_vec(&pins).unwrap();
    std::fs::write(path, &bytes).unwrap();
    bytes
}

async fn password_server(
    key: PrivateKey,
    reply: Result<russh::server::Auth, russh::Error>,
) -> (std::net::SocketAddr, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let handler = AuthenticationCounter { count: count.clone(), reply: Some(reply) };
    let config = Arc::new(russh::server::Config {
        keys: vec![key],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let server = tokio::spawn(async move {
        let socket = listener.accept().await.unwrap().0;
        if let Ok(session) = russh::server::run_stream(config, socket, handler).await {
            let _ = session.await;
        }
    });
    (address, count, server)
}

// 真实环回 SSH 握手证明：无原信任或错误指纹时绝不发送密码认证；匹配才放行。
#[tokio::test]
async fn direct_recovery_uses_original_pin_before_password_authentication() {
    for scenario in ["missing", "wrong", "trusted"] {
        let (verifier, path) = verifier();
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[67; 32]));
        let mut previous = None;
        if scenario != "missing" {
            let trusted = if scenario == "trusted" {
                key.clone()
            } else {
                PrivateKey::from(Ed25519Keypair::from_seed(&[68; 32]))
            };
            previous = Some(pin_original_key(&path, &trusted));
        }
        let (address, count, server) = password_server(key, Ok(russh::server::Auth::Accept)).await;
        let target = recovery_direct_target(
            "megsky@remote:22",
            Some(&original()),
            &LowerUpdateSshAuthDto::Password {
                password: "test-password".into(),
            },
            &format!("megsky@{address}"),
            verifier,
        )
        .unwrap();
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            connect_password_ssh(&target, "test-password"),
        )
        .await
        .unwrap();
        if scenario == "trusted" {
            let session = result.unwrap();
            assert_eq!(count.load(Ordering::SeqCst), 1);
            let _ = tokio::time::timeout(
                Duration::from_secs(1),
                session.disconnect(russh::Disconnect::ByApplication, "", "English"),
            )
            .await;
        } else {
            assert!(result.is_err());
            assert_eq!(count.load(Ordering::SeqCst), 0);
        }
        assert_eq!(
            std::fs::read(&path).ok(),
            previous,
            "验证不能创建或改变信任记录"
        );
        server.abort();
        let _ = std::fs::remove_file(path);
    }
}

// 用环回 SSH 服务区分回包前断开、普通拒绝及不再提供其他认证方式的拒绝。
// 使用已固定的主机指纹和预连接 socket，检查传给平台隧道守卫的永久拒绝原因。
#[tokio::test]
async fn password_auth_transport_loss_does_not_mask_an_explicit_denial() {
    use russh::server::Auth;
    let denied = "SSH 用户名或密码错误，或下位机未启用密码认证";
    let no_methods = Auth::Reject {
        proceed_with_methods: Some(russh::MethodSet::empty()),
        partial_success: false,
    };
    for (reply, interrupted) in [
        (Err(russh::Error::Disconnect), true),
        (Ok(Auth::reject()), false),
        (Ok(no_methods), false),
    ] {
        let (verifier, path) = verifier();
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[67; 32]));
        let previous = pin_original_key(&path, &key);
        let (address, count, server) = password_server(key, reply).await;
        let target = recovery_direct_target(
            "megsky@remote:22",
            Some(&original()),
            &LowerUpdateSshAuthDto::Password { password: "test-password".into() },
            &format!("megsky@{address}"),
            verifier,
        ).unwrap();
        let rejection = Arc::new(parking_lot::Mutex::new(None));
        let socket = tokio::net::TcpStream::connect(address).await.unwrap();
        let observer = ssh_observer(&target, &["test-password"]);
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            connect_password_ssh_with_socket(
                &target, "test-password", &observer, Some(socket), rejection.clone(),
            ),
        ).await.unwrap().err().expect("认证未完成时不能建立会话");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(std::fs::read(&path).unwrap(), previous);
        server.abort();
        let _ = std::fs::remove_file(path);
        assert!(!error.contains(remote_access::UPDATE_TUNNEL_INTERRUPTED));
        if interrupted {
            assert_eq!(error, "SSH 认证期间连接中断，未确认认证结果");
            assert!(rejection.lock().is_none(), "应交由平台隧道判断能否恢复");
        } else {
            assert_eq!(error, denied);
            assert_eq!(rejection.lock().as_deref(), Some(denied));
        }
    }
}
