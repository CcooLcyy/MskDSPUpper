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
        baseline: Version::INITIAL,
        access_epoch: 0,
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
        submitted: false,
        next: None,
        direct: None,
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
fn manual_password_can_be_verified_without_reading_a_platform_version() {
    for action in [
        Action::Save,
        Action::Cached,
        Action::Reject,
        Action::Conflict,
        Action::Deliver,
    ] {
        let mut offline = lookup();
        let mut prior = entry();
        if action == Action::Cached {
            prior.action = action;
        } else if action != Action::Save {
            prior.transition(action);
        }
        let version = prior.version;
        offline.local = Some(prior);
        offline.record = None;
        offline.fault = Some(Fault::Unavailable);
        let plan = offline.plan(LoginPurpose::Manual).unwrap();
        assert_eq!(plan.version, version);
        assert!(plan.reusable().is_none());
    }
}

#[test]
fn both_pending_and_acknowledged_logins_work_locally_without_a_platform_rpc() {
    for (origin, fault) in [
        ("https://example.com", Fault::Unavailable),
        ("http://60.208.15.90:50000", Fault::Insecure),
    ] {
        for action in [Action::Save, Action::CachedDelivery, Action::Cached] {
            let mut offline = lookup();
            offline.login.origin = origin.into();
            offline.record = None;
            offline.fault = Some(fault);
            let mut local = entry();
            local.action = action;
            if action == Action::Save {
                local.version = Version::INITIAL;
            }
            assert!(local.local_decision());
            offline.local = Some(local);
            let plan = offline.plan(LoginPurpose::OneClick).unwrap();
            assert!(plan.reusable().is_some_and(|p| p == "C".repeat(64)));
            assert!(plan.local_id.is_some());
        }
        let mut first = lookup();
        first.record = None;
        first.fault = Some(fault);
        assert!(first
            .plan(LoginPurpose::OneClick)
            .unwrap()
            .reusable()
            .is_none());
        for action in [
            Action::Reject,
            Action::Revoked,
            Action::Conflict,
            Action::Inactive,
        ] {
            let mut stopped = lookup();
            stopped.record = None;
            stopped.fault = Some(fault);
            let mut local = entry();
            local.transition(action);
            stopped.local = Some(local);
            assert!(stopped.plan(LoginPurpose::OneClick).is_err());
        }
    }
}

#[test]
fn legacy_pending_entry_is_immediately_reusable_and_keeps_the_exact_operation() {
    let source = entry();
    let mut json = serde_json::to_value(&source).unwrap();
    let map = json.as_object_mut().unwrap();
    map.remove("submitted");
    map.remove("next");
    let recovered: Entry = serde_json::from_value(json).unwrap();
    assert!(recovered.submitted && recovered.valid() && recovered.local_decision());
    assert_eq!(recovered.id, source.id);
    assert!(recovered
        .local()
        .is_some_and(|(_, proof)| proof == source.proof));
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

#[test]
fn old_receipt_cannot_erase_a_newer_success_and_local_use_never_waits_for_upload() {
    let mut first = entry();
    first.submitted = true;
    let mut local = lookup();
    local.record = None;
    local.local = Some(first);
    let plan = local.plan(LoginPurpose::OneClick).unwrap();
    let mut outstanding = entry();
    outstanding.submitted = true;
    let mut fresh = entry();
    fresh.proof = "D".repeat(64);
    fresh.id = "d".repeat(32);
    fresh.confirmed_at_ms = 132;
    assert!(plan.matches_local(&outstanding));
    let mut merged = Entry::stage(Some(outstanding), fresh).unwrap();
    assert!(merged.valid() && !plan.matches_local(&merged));
    assert!(merged.proof == "C".repeat(64));
    assert_eq!(merged.confirmed_at_ms, 110);
    assert!(merged
        .local()
        .is_some_and(|(_, proof)| proof == "D".repeat(64)));
    let payload = Zeroizing::new(serde_json::to_string(&merged).unwrap());
    merged = serde_json::from_str(&payload).unwrap();
    merged.acknowledged().unwrap();
    assert!(merged.action == Action::Save && !merged.submitted);
    assert!(merged.id == "d".repeat(32) && merged.proof == "D".repeat(64));
    assert_eq!(merged.confirmed_at_ms, 132);
    assert_eq!(merged.version.revision, 6);
    merged.acknowledged().unwrap();
    assert!(merged.action == Action::CachedDelivery && merged.valid());
    let mut observed = lookup();
    observed.record = None;
    observed.local = Some(serde_json::from_str(&serde_json::to_string(&merged).unwrap()).unwrap());
    let after = observed.plan(LoginPurpose::OneClick).unwrap();
    merged.delivered();
    assert!(merged.action == Action::Cached && !merged.upload() && !merged.delivery());
    assert!(merged.valid() && after.matches_local(&merged));
    merged.transition(Action::Conflict);
    assert!(!after.matches_local(&merged) && merged.proof.is_empty());
}

#[test]
fn only_the_latest_unsent_login_is_retained_and_rejection_stops_the_whole_chain() {
    let mut newest = entry();
    newest.proof = "D".repeat(64);
    newest.id = "d".repeat(32);
    let mut merged = Entry::stage(Some(entry()), newest).unwrap();
    assert!(merged.next.is_none() && merged.proof == "D".repeat(64));
    merged.submitted = true;
    let mut chain = Entry::stage(Some(merged), entry()).unwrap();
    assert!(chain.next.is_some());
    chain.transition(Action::Revoked);
    assert!(chain.valid() && chain.next.is_none() && chain.proof.is_empty());
    assert!(chain.local().is_none() && !chain.upload());
}

#[test]
fn an_acknowledgement_during_tls_does_not_cancel_the_same_local_login() {
    let mut offline = lookup();
    offline.local = Some(entry());
    offline.record = None;
    let plan = offline.plan(LoginPurpose::OneClick).unwrap();
    let mut confirmed = entry();
    confirmed.acknowledged().unwrap();
    assert!(plan.matches_local(&confirmed));
    confirmed.version.generation += 1;
    assert!(!plan.matches_local(&confirmed));
    confirmed.version.generation -= 1;
    confirmed.id = "f".repeat(32);
    assert!(!plan.matches_local(&confirmed));
}

#[test]
fn ui_does_not_misreport_pending_as_a_failed_login_or_offer_reset_without_a_version() {
    for (origin, fault) in [
        ("http://60.208.15.90:50000", Fault::Insecure),
        ("https://example.com", Fault::Unavailable),
    ] {
        let mut offline = lookup();
        offline.login.origin = origin.to_string();
        offline.record = None;
        offline.fault = Some(fault);
        offline.local = Some(entry());
        let text = offline.summary();
        assert!(text.local_verified && text.sync_pending);
        assert_eq!(text.state, "pending");
        assert!(text.binding.is_none() && text.revision.is_none());
        assert!(!serde_json::to_string(&text)
            .unwrap()
            .contains(&"C".repeat(64)));
        offline.local.as_mut().unwrap().acknowledged().unwrap();
        let uploaded = offline.summary();
        assert!(uploaded.local_verified && !uploaded.sync_pending);
        assert_eq!(uploaded.state, "unavailable");
        assert!(uploaded.binding.is_none() && uploaded.revision.is_none());
        offline.local.as_mut().unwrap().transition(Action::Inactive);
        assert!(!offline.summary().local_verified);
    }
    assert!(!lookup().summary().local_verified);
}

#[test]
fn same_device_reset_and_confirmed_revocation_block_earlier_accounts_and_late_receipts() {
    let mut seen = local::Floor::default();
    let mut local = entry();
    local.submitted = true;
    let mut cloud = decode(record(1), "device-A", 1).unwrap();
    seen.observe(&cloud, Some(&local)).unwrap();
    assert!(seen.allows(&local));
    cloud.revisions[0] += 1;
    cloud.proof = Some(Zeroizing::new(local.proof.clone()));
    seen.observe(&cloud, Some(&local)).unwrap();
    assert!(seen.allows(&local));
    let mut other = entry();
    other.id = "e".repeat(32);
    other.owner = "f".repeat(64);
    other.submitted = true;
    assert!(!seen.allows(&other));
    local.acknowledged().unwrap();
    assert!(seen.allows(&local));
    cloud.revisions[0] += 1;
    cloud.proof = None;
    seen.observe(&cloud, Some(&local)).unwrap();
    assert!(seen.inactive(1) && !seen.allows(&local));
    let mut operator = entry();
    operator.role = 2;
    assert!(seen.allows(&operator));
    seen.advance(3).unwrap();
    assert!(!seen.allows(&operator) && !seen.allows(&local));
    assert!(seen.observe(&cloud, None).is_err());
    assert_eq!(
        seen.version(2),
        Version {
            generation: 3,
            revision: 0
        }
    );
}

#[test]
fn uncertain_previous_upload_only_replays_an_exact_match_or_submits_the_newer_value() {
    fn pair() -> Entry {
        let mut old = entry();
        old.submitted = true;
        let mut verified = entry();
        verified.id = "d".repeat(32);
        verified.proof = "D".repeat(64);
        Entry::stage(Some(old), verified).unwrap()
    }
    let mut server = decode(record(1), "device-A", 1).unwrap();
    let mut untouched = pair();
    untouched.reconcile(&server).unwrap();
    // 读到旧基线不等于超时请求已失败，迟到的写和原请求必须用同一个 ID 去重。
    assert!(untouched.id == "b".repeat(32) && untouched.next.is_some() && untouched.submitted);
    assert!(untouched
        .local()
        .is_some_and(|(id, _)| id == "d".repeat(32)));
    server.revisions[0] += 1;
    let mut changed = pair();
    changed.reconcile(&server).unwrap();
    assert!(changed.action == Action::Conflict && changed.local().is_none());
    server.proof = Some(Zeroizing::new("C".repeat(64)));
    let mut accepted = pair();
    accepted.reconcile(&server).unwrap();
    assert!(accepted.id == "b".repeat(32) && accepted.submitted && accepted.next.is_some());
    accepted.acknowledged().unwrap();
    assert!(accepted.id == "d".repeat(32) && !accepted.submitted);
    server.generation += 1;
    accepted.reconcile(&server).unwrap();
    assert!(accepted.local().is_none() && !accepted.upload());
}

#[test]
fn rejected_unsynced_value_cannot_invalidate_a_different_cloud_password() {
    let mut server = decode(record(1), "device-A", 1).unwrap();
    let failed = || {
        let mut value = entry();
        let tag = Entry::rejected_tag(&value.proof);
        value.transition(Action::CheckRejected);
        value.proof = tag;
        assert!(value.valid() && value.local().is_none());
        value
    };
    let mut unmatched = failed();
    unmatched.reconcile(&server).unwrap();
    assert!(unmatched.action == Action::Inactive && !unmatched.upload());
    server.proof = Some(Zeroizing::new("C".repeat(64)));
    let mut matching = failed();
    matching.reconcile(&server).unwrap();
    assert!(matching.action == Action::Reject && matching.proof.is_empty());
    server.revisions[0] += 1;
    let mut newer = failed();
    newer.reconcile(&server).unwrap();
    assert!(!newer.upload() && newer.local().is_none());
}

#[test]
fn a_late_receipt_only_advances_the_record_seen_at_manual_login_start() {
    let mut local = lookup();
    local.record = None;
    local.local = Some(entry());
    let manual = local.plan(LoginPurpose::Manual).unwrap();
    assert!(manual.reusable().is_none());
    let mut original = entry();
    assert!(!manual.accepts_receipt(&original));
    original.acknowledged().unwrap();
    assert!(manual.accepts_receipt(&original));
    original.delivered();
    assert!(manual.accepts_receipt(&original));
    original.version.generation += 1;
    assert!(!manual.accepts_receipt(&original));
    original.version.generation -= 1;
    original.id = "e".repeat(32);
    assert!(!manual.accepts_receipt(&original));
}

#[test]
fn a_change_to_either_role_during_ssh_setup_cancels_the_old_collection_payload() {
    use super::queue::matches_handoff;
    let admin = decode(record(1), "device-A", 1).unwrap();
    let operator = decode(record(2), "device-A", 2).unwrap();
    let mut notice = entry();
    notice.action = Action::CachedDelivery;
    notice.proof = "B".repeat(64);
    let tickets = [&notice];
    assert!(matches_handoff(
        1,
        admin.version(),
        Some(&notice),
        &tickets,
        Some(&admin)
    ));
    assert!(!matches_handoff(
        1,
        admin.version(),
        None,
        &tickets,
        Some(&admin)
    ));
    let mut other = entry();
    other.role = 2;
    other.id = "e".repeat(32);
    other.version = operator.version();
    let ready = |item: &Entry| {
        matches_handoff(2, operator.version(), Some(item), &tickets, Some(&operator))
    };
    assert!(!ready(&other));
    other.action = Action::CachedDelivery;
    assert!(!ready(&other));
    other.proof = "B".repeat(64);
    assert!(!ready(&other));
    assert!(matches_handoff(
        2,
        operator.version(),
        Some(&other),
        &[&notice, &other],
        Some(&operator)
    ));
    other.delivered();
    assert!(ready(&other));
    other.version.revision += 1;
    assert!(!ready(&other));
    assert!(!matches_handoff(
        2,
        other.version,
        None,
        &tickets,
        Some(&operator)
    ));
    other.version = operator.version();
    for action in [Action::Inactive, Action::Conflict, Action::Revoked] {
        other.transition(action);
        assert!(!ready(&other));
    }
}

#[test]
fn recovery_wakes_upload_even_when_the_account_session_has_not_changed() {
    let mut retry = queue::Retry::default();
    let now = tokio::time::Instant::now();
    assert!(retry.due(7, true, false, now));
    for _ in 0..10 {
        retry.schedule(true, now);
    }
    assert!(!retry.due(7, false, false, now + Duration::from_secs(10)));
    assert!(!retry.due(7, false, false, now + Duration::from_secs(299)));
    assert!(retry.due(7, false, false, now + Duration::from_secs(300)));
    let reconnected = now + Duration::from_secs(301);
    retry.schedule(true, reconnected);
    assert!(retry.due(7, true, false, reconnected));
    retry.schedule(false, reconnected);
    assert!(!retry.due(7, true, false, reconnected));
    assert!(retry.due(7, true, true, reconnected));
    retry.schedule(true, reconnected);
    assert!(retry.due(8, true, false, reconnected));
}

#[test]
fn a_missing_or_untrusted_upload_reply_cannot_disable_a_local_login() {
    use super::platform::{check_receipt, classify, wire::CredentialReceipt};
    use tonic::{Code, Status as RpcStatus};
    for code in [
        Code::Unavailable,
        Code::DeadlineExceeded,
        Code::InvalidArgument,
        Code::AlreadyExists,
        Code::Unimplemented,
    ] {
        assert_eq!(classify(RpcStatus::new(code, "")), Fault::Unavailable);
    }
    assert_eq!(classify(RpcStatus::new(Code::Aborted, "")), Fault::Conflict);
    assert_eq!(
        classify(RpcStatus::new(Code::PermissionDenied, "")),
        Fault::Revoked
    );
    let item = entry();
    let receipt = CredentialReceipt {
        device_id: item.device.clone(),
        request_id: item.id.clone(),
        role: u32::from(item.role),
        binding_generation: item.version.generation,
        revision: item.version.revision + 1,
    };
    let verify = |role, id: &str, generation, revision| {
        check_receipt(&receipt, &item.device, role, id, generation, revision)
    };
    assert_eq!(verify(1, &item.id, 2, 6), Ok(()));
    assert_eq!(verify(2, &item.id, 2, 6), Err(Fault::Unavailable));
    assert_eq!(verify(1, &"d".repeat(32), 2, 6), Err(Fault::Unavailable));
    assert_eq!(verify(1, &item.id, 3, 6), Err(Fault::Unavailable));
    assert_eq!(verify(1, &item.id, 2, 5), Err(Fault::Unavailable));
}

fn field_entry(role: u8) -> Entry {
    let mut item = entry();
    item.role = role;
    item.direct = DirectStamp::new(LoginMode::Direct, 8, item.version.revision, item.action);
    item
}

#[test]
fn direct_only_uses_a_new_complete_local_verification_for_that_registration() {
    assert!(DirectStamp::new(LoginMode::Remote, 8, 5, Action::Save).is_none());
    assert!(DirectStamp::new(LoginMode::Direct, 0, 5, Action::Save).is_none());
    assert!(DirectStamp::new(LoginMode::Direct, 8, 5, Action::CheckRejected).is_none());
    assert!(!entry().direct_pending());
    for role in [1, 2] {
        let mut item = field_entry(role);
        assert!(item.valid() && item.direct_pending() && item.upload());
        assert!(item.direct_input(9).is_err());
        let packet = item.direct_input(8).unwrap();
        assert!(packet.ends_with(b"\n") && packet.len() < 4096);
        let data: serde_json::Value = serde_json::from_slice(&packet).unwrap();
        assert_eq!(data.as_object().unwrap().len(), 5);
        assert_eq!(data["device_id"], "device-A");
        assert_eq!(data["registration_revision"], 8);
        assert_eq!(data["generation"], 2);
        let (name, other) = if role == 1 {
            ("administrator", "operator")
        } else {
            ("operator", "administrator")
        };
        assert!(data[other].is_null());
        assert_eq!(data[name]["username"], automatic_account(role).unwrap().0);
        assert_eq!(data[name]["id"], item.id);
        assert_eq!(data[name]["verified_at_ms"], 110);
        assert_eq!(data[name]["base_revision"], 5);
        assert!(data[name]["login_digest"].as_str() == Some(item.proof.as_str()));
        assert_eq!(data[name].as_object().unwrap().len(), 5);
        item.transition(Action::Revoked);
        assert!(item.direct.is_none() && item.direct_input(8).is_err());
    }
}

#[test]
fn direct_receipt_never_acknowledges_cloud_and_cloud_receipt_never_loses_direct() {
    for direct_first in [true, false] {
        let original = field_entry(1);
        let mut current = field_entry(1);
        let bytes = current.direct_input(8).unwrap();
        if direct_first {
            assert!(current.accept_direct(&original, "stored"));
            assert!(current.upload() && !current.direct_pending());
            current.acknowledged().unwrap();
        } else {
            current.acknowledged().unwrap();
            assert!(current.direct_pending() && !current.upload());
            assert!(*current.direct_input(8).unwrap() == *bytes);
            assert!(current.accept_direct(&original, "stored"));
        }
        let persisted: Entry =
            serde_json::from_slice(&serde_json::to_vec(&current).unwrap()).unwrap();
        assert!(persisted.valid() && !persisted.direct_pending());
        assert_eq!(persisted.direct.unwrap().receipt, DirectReceipt::Stored);
        assert!(persisted.delivery());
        assert!(persisted.local().is_some());
    }
}

#[test]
fn a_second_direct_login_can_reach_the_dsp_while_its_predecessor_waits_for_cloud() {
    let mut first = field_entry(2);
    first.submitted = true;
    let mut newer = field_entry(2);
    newer.id = "a".repeat(32);
    newer.confirmed_at_ms += 10;
    newer.proof = "D".repeat(64);
    let mut merged = Entry::stage(Some(first), newer).unwrap();
    let old = field_entry(2);
    assert!(!merged.accept_direct(&old, "applied"));
    assert!(merged.direct_pending());
    let original: Entry = serde_json::from_slice(&serde_json::to_vec(&merged).unwrap()).unwrap();
    let body: serde_json::Value =
        serde_json::from_slice(&original.direct_input(8).unwrap()).unwrap();
    assert_eq!(body["operator"]["id"], "a".repeat(32));
    assert_eq!(body["operator"]["verified_at_ms"], 120);
    assert!(body["operator"]["login_digest"] == "D".repeat(64));
    assert!(merged.accept_direct(&original, "applied"));
    merged.acknowledged().unwrap();
    assert!(merged.upload() && !merged.direct_pending());
    assert_eq!(merged.direct.unwrap().receipt, DirectReceipt::Applied);
    assert_eq!(merged.latest_id(), "a".repeat(32));
    assert_eq!(merged.version.revision, 6);
}

#[test]
fn direct_delivery_rejects_mismatched_targets_replays_and_unconfirmed_receipts() {
    let ticket = field_entry(1);
    let mut subject = field_entry(1);
    for status in [
        "paused",
        "pending",
        "stale",
        "unsupported",
        "disabled",
        "unexpected",
    ] {
        assert!(!subject.accept_direct(&ticket, status));
        assert!(subject.direct_pending());
    }
    for mutate in [
        (|v: &mut Entry| v.role = 2) as fn(&mut Entry),
        |v| v.owner = "f".repeat(64),
        |v| v.device = "device-B".into(),
        |v| v.version.generation += 1,
        |v| v.direct.as_mut().unwrap().registration += 1,
        |v| v.id = "e".repeat(32),
        |v| v.confirmed_at_ms += 1,
        |v| v.proof = "D".repeat(64),
        |v| v.transition(Action::Inactive),
        |v| v.transition(Action::Conflict),
    ] {
        let mut newer = field_entry(1);
        mutate(&mut newer);
        assert!(!newer.accept_direct(&ticket, "applied"));
    }
    assert!(subject.accept_direct(&ticket, "applied"));
    assert!(!subject.accept_direct(&ticket, "stored"));
    assert_eq!(subject.direct.unwrap().receipt, DirectReceipt::Applied);
}

#[test]
fn direct_status_tracks_only_the_current_verification_and_its_dsp_receipt() {
    let queue = Queue::default();
    let mut item = field_entry(1);
    assert_eq!(queue.direct_status(&item, 8), Some("waiting"));
    assert_eq!(queue.direct_status(&item, 9), Some("stale"));
    assert_eq!(queue.direct_status(&entry(), 8), None);
    queue.direct_hint(&item, "sending");
    assert_eq!(queue.direct_status(&item, 8), Some("sending"));
    item.id = "c".repeat(32);
    assert_eq!(queue.direct_status(&item, 8), Some("waiting"));
    let mut ticket = field_entry(1);
    ticket.id.clone_from(&item.id);
    assert!(item.accept_direct(&ticket, "stored"));
    assert_eq!(queue.direct_status(&item, 8), Some("stored"));
    // 旧回执或状态更新不能改变已保存的送达结果。
    queue.direct_hint(&ticket, "unavailable");
    assert_eq!(queue.direct_status(&item, 8), Some("stored"));
    item.transition(Action::Inactive);
    assert_eq!(queue.direct_status(&item, 8), None);
}

#[test]
fn a_cloud_delivery_does_not_remove_the_pending_ssh_job_or_make_remote_logins_eligible() {
    let mut current = field_entry(1);
    current.acknowledged().unwrap();
    current.delivered();
    assert!(current.direct_pending() && !current.upload() && !current.delivery());
    assert!(current.direct_input(8).is_ok());
    let mut older = field_entry(1);
    older.submitted = true;
    let mut remote = entry();
    remote.id = "a".repeat(32);
    let mut staged = Entry::stage(Some(older), remote).unwrap();
    assert!(staged.direct.is_none());
    staged.acknowledged().unwrap();
    assert!(staged.direct_input(8).is_err());
}

#[test]
fn a_temporary_directory_outage_can_only_reuse_the_same_direct_device_permission() {
    let original = lookup();
    let queue = Queue::default();
    let target = Target {
        mode: LoginMode::Direct,
        device_id: None,
        connection_revision: 8,
        role: 1,
    };
    let other_role = Target {
        role: 2,
        device_id: None,
        ..target
    };
    let grant = |value: &Lookup, target: &Target| {
        DirectAccess::new(
            &value.login,
            &value.device,
            target,
            value.registration,
            value.baseline.generation,
            value.access_epoch,
        )
    };
    assert!(!queue.has_direct_access(&grant(&original, &other_role)));
    queue.remember_direct_access(grant(&original, &target));
    assert!(queue.has_direct_access(&grant(&original, &other_role)));
    let remote = Target {
        mode: LoginMode::Remote,
        device_id: Some(original.device.clone()),
        ..other_role
    };
    assert!(!queue.has_direct_access(&grant(&original, &remote)));
    let reconnected = Target {
        connection_revision: 10,
        device_id: None,
        ..other_role
    };
    assert!(!queue.has_direct_access(&grant(&original, &reconnected)));
    for change in [
        (|l: &mut Lookup| l.login.generation += 1) as fn(&mut Lookup),
        |l| l.login.owner = "e".repeat(64),
        |l| l.registration += 1,
        |l| l.registration = 0,
        |l| l.device = "device-B".into(),
        |l| l.baseline.generation += 1,
        |l| l.access_epoch += 1,
    ] {
        let mut changed = lookup();
        change(&mut changed);
        assert!(!queue.has_direct_access(&grant(&changed, &other_role)));
    }
}

#[test]
fn switching_roles_or_receiving_cloud_ack_cannot_retry_a_failed_ssh_profile() {
    let queue = Queue::default();
    let mut login = lookup().login;
    let failed = queue.ssh_context(&login, 8);
    // 相同连接和账号不因角色、平台版本或模块列表刷新而变化。
    assert!(failed == queue.ssh_context(&login, 8));
    assert!(failed != queue.ssh_context(&login, 9));
    queue.profile_changed();
    let updated = queue.ssh_context(&login, 8);
    assert!(failed != updated);
    login.generation += 1;
    assert!(updated != queue.ssh_context(&login, 8));
}
