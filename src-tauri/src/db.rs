use rusqlite::{params, Connection, OptionalExtension, MAIN_DB};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf, sync::Mutex};
use tauri::{Manager, State};
use uuid::Uuid;

pub struct AppState {
    pub db: Mutex<Connection>,
    pub modules_dir: PathBuf,
    pub(crate) restore_preview: Mutex<Option<PreparedRestore>>,
}

#[cfg(target_os = "macos")]
impl AppState {
    pub(crate) fn trim_idle_caches(&self, still_idle: impl FnOnce() -> bool) {
        if let Ok(conn) = self.db.lock() {
            if !still_idle() {
                return;
            }
            conn.flush_prepared_statement_cache();
            let _ = conn.release_memory();
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Semester {
    pub id: String,
    pub name: String,
    pub source_root: String,
    #[serde(default)]
    pub archived: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Course {
    pub id: String,
    pub semester_id: String,
    pub name: String,
    pub code: String,
    pub folder_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Assignment {
    pub id: String,
    pub course_id: String,
    pub title: String,
    pub description: String,
    pub due_at: Option<String>,
    pub status: String,
    pub submission_label: String,
    pub submission_url: String,
    pub submission_notes: String,
    pub source_name: String,
    pub source_text: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub custom_fields: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommonFile {
    pub course_id: String,
    pub file_id: String,
    pub kind: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileAsset {
    pub id: String,
    pub path: String,
    pub missing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub cloud_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive_resource_key: Option<String>,
    #[serde(default)]
    pub drive_unavailable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileLink {
    pub id: String,
    pub assignment_id: String,
    pub file_id: String,
    pub role: String,
    pub page: String,
    pub chapter: String,
    pub problem: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModuleFileLink {
    pub id: String,
    pub module_id: String,
    pub owner_type: String,
    pub owner_id: String,
    pub owner_label: String,
    pub file_id: String,
    pub role: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenameEvent {
    pub id: String,
    pub file_id: String,
    pub old_path: String,
    pub new_path: String,
    pub changed_at: String,
    pub undone_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileHistoryEvent {
    pub id: String,
    pub file_id: String,
    pub link_id: String,
    pub assignment_id: String,
    pub assignment_title: String,
    pub event_type: String,
    pub path: String,
    pub details: String,
    pub file_size: Option<i64>,
    pub modified_at_ms: Option<i64>,
    pub occurred_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub theme: String,
    pub naming_template: String,
    #[serde(default)]
    pub drive_desktop_root: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub semesters: Vec<Semester>,
    pub courses: Vec<Course>,
    pub assignments: Vec<Assignment>,
    pub files: Vec<FileAsset>,
    pub links: Vec<FileLink>,
    pub module_file_links: Vec<ModuleFileLink>,
    pub common_files: Vec<CommonFile>,
    pub renames: Vec<RenameEvent>,
    pub file_history: Vec<FileHistoryEvent>,
    pub settings: Settings,
    pub recent_values: HashMap<String, Vec<String>>,
}

pub fn now() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

pub fn id_or_new(id: &str) -> String {
    if id.trim().is_empty() { Uuid::new_v4().to_string() } else { id.to_owned() }
}

pub fn init(app: &tauri::AppHandle) -> Result<AppState, String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    let modules_dir = data_dir.join("modules");
    std::fs::create_dir_all(&modules_dir).map_err(|e| e.to_string())?;
    let path = data_dir.join("homework.db");
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    let schema_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if schema_version > crate::assignment_workflow::SCHEMA_VERSION { return Err("数据库由较新版本创建，请升级应用".into()); }
    conn.execute_batch(
        "PRAGMA foreign_keys=ON;
         PRAGMA journal_mode=WAL;
         PRAGMA journal_size_limit=1048576;
         PRAGMA wal_autocheckpoint=100;
         CREATE TABLE IF NOT EXISTS semesters (id TEXT PRIMARY KEY, name TEXT NOT NULL, source_root TEXT NOT NULL DEFAULT '');
         CREATE TABLE IF NOT EXISTS courses (id TEXT PRIMARY KEY, semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE CASCADE, name TEXT NOT NULL, code TEXT NOT NULL DEFAULT '', folder_path TEXT NOT NULL DEFAULT '');
         CREATE TABLE IF NOT EXISTS assignments (id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', due_at TEXT, status TEXT NOT NULL DEFAULT 'todo', submission_label TEXT NOT NULL DEFAULT '', submission_url TEXT NOT NULL DEFAULT '', submission_notes TEXT NOT NULL DEFAULT '', source_name TEXT NOT NULL DEFAULT '', source_text TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS assignments_by_course_due ON assignments(course_id, due_at);
         CREATE TABLE IF NOT EXISTS file_assets (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE);
         CREATE TABLE IF NOT EXISTS assignment_files (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE, file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, role TEXT NOT NULL, page TEXT NOT NULL DEFAULT '', chapter TEXT NOT NULL DEFAULT '', problem TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '');
         CREATE INDEX IF NOT EXISTS assignment_files_by_assignment ON assignment_files(assignment_id);
         CREATE TABLE IF NOT EXISTS rename_history (id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, old_path TEXT NOT NULL, new_path TEXT NOT NULL, file_size INTEGER NOT NULL, modified_at_ms INTEGER NOT NULL, changed_at TEXT NOT NULL, undone_at TEXT);
         CREATE TABLE IF NOT EXISTS file_history (id TEXT PRIMARY KEY, file_id TEXT NOT NULL, link_id TEXT NOT NULL DEFAULT '', assignment_id TEXT NOT NULL DEFAULT '', assignment_title TEXT NOT NULL DEFAULT '', event_type TEXT NOT NULL, path TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', file_size INTEGER, modified_at_ms INTEGER, occurred_at TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS file_history_by_file_time ON file_history(file_id, occurred_at DESC);
         CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS recent_values (field TEXT NOT NULL, value TEXT NOT NULL, used_at TEXT NOT NULL, PRIMARY KEY(field,value));
         CREATE TABLE IF NOT EXISTS assignment_custom_fields (assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE, field_key TEXT NOT NULL, field_value TEXT NOT NULL, PRIMARY KEY(assignment_id,field_key));
         CREATE TABLE IF NOT EXISTS common_files (course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE, file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, kind TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(course_id,file_id));
         CREATE TABLE IF NOT EXISTS module_states (module_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS module_file_links (id TEXT PRIMARY KEY, module_id TEXT NOT NULL, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, owner_label TEXT NOT NULL DEFAULT '', file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'reference', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(module_id,owner_type,owner_id,file_id,role));
         CREATE INDEX IF NOT EXISTS module_file_links_by_owner ON module_file_links(module_id,owner_type,owner_id);
         "
    ).map_err(|e| e.to_string())?;
    create_history_indexes(&conn)?;
    crate::import_sync::initialize(&conn)?;

    let count: i64 = conn.query_row("SELECT COUNT(*) FROM semesters", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if count == 0 {
        let root = PathBuf::from(r"D:\share\University\Year 1 Fall");
        let use_legacy_root = cfg!(windows) && root.is_dir();
        let semester_id = Uuid::new_v4().to_string();
        conn.execute("INSERT INTO semesters(id,name,source_root) VALUES (?1,'2026 秋季',?2)", params![semester_id, if use_legacy_root { root.to_string_lossy().to_string() } else { String::new() }]).map_err(|e| e.to_string())?;
        for folder in ["思政", "Calculus", "Earth Science", "Linear Algebra", "Physics"] {
            let path = root.join(folder);
            if use_legacy_root && path.is_dir() {
                let code = match folder { "Calculus" => "MA117", "Linear Algebra" => "MA113", "Physics" => "PHY105", _ => "" };
                conn.execute("INSERT INTO courses(id,semester_id,name,code,folder_path) VALUES (?1,?2,?3,?4,?5)", params![Uuid::new_v4().to_string(), semester_id, folder, code, path.to_string_lossy().to_string()]).map_err(|e| e.to_string())?;
            }
        }
    }
    #[cfg(windows)]
    for (folder,code) in [("Calculus","MA117"),("Linear Algebra","MA113"),("Physics","PHY105")] {
        let course_path = PathBuf::from(r"D:\share\University\Year 1 Fall").join(folder).to_string_lossy().to_string();
        conn.execute("UPDATE courses SET code=?1 WHERE name=?2 AND code='' AND folder_path=?3", params![code,folder,course_path]).map_err(|e| e.to_string())?;
    }
    conn.execute("UPDATE settings SET value='{course_code}-{material}-hw-{scope}' WHERE key='naming_template' AND value IN ('{course}-{assignment}-{role}-v{version}','{course_code}-{material}-hw-{sections}')", []).map_err(|e| e.to_string())?;
    conn.execute_batch("INSERT OR IGNORE INTO recent_values(field,value,used_at) SELECT 'title',trim(title),updated_at FROM assignments WHERE trim(title)<>'';
        INSERT OR IGNORE INTO recent_values(field,value,used_at) SELECT 'submission_label',trim(submission_label),updated_at FROM assignments WHERE trim(submission_label)<>'';
        INSERT OR IGNORE INTO recent_values(field,value,used_at) SELECT 'submission_url',trim(submission_url),updated_at FROM assignments WHERE trim(submission_url)<>'';
        INSERT OR IGNORE INTO recent_values(field,value,used_at) SELECT 'submission_notes',trim(submission_notes),updated_at FROM assignments WHERE trim(submission_notes)<>'';").map_err(|e| e.to_string())?;
    prune_unused_files(&conn)?;
    crate::modules::initialize(&conn, &data_dir)?;
    crate::sync::migrate(&conn)?;
    crate::assignment_workflow::migrate(&conn)?;
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    crate::course_paths::migrate(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(AppState { db: Mutex::new(conn), modules_dir, restore_preview: Mutex::new(None) })
}

pub fn prune_unused_files(conn: &Connection) -> Result<(), String> {
    conn.execute("DELETE FROM file_assets WHERE id NOT IN (SELECT file_id FROM assignment_files) AND id NOT IN (SELECT file_id FROM module_file_links) AND id NOT IN (SELECT file_id FROM rename_history) AND id NOT IN (SELECT file_id FROM common_files) AND id NOT IN (SELECT file_id FROM file_history)", []).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn setting(conn: &Connection, key: &str, fallback: &str) -> Result<String, String> {
    Ok(conn.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0)).optional().map_err(|e| e.to_string())?.unwrap_or_else(|| fallback.to_owned()))
}

pub fn current_settings(conn: &Connection) -> Result<Settings, String> {
    Ok(Settings {
        theme: setting(conn, "theme", "light")?,
        naming_template: setting(conn, "naming_template", "{course_code}-{material}-hw-{scope}")?,
        drive_desktop_root: Some(setting(conn, crate::course_paths::DRIVE_ROOT_KEY, "")?),
    })
}

pub fn course_identifiers(conn: &Connection) -> Result<Vec<(String,String,String)>, String> {
    conn.prepare("SELECT id,name,code FROM courses ORDER BY name,code").map_err(|e| e.to_string())?
        .query_map([], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn load_snapshot(app: tauri::AppHandle, check_files: Option<bool>) -> Result<Snapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = crate::initialize_app(&app)?;
        read_snapshot(&state, check_files.unwrap_or(true))
    }).await.map_err(|_| "读取作业数据的任务意外退出")?
}

static SNAPSHOT_READS: Mutex<()> = Mutex::new(());
const SNAPSHOT_FILE_PATH: &str = "CASE
    WHEN f.path LIKE 'cloud://%' AND s.drive_id IS NULL AND s.course_path LIKE 'course://%' THEN s.course_path
    WHEN f.path LIKE 'cloud://%' AND s.drive_id IS NULL AND s.drive_path LIKE 'drive://%' THEN s.drive_path
    ELSE f.path END";

fn read_snapshot(state: &AppState, check_files: bool) -> Result<Snapshot, String> {
    let _file_checks = if check_files { Some(SNAPSHOT_READS.lock().map_err(|_| "无法读取文件状态")?) } else { None };
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    crate::modules::before_snapshot(&mut conn)?;
    let semesters = conn.prepare("SELECT id,name,source_root,archived FROM semesters ORDER BY archived,name DESC,id").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(Semester { id: r.get(0)?, name: r.get(1)?, source_root: r.get(2)?, archived: r.get(3)? })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let courses = conn.prepare("SELECT id,semester_id,name,code,folder_path FROM courses ORDER BY name").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(Course { id:r.get(0)?, semester_id:r.get(1)?, name:r.get(2)?, code:r.get(3)?, folder_path:r.get(4)? })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let mut assignments = conn.prepare("SELECT id,course_id,title,description,due_at,status,submission_label,submission_url,submission_notes,source_name,source_text,created_at,updated_at FROM assignments WHERE trashed_at IS NULL ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END,due_at,title").map_err(|e| e.to_string())?
        .query_map([], assignment_row).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let mut custom_fields: HashMap<String,HashMap<String,String>> = HashMap::new();
    let mut stmt = conn.prepare("SELECT assignment_id,field_key,field_value FROM assignment_custom_fields").map_err(|e| e.to_string())?;
    for row in stmt.query_map([], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).map_err(|e| e.to_string())? {
        let (id,key,value) = row.map_err(|e| e.to_string())?;
        custom_fields.entry(id).or_default().insert(key,value);
    }
    drop(stmt);
    for assignment in &mut assignments { assignment.custom_fields = custom_fields.remove(&assignment.id).unwrap_or_default(); }
    let mut files = conn.prepare(&format!("SELECT f.id,{SNAPSHOT_FILE_PATH},s.name,s.cloud_version IS NOT NULL,s.drive_id,s.drive_resource_key,coalesce(s.drive_unavailable,0),s.mime FROM file_assets f LEFT JOIN sync_files s ON s.id=f.id ORDER BY f.path")).map_err(|e| e.to_string())?
        .query_map([], |r| { let path: String = r.get(1)?; Ok(FileAsset { id:r.get(0)?, missing: false, path, name:r.get(2)?, cloud_available:r.get(3)?, drive_id:r.get(4)?, drive_resource_key:r.get(5)?, drive_unavailable:r.get(6)?, mime:r.get(7)? }) }).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let course_roots: HashMap<_, _> = courses.iter().map(|course| (course.id.as_str(), &course.folder_path)).collect();
    let drive_root = setting(&conn, crate::course_paths::DRIVE_ROOT_KEY, "")?;
    let resolve = |path: &str| crate::course_paths::resolve_reference(path, || Ok(drive_root.clone()), |id| {
        course_roots.get(id).map(|root| (*root).clone()).ok_or("文件所属课程不存在".into())
    });
    let local_paths: HashMap<_, _> = files.iter_mut().filter_map(|file| {
        let stored = file.path.clone();
        match resolve(&stored) {
            Ok((path, root)) => {
                file.path = path;
                if file.path.starts_with("cloud://") { file.missing = true; }
                (check_files && !file.path.starts_with("gdrive:") && !file.missing)
                    .then(|| (file.id.clone(), (stored, root)))
            }
            Err(_) => { file.missing = true; None }
        }
    }).collect();
    let links = conn.prepare("SELECT l.id,l.assignment_id,l.file_id,l.role,l.page,l.chapter,l.problem,l.note FROM assignment_files l JOIN assignments a ON a.id=l.assignment_id WHERE a.trashed_at IS NULL").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(FileLink { id:r.get(0)?,assignment_id:r.get(1)?,file_id:r.get(2)?,role:r.get(3)?,page:r.get(4)?,chapter:r.get(5)?,problem:r.get(6)?,note:r.get(7)? })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let module_file_links = conn.prepare("SELECT id,module_id,owner_type,owner_id,owner_label,file_id,role,note FROM module_file_links ORDER BY owner_label,created_at").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(ModuleFileLink { id:r.get(0)?,module_id:r.get(1)?,owner_type:r.get(2)?,owner_id:r.get(3)?,owner_label:r.get(4)?,file_id:r.get(5)?,role:r.get(6)?,note:r.get(7)? })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let common_files = conn.prepare("SELECT course_id,file_id,kind,label FROM common_files ORDER BY kind,label").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(CommonFile { course_id:r.get(0)?, file_id:r.get(1)?, kind:r.get(2)?, label:r.get(3)? })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let mut renames = conn.prepare("SELECT id,file_id,old_path,new_path,changed_at,undone_at FROM rename_history ORDER BY changed_at DESC LIMIT 100").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(RenameEvent { id:r.get(0)?,file_id:r.get(1)?,old_path:r.get(2)?,new_path:r.get(3)?,changed_at:r.get(4)?,undone_at:r.get(5)? })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    for rename in &mut renames {
        rename.old_path = resolve(&rename.old_path).map(|(path, _)| path).unwrap_or_else(|_| rename.old_path.clone());
        rename.new_path = resolve(&rename.new_path).map(|(path, _)| path).unwrap_or_else(|_| rename.new_path.clone());
    }
    let mut recent_values: HashMap<String,Vec<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT field,value FROM (SELECT field,value,used_at,rowid,row_number() OVER (PARTITION BY field ORDER BY used_at DESC,rowid DESC) AS rank FROM recent_values) WHERE rank <= 12 ORDER BY used_at DESC,rowid DESC").map_err(|e| e.to_string())?;
        for row in stmt.query_map([], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).map_err(|e| e.to_string())? {
            let (field,value) = row.map_err(|e| e.to_string())?;
            recent_values.entry(field).or_default().push(value);
        }
    }
    let settings = current_settings(&conn)?;
    drop(conn);

    // A slow disk or a disconnected network mount must not hold up unrelated writes.
    let observed_files: Vec<_> = files.iter_mut().filter_map(|file| {
        let (stored, root) = local_paths.get(&file.id)?;
        if !crate::course_paths::resolved_within_root(root.as_deref(), &file.path) {
            file.missing = true;
            return None;
        }
        let metadata = std::fs::metadata(&file.path).ok().filter(|metadata| metadata.is_file());
        file.missing = metadata.is_none();
        let metadata = metadata?;
        let modified = metadata.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
        Some((file.id.clone(), file.path.clone(), stored, root, (metadata.len() as i64, modified.as_millis() as i64)))
    }).collect();
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    for (file_id, resolved, stored, root, current) in observed_files {
        let previous = conn.query_row("SELECT file_size,modified_at_ms FROM file_history WHERE file_id=?1 AND file_size IS NOT NULL AND modified_at_ms IS NOT NULL ORDER BY occurred_at DESC,rowid DESC LIMIT 1",
            [&file_id], |r| Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?))).optional().map_err(|e| e.to_string())?;
        let (event, detail) = match previous {
            None => ("tracking_started", "开始记录文件大小和修改时间".to_owned()),
            Some(old) if old != current => ("content_changed", format!("文件状态发生变化（原大小 {} 字节）",old.0)),
            _ => continue,
        };
        let stored_now = conn.query_row(&format!("SELECT {SNAPSHOT_FILE_PATH} FROM file_assets f LEFT JOIN sync_files s ON s.id=f.id WHERE f.id=?1"), [&file_id], |r| r.get::<_,String>(0)).optional().map_err(|e| e.to_string())?;
        let current_path = crate::course_paths::resolve_reference(stored, || {
            setting(&conn, crate::course_paths::DRIVE_ROOT_KEY, "")
        }, |id| {
            conn.query_row("SELECT folder_path FROM courses WHERE id=?1", [id], |row| row.get(0)).map_err(|error| error.to_string())
        });
        if stored_now.as_ref() != Some(stored) || !current_path.is_ok_and(|(path, current_root)| path == resolved && &current_root == root) { continue; }
        conn.execute("INSERT INTO file_history(id,file_id,event_type,path,details,file_size,modified_at_ms,occurred_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![Uuid::new_v4().to_string(), file_id, event, resolved, detail, current.0, current.1, now()]).map_err(|e| e.to_string())?;
    }
    let file_history = conn.prepare("SELECT id,file_id,link_id,assignment_id,assignment_title,event_type,path,details,file_size,modified_at_ms,occurred_at FROM file_history ORDER BY occurred_at DESC,rowid DESC LIMIT 1000").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(FileHistoryEvent { id:r.get(0)?,file_id:r.get(1)?,link_id:r.get(2)?,assignment_id:r.get(3)?,assignment_title:r.get(4)?,event_type:r.get(5)?,path:r.get(6)?,details:r.get(7)?,file_size:r.get(8)?,modified_at_ms:r.get(9)?,occurred_at:r.get(10)? })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    Ok(Snapshot { semesters,courses,assignments,files,links,module_file_links,common_files,renames,file_history,settings,recent_values })
}

fn create_history_indexes(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("CREATE INDEX IF NOT EXISTS file_history_by_time ON file_history(occurred_at);
        CREATE INDEX IF NOT EXISTS file_history_by_file_signature ON file_history(file_id,occurred_at)
        WHERE file_size IS NOT NULL AND modified_at_ms IS NOT NULL;
        CREATE INDEX IF NOT EXISTS file_history_by_assignment ON file_history(assignment_id,file_id);
        CREATE INDEX IF NOT EXISTS recent_values_by_field_time ON recent_values(field,used_at DESC);").map_err(|error| error.to_string())
}

#[tauri::command]
pub fn assignment_file_history(state: State<'_, AppState>, assignment_id: String) -> Result<Vec<FileHistoryEvent>, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    read_assignment_file_history(&conn, &assignment_id)
}

fn read_assignment_file_history(conn: &Connection, assignment_id: &str) -> Result<Vec<FileHistoryEvent>, String> {
    let mut statement = conn.prepare(
        "SELECT id,file_id,link_id,assignment_id,assignment_title,event_type,path,details,file_size,modified_at_ms,occurred_at
         FROM file_history WHERE file_id IN (
           SELECT file_id FROM assignment_files WHERE assignment_id=?1
           UNION SELECT file_id FROM file_history WHERE assignment_id=?1)
         ORDER BY occurred_at DESC,rowid DESC LIMIT 150",
    ).map_err(|error| error.to_string())?;
    let rows = statement.query_map([assignment_id], |row| Ok(FileHistoryEvent {
        id: row.get(0)?, file_id: row.get(1)?, link_id: row.get(2)?, assignment_id: row.get(3)?,
        assignment_title: row.get(4)?, event_type: row.get(5)?, path: row.get(6)?, details: row.get(7)?,
        file_size: row.get(8)?, modified_at_ms: row.get(9)?, occurred_at: row.get(10)?,
    })).map_err(|error| error.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())
}

#[derive(Serialize)]
pub struct FileHistoryPage {
    items: Vec<FileHistoryEvent>,
    next_before: Option<String>,
}

#[tauri::command]
pub fn file_history_page(state: State<'_, AppState>, file_id: String, before: Option<String>) -> Result<FileHistoryPage, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    read_file_history_page(&conn, &file_id, before.as_deref())
}

fn read_file_history_page(conn: &Connection, file_id: &str, before: Option<&str>) -> Result<FileHistoryPage, String> {
    let anchor = match before {
        Some(id) => Some(conn.query_row("SELECT occurred_at,rowid FROM file_history WHERE file_id=?1 AND id=?2", params![file_id,id],
            |row| Ok((row.get::<_,String>(0)?, row.get::<_,i64>(1)?))).optional().map_err(|error| error.to_string())?
            .ok_or("历史记录已变化，请重新打开文件历史")?),
        None => None,
    };
    let (time, row_id) = match &anchor { Some((time, row_id)) => (Some(time.as_str()), Some(*row_id)), None => (None, None) };
    let mut query = conn.prepare("SELECT id,file_id,link_id,assignment_id,assignment_title,event_type,path,details,file_size,modified_at_ms,occurred_at
        FROM file_history WHERE file_id=?1 AND (?2 IS NULL OR (occurred_at,rowid) < (?2,?3))
        ORDER BY occurred_at DESC,rowid DESC LIMIT 51").map_err(|error| error.to_string())?;
    let mut items = query.query_map(params![file_id,time,row_id], |r| Ok(FileHistoryEvent {
        id:r.get(0)?, file_id:r.get(1)?, link_id:r.get(2)?, assignment_id:r.get(3)?, assignment_title:r.get(4)?,
        event_type:r.get(5)?, path:r.get(6)?, details:r.get(7)?, file_size:r.get(8)?, modified_at_ms:r.get(9)?, occurred_at:r.get(10)?,
    })).map_err(|error| error.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|error| error.to_string())?;
    let next_before = if items.len() > 50 { items.truncate(50); items.last().map(|event| event.id.clone()) } else { None };
    Ok(FileHistoryPage { items, next_before })
}

pub(crate) fn create_generated_assignment(conn: &Connection, mut payload: Assignment) -> Result<String, String> {
    payload.id = id_or_new(&payload.id);
    if payload.title.trim().is_empty() || payload.course_id.trim().is_empty() { return Err("生成的作业缺少课程或标题".into()); }
    let timestamp = now();
    conn.execute("INSERT INTO assignments(id,course_id,title,description,due_at,status,submission_label,submission_url,submission_notes,source_name,source_text,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,'todo',?6,?7,?8,?9,?10,?11,?11)", params![payload.id,payload.course_id,payload.title.trim(),payload.description,payload.due_at,payload.submission_label,payload.submission_url,payload.submission_notes,payload.source_name,payload.source_text,timestamp]).map_err(|e| e.to_string())?;
    for (key,value) in &payload.custom_fields {
        conn.execute("INSERT INTO assignment_custom_fields(assignment_id,field_key,field_value) VALUES (?1,?2,?3)", params![payload.id,key,value]).map_err(|e| e.to_string())?;
    }
    for (field,value) in [("title",&payload.title),("submission_label",&payload.submission_label),("submission_url",&payload.submission_url),("submission_notes",&payload.submission_notes)] { remember_value(conn,field,value)?; }
    Ok(payload.id)
}

pub fn remember_value(conn: &Connection, field: &str, value: &str) -> Result<(), String> {
    let value = value.trim();
    if !value.is_empty() && value.len() <= 500 {
        conn.execute("INSERT INTO recent_values(field,value,used_at) VALUES (?1,?2,?3) ON CONFLICT(field,value) DO UPDATE SET used_at=excluded.used_at", params![field,value,now()]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn save_semester(state: State<'_, AppState>, mut payload: Semester) -> Result<String, String> {
    payload.id = id_or_new(&payload.id);
    if payload.name.trim().is_empty() { return Err("学期名称不能为空".into()); }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute("INSERT INTO semesters(id,name,source_root) VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET name=excluded.name,source_root=excluded.source_root", params![payload.id,payload.name.trim(),payload.source_root.trim()]).map_err(|e| e.to_string())?;
    Ok(payload.id)
}

#[tauri::command]
pub fn set_semester_archived(state: State<'_, AppState>, id: String, archived: bool) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let changed = conn.execute("UPDATE semesters SET archived=?2 WHERE id=?1", params![id, archived]).map_err(|e| e.to_string())?;
    if changed == 0 { return Err("学期已不存在".into()); }
    Ok(())
}

#[tauri::command]
pub fn delete_semester(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let semester_count: i64 = conn.query_row("SELECT COUNT(*) FROM semesters", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if semester_count <= 1 { return Err("至少需要保留一个学期".into()); }
    let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM semesters WHERE id=?1)", [&id], |r| r.get(0)).map_err(|e| e.to_string())?;
    if !exists { return Err("学期不存在或已被删除".into()); }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let affected = {
        let mut stmt = tx.prepare("SELECT l.id,l.assignment_id,l.file_id,f.path FROM assignment_files l JOIN file_assets f ON f.id=l.file_id JOIN assignments a ON a.id=l.assignment_id JOIN courses c ON c.id=a.course_id WHERE c.semester_id=?1").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([&id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?
    };
    for (link_id,assignment_id,file_id,path) in affected {
        crate::files::record_file_history(&tx,&file_id,&link_id,&assignment_id,"unlinked",&path,"因删除学期移除关联")?;
    }
    let common_files = {
        let mut stmt = tx.prepare("SELECT cf.file_id,f.path,cf.label FROM common_files cf JOIN file_assets f ON f.id=cf.file_id JOIN courses c ON c.id=cf.course_id WHERE c.semester_id=?1").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([&id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?
    };
    for (file_id,path,label) in common_files {
        crate::files::record_file_history(&tx,&file_id,"","","common_removed",&path,&format!("删除学期时取消常用文件：{label}"))?;
    }
    let course_ids = tx.prepare("SELECT id FROM courses WHERE semester_id=?1").map_err(|e| e.to_string())?
        .query_map([&id], |r| r.get::<_,String>(0)).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    for course_id in course_ids { crate::course_paths::detach(&tx, &course_id)?; }
    tx.execute("DELETE FROM semesters WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
    prune_unused_files(&tx)?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_course(state: State<'_, AppState>, mut payload: Course) -> Result<String, String> {
    payload.id = id_or_new(&payload.id);
    if payload.name.trim().is_empty() { return Err("课程名称不能为空".into()); }
    let mut connection = state.db.lock().map_err(|e| e.to_string())?;
    save_course_impl(&mut connection, payload)
}

fn save_course_impl(connection: &mut Connection, payload: Course) -> Result<String, String> {
    let conn = connection.transaction().map_err(|e| e.to_string())?;
    crate::course_paths::migrate(&conn)?;
    let old_root: Option<String> = conn.query_row("SELECT folder_path FROM courses WHERE id=?1", [&payload.id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    if payload.folder_path.trim().is_empty() {
        let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM courses WHERE id=?1)", [&payload.id], |r| r.get(0)).map_err(|e| e.to_string())?;
        if exists { crate::course_paths::detach(&conn, &payload.id)?; }
    }
    conn.execute("INSERT INTO courses(id,semester_id,name,code,folder_path) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET semester_id=excluded.semester_id,name=excluded.name,code=excluded.code,folder_path=excluded.folder_path", params![payload.id,payload.semester_id,payload.name.trim(),payload.code.trim(),payload.folder_path.trim()]).map_err(|e| e.to_string())?;
    crate::course_paths::migrate(&conn)?;
    if old_root.as_deref().is_some_and(|root| root != payload.folder_path.trim()) && !payload.folder_path.trim().is_empty() {
        let prefix = format!("course://{}/", payload.id);
        let affected = conn.prepare("SELECT id,path FROM file_assets WHERE substr(path,1,length(?1))=?1").map_err(|e| e.to_string())?
            .query_map([&prefix], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
        for (id, path) in affected {
            crate::files::record_file_history(&conn, &id, "", "", "relocated", &path, &format!("课程目录已更新；原目录：{}", old_root.as_deref().unwrap_or_default()))?;
        }
    }
    if !payload.folder_path.trim().is_empty() {
        crate::course_paths::recover_metadata_only_files(&conn, &payload.id)?;
    }
    conn.commit().map_err(|e| e.to_string())?;
    Ok(payload.id)
}

fn assignment_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Assignment> {
    Ok(Assignment { id:r.get(0)?,course_id:r.get(1)?,title:r.get(2)?,description:r.get(3)?,due_at:r.get(4)?,status:r.get(5)?,submission_label:r.get(6)?,submission_url:r.get(7)?,submission_notes:r.get(8)?,source_name:r.get(9)?,source_text:r.get(10)?,created_at:r.get(11)?,updated_at:r.get(12)?,custom_fields:HashMap::new() })
}

fn current_assignment(conn: &Connection, id: &str) -> Result<Option<Assignment>, String> {
    let row = conn.query_row(
        "SELECT id,course_id,title,description,due_at,status,submission_label,submission_url,submission_notes,source_name,source_text,created_at,updated_at FROM assignments WHERE id=?1",
        [id], assignment_row,
    ).optional().map_err(|e| e.to_string())?;
    let Some(mut current) = row else { return Ok(None) };
    let mut stmt = conn.prepare("SELECT field_key,field_value FROM assignment_custom_fields WHERE assignment_id=?1").map_err(|e| e.to_string())?;
    current.custom_fields = stmt.query_map([id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?.collect::<Result<_,_>>().map_err(|e| e.to_string())?;
    Ok(Some(current))
}

fn merge_edit<T: PartialEq + Clone>(base: &T, current: &T, draft: &mut T) -> Result<(), String> {
    if draft == base {
        *draft = current.clone();
    } else if current != base && draft != current {
        return Err("同一字段已在其他位置修改，请重新打开作业后核对".into());
    }
    Ok(())
}

fn merge_assignment(base: &Assignment, current: &Assignment, draft: &mut Assignment) -> Result<(), String> {
    if base.id != current.id { return Err("作业标识不一致".into()); }
    merge_edit(&base.due_at, &current.due_at, &mut draft.due_at)?;
    merge_edit(&base.course_id, &current.course_id, &mut draft.course_id)?;
    merge_edit(&base.title, &current.title, &mut draft.title)?;
    merge_edit(&base.description, &current.description, &mut draft.description)?;
    merge_edit(&base.status, &current.status, &mut draft.status)?;
    merge_edit(&base.submission_label, &current.submission_label, &mut draft.submission_label)?;
    merge_edit(&base.submission_url, &current.submission_url, &mut draft.submission_url)?;
    merge_edit(&base.submission_notes, &current.submission_notes, &mut draft.submission_notes)?;
    merge_edit(&base.source_name, &current.source_name, &mut draft.source_name)?;
    merge_edit(&base.source_text, &current.source_text, &mut draft.source_text)?;
    let keys = base.custom_fields.keys().chain(current.custom_fields.keys()).collect::<std::collections::HashSet<_>>();
    for key in keys {
        let mut value = draft.custom_fields.get(key).cloned();
        merge_edit(&base.custom_fields.get(key).cloned(), &current.custom_fields.get(key).cloned(), &mut value)?;
        if let Some(value) = value {
            draft.custom_fields.insert(key.clone(), value);
        } else {
            draft.custom_fields.remove(key);
        }
    }
    Ok(())
}

#[tauri::command]
pub fn save_assignment(state: State<'_, AppState>, payload: Assignment, original: Option<Assignment>) -> Result<String, String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    save_assignment_impl(&mut conn, payload, original.as_ref(), false).map(|row| row.id)
}

#[derive(Serialize)]
pub struct AssignmentSaveResult {
    id: String,
    assignment: Option<Assignment>,
    recent_values: Option<HashMap<String, Vec<String>>>,
}

#[tauri::command]
pub fn save_assignment_for_view(state: State<'_, AppState>, payload: Assignment, original: Option<Assignment>) -> Result<AssignmentSaveResult, String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    save_assignment_impl(&mut conn, payload, original.as_ref(), true)
}

fn save_assignment_impl(conn: &mut Connection, mut payload: Assignment, original: Option<&Assignment>, return_row: bool) -> Result<AssignmentSaveResult, String> {
    payload.id = id_or_new(&payload.id);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let current = current_assignment(&tx, &payload.id)?;
    if current.is_some() && tx.query_row("SELECT trashed_at IS NOT NULL FROM assignments WHERE id=?1",
        [&payload.id], |row| row.get::<_, bool>(0)).map_err(|e| e.to_string())? {
        return Err("作业已移入回收站，请恢复后再编辑".into());
    }
    match (original, &current) {
        (Some(base), Some(row)) => merge_assignment(base, row, &mut payload)?,
        (Some(_), None) => return Err("作业已删除，请刷新后重试".into()),
        (None, Some(row)) => {
            // A retried creation can acknowledge an identical row, never overwrite one.
            payload.title = payload.title.trim().to_owned();
            payload.created_at = row.created_at.clone();
            payload.updated_at = row.updated_at.clone();
            if &payload != row { return Err("作业已存在，请刷新后编辑".into()); }
            return Ok(AssignmentSaveResult { id: payload.id, assignment: None, recent_values: None });
        }
        (None, None) => {}
    }
    if payload.title.trim().is_empty() { return Err("作业标题不能为空".into()); }
    if !["todo","doing","done","submitted"].contains(&payload.status.as_str()) { return Err("无效的作业状态".into()); }
    if payload.custom_fields.len() > 40 || payload.custom_fields.iter().any(|(k,v)| k.trim().is_empty() || k.len() > 80 || v.len() > 4000) { return Err("自定义字段数量或长度超出限制".into()); }
    crate::deadline::zone(payload.custom_fields.get(crate::deadline::ZONE_FIELD).map(String::as_str))?;
    let created = current.as_ref().map(|row| row.created_at.clone()).unwrap_or_else(now);
    let updated = now();
    tx.execute("INSERT INTO assignments(id,course_id,title,description,due_at,status,submission_label,submission_url,submission_notes,source_name,source_text,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) ON CONFLICT(id) DO UPDATE SET course_id=excluded.course_id,title=excluded.title,description=excluded.description,due_at=excluded.due_at,status=excluded.status,submission_label=excluded.submission_label,submission_url=excluded.submission_url,submission_notes=excluded.submission_notes,source_name=excluded.source_name,source_text=excluded.source_text,updated_at=excluded.updated_at", params![payload.id,payload.course_id,payload.title.trim(),payload.description,payload.due_at.filter(|v| !v.is_empty()),payload.status,payload.submission_label,payload.submission_url,payload.submission_notes,payload.source_name,payload.source_text,created,updated]).map_err(|e| e.to_string())?;
    if let Some(row) = &current {
        for key in row.custom_fields.keys().filter(|key| !payload.custom_fields.contains_key(*key)) {
            tx.execute("DELETE FROM assignment_custom_fields WHERE assignment_id=?1 AND field_key=?2", params![payload.id,key]).map_err(|e| e.to_string())?;
        }
    }
    for (key,value) in &payload.custom_fields {
        if current.as_ref().and_then(|row| row.custom_fields.get(key)) == Some(value) { continue; }
        tx.execute("INSERT INTO assignment_custom_fields(assignment_id,field_key,field_value) VALUES (?1,?2,?3) ON CONFLICT(assignment_id,field_key) DO UPDATE SET field_value=excluded.field_value", params![payload.id,key.trim(),value]).map_err(|e| e.to_string())?;
    }
    for (field,value) in [("title",&payload.title),("submission_label",&payload.submission_label),("submission_url",&payload.submission_url),("submission_notes",&payload.submission_notes)] { remember_value(&tx,field,value)?; }
    crate::modules::assignment_saved(&tx, &payload.id)?;
    let mut result = AssignmentSaveResult { id: payload.id.clone(), assignment: None, recent_values: None };
    if return_row && !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM recurring_occurrences WHERE assignment_id=?1)", [&payload.id], |row| row.get::<_, bool>(0)
    ).map_err(|e| e.to_string())? {
        let mut recent_values = HashMap::new();
        let mut stmt = tx.prepare("SELECT value FROM recent_values WHERE field=?1 ORDER BY used_at DESC,rowid DESC LIMIT 12").map_err(|e| e.to_string())?;
        for field in ["title", "submission_label", "submission_url", "submission_notes"] {
            let values = stmt.query_map([field], |row| row.get(0)).map_err(|e| e.to_string())?
                .collect::<Result<Vec<String>, _>>().map_err(|e| e.to_string())?;
            recent_values.insert(field.to_owned(), values);
        }
        result.assignment = current_assignment(&tx, &payload.id)?;
        result.recent_values = Some(recent_values);
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

#[tauri::command]
pub fn set_assignment_status(state: State<'_, AppState>, id: String, status: String) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    update_assignment_status(&mut conn, &id, &status)
}

fn update_assignment_status(conn: &mut Connection, id: &str, status: &str) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    write_assignment_status(&tx, id, status)?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn write_assignment_status(tx: &rusqlite::Transaction<'_>, id: &str, status: &str) -> Result<(), String> {
    if !["todo", "doing", "done", "submitted"].contains(&status) { return Err("无效的作业状态".into()); }
    let changed = tx.execute("UPDATE assignments SET status=?2,updated_at=?3 WHERE id=?1 AND trashed_at IS NULL", params![id, status, now()]).map_err(|e| e.to_string())?;
    if changed == 0 { return Err("作业已不存在".into()); }
    crate::modules::assignment_saved(tx, id)
}

#[derive(Debug, Deserialize)]
pub struct BatchAssignmentInput {
    assignments: Vec<Assignment>,
    paths: Vec<String>,
    file_role: String,
}

#[tauri::command]
pub fn save_assignments_batch(state: State<'_, AppState>, payload: BatchAssignmentInput) -> Result<Vec<String>, String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    save_assignments_batch_impl(&mut conn, payload)
}

fn save_assignments_batch_impl(conn: &mut Connection, payload: BatchAssignmentInput) -> Result<Vec<String>, String> {
    if payload.assignments.is_empty() { return Err("没有可创建的作业".into()); }
    if !["prompt","reference","solution"].contains(&payload.file_role.as_str()) { return Err("无效的文件角色".into()); }
    for item in &payload.assignments {
        if item.title.trim().is_empty() || item.course_id.trim().is_empty() { return Err("请为每条作业确认课程和标题".into()); }
        if !["todo","doing","done","submitted"].contains(&item.status.as_str()) { return Err("无效的作业状态".into()); }
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let mut ids = Vec::with_capacity(payload.assignments.len());
    for item in &payload.assignments {
        let id = Uuid::new_v4().to_string();
        let timestamp = now();
        tx.execute("INSERT INTO assignments(id,course_id,title,description,due_at,status,submission_label,submission_url,submission_notes,source_name,source_text,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12)", params![id,item.course_id,item.title.trim(),item.description,item.due_at,item.status,item.submission_label,item.submission_url,item.submission_notes,item.source_name,item.source_text,timestamp]).map_err(|e| e.to_string())?;
        for (field,value) in [("title",&item.title),("submission_label",&item.submission_label),("submission_url",&item.submission_url),("submission_notes",&item.submission_notes)] { remember_value(&tx,field,value)?; }
        for raw in &payload.paths {
            if raw.starts_with("gdrive:") { return Err("批量作业导入仅支持本机文件".into()); }
            let path = crate::files::registered_course_path(&tx, raw, Some(&item.course_id))?;
            tx.execute("INSERT OR IGNORE INTO file_assets(id,path) VALUES (?1,?2)", params![Uuid::new_v4().to_string(),path]).map_err(|e| e.to_string())?;
            let file_id: String = tx.query_row("SELECT id FROM file_assets WHERE path=?1", [&path], |r| r.get(0)).map_err(|e| e.to_string())?;
            let link_id = Uuid::new_v4().to_string();
            tx.execute("INSERT INTO assignment_files(id,assignment_id,file_id,role) VALUES (?1,?2,?3,?4)", params![link_id,id,file_id,payload.file_role]).map_err(|e| e.to_string())?;
            crate::files::record_file_history(&tx,&file_id,&link_id,&id,"linked",&path,&format!("角色：{}",payload.file_role))?;
        }
        ids.push(id);
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(ids)
}

#[derive(Debug, Serialize)]
pub struct TrashedAssignment {
    id: String,
    title: String,
    course_id: String,
    trashed_at: String,
}

#[tauri::command]
pub fn list_trashed_assignments(state: State<'_, AppState>) -> Result<Vec<TrashedAssignment>, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    read_trashed_assignments(&conn)
}

fn read_trashed_assignments(conn: &Connection) -> Result<Vec<TrashedAssignment>, String> {
    let mut query = conn.prepare(
        "SELECT id,title,course_id,trashed_at FROM assignments WHERE trashed_at IS NOT NULL ORDER BY trashed_at DESC,id"
    ).map_err(|e| e.to_string())?;
    let rows = query.query_map([], |row| Ok(TrashedAssignment {
        id: row.get(0)?,
        title: row.get(1)?,
        course_id: row.get(2)?,
        trashed_at: row.get(3)?,
    })).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn update_trash_state(conn: &Connection, id: &str, trashed: bool) -> Result<(), String> {
    let date = trashed.then(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    let changed = conn.execute(
        "UPDATE assignments SET trashed_at=CASE WHEN ?2 IS NULL THEN NULL ELSE coalesce(trashed_at,?2) END WHERE id=?1",
        params![id,date],
    ).map_err(|e| e.to_string())?;
    if changed == 0 { return Err("作业不存在或已删除".into()); }
    Ok(())
}

#[tauri::command]
pub fn trash_assignment(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    update_trash_state(&conn, &id, true)
}

#[tauri::command]
pub fn restore_trashed_assignment(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    update_trash_state(&conn, &id, false)
}

#[tauri::command]
pub fn purge_trashed_assignment(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    delete_assignment_record(&mut conn, &id, true)
}

#[tauri::command]
pub fn delete_assignment(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    delete_assignment_record(&mut conn, &id, false)
}

fn delete_assignment_record(conn: &mut Connection, id: &str, require_trashed: bool) -> Result<(), String> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    if require_trashed && !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM assignments WHERE id=?1 AND trashed_at IS NOT NULL)", [id], |row| row.get::<_, bool>(0),
    ).map_err(|e| e.to_string())? {
        return Err("只能永久删除回收站中的作业".into());
    }
    crate::modules::assignment_deleted(&tx, id)?;
    let affected = {
        let mut stmt = tx.prepare("SELECT l.id,l.file_id,f.path FROM assignment_files l JOIN file_assets f ON f.id=l.file_id WHERE l.assignment_id=?1").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([id], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?
    };
    for (link_id,file_id,path) in affected {
        crate::files::record_file_history(&tx,&file_id,&link_id,id,"unlinked",&path,"因删除作业移除关联")?;
    }
    tx.execute("DELETE FROM assignments WHERE id=?1", [id]).map_err(|e| e.to_string())?;
    prune_unused_files(&tx)?;
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn compact_database(state: State<'_, AppState>) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    prune_unused_files(&conn)?;
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_settings(state: State<'_, AppState>, payload: Settings) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let conn = conn.transaction().map_err(|e| e.to_string())?;
    for (key,value) in [("theme",payload.theme),("naming_template",payload.naming_template)] {
        conn.execute("INSERT INTO settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value IS NOT excluded.value", params![key,value]).map_err(|e| e.to_string())?;
    }
    if let Some(root) = payload.drive_desktop_root {
        let key = crate::course_paths::DRIVE_ROOT_KEY;
        if root != setting(&conn, key, "")? {
            let path = std::path::Path::new(&root);
            if !root.is_empty() && (!path.is_absolute() || !path.is_dir()) {
                return Err("请选择可访问的本机 Google Drive 同步文件夹".into());
            }
            crate::course_paths::migrate(&conn)?;
            conn.execute("INSERT INTO settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key,root]).map_err(|e| e.to_string())?;
            let mut statement = conn.prepare("SELECT id,path FROM file_assets WHERE path LIKE 'drive://%'").map_err(|e| e.to_string())?;
            let files = statement.query_map([], |row| Ok((row.get::<_,String>(0)?, row.get::<_,String>(1)?))).map_err(|e| e.to_string())?;
            for file in files {
                let (id, path) = file.map_err(|e| e.to_string())?;
                crate::files::record_file_history(&conn, &id, "", "", "relocated", &path, "本机 Google Drive 同步文件夹已更新")?;
            }
        }
    }
    conn.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn backup_database(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    backup_impl(&conn, &path)
}

fn backup_impl(conn: &Connection, path: &str) -> Result<(), String> {
    if path.trim().is_empty() { return Err("请选择备份路径".into()); }
    conn.backup(MAIN_DB, path, None).map_err(|e| e.to_string())?;
    // A backup is data, not a transferable session or a replayable device queue.
    let backup = Connection::open(path).map_err(|e| e.to_string())?;
    let has_sync: bool = backup.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_runtime')", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if has_sync { backup.execute_batch("UPDATE sync_runtime SET enabled=0,replaying=0,cursor=0,baseline_done=0,baseline_pending=0; DELETE FROM sync_outbox; DELETE FROM sync_shadow;").map_err(|e| e.to_string())?; }
    Ok(())
}

#[derive(Serialize)]
pub struct RestorePreview {
    token: String,
    semesters: Vec<RestoreSemester>,
    files: usize,
    unresolved_files: usize,
    live_assignments: i64,
}

#[derive(Serialize)]
struct RestoreSemester {
    name: String,
    archived: bool,
    courses: i64,
    assignments: i64,
}

pub(crate) struct PreparedRestore {
    stage: RestoreStage,
    token: String,
}

#[tauri::command]
pub async fn preview_database_restore(app: tauri::AppHandle, path: String) -> Result<RestorePreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = crate::initialize_app(&app)?;
        let prepared = stage_restore(&path)?;
        let live_assignments = state.db.lock().map_err(|e| e.to_string())?
            .query_row("SELECT count(*) FROM assignments", [], |row| row.get(0)).map_err(|e| e.to_string())?;
        let report = describe_restore(&prepared, live_assignments)?;
        *state.restore_preview.lock().map_err(|e| e.to_string())? = Some(prepared);
        Ok(report)
    }).await.map_err(|_| "读取备份的任务意外退出")?
}

#[tauri::command]
pub fn cancel_database_restore(state: State<'_, AppState>, token: String) -> Result<(), String> {
    let mut pending = state.restore_preview.lock().map_err(|e| e.to_string())?;
    if pending.as_ref().is_some_and(|preview| preview.token == token) { pending.take(); }
    Ok(())
}

#[tauri::command]
pub async fn restore_database(app: tauri::AppHandle, token: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = crate::initialize_app(&app)?;
        let mut pending = state.restore_preview.lock().map_err(|e| e.to_string())?;
        let prepared = pending.as_ref().filter(|preview| preview.token == token).ok_or("恢复预览已失效，请重新选择备份")?;
        let recovery = app.path().app_data_dir().map_err(|e| e.to_string())?.join("restore-points");
        std::fs::create_dir_all(&recovery).map_err(|e| e.to_string())?;
        let recovery = recovery.join(format!("before-restore-{}.db", Uuid::new_v4()));
        let recovery = recovery.to_str().ok_or("恢复点路径无效")?;
        let _file_checks = SNAPSHOT_READS.lock().map_err(|_| "无法暂停文件检查")?;
        let mut conn = state.db.lock().map_err(|e| e.to_string())?;
        let mut target = std::fs::OpenOptions::new();
        target.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            target.mode(0o600);
        }
        target.open(recovery).map_err(|e| e.to_string())?;
        if let Err(error) = backup_impl(&conn, recovery) {
            let _ = std::fs::remove_file(recovery);
            return Err(error);
        }
        apply_restore(&mut conn, prepared)?;
        pending.take();
        drop(conn);
        drop(pending);
        // The staged database already has sync disabled if credential cleanup fails.
        if let Err(error) = crate::sync::after_restore(&state) {
            return Ok(format!("数据库已恢复，本机同步已暂停；设备凭据清理失败：{error}。恢复点：{recovery}"));
        }
        Ok(format!("数据库已恢复。恢复点：{recovery}"))
    }).await.map_err(|_| "恢复任务意外退出")?
}

fn validate_restore_schema(source: &Connection) -> Result<(), String> {
    // These tables/columns existed before optional module and audit extensions.
    for (table, required) in [
        ("semesters", "id name source_root"),
        ("courses", "id semester_id name code folder_path"),
        ("assignments", "id course_id title description due_at status submission_label submission_url submission_notes source_name source_text created_at updated_at"),
        ("file_assets", "id path"),
        ("assignment_files", "id assignment_id file_id role page chapter problem note"),
        ("rename_history", "id file_id old_path new_path file_size modified_at_ms changed_at undone_at"),
        ("settings", "key value"),
    ] {
        let mut stmt = source.prepare(&format!("PRAGMA table_info({table})")).map_err(|e| e.to_string())?;
        let columns = stmt.query_map([], |r| r.get::<_,String>(1)).map_err(|e| e.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
        if required.split_whitespace().any(|name| !columns.iter().any(|column|column==name)) { return Err(format!("备份缺少必需的数据表或字段：{table}；当前数据库未改变")); }
    }
    Ok(())
}

struct RestoreStage(PathBuf);
impl Drop for RestoreStage { fn drop(&mut self) { let _=std::fs::remove_dir_all(&self.0); } }

fn stage_restore(path: &str) -> Result<PreparedRestore, String> {
    let source = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    let check: String = source.query_row("PRAGMA integrity_check", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if check != "ok" { return Err("备份数据库完整性检查失败".into()); }
    let version: i64 = source.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if !(1..=crate::assignment_workflow::SCHEMA_VERSION).contains(&version) { return Err("备份数据库版本不兼容".into()); }
    validate_restore_schema(&source)?;
    let stage = RestoreStage(std::env::temp_dir().join(format!("homeworkbook-restore-{}",Uuid::new_v4())));
    let mut directory = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directory.mode(0o700);
    }
    directory.create(&stage.0).map_err(|e|e.to_string())?;
    let stage_path=stage.0.join("candidate.db");
    source.backup(MAIN_DB,&stage_path,None).map_err(|e|e.to_string())?;
    let staged=Connection::open(&stage_path).map_err(|e|e.to_string())?;
    staged.execute_batch("PRAGMA foreign_keys=ON").map_err(|e|e.to_string())?;
    let has_sync:bool=staged.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_runtime')",[],|r|r.get(0)).map_err(|e|e.to_string())?;
    if has_sync { staged.execute_batch("UPDATE sync_runtime SET enabled=0,replaying=1").map_err(|e|e.to_string())?; }
    staged.execute_batch("CREATE TABLE IF NOT EXISTS recent_values (field TEXT NOT NULL, value TEXT NOT NULL, used_at TEXT NOT NULL, PRIMARY KEY(field,value));
        CREATE TABLE IF NOT EXISTS assignment_custom_fields (assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE, field_key TEXT NOT NULL, field_value TEXT NOT NULL, PRIMARY KEY(assignment_id,field_key));
        CREATE TABLE IF NOT EXISTS common_files (course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE, file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, kind TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(course_id,file_id));
        CREATE TABLE IF NOT EXISTS file_history (id TEXT PRIMARY KEY, file_id TEXT NOT NULL, link_id TEXT NOT NULL DEFAULT '', assignment_id TEXT NOT NULL DEFAULT '', assignment_title TEXT NOT NULL DEFAULT '', event_type TEXT NOT NULL, path TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', file_size INTEGER, modified_at_ms INTEGER, occurred_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS file_history_by_file_time ON file_history(file_id, occurred_at DESC);
        CREATE TABLE IF NOT EXISTS module_states (module_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS module_file_links (id TEXT PRIMARY KEY, module_id TEXT NOT NULL, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, owner_label TEXT NOT NULL DEFAULT '', file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'reference', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(module_id,owner_type,owner_id,file_id,role));
        CREATE INDEX IF NOT EXISTS module_file_links_by_owner ON module_file_links(module_id,owner_type,owner_id);
        PRAGMA journal_size_limit=1048576; PRAGMA wal_autocheckpoint=100;").map_err(|e| e.to_string())?;
    crate::import_sync::initialize(&staged)?;
    // Initialize module schemas and migration logic against an isolated temporary directory.
    // Existing user prompts and the live connection remain untouched until all checks succeed.
    crate::modules::initialize(&staged,&stage.0)?;
    create_history_indexes(&staged)?;
    crate::sync::migrate(&staged)?;
    crate::assignment_workflow::migrate(&staged)?;
    let tx = staged.unchecked_transaction().map_err(|e| e.to_string())?;
    crate::course_paths::migrate(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    staged.execute_batch("UPDATE sync_runtime SET enabled=0,replaying=0,cursor=0,baseline_done=0,baseline_pending=0; DELETE FROM sync_outbox; DELETE FROM sync_shadow;").map_err(|e|e.to_string())?;
    let bad_reference:bool=staged.prepare("PRAGMA foreign_key_check").map_err(|e|e.to_string())?.exists([]).map_err(|e|e.to_string())?;
    if bad_reference { return Err("备份含无效的数据关联；当前数据库未改变".into()); }
    staged.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").map_err(|e|e.to_string())?;
    drop(staged);
    Ok(PreparedRestore { stage, token: Uuid::new_v4().to_string() })
}

fn describe_restore(prepared: &PreparedRestore, live_assignments: i64) -> Result<RestorePreview, String> {
    let db = Connection::open_with_flags(prepared.stage.0.join("candidate.db"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    let mut query = db.prepare(
        "SELECT s.name,s.archived,count(DISTINCT c.id),count(a.id) FROM semesters s
         LEFT JOIN courses c ON c.semester_id=s.id LEFT JOIN assignments a ON a.course_id=c.id
         GROUP BY s.id ORDER BY s.archived,s.name,s.id",
    ).map_err(|e| e.to_string())?;
    let semesters = query.query_map([], |row| Ok(RestoreSemester {
        name: row.get(0)?, archived: row.get(1)?, courses: row.get(2)?, assignments: row.get(3)?,
    })).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let mut query = db.prepare("SELECT path FROM file_assets").map_err(|e| e.to_string())?;
    let paths = query.query_map([], |row| row.get::<_, String>(0)).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let unresolved_files = paths.iter().filter(|path| {
        !path.starts_with("gdrive:") && !path.starts_with("cloud://") &&
            crate::course_paths::resolve(&db, path).map_or(true, |resolved| !std::path::Path::new(&resolved).is_file())
    }).count();
    Ok(RestorePreview { token: prepared.token.clone(), semesters, files: paths.len(), unresolved_files, live_assignments })
}

fn apply_restore(conn: &mut Connection, prepared: &PreparedRestore) -> Result<(), String> {
    conn.restore(MAIN_DB,prepared.stage.0.join("candidate.db"),None::<fn(rusqlite::backup::Progress)>).map_err(|e|e.to_string())?;
    conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_size_limit=1048576; PRAGMA wal_autocheckpoint=100;").map_err(|e|e.to_string())?;
    Ok(())
}

#[cfg(test)]
fn restore_impl(conn: &mut Connection, path: &str) -> Result<(), String> {
    let prepared = stage_restore(path)?;
    apply_restore(conn, &prepared)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn idle_trim_releases_sqlite_cache_without_closing_the_database() {
        fn cache_bytes(conn: &Connection) -> i64 {
            let mut bytes = 0;
            let mut peak = 0;
            let result = unsafe { rusqlite::ffi::sqlite3_db_status64(
                conn.handle(), rusqlite::ffi::SQLITE_DBSTATUS_CACHE_USED,
                &mut bytes, &mut peak, 0,
            ) };
            assert_eq!(result, rusqlite::ffi::SQLITE_OK);
            bytes
        }

        let directory = std::env::temp_dir().join(format!("homework-cache-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let _cleanup = RestoreStage(directory.clone());
        let conn = Connection::open(directory.join("test.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE cache_test (data BLOB);
             WITH RECURSIVE rows(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM rows WHERE n < 64)
             INSERT INTO cache_test SELECT zeroblob(32768) FROM rows;"
        ).unwrap();
        let state = AppState { db: Mutex::new(conn), modules_dir: directory, restore_preview: Mutex::new(None) };
        let before = cache_bytes(&state.db.lock().unwrap());
        state.trim_idle_caches(|| false);
        assert_eq!(cache_bytes(&state.db.lock().unwrap()), before);
        state.trim_idle_caches(|| true);
        let conn = state.db.lock().unwrap();
        let after = cache_bytes(&conn);
        assert!(before - after > 512 * 1024, "cache bytes before {before}, after {after}");
        println!("SQLite cache before {before} bytes, after {after} bytes");
        assert_eq!(conn.execute("INSERT INTO cache_test VALUES (zeroblob(1))", []).unwrap(), 1);
        assert_eq!(conn.query_row("SELECT count(*) FROM cache_test", [], |row| row.get::<_, i64>(0)).unwrap(), 65);
    }

    #[test]
    fn stale_editor_merges_independent_changes_and_rejects_conflicts_or_deletion() {
        let mut conn = Connection::open_in_memory().unwrap();
        legacy_schema(&conn);
        let directory = std::env::temp_dir().join(format!("homework-edit-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let _cleanup = RestoreStage(directory.clone());
        crate::modules::initialize(&conn, &directory).unwrap();
        crate::sync::migrate(&conn).unwrap();
        let base = current_assignment(&conn, "a").unwrap().unwrap();
        let mut draft = base.clone();
        draft.title = "Local".into();
        draft.custom_fields.insert("local".into(), "1".into());
        conn.execute_batch("UPDATE assignments SET status='submitted';
            INSERT INTO assignment_custom_fields VALUES('a','remote','2')").unwrap();
        save_assignment_impl(&mut conn, draft.clone(), Some(&base), false).unwrap();
        let saved = current_assignment(&conn, "a").unwrap().unwrap();
        assert_eq!(saved.title, "Local");
        assert_eq!(saved.status, "submitted");
        assert_eq!(saved.custom_fields["remote"], "2");
        assert_eq!(saved.custom_fields["local"], "1");
        draft.title = "Conflict".into();
        assert!(save_assignment_impl(&mut conn, draft.clone(), Some(&base), false).is_err());
        assert_eq!(current_assignment(&conn, "a").unwrap().unwrap(), saved);
        conn.execute("DELETE FROM assignments", []).unwrap();
        assert!(save_assignment_impl(&mut conn, draft, Some(&base), false).is_err());
        assert!(current_assignment(&conn, "a").unwrap().is_none());
    }

    #[test]
    fn status_only_write_does_not_overwrite_other_fields_or_resurrect_a_row() {
        let mut conn = Connection::open_in_memory().unwrap();
        legacy_schema(&conn);
        let directory = std::env::temp_dir().join(format!("homework-status-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let _cleanup = RestoreStage(directory.clone());
        crate::modules::initialize(&conn, &directory).unwrap();
        crate::sync::migrate(&conn).unwrap();
        update_assignment_status(&mut conn, "a", "submitted").unwrap();
        let result: (String, String) = conn.query_row("SELECT title,status FROM assignments WHERE id='a'", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!(result, ("Assignment".into(), "submitted".into()));
        assert!(update_assignment_status(&mut conn, "removed", "doing").is_err());
    }

    #[test]
    fn lazy_assignment_history_includes_unlinked_files_without_unrelated_events() {
        let conn = Connection::open_in_memory().unwrap();
        legacy_schema(&conn);
        conn.execute_batch(
            "INSERT INTO file_history(id,file_id,assignment_id,event_type,path,occurred_at) VALUES
             ('removed','previous','a','unlinked','previous.pdf','2026-08-01T10:00:00'),
             ('renamed','previous','','renamed','previous.pdf','2026-08-02T10:00:00'),
             ('other','other','b','linked','other.pdf','2026-08-03T10:00:00');",
        ).unwrap();
        let items = read_assignment_file_history(&conn, "a").unwrap();
        assert_eq!(items.iter().map(|event| event.id.as_str()).collect::<Vec<_>>(), ["renamed", "removed"]);
    }

    #[test]
    fn trash_retains_links_and_checkpoint_until_permanent_removal() {
        let directory = std::env::temp_dir().join(format!("homework-trash-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let _cleanup = RestoreStage(directory.clone());
        let mut conn = Connection::open_in_memory().unwrap();
        legacy_schema(&conn);
        crate::modules::initialize(&conn, &directory).unwrap();
        crate::sync::migrate(&conn).unwrap();
        crate::assignment_workflow::migrate(&conn).unwrap();
        let file = directory.join("answer.pdf");
        std::fs::write(&file, b"fixture").unwrap();
        conn.execute("UPDATE file_assets SET path=?1 WHERE id='f'", [file.to_str().unwrap()]).unwrap();
        conn.execute_batch(
            "INSERT INTO assignment_files(id,assignment_id,file_id,role) VALUES('link','a','f','solution');
             INSERT INTO assignment_checkpoints VALUES('a','link','answer.pdf','3','Continue','now');",
        ).unwrap();
        assert!(delete_assignment_record(&mut conn, "a", true).is_err());
        update_trash_state(&conn, "a", true).unwrap();
        assert_eq!(read_trashed_assignments(&conn).unwrap()[0].id, "a");

        let app = AppState { db: Mutex::new(conn), modules_dir: directory.join("modules"), restore_preview: Mutex::new(None) };
        let hidden = read_snapshot(&app, false).unwrap();
        assert!(hidden.assignments.is_empty() && hidden.links.is_empty());
        {
            let conn = app.db.lock().unwrap();
            update_trash_state(&conn, "a", false).unwrap();
            assert_eq!(conn.query_row("SELECT note FROM assignment_checkpoints WHERE assignment_id='a'", [], |row| row.get::<_, String>(0)).unwrap(), "Continue");
        }
        assert_eq!(read_snapshot(&app, false).unwrap().links[0].id, "link");
        let mut conn = app.db.lock().unwrap();
        update_trash_state(&conn, "a", true).unwrap();
        delete_assignment_record(&mut conn, "a", true).unwrap();
        assert!(read_trashed_assignments(&conn).unwrap().is_empty());
        assert_eq!(conn.query_row("SELECT count(*) FROM assignment_checkpoints", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(std::fs::read(file).unwrap(), b"fixture");
    }

    #[test]
    fn lightweight_snapshot_skips_file_checks_at_workspace_scale() {
        use std::time::Instant;

        let directory = std::env::temp_dir().join(format!("homework-snapshot-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let _cleanup = RestoreStage(directory.clone());
        let conn = Connection::open_in_memory().unwrap();
        legacy_schema(&conn);
        crate::modules::initialize(&conn, &directory).unwrap();
        crate::sync::migrate(&conn).unwrap();
        conn.execute("UPDATE courses SET folder_path=?1 WHERE id='c'", [directory.to_str().unwrap()]).unwrap();
        conn.execute_batch(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5000)
             INSERT INTO assignments(id,course_id,title,created_at,updated_at)
             SELECT 'scale-a-' || i,'c','Task ' || i,'now','now' FROM n;
             WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1000)
             INSERT INTO file_assets(id,path) SELECT 'scale-file-' || i,'course://c/missing-' || i || '.pdf' FROM n;",
        ).unwrap();
        std::fs::write(directory.join("local.pdf"), b"synthetic fixture").unwrap();
        conn.execute("INSERT INTO file_assets(id,path) VALUES('local','course://c/local.pdf')", []).unwrap();
        let state = AppState { db: Mutex::new(conn), modules_dir: directory.join("modules"), restore_preview: Mutex::new(None) };

        let start = Instant::now();
        let metadata = read_snapshot(&state, false).unwrap();
        let metadata_ms = start.elapsed().as_millis();
        assert_eq!(metadata.assignments.len(), 5001);
        assert_eq!(metadata.files.len(), 1002);
        assert!(metadata.file_history.iter().all(|event| event.file_id != "local"));

        let start = Instant::now();
        let checked = read_snapshot(&state, true).unwrap();
        let check_ms = start.elapsed().as_millis();
        assert!(checked.files.iter().filter(|file| file.id.starts_with("scale-file-")).all(|file| file.missing));
        assert!(checked.file_history.iter().any(|event| event.file_id == "local" && event.event_type == "tracking_started"));

        let start = Instant::now();
        update_assignment_status(&mut state.db.lock().unwrap(), "scale-a-1", "done").unwrap();
        let status_us = start.elapsed().as_micros();
        let start = Instant::now();
        assert!(crate::files::browse_course_directory(&directory, "").unwrap().iter().any(|entry| entry.name == "local.pdf"));
        let browse_us = start.elapsed().as_micros();
        eprintln!("5001 assignments, 1002 files: metadata {metadata_ms} ms, file check {check_ms} ms, status {status_us} μs, directory {browse_us} μs");
    }

    #[test]
    fn restore_preview_holds_one_validated_generation_and_leaves_live_rows_intact() {
        let directory = std::env::temp_dir().join(format!("homework-restore-test-{}", Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let _cleanup = RestoreStage(directory.clone());
        let path = directory.join("source.db");
        let source = Connection::open(&path).unwrap();
        legacy_schema(&source);
        crate::modules::initialize(&source, &directory).unwrap();
        crate::import_sync::initialize(&source).unwrap();
        crate::sync::migrate(&source).unwrap();
        source.execute("UPDATE semesters SET archived=1", []).unwrap();
        let prepared = stage_restore(path.to_str().unwrap()).unwrap();
        source.execute("UPDATE semesters SET name='Changed after preview'", []).unwrap();
        let report = describe_restore(&prepared, 2).unwrap();
        assert_eq!(report.semesters[0].name, "Term");
        assert!(report.semesters[0].archived);
        assert_eq!(report.semesters[0].courses, 1);
        assert_eq!(report.semesters[0].assignments, 1);
        assert_eq!(report.live_assignments, 2);
        let mut live = Connection::open_in_memory().unwrap();
        apply_restore(&mut live, &prepared).unwrap();
        let name: String = live.query_row("SELECT name FROM semesters WHERE id='s'", [], |row| row.get(0)).unwrap();
        assert_eq!(name, "Term");
    }

    #[test]
    fn file_history_page_is_scoped_and_resumes_at_same_timestamp() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE file_history(id TEXT PRIMARY KEY,file_id TEXT,link_id TEXT,assignment_id TEXT,assignment_title TEXT,event_type TEXT,path TEXT,details TEXT,file_size INTEGER,modified_at_ms INTEGER,occurred_at TEXT);
            CREATE TABLE recent_values(field TEXT,value TEXT,used_at TEXT);").unwrap();
        create_history_indexes(&conn).unwrap();
        for id in 0..55 {
            conn.execute("INSERT INTO file_history VALUES (?1,'file','','','','linked','note.pdf','',NULL,NULL,'2026-11-30T10:00:00')", [id.to_string()]).unwrap();
        }
        conn.execute("INSERT INTO file_history VALUES ('other','another','','','','linked','note.pdf','',NULL,NULL,'2026-12-01T10:00:00')", []).unwrap();
        let first = read_file_history_page(&conn, "file", None).unwrap();
        assert_eq!(first.items.len(), 50);
        assert_eq!(first.items[0].id, "54");
        let second = read_file_history_page(&conn, "file", first.next_before.as_deref()).unwrap();
        assert_eq!(second.items.iter().map(|event| event.id.as_str()).collect::<Vec<_>>(), ["4", "3", "2", "1", "0"]);
        assert!(second.next_before.is_none());
        assert!(read_file_history_page(&conn, "file", Some("other")).is_err());
    }

    fn legacy_schema(conn:&Connection) {
        conn.execute_batch("PRAGMA foreign_keys=ON;
         PRAGMA journal_mode=WAL;
         PRAGMA journal_size_limit=1048576;
         PRAGMA wal_autocheckpoint=100;
         CREATE TABLE IF NOT EXISTS semesters (id TEXT PRIMARY KEY, name TEXT NOT NULL, source_root TEXT NOT NULL DEFAULT '');
         CREATE TABLE IF NOT EXISTS courses (id TEXT PRIMARY KEY, semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE CASCADE, name TEXT NOT NULL, code TEXT NOT NULL DEFAULT '', folder_path TEXT NOT NULL DEFAULT '');
         CREATE TABLE IF NOT EXISTS assignments (id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', due_at TEXT, status TEXT NOT NULL DEFAULT 'todo', submission_label TEXT NOT NULL DEFAULT '', submission_url TEXT NOT NULL DEFAULT '', submission_notes TEXT NOT NULL DEFAULT '', source_name TEXT NOT NULL DEFAULT '', source_text TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS assignments_by_course_due ON assignments(course_id, due_at);
         CREATE TABLE IF NOT EXISTS file_assets (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE);
         CREATE TABLE IF NOT EXISTS assignment_files (id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE, file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, role TEXT NOT NULL, page TEXT NOT NULL DEFAULT '', chapter TEXT NOT NULL DEFAULT '', problem TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '');
         CREATE INDEX IF NOT EXISTS assignment_files_by_assignment ON assignment_files(assignment_id);
         CREATE TABLE IF NOT EXISTS rename_history (id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, old_path TEXT NOT NULL, new_path TEXT NOT NULL, file_size INTEGER NOT NULL, modified_at_ms INTEGER NOT NULL, changed_at TEXT NOT NULL, undone_at TEXT);
         CREATE TABLE IF NOT EXISTS file_history (id TEXT PRIMARY KEY, file_id TEXT NOT NULL, link_id TEXT NOT NULL DEFAULT '', assignment_id TEXT NOT NULL DEFAULT '', assignment_title TEXT NOT NULL DEFAULT '', event_type TEXT NOT NULL, path TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', file_size INTEGER, modified_at_ms INTEGER, occurred_at TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS file_history_by_file_time ON file_history(file_id, occurred_at DESC);
         CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS recent_values (field TEXT NOT NULL, value TEXT NOT NULL, used_at TEXT NOT NULL, PRIMARY KEY(field,value));
         CREATE TABLE IF NOT EXISTS assignment_custom_fields (assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE, field_key TEXT NOT NULL, field_value TEXT NOT NULL, PRIMARY KEY(assignment_id,field_key));
         CREATE TABLE IF NOT EXISTS common_files (course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE, file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, kind TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(course_id,file_id));
         CREATE TABLE IF NOT EXISTS module_states (module_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS module_file_links (id TEXT PRIMARY KEY, module_id TEXT NOT NULL, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, owner_label TEXT NOT NULL DEFAULT '', file_id TEXT NOT NULL REFERENCES file_assets(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'reference', note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, UNIQUE(module_id,owner_type,owner_id,file_id,role));
         CREATE INDEX IF NOT EXISTS module_file_links_by_owner ON module_file_links(module_id,owner_type,owner_id);
         ").unwrap();
        conn.execute_batch("INSERT INTO semesters VALUES('s','Term',''); INSERT INTO courses VALUES('c','s','Course','',''); INSERT INTO assignments(id,course_id,title,created_at,updated_at) VALUES('a','c','Assignment','now','now'); INSERT INTO file_assets VALUES('f','/synthetic/file.pdf');").unwrap();
    }
    #[test]
    fn desktop_snapshot_recovers_only_unambiguous_legacy_attachments() {
        use std::fs;

        let temp = std::env::temp_dir().join(format!("homeworkbook-recovery-{}", Uuid::new_v4()));
        let root = temp.join("course");
        let materials = root.join("materials");
        let archive = root.join("archive");
        fs::create_dir_all(&materials).unwrap();
        fs::create_dir_all(&archive).unwrap();
        for name in ["100% 讲义.pdf", "duplicate.pdf", "size.pdf", "mismatch.pdf", "shared.pdf", "claimed.pdf", "occupied.pdf", "cloud-copy.pdf", "portable.pdf"] {
            fs::write(materials.join(name), b"local").unwrap();
        }
        fs::write(archive.join("duplicate.pdf"), b"local").unwrap();
        fs::write(archive.join("size.pdf"), b"different").unwrap();
        fs::write(temp.join("outside.pdf"), b"outside").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&temp, root.join("escape")).unwrap();

        let conn = Connection::open_in_memory().unwrap();
        legacy_schema(&conn);
        crate::modules::initialize(&conn, &temp).unwrap();
        crate::sync::migrate(&conn).unwrap();
        conn.execute("UPDATE courses SET folder_path=?1 WHERE id='c'", [root.to_str().unwrap()]).unwrap();
        conn.execute_batch("INSERT INTO courses VALUES('other','s','Other','','');
            INSERT INTO file_assets VALUES('already-linked','course://c/materials/occupied.pdf');").unwrap();
        let cases = [
            ("legacy", "100% 讲义.pdf", None, None, None, true),
            ("ambiguous", "duplicate.pdf", None, None, None, false),
            ("size", "size.pdf", Some(5_i64), None, None, true),
            ("mismatch", "mismatch.pdf", Some(10), None, None, false),
            ("shared", "shared.pdf", None, None, None, false),
            ("claim1", "claimed.pdf", None, None, None, false),
            ("claim2", "claimed.pdf", None, None, None, false),
            ("occupied", "occupied.pdf", None, None, None, true),
            ("outside", "outside.pdf", None, None, None, false),
            ("cloud-copy", "cloud-copy.pdf", None, Some("v1"), None, false),
            ("portable", "portable.pdf", None, None, Some("course://c/original/portable.pdf"), false),
        ];
        for (id, name, size, cloud_version, reference, _) in cases {
            let path = reference.map(str::to_owned).unwrap_or_else(|| format!("cloud://{id}"));
            conn.execute("INSERT INTO file_assets VALUES(?1,?2)", params![id,path]).unwrap();
            conn.execute("INSERT INTO sync_files(id,name,size,cloud_version,course_path) VALUES(?1,?2,?3,?4,?5)", params![id,name,size,cloud_version,reference]).unwrap();
            conn.execute("INSERT INTO assignment_files(id,assignment_id,file_id,role) VALUES(?1,'a',?1,'reference')", [id]).unwrap();
        }
        conn.execute_batch("INSERT INTO common_files VALUES('other','shared','textbook','Shared');
            INSERT INTO file_history(id,file_id,event_type,path,occurred_at) VALUES('previous','legacy','linked','cloud://legacy','earlier');").unwrap();

        let tx = conn.unchecked_transaction().unwrap();
        crate::course_paths::recover_metadata_only_files(&tx, "c").unwrap();
        crate::course_paths::recover_metadata_only_files(&tx, "c").unwrap();
        tx.commit().unwrap();

        let state = AppState { db: Mutex::new(conn), modules_dir: temp.clone(), restore_preview: Mutex::new(None) };
        let snapshot = read_snapshot(&state, true).unwrap();
        let again = read_snapshot(&state, true).unwrap();
        for (id, name, _, _, reference, recovered) in cases {
            let file = snapshot.files.iter().find(|file| file.id == id).unwrap();
            assert_eq!(!file.missing, recovered, "{id}");
            assert!(snapshot.links.iter().any(|link| link.id == id && link.file_id == id));
            let count = again.file_history.iter().filter(|event| event.file_id == id && event.event_type == "relocated").count();
            assert_eq!(count, usize::from(recovered), "{id}");
            let conn = state.db.lock().unwrap();
            let stored: String = conn.query_row("SELECT path FROM file_assets WHERE id=?1", [id], |row| row.get(0)).unwrap();
            if recovered {
                assert_eq!(file.path, crate::files::normal_path(&materials.join(name)));
                let reference = format!("course://c/materials/{}", name.replace('%', "%25"));
                if id == "occupied" {
                    assert_eq!(stored, "cloud://occupied");
                    let alias: String = conn.query_row("SELECT course_path FROM sync_files WHERE id=?1", [id], |row| row.get(0)).unwrap();
                    assert_eq!(alias, reference);
                    assert_eq!(crate::course_paths::resolve(&conn, &stored).unwrap(), file.path);
                    let local = std::path::Path::new(&file.path);
                    assert!(crate::course_paths::require_unshared_file(&conn, id, &stored, local).is_err());
                    assert!(crate::course_paths::require_unshared_file(&conn, "already-linked", &reference, local).is_err());
                } else {
                    assert_eq!(stored, reference);
                }
            } else {
                assert_eq!(stored, reference.map(str::to_owned).unwrap_or_else(|| format!("cloud://{id}")));
            }
        }
        assert!(again.file_history.iter().any(|event| event.id == "previous"));
        assert!(fs::read(temp.join("outside.pdf")).unwrap() == b"outside");
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn offline_course_rebinding_and_backup_restore_preserve_relative_files_atomically() {
        let root = std::env::temp_dir().join(format!("course-restore-{}",Uuid::new_v4()));
        std::fs::create_dir_all(root.join("materials")).unwrap();
        let notes = root.join("materials").join("notes.pdf");
        std::fs::write(&notes, b"test").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        legacy_schema(&conn);
        crate::sync::migrate(&conn).unwrap();
        conn.execute("UPDATE courses SET folder_path=?1 WHERE id='c'",[r"D:\Study\Course"]).unwrap();
        conn.execute("UPDATE file_assets SET path=?1 WHERE id='f'",[r"d:\study\course\materials\notes.pdf"]).unwrap();
        let course = Course { id:"c".into(),semester_id:"missing".into(),name:"Course".into(),code:String::new(),folder_path:root.to_string_lossy().into() };
        assert!(save_course_impl(&mut conn,course.clone()).is_err());
        assert_eq!(conn.query_row("SELECT path FROM file_assets WHERE id='f'",[],|r|r.get::<_,String>(0)).unwrap(),r"d:\study\course\materials\notes.pdf");
        let mut course = course;
        course.semester_id = "s".into();
        save_course_impl(&mut conn,course.clone()).unwrap();
        let reference: String = conn.query_row("SELECT path FROM file_assets WHERE id='f'",[],|r|r.get(0)).unwrap();
        assert_eq!(reference,"course://c/materials/notes.pdf");
        assert!(std::path::Path::new(&crate::course_paths::resolve(&conn,&reference).unwrap()).is_file());
        let backup = root.join("backup.db");
        backup_impl(&conn,backup.to_str().unwrap()).unwrap();
        course.folder_path.clear();
        save_course_impl(&mut conn,course).unwrap();
        assert_eq!(conn.query_row("SELECT path FROM file_assets WHERE id='f'",[],|r|r.get::<_,String>(0)).unwrap(),crate::files::normal_path(&notes));
        restore_impl(&mut conn,backup.to_str().unwrap()).unwrap();
        assert_eq!(conn.query_row("SELECT path FROM file_assets WHERE id='f'",[],|r|r.get::<_,String>(0)).unwrap(),reference);
        assert_eq!(conn.query_row("PRAGMA user_version",[],|r|r.get::<_,i64>(0)).unwrap(),crate::assignment_workflow::SCHEMA_VERSION);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn batch_creates_multiple_assignments_with_one_shared_file_atomically() {
        let dir = std::env::temp_dir().join(format!("homeworkbook-batch-{}",Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let attachment = dir.join("sheet.pdf");
        std::fs::write(&attachment,b"sample").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;
          CREATE TABLE courses(id TEXT PRIMARY KEY,folder_path TEXT DEFAULT '');
          INSERT INTO courses(id) VALUES('course');
          CREATE TABLE assignments(id TEXT PRIMARY KEY,course_id TEXT REFERENCES courses(id),title TEXT,description TEXT,due_at TEXT,status TEXT,submission_label TEXT,submission_url TEXT,submission_notes TEXT,source_name TEXT,source_text TEXT,created_at TEXT,updated_at TEXT);
          CREATE TABLE file_assets(id TEXT PRIMARY KEY,path TEXT UNIQUE);
          CREATE TABLE assignment_files(id TEXT PRIMARY KEY,assignment_id TEXT,file_id TEXT,role TEXT);
          CREATE TABLE file_history(id TEXT PRIMARY KEY,file_id TEXT,link_id TEXT,assignment_id TEXT,assignment_title TEXT,event_type TEXT,path TEXT,details TEXT,file_size INTEGER,modified_at_ms INTEGER,occurred_at TEXT);
          CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
          CREATE TABLE recent_values(field TEXT,value TEXT,used_at TEXT,PRIMARY KEY(field,value));").unwrap();
        let make = |title: &str, course_id: &str| Assignment { id:String::new(),course_id:course_id.into(),title:title.into(),description:String::new(),due_at:None,status:"todo".into(),submission_label:String::new(),submission_url:String::new(),submission_notes:String::new(),source_name:"notice".into(),source_text:String::new(),created_at:String::new(),updated_at:String::new(),custom_fields:HashMap::new() };
        let paths = vec![attachment.to_string_lossy().to_string()];
        let ids = save_assignments_batch_impl(&mut conn,BatchAssignmentInput{assignments:vec![make("One","course"),make("Two","course")],paths:paths.clone(),file_role:"prompt".into()}).unwrap();
        assert_eq!(ids.len(),2);
        fn count(conn: &Connection, table: &str) -> i64 { conn.query_row(&format!("SELECT COUNT(*) FROM {table}"),[],|r|r.get(0)).unwrap() }
        assert_eq!(count(&conn,"assignments"),2);
        assert_eq!(count(&conn,"assignment_files"),2);
        assert_eq!(count(&conn,"file_assets"),1);
        assert!(save_assignments_batch_impl(&mut conn,BatchAssignmentInput{assignments:vec![make("Three","course"),make("Bad","missing")],paths,file_role:"prompt".into()}).is_err());
        assert_eq!(count(&conn,"assignments"),2);
        for folder in ["one","two"] {
            std::fs::create_dir(dir.join(folder)).unwrap();
            std::fs::write(dir.join(folder).join("sheet.pdf"),folder).unwrap();
        }
        conn.execute("UPDATE courses SET folder_path=?1 WHERE id='course'",[dir.join("one").to_str().unwrap()]).unwrap();
        conn.execute("INSERT INTO courses VALUES('other',?1)",[dir.join("two").to_str().unwrap()]).unwrap();
        let ids = save_assignments_batch_impl(&mut conn,BatchAssignmentInput { assignments:vec![make("Relative one","course"),make("Relative two","other")],paths:vec!["sheet.pdf".into()],file_role:"prompt".into() }).unwrap();
        for (id, course) in ids.iter().zip(["course","other"]) {
            assert_eq!(conn.query_row("SELECT f.path FROM file_assets f JOIN assignment_files l ON l.file_id=f.id WHERE l.assignment_id=?1",[id],|r|r.get::<_,String>(0)).unwrap(),format!("course://{course}/sheet.pdf"));
        }
        std::fs::remove_file(dir.join("two/sheet.pdf")).unwrap();
        assert!(save_assignments_batch_impl(&mut conn,BatchAssignmentInput { assignments:vec![make("Rollback one","course"),make("Rollback two","other")],paths:vec!["sheet.pdf".into()],file_role:"prompt".into() }).is_err());
        assert_eq!(count(&conn,"assignments"),4);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn backup_and_restore_records() {
        let dir = std::env::temp_dir().join(format!("homeworkbook-db-test-{}",Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let db_path = dir.join("active.db");
        let backup_path = dir.join("backup.db");
        let mut conn = Connection::open(&db_path).unwrap();
        legacy_schema(&conn);
        conn.execute_batch("CREATE TABLE test_records(name TEXT); INSERT INTO test_records VALUES('original');
            INSERT INTO assignment_custom_fields VALUES('a','教学周','第 3 周');
            INSERT INTO common_files VALUES('c','f','textbook','课本');
            PRAGMA user_version=2;").unwrap();
        backup_impl(&conn,&backup_path.to_string_lossy()).unwrap();
        conn.execute("INSERT INTO test_records VALUES('later')",[]).unwrap();
        restore_impl(&mut conn,&backup_path.to_string_lossy()).unwrap();
        let names: Vec<String> = conn.prepare("SELECT name FROM test_records").unwrap().query_map([],|row|row.get(0)).unwrap().collect::<Result<_,_>>().unwrap();
        assert_eq!(names,vec!["original"]);
        let field: String = conn.query_row("SELECT field_value FROM assignment_custom_fields",[],|row|row.get(0)).unwrap();
        let common: String = conn.query_row("SELECT kind FROM common_files",[],|row|row.get(0)).unwrap();
        assert_eq!(field,"第 3 周");
        assert_eq!(common,"textbook");
        let version: i64 = conn.query_row("PRAGMA user_version",[],|row|row.get(0)).unwrap();
        assert_eq!(version,crate::assignment_workflow::SCHEMA_VERSION);
        conn.execute_batch(
            "INSERT INTO assignment_checkpoints VALUES ('a',NULL,'','','检查第 3 题','now');
            INSERT INTO assignment_activity VALUES ('receipt','a','{\"kind\":\"submission\",\"saved_at\":\"now\",\"destination\":\"\",\"file\":null,\"receipt\":\"回执\",\"confirmed\":true}');",
        ).unwrap();
        conn.execute("INSERT INTO file_assets(id,path) VALUES('gdrive-abcdefghij_123','gdrive:abcdefghij_123')",[]).unwrap();
        conn.execute("INSERT INTO sync_files(id,name,mime,drive_id,drive_resource_key,drive_unavailable) VALUES('gdrive-abcdefghij_123','Notes','application/pdf','abcdefghij_123','key_123',1)",[]).unwrap();
        backup_impl(&conn,backup_path.to_str().unwrap()).unwrap();
        conn.execute_batch("DELETE FROM sync_files WHERE id='gdrive-abcdefghij_123'; DELETE FROM assignment_checkpoints; DELETE FROM assignment_activity;").unwrap();
        restore_impl(&mut conn,backup_path.to_str().unwrap()).unwrap();
        let workflow_row: (String, i64) = conn.query_row(
            "SELECT note,(SELECT count(*) FROM assignment_activity WHERE assignment_id='a') FROM assignment_checkpoints WHERE assignment_id='a'",
            [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).unwrap();
        assert_eq!(workflow_row, ("检查第 3 题".into(), 1));
        let drive: (String,String,bool) = conn.query_row("SELECT drive_id,drive_resource_key,drive_unavailable FROM sync_files WHERE id='gdrive-abcdefghij_123'",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(drive,("abcdefghij_123".into(),"key_123".into(),true));
        let import_tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('assignment_import_course_map','assignment_import_links','assignment_import_ignored')",[],|row|row.get(0)).unwrap();
        assert_eq!(import_tables,3);
        drop(conn);
        std::fs::remove_file(db_path).unwrap();
        std::fs::remove_file(backup_path).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn restore_rejects_missing_schema_and_broken_references_before_replacing_live(){
        let dir=std::env::temp_dir().join(format!("restore-reject-{}",Uuid::new_v4()));std::fs::create_dir(&dir).unwrap();
        let mut live=Connection::open_in_memory().unwrap();legacy_schema(&live);
        let bad_path=dir.join("bad.db");let bad=Connection::open(&bad_path).unwrap();bad.execute_batch("CREATE TABLE unrelated(value TEXT); PRAGMA user_version=6").unwrap();
        assert!(restore_impl(&mut live,bad_path.to_str().unwrap()).is_err());
        assert_eq!(live.query_row("SELECT title FROM assignments WHERE id='a'",[],|r|r.get::<_,String>(0)).unwrap(),"Assignment");drop(bad);
        std::fs::remove_file(&bad_path).unwrap();
        let bad=Connection::open(&bad_path).unwrap();legacy_schema(&bad);bad.execute_batch("PRAGMA foreign_keys=OFF; UPDATE assignments SET course_id='missing'; PRAGMA user_version=6").unwrap();
        assert!(restore_impl(&mut live,bad_path.to_str().unwrap()).is_err());
        assert_eq!(live.query_row("SELECT course_id FROM assignments WHERE id='a'",[],|r|r.get::<_,String>(0)).unwrap(),"c");drop(bad);std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn backup_scrubs_sync_runtime_but_preserves_live_queue(){
        let dir=std::env::temp_dir().join(format!("backup-sync-{}",Uuid::new_v4()));std::fs::create_dir(&dir).unwrap();
        let conn=Connection::open_in_memory().unwrap();legacy_schema(&conn);crate::sync::migrate(&conn).unwrap();
        conn.execute_batch("UPDATE sync_runtime SET enabled=1,cursor=42,baseline_pending=2; INSERT INTO sync_outbox(entity_type,entity_id,data) VALUES('assignment','a','{\"title\":\"pending\"}');").unwrap();
        let path=dir.join("backup.db");backup_impl(&conn,path.to_str().unwrap()).unwrap();let backup=Connection::open(&path).unwrap();
        assert_eq!(backup.query_row("SELECT count(*) FROM sync_outbox",[],|r|r.get::<_,i64>(0)).unwrap(),0);assert_eq!(backup.query_row("SELECT enabled+cursor+baseline_pending FROM sync_runtime",[],|r|r.get::<_,i64>(0)).unwrap(),0);
        assert_eq!(conn.query_row("SELECT count(*) FROM sync_outbox",[],|r|r.get::<_,i64>(0)).unwrap(),1);drop(backup);std::fs::remove_dir_all(dir).unwrap();
    }

}
