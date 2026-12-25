use super::*;

#[test]
fn only_the_unique_collector_hash_in_the_package_header_is_trusted() {
    let id = "a".repeat(64);
    let line = format!("# MSKDSP_COLLECTOR_V1={id}\n");
    let start = "#!/usr/bin/env bash\n";
    let marker = "__ARCHIVE_BELOW__\n";
    let good = format!("{start}echo test\n{line}# MSKDSP_DELTA_V1=31\n{marker}\0");
    assert_eq!(collector_digest(good.as_bytes()), Some(id.as_str()));
    let full = format!("{start}{}\n{line}{marker}", "b".repeat(65536));
    assert_eq!(collector_digest(full.as_bytes()), Some(id.as_str()));
    for invalid in [
        format!("{start}{marker}{line}"),
        format!("{start}{line}{line}{marker}"),
        format!("{start}{line}"),
        format!("{start}# MSKDSP_COLLECTOR_V1=bad\n{marker}"),
        format!("{start}# MSKDSP_COLLECTOR_V1={id};x\n{marker}"),
        format!("{start}{line}{}\n{marker}", "b".repeat(HEADER_LIMIT)),
    ] {
        assert!(collector_digest(invalid.as_bytes()).is_none());
    }
}

#[test]
fn command_contains_only_fixed_code_and_public_identifiers() {
    let hash = "b".repeat(64);
    let image = format!("sha256:{}", "a".repeat(64));
    let command = guarded_command(&hash, &image).unwrap();
    assert!(command.contains(&hash) && command.contains(&image));
    assert!(command.contains("/usr/bin/sudo -k -S"));
    assert!(command.contains("MSKDSP_SUDO_V1\n"));
    assert!(!command.contains("login_digest") && !command.contains("identity_pkcs12"));
    assert!(guarded_command(&hash, &format!("{image};true")).is_err());
    assert!(guarded_command(&format!("{hash}\n"), &image).is_err());
    assert!(guarded_command(&hash, "unknown").is_err());
}

fn synthetic() -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
    Ok(zeroize::Zeroizing::new(b"fixture-only\n".to_vec()))
}

#[tokio::test]
async fn credentials_only_follow_the_corresponding_prompt_on_the_original_channel() {
    for (prefix, sent) in [("", ""), ("MSKDSP_SUDO_V1\n", "local\n")] {
        let input = format!("{prefix}MSKDSP_COLLECTOR_READY_V1\nprepared\n");
        let mut output = Vec::new();
        assert!(exchange(input.as_bytes(), &mut output, "local", || true, synthetic).await.unwrap());
        assert_eq!(output, format!("{sent}fixture-only\n").into_bytes());
    }
    for (status, accepted) in [("existing\n", true), ("paused\n", false)] {
        let mut output = Vec::new();
        let result = exchange(status.as_bytes(), &mut output, "local", || true, || {
            panic!("已有或暂停时不得加载资料")
        }).await.unwrap();
        assert_eq!(result, accepted);
        assert!(output.is_empty());
    }
}

#[tokio::test]
async fn unexpected_output_and_repeated_sudo_prompt_cannot_receive_the_profile() {
    for response in [
        "MSKDSP_SUDO_V1\nMSKDSP_SUDO_V1\n", "unknown-private-text\n", "prepared\n",
        "MSKDSP_COLLECTOR_READY_V1", "MSKDSP_COLLECTOR_READY_V1-extra\n", &"x".repeat(1000),
    ] {
        let mut output = Vec::new();
        let error = exchange(response.as_bytes(), &mut output, "local", || true, || {
            panic!("提示不匹配时禁止加载资料")
        }).await.unwrap_err();
        assert!(!error.contains("private-text"));
        assert!(output.is_empty() || output == b"local\n");
    }
}

#[tokio::test]
async fn logout_or_missing_final_receipt_never_means_success() {
    let mut output = Vec::new();
    let reply = b"MSKDSP_COLLECTOR_READY_V1\n";
    assert!(exchange(&reply[..], &mut output, "local", || false, || {
        panic!("原登录失效后不得生成资料")
    }).await.is_err());
    assert!(output.is_empty());
    assert!(exchange(&reply[..], &mut output, "local", || true, synthetic).await.is_err());
    assert_eq!(output, b"fixture-only\n");
}

#[test]
fn ssh_replies_require_complete_lines_a_clean_end_and_a_zero_exit_code() {
    let mut dialogue = Dialogue::default();
    for piece in [b"exis".as_slice(), b"ting\n".as_slice()] {
        assert!(dialogue.receive(piece, "local", || true, synthetic).unwrap().is_none());
    }
    assert!(dialogue.finish(None).is_err());
    assert!(dialogue.finish(Some(1)).is_err());
    assert!(dialogue.finish(Some(0)).unwrap());
    assert!(dialogue.receive(b"tail", "local", || true, synthetic).is_err());
    assert!(Dialogue::default().finish(Some(0)).is_err());
}

#[tokio::test]
async fn trailing_output_cannot_be_reported_as_success() {
    let mut output = Vec::new();
    for input in ["existing\nerror\n", "paused\nerror", "MSKDSP_COLLECTOR_READY_V1\nprepared\ntail"] {
        assert!(exchange(input.as_bytes(), &mut output, "local", || true, synthetic).await.is_err());
    }
}

// 复用真实守卫的交互部分。无需 sudo、Docker、真实程序或配套身份。
#[test]
fn guard_forwards_a_complete_line_only_to_a_ready_collector() {
    let harness = r#"
import io
class Child:
    def __init__(self, reply):
        self.stdout = io.BytesIO(reply)
        self.received = []
    def communicate(self, data=None, timeout=None):
        self.received.append(data)
        self.returncode = 0
        return (b'prepared\n' if data else b'', None)
    def wait(self, timeout=None):
        return 0
for state in [b'existing\n', b'paused\n', b'bad\n', b'', READY]:
    for data in [b'fixture\n', b'truncated', b'', b'x' * (LIMIT + 1) + b'\n']:
        child = Child(state)
        sink = io.BytesIO()
        try:
            transfer(child, io.BytesIO(data), sink)
        except ValueError:
            assert state not in [b'existing\n', b'paused\n']
            assert state != READY or data != b'fixture\n'
        if state == READY and data == b'fixture\n':
            assert child.received == [b'fixture']
            assert sink.getvalue() == READY + b'prepared\n'
        else:
            assert not any(child.received)
            if state in [b'existing\n', b'paused\n']:
                assert sink.getvalue() == state
"#;
    let script = format!("{GUARD}\n{harness}");
    let result = std::process::Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args(["-I", "-B", "-c", &format!("__name__='fixture'\n{script}")])
        .output()
        .expect("执行隔离交互测试");
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
}
