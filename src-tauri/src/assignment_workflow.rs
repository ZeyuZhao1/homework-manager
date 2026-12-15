use std::{
    fs::File,
    io::{BufReader, Read},
    path::{Path, PathBuf},
};

use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::db::{now, AppState};

pub(crate) const SCHEMA_VERSION: i64 = 11;
const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;

// Sync triggers reference this column before the final schema version is recorded.
pub(crate) fn ensure_trash_column(conn: &Connection) -> Result<(), String> {
    let has_trash_column: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('assignments') WHERE name='trashed_at')",
        [], |row| row.get(0),
    ).map_err(db_error)?;
    if !has_trash_column {
        conn.execute_batch("ALTER TABLE assignments ADD COLUMN trashed_at TEXT;").map_err(db_error)?;
    }
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS assignments_in_trash ON assignments(trashed_at DESC,id)
         WHERE trashed_at IS NOT NULL;"
    ).map_err(db_error)?;
    Ok(())
}

pub(crate) fn migrate(conn: &Connection) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(db_error)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS assignment_checkpoints (
            assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
            link_id TEXT REFERENCES assignment_files(id) ON DELETE SET NULL,
            file_name TEXT NOT NULL, page TEXT NOT NULL, note TEXT NOT NULL, saved_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS assignment_activity (
            id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
            record TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assignment_activity_by_assignment ON assignment_activity(assignment_id);",
    ).map_err(db_error)?;
    tx.prepare("SELECT assignment_id,link_id,file_name,page,note,saved_at FROM assignment_checkpoints LIMIT 0").map_err(db_error)?;
    tx.prepare("SELECT id,assignment_id,record FROM assignment_activity LIMIT 0")
        .map_err(db_error)?;
    ensure_trash_column(&tx)?;
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(db_error)?;
    tx.commit().map_err(db_error)
}

fn db_error(error: rusqlite::Error) -> String {
    format!("无法读写作业记录：{error}")
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Requirements {
    description: String,
    due_at: Option<String>,
    submission_notes: String,
    submission_url: String,
    deadline_zone: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckedFile {
    link_id: String,
    file_id: String,
    name: String,
    bytes: u64,
    sha256: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Checkpoint {
    link_id: Option<String>,
    file_name: String,
    page: String,
    note: String,
    saved_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Activity {
    Submission {
        saved_at: String,
        destination: String,
        file: Option<CheckedFile>,
        receipt: String,
        confirmed: bool,
    },
    Revision {
        saved_at: String,
        announcement: String,
        before: Requirements,
        after: Requirements,
    },
}

#[derive(Debug, Serialize)]
pub struct Workflow {
    checkpoint: Option<Checkpoint>,
    activity: Vec<Activity>,
}

fn read_workflow(conn: &Connection, assignment_id: &str) -> Result<Workflow, String> {
    let checkpoint = conn.query_row(
        "SELECT link_id,file_name,page,note,saved_at FROM assignment_checkpoints WHERE assignment_id=?1",
        [assignment_id],
        |r| Ok(Checkpoint { link_id: r.get(0)?, file_name: r.get(1)?, page: r.get(2)?, note: r.get(3)?, saved_at: r.get(4)? }),
    ).optional().map_err(db_error)?;
    let mut stmt = conn
        .prepare(
            "SELECT record FROM assignment_activity WHERE assignment_id=?1 ORDER BY rowid DESC",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map([assignment_id], |r| r.get::<_, String>(0))
        .map_err(db_error)?;
    let activity = rows
        .map(|row| {
            serde_json::from_str(&row.map_err(db_error)?)
                .map_err(|_| "作业历史格式无效".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Workflow {
        checkpoint,
        activity,
    })
}

#[tauri::command]
pub fn read_assignment_workflow(
    state: State<'_, AppState>,
    assignment_id: String,
) -> Result<Workflow, String> {
    let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    read_workflow(&conn, &assignment_id)
}

fn linked_file(
    conn: &Connection,
    assignment_id: &str,
    link_id: &str,
) -> Result<(String, String), String> {
    conn.query_row(
        "SELECT f.id,f.path FROM assignment_files l JOIN file_assets f ON f.id=l.file_id WHERE l.assignment_id=?1 AND l.id=?2",
        params![assignment_id, link_id], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional().map_err(db_error)?.ok_or_else(|| "此文件已不再关联到该作业".into())
}

fn file_name(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_owned()
}

#[derive(Deserialize)]
pub struct CheckpointInput {
    link_id: Option<String>,
    note: String,
    page: String,
}

fn save_checkpoint(
    conn: &Connection,
    assignment_id: &str,
    input: Option<CheckpointInput>,
) -> Result<(), String> {
    let Some(input) = input else {
        conn.execute(
            "DELETE FROM assignment_checkpoints WHERE assignment_id=?1",
            [assignment_id],
        )
        .map_err(db_error)?;
        return Ok(());
    };
    let note = input.note.trim();
    let page = input.page.trim();
    if note.is_empty() || note.len() > 4000 || page.len() > 80 {
        return Err("请填写下一步，备注或页码需在长度限制内".into());
    }
    if !page.is_empty() && input.link_id.is_none() {
        return Err("请先选择页码所在的文件".into());
    }
    let name = match &input.link_id {
        Some(link) => file_name(&linked_file(conn, assignment_id, link)?.1),
        None => String::new(),
    };
    conn.execute(
        "INSERT INTO assignment_checkpoints VALUES (?1,?2,?3,?4,?5,?6)
         ON CONFLICT(assignment_id) DO UPDATE SET link_id=excluded.link_id,file_name=excluded.file_name,
         page=excluded.page,note=excluded.note,saved_at=excluded.saved_at",
        params![assignment_id, input.link_id, name, page, note, now()],
    ).map_err(db_error)?;
    Ok(())
}

#[tauri::command]
pub fn save_assignment_checkpoint(
    state: State<'_, AppState>,
    assignment_id: String,
    input: Option<CheckpointInput>,
) -> Result<(), String> {
    let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    save_checkpoint(&conn, &assignment_id, input)
}

#[derive(PartialEq, Eq)]
struct FileTarget {
    file_id: String,
    path: PathBuf,
}

fn file_target(
    conn: &Connection,
    assignment_id: &str,
    link_id: &str,
) -> Result<FileTarget, String> {
    let (file_id, stored) = linked_file(conn, assignment_id, link_id)?;
    if stored.starts_with("gdrive:") || stored.starts_with("cloud://") {
        return Err("文件检查需要本机可读的附件".into());
    }
    let path = PathBuf::from(crate::course_paths::resolve(conn, &stored)?);
    if !path.is_absolute() {
        return Err("附件没有有效的本机路径".into());
    }
    Ok(FileTarget { file_id, path })
}

fn fingerprint(path: &Path) -> Result<(u64, String), String> {
    if !path.is_file() {
        return Err("附件不可读取，请先检查或重新定位".into());
    }
    let file = File::open(path).map_err(|_| "无法打开本机附件")?;
    let before = file.metadata().map_err(|_| "无法读取附件信息")?;
    if before.len() == 0 || before.len() > MAX_FILE_BYTES {
        return Err("请选择非空且不超过 200 MiB 的文件".into());
    }
    let mut hash = Sha256::new();
    let mut reader = BufReader::new(&file).take(MAX_FILE_BYTES + 1);
    let mut buffer = [0; 65536];
    let mut size = 0;
    loop {
        let read = reader.read(&mut buffer).map_err(|_| "无法读取附件内容")?;
        if read == 0 {
            break;
        }
        size += read as u64;
        hash.update(&buffer[..read]);
    }
    let after = path.metadata().map_err(|_| "无法读取附件信息")?;
    if size != before.len()
        || size != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return Err("文件在检查期间发生变化，请重新检查".into());
    }
    Ok((size, format!("{:x}", hash.finalize())))
}

async fn inspect_target(
    target: FileTarget,
    link_id: String,
) -> Result<(FileTarget, CheckedFile), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (bytes, sha256) = fingerprint(&target.path)?;
        let file = CheckedFile {
            link_id,
            file_id: target.file_id.clone(),
            name: file_name(&target.path.to_string_lossy()),
            bytes,
            sha256: Some(sha256),
        };
        Ok((target, file))
    })
    .await
    .map_err(|_| "附件检查任务意外退出")?
}

#[tauri::command]
pub async fn inspect_assignment_submission(
    state: State<'_, AppState>,
    assignment_id: String,
    link_id: String,
) -> Result<CheckedFile, String> {
    let target = {
        let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        file_target(&conn, &assignment_id, &link_id)?
    };
    Ok(inspect_target(target, link_id).await?.1)
}

fn insert_activity(
    tx: &Transaction<'_>,
    id: &str,
    assignment_id: &str,
    activity: &Activity,
) -> Result<(), String> {
    let data = serde_json::to_string(activity).map_err(|_| "无法保存作业记录")?;
    tx.execute(
        "INSERT INTO assignment_activity VALUES (?1,?2,?3)",
        params![id, assignment_id, data],
    )
    .map_err(db_error)?;
    Ok(())
}

fn already_recorded(conn: &Connection, id: &str, assignment_id: &str) -> Result<bool, String> {
    if uuid::Uuid::parse_str(id).is_err() {
        return Err("记录编号无效".into());
    }
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM assignment_activity WHERE id=?1 AND assignment_id=?2)",
        params![id, assignment_id],
        |r| r.get(0),
    )
    .map_err(db_error)
}

#[derive(Deserialize)]
pub struct SubmissionInput {
    id: String,
    file: Option<CheckedFile>,
    receipt: String,
    mark_submitted: bool,
}

#[tauri::command]
pub async fn record_assignment_submission(
    state: State<'_, AppState>,
    assignment_id: String,
    input: SubmissionInput,
) -> Result<(), String> {
    let receipt = input.receipt.trim();
    if receipt.len() > 4000 {
        return Err("回执内容过长".into());
    }
    if !input.mark_submitted && input.file.is_none() && receipt.is_empty() {
        return Err("请选择文件或填写回执".into());
    }
    let target = {
        let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
        if already_recorded(&conn, &input.id, &assignment_id)? {
            return Ok(());
        }
        input
            .file
            .as_ref()
            .map(|file| file_target(&conn, &assignment_id, &file.link_id))
            .transpose()?
    };
    let checked = match (target, &input.file) {
        (Some(target), Some(expected)) => {
            let (target, file) = inspect_target(target, expected.link_id.clone()).await?;
            if &file != expected {
                return Err("文件版本已变化，请重新检查再保存".into());
            }
            Some((target, file))
        }
        _ => None,
    };
    let mut conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    record_submission(&mut conn, &assignment_id, &input, checked)
}

fn record_submission(
    conn: &mut Connection,
    assignment_id: &str,
    input: &SubmissionInput,
    checked: Option<(FileTarget, CheckedFile)>,
) -> Result<(), String> {
    let tx = conn.transaction().map_err(db_error)?;
    if already_recorded(&tx, &input.id, assignment_id)? {
        return Ok(());
    }
    if let Some((target, file)) = &checked {
        if *target != file_target(&tx, assignment_id, &file.link_id)? {
            return Err("文件位置已变化，请重新检查再保存".into());
        }
    }
    let destination = tx
        .query_row(
            "SELECT submission_label FROM assignments WHERE id=?1",
            [assignment_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(db_error)?
        .ok_or("作业已不存在")?;
    insert_activity(
        &tx,
        &input.id,
        assignment_id,
        &Activity::Submission {
            saved_at: now(),
            destination,
            file: checked.map(|(_, file)| file),
            receipt: input.receipt.trim().into(),
            confirmed: input.mark_submitted,
        },
    )?;
    if input.mark_submitted {
        crate::db::write_assignment_status(&tx, assignment_id, "submitted")?;
    }
    tx.commit().map_err(db_error)
}

#[derive(Deserialize)]
pub struct RevisionInput {
    id: String,
    announcement: String,
    before: Requirements,
    after: Requirements,
}

fn apply_revision(
    conn: &mut Connection,
    assignment_id: &str,
    input: RevisionInput,
) -> Result<(), String> {
    let announcement = input.announcement.trim();
    if announcement.is_empty() || announcement.len() > 24_000 {
        return Err("请填写本次公告原文，长度须在限制内".into());
    }
    let next = &input.after;
    let tx = conn.transaction().map_err(db_error)?;
    if already_recorded(&tx, &input.id, assignment_id)? {
        return Ok(());
    }
    let current = tx.query_row(
        "SELECT description,due_at,submission_notes,submission_url,
          COALESCE(NULLIF((SELECT field_value FROM assignment_custom_fields WHERE assignment_id=?1 AND field_key=?2),''),?3)
         FROM assignments WHERE id=?1",
        params![assignment_id, crate::deadline::ZONE_FIELD, crate::deadline::DEFAULT_ZONE],
        |r| Ok(Requirements { description: r.get(0)?, due_at: r.get(1)?, submission_notes: r.get(2)?, submission_url: r.get(3)?, deadline_zone: r.get(4)? }),
    ).optional().map_err(db_error)?.ok_or("作业已不存在")?;
    if current != input.before || current.deadline_zone != next.deadline_zone {
        return Err("作业要求已变化，请关闭后重新检查修订".into());
    }
    if (next.description != current.description && next.description.len() > 24_000)
        || (next.submission_notes != current.submission_notes && next.submission_notes.len() > 8000)
        || (next.submission_url != current.submission_url && next.submission_url.len() > 2048)
    {
        return Err("更新后的说明或提交信息过长".into());
    }
    if next.due_at != current.due_at
        && next.due_at.as_ref().is_some_and(|value| {
            crate::deadline::timestamp(value, Some(&next.deadline_zone)).is_none()
        })
    {
        return Err("新的截止时间无效".into());
    }
    if next.submission_url != current.submission_url
        && !next.submission_url.is_empty()
        && !reqwest::Url::parse(&next.submission_url)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
    {
        return Err("提交链接必须是有效的 HTTP 或 HTTPS 地址".into());
    }
    if *next != current {
        tx.execute(
            "UPDATE assignments SET description=?2,due_at=?3,submission_notes=?4,submission_url=?5,updated_at=?6 WHERE id=?1",
            params![assignment_id, next.description, next.due_at, next.submission_notes, next.submission_url, now()],
        ).map_err(db_error)?;
        crate::modules::assignment_saved(&tx, assignment_id)?;
    }
    insert_activity(
        &tx,
        &input.id,
        assignment_id,
        &Activity::Revision {
            saved_at: now(),
            announcement: announcement.into(),
            before: current,
            after: input.after,
        },
    )?;
    tx.commit().map_err(db_error)
}

#[tauri::command]
pub fn apply_assignment_revision(
    state: State<'_, AppState>,
    assignment_id: String,
    input: RevisionInput,
) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    apply_revision(&mut conn, &assignment_id, input)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
            PRAGMA user_version=9;
            CREATE TABLE assignments (
                id TEXT PRIMARY KEY, description TEXT, due_at TEXT, status TEXT, submission_label TEXT,
                submission_url TEXT, submission_notes TEXT, updated_at TEXT
            );
            CREATE TABLE assignment_custom_fields (assignment_id TEXT, field_key TEXT, field_value TEXT);
            CREATE TABLE file_assets (id TEXT PRIMARY KEY, path TEXT);
            CREATE TABLE assignment_files (
                id TEXT PRIMARY KEY, assignment_id TEXT REFERENCES assignments(id) ON DELETE CASCADE, file_id TEXT
            );
            CREATE TABLE module_states (module_id TEXT PRIMARY KEY, enabled INTEGER);
            INSERT INTO module_states VALUES ('builtin.ai.assignment-import',0), ('builtin.assignment.recurring',0);
            INSERT INTO assignments VALUES ('a','原要求',NULL,'done','课程平台','','PDF','old');
            INSERT INTO assignments VALUES ('other','另一项',NULL,'todo','','','','old');
            INSERT INTO file_assets VALUES ('f','C:\\course\\solution.pdf');
            INSERT INTO assignment_files VALUES ('link','a','f');",
        ).unwrap();
        migrate(&conn).unwrap();
        conn
    }

    #[test]
    fn checkpoint_migrates_and_survives_unlinking_with_its_note() {
        let conn = fixture();
        assert_eq!(
            conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            SCHEMA_VERSION
        );
        let input = || {
            Some(CheckpointInput {
                link_id: Some("link".into()),
                note: " 检查第 3 题 ".into(),
                page: " 6 ".into(),
            })
        };
        assert!(save_checkpoint(&conn, "other", input()).is_err());
        save_checkpoint(&conn, "a", input()).unwrap();
        migrate(&conn).unwrap();
        let bookmark = read_workflow(&conn, "a").unwrap().checkpoint.unwrap();
        assert_eq!(bookmark.link_id.as_deref(), Some("link"));
        assert_eq!(bookmark.file_name, "solution.pdf");
        assert_eq!(bookmark.note, "检查第 3 题");
        conn.execute("DELETE FROM assignment_files WHERE id='link'", [])
            .unwrap();
        let bookmark = read_workflow(&conn, "a").unwrap().checkpoint.unwrap();
        assert!(bookmark.link_id.is_none());
        assert_eq!(bookmark.page, "6");
        assert_eq!(bookmark.note, "检查第 3 题");
        conn.execute("DELETE FROM assignments WHERE id='a'", [])
            .unwrap();
        assert!(read_workflow(&conn, "a").unwrap().checkpoint.is_none());
        assert_eq!(
            conn.query_row("SELECT count(*) FROM file_assets", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }

    #[test]
    fn fingerprint_distinguishes_same_size_replacements_and_rejects_empty_files() {
        let path =
            std::env::temp_dir().join(format!("homework-workflow-{}.pdf", uuid::Uuid::new_v4()));
        let before = (|| {
            std::fs::write(&path, b"abc").unwrap();
            let before = fingerprint(&path).unwrap();
            std::fs::write(&path, b"abd").unwrap();
            let after = fingerprint(&path).unwrap();
            std::fs::write(&path, b"").unwrap();
            (before, after, fingerprint(&path))
        })();
        std::fs::remove_file(&path).unwrap();
        let ((size, hash), (new_size, new_hash), empty) = before;
        assert_eq!((size, new_size), (3, 3));
        assert_eq!(
            hash,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_ne!(hash, new_hash);
        assert!(empty.is_err());
    }

    #[test]
    fn receipt_and_status_are_atomic_and_idempotent() {
        let mut conn = fixture();
        let mut input = SubmissionInput {
            id: uuid::Uuid::new_v4().to_string(),
            file: None,
            receipt: "准备备注".into(),
            mark_submitted: false,
        };
        record_submission(&mut conn, "a", &input, None).unwrap();
        assert_eq!(
            conn.query_row("SELECT status FROM assignments WHERE id='a'", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "done"
        );

        input.id = uuid::Uuid::new_v4().to_string();
        input.receipt = "回执 123".into();
        input.mark_submitted = true;
        record_submission(&mut conn, "a", &input, None).unwrap();
        record_submission(&mut conn, "a", &input, None).unwrap();
        assert_eq!(
            conn.query_row("SELECT status FROM assignments WHERE id='a'", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "submitted"
        );
        let records = read_workflow(&conn, "a").unwrap().activity;
        assert_eq!(records.len(), 2);
        assert!(
            matches!(&records[0], Activity::Submission { confirmed: true, receipt, destination, .. } if receipt == "回执 123" && destination == "课程平台")
        );
        assert!(matches!(
            &records[1],
            Activity::Submission {
                confirmed: false,
                ..
            }
        ));

        conn.execute("DROP TABLE module_states", []).unwrap();
        input.id = uuid::Uuid::new_v4().to_string();
        assert!(record_submission(&mut conn, "a", &input, None).is_err());
        assert_eq!(read_workflow(&conn, "a").unwrap().activity.len(), 2);
    }

    #[test]
    fn receipt_rejects_a_relocated_attachment() {
        let mut conn = fixture();
        let root = std::env::temp_dir();
        conn.execute(
            "UPDATE file_assets SET path=?1 WHERE id='f'",
            [root.join("new-solution.pdf").to_string_lossy().into_owned()],
        )
        .unwrap();

        let old_target = FileTarget {
            file_id: "f".into(),
            path: root.join("solution.pdf"),
        };
        let file = CheckedFile {
            link_id: "link".into(),
            file_id: "f".into(),
            name: "solution.pdf".into(),
            bytes: 42,
            sha256: None,
        };
        let input = SubmissionInput {
            id: uuid::Uuid::new_v4().to_string(),
            file: Some(file.clone()),
            receipt: String::new(),
            mark_submitted: true,
        };
        assert!(
            record_submission(&mut conn, "a", &input, Some((old_target, file)))
                .unwrap_err()
                .contains("文件位置已变化")
        );
        assert!(read_workflow(&conn, "a").unwrap().activity.is_empty());
    }

    #[test]
    fn announcements_record_diffs_and_reject_stale_baselines() {
        let mut conn = fixture();
        conn.execute(
            "INSERT INTO assignment_custom_fields VALUES ('a',?1,'')",
            [crate::deadline::ZONE_FIELD],
        )
        .unwrap();
        let before = Requirements {
            description: "原要求".into(),
            due_at: None,
            submission_notes: "PDF".into(),
            submission_url: String::new(),
            deadline_zone: crate::deadline::DEFAULT_ZONE.into(),
        };
        let after = Requirements {
            due_at: Some("2026-12-10T20:00:00".into()),
            submission_notes: "附推导".into(),
            ..before.clone()
        };
        let id = uuid::Uuid::new_v4().to_string();
        let revision = |id: String| RevisionInput {
            id,
            announcement: "截止延至周四。".into(),
            before: before.clone(),
            after: after.clone(),
        };
        apply_revision(&mut conn, "a", revision(id.clone())).unwrap();
        apply_revision(&mut conn, "a", revision(id)).unwrap();
        assert!(
            apply_revision(&mut conn, "a", revision(uuid::Uuid::new_v4().to_string())).is_err()
        );
        let (due, status): (String, String) = conn
            .query_row(
                "SELECT due_at,status FROM assignments WHERE id='a'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(Some(due), after.due_at);
        assert_eq!(status, "done");
        let records = read_workflow(&conn, "a").unwrap().activity;
        assert_eq!(records.len(), 1);
        assert!(
            matches!(&records[0], Activity::Revision { before: old, after: new, announcement, .. } if old == &before && new == &after && announcement == "截止延至周四。")
        );
    }
}
