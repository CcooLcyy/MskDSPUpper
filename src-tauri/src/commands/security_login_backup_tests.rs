//! 现有 operator/session/admin 用例覆盖单表冲突、上传回读、会话权限和导入协议。
//! 这里只检查恢复时新增的跨表、跨角色约束。
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

fn bundle(network: &str, tunnels: &str, certificates: &[(&str, &[u8])]) -> Bundle {
    Bundle {
        files: [
            network.as_bytes().to_vec(),
            vec![],
            tunnels.as_bytes().to_vec(),
            vec![],
        ],
        certificates: certificates
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_vec()))
            .collect(),
    }
}

fn names(target: &Bundle) -> Names {
    target.certificates.keys().map(|k| (k.clone(), 5)).collect()
}

const MANAGER: &str = "config,0,3,11.22.33.44,255.255.255.0,0,\n";
const TUNNEL: &str = "peer,7,0,10.0.0.1,10.0.0.2,main.cer,10.0.0.3,backup.pem,24,10240,\n";

#[test]
fn security_backup_accepts_single_public_certificate_without_reencoding_the_original() {
    // 只复用现有测试所用的公开信任证书，不加载任何身份或私钥。
    let der = super::super::builtin::IDENTITIES[0].trust[0];
    let pem = format!(
        "-----BEGIN CERTIFICATE-----\r\n{}\r\n-----END CERTIFICATE-----\r\n",
        STANDARD.encode(der)
    );
    for bytes in [der, pem.as_bytes()] {
        let value = serde_json::json!({
            "version": 1, "device_state": "ready",
            "tables": {"network":"","routes":"","tunnels":"","policies":""},
            "certificates":[{"name":"peer.cer","data":STANDARD.encode(bytes)}]
        });
        let bundle = parse_bundle(&serde_json::to_vec(&value).unwrap()).unwrap();
        assert_eq!(bundle.certificates["peer.cer"].as_slice(), bytes);
    }
    assert!(data::validate_certificate(pem.repeat(2).as_bytes()).is_err());
}

#[test]
fn security_backup_requires_ready_complete_files_but_accepts_empty_tables() {
    let mut encoded = serde_json::json!({
        "version": 1, "address_state": "absent", "device_state": "ready",
        "tables": {"network":"","routes":"","tunnels":"","policies":""},
        "certificates": []
    });
    let decode = |value: &serde_json::Value| parse_bundle(&serde_json::to_vec(value).unwrap());
    let target = decode(&encoded).unwrap();
    let result = build(decode(&encoded).unwrap(), &target, &Names::new(), true).unwrap();
    assert!(result.changes.is_empty() && result.imports.is_empty());
    assert!(result.tables.iter().all(Option::is_none));
    for (field, bad) in [
        ("device_state", serde_json::json!("unavailable")),
        ("version", serde_json::json!(2)),
        ("certificates", serde_json::json!(null)),
        (
            "tables",
            serde_json::json!({"network":"", "routes":"", "policies":""}),
        ),
    ] {
        let mut invalid = encoded.clone();
        invalid[field] = bad;
        assert!(decode(&invalid).is_err());
    }
    encoded["tables"]["network"] = serde_json::json!("%%%");
    assert!(decode(&encoded).is_err());
    encoded["tables"]["network"] = serde_json::json!("");
    for invalid in [
        "not a certificate",
        "-----BEGIN PRIVATE KEY-----",
        "-----BEGIN CERTIFICATE REQUEST-----",
    ] {
        encoded["certificates"] =
            serde_json::json!([{"name":"peer.cer", "data":STANDARD.encode(invalid)}]);
        assert!(decode(&encoded).is_err());
    }
}

#[test]
fn security_backup_same_content_reuses_gateway_only_and_maps_enabled_ends() {
    let source = bundle(
        "",
        TUNNEL,
        &[("main.cer", b"master"), ("backup.pem", b"standby")],
    );
    let target = bundle("", "", &[("master.cer", b"master"), ("main.cer", b"other")]);
    let mut catalog = names(&target);
    catalog.insert("backup.pem".into(), 4);
    let result = build(source, &target, &catalog, true).unwrap();
    assert_eq!(result.imports.len(), 1);
    let mapped = result.imports.keys().next().unwrap();
    assert!(!catalog.contains_key(mapped));
    assert!(admin::valid_upload_name(mapped));
    assert_eq!(result.imports[mapped].as_slice(), b"standby");
    let tunnel = &result.tables[2].as_ref().unwrap()[0];
    assert_eq!(tunnel["primary_certificate"], "master.cer");
    assert_eq!(&tunnel["backup_certificate"], mapped);
    assert!(result
        .changes
        .iter()
        .all(|line| !line.contains("master.cer") && !line.contains("10.0.0.2")));
}

#[test]
fn security_backup_conflict_creates_short_alias_preserves_backup_placeholder_and_deduplicates() {
    let single = TUNNEL.replace("10.0.0.3,backup.pem", "0.0.0.0,cert2.pem");
    let source = bundle("", &single, &[("main.cer", b"new"), ("other.cer", b"new")]);
    let target = bundle("", "", &[("main.cer", b"old")]);
    let result = build(source, &target, &names(&target), true).unwrap();
    assert_eq!(result.imports.len(), 1);
    let name = result.imports.keys().next().unwrap();
    assert_ne!(name, "main.cer");
    assert!(admin::valid_upload_name(name));
    let tunnel = &result.tables[2].as_ref().unwrap()[0];
    assert_eq!(&tunnel["primary_certificate"], name);
    assert_eq!(tunnel["backup_certificate"], "cert2.pem");
    assert_eq!(target.certificates["main.cer"].as_slice(), b"old");
}

#[test]
fn security_backup_rejects_missing_cert_and_dangling_policy_before_any_import() {
    let target = bundle("", "", &[]);
    let source = bundle("", TUNNEL, &[("main.cer", b"one")]);
    assert!(build(source, &target, &Names::new(), true).is_err());
    let plain = TUNNEL.replacen("peer,7,0,", "peer,7,2,", 1);
    let source = bundle("", &plain, &[]);
    assert!(build(source, &target, &Names::new(), true).is_ok());
    let mut source = bundle("", "", &[]);
    source.files[3] =
        b"1,7,2,10.1.0.1,10.1.0.2,10.2.0.1,10.2.0.2,2,1,0,65535,104,104,name,\n".to_vec();
    assert!(build(source, &target, &Names::new(), true).is_err());
}

#[test]
fn security_backup_retains_destination_management_port_and_rejects_conflicting_business_port() {
    let target = bundle(MANAGER, "", &[]);
    let own = MANAGER.replace("11.22.33.44", "10.0.0.8");
    let source = bundle(&own, "", &[]);
    assert!(build(source, &target, &Names::new(), true)
        .unwrap()
        .changes
        .is_empty());
    let source = bundle("business,1,0,10.0.0.4,255.255.255.0,0,\n", "", &[]);
    let result = build(source, &target, &Names::new(), true).unwrap();
    let rows = result.tables[0].as_ref().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["ip"], "11.22.33.44");
    let collision = bundle("conflict,1,1,11.22.33.44,255.255.255.0,0,\n", "", &[]);
    assert!(build(collision, &target, &Names::new(), true).is_err());
}

#[test]
fn security_backup_preview_distinguishes_reordering_from_same_count_replacement() {
    let first = "port1,1,0,10.1.0.1,255.255.255.0,0,\n";
    let second = "port2,2,1,10.1.0.2,255.255.255.0,0,\n";
    let target = bundle(&format!("{first}{second}"), "", &[]);
    let reordered = bundle(&format!("{second}{first}"), "", &[]);
    let replacement = bundle(
        &format!("{first}{}", second.replace("10.1.0.2", "10.1.0.3")),
        "",
        &[],
    );
    let reordered = build(reordered, &target, &Names::new(), true).unwrap();
    let replacement = build(replacement, &target, &Names::new(), true).unwrap();
    assert!(reordered.changes[0].contains("顺序"));
    assert!(replacement.changes[0].contains("移除 1 行，写入 1 行"));
    assert!(!replacement.changes[0].contains("10.1.0.3"));
}

#[test]
fn security_backup_catalog_rejects_ambiguous_basenames_and_checks_target_bytes() {
    let names = [
        admin::AdminCertificate {
            name: "cert_files/a.cer".into(),
            certificate_type: 5,
        },
        admin::AdminCertificate {
            name: "a.cer".into(),
            certificate_type: 4,
        },
    ];
    assert!(catalog_names(&names).is_err());
    let target = bundle(MANAGER, "", &[("b.cer", b"other"), ("a.cer", b"old")]);
    let mut actual = bundle(MANAGER, "", &[("a.cer", b"old"), ("b.cer", b"other")]);
    assert!(check_inventory(&target.certificates, &actual.certificates).is_ok());
    actual
        .certificates
        .insert("a.cer".into(), b"changed".to_vec());
    assert!(check_inventory(&target.certificates, &actual.certificates).is_err());
    assert!(check_table(0, &target.files[0], MANAGER.as_bytes()).is_ok());
    assert!(check_table(0, &target.files[0], MANAGER.trim().as_bytes()).is_err());
    assert!(check_table(2, &[], &[]).is_ok());
}

#[test]
fn security_backup_rejects_unverified_save_or_wrong_table() {
    assert!(check_save(0, "network", true).is_ok());
    assert!(check_save(0, "network", false).is_err());
    assert!(check_save(0, "routes", true).is_err());
}

#[test]
fn security_backup_maintenance_failure_keeps_original_message_for_both_roles() {
    for role in [1, 2] {
        for code in [
            "maintenance_busy", "maintenance_unavailable", "maintenance_rejected",
            "maintenance_invalid", "maintenance_expired",
        ] {
            let message = "无法确认纵密采集已让行，请稍后重试";
            assert_eq!(login_failure(role, code, message.into()), message);
        }
        let account_error = login_failure(role, "credentials_rejected", "认证已拒绝".into());
        assert!(account_error.contains("认证已拒绝"));
        assert!(account_error.contains("处理账号状态"));
    }
}

#[test]
fn security_backup_exclusive_scope_respects_inflight_login_and_releases_on_drop() {
    let manager = SecurityLoginManager::default();
    let lock = manager.authentication.try_lock().unwrap();
    assert!(Exclusive::acquire(&manager).is_err());
    drop(lock);
    {
        let _scope = Exclusive::acquire(&manager).unwrap();
        assert!(manager.authentication.try_lock().is_err());
        assert!(manager.management_probe.try_lock().is_err());
    }
    let (_cancel, pending) = manager.begin("fixture-login").unwrap();
    assert!(Exclusive::acquire(&manager).is_err());
    drop(pending);
    assert!(Exclusive::acquire(&manager).is_ok());
}
