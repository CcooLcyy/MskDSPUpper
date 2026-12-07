use super::*;

#[tokio::test]
async fn cellular_request_does_not_run_for_a_stale_target_even_after_reselecting_its_address() {
    let manager = ConnectionManager::new("192.0.2.1:17000".into());
    let target = DirectTarget::from(&manager.connection_target());
    assert!(manager.set_manager_addr("192.0.2.2:17000".into()));
    assert!(manager.set_manager_addr(target.manager_addr.clone()));

    let error = on_target(&manager, target, |_| -> std::future::Ready<CommandResult<()>> {
        panic!("过期请求不能访问当前下位机")
    })
    .await
    .unwrap_err();
    assert_eq!(error.code, "target_changed");
}

#[tokio::test]
async fn cellular_request_is_cancelled_when_the_selected_device_changes() {
    let manager = ConnectionManager::new("192.0.2.1:17000".into());
    let target = DirectTarget::from(&manager.connection_target());
    let selected = &manager;
    let error = on_target(selected, target, |address| async move {
        assert_eq!(address, "192.0.2.1:17000");
        assert!(selected.set_manager_addr("192.0.2.2:17000".into()));
        std::future::pending::<CommandResult<()>>().await
    })
    .await
    .unwrap_err();
    assert_eq!(error.code, "target_changed");
}
