//! Optional, explicit personal synchronization. Payloads are constructed from a fixed whitelist.
pub(crate) mod checkpoints;
pub(crate) mod watch;

use crate::db::AppState;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::State;

const MAX_FILE: usize = 20 * 1024 * 1024;
const MAX_BODY: usize = 2 * 1024 * 1024;
const MAX_FIELD_CODE_UNITS: usize = 100_000;
const DEFAULT_PAGE_LIMIT: usize = 500;
const RESPONSE_TOO_LARGE: &str = "同步响应超出大小限制";
const CAPABILITIES_TTL: Duration = Duration::from_secs(5 * 60);
static RUNNING: AtomicBool = AtomicBool::new(false);
static SYNC_CAPABILITIES: Mutex<Option<CachedCapabilities>> = Mutex::new(None);
#[cfg(target_os = "macos")]
static WORKSPACE_VISIBLE: std::sync::LazyLock<tokio::sync::watch::Sender<bool>> =
    std::sync::LazyLock::new(|| tokio::sync::watch::channel(false).0);

#[cfg(target_os = "macos")]
pub(crate) fn set_workspace_visible(visible: bool) {
    let changed = WORKSPACE_VISIBLE.send_if_modified(|current| {
        let changed = *current != visible;
        *current = visible;
        changed
    });
    if changed && !visible {
        watch::stop(None);
    }
}

struct Running;
impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Release);
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Mutation {
    pub entity_type: String,
    pub entity_id: String,
    pub data: Option<Value>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Operation {
    pub operation_id: String,
    pub changes: Vec<Mutation>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Entity {
    pub entity_type: String,
    pub entity_id: String,
    pub data: Option<Value>,
    pub seq: i64,
}
#[derive(Debug, Deserialize)]
struct Response {
    cursor: i64,
    changes: Vec<Entity>,
    acknowledged: Vec<String>,
    has_more: bool,
    server_time: String,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub client_type: String,
    pub created_at: String,
    pub last_seen_at: String,
    pub current: Option<bool>,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct PairRequest {
    pub pair_id: String,
    pub poll_secret: String,
    pub code: String,
    pub expires_at: String,
}
#[derive(Debug, Serialize, Deserialize)]
pub struct PairResult {
    pub state: String,
    #[serde(skip_serializing)]
    pub token: Option<String>,
    pub device: Option<Device>,
}
#[derive(Debug, Serialize)]
pub struct Status {
    enabled: bool,
    server_url: String,
    device_id: String,
    device_name: String,
    connected: bool,
    pending: i64,
    cursor: i64,
    last_synced_at: Option<String>,
    error: Option<String>,
    service_config_path: String,
    pub baseline_counts: Value,
}

#[derive(Debug, Serialize)]
pub struct RuntimeStatus {
    enabled: bool,
    connected: bool,
    pending: bool,
    cursor: i64,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Config {
    #[serde(default)]
    server_url: String,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    device_name: String,
    #[serde(default)]
    pair_id: String,
    #[serde(default)]
    last_synced_at: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

/// Reuse the existing device authorization and its bound origin. Only the
/// explicit AI commands construct requests through this connection.
pub(crate) struct CloudAiConnection(Config);

impl CloudAiConnection {
    pub(crate) async fn open(state: &AppState) -> Result<Self, String> {
        let config = read_config(state)?;
        ensure_active(state, &config)?;
        let health = request(&config, reqwest::Method::GET, "/api/health", None, false).await?;
        if health.get("service").and_then(Value::as_str) != Some("homework-personal-sync")
            || health
                .pointer("/capabilities/ai_desktop_proxy")
                .and_then(Value::as_bool)
                != Some(true)
        {
            return Err("当前个人云版本不支持桌面 AI 调用，请先更新个人云服务".into());
        }
        Ok(Self(config))
    }

    pub(crate) fn origin(&self) -> &str {
        &self.0.server_url
    }

    pub(crate) fn ensure_active(&self, state: &AppState) -> Result<(), String> {
        ensure_active(state, &self.0)
    }

    pub(crate) fn config_request(
        &self,
        state: &AppState,
    ) -> Result<reqwest::RequestBuilder, String> {
        self.request(state, reqwest::Method::GET, "/api/ai/desktop/config")
    }

    pub(crate) fn analysis_request(
        &self,
        state: &AppState,
    ) -> Result<reqwest::RequestBuilder, String> {
        self.request(state, reqwest::Method::POST, "/api/ai/desktop/analyze")
    }

    fn request(
        &self,
        state: &AppState,
        method: reqwest::Method,
        path: &'static str,
    ) -> Result<reqwest::RequestBuilder, String> {
        self.ensure_active(state)?;
        let origin = validate_url(self.origin())?;
        Ok(client()?
            .request(method, format!("{origin}{path}"))
            .bearer_auth(secret(&self.0.device_id)?))
    }
}

// All names below are compile-time constants. Paths, native signatures and credentials are absent.
struct Spec {
    kind: &'static str,
    table: &'static str,
    key: &'static str,
    columns: &'static [&'static str],
    filter: &'static str,
}
const SPECS: &[Spec] = &[
    Spec {
        kind: "semester",
        table: "semesters",
        key: "id",
        columns: &["name", "archived"],
        filter: "1",
    },
    Spec {
        kind: "course",
        table: "courses",
        key: "id",
        columns: &["semester_id", "name", "code"],
        filter: "1",
    },
    Spec {
        kind: "assignment",
        table: "assignments",
        key: "id",
        columns: &[
            "course_id",
            "title",
            "description",
            "due_at",
            "status",
            "submission_label",
            "submission_url",
            "submission_notes",
            "source_name",
            "source_text",
            "created_at",
            "updated_at",
            "trashed_at",
        ],
        filter: "1",
    },
    Spec {
        kind: "file",
        table: "sync_files",
        key: "id",
        columns: &["name", "mime", "size", "cloud_version", "drive_id", "drive_resource_key", "drive_unavailable", "course_path", "drive_path"],
        filter: "1",
    },
    Spec {
        kind: "link",
        table: "assignment_files",
        key: "id",
        columns: &[
            "assignment_id",
            "file_id",
            "role",
            "page",
            "chapter",
            "problem",
            "note",
        ],
        filter: "1",
    },
    Spec {
        kind: "common_file",
        table: "common_files",
        key: "course_id || ':' || file_id",
        columns: &["course_id", "file_id", "kind", "label"],
        filter: "1",
    },
    Spec {
        kind: "setting",
        table: "settings",
        key: "key",
        columns: &["value"],
        filter: "key IN ('theme','naming_template')",
    },
    Spec {
        kind: "module_state",
        table: "module_states",
        key: "module_id",
        columns: &["enabled"],
        filter: "module_id IN ('builtin.assignment.recurring','builtin.ai.assignment-import')",
    },
    Spec {
        kind: "provider",
        table: "assignment_import_providers",
        key: "id",
        columns: &["name", "kind", "base_url", "model"],
        filter: "1",
    },
    Spec {
        kind: "ai_setting",
        table: "assignment_import_settings",
        key: "key",
        columns: &["value"],
        filter: "key IN ('assignment_provider_id','material_provider_id','assignment_fallback_provider_ids')",
    },
    Spec {
        kind: "recurring_series",
        table: "recurring_series",
        key: "id",
        columns: &[
            "course_id",
            "name",
            "title_template",
            "description",
            "submission_label",
            "submission_url",
            "submission_notes",
            "rule_json",
            "due_rule_json",
            "max_occurrences",
            "end_at",
            "status",
            "created_at",
            "updated_at",
        ],
        filter: "1",
    },
    Spec {
        kind: "recurring_occurrence",
        table: "recurring_occurrences",
        key: "id",
        columns: &[
            "series_id",
            "sequence_no",
            "scheduled_at",
            "due_at",
            "state",
            "assignment_id",
            "overridden",
        ],
        filter: "1",
    },
    Spec {
        kind: "module_file_link",
        table: "module_file_links",
        key: "id",
        columns: &[
            "module_id",
            "owner_type",
            "owner_id",
            "owner_label",
            "file_id",
            "role",
            "note",
            "created_at",
        ],
        filter: "module_id='builtin.assignment.recurring'",
    },
    Spec {
        kind: "import_course_map", table: "assignment_import_course_map",
        key: "sync_source_id('import_course_map',json_array(module_id,account_key,remote_course_id))",
        columns: &["module_id", "account_key", "remote_course_id", "course_id"], filter: "1",
    },
    Spec {
        kind: "import_link", table: "assignment_import_links",
        key: "sync_source_id('import_link',json_array(module_id,account_key,remote_course_id,remote_assignment_id))",
        columns: &["module_id", "account_key", "remote_course_id", "remote_assignment_id", "assignment_id", "baseline"], filter: "1",
    },
    Spec {
        kind: "import_ignored", table: "assignment_import_ignored",
        key: "sync_source_id('import_ignored',json_array(module_id,account_key,remote_course_id,remote_assignment_id))",
        columns: &["module_id", "account_key", "remote_course_id", "remote_assignment_id", "baseline"], filter: "1",
    },
    Spec {
        kind: "history",
        table: "sync_business_history",
        key: "id",
        columns: &[
            "file_id",
            "link_id",
            "assignment_id",
            "assignment_title",
            "event_type",
            "occurred_at",
        ],
        filter: "1",
    },
    Spec {
        kind: "calendar",
        table: "recurring_semester_calendars",
        key: "semester_id",
        columns: &["semester_id", "week1_start_date"],
        filter: "1",
    },
];
fn sql_error(e: rusqlite::Error) -> String {
    format!("同步数据库操作失败：{e}")
}
fn exists(conn: &Connection, table: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |r| r.get(0),
    )
    .map_err(sql_error)
}
pub fn cloud_managed(conn: &Connection) -> Result<bool, String> {
    if !exists(conn, "sync_runtime")? {
        return Ok(false);
    }
    conn.query_row(
        "SELECT cloud_managed FROM sync_runtime WHERE id=1",
        [],
        |r| r.get::<_, bool>(0),
    )
    .map_err(sql_error)
}
fn prefixed(raw: &str, prefix: &str) -> String {
    // Only the two fixed composite key expressions need qualification.
    if raw.starts_with("sync_source_id(") {
        let (head, fields) = raw.split_once("json_array(").expect("static key");
        let fields = fields
            .trim_end_matches(')')
            .split(',')
            .map(|field| format!("{prefix}.{field}"))
            .collect::<Vec<_>>()
            .join(",");
        format!("{head}json_array({fields}))")
    } else if raw == "course_id || ':' || file_id" {
        format!("{prefix}.course_id || ':' || {prefix}.file_id")
    } else {
        format!("{prefix}.{raw}")
    }
}
fn filter(spec: &Spec, prefix: &str) -> String {
    if spec.filter == "1" {
        "1".into()
    } else {
        spec.filter
            .replace("module_id", &format!("{prefix}.module_id"))
            .replace("key ", &format!("{prefix}.key "))
    }
}
fn object(spec: &Spec, prefix: &str) -> String {
    let mut fields = spec
        .columns
        .iter()
        .filter(|c| !matches!((spec.kind, **c), ("file", "cloud_version") | ("assignment", "trashed_at")))
        .map(|c| {
            if spec.kind == "module_state" && *c == "enabled" {
                format!("'{c}',json(CASE WHEN {prefix}.{c} THEN 'true' ELSE 'false' END)")
            } else {
                format!("'{c}',{prefix}.{c}")
            }
        })
        .collect::<Vec<_>>();
    if spec.kind == "assignment" {
        fields.push(format!("'custom_fields',json(COALESCE((SELECT json_group_object(field_key,field_value) FROM assignment_custom_fields WHERE assignment_id={prefix}.id),'{{}}'))"));
    }
    let data = format!("json_object({})", fields.join(","));
    if spec.kind == "assignment" {
        // A baseline missing trash state must not restore an assignment on another device.
        // Explicit restores are captured by the separate per-field UPDATE trigger.
        format!("CASE WHEN {prefix}.trashed_at IS NULL THEN {data} ELSE json_set({data},'$.trashed_at',{prefix}.trashed_at) END")
    } else {
        data
    }
}
fn queue_sql(kind: &str, key: &str, data: &str) -> String {
    format!("INSERT INTO sync_outbox(entity_type,entity_id,data) VALUES('{kind}',{key},{data});")
}

/// Versioned, repeatable migration shared by startup and restore. Module schemas must exist first.
pub fn migrate(conn: &Connection) -> Result<(), String> {
    conn.create_scalar_function(
        "sync_source_id",
        2,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8
            | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let kind = ctx.get::<String>(0)?;
            let encoded = ctx.get::<String>(1)?;
            let parts: Vec<String> = serde_json::from_str(&encoded)
                .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
            Ok(crate::import_sync::source_id(
                &kind,
                &parts.iter().map(String::as_str).collect::<Vec<_>>(),
            ))
        },
    )
    .map_err(sql_error)?;
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(sql_error)?;
    if version > crate::assignment_workflow::SCHEMA_VERSION {
        return Err("数据库由较新版本创建，请升级应用".into());
    }
    conn.execute_batch("SAVEPOINT sync_migrate")
        .map_err(sql_error)?;
    let result = (|| -> Result<(), String> {
        conn.execute_batch("CREATE TABLE IF NOT EXISTS sync_runtime(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0,replaying INTEGER NOT NULL DEFAULT 0,cloud_managed INTEGER NOT NULL DEFAULT 0,cursor INTEGER NOT NULL DEFAULT 0,baseline_done INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO sync_runtime(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS sync_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,operation_id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))) UNIQUE,entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,data TEXT);
      CREATE TABLE IF NOT EXISTS sync_shadow(entity_type TEXT NOT NULL,entity_id TEXT NOT NULL,data TEXT,seq INTEGER NOT NULL,PRIMARY KEY(entity_type,entity_id));
      CREATE TABLE IF NOT EXISTS sync_business_history(id TEXT PRIMARY KEY,file_id TEXT NOT NULL DEFAULT '',link_id TEXT NOT NULL DEFAULT '',assignment_id TEXT NOT NULL DEFAULT '',assignment_title TEXT NOT NULL DEFAULT '',event_type TEXT NOT NULL,occurred_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_files(id TEXT PRIMARY KEY REFERENCES file_assets(id) ON DELETE CASCADE,name TEXT NOT NULL,mime TEXT NOT NULL DEFAULT 'application/octet-stream',size INTEGER,cloud_version TEXT);").map_err(sql_error)?;
        if version < 9 { conn.execute_batch("PRAGMA user_version=9").map_err(sql_error)?; }
        let columns = { let mut stmt = conn.prepare("PRAGMA table_info(sync_files)").map_err(sql_error)?;
            let rows = stmt.query_map([], |r| r.get::<_,String>(1)).map_err(sql_error)?;
            rows.collect::<Result<Vec<_>,_>>().map_err(sql_error)? };
        for (column, definition) in [("drive_id", "TEXT"), ("drive_resource_key", "TEXT"), ("drive_unavailable", "INTEGER NOT NULL DEFAULT 0"), ("course_path", "TEXT"), ("drive_path", "TEXT")] {
            if !columns.iter().any(|c| c == column) { conn.execute_batch(&format!("ALTER TABLE sync_files ADD COLUMN {column} {definition}")).map_err(sql_error)?; }
        }
        let needs_archive_column = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='semesters')
                AND NOT EXISTS(SELECT 1 FROM pragma_table_info('semesters') WHERE name='archived')",
            [], |row| row.get::<_, bool>(0),
        ).map_err(sql_error)?;
        if needs_archive_column {
            conn.execute_batch("ALTER TABLE semesters ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1));").map_err(sql_error)?;
        }
        if exists(conn, "assignments")? {
            crate::assignment_workflow::ensure_trash_column(conn)?;
        }
        let has_baseline: bool = {
            let mut stmt = conn
                .prepare("PRAGMA table_info(sync_runtime)")
                .map_err(sql_error)?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(1))
                .map_err(sql_error)?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(sql_error)?
                .iter()
                .any(|s| s == "baseline_pending")
        };
        if !has_baseline {
            conn.execute_batch(
                "ALTER TABLE sync_runtime ADD COLUMN baseline_pending INTEGER NOT NULL DEFAULT 0",
            )
            .map_err(sql_error)?;
        }
        conn.execute_batch("CREATE TRIGGER IF NOT EXISTS drive_asset_identity BEFORE UPDATE OF id,path ON file_assets WHEN OLD.path LIKE 'gdrive:%' AND (NEW.path IS NOT OLD.path OR NEW.id IS NOT OLD.id) BEGIN SELECT RAISE(ABORT,'Drive identity is immutable'); END;
          CREATE TRIGGER IF NOT EXISTS drive_metadata_identity BEFORE UPDATE OF drive_id ON sync_files WHEN OLD.drive_id IS NOT NULL AND NEW.drive_id IS NOT OLD.drive_id BEGIN SELECT RAISE(ABORT,'Drive identity is immutable'); END;").map_err(sql_error)?;
        // Old clients synthesized an invalid empty reference for web attachments.
        // Repair queued patches as well, without emitting another metadata edit.
        conn.execute_batch("
            UPDATE sync_runtime SET replaying=1 WHERE id=1;
            UPDATE sync_files SET course_path=NULL WHERE course_path='';
            DELETE FROM sync_outbox WHERE entity_type='file'
              AND json_extract(data,'$.course_path')=''
              AND json_extract(data,'$.drive_path') IS NULL
              AND json_remove(data,'$.course_path','$.drive_path')='{}';
            UPDATE sync_outbox SET data=json_remove(data,'$.course_path')
              WHERE entity_type='file' AND json_extract(data,'$.course_path')='';
            UPDATE sync_runtime SET replaying=0 WHERE id=1;
        ").map_err(sql_error)?;
        install_triggers(conn)
    })();
    match result {
        Ok(()) => conn
            .execute_batch("RELEASE sync_migrate")
            .map_err(sql_error),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK TO sync_migrate; RELEASE sync_migrate");
            Err(e)
        }
    }
}
fn install_triggers(conn: &Connection) -> Result<(), String> {
    // Some schema 11 builds paired course_path with a Drive extension. This
    // client installs its own course_path trigger and must not enqueue both.
    conn.execute_batch("DROP TRIGGER IF EXISTS sync_file_update_location").map_err(sql_error)?;
    for spec in SPECS {
        if !exists(conn, spec.table)? {
            continue;
        }
        let guard = "(SELECT enabled=1 AND replaying=0 FROM sync_runtime WHERE id=1)";
        for (event, prefix) in [("INSERT", "NEW"), ("DELETE", "OLD")] {
            let data = if event == "DELETE" {
                "NULL".into()
            } else {
                object(spec, prefix)
            };
            conn.execute_batch(&format!("DROP TRIGGER IF EXISTS sync_{}_{}; CREATE TRIGGER sync_{}_{} AFTER {event} ON {} WHEN {guard} AND ({}) BEGIN {} END;",spec.kind,event.to_lowercase(),spec.kind,event.to_lowercase(),spec.table,filter(spec,prefix),queue_sql(spec.kind,&prefixed(spec.key,prefix),&data))).map_err(sql_error)?;
        }
        if import_keys(spec.kind).is_some() {
            let changed = spec
                .columns
                .iter()
                .map(|col| format!("NEW.{col} IS NOT OLD.{col}"))
                .collect::<Vec<_>>()
                .join(" OR ");
            conn.execute_batch(&format!("DROP TRIGGER IF EXISTS sync_{}_update; CREATE TRIGGER sync_{}_update AFTER UPDATE ON {} WHEN {guard} AND ({changed}) BEGIN {} END;",spec.kind,spec.kind,spec.table,queue_sql(spec.kind,&prefixed(spec.key,"NEW"),&object(spec,"NEW")))).map_err(sql_error)?;
            continue;
        }
        if spec.kind == "recurring_occurrence" {
            // These fields describe one user intent. Splitting a deletion into separate
            // state and assignment patches lets the server observe an invalid half-state.
            for col in ["state", "assignment_id", "overridden"] {
                conn.execute_batch(&format!(
                    "DROP TRIGGER IF EXISTS sync_recurring_occurrence_update_{col}"
                ))
                .map_err(sql_error)?;
            }
            conn.execute_batch(&format!("DROP TRIGGER IF EXISTS sync_recurring_occurrence_update_intent; CREATE TRIGGER sync_recurring_occurrence_update_intent AFTER UPDATE OF state,assignment_id,overridden ON recurring_occurrences WHEN {guard} AND (NEW.state IS NOT OLD.state OR NEW.assignment_id IS NOT OLD.assignment_id OR NEW.overridden IS NOT OLD.overridden) BEGIN {} END;",queue_sql(spec.kind,"NEW.id","json_object('state',NEW.state,'assignment_id',NEW.assignment_id,'overridden',NEW.overridden)"))).map_err(sql_error)?;
        }
        if spec.kind == "file" {
            conn.execute_batch(&format!(
                "DROP TRIGGER IF EXISTS sync_file_update_course_path;
                 DROP TRIGGER IF EXISTS sync_file_update_drive_path;
                 DROP TRIGGER IF EXISTS sync_file_update_location;
                 CREATE TRIGGER sync_file_update_location AFTER UPDATE OF course_path,drive_path ON sync_files
                 WHEN {guard} AND (NEW.course_path IS NOT OLD.course_path OR NEW.drive_path IS NOT OLD.drive_path)
                 BEGIN {} END;",
                queue_sql("file", "NEW.id", "json_object('course_path',NEW.course_path,'drive_path',NEW.drive_path)")
            )).map_err(sql_error)?;
        }
        for col in spec.columns {
            if spec.kind == "file" && matches!(*col, "course_path" | "drive_path") {
                continue;
            }
            if spec.kind == "recurring_occurrence"
                && matches!(*col, "state" | "assignment_id" | "overridden")
            {
                continue;
            }
            if spec.kind == "file" && *col == "cloud_version" {
                conn.execute_batch("DROP TRIGGER IF EXISTS sync_file_update_cloud_version")
                    .map_err(sql_error)?;
                continue;
            }
            conn.execute_batch(&format!("DROP TRIGGER IF EXISTS sync_{}_update_{col}; CREATE TRIGGER sync_{}_update_{col} AFTER UPDATE OF {col} ON {} WHEN {guard} AND ({}) AND NEW.{col} IS NOT OLD.{col} BEGIN {} END;",spec.kind,spec.kind,spec.table,filter(spec,"NEW"),queue_sql(spec.kind,&prefixed(spec.key,"NEW"),&if spec.kind=="module_state"&&*col=="enabled"{format!("json_object('{col}',json(CASE WHEN NEW.{col} THEN 'true' ELSE 'false' END))")}else{format!("json_object('{col}',NEW.{col})")}))).map_err(sql_error)?;
        }
    }
    if exists(conn, "assignment_custom_fields")? {
        for (event, prefix) in [("INSERT", "NEW"), ("UPDATE", "NEW"), ("DELETE", "OLD")] {
            conn.execute_batch(&format!("CREATE TRIGGER IF NOT EXISTS sync_custom_{} AFTER {event} ON assignment_custom_fields WHEN (SELECT enabled=1 AND replaying=0 FROM sync_runtime WHERE id=1) AND EXISTS(SELECT 1 FROM assignments WHERE id={prefix}.assignment_id) BEGIN {} END;",event.to_lowercase(),queue_sql("assignment",&format!("{prefix}.assignment_id"),&format!("json_object('custom_fields',json(COALESCE((SELECT json_group_object(field_key,field_value) FROM assignment_custom_fields WHERE assignment_id={prefix}.assignment_id),'{{}}')))")))).map_err(sql_error)?;
        }
    }
    // New local file identities acquire only their basename. No absolute path enters sync_files.
    if exists(conn, "file_assets")? {
        for event in ["INSERT", "UPDATE OF path"] {
            let suffix = if event == "INSERT" {
                "insert"
            } else {
                "update"
            };
            conn.execute_batch(&format!("DROP TRIGGER IF EXISTS sync_file_identity_{suffix}; CREATE TRIGGER sync_file_identity_{suffix} AFTER {event} ON file_assets WHEN (SELECT (enabled=1 OR EXISTS(SELECT 1 FROM sync_files WHERE id=NEW.id)) AND replaying=0 FROM sync_runtime WHERE id=1) AND NEW.path NOT LIKE 'cloud://%' AND NEW.path NOT LIKE 'gdrive:%' BEGIN INSERT INTO sync_files(id,name,course_path,drive_path) VALUES(NEW.id,(WITH RECURSIVE parts(s) AS (SELECT replace(NEW.path,char(92),'/') UNION ALL SELECT substr(s,instr(s,'/')+1) FROM parts WHERE instr(s,'/')>0) SELECT CASE WHEN NEW.path LIKE 'course://%' OR NEW.path LIKE 'drive://%' THEN replace(replace(s,'%5C',char(92)),'%25','%') ELSE s END FROM parts WHERE instr(s,'/')=0),CASE WHEN NEW.path LIKE 'course://%' THEN NEW.path END,CASE WHEN NEW.path LIKE 'drive://%' THEN NEW.path END) ON CONFLICT(id) DO UPDATE SET name=excluded.name,course_path=excluded.course_path,drive_path=excluded.drive_path; END;")).map_err(sql_error)?;
        }
    }
    if exists(conn, "file_history")? {
        conn.execute_batch("CREATE TRIGGER IF NOT EXISTS sync_business_audit AFTER INSERT ON file_history WHEN (SELECT enabled=1 AND replaying=0 FROM sync_runtime WHERE id=1) AND NEW.event_type NOT IN ('tracking_started','content_changed','renamed','rename_undone','relocated') BEGIN INSERT OR IGNORE INTO sync_business_history(id,file_id,link_id,assignment_id,assignment_title,event_type,occurred_at) VALUES(NEW.id,NEW.file_id,NEW.link_id,NEW.assignment_id,NEW.assignment_title,NEW.event_type,NEW.occurred_at); END;").map_err(sql_error)?;
    }
    Ok(())
}

fn config_path(state: &AppState) -> Result<PathBuf, String> {
    Ok(state
        .modules_dir
        .parent()
        .ok_or("数据目录无效")?
        .join("sync-device.json"))
}
fn service_config_path(state: &AppState) -> Result<PathBuf, String> {
    Ok(config_path(state)?.with_file_name("services.json"))
}
fn read_device_config(state: &AppState) -> Result<Config, String> {
    let p = config_path(state)?;
    if !p.exists() {
        return Ok(Config::default());
    }
    serde_json::from_slice(&std::fs::read(p).map_err(|_| "无法读取本机同步设置")?)
        .map_err(|_| "本机同步设置损坏，请断开后重新配对".into())
}
fn read_config(state: &AppState) -> Result<Config, String> {
    let c = read_device_config(state)?;
    let selected = crate::service_config::load_or_create(&service_config_path(state)?, &c.server_url)?;
    let bound_origin = if c.server_url.is_empty() { String::new() } else { validate_url(&c.server_url)? };
    if bound_origin == selected.sync.server_url {
        return Ok(Config { server_url: bound_origin, ..c });
    }
    // Never retarget an existing bearer credential or pending pairing to another origin.
    Ok(Config {
        server_url: selected.sync.server_url,
        device_name: c.device_name,
        error: if !c.device_id.is_empty() || !c.pair_id.is_empty() {
            Some("服务地址已变更，旧授权已停用；请重新配对并确认同步范围".into())
        } else { None },
        ..Config::default()
    })
}
fn write_config(state: &AppState, c: &Config) -> Result<(), String> {
    if !c.server_url.is_empty() {
        let selected = crate::service_config::load_or_create(&service_config_path(state)?, "")?;
        if selected.sync.server_url != c.server_url {
            return Err("服务配置已改变，已停止保存旧设备连接".into());
        }
    }
    let p = config_path(state)?;
    let bytes = serde_json::to_vec(c).map_err(|_| "无法保存同步设置")?;
    crate::service_config::atomic_write(&p, &bytes)
}
fn key(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("app.homeworkbook.local.sync", id)
        .map_err(|_| "无法访问系统凭据存储".into())
}
fn secret(id: &str) -> Result<String, String> {
    if id.is_empty() { return Err("请先配对设备".into()); }
    key(id)?
        .get_password()
        .map_err(|_| "请解锁系统凭据存储或重新配对设备".into())
}
fn save_secret(id: &str, value: &str) -> Result<(), String> {
    key(id)?
        .set_password(value)
        .map_err(|_| "无法保存到系统凭据存储；不会回退到明文".into())
}
fn forget_secret(id: &str) {
    if id.is_empty() { return; }
    if let Ok(k) = key(id) {
        let _ = k.delete_credential();
    }
}
fn validate_url(raw: &str) -> Result<String, String> {
    crate::service_config::normalize_origin(raw)
}
fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("homeworkbook-desktop/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法创建同步连接".into())
}
async fn json_response(mut r: reqwest::Response) -> Result<Value, String> {
    let status = r.status();
    if !status.is_success() {
        let reason = if matches!(
            status,
            reqwest::StatusCode::BAD_REQUEST | reqwest::StatusCode::PAYLOAD_TOO_LARGE
        ) {
            sync_rejection(&mut r).await
        } else {
            None
        };
        return Err(match reason {
            Some(reason) => format!("同步请求失败（HTTP {}）：{reason}", status.as_u16()),
            None => format!("同步请求失败（HTTP {}）", status.as_u16()),
        });
    }
    if r.content_length().is_some_and(|n| n > MAX_BODY as u64) {
        return Err(RESPONSE_TOO_LARGE.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(|_| "同步响应读取失败")? {
        if bytes.len() + chunk.len() > MAX_BODY {
            return Err(RESPONSE_TOO_LARGE.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice(&bytes).map_err(|_| "同步服务返回格式无效".into())
}

async fn sync_rejection(response: &mut reqwest::Response) -> Option<&'static str> {
    const LIMIT: usize = 2048;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > LIMIT {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    let error: Value = serde_json::from_slice(&body).ok()?;
    // Only display known reasons. Never echo private service responses to the UI.
    match error.get("error")?.as_str()? {
        "Unsupported field" => Some("服务版本不支持某个同步字段"),
        "Invalid sync request" => Some("同步游标或请求批次无效"),
        "Invalid course reference" => Some("课程文件引用无效"),
        "Missing parent" => Some("服务器缺少关联记录"),
        "Occurrences are server managed" => Some("周期作业实例由服务端管理"),
        "Invalid recurrence configuration" => Some("周期计划配置无效"),
        "Value too long" => Some("有文本字段超过同步限制，请缩短该字段后再同步"),
        "Sync entry exceeds response limit" => Some("云端有单条记录超过 2 MiB 响应限制，当前游标无法继续。记录未跳过"),
        "Entity exceeds sync response limit" => Some("此变更将导致云端单条记录超过 2 MiB，请缩短内容后再同步。本机数据已保留"),
        "Request too large" => Some("本次同步请求超过 2 MiB，请缩短单条记录中的内容"),
        _ => None,
    }
}

async fn request(
    c: &Config,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
    auth: bool,
) -> Result<Value, String> {
    let origin = validate_url(&c.server_url)?;
    let credential = if auth { Some(secret(&c.device_id)?) } else { None };
    request_with_client(&client()?, &origin, method, path, body, credential.as_deref()).await
}

async fn request_with_client(
    http: &reqwest::Client,
    origin: &str,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
    credential: Option<&str>,
) -> Result<Value, String> {
    let mut req = http.request(method, format!("{origin}{path}"));
    if let Some(token) = credential {
        req = req.bearer_auth(token);
    }
    if let Some(b) = body {
        req = req.json(&b)
    }
    json_response(
        req.send()
            .await
            .map_err(|_| "无法连接同步服务，请检查网络或设备授权")?,
    )
    .await
}
fn counts(conn: &Connection) -> Result<Value, String> {
    let mut result = Map::new();
    for spec in SPECS {
        if exists(conn, spec.table)? {
            let n: i64 = conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM {} WHERE {}", spec.table, spec.filter),
                    [],
                    |r| r.get(0),
                )
                .map_err(sql_error)?;
            result.insert(spec.kind.into(), json!(n));
        }
    }
    Ok(Value::Object(result))
}
fn ensure_active(state: &AppState, expected: &Config) -> Result<(), String> {
    if expected.device_id.is_empty() { return Err("请先配对设备".into()); }
    let actual = read_config(state)?;
    if actual.device_id != expected.device_id || actual.server_url != expected.server_url {
        return Err("设备连接已改变，已停止本轮同步".into());
    }
    let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    let enabled: bool = conn
        .query_row("SELECT enabled FROM sync_runtime WHERE id=1", [], |r| {
            r.get(0)
        })
        .map_err(sql_error)?;
    if !enabled {
        return Err("同步已暂停".into());
    }
    Ok(())
}
fn status(state: &AppState) -> Result<Status, String> {
    let c = read_config(state)?;
    let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    let (enabled, cursor): (bool, i64) = conn
        .query_row(
            "SELECT enabled,cursor FROM sync_runtime WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(sql_error)?;
    let pending = conn
        .query_row("SELECT count(*) FROM sync_outbox", [], |r| r.get(0))
        .map_err(sql_error)?;
    Ok(Status {
        enabled: enabled && !c.device_id.is_empty(),
        server_url: c.server_url,
        connected: !c.device_id.is_empty(),
        device_id: c.device_id,
        device_name: c.device_name,
        pending,
        cursor,
        last_synced_at: c.last_synced_at,
        error: c.error,
        service_config_path: service_config_path(state)?.to_string_lossy().into_owned(),
        baseline_counts: counts(&conn)?,
    })
}
#[tauri::command]
pub fn sync_status(state: State<'_, AppState>) -> Result<Status, String> {
    status(&state)
}

fn runtime_status(state: &AppState) -> Result<RuntimeStatus, String> {
    let config = read_config(state)?;
    let connected = !config.device_id.is_empty();
    if !connected {
        return Ok(RuntimeStatus { enabled: false, connected, pending: false, cursor: 0 });
    }
    // Recheck legacy capabilities so data parked for unsupported fields can
    // resume after a Worker upgrade, even if the remote cursor didn't change.
    let needs_capabilities = SYNC_CAPABILITIES.lock().map_or(true, |cache| {
        cache.as_ref().filter(|entry| {
            entry.server_url == config.server_url && entry.device_id == config.device_id
        }).is_none_or(|entry| {
            let capabilities = entry.capabilities;
            entry.checked_at.elapsed() >= CAPABILITIES_TTL
                && !(capabilities.course_paths && capabilities.drive_paths && capabilities.ai_routing
                    && capabilities.semester_archive && capabilities.assignment_trash)
        })
    });
    let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    conn.query_row(
        "SELECT enabled, cursor, baseline_pending != 0 OR EXISTS(SELECT 1 FROM sync_outbox)
         FROM sync_runtime WHERE id=1",
        [],
        |row| Ok(RuntimeStatus {
            enabled: row.get(0)?,
            connected,
            cursor: row.get(1)?,
            pending: row.get::<_, bool>(2)? || needs_capabilities,
        }),
    ).map_err(sql_error)
}

#[tauri::command]
pub async fn sync_runtime_status(state: State<'_, AppState>) -> Result<RuntimeStatus, String> {
    runtime_status(&state)
}
#[tauri::command]
pub fn sync_open_service_config_directory(state: State<'_, AppState>) -> Result<(), String> {
    let path = service_config_path(&state)?;
    // This also works when services.json is malformed so the user can repair it.
    open::that(path.parent().ok_or("数据目录无效")?).map_err(|_| "无法打开服务配置文件夹".into())
}
#[tauri::command]
pub async fn sync_pair_start(
    state: State<'_, AppState>,
    server_url: String,
    device_name: String,
) -> Result<Value, String> {
    if device_name.trim().is_empty() || device_name.len() > 100 {
        return Err("请输入不超过100字符的设备名称".into());
    }
    if !read_config(&state)?.device_id.is_empty() {
        return Err("请先断开当前设备连接".into());
    }
    let c = Config {
        server_url: validate_url(&server_url)?,
        device_name: device_name.trim().into(),
        ..Config::default()
    };
    crate::service_config::select_origin(&service_config_path(&state)?, &c.server_url)?;
    let v = request(
        &c,
        reqwest::Method::POST,
        "/api/pair/start",
        Some(json!({"device_name":c.device_name,"client_type":"desktop"})),
        false,
    )
    .await?;
    let pair: PairRequest = serde_json::from_value(v).map_err(|_| "配对响应无效")?;
    save_secret(&format!("pair:{}", pair.pair_id), &pair.poll_secret)?;
    let c = Config {
        pair_id: pair.pair_id.clone(),
        ..c
    };
    write_config(&state, &c)?;
    Ok(json!({"pair_id":pair.pair_id,"code":pair.code,"expires_at":pair.expires_at}))
}
fn accept_device(state: &AppState, mut c: Config, result: &PairResult) -> Result<(), String> {
    let active = read_config(state)?;
    if active.server_url != c.server_url || !active.device_id.is_empty() {
        return Err("服务配置或设备连接已改变，请重新配对".into());
    }
    let device = result.device.as_ref().ok_or("配对响应缺少设备")?;
    let token = result.token.as_ref().ok_or("配对响应缺少凭据")?;
    if device.id.is_empty() || token.is_empty() {
        return Err("设备授权无效".into());
    }
    save_secret(&device.id, token)?;
    if !c.pair_id.is_empty() {
        forget_secret(&format!("pair:{}", c.pair_id));
    }
    c.device_id = device.id.clone();
    c.device_name = device.name.clone();
    c.pair_id.clear();
    c.error = None;
    write_config(state, &c)?;
    let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    conn.execute_batch("UPDATE sync_runtime SET enabled=0,cursor=0,baseline_done=0,baseline_pending=0; DELETE FROM sync_outbox; DELETE FROM sync_shadow;").map_err(sql_error)
}
#[tauri::command]
pub async fn sync_pair_poll(state: State<'_, AppState>) -> Result<PairResult, String> {
    let c = read_config(&state)?;
    if c.pair_id.is_empty() {
        return Err("没有等待中的配对请求".into());
    }
    let poll = secret(&format!("pair:{}", c.pair_id))?;
    let v = request(
        &c,
        reqwest::Method::POST,
        "/api/pair/poll",
        Some(json!({"pair_id":c.pair_id,"poll_secret":poll})),
        false,
    )
    .await?;
    let r: PairResult = serde_json::from_value(v).map_err(|_| "配对响应无效")?;
    if r.state == "approved" {
        accept_device(&state, c, &r)?;
    }
    Ok(r)
}
#[tauri::command]
pub async fn sync_bootstrap(
    state: State<'_, AppState>,
    server_url: String,
    device_name: String,
    bootstrap_secret: String,
) -> Result<Status, String> {
    if !read_config(&state)?.device_id.is_empty() {
        return Err("请先断开当前设备连接".into());
    }
    if device_name.trim().is_empty() || device_name.len() > 100 || bootstrap_secret.is_empty() {
        return Err("设备名称或初始化授权无效".into());
    }
    let c = Config {
        server_url: validate_url(&server_url)?,
        device_name: device_name.trim().into(),
        ..Config::default()
    };
    crate::service_config::select_origin(&service_config_path(&state)?, &c.server_url)?;
    let v=request(&c,reqwest::Method::POST,"/api/bootstrap",Some(json!({"bootstrap_secret":bootstrap_secret,"device_name":c.device_name,"client_type":"desktop"})),false).await?;
    let r = PairResult {
        state: "approved".into(),
        token: v.get("token").and_then(Value::as_str).map(str::to_owned),
        device: Some(
            serde_json::from_value(v.get("device").cloned().ok_or("初始化响应无效")?)
                .map_err(|_| "初始化设备无效")?,
        ),
    };
    accept_device(&state, c, &r)?;
    status(&state)
}

fn seed_files(conn: &Connection) -> Result<(), String> {
    let rows = {
        let mut stmt = conn
            .prepare("SELECT f.id,f.path FROM file_assets f LEFT JOIN sync_files s ON s.id=f.id
                      WHERE s.id IS NULL OR (f.path NOT LIKE 'cloud://%' AND f.path NOT LIKE 'gdrive:%'
                        AND (s.course_path IS NOT CASE WHEN f.path LIKE 'course://%' THEN f.path END
                          OR s.drive_path IS NOT CASE WHEN f.path LIKE 'drive://%' THEN f.path END))")
            .map_err(sql_error)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(sql_error)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(sql_error)?
    };
    for (id, path) in rows {
        let course = path.starts_with("course://").then_some(path.as_str());
        let drive = path.starts_with("drive://").then_some(path.as_str());
        let name = if course.is_some() || drive.is_some() {
            path.rsplit('/').next().unwrap_or("附件").replace("%5C", "\\").replace("%25", "%")
        } else {
            Path::new(&path).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "附件".into())
        };
        conn.execute(
            "INSERT OR IGNORE INTO sync_files(id,name,course_path,drive_path) VALUES(?1,?2,?3,?4)",
            params![id, name, course, drive],
        )
        .map_err(sql_error)?;
        // An absolute download location may coexist with a remote course reference.
        // Only actual path edits (handled by the identity trigger) may clear it.
        if course.is_some() || drive.is_some() {
            conn.execute("UPDATE sync_files SET course_path=?2,drive_path=?3,name=?4 WHERE id=?1 AND (course_path IS NOT ?2 OR drive_path IS NOT ?3 OR name IS NOT ?4)", params![id,course,drive,name]).map_err(sql_error)?;
        }
    }
    Ok(())
}
fn seed_baseline(conn: &Connection) -> Result<(), String> {
    seed_files(conn)?;
    if exists(conn, "file_history")? {
        conn.execute_batch("INSERT OR IGNORE INTO sync_business_history(id,file_id,link_id,assignment_id,assignment_title,event_type,occurred_at) SELECT id,file_id,link_id,assignment_id,assignment_title,event_type,occurred_at FROM file_history WHERE event_type NOT IN ('tracking_started','content_changed','renamed','rename_undone','relocated')").map_err(sql_error)?;
    }
    for spec in SPECS {
        if !exists(conn, spec.table)? {
            continue;
        }
        let rows = {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT {},{} FROM {} x WHERE {}",
                    prefixed(spec.key, "x"),
                    object(spec, "x"),
                    spec.table,
                    filter(spec, "x")
                ))
                .map_err(sql_error)?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(sql_error)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(sql_error)?
        };
        for (id, raw) in rows {
            let current: Value = serde_json::from_str(&raw).map_err(|_| "本地同步数据无效")?;
            let old: Option<Option<String>> = conn
                .query_row(
                    "SELECT data FROM sync_shadow WHERE entity_type=?1 AND entity_id=?2",
                    params![spec.kind, id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(sql_error)?;
            if matches!(old, Some(None)) && spec.kind != "common_file" {
                continue;
            } // A re-added common association necessarily reuses its composite key.
            let old_data = old
                .flatten()
                .and_then(|v| serde_json::from_str::<Value>(&v).ok());
            let mut patch: Map<String, Value> = current
                .as_object()
                .ok_or("同步实体格式无效")?
                .iter()
                .filter(|(k, v)| old_data.as_ref().and_then(|d| d.get(*k)) != Some(*v))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            if !patch.is_empty() {
                if let Some(keys) = import_keys(spec.kind) {
                    for key in keys {
                        patch.insert((*key).into(), current[*key].clone());
                    }
                }
            }
            // Re-enable computes a diff instead of firing triggers, but must preserve
            // the same atomic recurrence intent as a live edit.
            if spec.kind == "recurring_occurrence"
                && ["state", "assignment_id", "overridden"]
                    .iter()
                    .any(|key| patch.contains_key(*key))
            {
                for key in ["state", "assignment_id", "overridden"] {
                    patch.insert(key.into(), current[key].clone());
                }
            }
            if !patch.is_empty() {
                conn.execute(
                    "INSERT INTO sync_outbox(entity_type,entity_id,data) VALUES(?1,?2,?3)",
                    params![spec.kind, id, Value::Object(patch).to_string()],
                )
                .map_err(sql_error)?;
            }
        }
        let gone = {
            let mut stmt=conn.prepare("SELECT entity_id,data FROM sync_shadow WHERE entity_type=?1 AND data IS NOT NULL").map_err(sql_error)?;
            let rows = stmt
                .query_map([spec.kind], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .map_err(sql_error)?;
            rows.collect::<Result<Vec<_>, _>>().map_err(sql_error)?
        };
        for (id, raw) in gone {
            let data: Value = serde_json::from_str(&raw).map_err(|_| "同步基线损坏")?;
            let keys = sql_key(spec, &id, &data)?;
            let predicate = keys
                .iter()
                .enumerate()
                .map(|(i, (k, _))| format!("{k}=?{}", i + 1))
                .collect::<Vec<_>>()
                .join(" AND ");
            let exists: bool = conn
                .query_row(
                    &format!(
                        "SELECT EXISTS(SELECT 1 FROM {} WHERE {predicate})",
                        spec.table
                    ),
                    rusqlite::params_from_iter(keys.iter().map(|(_, v)| value_sql(v))),
                    |r| r.get(0),
                )
                .map_err(sql_error)?;
            if !exists {
                conn.execute(
                    "INSERT INTO sync_outbox(entity_type,entity_id,data) VALUES(?1,?2,NULL)",
                    params![spec.kind, id],
                )
                .map_err(sql_error)?;
            }
        }
    }
    Ok(())
}
#[tauri::command]
pub fn sync_set_enabled(state: State<'_, AppState>, enabled: bool) -> Result<Status, String> {
    let c = read_config(&state)?;
    if enabled {
        if c.device_id.is_empty() {
            return Err("请先配对设备".into());
        }
        secret(&c.device_id)?;
    }
    {
        let mut conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        configure_enabled(&mut conn, enabled)?;
    }
    if !enabled {
        watch::stop(None);
    }
    status(&state)
}
fn configure_enabled(conn: &mut Connection, enabled: bool) -> Result<(), String> {
    let tx = conn.transaction().map_err(sql_error)?;
    if enabled {
        let baseline: bool = tx
            .query_row(
                "SELECT baseline_done FROM sync_runtime WHERE id=1",
                [],
                |r| r.get(0),
            )
            .map_err(sql_error)?;
        if !baseline {
            seed_baseline(&tx)?;
            tx.execute("UPDATE sync_runtime SET baseline_pending=1 WHERE id=1", [])
                .map_err(sql_error)?;
        }
        tx.execute(
            "UPDATE sync_runtime SET enabled=1,cloud_managed=1,baseline_done=1 WHERE id=1",
            [],
        )
        .map_err(sql_error)?;
    } else {
        tx.execute(
            "UPDATE sync_runtime SET enabled=0,baseline_done=0 WHERE id=1",
            [],
        )
        .map_err(sql_error)?;
    }
    tx.commit().map_err(sql_error)
}
fn pending(conn: &Connection, limit: usize) -> Result<Vec<Operation>, String> {
    pending_for_wire(conn, limit, true)
}

fn pending_for_wire(conn: &Connection, limit: usize, ai_routing: bool) -> Result<Vec<Operation>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT operation_id,entity_type,entity_id,data FROM sync_outbox
             WHERE ?2 OR NOT (entity_type='ai_setting' AND entity_id='assignment_fallback_provider_ids')
             ORDER BY id LIMIT ?1",
        )
        .map_err(sql_error)?;
    let rows = stmt
        .query_map(params![limit as i64, ai_routing], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(sql_error)?;
    rows.map(|row| {
        let (id, kind, key, data) = row.map_err(sql_error)?;
        Ok(Operation {
            operation_id: id,
            changes: vec![Mutation {
                entity_type: kind,
                entity_id: key,
                data: data
                    .map(|s| serde_json::from_str(&s))
                    .transpose()
                    .map_err(|_| "待同步数据损坏")?,
            }],
        })
    })
    .collect()
}
fn merge(base: Option<Value>, patch: &Value) -> Value {
    let mut out = base
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    if let Some(fields) = patch.as_object() {
        for (k, v) in fields {
            out.insert(k.clone(), v.clone());
        }
    }
    Value::Object(out)
}
fn value_sql(v: &Value) -> rusqlite::types::Value {
    match v {
        Value::Null => rusqlite::types::Value::Null,
        Value::Bool(b) => rusqlite::types::Value::Integer(i64::from(*b)),
        Value::Number(n) => rusqlite::types::Value::Integer(n.as_i64().unwrap_or(0)),
        Value::String(s) => rusqlite::types::Value::Text(s.clone()),
        other => rusqlite::types::Value::Text(other.to_string()),
    }
}
fn import_keys(kind: &str) -> Option<&'static [&'static str]> {
    match kind {
        "import_course_map" => Some(&["module_id", "account_key", "remote_course_id"]),
        "import_link" | "import_ignored" => Some(&[
            "module_id",
            "account_key",
            "remote_course_id",
            "remote_assignment_id",
        ]),
        _ => None,
    }
}
fn sql_key(spec: &Spec, id: &str, data: &Value) -> Result<Vec<(&'static str, Value)>, String> {
    if let Some(keys) = import_keys(spec.kind) {
        keys.iter()
            .map(|&key| {
                let value = data
                    .get(key)
                    .and_then(Value::as_str)
                    .ok_or("来源映射键无效")?;
                Ok((key, json!(value)))
            })
            .collect()
    } else if spec.kind == "common_file" {
        let course = data
            .get("course_id")
            .and_then(Value::as_str)
            .or_else(|| id.split_once(':').map(|v| v.0))
            .ok_or("常用文件键无效")?;
        let file = data
            .get("file_id")
            .and_then(Value::as_str)
            .or_else(|| id.split_once(':').map(|v| v.1))
            .ok_or("常用文件键无效")?;
        Ok(vec![("course_id", json!(course)), ("file_id", json!(file))])
    } else {
        Ok(vec![(spec.key, json!(id))])
    }
}
fn keys_contains(spec: &Spec, key: &str) -> bool {
    if let Some(keys) = import_keys(spec.kind) {
        keys.contains(&key)
    } else if spec.kind == "common_file" {
        matches!(key, "course_id" | "file_id")
    } else {
        spec.key == key
    }
}
fn apply_entity(
    conn: &Connection,
    kind: &str,
    id: &str,
    data: Option<&Value>,
) -> Result<(), String> {
    let Some(spec) = SPECS.iter().find(|s| s.kind == kind) else {
        if kind == "history" {
            return Ok(());
        }
        return Err("未知同步实体".into());
    };
    let empty = json!({});
    let payload = data.unwrap_or(&empty);
    let delete_payload;
    let payload = if data.is_none() && import_keys(kind).is_some() {
        let raw: Option<String> = conn
            .query_row(
                &format!(
                    "SELECT {} FROM {} x WHERE {}=?1",
                    object(spec, "x"),
                    spec.table,
                    prefixed(spec.key, "x")
                ),
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_error)?;
        let Some(raw) = raw else {
            return Ok(());
        };
        delete_payload = serde_json::from_str::<Value>(&raw).map_err(|_| "来源映射数据无效")?;
        &delete_payload
    } else {
        payload
    };
    let keys = sql_key(spec, id, payload)?;
    let where_sql = keys
        .iter()
        .enumerate()
        .map(|(i, (k, _))| format!("{k}=?{}", i + 1))
        .collect::<Vec<_>>()
        .join(" AND ");
    let key_values = keys.iter().map(|(_, v)| value_sql(v)).collect::<Vec<_>>();
    if data.is_none() {
        if kind == "course" || kind == "semester" {
            let query = if kind == "course" { "SELECT id FROM courses WHERE id=?1" } else { "SELECT id FROM courses WHERE semester_id=?1" };
            let courses = conn.prepare(query).map_err(sql_error)?.query_map([id], |r| r.get::<_,String>(0)).map_err(sql_error)?
                .collect::<Result<Vec<_>,_>>().map_err(sql_error)?;
            for course_id in courses { crate::course_paths::detach(conn, &course_id)?; }
        }
        conn.execute(
            &format!("DELETE FROM {} WHERE {where_sql}", spec.table),
            rusqlite::params_from_iter(key_values.clone()),
        )
        .map_err(sql_error)?;
        return Ok(());
    }
    if !payload.is_object() {
        return Err("同步实体格式无效".into());
    }
    if kind == "file" {
        let course_path = payload.get("course_path").filter(|value| !value.is_null());
        let drive_path = payload.get("drive_path").filter(|value| !value.is_null());
        if course_path.is_some() && drive_path.is_some() {
            return Err("附件不能同时包含两个相对位置".into());
        }
        let reference = if let Some(value) = course_path {
            let value = value.as_str().ok_or("课程相对引用无效")?;
            crate::course_paths::validate_reference(value)?;
            Some(value)
        } else if let Some(value) = drive_path {
            let value = value.as_str().ok_or("Drive 相对引用无效")?;
            crate::course_paths::validate_drive_reference(value)?;
            Some(value)
        } else { None };
        let drive = payload.get("drive_id").and_then(Value::as_str);
        if let Some(drive) = drive {
            if reference.is_some() { return Err("Drive 云端链接不能包含本机相对路径".into()); }
            crate::drive::validate_id(drive)?;
            if id != format!("gdrive-{drive}") { return Err("Drive 文件标识不一致".into()); }
        }
        let existing: Option<String> = conn.query_row("SELECT path FROM file_assets WHERE id=?1", [id], |r| r.get(0)).optional().map_err(sql_error)?;
        if let Some(ref existing) = existing {
            if drive.is_some_and(|d| *existing != format!("gdrive:{d}")) { return Err("Drive 文件标识不可更改".into()); }
        }
        // Never replace a device-specific absolute path or steal another asset's identity.
        // Keep the shared reference in sync_files even when this device needs a placeholder.
        let placeholder = format!("cloud://{id}");
        let mut target = drive.map(|d| format!("gdrive:{d}")).unwrap_or_else(|| {
            reference.unwrap_or(&placeholder).to_owned()
        });
        if reference.is_some() && conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM file_assets WHERE path=?1 AND id<>?2)",
            params![target, id], |r| r.get::<_,bool>(0),
        ).map_err(sql_error)? {
            target = placeholder;
        }
        match existing {
            None => {
                conn.execute("INSERT INTO file_assets(id,path) VALUES(?1,?2)", params![id,target]).map_err(sql_error)?;
            }
            Some(old) if (payload.get("course_path").is_some() || payload.get("drive_path").is_some()) && old != target
                && (old.starts_with("course://") || old.starts_with("drive://") || old.starts_with("cloud://")) => {
                conn.execute("UPDATE file_assets SET path=?2 WHERE id=?1", params![id,target]).map_err(sql_error)?;
                crate::files::record_file_history(conn, id, "", "", "relocated", &target, &format!("同步更新附件位置，原引用 {old}"))?;
            }
            _ => {}
        }
    }
    let mut fields = keys;
    for col in spec.columns {
        if fields.iter().any(|(k, _)| k == col) {
            continue;
        }
        if let Some(v) = payload.get(*col) {
            if kind == "assignment" && *col == "trashed_at" && !v.is_null()
                && !v.as_str().is_some_and(|stamp| {
                    chrono::DateTime::parse_from_rfc3339(stamp).is_ok_and(|date|
                        date.with_timezone(&chrono::Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true) == stamp)
                })
            {
                return Err("回收站时间无效".into());
            }
            fields.push((col, v.clone()));
        }
    }
    // Fields with no SQL defaults are synthesized only for a new row; they are never sent as patches.
    let is_new: bool = !conn
        .query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM {} WHERE {where_sql})",
                spec.table
            ),
            rusqlite::params_from_iter(key_values.clone()),
            |r| r.get::<_, bool>(0),
        )
        .map_err(sql_error)?;
    if is_new {
        for col in spec.columns {
            if !fields.iter().any(|(k, _)| k == col) {
                let v = match *col {
                    "max_occurrences" | "end_at" | "scheduled_at" | "due_at" | "assignment_id"
                    | "size" | "cloud_version" | "drive_id" | "drive_resource_key" | "course_path" | "drive_path" | "trashed_at" => Value::Null,
                    "sequence_no" | "overridden" | "drive_unavailable" | "archived" => json!(0),
                    "enabled" => json!(true),
                    "status" => json!(if kind == "assignment" {
                        "todo"
                    } else {
                        "active"
                    }),
                    "state" => json!("planned"),
                    _ => json!(""),
                };
                fields.push((col, v));
            }
        }
        if kind == "recurring_occurrence" {
            fields.push(("created_at", json!(crate::db::now())));
            fields.push(("updated_at", json!(crate::db::now())));
        }
        if matches!(kind, "module_state" | "calendar") {
            fields.push(("updated_at", json!(crate::db::now())));
        }
    }
    if is_new {
        let cols = fields.iter().map(|(k, _)| *k).collect::<Vec<_>>();
        let marks = (1..=cols.len())
            .map(|i| format!("?{i}"))
            .collect::<Vec<_>>();
        let updates = cols
            .iter()
            .filter(|c| !keys_contains(spec, c))
            .map(|c| format!("{c}=excluded.{c}"))
            .collect::<Vec<_>>();
        let conflict = if kind == "common_file" {
            "course_id,file_id".to_string()
        } else if let Some(keys) = import_keys(kind) {
            keys.join(",")
        } else {
            spec.key.to_string()
        };
        let action = if updates.is_empty() {
            "DO NOTHING".into()
        } else {
            format!("DO UPDATE SET {}", updates.join(","))
        };
        conn.execute(
            &format!(
                "INSERT INTO {}({}) VALUES({}) ON CONFLICT({conflict}) {action}",
                spec.table,
                cols.join(","),
                marks.join(",")
            ),
            rusqlite::params_from_iter(fields.iter().map(|(_, v)| value_sql(v))),
        )
        .map_err(sql_error)?;
    } else {
        let changed = fields
            .iter()
            .filter(|(k, _)| !keys_contains(spec, k))
            .collect::<Vec<_>>();
        if !changed.is_empty() {
            let assignments = changed
                .iter()
                .enumerate()
                .map(|(i, (k, _))| format!("{k}=?{}", i + 1))
                .collect::<Vec<_>>()
                .join(",");
            let predicate = sql_key(spec, id, payload)?
                .iter()
                .enumerate()
                .map(|(i, (k, _))| format!("{k}=?{}", changed.len() + i + 1))
                .collect::<Vec<_>>()
                .join(" AND ");
            let mut vals = changed
                .iter()
                .map(|(_, v)| value_sql(v))
                .collect::<Vec<_>>();
            vals.extend(key_values);
            conn.execute(
                &format!("UPDATE {} SET {assignments} WHERE {predicate}", spec.table),
                rusqlite::params_from_iter(vals),
            )
            .map_err(sql_error)?;
        }
    }
    if kind == "history" && exists(conn, "file_history")? {
        let file_id = payload.get("file_id").and_then(Value::as_str).unwrap_or("");
        conn.execute("INSERT OR IGNORE INTO file_history(id,file_id,link_id,assignment_id,assignment_title,event_type,path,details,occurred_at) VALUES(?1,?2,?3,?4,?5,?6,?7,'',?8)",params![id,file_id,payload.get("link_id").and_then(Value::as_str).unwrap_or(""),payload.get("assignment_id").and_then(Value::as_str).unwrap_or(""),payload.get("assignment_title").and_then(Value::as_str).unwrap_or(""),payload.get("event_type").and_then(Value::as_str).unwrap_or("synced"),format!("cloud://{file_id}"),payload.get("occurred_at").and_then(Value::as_str).unwrap_or("")]).map_err(sql_error)?;
    }
    if kind == "assignment" {
        if let Some(custom) = payload.get("custom_fields") {
            let fields = custom.as_object().ok_or("自定义字段格式无效")?;
            conn.execute(
                "DELETE FROM assignment_custom_fields WHERE assignment_id=?1",
                [id],
            )
            .map_err(sql_error)?;
            for (k, v) in fields {
                let value = v.as_str().ok_or("自定义字段值无效")?;
                conn.execute("INSERT INTO assignment_custom_fields(assignment_id,field_key,field_value) VALUES(?1,?2,?3)",params![id,k,value]).map_err(sql_error)?;
            }
        }
    }
    Ok(())
}
fn replay(conn: &mut Connection, response: &Response) -> Result<(), String> {
    let tx = conn.transaction().map_err(sql_error)?;
    tx.execute("UPDATE sync_runtime SET replaying=1 WHERE id=1", [])
        .map_err(sql_error)?;
    tx.execute_batch("PRAGMA defer_foreign_keys=ON")
        .map_err(sql_error)?;
    let mut removed_common = std::collections::HashSet::new();
    for id in &response.acknowledged {
        if let Some(key) = tx.query_row(
            "SELECT entity_id FROM sync_outbox WHERE operation_id=?1 AND entity_type='common_file' AND data IS NULL",
            [id], |r| r.get::<_, String>(0),
        ).optional().map_err(sql_error)? {
            removed_common.insert(key);
        }
        tx.execute("DELETE FROM sync_outbox WHERE operation_id=?1", [id])
            .map_err(sql_error)?;
    }
    for e in &response.changes {
        let old: Option<(Option<String>, i64)> = tx
            .query_row(
                "SELECT data,seq FROM sync_shadow WHERE entity_type=?1 AND entity_id=?2",
                params![e.entity_type, e.entity_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(sql_error)?;
        if old.as_ref().is_some_and(|(_, seq)| *seq >= e.seq) {
            continue;
        }
        let data = match &e.data {
            None => None,
            Some(patch) => Some(merge(
                old.and_then(|(v, _)| v.and_then(|s| serde_json::from_str(&s).ok())),
                patch,
            )),
        };
        tx.execute("INSERT INTO sync_shadow(entity_type,entity_id,data,seq) VALUES(?1,?2,?3,?4) ON CONFLICT(entity_type,entity_id) DO UPDATE SET data=excluded.data,seq=excluded.seq",params![e.entity_type,e.entity_id,data.as_ref().map(Value::to_string),e.seq]).map_err(sql_error)?;
        apply_entity(&tx, &e.entity_type, &e.entity_id, data.as_ref())?;
        // A server tombstone invalidates stale queued edits rather than resurrecting the row.
        // A local remove + insert can straddle a request boundary. Keep the
        // later insert when receiving the acknowledgment of our own removal.
        if data.is_none() && !(e.entity_type == "common_file" && removed_common.remove(&e.entity_id)) {
            tx.execute(
                "DELETE FROM sync_outbox WHERE entity_type=?1 AND entity_id=?2",
                params![e.entity_type, e.entity_id],
            )
            .map_err(sql_error)?;
        }
    }
    for op in pending(&tx, usize::MAX / 2)? {
        for change in op.changes {
            apply_entity(
                &tx,
                &change.entity_type,
                &change.entity_id,
                change.data.as_ref(),
            )?;
        }
    }
    tx.execute(
        "UPDATE sync_runtime SET replaying=0,cursor=?1 WHERE id=1",
        [response.cursor],
    )
    .map_err(sql_error)?;
    tx.commit().map_err(sql_error)
}
fn replay_active(
    state: &AppState,
    expected: &Config,
    response: &Response,
    phase: Option<i64>,
) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    let actual = read_config(state)?;
    let enabled: bool = conn
        .query_row("SELECT enabled FROM sync_runtime WHERE id=1", [], |r| {
            r.get(0)
        })
        .map_err(sql_error)?;
    if !enabled
        || actual.device_id != expected.device_id
        || actual.server_url != expected.server_url
    {
        return Err("同步已暂停或设备连接已改变".into());
    }
    if !response.changes.is_empty() || !response.acknowledged.is_empty() || phase.is_some() {
        replay(&mut conn, response)?;
    }
    if let Some(phase) = phase {
        conn.execute(
            "UPDATE sync_runtime SET baseline_pending=?1 WHERE id=1",
            [phase],
        )
        .map_err(sql_error)?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct SyncCapabilities {
    course_paths: bool,
    drive_paths: bool,
    ai_routing: bool,
    semester_archive: bool,
    assignment_trash: bool,
    shared_checkpoint: bool,
}

impl SyncCapabilities {
    fn from_health(health: &Value) -> Option<Self> {
        if health.get("service").and_then(Value::as_str) != Some("homework-personal-sync")
            || health.get("protocol").and_then(Value::as_u64) != Some(1)
        {
            return None;
        }
        let supported = |path| health.pointer(path).and_then(Value::as_bool) == Some(true);
        Some(Self {
            course_paths: supported("/capabilities/course_paths"),
            drive_paths: supported("/capabilities/drive_paths"),
            ai_routing: supported("/capabilities/ai_provider_fallback"),
            semester_archive: supported("/capabilities/semester_archive"),
            assignment_trash: supported("/capabilities/assignment_trash"),
            shared_checkpoint: supported("/capabilities/shared_checkpoint"),
        })
    }
}

struct CachedCapabilities {
    server_url: String,
    device_id: String,
    checked_at: Instant,
    capabilities: SyncCapabilities,
}

async fn sync_capabilities(
    cache: &Mutex<Option<CachedCapabilities>>,
    config: &Config,
    probe: impl Future<Output = Result<Value, String>>,
) -> SyncCapabilities {
    if let Ok(cache) = cache.lock() {
        if let Some(entry) = cache.as_ref().filter(|entry| {
            entry.server_url == config.server_url
                && entry.device_id == config.device_id
                && entry.checked_at.elapsed() < CAPABILITIES_TTL
        }) {
            return entry.capabilities;
        }
    }

    // Keep the legacy fallback for unreachable or incompatible servers. Retry on the next round.
    let Ok(health) = probe.await else {
        return SyncCapabilities::default();
    };
    let Some(capabilities) = SyncCapabilities::from_health(&health) else {
        return SyncCapabilities::default();
    };
    if let Ok(mut cache) = cache.lock() {
        *cache = Some(CachedCapabilities {
            server_url: config.server_url.clone(),
            device_id: config.device_id.clone(),
            checked_at: Instant::now(),
            capabilities,
        });
    }
    capabilities
}

fn prepare_wire_operations(operations: &mut [Operation], course_paths: bool, drive_paths: bool) {
    if course_paths && drive_paths {
        return;
    }
    for operation in operations {
        operation.changes.retain_mut(|change| {
            if change.entity_type == "file" {
                if let Some(fields) = change.data.as_mut().and_then(Value::as_object_mut) {
                    if !course_paths { fields.remove("course_path"); }
                    if !drive_paths { fields.remove("drive_path"); }
                    return !fields.is_empty();
                }
            }
            true
        });
        // Keep the operation ID even when no fields remain, so the server
        // acknowledges it and retrying after a lost response remains idempotent.
    }
}

fn prepare_optional_field_operations(operations: &mut [Operation], entity: &str, field: &str) {
    for operation in operations {
        operation.changes.retain_mut(|change| {
            if change.entity_type == entity {
                if let Some(fields) = change.data.as_mut().and_then(Value::as_object_mut) {
                    fields.remove(field);
                    return !fields.is_empty();
                }
            }
            true
        });
    }
}

fn queue_deferred_semester_archives(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "INSERT INTO sync_outbox(entity_type,entity_id,data)
         SELECT 'semester', s.id, json_object('archived',s.archived)
         FROM semesters s JOIN sync_shadow b ON b.entity_type='semester' AND b.entity_id=s.id
         WHERE b.data IS NOT NULL AND s.archived <> coalesce(json_extract(b.data,'$.archived'),0)
           AND NOT EXISTS(SELECT 1 FROM sync_outbox o WHERE o.entity_type='semester' AND o.entity_id=s.id
             AND (o.data IS NULL OR json_type(o.data,'$.archived') IS NOT NULL));",
    ).map_err(sql_error)
}

fn queue_deferred_assignment_trash(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "INSERT INTO sync_outbox(entity_type,entity_id,data)
         SELECT 'assignment',a.id,json_object('trashed_at',a.trashed_at)
         FROM assignments a JOIN sync_shadow s ON s.entity_type='assignment' AND s.entity_id=a.id
         WHERE s.data IS NOT NULL AND a.trashed_at IS NOT json_extract(s.data,'$.trashed_at')
           AND NOT EXISTS(SELECT 1 FROM sync_outbox o WHERE o.entity_type='assignment' AND o.entity_id=a.id
             AND (o.data IS NULL OR json_type(o.data,'$.trashed_at') IS NOT NULL));",
    ).map_err(sql_error)
}

fn queue_deferred_paths(conn: &Connection, course_paths: bool, drive_paths: bool) -> Result<(), String> {
    // A legacy server acknowledges the rest of a file operation. Once support
    // is advertised, recover the portable reference from local file metadata.
    conn.execute(
        "INSERT INTO sync_outbox(entity_type,entity_id,data)
         SELECT 'file', f.id, json_object('course_path',f.course_path,'drive_path',f.drive_path)
         FROM sync_files f
         JOIN sync_shadow s ON s.entity_type='file' AND s.entity_id=f.id
         WHERE s.data IS NOT NULL AND f.drive_id IS NULL
           AND (f.course_path IS NOT NULL OR f.drive_path IS NOT NULL
             OR EXISTS(SELECT 1 FROM file_assets a WHERE a.id=f.id AND a.path NOT LIKE 'cloud://%'))
           AND ((?1 AND f.course_path IS NOT json_extract(s.data,'$.course_path'))
             OR (?2 AND f.drive_path IS NOT json_extract(s.data,'$.drive_path')))
           AND NOT EXISTS (
             SELECT 1 FROM sync_outbox o WHERE o.entity_type='file' AND o.entity_id=f.id
             AND (o.data IS NULL OR json_type(o.data,'$.course_path') IS NOT NULL
               OR json_type(o.data,'$.drive_path') IS NOT NULL)
           )
         ORDER BY f.id",
        params![course_paths,drive_paths],
    )
    .map_err(sql_error)?;
    Ok(())
}

fn field_exceeds_wire_limit(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        text.encode_utf16().take(MAX_FIELD_CODE_UNITS + 1).count() > MAX_FIELD_CODE_UNITS
    })
}

fn sync_field_label(field: &str) -> &str {
    match field {
        "title" | "assignment_title" => "作业标题",
        "source_text" => "来源原文",
        "source_name" => "来源平台",
        "description" => "说明",
        "submission_label" => "提交位置",
        "submission_url" => "提交链接",
        "submission_notes" => "提交备注",
        "note" => "备注",
        "name" => "名称",
        _ => field,
    }
}

fn current_sync_fields(conn: &Connection, change: &Mutation) -> Result<Option<Value>, String> {
    let Some(spec) = SPECS.iter().find(|spec| spec.kind == change.entity_type) else {
        return Ok(None);
    };
    let sql = format!(
        "SELECT {} FROM {} x WHERE {}=?1 AND ({})",
        object(spec, "x"),
        spec.table,
        prefixed(spec.key, "x"),
        filter(spec, "x")
    );
    let data = conn
        .query_row(&sql, [&change.entity_id], |row| row.get::<_, String>(0))
        .optional()
        .map_err(sql_error)?;
    data.map(|data| serde_json::from_str(&data).map_err(|_| "本地同步数据无效".into()))
        .transpose()
}

fn outbound_limit_error(
    conn: &Connection,
    operation: &mut Operation,
) -> Result<Option<String>, String> {
    for change in &mut operation.changes {
        let Some(fields) = change.data.as_ref().and_then(Value::as_object) else {
            continue;
        };
        let oversized: Vec<String> = fields
            .iter()
            .filter(|(_, value)| field_exceeds_wire_limit(value))
            .map(|(field, _)| field.clone())
            .collect();
        if oversized.is_empty() {
            continue;
        }
        // Legacy workers rejected this length as well. Reuse any corrected field from
        // local data while preserving the old operation ID and dependency order.
        let current = current_sync_fields(conn, change)?;
        let data = change
            .data
            .as_mut()
            .and_then(Value::as_object_mut)
            .ok_or("待同步数据损坏")?;
        for field in oversized {
            if let Some(value) = current
                .as_ref()
                .and_then(|value| value.get(&field))
                .filter(|value| !field_exceeds_wire_limit(value))
            {
                data.insert(field, value.clone());
            } else {
                return Ok(Some(format!(
                    "待同步记录 {}（{}）的{}超过 {MAX_FIELD_CODE_UNITS} 个 UTF-16 代码单元。原始内容仍在本机。请编辑该记录并缩短该字段后再同步",
                    change.entity_id, change.entity_type, sync_field_label(&field)
                )));
            }
        }
    }
    Ok(None)
}

fn sync_request_body(cursor: i64, operations: Vec<Operation>) -> Result<Value, String> {
    let mut body = json!({"cursor":cursor,"operations":[],"limit":DEFAULT_PAGE_LIMIT});
    let mut bytes = serde_json::to_vec(&body).map_err(|_| "同步数据无效")?.len();
    let encoded = body["operations"].as_array_mut().ok_or("同步数据无效")?;
    for operation in operations {
        let operation = serde_json::to_value(operation).map_err(|_| "同步数据无效")?;
        let size = serde_json::to_vec(&operation)
            .map_err(|_| "同步数据无效")?
            .len()
            + usize::from(!encoded.is_empty());
        if bytes + size > MAX_BODY {
            if encoded.is_empty() {
                let entity_id = operation["changes"][0]["entity_id"]
                    .as_str()
                    .unwrap_or_default();
                return Err(format!("待同步记录 {entity_id} 超过 2 MiB 请求限制。内容仍在本机，请缩短该记录中的长文本后再同步"));
            }
            break;
        }
        encoded.push(operation);
        bytes += size;
    }
    Ok(body)
}

fn checked_sync_response(body: &Value, response: Value) -> Result<Response, String> {
    let response: Response = serde_json::from_value(response).map_err(|_| "同步响应格式无效")?;
    let cursor = body["cursor"].as_i64().ok_or("同步游标无效")?;
    let operations = body["operations"].as_array().ok_or("同步操作格式无效")?;
    let mut seq = cursor;
    for change in &response.changes {
        if change.seq <= seq {
            return Err("同步响应的记录顺序无效".into());
        }
        seq = change.seq;
    }
    if response.cursor != seq {
        return Err("同步响应的游标与记录不符".into());
    }
    if response.acknowledged.len() != operations.len()
        || operations.iter().any(|operation| {
            !response
                .acknowledged
                .iter()
                .any(|id| operation["operation_id"].as_str() == Some(id))
        })
    {
        return Err("同步服务未完整确认待发送的操作，请重试".into());
    }
    if response.has_more && response.changes.is_empty() && response.acknowledged.is_empty() {
        return Err("同步服务未返回可推进游标的记录".into());
    }
    Ok(response)
}

async fn bounded_sync_page<F, Fut>(
    mut body: Value,
    limit: &mut usize,
    mut send: F,
) -> Result<Response, String>
where
    F: FnMut(Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, String>>,
{
    loop {
        body["limit"] = json!(*limit);
        match send(body.clone()).await {
            Ok(value) => return checked_sync_response(&body, value),
            Err(error) if error == RESPONSE_TOO_LARGE => {
                if *limit > 1 {
                    *limit /= 2;
                } else if body["operations"]
                    .as_array()
                    .is_some_and(|ops| !ops.is_empty())
                {
                    // The old Worker might have committed the push before sending a large page.
                    // Pull without acknowledgments and keep the original operation IDs queued.
                    body["operations"] = json!([]);
                } else {
                    return Err(format!(
                        "云端游标 {} 之后的单条记录超过 2 MiB 响应限制。记录未跳过",
                        body["cursor"]
                    ));
                }
            }
            Err(error) => return Err(error),
        }
    }
}

async fn sync_rounds(state: &AppState, config: &mut Config) -> Result<(), String> {
    ensure_active(state, config)?;
    // One pool and one Keychain read for the entire round. Dropping the round
    // drops the pool, including when macOS suspends automatic synchronization.
    let http = client()?;
    let token = secret(&config.device_id)?;
    let SyncCapabilities {
        course_paths,
        drive_paths,
        ai_routing,
        semester_archive,
        assignment_trash,
        ..
    } = sync_capabilities(
        &SYNC_CAPABILITIES,
        config,
        request_with_client(&http, &config.server_url, reqwest::Method::GET, "/api/health", None, None),
    )
    .await;
    let mut page_limit = DEFAULT_PAGE_LIMIT;
    for round in 0..100 {
        ensure_active(state, config)?;
        let (cursor, operations, baseline_pending, blocked) = {
            let mut conn = state.db.lock().map_err(|_| "数据库繁忙")?;
            let tx = conn.transaction().map_err(sql_error)?;
            if round == 0 {
                seed_files(&tx)?;
                if course_paths || drive_paths {
                    queue_deferred_paths(&tx, course_paths, drive_paths)?;
                }
            }
            if assignment_trash && round == 0 { queue_deferred_assignment_trash(&tx)?; }
            if semester_archive && round == 0 { queue_deferred_semester_archives(&tx)?; }
            if assignment_trash && round == 0 { queue_deferred_assignment_trash(&tx)?; }
            let (cursor, phase) = tx
                .query_row(
                    "SELECT cursor,baseline_pending FROM sync_runtime WHERE id=1",
                    [],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
                )
                .map_err(sql_error)?;
            let mut operations = pending_for_wire(&tx, 100, ai_routing)?;
            prepare_wire_operations(&mut operations, course_paths, drive_paths);
            if !semester_archive { prepare_optional_field_operations(&mut operations, "semester", "archived"); }
            if !assignment_trash { prepare_optional_field_operations(&mut operations, "assignment", "trashed_at"); }
            let mut blocked = None;
            let mut ready = 0;
            for operation in &mut operations {
                blocked = outbound_limit_error(&tx, operation)?;
                if blocked.is_some() {
                    break;
                }
                ready += 1;
            }
            operations.truncate(ready);
            tx.commit().map_err(sql_error)?;
            (cursor, operations, phase, blocked)
        };
        if baseline_pending == 1 {
            // Pause cloud generation before importing any existing occurrence/assignment pair.
            let response = request_sync_page(
                state, config, &http, &token,
                json!({"cursor":cursor,"operations":[],"baseline":"begin"}),
                &mut page_limit,
            )
            .await?;
            replay_active(state, config, &response, Some(2))?;
            continue;
        }
        let pull_only = operations.is_empty();
        let body = sync_request_body(cursor, operations)?;
        let response = request_sync_page(state, config, &http, &token, body, &mut page_limit).await?;
        replay_active(state, config, &response, None)?;
        config.last_synced_at = Some(response.server_time);
        config.error = None;
        let has_pending = {
            let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_outbox
                 WHERE ?1 OR NOT (entity_type='ai_setting' AND entity_id='assignment_fallback_provider_ids'))",
                [ai_routing],
                |row| row.get::<_, bool>(0),
            ).map_err(sql_error)?
        };
        if !response.has_more {
            if has_pending && pull_only {
                if let Some(error) = blocked {
                    return Err(error);
                }
            }
            if !has_pending {
                if baseline_pending == 2 {
                    let completion = request_sync_page(
                        state, config, &http, &token,
                        json!({"cursor":response.cursor,"operations":[],"baseline":"complete"}),
                        &mut page_limit,
                    )
                    .await?;
                    replay_active(state, config, &completion, Some(0))?;
                    // Cloud generation can now publish new records. Drain any resulting pages as well.
                    continue;
                }
                return Ok(());
            }
        }
    }
    Err("本轮同步量较大，请再次同步以继续".into())
}

async fn request_sync_page(
    state: &AppState,
    config: &Config,
    http: &reqwest::Client,
    token: &str,
    body: Value,
    limit: &mut usize,
) -> Result<Response, String> {
    bounded_sync_page(body, limit, |body| async move {
        ensure_active(state, config)?;
        request_with_client(http, &config.server_url, reqwest::Method::POST, "/api/sync", Some(body), Some(token)).await
    }).await
}

async fn run_sync(state: &AppState) -> Result<(), String> {
    if RUNNING.swap(true, Ordering::AcqRel) {
        return Err("同步正在进行".into());
    }
    let _running = Running;
    let mut config = read_config(state)?;
    let result = sync_rounds(state, &mut config).await;
    if let Err(ref error) = result {
        config.error = Some(error.clone());
    }
    let actual = read_config(state)?;
    if actual.device_id != config.device_id || actual.server_url != config.server_url {
        return Err("设备连接已改变，已停止本轮同步".into());
    }
    write_config(state, &config)?;
    result
}

#[tauri::command]
pub async fn sync_now(state: State<'_, AppState>) -> Result<Status, String> {
    run_sync(&state).await?;
    status(&state)
}

#[cfg(target_os = "macos")]
async fn sync_if_visible(
    mut visibility: tokio::sync::watch::Receiver<bool>,
    round: impl Future<Output = Result<(), String>>,
) -> Result<(), String> {
    use futures_util::future::{select, Either};
    if !*visibility.borrow_and_update() {
        return Err("自动同步已暂停".into());
    }
    // Transactions contain no await points. A cancelled HTTP request may have
    // reached the service; pending operations keep their original IDs for retry.
    match select(Box::pin(visibility.changed()), Box::pin(round)).await {
        Either::Left(_) => Err("自动同步已暂停".into()),
        Either::Right((result, _)) => result,
    }
}

#[tauri::command]
pub async fn sync_now_automatic(state: State<'_, AppState>) -> Result<RuntimeStatus, String> {
    #[cfg(target_os = "macos")]
    sync_if_visible(WORKSPACE_VISIBLE.subscribe(), run_sync(&state)).await?;
    #[cfg(not(target_os = "macos"))]
    run_sync(&state).await?;
    runtime_status(&state)
}
#[tauri::command]
pub async fn sync_devices(state: State<'_, AppState>) -> Result<Value, String> {
    request(
        &read_config(&state)?,
        reqwest::Method::GET,
        "/api/devices",
        None,
        true,
    )
    .await
}
#[tauri::command]
pub async fn sync_approve_pair(state: State<'_, AppState>, code: String) -> Result<Value, String> {
    request(
        &read_config(&state)?,
        reqwest::Method::POST,
        "/api/pair/approve",
        Some(json!({"code":code})),
        true,
    )
    .await
}
fn safe_id(id: &str) -> Result<&str, String> {
    if id.is_empty()
        || id.len() > 200
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("同步标识无效".into());
    }
    Ok(id)
}
#[tauri::command]
pub async fn sync_revoke_device(
    state: State<'_, AppState>,
    device_id: String,
) -> Result<Value, String> {
    let c = read_config(&state)?;
    let result = request(
        &c,
        reqwest::Method::DELETE,
        &format!("/api/devices/{}", safe_id(&device_id)?),
        None,
        true,
    )
    .await?;
    if device_id == c.device_id {
        disconnect(&state)?;
    }
    Ok(result)
}
#[tauri::command]
pub async fn sync_recurring_action(
    state: State<'_, AppState>,
    operation: String,
    payload: Value,
) -> Result<Value, String> {
    {
        let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        let enabled: bool = conn
            .query_row("SELECT enabled FROM sync_runtime WHERE id=1", [], |r| {
                r.get(0)
            })
            .map_err(sql_error)?;
        if !enabled {
            return Err("请先开启同步并联网同步计划".into());
        }
    }
    sync_now(state.clone()).await?;
    let body = match operation.as_str() {
        "generate" | "skip" => {
            json!({"action":operation,"id":payload.get("id").cloned().ok_or("周期节点参数无效")?})
        }
        "catchup" | "resolve_catch_up" => {
            json!({"action":"catchup","decisions":payload.get("decisions").cloned().ok_or("补齐参数无效")?})
        }
        _ => return Err("不支持的云周期操作".into()),
    };
    let value = request(
        &read_config(&state)?,
        reqwest::Method::POST,
        "/api/recurring/action",
        Some(body),
        true,
    )
    .await?;
    sync_now(state).await?;
    Ok(value)
}
fn disconnect(state: &AppState) -> Result<(), String> {
    watch::stop(None);
    let c = read_device_config(state)?;
    let service_path = service_config_path(state)?;
    if !service_path.exists() {
        crate::service_config::load_or_create(&service_path, &c.server_url)?;
    }
    forget_secret(&c.device_id);
    if !c.pair_id.is_empty() {
        forget_secret(&format!("pair:{}", c.pair_id));
    }
    {
        let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        conn.execute_batch("UPDATE sync_runtime SET enabled=0,cursor=0,baseline_done=0,baseline_pending=0; DELETE FROM sync_outbox; DELETE FROM sync_shadow;").map_err(sql_error)?;
    }
    write_config(state, &Config::default())
}
#[tauri::command]
pub async fn sync_disconnect(state: State<'_, AppState>) -> Result<Status, String> {
    let c = read_config(&state)?;
    // Local disconnection is always possible offline; device revocation can be completed by another device.
    let token = secret(&c.device_id).ok();
    disconnect(&state)?;
    if let Some(token) = token {
        if let Ok(client) = client() {
            let _ = client
                .post(format!("{}/api/logout", c.server_url))
                .bearer_auth(token)
                .send()
                .await;
        }
    }
    status(&state)
}
pub fn after_restore(state: &AppState) -> Result<(), String> {
    disconnect(state)
}
#[derive(Serialize)]
pub struct UploadPreview {
    path: String,
    size: usize,
    fingerprint: String,
}

fn upload_path(conn: &Connection, file_id: &str, expected_path: &str) -> Result<String, String> {
    safe_id(file_id)?;
    let stored: String = conn.query_row(
        "SELECT path FROM file_assets WHERE id=?1", [file_id], |r| r.get(0),
    ).map_err(|_| "附件已不存在，请刷新后重试")?;
    let path = crate::course_paths::resolve(conn, &stored)?;
    if path.starts_with("gdrive:") || path.starts_with("cloud://") {
        return Err("请选择本机文件，云端引用不能直接上传".into());
    }
    if path != expected_path {
        return Err("附件位置已改变，请刷新后重新确认".into());
    }
    Ok(path)
}

fn upload_snapshot(config: &Config, file_id: &str, path: String) -> Result<(UploadPreview, Vec<u8>), String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let file = std::fs::File::open(&path).map_err(|_| "无法读取本机文件")?;
    let metadata = file.metadata().map_err(|_| "无法读取文件信息")?;
    if !metadata.is_file() || metadata.len() > MAX_FILE as u64 {
        return Err("只能上传不超过20 MB的普通文件".into());
    }
    let mut bytes = Vec::new();
    file.take((MAX_FILE + 1) as u64).read_to_end(&mut bytes).map_err(|_| "读取文件失败")?;
    if bytes.len() != metadata.len() as usize {
        return Err("文件正在变化，请稍后重试".into());
    }
    let mut digest = Sha256::new();
    digest.update(json!([config.device_id, config.server_url, file_id, path]).to_string());
    digest.update(&bytes);
    let fingerprint = format!("{:x}", digest.finalize());
    Ok((UploadPreview { path, size: bytes.len(), fingerprint }, bytes))
}

fn confirmed_bytes(config: &Config, id: &str, path: String, fingerprint: &str) -> Result<Vec<u8>, String> {
    let (current, bytes) = upload_snapshot(config, id, path)?;
    if current.fingerprint != fingerprint {
        return Err("附件内容或设备连接已改变，请重新确认".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn sync_prepare_upload(
    state: State<'_, AppState>, file_id: String, expected_path: String,
) -> Result<UploadPreview, String> {
    let config = read_config(&state)?;
    ensure_active(&state, &config)?;
    let path = {
        let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        upload_path(&conn, &file_id, &expected_path)?
    };
    upload_snapshot(&config, &file_id, path).map(|(preview, _)| preview)
}

#[tauri::command]
pub async fn sync_upload_file(
    state: State<'_, AppState>, file_id: String, expected_path: String,
    fingerprint: String, confirmed: bool,
) -> Result<Value, String> {
    if !confirmed {
        return Err("上传文件内容需要本次明确确认".into());
    }
    let c = read_config(&state)?;
    ensure_active(&state, &c)?;
    let path = {
        let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        upload_path(&conn, &file_id, &expected_path)?
    };
    let bytes = confirmed_bytes(&c, &file_id, path, &fingerprint)?;
    ensure_active(&state, &c)?;
    let token = secret(&c.device_id)?;
    let r = client()?
        .put(format!(
            "{}/api/files/{file_id}/content",
            validate_url(&c.server_url)?
        ))
        .bearer_auth(token)
        .header("X-Upload-Confirmed", "true")
        .header("Content-Type", "application/octet-stream")
        .body(bytes)
        .send()
        .await
        .map_err(|_| "上传失败，请检查网络")?;
    let result = json_response(r).await?;
    sync_now(state).await?;
    Ok(result)
}
#[tauri::command]
pub async fn sync_download_file(
    state: State<'_, AppState>,
    file_id: String,
    path: String,
    confirmed: bool,
) -> Result<(), String> {
    if !confirmed {
        return Err("下载到本机需要本次明确确认".into());
    }
    safe_id(&file_id)?;
    { let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
      let path: Option<String> = conn.query_row("SELECT path FROM file_assets WHERE id=?1", [&file_id], |r| r.get(0)).optional().map_err(sql_error)?;
      if path.is_some_and(|p| p.starts_with("gdrive:")) { return Err("Drive 引用不支持云端附件内容操作".into()); }
    }
    let target = PathBuf::from(&path);
    if !target.is_absolute() || target.exists() {
        return Err("请选择尚未存在的绝对文件路径，不会覆盖文件".into());
    }
    let parent = target.parent().ok_or("下载目录无效")?;
    if !parent.is_dir() {
        return Err("下载目录不存在".into());
    }
    let c = read_config(&state)?;
    let token = secret(&c.device_id)?;
    let mut r = client()?
        .get(format!(
            "{}/api/files/{file_id}/content",
            validate_url(&c.server_url)?
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "下载失败，请检查网络")?;
    if !r.status().is_success() {
        return Err("云端文件不可用或设备未授权".into());
    }
    if r.content_length().is_some_and(|n| n > MAX_FILE as u64) {
        return Err("云端文件超过20 MB".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = r.chunk().await.map_err(|_| "下载中断")? {
        if bytes.len() + chunk.len() > MAX_FILE {
            return Err("云端文件超过20 MB".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|_| "无法创建文件，路径可能已被占用")?;
    if file
        .write_all(&bytes)
        .and_then(|_| file.sync_all())
        .is_err()
    {
        drop(file);
        let _ = std::fs::remove_file(&target);
        return Err("写入下载文件失败".into());
    }
    drop(file);
    let result = {
        let mut conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        let tx = conn.transaction().map_err(sql_error)?;
        let p = std::fs::canonicalize(&target).map_err(|_| "下载文件路径无效")?;
        locate_download(&tx, &file_id, &crate::files::normal_path(&p))?;
        tx.commit().map_err(sql_error)
    };
    result
}

fn locate_download(tx: &rusqlite::Transaction<'_>, file_id: &str, path: &str) -> Result<(), String> {
    let old: String = tx.query_row("SELECT path FROM file_assets WHERE id=?1", [file_id], |r| r.get(0))
        .map_err(sql_error)?;
    // A save-as choice on this device is not a shared rename or reference clear.
    tx.execute("UPDATE sync_runtime SET replaying=1 WHERE id=1", []).map_err(sql_error)?;
    tx.execute("UPDATE file_assets SET path=?2 WHERE id=?1", params![file_id, path]).map_err(sql_error)?;
    tx.execute("UPDATE sync_runtime SET replaying=0 WHERE id=1", []).map_err(sql_error)?;
    crate::files::record_file_history(tx, file_id, "", "", "relocated", path, &format!("下载云端文件，原位置 {old}"))
}

#[tauri::command]
pub async fn sync_remove_cloud_file(
    state: State<'_, AppState>,
    file_id: String,
) -> Result<Value, String> {
    { let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
      let path: Option<String> = conn.query_row("SELECT path FROM file_assets WHERE id=?1", [&file_id], |r| r.get(0)).optional().map_err(sql_error)?;
      if path.is_some_and(|p| p.starts_with("gdrive:")) { return Err("Drive 引用不支持云端附件内容操作".into()); }
    }
    let c = read_config(&state)?;
    ensure_active(&state, &c)?;
    let result = request(
        &c,
        reqwest::Method::DELETE,
        &format!("/api/files/{}/content", safe_id(&file_id)?),
        None,
        true,
    )
    .await?;
    sync_now(state).await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_round_reuses_the_connection_for_health_and_sync() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        tauri::async_runtime::block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let server = tauri::async_runtime::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = BufReader::new(stream);
                for target in ["GET /api/health HTTP/1.1\r\n", "POST /api/sync HTTP/1.1\r\n"] {
                    let mut line = String::new();
                    stream.read_line(&mut line).await.unwrap();
                    assert_eq!(line, target);
                    while line != "\r\n" {
                        line.clear();
                        assert!(stream.read_line(&mut line).await.unwrap() > 0);
                    }
                    stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}").await.unwrap();
                }
            });
            let http = client().unwrap();
            tokio::time::timeout(Duration::from_secs(3), async {
                request_with_client(&http, &origin, reqwest::Method::GET, "/api/health", None, None).await.unwrap();
                request_with_client(&http, &origin, reqwest::Method::POST, "/api/sync", None, None).await.unwrap();
                server.await.unwrap();
            }).await.unwrap();
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn hiding_cancels_an_in_flight_automatic_request_even_after_a_quick_reopen() {
        use std::sync::{atomic::AtomicBool, Arc};
        struct RequestGuard(Arc<AtomicBool>);
        impl Drop for RequestGuard {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Relaxed);
            }
        }

        tauri::async_runtime::block_on(async {
            let (visibility, visible) = tokio::sync::watch::channel(true);
            let (started, ready) = tokio::sync::oneshot::channel();
            let dropped = Arc::new(AtomicBool::new(false));
            let request = RequestGuard(dropped.clone());
            let round = tauri::async_runtime::spawn(sync_if_visible(visible, async move {
                let _request = request;
                started.send(()).unwrap();
                std::future::pending().await
            }));
            ready.await.unwrap();
            visibility.send_replace(false);
            visibility.send_replace(true);
            let result = tokio::time::timeout(Duration::from_secs(2), round).await.unwrap().unwrap();
            assert_eq!(result, Err("自动同步已暂停".into()));
            assert!(dropped.load(Ordering::Relaxed));
            assert!(sync_if_visible(visibility.subscribe(), async { Ok(()) }).await.is_ok());
        });
    }

    #[test]
    fn capabilities_are_cached_only_for_a_valid_response_on_the_current_connection() {
        tauri::async_runtime::block_on(async {
            let cache = Mutex::new(None);
            let mut config = Config {
                server_url: "https://sync.example.test".into(),
                device_id: "desktop-a".into(),
                ..Config::default()
            };
            let health = || async {
                Ok(json!({
                    "service":"homework-personal-sync","protocol":1,
                    "capabilities":{"course_paths":true,"drive_paths":true,"ai_provider_fallback":true,"semester_archive":true,"assignment_trash":true,"shared_checkpoint":true}
                }))
            };
            let expected = SyncCapabilities {
                course_paths: true,
                drive_paths: true,
                ai_routing: true,
                semester_archive: true,
                assignment_trash: true,
                shared_checkpoint: true,
            };
            assert_eq!(sync_capabilities(&cache, &config, health()).await, expected);
            assert_eq!(
                sync_capabilities(&cache, &config, async { panic!("cache hit should skip the probe") }).await,
                expected
            );

            cache.lock().unwrap().as_mut().unwrap().checked_at -= CAPABILITIES_TTL;
            assert_eq!(
                sync_capabilities(&cache, &config, async { Err("unreachable".into()) }).await,
                SyncCapabilities::default()
            );
            assert_eq!(sync_capabilities(&cache, &config, health()).await, expected);

            for (server_url, device_id) in [
                ("https://other.example.test", "desktop-a"),
                ("https://sync.example.test", "desktop-b"),
            ] {
                config.server_url = server_url.into();
                config.device_id = device_id.into();
                assert_eq!(
                    sync_capabilities(&cache, &config, async { Ok(json!({"protocol":1})) }).await,
                    SyncCapabilities::default()
                );
            }
            assert_eq!(
                sync_capabilities(&cache, &config, async {
                    Ok(json!({"service":"homework-personal-sync","protocol":1}))
                }).await,
                SyncCapabilities::default()
            );
            assert_eq!(
                sync_capabilities(&cache, &config, async { panic!("legacy capabilities should also be cached") }).await,
                SyncCapabilities::default()
            );
        });
    }

    #[test]
    fn upload_requires_the_displayed_path_and_the_confirmed_bytes_and_device() {
        let conn = database();
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("a.pdf").to_string_lossy().into_owned();
        let other = dir.join("b.pdf").to_string_lossy().into_owned();
        std::fs::write(&path, b"first").unwrap();
        std::fs::write(&other, b"first").unwrap();
        conn.execute("INSERT INTO file_assets VALUES('f',?1)", [&path]).unwrap();
        let mut config = Config::default();
        let resolved = upload_path(&conn, "f", &path).unwrap();
        let (preview, _) = upload_snapshot(&config, "f", resolved).unwrap();
        let key = &preview.fingerprint;
        assert_eq!(confirmed_bytes(&config, "f", path.clone(), key).unwrap(), b"first");
        conn.execute("UPDATE file_assets SET path=?1 WHERE id='f'", [&other]).unwrap();
        assert!(upload_path(&conn, "f", &path).is_err());
        assert!(confirmed_bytes(&config, "f", other, key).is_err());
        assert!(confirmed_bytes(&config, "another", path.clone(), key).is_err());
        config.device_id = "other".into();
        assert!(confirmed_bytes(&config, "f", path.clone(), key).is_err());
        config.device_id.clear();
        std::fs::write(&path, b"other").unwrap();
        assert!(confirmed_bytes(&config, "f", path, key).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn remote_file(id: &str, seq: i64, data: Value) -> Entity {
        Entity { entity_type: "file".into(), entity_id: id.into(), data: Some(data), seq }
    }

    #[test]
    fn web_files_and_legacy_empty_paths_do_not_queue_invalid_patches() {
        let mut conn = database();
        enable(&conn);
        let file = remote_file("f", 1, json!({"name":"web.pdf","size":32,"mime":"application/pdf"}));
        replay(&mut conn, &response(vec![file], vec![])).unwrap();
        seed_files(&conn).unwrap();
        queue_deferred_paths(&conn,true,true).unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());

        conn.execute_batch("UPDATE sync_files SET course_path='' WHERE id='f';
            INSERT INTO sync_outbox(entity_type,entity_id,data) VALUES('file','f',json_object('name','kept.pdf','course_path',''))").unwrap();
        migrate(&conn).unwrap();
        queue_deferred_paths(&conn,true,true).unwrap();
        let ops = pending(&conn, 100).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].changes[0].data, Some(json!({"name":"kept.pdf"})));
    }

    #[test]
    fn explicit_clear_detaches_portable_paths_without_erasing_local_files_or_echoing() {
        let mut conn = database();
        conn.execute("INSERT INTO file_assets VALUES('local','/private/local.pdf')", []).unwrap();
        enable(&conn);
        let remote = remote_file("remote", 1, json!({"name":"A.pdf","course_path":"course://c/A.pdf"}));
        replay(&mut conn, &response(vec![remote], vec![])).unwrap();
        let omitted = remote_file("remote", 2, json!({"mime":"application/pdf"}));
        replay(&mut conn, &response(vec![omitted], vec![])).unwrap();
        let path = |conn: &Connection, id: &str| conn.query_row("SELECT path FROM file_assets WHERE id=?1", [id], |r| r.get::<_,String>(0)).unwrap();
        assert_eq!(path(&conn, "remote"), "course://c/A.pdf");
        let clear = remote_file("remote", 3, json!({"course_path":null}));
        let local = remote_file("local", 4, json!({"name":"local.pdf","course_path":null}));
        replay(&mut conn, &response(vec![clear,local], vec![])).unwrap();
        assert_eq!(path(&conn, "remote"), "cloud://remote");
        assert_eq!(path(&conn, "local"), "/private/local.pdf");
        seed_files(&conn).unwrap();
        queue_deferred_paths(&conn,true,true).unwrap();
        assert!(pending(&conn,100).unwrap().is_empty());
    }

    #[test]
    fn local_download_does_not_clear_the_shared_course_reference() {
        let mut conn = database();
        enable(&conn);
        let remote = remote_file("f", 1, json!({"name":"A.pdf","course_path":"course://c/A.pdf"}));
        replay(&mut conn, &response(vec![remote], vec![])).unwrap();
        let tx = conn.transaction().unwrap();
        locate_download(&tx, "f", "/private/copy.pdf").unwrap();
        tx.commit().unwrap();
        seed_files(&conn).unwrap();
        queue_deferred_paths(&conn,true,true).unwrap();
        assert!(pending(&conn,100).unwrap().is_empty());
        let file: (String,String,String) = conn.query_row("SELECT path,name,course_path FROM file_assets JOIN sync_files USING(id)",
            [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(file, ("/private/copy.pdf".into(),"A.pdf".into(),"course://c/A.pdf".into()));
        conn.execute_batch("UPDATE sync_runtime SET enabled=0; UPDATE file_assets SET path='/private/renamed.pdf'").unwrap();
        assert_eq!(conn.query_row("SELECT name FROM sync_files", [], |r| r.get::<_,String>(0)).unwrap(), "renamed.pdf");
        assert!(pending(&conn,100).unwrap().is_empty());
    }

    #[test]
    fn portable_path_collision_preserves_both_identities_on_insert_and_update() {
        let mut conn = database();
        conn.execute("INSERT INTO file_assets VALUES('local','course://c/A.pdf')", []).unwrap();
        enable(&conn);
        for (seq, name) in [(1,"A.pdf"),(2,"B.pdf"),(3,"A.pdf")] {
            let reference = format!("course://c/{name}");
            let file = remote_file("remote", seq, json!({"name":name,"course_path":reference}));
            replay(&mut conn, &response(vec![file], vec![])).unwrap();
            let (path,shared): (String,String) = conn.query_row(
                "SELECT path,course_path FROM file_assets JOIN sync_files USING(id) WHERE id='remote'", [],
                |r| Ok((r.get(0)?,r.get(1)?)),
            ).unwrap();
            assert_eq!(path, if seq == 2 { "course://c/B.pdf" } else { "cloud://remote" });
            assert_eq!(shared, reference);
            assert_eq!(conn.query_row("SELECT path FROM file_assets WHERE id='local'", [], |r| r.get::<_,String>(0)).unwrap(), "course://c/A.pdf");
        }
        assert!(pending(&conn,100).unwrap().is_empty());
    }

    #[test]
    fn readding_a_common_file_survives_an_acknowledged_delete_between_batches() {
        let mut conn = database();
        conn.execute_batch("CREATE TABLE common_files(course_id TEXT,file_id TEXT,kind TEXT,label TEXT,PRIMARY KEY(course_id,file_id));
            INSERT INTO file_assets VALUES('f','cloud://f');
            INSERT INTO common_files VALUES('c','f','other','old')").unwrap();
        migrate(&conn).unwrap();
        enable(&conn);
        conn.execute_batch("DELETE FROM common_files; INSERT INTO common_files VALUES('c','f','other','new')").unwrap();
        let ops = pending(&conn, 100).unwrap();
        let deletion = Entity {entity_type:"common_file".into(),entity_id:"c:f".into(),data:None,seq:1};
        replay(&mut conn, &response(vec![deletion], vec![ops[0].operation_id.clone()])).unwrap();
        assert_eq!(pending(&conn, 100).unwrap().len(), 1);
        assert_eq!(conn.query_row("SELECT label FROM common_files", [], |r| r.get::<_,String>(0)).unwrap(), "new");
    }

    fn database() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;
          CREATE TABLE semesters(id TEXT PRIMARY KEY,name TEXT NOT NULL,source_root TEXT NOT NULL DEFAULT '');
          CREATE TABLE courses(id TEXT PRIMARY KEY,semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE CASCADE,name TEXT NOT NULL,code TEXT NOT NULL DEFAULT '',folder_path TEXT NOT NULL DEFAULT '');
          CREATE TABLE assignments(id TEXT PRIMARY KEY,course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,title TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',due_at TEXT,status TEXT NOT NULL DEFAULT 'todo',submission_label TEXT NOT NULL DEFAULT '',submission_url TEXT NOT NULL DEFAULT '',submission_notes TEXT NOT NULL DEFAULT '',source_name TEXT NOT NULL DEFAULT '',source_text TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
          CREATE TABLE assignment_custom_fields(assignment_id TEXT REFERENCES assignments(id) ON DELETE CASCADE,field_key TEXT,field_value TEXT,PRIMARY KEY(assignment_id,field_key));
          CREATE TABLE file_assets(id TEXT PRIMARY KEY,path TEXT UNIQUE);
          CREATE TABLE rename_history(id TEXT PRIMARY KEY,file_id TEXT,old_path TEXT,new_path TEXT,file_size INTEGER,modified_at_ms INTEGER,changed_at TEXT,undone_at TEXT);
          CREATE TABLE assignment_files(id TEXT PRIMARY KEY,assignment_id TEXT REFERENCES assignments(id) ON DELETE CASCADE,file_id TEXT REFERENCES file_assets(id),role TEXT,page TEXT DEFAULT '',chapter TEXT DEFAULT '',problem TEXT DEFAULT '',note TEXT DEFAULT '');
          CREATE TABLE file_history(id TEXT PRIMARY KEY,file_id TEXT,link_id TEXT,assignment_id TEXT,assignment_title TEXT,event_type TEXT,path TEXT,details TEXT,file_size INTEGER,modified_at_ms INTEGER,occurred_at TEXT);
          CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
          INSERT INTO semesters VALUES('s','Semester','/private/root');
          INSERT INTO courses VALUES('c','s','Course','','/private/course');
          INSERT INTO assignments(id,course_id,title,created_at,updated_at) VALUES('a','c','Original','now','now');
          PRAGMA user_version=6;").unwrap();
        migrate(&conn).unwrap();
        conn
    }
    fn enable(conn: &Connection) {
        conn.execute("UPDATE sync_runtime SET enabled=1 WHERE id=1", [])
            .unwrap();
    }
    fn response(changes: Vec<Entity>, acknowledged: Vec<String>) -> Response {
        Response {
            cursor: 10,
            changes,
            acknowledged,
            has_more: false,
            server_time: "2026-10-28T00:00:00Z".into(),
        }
    }
    #[test]
    fn legacy_response_fallback_preserves_the_cursor_and_operation_ids() {
        let sent = std::cell::RefCell::new(Vec::new());
        let mut limit = DEFAULT_PAGE_LIMIT;
        let page = tauri::async_runtime::block_on(bounded_sync_page(
            json!({"cursor":4,"operations":[{"operation_id":"push","changes":[]}]}),
            &mut limit,
            |body| {
                let response = if body["limit"] == 500 {
                    Err(RESPONSE_TOO_LARGE.into())
                } else {
                    Ok(json!({"cursor":5,"changes":[{"entity_type":"semester","entity_id":"s","data":null,"seq":5}],"acknowledged":["push"],"has_more":true,"server_time":""}))
                };
                sent.borrow_mut().push(body);
                std::future::ready(response)
            },
        )).unwrap();
        let sent = sent.into_inner();
        assert_eq!(
            sent.iter()
                .map(|body| body["limit"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            [500, 250]
        );
        assert!(sent
            .iter()
            .all(|body| body["cursor"] == 4 && body["operations"][0]["operation_id"] == "push"));
        assert_eq!(page.cursor, 5);
        assert_eq!(page.acknowledged, ["push"]);
        assert!(page.has_more);
        assert_eq!(limit, 250);
    }

    #[test]
    fn legacy_fallback_can_pull_without_acknowledgments_and_stops_on_one_large_entry() {
        let sent = std::cell::RefCell::new(Vec::new());
        let mut limit = 1;
        let body = json!({"cursor":4,"operations":[{"operation_id":"push","changes":[]}]});
        let page = tauri::async_runtime::block_on(bounded_sync_page(body.clone(), &mut limit, |body| {
            let response = if body["operations"].as_array().unwrap().is_empty() {
                Ok(json!({"cursor":5,"changes":[{"entity_type":"semester","entity_id":"s","data":null,"seq":5}],"acknowledged":[],"has_more":true,"server_time":""}))
            } else {
                Err(RESPONSE_TOO_LARGE.into())
            };
            sent.borrow_mut().push(body);
            std::future::ready(response)
        })).unwrap();
        assert!(page.acknowledged.is_empty());
        assert_eq!(page.cursor, 5);
        assert!(sent.borrow().iter().all(|body| body["cursor"] == 4));
        assert_eq!(sent.into_inner().len(), 2);
        let err = tauri::async_runtime::block_on(bounded_sync_page(body, &mut limit, |_| {
            std::future::ready(Err(RESPONSE_TOO_LARGE.into()))
        }))
        .unwrap_err();
        assert!(err.contains("游标 4") && err.contains("记录未跳过"));
    }

    #[test]
    fn validates_acknowledgments_even_when_the_cursor_cannot_advance() {
        let request = json!({"cursor":4,"operations":[{"operation_id":"push","changes":[]}]});
        let response = json!({"cursor":4,"changes":[],"acknowledged":["push"],"has_more":true,"server_time":""});
        assert!(checked_sync_response(&request, response.clone()).is_ok());
        let mut wrong_ack = response.clone();
        wrong_ack["acknowledged"] = json!(["another-operation"]);
        assert!(checked_sync_response(&request, wrong_ack)
            .unwrap_err()
            .contains("未完整确认"));
        let mut wrong_cursor = response;
        wrong_cursor["cursor"] = json!(5);
        assert!(checked_sync_response(&request, wrong_cursor)
            .unwrap_err()
            .contains("游标"));
    }

    #[test]
    fn oversized_local_fields_can_be_corrected_without_losing_the_pending_record() {
        let conn = database();
        enable(&conn);
        let too_long = "𠮷".repeat(50_001);
        conn.execute(
            "UPDATE assignments SET source_text=?1 WHERE id='a'",
            [&too_long],
        )
        .unwrap();
        let mut batch = pending(&conn, 100).unwrap();
        let operation_id = batch[0].operation_id.clone();
        let error = outbound_limit_error(&conn, &mut batch[0]).unwrap().unwrap();
        assert!(
            error.contains("来源原文") && error.contains("100000") && error.contains("仍在本机")
        );
        assert_eq!(
            batch[0].changes[0].data.as_ref().unwrap()["source_text"],
            too_long
        );
        // An edit while paused can restore the last server value without a new outbox entry.
        conn.execute("UPDATE sync_runtime SET enabled=0 WHERE id=1", [])
            .unwrap();
        let shorter = "𠮷".repeat(50_000);
        conn.execute(
            "UPDATE assignments SET source_text=?1 WHERE id='a'",
            [&shorter],
        )
        .unwrap();
        assert_eq!(pending(&conn, 100).unwrap().len(), 1);
        assert!(outbound_limit_error(&conn, &mut batch[0])
            .unwrap()
            .is_none());
        assert_eq!(batch[0].operation_id, operation_id);
        assert_eq!(
            batch[0].changes[0].data.as_ref().unwrap()["source_text"],
            shorter
        );
        assert_eq!(
            pending(&conn, 100).unwrap()[0].changes[0]
                .data
                .as_ref()
                .unwrap()["source_text"],
            too_long
        );
    }

    #[test]
    fn legacy_worker_keeps_ai_fallback_order_local_until_upgrade() {
        let mut conn = database();
        conn.execute_batch("CREATE TABLE assignment_import_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);").unwrap();
        install_triggers(&conn).unwrap();
        enable(&conn);
        let setting = "assignment_fallback_provider_ids";
        let order = r#"["backup-a","backup-b"]"#;
        conn.execute("INSERT INTO assignment_import_settings(key,value) VALUES(?1,?2)", [setting, order]).unwrap();
        conn.execute("UPDATE assignments SET title='Edited' WHERE id='a'", []).unwrap();
        let pending_before = pending(&conn, 100).unwrap();
        assert_eq!(pending_before.len(), 2);
        let wire = pending_for_wire(&conn, 100, false).unwrap();
        assert_eq!(wire.len(), 1);
        assert_eq!(wire[0].changes[0].data.as_ref().unwrap()["title"], "Edited");
        replay(&mut conn, &response(vec![], wire.into_iter().map(|op| op.operation_id).collect())).unwrap();
        assert!(pending_for_wire(&conn, 100, false).unwrap().is_empty());
        assert_eq!(conn.query_row("SELECT value FROM assignment_import_settings WHERE key=?1", [setting], |row| row.get::<_, String>(0)).unwrap(), order);

        let upgraded = pending_for_wire(&conn, 100, true).unwrap();
        assert_eq!(upgraded.len(), 1);
        assert_eq!(upgraded[0].operation_id, pending_before[0].operation_id);
        assert_eq!(upgraded[0].changes[0].data, Some(json!({"value":order})));
        replay(&mut conn, &response(vec![Entity {
            entity_type: "ai_setting".into(), entity_id: setting.into(), data: Some(json!({"value":order})), seq: 1,
        }], vec![upgraded[0].operation_id.clone()])).unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
    }

    #[test]
    fn schema_eleven_preserves_trash_and_avoids_duplicate_location_patches() {
        let mut conn = database();
        conn.execute_batch("PRAGMA user_version=11;
").unwrap();
        migrate(&conn).unwrap();
        enable(&conn);
        let stamp = "2026-12-15T01:02:03.000Z";
        replay(&mut conn, &response(vec![Entity {
            entity_type: "assignment".into(), entity_id: "a".into(), seq: 1,
            data: Some(json!({"title":"Original","course_id":"c","trashed_at":stamp})),
        }], vec![])).unwrap();
        migrate(&conn).unwrap();
        assert_eq!(conn.query_row("SELECT trashed_at FROM assignments WHERE id='a'", [], |r| r.get::<_, String>(0)).unwrap(), stamp);
        conn.execute("INSERT INTO file_assets VALUES('f','course://c/old.pdf')", []).unwrap();
        conn.execute("DELETE FROM sync_outbox", []).unwrap();
        conn.execute("UPDATE sync_files SET course_path='course://c/new.pdf' WHERE id='f'", []).unwrap();
        let changes = pending(&conn, 10).unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].changes[0].data, Some(json!({"course_path":"course://c/new.pdf","drive_path":null})));
    }

    #[test]
    fn legacy_server_syncs_records_and_upgrade_backfills_deferred_paths() {
        let mut conn = database();
        enable(&conn);
        let reference = "course://c/Week 1/Notes.pdf";
        conn.execute("INSERT INTO file_assets VALUES('portable',?1)", [reference])
            .unwrap();
        conn.execute(
            "INSERT INTO sync_outbox(entity_type,entity_id,data)
             VALUES('file','portable',json_object('course_path',?1))",
            [reference],
        )
        .unwrap();
        conn.execute("UPDATE assignments SET title='Edited' WHERE id='a'", [])
            .unwrap();

        let queued = pending(&conn, 100).unwrap();
        let mut legacy = queued.clone();
        assert_eq!(
            SyncCapabilities::from_health(&json!({"service":"homework-personal-sync","protocol":1})),
            Some(SyncCapabilities::default())
        );
        assert!(SyncCapabilities::from_health(&json!({
            "service":"homework-personal-sync","protocol":1,"capabilities":{"course_paths":true}
        })).unwrap().course_paths);
        prepare_wire_operations(&mut legacy, false, false);
        assert_eq!(legacy[0].operation_id, queued[0].operation_id);
        let file = legacy[0].changes[0].data.clone().unwrap();
        assert!(file.get("course_path").is_none());
        assert_eq!(file["name"], "Notes.pdf");
        assert!(legacy[1].changes.is_empty());
        assert_eq!(legacy[1].operation_id, queued[1].operation_id);
        assert_eq!(legacy[2].changes[0].data.as_ref().unwrap()["title"], "Edited");
        assert_eq!(pending(&conn, 100).unwrap()[1].changes[0].data.as_ref().unwrap()["course_path"], reference);

        let ack = legacy.into_iter().map(|operation| operation.operation_id).collect();
        replay(&mut conn, &response(vec![Entity {
            entity_type: "file".into(), entity_id: "portable".into(), data: Some(file), seq: 1,
        }], ack)).unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
        assert_eq!(conn.query_row("SELECT path FROM file_assets WHERE id='portable'", [], |r| r.get::<_,String>(0)).unwrap(), reference);
        queue_deferred_paths(&conn, true, false).unwrap();
        queue_deferred_paths(&conn, true, false).unwrap();
        let mut upgraded = pending(&conn, 100).unwrap();
        assert_eq!(upgraded.len(), 1);
        prepare_wire_operations(&mut upgraded, true, false);
        assert_eq!(upgraded[0].changes[0].data, Some(json!({"course_path":reference})));
        replay(&mut conn, &response(vec![Entity {
            entity_type: "file".into(), entity_id: "portable".into(), data: Some(json!({"course_path":reference})), seq: 2,
        }], vec![upgraded.remove(0).operation_id])).unwrap();
        queue_deferred_paths(&conn, true, false).unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());

        // A second ID refers to the file owned by the first ID. The old server
        // acknowledged metadata, so the shared reference must be backfilled.
        replay(&mut conn, &response(vec![Entity {
            entity_type: "file".into(), entity_id: "shared".into(), data: Some(json!({"name":"Notes.pdf"})), seq: 3,
        }], vec![])).unwrap();
        conn.execute("UPDATE sync_runtime SET enabled=0 WHERE id=1", []).unwrap();
        conn.execute("UPDATE sync_files SET course_path=?1 WHERE id='shared'", [reference]).unwrap();
        enable(&conn);
        queue_deferred_paths(&conn, true, false).unwrap();
        let queued = pending(&conn, 100).unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0].changes[0].entity_id, "shared");
        assert_eq!(queued[0].changes[0].data.as_ref().unwrap()["course_path"], reference);
        replay(&mut conn, &response(vec![Entity {
            entity_type:"file".into(), entity_id:"shared".into(), data:Some(json!({"course_path":reference})), seq:4,
        }], vec![queued[0].operation_id.clone()])).unwrap();
        assert_eq!(conn.query_row("SELECT path FROM file_assets WHERE id='shared'", [], |row| row.get::<_,String>(0)).unwrap(), "cloud://shared");
        assert_eq!(conn.query_row("SELECT course_path FROM sync_files WHERE id='shared'", [], |row| row.get::<_,String>(0)).unwrap(), reference);
        queue_deferred_paths(&conn, true, false).unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
    }

    #[test]
    fn drive_desktop_references_rebase_and_wait_for_server_capability() {
        let mut source = database();
        enable(&source);
        source.execute("INSERT INTO settings VALUES(?1,?2)", params![crate::course_paths::DRIVE_ROOT_KEY,r"X:\Google Drive"]).unwrap();
        let reference = crate::course_paths::stored(&source, r"x:\google drive\My Drive\课程\100%.pdf").unwrap();
        assert_eq!(reference, "drive://My Drive/课程/100%25.pdf");
        source.execute("INSERT INTO file_assets VALUES('drive-local',?1)", [&reference]).unwrap();
        let mut legacy = pending(&source, 100).unwrap();
        assert_eq!(legacy[0].changes[0].data.as_ref().unwrap()["drive_path"], reference);
        prepare_wire_operations(&mut legacy, true, false);
        let metadata = legacy[0].changes[0].data.clone().unwrap();
        assert_eq!(metadata["name"], "100%.pdf");
        assert!(metadata.get("drive_path").is_none());
        assert!(!serde_json::to_string(&legacy).unwrap().contains("Google Drive"));
        replay(&mut source, &response(vec![Entity {
            entity_type:"file".into(), entity_id:"drive-local".into(), seq:1, data:Some(metadata.clone()),
        }], vec![legacy.remove(0).operation_id])).unwrap();
        queue_deferred_paths(&source, true, true).unwrap();
        queue_deferred_paths(&source, true, true).unwrap();
        let mut deferred = pending(&source, 100).unwrap();
        assert_eq!(deferred.len(), 1);
        let patch = deferred.remove(0).changes.remove(0).data.unwrap();
        assert_eq!(patch, json!({"course_path":null,"drive_path":reference}));

        let mut target = database();
        let root = std::env::temp_dir().join(format!("homeworkbook-drive-root-{}", uuid::Uuid::new_v4()));
        let folder = root.join("My Drive").join("课程");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("100%.pdf");
        std::fs::write(&file, b"example").unwrap();
        target.execute("INSERT INTO settings VALUES(?1,?2)", params![crate::course_paths::DRIVE_ROOT_KEY,root.to_str().unwrap()]).unwrap();
        replay(&mut target, &response(vec![
            Entity { entity_type:"file".into(), entity_id:"drive-local".into(), seq:1, data:Some(metadata) },
            Entity { entity_type:"file".into(), entity_id:"drive-local".into(), seq:2, data:Some(patch) },
        ], vec![])).unwrap();
        let path: String = target.query_row("SELECT path FROM file_assets WHERE id='drive-local'", [], |row| row.get(0)).unwrap();
        assert_eq!(path, reference);
        assert_eq!(Path::new(&crate::course_paths::resolve(&target, &path).unwrap()), file);
        assert!(crate::course_paths::resolve(&target, "drive://../escape.pdf").is_err());
        assert!(pending(&target, 100).unwrap().is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cloud_ai_fails_before_network_when_unpaired_paused_or_retargeted() {
        let directory = std::env::temp_dir().join(format!("cloud-ai-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let state = AppState {
            db: std::sync::Mutex::new(database()),
            restore_preview: std::sync::Mutex::new(None), modules_dir: directory.join("modules"),
        };
        let origin = "http://127.0.0.1:9";
        crate::service_config::select_origin(&service_config_path(&state).unwrap(), origin)
            .unwrap();
        let open = || tauri::async_runtime::block_on(CloudAiConnection::open(&state));
        assert_eq!(open().err().as_deref(), Some("请先配对设备"));

        let paired = Config {
            server_url: origin.into(),
            device_id: "test-device".into(),
            ..Config::default()
        };
        write_config(&state, &paired).unwrap();
        assert_eq!(open().err().as_deref(), Some("同步已暂停"));

        enable(&state.db.lock().unwrap());
        let bound = CloudAiConnection(paired);
        crate::service_config::select_origin(
            &service_config_path(&state).unwrap(),
            "http://127.0.0.1:10",
        )
        .unwrap();
        assert!(bound
            .analysis_request(&state)
            .err()
            .unwrap()
            .contains("连接已改变"));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn runtime_origin_changes_never_reuse_old_device_or_pair_authorization() {
        let directory = std::env::temp_dir().join(format!("sync-services-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let state = AppState { db: std::sync::Mutex::new(database()), restore_preview: std::sync::Mutex::new(None), modules_dir: directory.join("modules") };
        enable(&state.db.lock().unwrap());
        let original = Config { server_url: "https://old.example.test".into(), device_id: "old-device".into(), device_name: "Existing laptop".into(), pair_id: "old-pair".into(), ..Config::default() };
        std::fs::write(config_path(&state).unwrap(), serde_json::to_vec(&original).unwrap()).unwrap();
        // An upgrade retains an existing pairing and only seeds the missing endpoint file.
        assert_eq!(read_config(&state).unwrap().device_id, "old-device");
        assert!(status(&state).unwrap().enabled);
        let service_path = service_config_path(&state).unwrap();
        let bytes = std::fs::read(&service_path).unwrap();
        read_config(&state).unwrap();
        assert_eq!(std::fs::read(&service_path).unwrap(), bytes);
        std::fs::write(&service_path, r#"{"version":1,"sync":{"server_url":"https://new.example.test"}}"#).unwrap();
        let selected = read_config(&state).unwrap();
        assert_eq!(selected.server_url, "https://new.example.test");
        assert!(selected.device_id.is_empty()); assert!(selected.pair_id.is_empty());
        let current = status(&state).unwrap();
        assert!(!current.enabled && !current.connected);
        assert!(ensure_active(&state, &original).is_err());
        assert!(write_config(&state, &original).is_err());
        // Reject before looking up a key or sending any authenticated request to the new service.
        let result = tauri::async_runtime::block_on(request(&selected, reqwest::Method::GET, "/api/devices", None, true));
        assert_eq!(result.unwrap_err(), "请先配对设备");
        // Invalid configuration is an error, never an implicit fallback to the old address.
        std::fs::write(&service_path, "broken-sentinel").unwrap();
        assert!(read_config(&state).is_err());
        std::fs::remove_dir_all(&directory).unwrap();
    }

    #[test]
    fn disconnection_and_database_restore_keep_user_service_selection() {
        let directory = std::env::temp_dir().join(format!("sync-services-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&directory).unwrap();
        let state = AppState { db: std::sync::Mutex::new(database()), restore_preview: std::sync::Mutex::new(None), modules_dir: directory.join("modules") };
        let path = service_config_path(&state).unwrap();
        crate::service_config::select_origin(&path, "https://personal.example.test").unwrap();
        let before = std::fs::read(&path).unwrap();
        // Restore resets pairing state but cannot overwrite the user's independent service file.
        after_restore(&state).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let c = read_config(&state).unwrap();
        assert_eq!(c.server_url, "https://personal.example.test");
        assert!(c.device_id.is_empty());
        // A legacy installation may restore a backup before its first status read.
        std::fs::remove_file(&path).unwrap();
        let legacy = Config { server_url: "https://legacy.example.test".into(), ..Config::default() };
        std::fs::write(config_path(&state).unwrap(), serde_json::to_vec(&legacy).unwrap()).unwrap();
        after_restore(&state).unwrap();
        assert_eq!(read_config(&state).unwrap().server_url, "https://legacy.example.test");
        std::fs::remove_dir_all(&directory).unwrap();
    }
    #[test]
    fn disabled_capture_and_path_fields_never_leave_device() {
        let conn = database();
        conn.execute("UPDATE assignments SET title='Offline' WHERE id='a'", [])
            .unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
        enable(&conn);
        conn.execute(
            "UPDATE courses SET folder_path='/another/private/path' WHERE id='c'",
            [],
        )
        .unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
        conn.execute("UPDATE courses SET name='Changed' WHERE id='c'", [])
            .unwrap();
        let ops = pending(&conn, 100).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(ops[0].changes[0].data, Some(json!({"name":"Changed"})));
        conn.execute(
            "INSERT INTO file_assets(id,path) VALUES('f','/private/very-secret/course/notes.pdf')",
            [],
        )
        .unwrap();
        let ops = pending(&conn, 100).unwrap();
        let wire = serde_json::to_string(&ops).unwrap();
        assert!(!wire.contains("very-secret"));
        assert!(wire.contains("notes.pdf"));
    }
    #[test]
    fn custom_fields_captured_and_transaction_rollback_cancels_outbox() {
        let mut conn = database();
        enable(&conn);
        {
            let tx = conn.transaction().unwrap();
            tx.execute(
                "UPDATE assignments SET title='Rolled back' WHERE id='a'",
                [],
            )
            .unwrap();
        }
        assert!(pending(&conn, 100).unwrap().is_empty());
        conn.execute(
            "INSERT INTO assignment_custom_fields VALUES('a','chapter','3')",
            [],
        )
        .unwrap();
        let ops = pending(&conn, 100).unwrap();
        assert_eq!(
            ops[0].changes[0].data,
            Some(json!({"custom_fields":{"chapter":"3"}}))
        );
    }
    #[test]
    fn replay_has_no_echo_preserves_local_paths_and_pending_fields() {
        let mut conn = database();
        enable(&conn);
        seed_baseline(&conn).unwrap();
        conn.execute("DELETE FROM sync_outbox", []).unwrap();
        conn.execute(
            "UPDATE assignments SET title='Local pending' WHERE id='a'",
            [],
        )
        .unwrap();
        let before = pending(&conn, 100).unwrap();
        let changes = vec![
            Entity {
                entity_type: "course".into(),
                entity_id: "c".into(),
                data: Some(json!({"semester_id":"s","name":"Remote course","code":"X"})),
                seq: 1,
            },
            Entity {
                entity_type: "assignment".into(),
                entity_id: "a".into(),
                data: Some(json!({"course_id":"c","title":"Remote title","status":"done"})),
                seq: 2,
            },
            Entity {
                entity_type: "file".into(),
                entity_id: "cloud-file".into(),
                data: Some(json!({"name":"remote.pdf","cloud_version":"v1"})),
                seq: 3,
            },
        ];
        replay(&mut conn, &response(changes, vec![])).unwrap();
        assert_eq!(pending(&conn, 100).unwrap().len(), before.len());
        let (title, status): (String, String) = conn
            .query_row(
                "SELECT title,status FROM assignments WHERE id='a'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(title, "Local pending");
        assert_eq!(status, "done");
        assert_eq!(
            conn.query_row("SELECT folder_path FROM courses WHERE id='c'", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "/private/course"
        );
        assert_eq!(
            conn.query_row(
                "SELECT path FROM file_assets WHERE id='cloud-file'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "cloud://cloud-file"
        );
    }
    #[test]
    fn acknowledgement_cursor_and_failed_replay_are_atomic() {
        let mut conn = database();
        enable(&conn);
        conn.execute("UPDATE assignments SET title='Pending' WHERE id='a'", [])
            .unwrap();
        let op = pending(&conn, 1).unwrap().remove(0);
        let bad = Entity {
            entity_type: "course".into(),
            entity_id: "bad".into(),
            data: Some(json!({"semester_id":"missing","name":"Bad"})),
            seq: 2,
        };
        assert!(replay(
            &mut conn,
            &response(vec![bad], vec![op.operation_id.clone()])
        )
        .is_err());
        assert_eq!(pending(&conn, 100).unwrap().len(), 1);
        assert_eq!(
            conn.query_row("SELECT cursor FROM sync_runtime", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(!conn
            .query_row("SELECT replaying FROM sync_runtime", [], |r| r
                .get::<_, bool>(0))
            .unwrap());
        replay(&mut conn, &response(vec![], vec![op.operation_id])).unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
    }
    #[test]
    fn tombstone_drops_stale_edit_and_cascades_are_captured() {
        let mut conn = database();
        enable(&conn);
        conn.execute("UPDATE assignments SET title='Stale' WHERE id='a'", [])
            .unwrap();
        replay(
            &mut conn,
            &response(
                vec![Entity {
                    entity_type: "assignment".into(),
                    entity_id: "a".into(),
                    data: None,
                    seq: 1,
                }],
                vec![],
            ),
        )
        .unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
        conn.execute("DELETE FROM semesters WHERE id='s'", [])
            .unwrap();
        let ops = pending(&conn, 100).unwrap();
        assert!(ops
            .iter()
            .any(|o| o.changes[0].entity_type == "course" && o.changes[0].data.is_none()));
        assert!(ops
            .iter()
            .any(|o| o.changes[0].entity_type == "semester" && o.changes[0].data.is_none()));
    }
    #[test]
    fn paused_drive_registration_and_links_are_captured_on_resume() {
        let mut conn = database();
        configure_enabled(&mut conn,true).unwrap();
        conn.execute("DELETE FROM sync_outbox",[]).unwrap();
        configure_enabled(&mut conn,false).unwrap();
        let files = vec![crate::drive::DriveFileInfo { id:"paused_drive_123".into(),name:"Notes / week 1".into(),mime_type:"application/pdf".into(),resource_key:Some("resource_key".into()),unavailable:false }];
        let ids = crate::drive::register(&mut conn,files).unwrap();
        conn.execute("INSERT INTO assignment_files(id,assignment_id,file_id,role) VALUES('drive-link','a',?1,'reference')",[&ids[0]]).unwrap();
        assert!(pending(&conn,100).unwrap().is_empty());
        configure_enabled(&mut conn,true).unwrap();
        let operations = pending(&conn,100).unwrap();
        let changes = operations.iter().flat_map(|op| &op.changes).collect::<Vec<_>>();
        let file = changes.iter().find(|c| c.entity_type == "file" && c.entity_id == ids[0]).unwrap().data.as_ref().unwrap();
        assert_eq!(file["name"],json!("Notes / week 1"));
        assert_eq!(file["drive_id"],json!("paused_drive_123"));
        assert_eq!(file["drive_resource_key"],json!("resource_key"));
        assert_eq!(file["drive_unavailable"],json!(0));
        assert!(changes.iter().any(|c| c.entity_type == "link" && c.entity_id == "drive-link"));
    }

    #[test]
    fn drive_metadata_migrates_and_roundtrips_without_local_paths() {
        let conn = database();
        conn.execute_batch("DROP TABLE sync_files; CREATE TABLE sync_files(id TEXT PRIMARY KEY REFERENCES file_assets(id),name TEXT NOT NULL,mime TEXT DEFAULT 'application/octet-stream',size INTEGER,cloud_version TEXT); PRAGMA user_version=7;").unwrap();
        migrate(&conn).unwrap();
        let id = "gdrive-abcdefghij_123";
        let data = json!({"name":"Course notes", "mime":"application/pdf", "drive_id":"abcdefghij_123", "drive_resource_key":"resource_key", "drive_unavailable":0});
        apply_entity(&conn,"file",id,Some(&data)).unwrap();
        assert_eq!(conn.query_row("SELECT path FROM file_assets WHERE id=?1", [id], |r| r.get::<_,String>(0)).unwrap(), "gdrive:abcdefghij_123");
        assert!(conn.execute("UPDATE file_assets SET path='/local/file' WHERE id=?1",[id]).is_err());
        assert!(conn.execute("UPDATE sync_files SET drive_id=NULL WHERE id=?1",[id]).is_err());
        conn.execute("UPDATE sync_runtime SET enabled=1",[]).unwrap();
        conn.execute("UPDATE sync_files SET name='Renamed',drive_unavailable=1 WHERE id=?1",[id]).unwrap();
        let operations = pending(&conn,100).unwrap();
        assert!(operations.iter().flat_map(|op| &op.changes).any(|op| op.entity_type == "file" && op.data.as_ref().is_some_and(|d| d.get("name") == Some(&json!("Renamed")))));
        seed_baseline(&conn).unwrap();
        assert!(pending(&conn,100).unwrap().iter().flat_map(|op| &op.changes).any(|op| op.entity_type == "file" && op.data.as_ref().is_some_and(|d| d.get("drive_id") == Some(&json!("abcdefghij_123")))));
    }

    #[test]
    fn migration_is_repeatable_and_future_versions_fail_closed() {
        let conn = database();
        migrate(&conn).unwrap();
        assert_eq!(
            conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            9
        );
        conn.execute_batch("PRAGMA user_version=99").unwrap();
        assert!(migrate(&conn).is_err());
    }

    #[test]
    fn course_references_sync_between_roots_without_absolute_paths_or_echo() {
        let source = database();
        enable(&source);
        source.execute("INSERT INTO file_assets VALUES('portable','course://c/第一章/100%25.pdf')",[]).unwrap();
        let file = pending(&source,100).unwrap().into_iter().flat_map(|op| op.changes).find(|change| change.entity_type == "file").unwrap().data.unwrap();
        assert_eq!(file["course_path"],"course://c/第一章/100%25.pdf");
        assert_eq!(file["name"],"100%.pdf");
        assert!(!file.to_string().contains("/private"));
        let root = std::env::temp_dir().join(format!("course-sync-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("第一章")).unwrap();
        std::fs::write(root.join("第一章/100%.pdf"),b"test").unwrap();
        let mut target = database();
        target.execute("UPDATE courses SET folder_path=?1 WHERE id='c'",[root.to_str().unwrap()]).unwrap();
        enable(&target);
        replay(&mut target,&response(vec![Entity { entity_type:"file".into(),entity_id:"portable".into(),data:Some(file),seq:1 }],vec![])).unwrap();
        let path: String = target.query_row("SELECT path FROM file_assets WHERE id='portable'",[],|r|r.get(0)).unwrap();
        assert!(Path::new(&crate::course_paths::resolve(&target,&path).unwrap()).is_file());
        assert!(pending(&target,100).unwrap().is_empty());
        // Paused path changes are captured on resume, including names and subfolders.
        source.execute_batch("UPDATE sync_runtime SET enabled=0; UPDATE file_assets SET path='course://c/第二章/new.pdf' WHERE id='portable'; UPDATE sync_runtime SET enabled=1;").unwrap();
        seed_files(&source).unwrap();
        assert_eq!(source.query_row("SELECT course_path FROM sync_files WHERE id='portable'",[],|r|r.get::<_,String>(0)).unwrap(),"course://c/第二章/new.pdf");
        assert_eq!(source.query_row("SELECT name FROM sync_files WHERE id='portable'",[],|r|r.get::<_,String>(0)).unwrap(),"new.pdf");
        for invalid in ["/private/file.pdf","course://c/../file.pdf","course://c/dir\\file.pdf"] {
            assert!(replay(&mut target,&response(vec![Entity { entity_type:"file".into(),entity_id:"bad".into(),data:Some(json!({"name":"file.pdf","course_path":invalid})),seq:2 }],vec![])).is_err());
        }
        assert!(pending(&target,100).unwrap().is_empty());
        // A remote deletion without a configured local root must never invent
        // an absolute path such as /第一章/100%.pdf.
        target.execute_batch("UPDATE sync_runtime SET enabled=0; UPDATE courses SET folder_path='' WHERE id='c'; UPDATE sync_runtime SET enabled=1;").unwrap();
        replay(&mut target,&response(vec![Entity { entity_type:"course".into(),entity_id:"c".into(),data:None,seq:3 }],vec![])).unwrap();
        assert_eq!(target.query_row("SELECT path FROM file_assets WHERE id='portable'",[],|r|r.get::<_,String>(0)).unwrap(),"cloud://portable");
        assert!(pending(&target,100).unwrap().is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn reject_credential_urls_redirect_surfaces_and_non_https() {
        for url in [
            "http://example.test",
            "https://user:pass@example.test",
            "https://example.test/path",
            "https://example.test?secret=x",
        ] {
            assert!(validate_url(url).is_err());
        }
        assert_eq!(
            validate_url("http://127.0.0.1:8787").unwrap(),
            "http://127.0.0.1:8787"
        );
    }
    #[test]
    fn file_version_is_readable_but_never_in_outbound_baseline_or_triggers() {
        let conn = database();
        conn.execute(
            "INSERT INTO file_assets VALUES('f','/private/notes.pdf')",
            [],
        )
        .unwrap();
        seed_baseline(&conn).unwrap();
        assert!(pending(&conn, 100).unwrap().iter().all(|op| op
            .changes
            .iter()
            .all(|c| c.entity_type != "file"
                || c.data.as_ref().unwrap().get("cloud_version").is_none())));
        conn.execute("DELETE FROM sync_outbox", []).unwrap();
        enable(&conn);
        conn.execute(
            "UPDATE sync_files SET cloud_version='content/f/version' WHERE id='f'",
            [],
        )
        .unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
        conn.execute(
            "INSERT INTO file_assets VALUES('g','C:/private/report.pdf')",
            [],
        )
        .unwrap();
        let ops = pending(&conn, 100).unwrap();
        assert!(ops.iter().all(|o| o.changes[0]
            .data
            .as_ref()
            .unwrap()
            .get("cloud_version")
            .is_none()));
    }
    #[test]
    fn pause_reenable_queues_only_offline_changes_and_remains_cloud_managed() {
        let mut conn = database();
        configure_enabled(&mut conn, true).unwrap();
        assert_eq!(
            conn.query_row("SELECT baseline_pending FROM sync_runtime", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        let baseline = pending(&conn, 100).unwrap();
        let changes = baseline
            .iter()
            .enumerate()
            .flat_map(|(i, o)| {
                o.changes.iter().map(move |c| Entity {
                    entity_type: c.entity_type.clone(),
                    entity_id: c.entity_id.clone(),
                    data: c.data.clone(),
                    seq: i as i64 + 1,
                })
            })
            .collect();
        replay(
            &mut conn,
            &response(
                changes,
                baseline.iter().map(|o| o.operation_id.clone()).collect(),
            ),
        )
        .unwrap();
        conn.execute("UPDATE sync_runtime SET baseline_pending=0", [])
            .unwrap();
        configure_enabled(&mut conn, false).unwrap();
        conn.execute(
            "UPDATE assignments SET title='Edited while paused' WHERE id='a'",
            [],
        )
        .unwrap();
        assert!(pending(&conn, 100).unwrap().is_empty());
        assert!(cloud_managed(&conn).unwrap());
        configure_enabled(&mut conn, true).unwrap();
        let ops = pending(&conn, 100).unwrap();
        assert_eq!(ops.len(), 1);
        assert_eq!(
            ops[0].changes[0].data,
            Some(json!({"title":"Edited while paused"}))
        );
        assert_eq!(
            conn.query_row("SELECT baseline_pending FROM sync_runtime", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn source_mappings_round_trip_and_delete_without_echo_or_duplicate_imports() {
        let mut source = database();
        crate::import_sync::initialize(&source).unwrap();
        migrate(&source).unwrap();
        source.execute_batch("INSERT INTO assignment_import_course_map VALUES('test.sync','account','remote-course','c'); INSERT INTO assignment_import_links VALUES('test.sync','account','remote-course','remote-a','a','{}'); INSERT INTO assignment_import_ignored VALUES('test.sync','account','remote-course','ignored-a','{}');").unwrap();
        configure_enabled(&mut source, true).unwrap();
        let baseline = pending(&source, 100).unwrap();
        let changes: Vec<Entity> = baseline
            .iter()
            .enumerate()
            .flat_map(|(i, o)| {
                o.changes.iter().map(move |c| Entity {
                    entity_type: c.entity_type.clone(),
                    entity_id: c.entity_id.clone(),
                    data: c.data.clone(),
                    seq: i as i64 + 1,
                })
            })
            .collect();
        let parent_position = baseline
            .iter()
            .position(|o| o.changes[0].entity_type == "assignment")
            .unwrap();
        for kind in ["import_course_map", "import_link", "import_ignored"] {
            let pos = baseline
                .iter()
                .position(|o| o.changes[0].entity_type == kind)
                .unwrap();
            assert!(pos > parent_position);
            assert!(uuid::Uuid::parse_str(&baseline[pos].changes[0].entity_id).is_ok());
        }
        let mut target = database();
        crate::import_sync::initialize(&target).unwrap();
        migrate(&target).unwrap();
        enable(&target);
        replay(&mut target, &response(changes.clone(), vec![])).unwrap();
        assert!(pending(&target, 100).unwrap().is_empty());
        assert_eq!(
            target
                .query_row(
                    "SELECT assignment_id FROM assignment_import_links",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "a"
        );
        source
            .execute("UPDATE assignment_import_links SET baseline='changed'", [])
            .unwrap();
        let update = pending(&source, 100)
            .unwrap()
            .pop()
            .unwrap()
            .changes
            .remove(0);
        replay(
            &mut target,
            &response(
                vec![Entity {
                    entity_type: update.entity_type,
                    entity_id: update.entity_id,
                    data: update.data,
                    seq: 100,
                }],
                vec![],
            ),
        )
        .unwrap();
        assert_eq!(
            target
                .query_row("SELECT baseline FROM assignment_import_links", [], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap(),
            "changed"
        );
        let tombstones: Vec<Entity> = changes
            .into_iter()
            .filter(|e| e.entity_type.starts_with("import_"))
            .map(|mut e| {
                e.data = None;
                e.seq = 200;
                e
            })
            .collect();
        replay(&mut target, &response(tombstones, vec![])).unwrap();
        for table in [
            "assignment_import_course_map",
            "assignment_import_links",
            "assignment_import_ignored",
        ] {
            assert_eq!(
                target
                    .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                        .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
        assert!(pending(&target, 100).unwrap().is_empty());
    }

    fn recurring_database() -> Connection {
        let conn = database();
        conn.execute_batch("CREATE TABLE module_states(module_id TEXT PRIMARY KEY,enabled INTEGER,updated_at TEXT); CREATE TABLE module_file_links(id TEXT PRIMARY KEY,module_id TEXT,owner_type TEXT,owner_id TEXT,owner_label TEXT,file_id TEXT REFERENCES file_assets(id),role TEXT,note TEXT,created_at TEXT,UNIQUE(module_id,owner_type,owner_id,file_id,role));").unwrap();
        let dir = std::env::temp_dir().join(format!("sync-recurring-{}", uuid::Uuid::new_v4()));
        crate::modules::initialize(&conn, &dir).unwrap();
        let rule = json!({"version":1,"kind":"custom_dates","dates":["2026-10-01T09:00:00"]});
        conn.execute("INSERT INTO recurring_series(id,course_id,name,title_template,rule_json,due_rule_json,status,created_at,updated_at) VALUES('series','c','Monthly','Homework {num}',?1,?2,'active','now','now')",params![rule.to_string(),json!({"version":1,"kind":"none"}).to_string()]).unwrap();
        conn.execute_batch("INSERT INTO recurring_occurrences(id,series_id,sequence_no,scheduled_at,state,assignment_id,overridden,created_at,updated_at) VALUES('occ','series',1,'2026-10-01T09:00:00','generated','a',0,'now','now');").unwrap();
        migrate(&conn).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        conn
    }

    #[test]
    fn recurring_delete_hook_queues_one_atomic_intent_after_trigger_upgrade() {
        let conn = recurring_database();
        // Simulate the previous schema to prove startup removes its single-field triggers.
        conn.execute_batch("CREATE TRIGGER sync_recurring_occurrence_update_state AFTER UPDATE OF state ON recurring_occurrences BEGIN INSERT INTO sync_outbox(entity_type,entity_id,data) VALUES('recurring_occurrence',NEW.id,json_object('state',NEW.state)); END;").unwrap();
        migrate(&conn).unwrap();
        enable(&conn);
        crate::modules::assignment_deleted(&conn, "a").unwrap();
        conn.execute("DELETE FROM assignments WHERE id='a'", [])
            .unwrap();
        let ops = pending(&conn, 100).unwrap();
        let intents = ops
            .iter()
            .flat_map(|o| &o.changes)
            .filter(|c| c.entity_type == "recurring_occurrence")
            .collect::<Vec<_>>();
        assert_eq!(intents.len(), 1);
        assert_eq!(
            intents[0].data,
            Some(json!({"state":"skipped","assignment_id":null,"overridden":0}))
        );
        assert!(ops
            .iter()
            .any(|o| o.changes[0].entity_type == "assignment" && o.changes[0].data.is_none()));
    }

    #[test]
    fn disabled_and_paused_deletions_survive_enabling_sync() {
        for previously_synced in [false, true] {
            let mut conn = recurring_database();
            if previously_synced {
                configure_enabled(&mut conn, true).unwrap();
                let baseline = pending(&conn, 100).unwrap();
                let changes = baseline
                    .iter()
                    .enumerate()
                    .flat_map(|(i, o)| {
                        o.changes.iter().map(move |c| Entity {
                            entity_type: c.entity_type.clone(),
                            entity_id: c.entity_id.clone(),
                            data: c.data.clone(),
                            seq: i as i64 + 1,
                        })
                    })
                    .collect();
                replay(
                    &mut conn,
                    &response(
                        changes,
                        baseline.iter().map(|o| o.operation_id.clone()).collect(),
                    ),
                )
                .unwrap();
                configure_enabled(&mut conn, false).unwrap();
            }
            crate::modules::assignment_deleted(&conn, "a").unwrap();
            conn.execute("DELETE FROM assignments WHERE id='a'", [])
                .unwrap();
            assert!(pending(&conn, 100).unwrap().is_empty());
            configure_enabled(&mut conn, true).unwrap();
            let ops = pending(&conn, 100).unwrap();
            let intent = ops
                .iter()
                .flat_map(|o| &o.changes)
                .find(|c| c.entity_type == "recurring_occurrence")
                .unwrap()
                .data
                .as_ref()
                .unwrap();
            assert_eq!(intent["state"], "skipped");
            assert_eq!(intent["assignment_id"], Value::Null);
            assert_eq!(intent["overridden"], 0);
            if previously_synced {
                assert!(ops.iter().any(
                    |o| o.changes[0].entity_type == "assignment" && o.changes[0].data.is_none()
                ));
            } else {
                assert!(ops.iter().all(|o| o.changes[0].entity_type != "assignment"));
            }
        }
    }

    #[test]
    fn exported_legacy_baseline_has_all_entities_in_parent_order() {
        let mut conn = database();
        conn.execute_batch("CREATE TABLE module_file_links(id TEXT PRIMARY KEY,module_id TEXT,owner_type TEXT,owner_id TEXT,owner_label TEXT,file_id TEXT REFERENCES file_assets(id),role TEXT,note TEXT,created_at TEXT,UNIQUE(module_id,owner_type,owner_id,file_id,role)); CREATE TABLE common_files(course_id TEXT REFERENCES courses(id),file_id TEXT REFERENCES file_assets(id),kind TEXT,label TEXT,PRIMARY KEY(course_id,file_id)); CREATE TABLE module_states(module_id TEXT PRIMARY KEY,enabled INTEGER,updated_at TEXT);").unwrap();
        let dir = std::env::temp_dir().join(format!("sync-fixture-{}", uuid::Uuid::new_v4()));
        crate::modules::initialize(&conn, &dir).unwrap();
        conn.execute_batch("INSERT INTO file_assets VALUES('f','/private/legacy/notes.pdf'); INSERT INTO assignment_files VALUES('l','a','f','reference','4','2','3','note'); INSERT INTO common_files VALUES('c','f','textbook','Book'); INSERT INTO module_states VALUES('builtin.assignment.recurring',0,'now'); INSERT INTO assignment_import_providers VALUES('p','Example','custom','https://api.example.test/v1','example-model'); INSERT INTO assignment_import_settings VALUES('assignment_provider_id','p'); INSERT INTO recurring_semester_calendars VALUES('s','2026-09-07','now'); INSERT INTO settings VALUES('theme','light'); INSERT INTO file_history VALUES('h','f','l','a','Original','linked','/private/legacy/notes.pdf','raw path /private/legacy',NULL,NULL,'now');").unwrap();
        crate::import_sync::initialize(&conn).unwrap();
        conn.execute_batch("INSERT INTO assignment_import_course_map VALUES('example.import','synthetic-account','remote-course','c'); INSERT INTO assignment_import_links VALUES('example.import','synthetic-account','remote-course','remote-assignment','a','{}'); INSERT INTO assignment_import_ignored VALUES('example.import','synthetic-account','remote-course','ignored-assignment','{}');").unwrap();
        let source_baseline = |id: &str| json!({"id":id,"course_id":"remote-course","title":"Legacy source item","description":"","due_at":null,"status":"unknown","url":""}).to_string();
        conn.execute("UPDATE assignment_import_links SET baseline=?1", [source_baseline("remote-assignment")]).unwrap();
        conn.execute("UPDATE assignment_import_ignored SET baseline=?1", [source_baseline("ignored-assignment")]).unwrap();
        let rule = json!({"version":1,"kind":"custom_dates","dates":["2026-10-01T09:00:00","2026-11-01T09:00:00"],"timezone":"Asia/Shanghai"});
        conn.execute("INSERT INTO recurring_series(id,course_id,name,title_template,rule_json,due_rule_json,max_occurrences,status,created_at,updated_at) VALUES('series','c','Monthly','Homework {num}',?1,?2,2,'active','now','now')",params![rule.to_string(),json!({"version":1,"kind":"none"}).to_string()]).unwrap();
        conn.execute_batch("INSERT INTO recurring_occurrences(id,series_id,sequence_no,scheduled_at,due_at,state,assignment_id,overridden,created_at,updated_at) VALUES('legacy-node','series',1,'2026-10-01T09:00:00',NULL,'generated','a',1,'now','now'); INSERT INTO module_file_links VALUES('ml','builtin.assignment.recurring','recurring_series','series','Monthly','f','reference','note','now');").unwrap();
        migrate(&conn).unwrap();
        configure_enabled(&mut conn, true).unwrap();
        let operations = pending(&conn, 100).unwrap();
        let position = |kind: &str| {
            operations
                .iter()
                .position(|o| o.changes[0].entity_type == kind)
                .unwrap()
        };
        assert!(position("semester") < position("course"));
        assert!(position("file") < position("link"));
        assert!(position("recurring_series") < position("module_file_link"));
        assert!(position("assignment") < position("recurring_occurrence"));
        assert!(position("course") < position("import_course_map"));
        assert!(position("assignment") < position("import_link"));
        assert!(position("course") < position("import_ignored"));

        let wire =
            serde_json::to_string_pretty(&json!({"cursor":0,"operations":operations,"limit":500}))
                .unwrap();
        assert!(!wire.contains("/private/"));
        assert!(!wire.contains("cloud_version"));
        assert!(!wire.contains("api_key"));
        assert!(wire.contains("legacy-node"));
        let module = operations
            .iter()
            .find(|o| o.changes[0].entity_type == "module_state")
            .unwrap();
        assert_eq!(
            module.changes[0].data.as_ref().unwrap().get("enabled"),
            Some(&json!(false))
        );
        if let Ok(path) = std::env::var("HOMEWORK_SYNC_FIXTURE") {
            std::fs::write(path, wire).unwrap();
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}

/// Manual Drive actions remain available while record synchronization is paused.
pub(super) async fn drive_request(state: &AppState, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value,String> {
    let c = read_config(state)?;
    if c.device_id.is_empty() || c.server_url.is_empty() { return Err("请先配对此私有服务，再连接 Google Drive".into()); }
    request(&c, method, path, body, true).await
}
