use super::*;

fn direct() -> Deployment {
    Deployment::from_login(
        || Some(("https://platform.test".into(), 7)),
        "user@host:10022",
        None,
        &LowerUpdateSshAuthDto::Certificate,
        None,
    )
    .unwrap()
}

#[test]
fn confirmation_is_single_use_and_bound_to_the_original_connection() {
    let now = Instant::now();
    let image = format!("sha256:{}", "a".repeat(64));
    let remote = || Deployment {
        device_id: Some("dsp-1".into()),
        method: "password",
        ..direct()
    };
    for original in [direct(), remote()] {
        let confirmed = || Some(Confirmation {
            deployment: original.clone(),
            image: image.clone(),
            observed: now,
        });
        let mut record = confirmed();
        assert!(consume(&mut record, &original, &image, now));
        assert!(!consume(&mut record, &original, &image, now));
        assert!(!consume(&mut confirmed(), &original, &image, now + VALID_FOR));
        assert!(!consume(&mut confirmed(), &original, "another-image", now));
    }
    for changed in [
        Deployment { generation: 8, ..remote() },
        Deployment { endpoint: "https://other.test".into(), ..remote() },
        Deployment { account: "user@host:22".into(), ..remote() },
        Deployment { method: "certificate", ..remote() },
        Deployment { device_id: Some("dsp-2".into()), ..remote() },
        Deployment { device_id: None, ..remote() },
    ] {
        let mut record = Some(Confirmation { deployment: remote(), image: image.clone(), observed: now });
        assert!(!consume(&mut record, &changed, &image, now));
    }
}

#[test]
fn failed_task_and_mismatched_or_missing_digest_cannot_confirm_a_deployment() {
    let image = format!("sha256:{}", "a".repeat(64));
    let other = format!("sha256:{}", "b".repeat(64));
    assert_eq!(task_image("succeeded", Some(0), &image, Some(&image)), Some(image.clone()));
    assert!(task_image("failed", Some(0), &image, Some(&image)).is_none());
    assert!(task_image("succeeded", None, &image, Some(&image)).is_none());
    assert!(task_image("succeeded", Some(1), &image, Some(&image)).is_none());
    assert!(task_image("succeeded", Some(0), &image, Some(&other)).is_none());
    assert!(task_image("succeeded", Some(0), &image, None).is_none());
    assert!(task_image("succeeded", Some(0), "invalid", Some("invalid")).is_none());
}

#[test]
fn recovery_and_placeholder_cannot_be_treated_as_an_ordinary_direct_connection() {
    for (account, recovery) in [
        ("user@host:10022", Some("user@recovery:10022")),
        ("user@remote:22", None),
        ("user@bad;name:22", None),
    ] {
        assert!(Deployment::from_login(
            || {
                assert!(recovery.is_none(), "恢复直连不查询平台登录信息");
                Some(("https://platform.test".into(), 7))
            },
            account, None, &LowerUpdateSshAuthDto::Certificate, recovery,
        ).is_none());
    }
    assert!(Deployment::from_login(
        || None, "user@host:10022", None, &LowerUpdateSshAuthDto::Certificate, None,
    ).is_none());
}

#[test]
fn preparing_never_learns_unknown_host_keys_or_reuses_a_control_socket() {
    assert!(!accept_direct_host(false, true, || panic!("不得写入未知主机")).unwrap());
    assert!(accept_direct_host(true, true, || panic!("不得更新已知主机")).unwrap());
    let mut learned = false;
    assert!(accept_direct_host(false, false, || { learned = true; Ok(()) }).unwrap());
    assert!(learned);
    let options = host_key_options(true);
    assert!(options.contains(&"StrictHostKeyChecking=yes"));
    assert!(options.contains(&"VerifyHostKeyDNS=no"));
    assert!(options.contains(&"UpdateHostKeys=no"));
    assert!(options.contains(&"ControlPath=none"));
    assert!(!options.contains(&"StrictHostKeyChecking=accept-new"));
    assert!(host_key_options(false).contains(&"StrictHostKeyChecking=accept-new"));
}

#[test]
fn only_a_published_package_can_provide_a_collector() {
    assert_eq!(published_id(false, Some("p1")), Some("p1"));
    assert!(published_id(true, Some("p1")).is_none());
    assert!(published_id(false, None).is_none());
    assert!(published_id(false, Some("  ")).is_none());
}

#[tokio::test]
async fn preparation_has_a_deadline_and_never_returns_remote_error_text() {
    let budget = Duration::from_secs(1);
    assert!(bounded(budget, async { Ok(true) }).await.unwrap());
    assert!(!bounded(budget, async { Ok(false) }).await.unwrap());
    let error = bounded(budget, async { Err("private-output".into()) }).await.unwrap_err();
    assert!(!error.contains("private-output"));
    assert!(bounded(Duration::ZERO, std::future::pending()).await.is_err());
}
