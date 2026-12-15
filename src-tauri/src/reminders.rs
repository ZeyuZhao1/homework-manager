use crate::db::AppState;
use chrono::{DateTime, Local, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const PLANNED_START_FIELD: &str = "homeworkbook.planned_start_at";
#[cfg(target_os = "macos")]
const PENDING_LIMIT: usize = 48;
#[cfg(not(target_os = "macos"))]
const RETRY_DELAY: Duration = Duration::from_secs(30);
const MAX_CONFIG_BYTES: u64 = 64 * 1024;
static REMINDERS_LOCK: Mutex<()> = Mutex::new(());

#[cfg(target_os = "macos")]
struct ReminderRefill(tokio::sync::watch::Sender<Option<tokio::time::Instant>>);

#[cfg(target_os = "macos")]
fn set_refill(app: &AppHandle, delay: Option<Duration>) {
    if let Some(refill) = app.try_state::<ReminderRefill>() {
        refill.0.send_replace(delay.map(|delay| {
            tokio::time::Instant::now() + delay.min(Duration::from_secs(30 * 86_400))
        }));
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ReminderSettings {
    on_start: bool,
    due_minutes: Option<i64>,
    show_title: bool,
}

impl ReminderSettings {
    fn enabled(&self) -> bool {
        self.on_start || self.due_minutes.is_some()
    }

    fn validate(&self) -> Result<(), String> {
        if let Some(minutes) = self.due_minutes {
            if !matches!(minutes, 15 | 60 | 1440) {
                return Err("请选择支持的截止提醒时间".into());
            }
        }
        Ok(())
    }
}

#[derive(Default, Deserialize, Serialize)]
struct LocalConfig {
    settings: ReminderSettings,
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    #[serde(default)]
    delivered: std::collections::BTreeMap<String, i64>,
}

#[derive(Serialize)]
pub struct ReminderResult {
    settings: ReminderSettings,
    mode: &'static str,
    permission: &'static str,
    scheduled: usize,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
struct Reminder {
    id: String,
    timestamp: i64,
    body: String,
}

struct ScheduledAssignment {
    id: String,
    title: String,
    status: String,
    start: Option<String>,
    due: Option<String>,
    due_zone: Option<String>,
}

fn timestamp(raw: &str) -> Option<i64> {
    // Assignment deadlines may already carry an explicit offset.
    if let Ok(value) = DateTime::parse_from_rfc3339(raw) {
        return Some(value.timestamp());
    }
    let value = ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M"]
        .iter()
        .find_map(|format| NaiveDateTime::parse_from_str(raw, format).ok())?;
    Local
        .from_local_datetime(&value)
        .earliest()
        .map(|date| date.timestamp())
}

fn message(kind: &str, title: &str, show_title: bool) -> String {
    let label = if kind == "start" {
        "已到作业的计划开始时间。"
    } else {
        "有作业即将截止。"
    };
    let title: String = title
        .chars()
        .filter(|char| !char.is_control())
        .take(100)
        .collect();
    if show_title && !title.trim().is_empty() {
        format!("{label} {}", title.trim())
    } else {
        label.into()
    }
}

fn build_reminders(
    records: impl IntoIterator<Item = ScheduledAssignment>,
    settings: &ReminderSettings,
    earliest: i64,
) -> Vec<Reminder> {
    let mut result = Vec::new();
    for item in records {
        if item.status == "submitted" {
            continue;
        }
        let start = item.start.as_deref().and_then(timestamp);
        let due = item.due.as_deref().and_then(|value| crate::deadline::timestamp(value, item.due_zone.as_deref()));
        let start_reminder =
            start.filter(|_| settings.on_start && matches!(item.status.as_str(), "todo" | "doing"));
        let due_reminder = due
            .zip(settings.due_minutes)
            .map(|(due, minutes)| due - minutes * 60);
        for (kind, candidate) in [("start", start_reminder), ("due", due_reminder)] {
            if let Some(time) = candidate.filter(|time| *time >= earliest) {
                let uid = Uuid::new_v5(
                    &Uuid::NAMESPACE_OID,
                    format!("{kind}:{}", item.id).as_bytes(),
                );
                result.push(Reminder {
                    id: format!("homeworkbook.assignment-reminder.{uid}"),
                    timestamp: time,
                    body: message(kind, &item.title, settings.show_title),
                });
            }
        }
    }
    result.sort_unstable_by(|a, b| (a.timestamp, &a.id).cmp(&(b.timestamp, &b.id)));
    result
}

fn pending_records(
    app: &AppHandle,
    settings: &ReminderSettings,
    earliest: i64,
) -> Result<Vec<Reminder>, String> {
    let state = app.try_state::<AppState>().ok_or("作业数据尚未准备好")?;
    let conn = state.db.lock().map_err(|_| "无法读取本机作业数据")?;
    let mut query = conn
        .prepare(
            "SELECT a.id,a.title,a.status,p.field_value,a.due_at,z.field_value FROM assignments a
        JOIN courses c ON c.id=a.course_id JOIN semesters s ON s.id=c.semester_id
        LEFT JOIN assignment_custom_fields z ON z.assignment_id=a.id AND z.field_key=?2
        LEFT JOIN assignment_custom_fields p ON p.assignment_id=a.id AND p.field_key=?1
        WHERE s.archived=0 AND a.trashed_at IS NULL AND a.status <> 'submitted' AND (a.due_at IS NOT NULL OR p.field_value IS NOT NULL)",
        )
        .map_err(|_| "无法读取作业提醒时间")?;
    let records = query
        .query_map([PLANNED_START_FIELD, crate::deadline::ZONE_FIELD], |row| {
            Ok(ScheduledAssignment {
                id: row.get(0)?,
                title: row.get(1)?,
                status: row.get(2)?,
                start: row.get(3)?,
                due: row.get(4)?,
                due_zone: row.get(5)?,
            })
        })
        .map_err(|_| "无法读取作业提醒时间")?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "无法读取作业提醒时间")?;
    drop(query);
    drop(conn);
    Ok(build_reminders(records, settings, earliest))
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|_| "无法找到本机配置目录")?
        .join("assignment-reminders.json"))
}

fn load_config(path: &Path) -> Result<Option<LocalConfig>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取本机提醒设置".into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取本机提醒设置")?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err("本机提醒设置超出大小限制".into());
    }
    let config: LocalConfig = serde_json::from_slice(&bytes).map_err(|_| "本机提醒设置格式无效")?;
    config.settings.validate()?;
    Ok(Some(config))
}

fn save_config(path: &Path, config: &LocalConfig) -> Result<(), String> {
    let bytes = serde_json::to_vec(config).map_err(|_| "无法保存本机提醒设置")?;
    crate::service_config::atomic_write(path, &bytes)
}

#[cfg(target_os = "macos")]
extern "C" {
    fn homeworkbook_reminders_permission(request: bool) -> std::ffi::c_int;
    fn homeworkbook_reminders_update(json: *const std::ffi::c_char) -> std::ffi::c_int;
}

#[cfg(target_os = "macos")]
fn permission(request: bool) -> Result<(&'static str, &'static str), String> {
    match unsafe { homeworkbook_reminders_permission(request) } {
        -1 => Ok(("unavailable", "unknown")),
        0 => Ok(("system", "unknown")),
        1 => Ok(("system", "granted")),
        2 => Ok(("system", "denied")),
        _ => Err("无法读取 macOS 通知权限，请在系统设置中检查通知权限后重试".into()),
    }
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn permission(_request: bool) -> Result<(&'static str, &'static str), String> {
    Ok(("while_running", "not_required"))
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
fn permission(_request: bool) -> Result<(&'static str, &'static str), String> {
    Ok(("unavailable", "unknown"))
}

#[cfg(target_os = "macos")]
fn schedule(
    app: &AppHandle,
    _path: &Path,
    config: &mut LocalConfig,
    granted: bool,
) -> Result<usize, String> {
    let mut future = if config.settings.enabled() && granted {
        pending_records(app, &config.settings, Local::now().timestamp() + 1)?
    } else {
        Vec::new()
    };
    // macOS delivers queued notifications on its own. Only wake the app when
    // there is another reminder waiting for a slot to become available.
    let refill_at = refill_after(&future, Local::now().timestamp());
    future.truncate(PENDING_LIMIT);
    let json = std::ffi::CString::new(serde_json::to_vec(&future).map_err(|_| "无法生成通知内容")?)
        .map_err(|_| "通知内容格式无效")?;
    match unsafe { homeworkbook_reminders_update(json.as_ptr()) } {
        0 => {
            set_refill(app, refill_at.or_else(|| {
                (config.settings.enabled() && !granted).then_some(Duration::from_secs(900))
            }));
            Ok(future.len())
        }
        _ => Err("系统通知安排失败，请检查系统通知设置后重试".into()),
    }
}

#[cfg(target_os = "macos")]
fn refill_after(future: &[Reminder], now: i64) -> Option<Duration> {
    const REFILL_BATCH: usize = 8;
    const SCHEDULING_MARGIN: i64 = 30;
    let next = future.get(PENDING_LIMIT)?;
    // Let several slots free up if the next unscheduled reminder is far enough away.
    let released = future[..REFILL_BATCH].iter().rev()
        .find(|item| item.timestamp < next.timestamp.saturating_sub(SCHEDULING_MARGIN))
        .unwrap_or(&future[0]);
    let seconds = released.timestamp - now + 1;
    Some(Duration::from_secs(seconds.max(1) as u64))
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn schedule(
    app: &AppHandle,
    path: &Path,
    config: &mut LocalConfig,
    _granted: bool,
) -> Result<usize, String> {
    if !config.settings.enabled() {
        return Ok(0);
    }
    let now = Local::now().timestamp();
    let earliest = now - 5 * 60;
    let reminders = pending_records(app, &config.settings, earliest)?;
    let mut changed = false;
    config.delivered.retain(|_, fired| {
        let keep = *fired >= earliest;
        changed |= !keep;
        keep
    });
    let mut failed = false;
    for item in reminders.iter().filter(|item| item.timestamp <= now) {
        if config.delivered.get(&item.id) == Some(&item.timestamp) {
            continue;
        }
        let mut notification = notify_rust::Notification::new();
        notification
            .appname("作业簿")
            .summary("作业簿")
            .body(&item.body);
        match notification.show() {
            Ok(_) => {
                config.delivered.insert(item.id.clone(), item.timestamp);
                changed = true;
            }
            Err(_) => failed = true,
        }
    }
    if changed {
        save_config(path, config)?;
    }
    if failed {
        return Err("无法发送系统通知，请检查桌面通知服务后重试".into());
    }
    Ok(reminders.iter().filter(|item| item.timestamp > now).count())
}

#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
fn schedule(
    _app: &AppHandle,
    _path: &Path,
    _config: &mut LocalConfig,
    _granted: bool,
) -> Result<usize, String> {
    Ok(0)
}

fn reconcile(app: &AppHandle, inspect_permission: bool) -> Result<ReminderResult, String> {
    let _guard = REMINDERS_LOCK.lock().map_err(|_| "无法读取本机提醒状态")?;
    let result = reconcile_locked(app, inspect_permission);
    #[cfg(target_os = "macos")]
    if result.is_err() {
        set_refill(app, Some(Duration::from_secs(60)));
    }
    result
}

fn reconcile_locked(app: &AppHandle, inspect_permission: bool) -> Result<ReminderResult, String> {
    let path = config_path(app)?;
    let stored = load_config(&path)?;
    let is_missing = stored.is_none();
    let mut config = stored.unwrap_or_default();
    if is_missing && !inspect_permission {
        #[cfg(target_os = "macos")]
        set_refill(app, None);
        return Ok(ReminderResult {
            settings: config.settings,
            mode: "preview",
            permission: "unknown",
            scheduled: 0,
        });
    }
    let (mode, access) = permission(false)?;
    let scheduled = if !is_missing && mode != "unavailable" {
        schedule(app, &path, &mut config, access == "granted")?
    } else {
        #[cfg(target_os = "macos")]
        set_refill(app, None);
        0
    };
    Ok(ReminderResult {
        settings: config.settings,
        mode,
        permission: access,
        scheduled,
    })
}

fn update_settings(app: &AppHandle, settings: ReminderSettings) -> Result<ReminderResult, String> {
    settings.validate()?;
    let _guard = REMINDERS_LOCK.lock().map_err(|_| "无法写入本机提醒设置")?;
    let path = config_path(app)?;
    let mut config = load_config(&path)?.unwrap_or_default();
    let (mode, access) = permission(settings.enabled())?;
    if settings.enabled() && (mode == "unavailable" || (mode == "system" && access != "granted")) {
        return Err("请在系统设置中允许作业簿发送通知。提醒设置未更改。".into());
    }
    config.settings = settings;
    save_config(&path, &config)?;
    let scheduled = if mode == "unavailable" {
        0
    } else {
        let result = schedule(app, &path, &mut config, access == "granted");
        #[cfg(target_os = "macos")]
        if result.is_err() {
            set_refill(app, Some(Duration::from_secs(60)));
        }
        result?
    };
    Ok(ReminderResult {
        settings: config.settings,
        mode,
        permission: access,
        scheduled,
    })
}

#[tauri::command]
pub async fn get_assignment_reminders(app: AppHandle) -> Result<ReminderResult, String> {
    tauri::async_runtime::spawn_blocking(move || reconcile(&app, true))
        .await
        .map_err(|_| "无法读取本机提醒设置")?
}

#[tauri::command]
pub async fn refresh_assignment_reminders(app: AppHandle) -> Result<ReminderResult, String> {
    tauri::async_runtime::spawn_blocking(move || reconcile(&app, false))
        .await
        .map_err(|_| "无法刷新本机提醒")?
}

#[tauri::command]
pub async fn save_assignment_reminders(
    app: AppHandle,
    settings: ReminderSettings,
) -> Result<ReminderResult, String> {
    tauri::async_runtime::spawn_blocking(move || update_settings(&app, settings))
        .await
        .map_err(|_| "无法更新本机提醒")?
}

#[cfg(not(target_os = "macos"))]
pub fn start_runtime(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(RETRY_DELAY).await;
            let _ = refresh_assignment_reminders(app.clone()).await;
        }
    });
}

#[cfg(target_os = "macos")]
pub fn start_runtime(app: &AppHandle) {
    let (sender, mut refill) = tokio::sync::watch::channel(None);
    app.manage(ReminderRefill(sender));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let next = *refill.borrow_and_update();
            if let Some(when) = next {
                match tokio::time::timeout_at(when, refill.changed()).await {
                    Ok(Ok(())) => (),
                    Ok(Err(_)) => break,
                    Err(_) => {
                        let _ = refresh_assignment_reminders(app.clone()).await;
                    }
                }
            } else if refill.changed().await.is_err() {
                break;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn only_refills_when_a_notification_is_waiting_for_a_slot() {
        let now = 1_000;
        let future: Vec<_> = (0..=PENDING_LIMIT).map(|index| Reminder {
            id: index.to_string(),
            timestamp: 1_120 + index as i64,
            body: String::new(),
        }).collect();
        assert_eq!(refill_after(&[], now), None);
        assert_eq!(refill_after(&future[..PENDING_LIMIT], now), None);
        assert_eq!(refill_after(&future, now), Some(Duration::from_secs(128)));
        let clustered: Vec<_> = future.into_iter().map(|item| Reminder {
            timestamp: 1_120,
            ..item
        }).collect();
        assert_eq!(refill_after(&clustered, now), Some(Duration::from_secs(121)));
        assert_eq!(refill_after(&clustered, 1_130), Some(Duration::from_secs(1)));
    }

    #[test]
    fn rescheduling_preserves_identity_and_submitted_items_are_filtered() {
        let settings = ReminderSettings {
            on_start: true,
            due_minutes: Some(60),
            show_title: false,
        };
        let record = |status: &str, date: &str| ScheduledAssignment {
            id: "assignment".into(),
            title: "Private title".into(),
            status: status.into(),
            start: Some(date.into()),
            due: Some("2040-06-03T08:00:00Z".into()),
            due_zone: None,
        };
        let initial = build_reminders([record("todo", "2040-06-01T06:00:00Z")], &settings, 0);
        let moved = build_reminders([record("doing", "2040-06-01T07:00:00Z")], &settings, 0);
        assert_eq!(initial.len(), 2);
        assert_eq!(initial[0].id, moved[0].id);
        assert_eq!(moved[0].timestamp - initial[0].timestamp, 3600);
        assert!(initial
            .iter()
            .all(|event| !event.body.contains("Private title")));
        let ready = build_reminders([record("done", "2040-06-01T06:00:00Z")], &settings, 0);
        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].id, initial[1].id);
        assert!(
            build_reminders([record("submitted", "2040-06-01T06:00:00Z")], &settings, 0).is_empty()
        );
    }
}
