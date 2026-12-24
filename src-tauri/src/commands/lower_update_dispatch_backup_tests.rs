//! 复用模板读取、SSH 维护身份与 systemd 生命周期用例，补充恢复范围和冲突断言。
use super::*;

fn addresses() -> Addresses {
    [
        "10.1.1.1", "10.1.1.2", "10.1.1.3", "10.2.1.1", "10.2.1.2", "10.2.1.3",
    ]
    .map(|s| s.parse().unwrap())
}

#[test]
fn dispatch_bundle_requires_six_literal_ips_or_explicitly_missing() {
    let mut bundle = serde_json::json!({
        "version":1,"address_state":"ready","addresses":addresses(),"device_state":"error"
    });
    let decode = |value: &serde_json::Value| parse_bundle(&serde_json::to_vec(value).unwrap());
    assert_eq!(decode(&bundle).unwrap(), Some(addresses()));
    for input in [
        "",
        "1.2.3.256",
        "001.2.3.4",
        "1.2.3.4\n",
        "1.2.3.4'; exit 1",
    ] {
        let mut bad = bundle.clone();
        bad["addresses"][1] = serde_json::json!(input);
        assert!(decode(&bad).is_err());
    }
    bundle["address_state"] = serde_json::json!("missing");
    assert!(decode(&bundle).is_err());
    bundle["addresses"] = serde_json::json!([]);
    assert_eq!(decode(&bundle).unwrap(), None);
    for state in ["ready", "error", "unknown"] {
        bundle["address_state"] = serde_json::json!(state);
        assert!(decode(&bundle).is_err());
    }
}

#[test]
fn dispatch_first_install_drift_no_change_and_gateway_only_are_distinct() {
    let addresses = addresses();
    let current = Installed::Configured(addresses, "a".repeat(64));
    assert!(check_current(Some(addresses), &Installed::Missing).is_err());
    assert!(check_current(None, &current).is_err());
    assert!(check_current(None, &Installed::Missing).is_ok());
    assert_eq!(changes(&addresses, &current), Vec::<String>::new());
    assert!(!changes(&addresses, &Installed::Missing).is_empty());
    let mut updated = addresses;
    updated[5] = "10.2.1.4".parse().unwrap();
    assert!(check_current(Some(updated), &current).is_err());
    assert!(changes(&updated, &current)
        .iter()
        .any(|s| s.contains("对端网关")));
    assert!(current != Installed::Configured(addresses, "b".repeat(64)));
}

#[test]
fn dispatch_install_compares_approved_files_before_changing_the_service() {
    let path = "/tmp/mskdsp-vertical-security.fixture/mskdsp-vertical-security.sh";
    let script = render(&addresses()).unwrap();
    let before = Installed::Configured(addresses(), "a".repeat(64));
    let command = guarded_install(path, &script, &before).unwrap();
    let stop = command.find("systemctl stop").unwrap();
    let prefix = &command[..stop];
    assert!(prefix.contains(&"a".repeat(64)) && prefix.contains(&fingerprint(script.as_bytes())));
    assert!(prefix.contains("sha256sum"));
    let first = guarded_install(path, &script, &Installed::Missing).unwrap();
    assert!(first.contains("! -e") && first.contains("! -L"));
    assert!(guarded_install(
        path,
        &script,
        &Installed::Configured(addresses(), "bad".into())
    )
    .is_err());
    assert_eq!(
        REFRESH_COMMAND,
        "systemctl start mskdsp-vertical-backup.service"
    );
}
