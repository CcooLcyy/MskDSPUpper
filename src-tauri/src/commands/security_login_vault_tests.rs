use super::platform::{decode, wire::CredentialState};
use super::*;

fn record(role: u8) -> CredentialState {
    let (username, _) = automatic_account(role).unwrap();
    CredentialState {
        device_id: "device-A".into(),
        role: role.into(),
        binding_generation: 2,
        revision: if role == 1 { 5 } else { 7 },
        username: username.into(),
        auth_value: "B".repeat(64),
        administrator_revision: 5,
        operator_revision: 7,
        verified_at_ms: 100,
    }
}

#[test]
fn manual_input_has_no_account_or_storage_override() {
    let base = serde_json::json!({
        "request_id":"fixture-1234","mode":"direct","connection_revision":6,"role":2,
        "password":"only-for-this-test"
    });
    assert!(serde_json::from_value::<super::super::ManualLoginRequest>(base.clone()).is_ok());
    for key in [
        "username",
        "auth_value",
        "confirmed_at_ms",
        "save",
        "target_ip",
    ] {
        let mut forged = base.clone();
        forged[key] = "unexpected".into();
        assert!(serde_json::from_value::<super::super::ManualLoginRequest>(forged).is_err());
    }
    for purpose in [
        LoginPurpose::Restore,
        LoginPurpose::Legacy,
        LoginPurpose::Restart,
    ] {
        assert!(!purpose.remember());
    }
}

#[test]
fn saved_login_reuses_the_wire_value_without_a_second_hash() {
    for role in [1, 2] {
        let (name, _) = automatic_account(role).unwrap();
        let input = "only-for-this-test";
        let proof = super::super::protocol::password_digest(name, input);
        let original = super::super::encode_login(name, input, role).unwrap();
        let saved = super::super::encode_proof(name, &proof, role).unwrap();
        assert!(original.as_slice() == saved.as_slice());
    }
    for bad in [
        "a".repeat(64),
        "1".repeat(63),
        "G".repeat(64),
        String::new(),
    ] {
        assert!(!valid_proof(&bad));
    }
}

#[test]
fn response_is_bound_to_both_role_and_device_and_never_echoes_proofs() {
    let good = decode(record(1), "device-A", 1).unwrap();
    assert_eq!(
        good.version(),
        Version {
            generation: 2,
            revision: 5
        }
    );
    assert_eq!(good.revision_token(), "5.7");
    let encoded = serde_json::to_string(&Status::current("device-A", &good)).unwrap();
    assert!(!encoded.contains(&"B".repeat(64)));
    assert!(!encoded.contains("username"));
    assert!(decode(record(1), "device-B", 1).is_err());
    assert!(decode(record(1), "device-A", 2).is_err());
    for key in 0..6 {
        let mut wrong = record(1);
        match key {
            0 => wrong.binding_generation = 0,
            1 => wrong.username = automatic_account(2).unwrap().0.into(),
            2 => wrong.revision += 1,
            3 => wrong.verified_at_ms = 0,
            4 => wrong.auth_value.clear(),
            _ => wrong.auth_value = "b".repeat(64),
        }
        assert!(decode(wrong, "device-A", 1).is_err());
    }
}

#[test]
fn missing_and_explicitly_rejected_are_different_for_one_click() {
    let mut blank = record(1);
    blank.username.clear();
    blank.auth_value.clear();
    blank.verified_at_ms = 0;
    let rejected = decode(blank.clone(), "device-A", 1).unwrap();
    assert_eq!(Status::current("device-A", &rejected).state, "rejected");
    blank.administrator_revision = 0;
    blank.revision = 0;
    let fresh = decode(blank, "device-A", 1).unwrap();
    assert_eq!(Status::current("device-A", &fresh).state, "missing");
    assert!(fresh.accepts_reset("2", "0.7"));
    assert!(!fresh.accepts_reset("1", "0.7"));
    assert!(!fresh.accepts_reset("2", "0.6"));
}

#[test]
fn only_an_empty_replacement_can_be_acknowledged_as_disabled() {
    let mut state = decode(record(1), "device-A", 1).unwrap();
    assert!(!state.empty_replacement());
    state.proof = None;
    state.revisions[0] = 0;
    assert!(!state.empty_replacement());
    state.revisions[1] = 0;
    assert!(state.empty_replacement());
    state.generation = 1;
    assert!(!state.empty_replacement());
}

#[test]
fn ssh_payload_requires_one_consistent_pair_and_no_user_input() {
    let admin = decode(record(1), "device-A", 1).unwrap();
    let operator = decode(record(2), "device-A", 2).unwrap();
    let bytes = collection_input("device-A", &admin, &operator).unwrap();
    assert_eq!(bytes.iter().filter(|&&c| c == b'\n').count(), 1);
    assert!(bytes.ends_with(b"\n"));
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(json["device_id"], "device-A");
    assert_eq!(json["generation"], 2);
    assert_eq!(json["operator"]["revision"], 7);
    assert_eq!(json["administrator"]["verified_at_ms"], 100);
    assert!(json["operator"]["login_digest"]
        .as_str()
        .is_some_and(valid_proof));
    assert!(json.get("password").is_none());
    assert!(collection_input("device-A", &operator, &admin).is_err());
    let mut different = record(2);
    different.binding_generation += 1;
    let new = decode(different, "device-A", 2).unwrap();
    assert!(collection_input("device-A", &admin, &new).is_err());
    let mut changed = record(2);
    changed.administrator_revision += 1;
    let new = decode(changed, "device-A", 2).unwrap();
    assert!(collection_input("device-A", &admin, &new).is_err());
}

#[test]
fn pending_slots_are_isolated_by_origin_owner_device_and_role() {
    let a = owner_id("https://example.org", "same");
    assert_ne!(a, owner_id("https://other.example.org", "same"));
    assert_ne!(a, owner_id("https://example.org", "other"));
    assert_ne!(slot_id(&a, "A", 1), slot_id(&a, "A", 2));
    assert_ne!(slot_id(&a, "A", 1), slot_id(&a, "B", 1));
    assert_eq!(
        owner_id("http://60.208.15.90:50000", "same"),
        owner_id("https://60.208.15.90", "same")
    );
    assert_ne!(owner_id("http://example.org", "same"), a);
}

fn lookup() -> Lookup {
    let login = Session {
        origin: "https://example.com".into(),
        generation: 11,
        owner: "a".repeat(64),
    };
    Lookup {
        login,
        device: "device-A".into(),
        record: Some(decode(record(1), "device-A", 1).unwrap()),
        registration: 1,
        slot: None,
        local: None,
        fault: None,
    }
}

fn entry() -> Entry {
    Entry {
        owner: "a".repeat(64),
        device: "device-A".into(),
        role: 1,
        id: "b".repeat(32),
        action: Action::Save,
        version: Version {
            generation: 2,
            revision: 5,
        },
        confirmed_at_ms: 110,
        proof: "C".repeat(64),
    }
}

#[test]
fn pending_has_priority_only_for_an_unchanged_binding_and_baseline() {
    let mut first = lookup();
    first.local = Some(entry());
    let plan = first.plan(LoginPurpose::OneClick).unwrap();
    assert!(plan.reusable().is_some_and(|p| p == "C".repeat(64)));
    assert!(!plan.from_platform);
    for version in [
        Version {
            generation: 2,
            revision: 4,
        },
        Version {
            generation: 1,
            revision: 5,
        },
    ] {
        let mut changed = lookup();
        let mut item = entry();
        item.version = version;
        changed.local = Some(item);
        assert!(matches!(
            changed.plan(LoginPurpose::OneClick),
            Err(Fault::Conflict)
        ));
    }
    let expected = lookup().plan(LoginPurpose::Restore).unwrap();
    assert!(expected.from_platform && expected.reusable().is_some());
    assert!(lookup()
        .plan(LoginPurpose::Manual)
        .unwrap()
        .reusable()
        .is_none());
}

#[test]
fn conflict_or_explicit_rejection_stops_one_click_and_drops_the_auth_value() {
    for action in [Action::Reject, Action::Conflict] {
        let mut rejected = lookup();
        let mut item = entry();
        item.transition(action);
        assert!(item.valid() && item.proof.is_empty());
        rejected.local = Some(item);
        assert!(matches!(
            rejected.plan(LoginPurpose::OneClick),
            Err(Fault::Conflict)
        ));
    }
    let mut pending = entry();
    pending.transition(Action::Deliver);
    assert!(pending.valid() && pending.proof.is_empty());
    assert!(!serde_json::to_string(&pending)
        .unwrap()
        .contains(&"C".repeat(64)));
}

#[test]
fn pending_must_retain_original_confirmation_time_and_operation_identity() {
    let mut pending = entry();
    assert!(pending.valid());
    let value = Zeroizing::new(serde_json::to_string(&pending).unwrap());
    let restored: Entry = serde_json::from_str(&value).unwrap();
    assert!(restored.valid() && restored.id == pending.id);
    assert_eq!(restored.confirmed_at_ms, 110);
    pending.confirmed_at_ms = 0;
    assert!(!pending.valid());
    pending.confirmed_at_ms = 110;
    pending.id = "../../unexpected".into();
    assert!(!pending.valid());
    assert!(!hex_id(&pending.id, 32));
}

#[test]
fn only_transient_failures_schedule_another_handoff() {
    for outcome in [Err(Fault::Unavailable), Ok("pending")] {
        assert_eq!(
            queue::retry_delay(outcome, 0),
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            queue::retry_delay(outcome, 1),
            Some(Duration::from_secs(120))
        );
        assert!(queue::retry_delay(outcome, 2).is_none());
    }
    for outcome in [
        Err(Fault::Denied),
        Err(Fault::Conflict),
        Err(Fault::Storage),
        Ok("paused"),
        Ok("stale"),
        Ok("applied"),
    ] {
        assert!(queue::retry_delay(outcome, 0).is_none());
    }
}

#[test]
fn unconfirmed_version_cannot_replace_a_pending_operation_or_reset() {
    for action in [
        Action::Save,
        Action::Reject,
        Action::Conflict,
        Action::Deliver,
    ] {
        let mut unknown = lookup();
        let mut existing = entry();
        if action != Action::Save {
            existing.transition(action);
        }
        unknown.local = Some(existing);
        assert!(unknown.allow_manual_save());
        unknown.record = None;
        assert!(!unknown.allow_manual_save());
        unknown.local = None;
        assert!(unknown.allow_manual_save());
    }
}

#[test]
fn losing_the_authoritative_revision_never_unlocks_a_pending_first_save() {
    for origin in ["https://example.com", "http://60.208.15.90:50000"] {
        let mut unknown = lookup();
        unknown.login.origin = origin.into();
        unknown.record = None;
        unknown.fault = Some(Fault::Unavailable);
        let mut first = entry();
        first.version = Version::INITIAL;
        unknown.local = Some(first);
        assert!(unknown.plan(LoginPurpose::OneClick).is_err());
    }
}

#[test]
fn only_a_freshly_matching_record_can_authorize_the_second_check_before_send() {
    let plan = lookup().plan(LoginPurpose::OneClick).unwrap();
    let mut row = decode(record(1), "device-A", 1).unwrap();
    assert!(plan.matches_record(&row));
    row.revisions[0] += 1;
    assert!(!plan.matches_record(&row));
    row.revisions[0] -= 1;
    row.generation += 1;
    assert!(!plan.matches_record(&row));
    row.generation -= 1;
    row.proof = None;
    assert!(!plan.matches_record(&row));
}

#[tokio::test]
async fn the_same_role_waits_for_its_receipt_while_another_role_can_proceed() {
    let queue = Queue::default();
    let item = entry();
    let slot = item.slot();
    let guard = queue.slot(&slot).lock_owned().await;
    assert!(queue.slot(&slot).try_lock_owned().is_err());
    let other = slot_id(&item.owner, &item.device, 2);
    assert!(queue.slot(&other).try_lock_owned().is_ok());
    drop(guard);
    assert!(queue.slot(&slot).try_lock_owned().is_ok());
}
