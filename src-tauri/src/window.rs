use tauri::WebviewWindow;
#[cfg(target_os = "macos")]
use std::sync::{atomic::{AtomicBool, Ordering}, OnceLock};
#[cfg(target_os = "macos")]
use tauri::{AppHandle, Manager, RunEvent, WebviewWindowBuilder, WindowEvent};
#[cfg(any(not(target_os = "macos"), test))]
use tauri::{LogicalSize, PhysicalPosition, PhysicalSize};

#[cfg(target_os = "macos")]
extern "C" {
    fn homeworkbook_place_macos_window(window: *mut std::ffi::c_void) -> bool;
    fn homeworkbook_register_macos_window_lifecycle(
        reopen: extern "C" fn(),
        finish_close: extern "C" fn(bool),
        visibility_changed: extern "C" fn(bool),
    );
    fn homeworkbook_observe_macos_reminder_changes(refresh: extern "C" fn());
    fn homeworkbook_request_macos_window_close(window: *mut std::ffi::c_void);
}

#[cfg(target_os = "macos")]
static MACOS_APP: OnceLock<AppHandle> = OnceLock::new();
#[cfg(target_os = "macos")]
static DESTROYING: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static REOPEN_PENDING: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
pub fn register_macos_lifecycle(app: &AppHandle) {
    if MACOS_APP.set(app.clone()).is_ok() {
        // Tauri's setup, run callback, and the AppKit callbacks all run on the main thread.
        unsafe {
            homeworkbook_register_macos_window_lifecycle(reopen_from_menu, finish_close, visibility_changed);
            homeworkbook_observe_macos_reminder_changes(refresh_reminders);
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" fn visibility_changed(visible: bool) {
    crate::sync::set_workspace_visible(visible);
}

#[cfg(target_os = "macos")]
extern "C" fn refresh_reminders() {
    if let Some(app) = MACOS_APP.get() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = crate::reminders::refresh_assignment_reminders(app).await;
        });
    }
}

#[cfg(target_os = "macos")]
extern "C" fn reopen_from_menu() {
    if let Some(app) = MACOS_APP.get() {
        reopen_main_window(app);
    }
}

#[cfg(target_os = "macos")]
extern "C" fn finish_close(release: bool) {
    let Some(window) = MACOS_APP.get().and_then(|app| app.get_webview_window("main")) else {
        return;
    };
    visibility_changed(false);
    if !release {
        let _ = window.hide();
        return;
    }
    DESTROYING.store(true, Ordering::Relaxed);
    if let Err(error) = window.destroy() {
        DESTROYING.store(false, Ordering::Relaxed);
        eprintln!("Could not release the macOS window: {error}");
    }
}

#[cfg(target_os = "macos")]
fn reopen_main_window(app: &AppHandle) {
    if DESTROYING.load(Ordering::Relaxed) {
        REOPEN_PENDING.store(true, Ordering::Relaxed);
        return;
    }
    let result = if let Some(window) = app.get_webview_window("main") {
        window.unminimize().and_then(|()| window.show()).and_then(|()| window.set_focus())
    } else if let Some(config) = app.config().app.windows.iter().find(|config| config.label == "main") {
        WebviewWindowBuilder::from_config(app, config)
            .and_then(|builder| builder.build())
            .and_then(|window| prepare_main_window(&window).and_then(|()| window.set_focus()))
    } else {
        return;
    };
    if let Err(error) = result {
        eprintln!("Could not show the macOS window: {error}");
    }
}

#[cfg(target_os = "macos")]
pub fn handle_macos_event(app: &AppHandle, event: &RunEvent) {
    match event {
        RunEvent::WindowEvent { label, event: WindowEvent::CloseRequested { api, .. }, .. } if label == "main" => {
            if let Some(handle) = app.get_webview_window(label).and_then(|window| window.ns_window().ok()) {
                api.prevent_close();
                unsafe { homeworkbook_request_macos_window_close(handle) };
            }
        }
        RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } if label == "main" => {
            visibility_changed(false);
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if app.get_webview_window("main").is_none() {
                    if let Some(state) = app.try_state::<crate::db::AppState>() {
                        state.trim_idle_caches(|| app.get_webview_window("main").is_none());
                    }
                }
            });
        }
        RunEvent::ExitRequested { code: None, api, .. } => {
            // Wry requests an implicit exit after removing its last window.
            // An explicit Quit (AppKit terminate: / AppHandle::exit) still exits.
            api.prevent_exit();
            DESTROYING.store(false, Ordering::Relaxed);
            if REOPEN_PENDING.swap(false, Ordering::Relaxed) {
                reopen_main_window(app);
            }
        }
        RunEvent::Reopen { .. } => reopen_main_window(app),
        _ => {}
    }
}

#[cfg(any(not(target_os = "macos"), test))]
fn startup_size(work_area: PhysicalSize<u32>, scale: f64, frame: PhysicalSize<u32>) -> LogicalSize<f64> {
    // Reserve desktop space around the entire window, including its title bar.
    LogicalSize::new(
        ((work_area.width as f64 * 0.85 - frame.width as f64) / scale).clamp(1.0, 1200.0),
        ((work_area.height as f64 * 0.85 - frame.height as f64) / scale).clamp(1.0, 800.0),
    )
}

#[cfg(any(not(target_os = "macos"), test))]
fn centered_position(origin: PhysicalPosition<i32>, area: PhysicalSize<u32>, window: PhysicalSize<u32>) -> PhysicalPosition<i32> {
    PhysicalPosition::new(
        origin.x + (area.width.saturating_sub(window.width) / 2) as i32,
        origin.y + (area.height.saturating_sub(window.height) / 2) as i32,
    )
}

pub fn prepare_main_window(window: &WebviewWindow) -> tauri::Result<()> {
    // Wayland compositors may reject positioning/monitor queries. Never leave
    // the configured initially-hidden window invisible because of that.
    if let Err(error) = configure_main_window(window) {
        eprintln!("Window geometry could not be configured: {error}");
    }
    window.show()?;
    #[cfg(target_os = "macos")]
    visibility_changed(true);
    Ok(())
}

#[cfg(target_os = "macos")]
fn configure_main_window(window: &WebviewWindow) -> tauri::Result<()> {
    // setup runs on the AppKit thread. Keep geometry in native screen points.
    if !unsafe { homeworkbook_place_macos_window(window.ns_window()?) } {
        window.center()?;
    }
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn configure_main_window(window: &WebviewWindow) -> tauri::Result<()> {
    let monitor = window.current_monitor().ok().flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let outer = window.outer_size()?;
        let inner = window.inner_size()?;
        let frame = PhysicalSize::new(outer.width.saturating_sub(inner.width), outer.height.saturating_sub(inner.height));
        let size = startup_size(area.size, monitor.scale_factor(), frame);
        // A fixed minimum must not force a small or scaled screen toward full screen.
        window.set_min_size(Some(LogicalSize::new(size.width.min(980.0), size.height.min(650.0))))?;
        window.set_size(size)?;
        let outer = window.outer_size()?;
        window.set_position(centered_position(area.position, area.size, outer))?;
    } else {
        window.center()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_screen_uses_moderate_logical_size() {
        let size = startup_size(PhysicalSize::new(2560, 1400), 1.0, PhysicalSize::new(16, 39));
        assert_eq!(size, LogicalSize::new(1200.0, 800.0));
    }

    #[test]
    fn small_and_scaled_screens_keep_space_for_window_frame() {
        for (width, height, scale) in [(1366, 728, 1.0), (1920, 1040, 1.5), (1920, 1040, 2.0)] {
            let frame = PhysicalSize::new(16, 39);
            let size = startup_size(PhysicalSize::new(width, height), scale, frame);
            assert!(size.width * scale + frame.width as f64 <= width as f64 * 0.85 + 0.01);
            assert!(size.height * scale + frame.height as f64 <= height as f64 * 0.85 + 0.01);
        }
    }

    #[test]
    fn centering_respects_taskbar_offset_and_negative_monitor_coordinates() {
        assert_eq!(
            centered_position(PhysicalPosition::new(48, 0), PhysicalSize::new(1872, 1080), PhysicalSize::new(1200, 800)),
            PhysicalPosition::new(384, 140),
        );
        assert_eq!(
            centered_position(PhysicalPosition::new(-1920, -1080), PhysicalSize::new(1920, 1040), PhysicalSize::new(1200, 800)),
            PhysicalPosition::new(-1560, -960),
        );
    }
}
