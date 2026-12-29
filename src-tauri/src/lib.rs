pub mod commands;
mod field_relay;
pub mod grpc;
pub mod logging;
pub mod login_gate;
pub mod platform_auth;
pub mod platform_software;
pub mod platform_templates;
pub mod proto;
pub mod remote_access;
pub mod runtime_paths;
pub mod state;
pub mod update_policy;

use state::AppState;
use std::time::Duration;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let runtime_paths = runtime_paths::RuntimePaths::discover()
        .unwrap_or_else(|error| panic!("初始化上位机运行目录失败: {error}"));
    match logging::init(runtime_paths.log_dir()) {
        Ok(log_path) => tracing::info!(log_path = %log_path.display(), "上位机运行日志已初始化"),
        Err(error) => {
            eprintln!("上位机运行日志初始化失败: {error}");
            let _ = tracing_subscriber::fmt()
                .with_writer(std::io::stderr)
                .with_ansi(false)
                .with_target(false)
                .with_max_level(tracing::Level::INFO)
                .try_init();
            tracing::error!(error = %error, "上位机运行日志文件不可用，已切换到标准错误输出");
        }
    }

    tracing::info!(
        pid = std::process::id(),
        app_version = env!("CARGO_PKG_VERSION"),
        os = std::env::consts::OS,
        arch = std::env::consts::ARCH,
        "上位机进程启动"
    );
    match runtime_paths::cleanup_stale_updater_directories(Duration::from_secs(24 * 60 * 60)) {
        Ok(removed) if removed > 0 => tracing::info!(removed, "已清理过期的上位机更新临时目录"),
        Ok(_) => {}
        Err(error) => tracing::warn!(%error, "清理上位机更新临时目录失败"),
    }
    let startup_cache_root = runtime_paths.lower_update_dir();
    match runtime_paths::migrate_legacy_lower_update_cache(&startup_cache_root) {
        Ok(migrated_files) if migrated_files > 0 => {
            tracing::info!(migrated_files, "已迁移旧版下位机更新缓存")
        }
        Ok(_) => {}
        Err(error) => tracing::warn!(%error, "迁移旧版下位机更新缓存失败"),
    }
    let app_state = AppState::new("127.0.0.1:17000".to_string(), runtime_paths);
    let gate_auth = app_state.platform_auth.clone();
    let relay_monitor = field_relay::run_monitor(
        app_state.field_relay.clone(),
        app_state.conn_manager.clone(),
        app_state.platform_auth.clone(),
    );
    let backup_monitor = commands::config_backup::run_monitor(
        app_state.backups.clone(),
        app_state.conn_manager.clone(),
        app_state.platform_auth.clone(),
    );
    let frame_monitor = commands::iec104_frames::run_monitor(
        app_state.iec104_frames.clone(),
        app_state.conn_manager.clone(),
        app_state.platform_auth.clone(),
    );

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(app_state)
        .setup(move |app| {
            tauri::async_runtime::spawn(commands::security_login::vault::monitor(app.handle().clone()));
            tauri::async_runtime::spawn(relay_monitor);
            tauri::async_runtime::spawn(backup_monitor);
            tauri::async_runtime::spawn(frame_monitor);
            let cache_root = startup_cache_root.clone();
            tauri::async_runtime::spawn(async move {
                match commands::lower_update::cleanup_lower_update_cache_startup(&cache_root).await
                {
                    Ok(result) if result.removed_files > 0 => tracing::info!(
                        removed_files = result.removed_files,
                        reclaimed_bytes = result.reclaimed_bytes,
                        "已完成下位机更新缓存启动清理"
                    ),
                    Ok(_) => {}
                    Err(error) => tracing::warn!(%error, "下位机更新缓存启动清理失败"),
                }
            });
            Ok(())
        })
        .invoke_handler(login_gate::with_authentication(
            tauri::generate_handler![
                commands::platform_login::get_platform_login_settings,
                commands::platform_login::save_platform_login_settings,
                commands::platform_login::platform_login,
                commands::platform_login::has_platform_saved_password,
                commands::platform_login::get_platform_saved_password,
                commands::platform_login::platform_auto_login,
                commands::platform_login::get_platform_auth_status,
                commands::platform_login::platform_logout,
                commands::app_update::check_app_update,
                commands::app_update::download_app_update,
                commands::app_update::install_app_update,
                commands::app_update::dispose_app_update,
                commands::app_storage::load_app_settings,
                commands::app_storage::save_app_setting,
                commands::modbus_templates::save_modbus_template_export,
                commands::platform_templates::list_platform_modbus_templates,
                commands::platform_templates::get_platform_modbus_template,
                commands::platform_templates::list_platform_pcd_templates,
                commands::platform_templates::get_platform_pcd_template,
                commands::template_apply::get_modbus_rtu_template_context,
                commands::template_apply::get_modbus_tcp_template_context,
                commands::template_apply::apply_modbus_rtu_template,
                commands::template_apply::apply_modbus_tcp_template,
                commands::app_storage::migrate_legacy_app_settings,
                commands::app_storage::get_runtime_paths,
                commands::app_storage::open_runtime_directory,
                commands::module_ops::set_manager_addr,
                commands::lower_update_reconnect::reconnect_lower_update_runtime,
                commands::platform_access::get_lower_platform_access_config,
                commands::platform_access::set_lower_platform_access_config,
                field_relay::set_field_relay_monitor,
                field_relay::get_field_relay_status,
                commands::config_backup::set_config_backup_monitor,
                commands::config_backup::get_config_backup_target,
                commands::config_backup::list_config_backups,
                commands::config_backup::list_config_backup_devices,
                commands::config_backup::preview_config_restore,
                commands::config_backup::apply_config_restore,
                commands::config_backup::get_config_restore_progress,
                commands::config_backup::get_config_restore_result,
                commands::remote::remote_list_devices,
                commands::remote::remote_connection_status,
                commands::remote::remote_select_device,
                commands::remote::remote_use_direct,
                commands::remote::remote_ssh_open,
                commands::remote::remote_ssh_input,
                commands::remote::remote_ssh_resize,
                commands::remote::remote_ssh_close,
                commands::remote::remote_ssh_ack,
                commands::remote::remote_ssh_read_dir,
                commands::remote::remote_ssh_read_text,
                commands::remote::remote_ssh_follow_log,
                commands::remote::remote_ssh_stop_follow_log,
                commands::remote::remote_ssh_download,
                commands::remote::remote_ssh_upload,
                commands::remote::remote_ssh_delete,
                commands::module_ops::get_module_info,
                commands::module_ops::get_running_module_info,
                commands::module_ops::start_module,
                commands::module_ops::stop_module,
                commands::cellular_dialer::get_cellular_target,
                commands::cellular_dialer::read_cellular_dialer,
                commands::cellular_dialer::save_cellular_dialer,
                commands::alarms::list_alarms,
                commands::alarms::acknowledge_alarm,
                commands::iec104::iec104_upsert_link,
                commands::iec104::iec104_set_communication_mode,
                commands::iec104::iec104_rename_link,
                commands::iec104::iec104_get_link,
                commands::iec104::iec104_list_links,
                commands::iec104::iec104_list_link_changes,
                commands::iec104_monitor_session::set_iec104_frame_monitor_enabled,
                commands::iec104_frames::iec104_read_frame_history,
                commands::iec104::iec104_delete_link,
                commands::iec104::iec104_start_link,
                commands::iec104::iec104_stop_link,
                commands::iec104::iec104_upsert_point_table,
                commands::iec104::iec104_get_point_table,
                commands::iec104::iec104_send_time_sync,
                commands::iec104::iec104_generate_simulation_values,
                commands::iec104::iec104_set_simulation_values,
                commands::iec104::iec104_get_simulation_snapshot,
                commands::iec104::iec104_apply_simulation_values,
                commands::iec104::iec104_clear_simulation_values,
                commands::iec104::iec104_set_simulation_periodic_report,
                commands::iec104::iec104_get_simulation_periodic_status,
                commands::iec104::iec104_query_soe,
                commands::iec61850::iec61850_import_scl,
                commands::iec61850::iec61850_get_model_summary,
                commands::iec61850::iec61850_list_models,
                commands::iec61850::iec61850_delete_model,
                commands::iec61850::iec61850_apply_target_config,
                commands::iec61850::iec61850_upsert_ied,
                commands::iec61850::iec61850_get_ied,
                commands::iec61850::iec61850_list_ieds,
                commands::iec61850::iec61850_delete_ied,
                commands::iec61850::iec61850_start_ied,
                commands::iec61850::iec61850_stop_ied,
                commands::iec61850::iec61850_upsert_point_mappings,
                commands::iec61850::iec61850_get_point_mappings,
                commands::iec61850::iec61850_get_runtime_statistics,
                commands::modbus_rtu::modbus_rtu_update_config,
                commands::modbus_rtu::modbus_rtu_get_config,
                commands::modbus_rtu::modbus_rtu_upsert_link,
                commands::modbus_rtu::modbus_rtu_rename_link,
                commands::modbus_rtu::modbus_rtu_get_link,
                commands::modbus_rtu::modbus_rtu_list_links,
                commands::modbus_rtu::modbus_rtu_list_link_changes,
                commands::modbus_rtu::modbus_rtu_delete_link,
                commands::modbus_rtu::modbus_rtu_start_link,
                commands::modbus_rtu::modbus_rtu_stop_link,
                commands::modbus_rtu::modbus_rtu_upsert_point_table,
                commands::modbus_rtu::modbus_rtu_get_point_table,
                commands::modbus_rtu_write::modbus_rtu_write_point,
                commands::modbus_tcp::modbus_tcp_upsert_link,
                commands::modbus_tcp::modbus_tcp_rename_link,
                commands::modbus_tcp::modbus_tcp_get_link,
                commands::modbus_tcp::modbus_tcp_list_links,
                commands::modbus_tcp::modbus_tcp_list_link_changes,
                commands::modbus_tcp::modbus_tcp_delete_link,
                commands::modbus_tcp::modbus_tcp_start_link,
                commands::modbus_tcp::modbus_tcp_stop_link,
                commands::modbus_tcp::modbus_tcp_upsert_point_table,
                commands::modbus_tcp::modbus_tcp_get_point_table,
                commands::dlt645::dlt645_update_config,
                commands::dlt645::dlt645_get_config,
                commands::dlt645::dlt645_upsert_link,
                commands::dlt645::dlt645_rename_link,
                commands::dlt645::dlt645_get_link,
                commands::dlt645::dlt645_list_links,
                commands::dlt645::dlt645_list_link_changes,
                commands::dlt645::dlt645_delete_link,
                commands::dlt645::dlt645_start_link,
                commands::dlt645::dlt645_stop_link,
                commands::dlt645::dlt645_upsert_point_table,
                commands::dlt645::dlt645_get_point_table,
                commands::dlt645::dlt645_pcd_template_context,
                commands::dlt645::dlt645_apply_pcd_template,
                commands::data_center::dc_list_connections,
                commands::data_center::dc_query_page,
                commands::protocol_count::get_protocol_link_count,
                commands::data_center::dc_get_or_create_connection,
                commands::data_center::dc_get_conn_tags,
                commands::data_center::dc_upsert_conn_tags,
                commands::data_center::dc_list_routes,
                commands::data_center::dc_upsert_routes,
                commands::data_center::dc_delete_routes,
                commands::data_center::dc_get_latest,
                commands::data_center::dc_get_source_latest,
                commands::data_center::dc_read_visible_points,
                commands::data_center::dc_get_throughput_snapshot,
                commands::agvc_setpoint::execute_agvc_setpoint,
                commands::agc::agc_upsert_group,
                commands::agc::agc_get_group,
                commands::agc::agc_set_remote_operation,
                commands::agc::agc_list_groups,
                commands::agc::agc_delete_group,
                commands::agc::agc_start_group,
                commands::agc::agc_stop_group,
                commands::agc::agc_start_tuning,
                commands::agc::agc_stop_tuning,
                commands::agc::agc_get_tuning_status,
                commands::agc::agc_get_control_profile,
                commands::agc::agc_confirm_control_profile,
                commands::avc::avc_upsert_group,
                commands::avc::avc_rename_group,
                commands::avc::avc_get_group,
                commands::avc::avc_set_remote_operation,
                commands::avc::avc_get_local_voltage_policy,
                commands::avc::avc_apply_local_voltage_policy,
                commands::avc::avc_list_groups,
                commands::avc::avc_delete_group,
                commands::avc::avc_start_group,
                commands::avc::avc_stop_group,
                commands::calc::calc_upsert_group,
                commands::calc::calc_rename_group,
                commands::calc::calc_get_group,
                commands::calc::calc_list_groups,
                commands::calc::calc_query_groups,
                commands::calc::calc_delete_group,
                commands::calc::calc_start_group,
                commands::calc::calc_stop_group,
                commands::control_orchestrator::control_orchestrator_upsert_sequence,
                commands::control_orchestrator::control_orchestrator_get_sequence,
                commands::control_orchestrator::control_orchestrator_list_sequences,
                commands::control_orchestrator::control_orchestrator_query_sequences,
                commands::control_orchestrator::control_orchestrator_delete_sequence,
                commands::control_orchestrator::control_orchestrator_execute_sequence,
                commands::export_config::save_full_config_export,
                commands::export_config::save_vertical_security_script,
                commands::security_access::get_vertical_security_access_capabilities,
                commands::security_access::check_vertical_security_access,
                commands::security_access::close_vertical_security_access,
                commands::security_access_path::configure_vertical_security_access_path,
                commands::security_login::get_vertical_security_login_capabilities,
                commands::security_login::get_vertical_security_login_target,
                commands::security_login::get_vertical_security_login_locks,
                commands::security_login::get_vertical_security_certificate_profile,
                commands::security_login::use_builtin_vertical_security_certificates,
                commands::security_login::configure_vertical_security_certificate_profile,
                commands::security_login::login_vertical_security,
                commands::security_login::login_vertical_security_one_click,
                commands::security_login::login_vertical_security_manual,
                commands::security_login::vault::get_vertical_security_credential_status,
                commands::security_login::vault::reset_vertical_security_credentials,
                commands::security_login::export_vertical_security_activation,
                commands::security_login::import_vertical_security_activation,
                commands::security_login::cancel_vertical_security_login,
                commands::security_login::logout_vertical_security,
                commands::security_login::is_vertical_security_login_active,
                commands::security_login::change_vertical_security_password,
                commands::security_login::run_vertical_security_admin,
                commands::security_login::run_vertical_security_operator,
                commands::security_admin_files::read_vertical_security_certificate_file,
                commands::security_admin_files::save_vertical_security_file,
                commands::security_admin_files::get_vertical_security_sim_ip,
                commands::export_config::load_full_config_export,
                commands::lower_update::check_lower_update,
                commands::lower_update::get_lower_update_architecture,
                commands::lower_update::get_lower_update_runtime_info,
                commands::lower_update::download_lower_update,
                commands::lower_update::upload_lower_update_package,
                commands::lower_update::install_lower_update_package,
                commands::lower_update_task::submit_lower_update_task,
                commands::lower_update_task::preflight_lower_update_task,
                commands::lower_update_task::close_lower_update_task,
                commands::lower_update_task::get_lower_update_task,
                commands::lower_update::cleanup_lower_update_packages,
                commands::lower_update::collection::prepare_lower_backup_collection,
                commands::lower_update::deploy_vertical_security_script,
                commands::lower_update::get_vertical_security_status,
                commands::lower_update::get_vertical_security_network,
                commands::lower_update::vertical_security_network::read_module_ops_vertical_security_network,
                commands::lower_update::module_ops_maintenance::get_module_ops_maintenance,
                commands::lower_update::module_ops_maintenance::save_module_ops_maintenance,
                commands::lower_update::module_ops_maintenance::clear_module_ops_maintenance,
                commands::lower_update::module_ops_maintenance::resolve_module_ops_maintenance,
                commands::lower_update::get_lower_update_password,
                commands::lower_update::clear_lower_update_password,
                commands::lower_update::get_lower_update_credentials,
                commands::lower_update::get_remote_lower_update_credentials,
                commands::lower_update::save_remote_lower_update_credentials,
                commands::lower_update::clear_remote_lower_update_credentials,
                commands::lower_update::save_lower_update_connection,
                commands::lower_update::clear_lower_update_credentials,
                commands::lower_update::clear_lower_update_cache,
                commands::lower_update::list_cached_lower_updates,
                commands::lower_update::import_local_lower_update,
                commands::workspace::list_workspaces,
                commands::workspace::load_workspace,
                commands::workspace::save_workspace,
                commands::workspace::delete_workspace,
            ],
            move || gate_auth.require_authenticated(),
        ))
        .build(tauri::generate_context!())
        .map_err(|error| {
            tracing::error!(error = %error, "上位机运行失败");
            error
        })
        .expect("启动 MskDSP 上位机失败");

    app.run(|handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            use tauri::Manager;
            let state = handle.state::<AppState>();
            state.field_relay.enable(None);
            tauri::async_runtime::block_on(state.platform_auth.shutdown());
            tracing::info!("上位机进程退出");
        }
    });
}
