mod db;
mod assignment_workflow;
mod deadline;
mod drive;
#[cfg(any(windows, target_os = "macos"))]
mod file_reveal;
mod files;
mod course_paths;
mod import_sync;
mod modules;
mod printing;
mod window;
mod macos_chrome;
mod sync;
mod service_config;
mod batch_relink;
mod course_reuse;
mod reminders;

use std::sync::Mutex;
use tauri::Manager;

struct StartupLock(Mutex<()>);

fn initialize_app(app: &tauri::AppHandle) -> Result<tauri::State<'_, db::AppState>, String> {
    let startup = app.state::<StartupLock>();
    let _guard = startup.0.lock().map_err(|_| "无法初始化数据库")?;
    if let Some(state) = app.try_state::<db::AppState>() { return Ok(state); }
    app.manage(db::init(app)?);
    Ok(app.state::<db::AppState>())
}

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            app.manage(StartupLock(Mutex::new(())));
            // The startup screen can present initialization errors through load_snapshot.
            // Returning an error from the Tauri setup hook aborts the application.
            let _ = initialize_app(app.handle());
            reminders::start_runtime(app.handle());
            #[cfg(target_os = "macos")]
            window::register_macos_lifecycle(app.handle());
            if let Some(window) = app.get_webview_window("main") {
                if window::prepare_main_window(&window).is_err() {
                    let _ = window.show();
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            drive::drive_request,
            drive::register_drive_files,
            sync::sync_recurring_action,
            sync::sync_status,
            sync::sync_runtime_status,
            sync::sync_open_service_config_directory,
            sync::sync_pair_start,
            sync::sync_pair_poll,
            sync::sync_bootstrap,
            sync::sync_set_enabled,
            sync::sync_now,
            sync::sync_now_automatic,
            sync::watch::sync_watch_start,
            sync::watch::sync_watch_stop,
            sync::sync_devices,
            sync::sync_approve_pair,
            sync::sync_revoke_device,
            sync::sync_disconnect,
            sync::sync_prepare_upload,
            sync::sync_upload_file,
            sync::sync_download_file,
            sync::sync_remove_cloud_file,
            printing::read_system_print_document,
            printing::show_system_print_dialog,
            macos_chrome::update_macos_chrome,
            macos_chrome::update_macos_content_controls,
            db::load_snapshot,
            db::file_history_page,
            db::assignment_file_history,
            assignment_workflow::read_assignment_workflow,
            assignment_workflow::save_assignment_checkpoint,
            sync::checkpoints::read_shared_checkpoint,
            sync::checkpoints::write_shared_checkpoint,
            sync::checkpoints::delete_shared_checkpoint,
            assignment_workflow::inspect_assignment_submission,
            assignment_workflow::record_assignment_submission,
            assignment_workflow::apply_assignment_revision,
            batch_relink::preview_batch_relink,
            batch_relink::apply_batch_relink,
            course_reuse::read_course_template,
            course_reuse::write_course_template,
            course_reuse::preview_semester_reuse,
            course_reuse::apply_semester_reuse,
            reminders::get_assignment_reminders,
            reminders::save_assignment_reminders,
            reminders::refresh_assignment_reminders,
            db::save_semester,
            db::delete_semester,
            db::set_semester_archived,
            db::save_course,
            db::save_assignment,
            db::save_assignment_for_view,
            db::set_assignment_status,
            db::save_assignments_batch,
            db::delete_assignment,
            db::list_trashed_assignments,
            db::trash_assignment,
            db::restore_trashed_assignment,
            db::purge_trashed_assignment,
            db::save_settings,
            db::backup_database,
            db::preview_database_restore,
            db::cancel_database_restore,
            db::restore_database,
            db::compact_database,
            import_sync::preview_assignment_import,
            import_sync::apply_assignment_import,
            files::link_file,
            files::link_files_batch,
            files::link_module_files,
            files::unlink_module_file,
            files::save_common_file,
            files::remove_common_file,
            files::open_file,
            files::open_file_directory,
            files::save_file_link,
            files::unlink_file,
            files::relink_file,
            files::browse_directory,
            files::search_course_files,
            files::preview_rename,
            files::rename_file,
            files::undo_rename,
            modules::list_modules,
            modules::set_module_enabled,
            modules::modules_directory,
            modules::open_modules_directory,
            modules::invoke_module,
            modules::manage_builtin_module,
            modules::assignment_import::get_config,
            modules::assignment_import::get_cloud_ai_config,
            modules::assignment_import::analyze_assignment_in_cloud,
            modules::assignment_import::cancel_assignment_analysis,
            modules::assignment_import::save_pasted_image,
            modules::assignment_import::save_provider,
            modules::assignment_import::delete_provider,
            modules::assignment_import::save_routing,
            modules::assignment_import::prompt_directory,
            modules::assignment_import::open_prompt_directory,
        ]);
    builder
        .build(tauri::generate_context!())
        .expect("failed to start 作业簿")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            window::handle_macos_event(_app, &_event);
        });
}
