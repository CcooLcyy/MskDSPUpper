use super::*;
use std::process::{Command, Stdio};

const ID: &str = "f727e860-5923-4a50-8e2a-c4e114530bbb";

fn unquote(value: &str) -> String {
    value
        .strip_prefix('\'')
        .unwrap()
        .strip_suffix('\'')
        .unwrap()
        .replace("'\\''", "'")
}

fn run_python(script: &str) -> std::process::Output {
    // 完整助手载荷通过标准输入传递，避免触及 Windows 命令行长度上限。
    let mut child = Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args(["-B", "-"])
        .env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("启动生成命令的 Python 隔离测试");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(script.as_bytes())
        .expect("传递隔离测试源码");
    child.wait_with_output().expect("读取 Python 隔离测试结果")
}

// 执行真正生成的内存命令，只替换外部系统观察，任何 mkdir 都使测试失败。
#[test]
fn query_generated_command_is_readonly_and_never_schedules() {
    let command = readonly_command("query", Some(ID)).unwrap();
    assert!(!command.contains("; exec python3"));
    assert!(!command.contains("LOWER_UPDATE_TASK_REJECTED:"));
    let mut source = unquote(command.strip_prefix("exec python3 -B -c ").unwrap());
    let setup = r#"from pathlib import Path
import tempfile
temporary=tempfile.TemporaryDirectory()
root=Path(temporary.name)/'missing-tasks'
manager=namespace['ReadOnlyTaskManager']
class Observer:
    def assert_idle(self): pass
    def schedule(self,*args): raise AssertionError('只读查询不能调度')
namespace['ReadOnlyTaskManager']=lambda:manager(root=root,backend=Observer(),secure=False)
namespace['os'].geteuid=lambda:0
def forbidden(*args,**kwargs): raise AssertionError('只读查询不能创建目录')
Path.mkdir=forbidden
"#;
    source = source.replace(
        "sys.exit(namespace['readonly_main']",
        &format!("{setup}\nsys.exit(namespace['readonly_main']"),
    );
    let script = format!("try:\n    exec({})\nexcept SystemExit as status:\n    assert status.code == 1\nassert not root.exists()\n", serde_json::to_string(&source).unwrap());
    let output = run_python(&script);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stderr).contains("LOWER_UPDATE_TASK_NOT_FOUND:"));
}

// 预检实际加载受信源码，目录检查缺失时也不得创建安装助手或任务根目录。
#[test]
fn preflight_generated_command_never_installs_helper() {
    let command = readonly_command("preflight", None).unwrap();
    let mut source = unquote(command.strip_prefix("exec python3 -B -c ").unwrap());
    let setup = r#"checked=[]
namespace['os'].geteuid=lambda:0
namespace['ensure_secure_existing']=lambda path:checked.append(str(path))
namespace['Backend'].environment_preflight=lambda self:None
namespace['scan_business_sources']=lambda:[]
def forbidden(*args,**kwargs): raise AssertionError('预检不能创建目录')
namespace['Path'].mkdir=forbidden
namespace['Backend'].schedule=forbidden
"#;
    source = source.replace(
        "sys.exit(namespace['readonly_main']",
        &format!("{setup}\nsys.exit(namespace['readonly_main']"),
    );
    let script = format!("try:\n    exec({})\nexcept SystemExit as status:\n    assert status.code == 0\nassert len(checked) == 2\n", serde_json::to_string(&source).unwrap());
    let output = run_python(&script);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("\"ok\": true"));
}

// 上传前运行真实生成的命令，业务目录聚合错误必须完整返回且不能写目录或调度任务。
#[test]
fn preflight_generated_command_reports_business_source_problems_without_writes() {
    let command = readonly_command("preflight", None).unwrap();
    let mut source = unquote(command.strip_prefix("exec python3 -B -c ").unwrap());
    let setup = r#"namespace['os'].geteuid=lambda:0
namespace['ensure_secure_existing']=lambda path:None
namespace['Backend'].environment_preflight=lambda self:None
namespace['scan_business_sources']=lambda:[
    '模块文件可写: /data/mskdsp/module/test.so',
    '配置符号链接: /data/mskdsp/conf/link']
def forbidden(*args,**kwargs): raise AssertionError('预检不能写入或调度任务')
namespace['Path'].mkdir=forbidden
namespace['os'].chmod=forbidden
namespace['Backend'].schedule=forbidden
"#;
    source = source.replace(
        "sys.exit(namespace['readonly_main']",
        &format!("{setup}\nsys.exit(namespace['readonly_main']"),
    );
    let script = format!(
        "try:\n    exec({})\nexcept SystemExit as status:\n    assert status.code == 1\nelse:\n    raise AssertionError('业务目录异常必须拒绝上传')\n",
        serde_json::to_string(&source).unwrap()
    );
    let output = run_python(&script);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let errors = String::from_utf8_lossy(&output.stderr);
    assert!(errors.contains("/data/mskdsp/module/test.so"), "{errors}");
    assert!(errors.contains("/data/mskdsp/conf/link"), "{errors}");
}

// 运行完整生成命令中的 Python 源码。只隔离系统依赖，保留助手的预检、目录复核和引导写入逻辑。
fn run_helper_permissions(scenario: &str) -> std::process::Output {
    let source = if scenario == "preflight" {
        let command = readonly_command("preflight", None).unwrap();
        unquote(command.strip_prefix("exec python3 -B -c ").unwrap())
    } else {
        let command = helper_command(&[
            "submit",
            "--operation-id",
            ID,
            "--package-path",
            "/home/megsky/mskdsp-0.5.0-ci-p250-b122418711840534324181612-j122418711840534324181632-cc034ff-linux-arm64",
            "--package-sha256",
            &"a".repeat(64),
            "--expected-image-id",
            &format!("sha256:{}", "b".repeat(64)),
        ])
        .unwrap();
        assert!(command.len() <= 60 * 1024, "完整提交命令超出传输上限");
        let (bootstrap, execute) = command
            .strip_prefix("set -e; python3 -c ")
            .unwrap()
            .split_once("; exec python3 ")
            .unwrap();
        assert!(!execute.contains("LOWER_UPDATE_TASK_REJECTED:"));
        unquote(bootstrap)
    };
    let fixture = r#"import hashlib, os, pathlib, stat, tempfile
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

ancestors = {'/usr', '/usr/local', '/usr/local/libexec'}
root = '/usr/local/libexec/mskdsp-update'
directories = {'/', *ancestors, '/var', '/var/lib', '/var/lib/mskdsp-update'}
if scenario == 'script':
    directories.add(root)
created, checks, acls = [], [], set()

def forbidden(*args, **kwargs):
    raise AssertionError('不应访问设备文件或调度任务')

class DevicePath(pathlib.PurePosixPath):
    def absolute(self):
        assert self.is_absolute()
        return self
    def lstat(self):
        path = str(self)
        if path not in directories:
            assert path == root
            raise FileNotFoundError(path)
        mode = 0o775 if path in ancestors or (scenario == 'root' and path == '/') else 0o755
        return SimpleNamespace(st_uid=0, st_gid=0, st_mode=stat.S_IFDIR | mode)
    def mkdir(self, mode=0o777, parents=False, exist_ok=False):
        assert scenario != 'preflight'
        if str(self) in directories:
            if not exist_ok:
                raise FileExistsError(str(self))
            return
        assert str(self) == root and mode == 0o700
        created.append(str(self))
        directories.add(str(self))

def acl(path, *, follow_symlinks):
    assert not follow_symlinks
    acls.add(str(path))
    return []

def verify_group():
    checks.append('group')
    if scenario == 'changed' and 'business' in checks:
        raise ValueError('模拟安装前 root 组已不可信')

def load_helper(code, namespace):
    # 在载入时替换，确保 Windows 上的模块级路径常量也按 POSIX 语义创建。
    with patch.object(pathlib, 'Path', DevicePath):
        exec(code, namespace)
    namespace['verify_root_group'] = verify_group
    namespace['Backend'].environment_preflight = lambda self: None
    namespace['Backend'].schedule = forbidden
    namespace['scan_business_sources'] = lambda: checks.append('business') or []
    os.geteuid = lambda: 0
    os.listxattr = acl
    os.mkdir = os.open = os.chmod = os.unlink = forbidden
    os.path.lexists = lambda path: scenario == 'script'
    os.lstat = script_info
    tempfile.mkstemp = create_file
    os.fdopen = lambda fd, mode: stream
    os.fsync = Mock()
    os.fchmod = chmod
    os.replace = publish

def script_info(path):
    assert scenario == 'script' and path == helper_path()
    checks.append('script')
    return SimpleNamespace(st_uid=0, st_gid=0, st_mode=stat.S_IFREG | 0o520)

def helper_path():
    return root + '/lower_update_task-' + hashlib.sha256(context['data']).hexdigest() + '.py'

temporary = root + '/.helper-tmp'
create_file = Mock(return_value=(42, temporary))
stream = MagicMock()
output = stream.__enter__.return_value
output.fileno.return_value = 42
chmod, publish = Mock(), Mock()
context = {'exec': load_helper, 'open': forbidden}
status = 0
try:
    exec(source, context)
except SystemExit as result:
    status = result.code

if scenario == 'install':
    assert status == 0 and created == [root], (status, checks, created)
    create_file.assert_called_once_with(prefix='.helper-', dir=root)
    output.write.assert_called_once_with(context['data'])
    chmod.assert_called_once_with(42, 0o500)
    publish.assert_called_once_with(temporary, helper_path())
else:
    assert status == (0 if scenario == 'preflight' else 1), (status, checks)
    assert not created
    create_file.assert_not_called()
    chmod.assert_not_called()
    publish.assert_not_called()
if scenario == 'root':
    assert 'group' not in checks
else:
    assert ancestors <= acls, acls
    assert checks[:2] == ['group', 'business'], checks
    if scenario != 'preflight':
        assert checks[2:] == (['group', 'script'] if scenario == 'script' else ['group']), checks
"#;
    let output = run_python(&format!(
        "scenario = {scenario:?}\nsource = {}\n{fixture}",
        serde_json::to_string(&source).unwrap()
    ));
    assert!(
        output.status.success(),
        "{scenario}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

// 三个受信系统祖先均为 0775 时，预检只读并明确报告例外，安装时重验后按摘要发布助手。
#[test]
fn trusted_system_ancestors_allow_readonly_preflight_and_helper_installation() {
    let output = run_helper_permissions("preflight");
    let response: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(response["ok"], true);
    assert_eq!(response["trusted_root_group"], true);
    run_helper_permissions("install");
}

// 根目录组写、安装前身份变化、助手脚本组写均须在首次写入前明确拒绝，不能执行持久助手。
#[test]
fn bootstrap_permission_rejection_is_explicit_and_before_directory_creation() {
    for (scenario, reason) in [
        ("root", "更新助手目录属主、类型或写权限不安全: /，权限 0775"),
        ("changed", "/usr"),
        ("script", "更新助手文件"),
    ] {
        let output = run_helper_permissions(scenario);
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains("LOWER_UPDATE_TASK_REJECTED:"), "{error}");
        assert!(error.contains(reason), "{error}");
    }
}

// 平台解析本身不返回时，也必须被整个查询的总时限约束。
#[tokio::test]
async fn query_deadline_includes_pending_target_resolution() {
    let observer = UpdateSshObserver::new(ID, "查询", "原设备", &["认证秘密", "提权秘密"]);
    let result: Result<(), String> =
        with_update_deadline(&observer, Duration::from_millis(5), async {
            observer.stage("目标解析");
            std::future::pending().await
        })
        .await;
    let error = result.unwrap_err();
    assert!(error.contains("目标解析"));
    assert!(error.contains("超时"));
    assert!(!error.contains("LOWER_UPDATE_TASK_REJECTED:"));
}

// 传输和超时错误必须标明当前阶段，同时清除返回信息和 WARN 日志中的秘密。
#[tokio::test]
async fn command_failure_reports_stage_and_redacts_secrets_in_warning() {
    #[derive(Clone)]
    struct Capture(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Capture {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let capture = Capture(bytes.clone());
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(move || capture.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    let observer = UpdateSshObserver::new(ID, "查询", "原设备", &["ssh-secret", "sudo-secret"]);
    let result: Result<(), String> =
        with_update_deadline(&observer, Duration::from_secs(1), async {
            observer.stage("SSH会话通道");
            Err("连接中断 ssh-secret sudo-secret".into())
        })
        .await;
    let error = result.unwrap_err();
    assert!(error.contains("SSH会话通道"));
    assert!(error.contains("[已隐藏]"));
    let timeout: Result<(), String> =
        with_update_deadline(&observer, Duration::from_millis(5), async {
            observer.stage("SSH响应接收");
            std::future::pending().await
        })
        .await;
    assert!(timeout.unwrap_err().contains("SSH响应接收"));
    let logs = String::from_utf8(bytes.lock().unwrap().clone()).unwrap();
    assert!(logs.contains("WARN"));
    assert!(logs.contains(ID));
    assert!(logs.contains("SSH会话通道"));
    assert!(logs.contains("SSH响应接收"));
    assert!(logs.contains("超时"));
    for secret in ["ssh-secret", "sudo-secret"] {
        assert!(!error.contains(secret));
        assert!(!logs.contains(secret));
    }
}

// 已拿到响应后的清理连接不能让一个已完成的查询继续等待。
#[tokio::test]
async fn completed_response_is_not_blocked_by_disconnect() {
    let observer = UpdateSshObserver::new(ID, "查询", "原设备", &[]);
    let result = complete_without_waiting_for_disconnect(
        42,
        std::future::pending::<Result<(), String>>(),
        &observer,
    );
    assert_eq!(result, 42);
}

// 密码横跨日志尾部裁剪边界时，必须先去密再裁剪，不能保留密码后缀。
#[test]
fn log_redaction_precedes_tail_truncation() {
    let secret = "cross-boundary-password";
    let observer = UpdateSshObserver::new(ID, "查询", "原设备", &[secret]);
    let log = format!("{secret}{}", "x".repeat(MAX_LOG_BYTES - secret.len() / 2));
    let response = serde_json::json!({"operation_id":ID,"phase":"verifying","message":secret,
        "expected_image_id":"sha256:abc", "log_tail":log})
    .to_string();
    let status = parse_status_observed(&response, ID, Some(&observer)).unwrap();
    assert!(!status.log_tail.contains(&secret[secret.len() / 2..]));
    assert_eq!(status.message, "[已隐藏]");
    assert!(status.log_tail.len() <= MAX_LOG_BYTES);
}

// 恢复地址只能传给恢复入口，普通提交不能悄悄接受此覆盖字段。
#[test]
fn ordinary_submission_rejects_recovery_direct_override() {
    let request = serde_json::json!({"upload_account":"megsky@remote:22","auth":{"method":"password","password":"example"},
        "sudo_password":"example","remote_target":{"endpoint":"https://original.example","device_id":"original-device"},
        "install_dir":"/home/megsky","package_name":"package","operation_id":ID,"package_sha256":"a".repeat(64),
        "expected_image_id":format!("sha256:{}", "b".repeat(64)),"recovery_direct_account":"megsky@192.168.1.219:10022"});
    assert!(serde_json::from_value::<SubmitLowerUpdateTaskRequest>(request).is_err());
}
