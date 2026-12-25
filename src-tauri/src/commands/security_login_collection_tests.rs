use super::*;

// 只使用合成资料，验证与宿主机版本 2 契约及角色顺序一致。
#[test]
fn wire_profile_contains_only_role_proofs_and_the_designated_tls_bundle() {
    let data = encode(("reader", "manager"), "fixture-only", b"identity", b"trust", "unlock").unwrap();
    assert!(data.ends_with(b"\n"));
    assert_eq!(data.iter().filter(|c| **c == b'\n').count(), 1);
    let text = std::str::from_utf8(&data).unwrap();
    assert!(!text.contains("fixture-only"));
    assert!(!text.contains("password"));
    let value: serde_json::Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(value.as_object().unwrap().len(), 4);
    assert_eq!(value["version"], 2);
    for (role, name) in [("operator", "reader"), ("administrator", "manager")] {
        let account = &value[role];
        assert_eq!(account.as_object().unwrap().len(), 2);
        assert_eq!(account["username"], name);
        let proof = protocol::password_digest(name, "fixture-only");
        assert_eq!(account["login_digest"], proof.as_str());
    }
    let tls = &value["tls"];
    assert_eq!(tls.as_object().unwrap().len(), 4);
    assert_eq!(tls["server_name"], "NARI");
    assert_eq!(tls["unlock"], "unlock");
    assert_eq!(tls["identity_pkcs12"], STANDARD.encode(b"identity"));
    assert_eq!(tls["trust_der"], serde_json::json!([STANDARD.encode(b"trust")]));
}

#[test]
fn missing_or_oversized_material_never_produces_a_partial_profile() {
    assert!(encode(("same", "same"), "fixture", b"id", b"ca", "key").is_err());
    assert!(encode(("read", "admin"), "fixture", b"", b"ca", "key").is_err());
    assert!(encode(("read", "admin"), "fixture", b"id", b"", "key").is_err());
    assert!(encode(("read", "admin"), "fixture", &vec![1; MAX_INPUT], b"ca", "key").is_err());
}
