use super::*;

const ID: &str = "fixture-a";
const DATA: &[u8] = b"{\"device_id\":\"fixture-a\",\"synthetic\":1}\n";
const HANDSHAKE: &[u8] = b"MSKDSP_VERIFIED_READY_V1\nfixture-a\n";
const DIRECT_HANDSHAKE: &[u8] = b"MSKDSP_DIRECT_READY_V1\nfixture-a\n";
const DIRECT_DATA: &[u8] = b"{\"device_id\":\"fixture-a\",\"registration_revision\":7,\"generation\":1,\"administrator\":{},\"operator\":null}\n";

#[test]
fn a_single_bounded_record_must_match_the_selected_device_before_opening_ssh() {
    assert!(Delivery::Platform.valid_record(ID, DATA));
    assert!(!Delivery::Platform.valid_record("fixture-b", DATA));
    for record in [
        b"".as_slice(),
        b"\n",
        b"{}\n",
        b"{\"device_id\":\"fixture-a\"}",
        b"{\"device_id\":\"fixture-a\"}\r\n",
        b"{\"device_id\":\"fixture-a\"}\n{}\n",
        b"{\"device_id\":\"fixture-a\",\"device_id\":\"fixture-a\"}\n",
        b"{\"device_id\":\"fixture-a\"}\nextra",
        b"[\"fixture-a\"]\n",
    ] {
        assert!(!Delivery::Platform.valid_record(ID, record));
        assert!(!Delivery::Direct.valid_record(ID, record));
    }
    let oversized = format!(
        "{{\"device_id\":\"fixture-a\",\"x\":\"{}\"}}\n",
        "x".repeat(4096)
    );
    assert!(!Delivery::Platform.valid_record(ID, oversized.as_bytes()));
    for invalid in ["", "fixture-a\n", "name/path", &"x".repeat(129)] {
        let record = format!("{}\n", serde_json::json!({"device_id": invalid}));
        assert!(!Delivery::Platform.valid_record(invalid, record.as_bytes()));
    }
}

#[test]
fn direct_delivery_cannot_choose_a_remote_tunnel_or_use_a_platform_record() {
    assert!(Delivery::Direct.accepts_target(ID, None));
    assert!(!Delivery::Direct.accepts_target(ID, Some(ID)));
    assert!(!Delivery::Direct.accepts_target(ID, Some("fixture-b")));
    assert!(Delivery::Platform.accepts_target(ID, None));
    assert!(Delivery::Platform.accepts_target(ID, Some(ID)));
    assert!(!Delivery::Platform.accepts_target(ID, Some("fixture-b")));
    assert!(Delivery::Direct.valid_record(ID, DIRECT_DATA));
    assert!(!Delivery::Direct.valid_record("fixture-b", DIRECT_DATA));
    assert!(!Delivery::Direct.valid_record(ID, DATA));
    assert!(!Delivery::Platform.valid_record(ID, DIRECT_DATA));
    for record in [
        b"{\"device_id\":\"fixture-a\",\"registration_revision\":0}\n".as_slice(),
        b"{\"device_id\":\"fixture-a\",\"registration_revision\":7,\"registration_revision\":8}\n",
        b"{\"device_id\":\"fixture-a\",\"registration_revision\":true}\n",
        b"{\"device_id\":\"fixture-a\",\"registration_revision\":7}\nextra",
    ] {
        assert!(!Delivery::Direct.valid_record(ID, record));
    }
}

#[test]
fn direct_profile_is_matched_against_the_current_manager_host_and_never_trusts_a_new_key() {
    let target = direct_target("field.test:17000", "fixture@FIELD.test:10022").unwrap();
    assert!(target.strict_known_host);
    assert!(target.remote.is_none() && target.recovery_trust.is_none());
    assert_eq!(target.port, 10022);
    for address in [
        "fixture@remote:22",
        "fixture@other.test:10022",
        "fixture@field.test:0",
    ] {
        assert!(direct_target("field.test:17000", address).is_err());
    }
    assert!(direct_target("remote:17000", "fixture@remote:22").is_err());
    assert!(direct_target("bad;host:17000", "fixture@bad;host:22").is_err());
}

#[test]
fn remote_delivery_requires_both_current_maintenance_permissions_and_the_named_device() {
    let device = remote_access::RemoteDevice {
        device_id: ID.into(),
        device_sn: String::new(),
        display_name: String::new(),
        online: true,
        via_relay: false,
        allow_grpc: true,
        allow_ssh: true,
        services: vec!["ssh".into(), "vertical-security".into()],
        agent_version: String::new(),
    };
    assert!(authorized(vec![device.clone()], ID));
    assert!(!authorized(vec![device.clone()], "fixture-b"));
    for denied in [
        remote_access::RemoteDevice {
            online: false,
            ..device.clone()
        },
        remote_access::RemoteDevice {
            allow_ssh: false,
            ..device.clone()
        },
        remote_access::RemoteDevice {
            services: vec!["ssh".into()],
            ..device.clone()
        },
        remote_access::RemoteDevice {
            services: vec!["vertical-security".into()],
            ..device
        },
    ] {
        assert!(!authorized(vec![denied], ID));
    }
}

#[test]
fn only_the_exact_two_line_handshake_authorizes_one_record_and_final_exit_must_be_clean() {
    for (delivery, handshake, extra, final_result) in [
        (Delivery::Platform, HANDSHAKE, "disabled", "applied"),
        (Delivery::Direct, DIRECT_HANDSHAKE, "stored", "stored"),
    ] {
        let fragmented = format!("{final_result}\n");
        for split in 1..handshake.len() {
            let mut dialogue = Dialogue::new(ID, delivery);
            assert_eq!(dialogue.receive(&handshake[..split]), Ok(None));
            assert_eq!(
                dialogue.receive(&handshake[split..]),
                Ok(Some(Reply::Record))
            );
            assert!(dialogue.finish(Some(0)).is_err());
            assert_eq!(dialogue.receive(&fragmented.as_bytes()[..3]), Ok(None));
            assert_eq!(dialogue.receive(&fragmented.as_bytes()[3..]), Ok(None));
            assert!(dialogue.finish(None).is_err());
            assert!(dialogue.finish(Some(1)).is_err());
            assert_eq!(dialogue.finish(Some(0)), Ok(final_result));
            assert!(dialogue.receive(b"tail").is_err());
        }
        for status in ["applied", "pending", "paused", "stale", extra] {
            let line = format!("{status}\n");
            let mut dialogue = Dialogue::new(ID, delivery);
            assert_eq!(dialogue.receive(handshake), Ok(Some(Reply::Record)));
            assert_eq!(dialogue.receive(line.as_bytes()), Ok(None));
            assert_eq!(dialogue.finish(Some(0)), Ok(status));
            let result = Dialogue::new(ID, delivery).receive(line.as_bytes());
            assert_eq!(result.is_ok(), matches!(status, "pending" | "paused"));
        }
    }
}

#[test]
fn duplicate_or_malformed_prompts_never_authorize_sending_a_record() {
    for invalid in [
        b"MSKDSP_VERIFIED_READY_V1\nfixture-b\n".as_slice(),
        b"MSKDSP_VERIFIED_READY_V1\nfixture-a\r\n",
        b"MSKDSP_VERIFIED_READY_V1\nfixture-a\npending\n",
        b"MSKDSP_COLLECTOR_READY_V1\n",
        b"pending\nextra",
        b"unrecognized\n",
        &[b'x'; 512],
    ] {
        assert!(Dialogue::new(ID, Delivery::Platform)
            .receive(invalid)
            .is_err());
    }
    let mut dialogue = Dialogue::new(ID, Delivery::Platform);
    assert_eq!(dialogue.receive(SUDO.as_bytes()), Ok(Some(Reply::Sudo)));
    assert!(dialogue.receive(SUDO.as_bytes()).is_err());
    let mut dialogue = Dialogue::new(ID, Delivery::Platform);
    assert_eq!(dialogue.receive(HANDSHAKE), Ok(Some(Reply::Record)));
    assert!(dialogue.receive(HANDSHAKE).is_err());
    assert!(dialogue.receive(SUDO.as_bytes()).is_err());
}

#[test]
fn direct_handshake_and_receipts_are_separate_from_the_platform_protocol() {
    let mut direct = Dialogue::new(ID, Delivery::Direct);
    assert_eq!(direct.receive(DIRECT_HANDSHAKE), Ok(Some(Reply::Record)));
    assert!(direct.receive(b"disabled\n").is_err());
    let mut direct = Dialogue::new(ID, Delivery::Direct);
    assert_eq!(direct.receive(DIRECT_HANDSHAKE), Ok(Some(Reply::Record)));
    assert!(direct.receive(b"unsupported\n").is_err());
    let mut cloud = Dialogue::new(ID, Delivery::Platform);
    assert_eq!(cloud.receive(HANDSHAKE), Ok(Some(Reply::Record)));
    assert!(cloud.receive(b"stored\n").is_err());
}

#[tokio::test]
async fn stream_closes_stdin_after_one_record_and_waits_for_the_receipt() {
    for (delivery, handshake, expected, status) in [
        (Delivery::Platform, HANDSHAKE, DATA, Some("applied")),
        (
            Delivery::Direct,
            DIRECT_HANDSHAKE,
            DIRECT_DATA,
            Some("stored"),
        ),
        (Delivery::Direct, DIRECT_HANDSHAKE, DIRECT_DATA, None),
    ] {
        let (client, mut peer) = tokio::io::duplex(256);
        let (reader, writer) = tokio::io::split(client);
        let current = std::cell::Cell::new(true);
        let server = async {
            peer.write_all(SUDO.as_bytes()).await.unwrap();
            let mut sudo = [0; 6];
            peer.read_exact(&mut sudo).await.unwrap();
            assert_eq!(&sudo, b"local\n");
            // None 模拟 sudo 已完成，但发送纵密资料前模块运维切换了目标。
            current.set(status.is_some());
            peer.write_all(handshake).await.unwrap();
            let mut data = Vec::new();
            peer.read_to_end(&mut data).await.unwrap();
            if let Some(status) = status {
                assert_eq!(data, expected);
                peer.write_all(format!("{status}\n").as_bytes())
                    .await
                    .unwrap();
                peer.shutdown().await.unwrap();
            } else {
                assert!(data.is_empty());
            }
        };
        let client = exchange(reader, writer, ID, b"local\n", expected, delivery, || {
            current.get()
        });
        let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(client, server)
        })
        .await
        .unwrap();
        assert_eq!(result, status.ok_or(()));
    }
}

#[tokio::test]
async fn no_body_on_early_pause_wrong_device_or_connection_invalidation() {
    for (input, active, expected) in [
        (b"pending\n".as_slice(), true, Ok("pending")),
        (b"paused\n", true, Ok("paused")),
        (b"MSKDSP_VERIFIED_READY_V1\nfixture-b\n", true, Err(())),
        (HANDSHAKE, false, Err(())),
        (SUDO.as_bytes(), false, Err(())),
        (b"MSKDSP_VERIFIED_READY_V1\n", true, Err(())),
        (b"stale\n", true, Err(())),
        (DIRECT_HANDSHAKE, true, Err(())),
        (b"unsupported\n", true, Err(())),
    ] {
        let mut written = Vec::new();
        assert_eq!(
            exchange(
                input,
                &mut written,
                ID,
                b"local\n",
                DATA,
                Delivery::Platform,
                || active
            )
            .await,
            expected
        );
        assert!(written.is_empty());
    }
}

#[tokio::test]
async fn direct_transfer_writes_nothing_before_matching_target_and_valid_session() {
    for (opening, active, expected) in [
        (b"pending\n".as_slice(), true, Ok("pending")),
        (b"paused\n", true, Ok("paused")),
        (b"unsupported\n", true, Ok("unsupported")),
        (HANDSHAKE, true, Err(())),
        (b"MSKDSP_DIRECT_READY_V1\nfixture-b\n", true, Err(())),
        (b"MSKDSP_DIRECT_READY_V1\nfixture-a\r\n", true, Err(())),
        (
            b"MSKDSP_DIRECT_READY_V1\nfixture-a\nstored\n",
            true,
            Err(()),
        ),
        (b"stored\n", true, Err(())),
        (DIRECT_HANDSHAKE, false, Err(())),
        (SUDO.as_bytes(), false, Err(())),
    ] {
        let mut written = Vec::new();
        assert_eq!(
            exchange(
                opening,
                &mut written,
                ID,
                b"local\n",
                DIRECT_DATA,
                Delivery::Direct,
                || active
            )
            .await,
            expected
        );
        assert!(written.is_empty());
    }
}

// 只运行嵌入守卫的纯判断和模拟子进程，不访问主机目录、SSH 或真实采集程序。
#[test]
fn fixed_guard_checks_program_ownership_and_only_passes_input_to_a_ready_pipe() {
    for delivery in [Delivery::Direct, Delivery::Platform] {
        exercise_guard(delivery);
    }
}

fn exercise_guard(delivery: Delivery) {
    let command = guarded_command(delivery).unwrap();
    assert!(command.contains("/usr/bin/sudo -k -S"));
    assert!(command.contains("/usr/bin/python3 -I -B"));
    assert!(command.contains("/usr/local/libexec/mskdsp-vertical-backup.pyz"));
    assert_eq!(
        command.contains("sync-verified"),
        delivery == Delivery::Platform
    );
    assert_eq!(
        command.contains("MSKDSP_VERIFIED_READY_V1"),
        delivery == Delivery::Platform
    );
    assert_eq!(
        command.contains("sync-direct"),
        delivery == Delivery::Direct
    );
    assert_eq!(
        command.contains("MSKDSP_DIRECT_READY_V1"),
        delivery == Delivery::Direct
    );
    assert!(!command.contains(ID));
    assert!(command.len() < 28 * 1024);
    let fixture = r#"
from types import SimpleNamespace
import io, zipfile

if DIRECT:
    for entry, expected in ((b"cmd='sync-direct'", True), (b"cmd='sync-verified'", False)):
        program = io.BytesIO()
        with zipfile.ZipFile(program, 'w') as archive:
            archive.writestr('__main__.py', entry)
            archive.writestr('unrelated.py', 'sync-direct')
        assert supports_direct(program) is expected

def info(**updates):
    return SimpleNamespace(**dict(dict(st_uid=0, st_nlink=1, st_size=100, st_mode=stat.S_IFREG | 0o644), **updates))
assert trusted_program(info())
for bad in (info(st_uid=10), info(st_nlink=2), info(st_mode=stat.S_IFLNK),
            info(st_mode=stat.S_IFREG | 0o664), info(st_size=0), info(st_size=1048577)):
    assert not trusted_program(bad)

class Child:
    def __init__(self, opening, result):
        self.stdout = io.BytesIO(opening)
        self.sent = []
        self.returncode = 0
        self.result = result
    def wait(self, timeout=None):
        return self.returncode
    def communicate(self, data, timeout=None):
        self.sent.append(data)
        return self.result, None

other = b'MSKDSP_VERIFIED_READY_V1\n' if DIRECT else b'MSKDSP_DIRECT_READY_V1\n'
for opening in (b'pending\n', b'paused\n', b'stale\n', READY, READY + b'bad id\n',
                READY + b'fixture-a\n', other + b'fixture-a\n', b'unsupported\n'):
    child = Child(opening, b'applied\n')
    sink = io.BytesIO()
    try:
        transfer(child, io.BytesIO(b'{}\n'), sink)
    except ValueError:
        assert opening not in (b'pending\n', b'paused\n', READY + b'fixture-a\n')
    if opening == READY + b'fixture-a\n':
        assert child.sent == [b'{}\n'] and sink.getvalue() == opening + b'applied\n'
    else:
        assert not child.sent
        assert sink.getvalue() == (opening if opening in (b'pending\n', b'paused\n') else b'')

for reply in (b'stored\n', b'disabled\n', b'unsupported\n', b'applied\nextra'):
    opening = READY + b'fixture-a\n'
    child = Child(opening, reply)
    sink = io.BytesIO()
    accepted = (reply == (b'stored\n' if DIRECT else b'disabled\n'))
    try:
        transfer(child, io.BytesIO(b'{}\n'), sink)
        assert accepted
    except ValueError:
        assert not accepted
    assert sink.getvalue() == opening + (reply if accepted else b'')
"#;
    let script = format!(
        "__name__='fixture'\n{}\n{fixture}",
        guard_source(delivery).unwrap()
    );
    let result = std::process::Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args(["-I", "-B", "-c", &script])
        .output()
        .expect("执行隔离的同步守卫测试");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}
