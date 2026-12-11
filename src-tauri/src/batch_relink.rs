use crate::{
    course_paths,
    db::AppState,
    files::{normal_path, update_relinked_file},
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
};
use tauri::{AppHandle, Manager};
use uuid::Uuid;
use walkdir::WalkDir;

const MAX_FILES: usize = 300;
const MAX_VISITS: usize = 30_000;
const MAX_CANDIDATES: usize = 12;

#[derive(Serialize)]
pub struct BatchRelinkPreview {
    directory: String,
    rows: Vec<PreviewRow>,
    incomplete: bool,
}

#[derive(Serialize)]
struct PreviewRow {
    file_id: String,
    old_path: String,
    old_resolved_path: Option<String>,
    name: String,
    affected: Vec<String>,
    candidates: Vec<Candidate>,
    more_candidates: bool,
}

#[derive(Serialize)]
struct Candidate {
    path: String,
    relative: String,
    reason: &'static str,
    signature: String,
    #[serde(skip)]
    rank: u8,
}

#[derive(Deserialize)]
pub struct BatchRelinkSelection {
    file_id: String,
    old_path: String,
    old_resolved_path: Option<String>,
    path: String,
    signature: String,
}

struct Original {
    id: String,
    stored: String,
    resolved: Option<String>,
    course_root: Option<String>,
    last_size: Option<u64>,
    affected: Vec<(String, String)>,
}

impl Original {
    fn identity(&self) -> Uuid {
        let context = serde_json::json!([
            self.id,
            self.stored,
            self.resolved,
            self.course_root,
            self.affected
        ]);
        Uuid::new_v5(&Uuid::NAMESPACE_OID, context.to_string().as_bytes())
    }

    fn exists(&self) -> bool {
        self.resolved.as_deref().is_some_and(|path| {
            Path::new(path).is_absolute() && !is_unc(path) && Path::new(path).is_file()
        })
    }

    fn path_parts(&self) -> Vec<String> {
        if let Some(reference) = self.stored.strip_prefix("course://") {
            return reference
                .split('/')
                .skip(1)
                .map(|part| part.replace("%5C", "\\").replace("%25", "%"))
                .collect();
        }
        if is_unc(&self.stored) || self.stored.as_bytes().get(1) == Some(&b':') {
            return self
                .stored
                .split(['/', '\\'])
                .filter(|part| !part.is_empty())
                .map(str::to_owned)
                .collect();
        }
        Path::new(&self.stored)
            .components()
            .filter_map(|part| match part {
                Component::Normal(part) => part.to_str().map(str::to_owned),
                _ => None,
            })
            .collect()
    }
}

fn is_unc(path: &str) -> bool {
    path.starts_with("//")
        || (path.starts_with(r"\\") && !path.starts_with(r"\\?\"))
        || path.starts_with(r"\\?\UNC\")
}

fn validate_ids(ids: &[String]) -> Result<(), String> {
    if ids.is_empty() || ids.len() > MAX_FILES {
        return Err(format!(
            "每批需选择 1 至 {MAX_FILES} 个附件，请缩小文件筛选范围"
        ));
    }
    if ids.iter().any(|id| id.is_empty() || id.len() > 512)
        || ids.iter().collect::<HashSet<_>>().len() != ids.len()
    {
        return Err("批次包含重复或无效的附件".into());
    }
    Ok(())
}

fn load_originals(conn: &Connection, ids: &[String]) -> Result<Vec<Original>, String> {
    let keys = serde_json::to_string(ids).map_err(|error| error.to_string())?;
    let mut files = conn
        .prepare(
            "SELECT f.id,f.path,(SELECT h.file_size FROM file_history h WHERE h.file_id=f.id
            AND h.file_size IS NOT NULL AND h.modified_at_ms IS NOT NULL
            ORDER BY h.occurred_at DESC,h.rowid DESC LIMIT 1)
         FROM file_assets f WHERE f.id IN (SELECT value FROM json_each(?1))
            AND f.path NOT LIKE 'gdrive:%' AND f.path NOT LIKE 'cloud://%' ORDER BY f.path,f.id",
        )
        .map_err(|error| error.to_string())?;
    let rows = files
        .query_map([&keys], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<i64>>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut links = conn.prepare(
        "SELECT f.file_id,'a:'||a.id,a.title FROM assignment_files f JOIN assignments a ON a.id=f.assignment_id
         WHERE f.file_id IN (SELECT value FROM json_each(?1))
         UNION SELECT f.file_id,'c:'||c.id,'常用文件 · '||c.name FROM common_files f JOIN courses c ON c.id=f.course_id
         WHERE f.file_id IN (SELECT value FROM json_each(?1))
         UNION SELECT f.file_id,'m:'||f.module_id||':'||f.owner_id,'模块 · '||f.owner_label FROM module_file_links f
         WHERE f.file_id IN (SELECT value FROM json_each(?1))
         ORDER BY 1,2,3",
    ).map_err(|error| error.to_string())?;
    let links = links
        .query_map([&keys], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?;
    let mut affected = HashMap::<String, Vec<(String, String)>>::new();
    for link in links {
        let (file, key, label) = link.map_err(|error| error.to_string())?;
        affected.entry(file).or_default().push((key, label));
    }
    let mut originals = Vec::new();
    for row in rows {
        let (id, stored, size) = row.map_err(|error| error.to_string())?;
        let course_root = if let Some((id, _)) = stored
            .strip_prefix("course://")
            .and_then(|path| path.split_once('/'))
        {
            conn.query_row("SELECT folder_path FROM courses WHERE id=?1", [id], |row| {
                row.get::<_, String>(0)
            })
            .optional()
            .map_err(|error| error.to_string())?
        } else {
            None
        };
        let resolved = if course_root.as_deref().is_some_and(is_unc) || is_unc(&stored) {
            None
        } else {
            course_paths::resolve(conn, &stored).ok()
        };
        let related = affected.remove(&id).unwrap_or_default();
        originals.push(Original {
            id,
            stored,
            resolved,
            course_root,
            last_size: size.and_then(|size| size.try_into().ok()),
            affected: related,
        });
    }
    Ok(originals)
}

fn scan_root(directory: &str) -> Result<PathBuf, String> {
    let path = Path::new(directory);
    if !path.is_absolute() || is_unc(directory) {
        return Err("请选择本机的绝对目录".into());
    }
    let entry = fs::symlink_metadata(path).map_err(|_| "无法访问所选目录")?;
    if !entry.is_dir() || is_link(&entry) {
        return Err("请选择实际目录".into());
    }
    let actual = fs::canonicalize(path).map_err(|_| "无法访问所选目录")?;
    if is_unc(&normal_path(&actual)) {
        return Err("请选择本机目录".into());
    }
    Ok(actual)
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // This also recognizes junctions and other reparse points.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(unix)]
fn on_same_device(root: &fs::Metadata, entry: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    root.dev() == entry.dev()
}

#[cfg(not(unix))]
fn on_same_device(_: &fs::Metadata, _: &fs::Metadata) -> bool {
    // Windows mount points are reparse points.
    true
}

fn file_identity(metadata: &fs::Metadata) -> Result<String, String> {
    let modified = metadata
        .modified()
        .map_err(|_| "无法读取候选文件的修改时间")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}:{modified:?}:{}:{}",
            metadata.len(),
            metadata.dev(),
            metadata.ino()
        ))
    }
    #[cfg(not(unix))]
    {
        Ok(format!(
            "{}:{modified:?}:{:?}",
            metadata.len(),
            metadata.created().ok()
        ))
    }
}

fn signature(original: Uuid, metadata: &fs::Metadata) -> Result<String, String> {
    Ok(format!("{original}:{}", file_identity(metadata)?))
}

fn rank_candidate(parts: &[String], relative: &Path, size_agrees: bool) -> (u8, &'static str) {
    let relative_parts: Vec<_> = relative
        .iter()
        .filter_map(|part| part.to_str())
        .map(str::to_lowercase)
        .collect();
    let old_parts: Vec<_> = parts.iter().map(|part| part.to_lowercase()).collect();
    let suffix_length = old_parts
        .iter()
        .rev()
        .zip(relative_parts.iter().rev())
        .take_while(|(old, new)| old == new)
        .count();
    match (suffix_length >= 2, size_agrees) {
        (true, true) => (4, "相对路径后缀及文件大小一致"),
        (true, false) => (3, "相对路径后缀一致"),
        (false, true) => (2, "文件名及文件大小一致"),
        (false, false) => (1, "文件名一致"),
    }
}

fn scan_candidates(root: &Path, originals: Vec<Original>) -> Result<BatchRelinkPreview, String> {
    let mut names = HashMap::<String, Vec<usize>>::new();
    let mut rows = Vec::new();
    let mut contexts = Vec::new();
    for original in originals.into_iter().filter(|original| !original.exists()) {
        let parts = original.path_parts();
        let Some(name) = parts.last().cloned() else {
            continue;
        };
        let mut affected: Vec<_> = original
            .affected
            .iter()
            .take(15)
            .map(|(_, label)| label.chars().take(140).collect::<String>())
            .collect();
        if original.affected.len() > affected.len() {
            affected.push(format!(
                "另有 {} 项关联",
                original.affected.len() - affected.len()
            ));
        }
        names
            .entry(name.to_lowercase())
            .or_default()
            .push(rows.len());
        contexts.push((original.identity(), parts, original.last_size));
        rows.push(PreviewRow {
            file_id: original.id,
            old_path: original.stored,
            old_resolved_path: original.resolved,
            name,
            affected,
            candidates: Vec::new(),
            more_candidates: false,
        });
    }
    let mut incomplete = false;
    if !rows.is_empty() {
        let mut walk = WalkDir::new(root)
            .follow_links(false)
            .follow_root_links(false)
            .same_file_system(true)
            .into_iter()
            .filter_entry(|entry| {
                #[cfg(windows)]
                if entry.depth() > 0 && entry.metadata().is_ok_and(|metadata| is_link(&metadata)) {
                    return false;
                }
                !entry.file_type().is_symlink()
            });
        for index in 0..=MAX_VISITS {
            let Some(entry) = walk.next() else {
                break;
            };
            if index == MAX_VISITS {
                incomplete = true;
                break;
            }
            let entry = match entry {
                Ok(entry) if entry.file_type().is_file() => entry,
                Ok(_) => continue,
                Err(_) => {
                    incomplete = true;
                    continue;
                }
            };
            let Some(name) = entry.file_name().to_str() else {
                continue;
            };
            let Some(matching) = names.get(&name.to_lowercase()) else {
                continue;
            };
            let Ok(relative) = entry.path().strip_prefix(root) else {
                continue;
            };
            if relative.to_str().is_none() {
                continue;
            }
            let meta = match entry.metadata() {
                Ok(meta) if !is_link(&meta) => meta,
                _ => {
                    incomplete = true;
                    continue;
                }
            };
            for index in matching {
                let (identity, parts, size) = &contexts[*index];
                let Ok(signature) = signature(*identity, &meta) else {
                    incomplete = true;
                    continue;
                };
                let wanted = rank_candidate(parts, relative, *size == Some(meta.len()));
                let row = &mut rows[*index];
                row.candidates.push(Candidate {
                    path: normal_path(entry.path()),
                    relative: normal_path(relative),
                    reason: wanted.1,
                    signature,
                    rank: wanted.0,
                });
                row.candidates.sort_unstable_by(|left, right| {
                    right
                        .rank
                        .cmp(&left.rank)
                        .then_with(|| left.relative.cmp(&right.relative))
                });
                if row.candidates.len() > MAX_CANDIDATES {
                    row.more_candidates = true;
                    row.candidates.pop();
                }
            }
        }
    }
    Ok(BatchRelinkPreview {
        directory: normal_path(root),
        rows,
        incomplete,
    })
}

fn check_candidate(root: &Path, raw_path: &str) -> Result<(String, fs::Metadata), String> {
    let path = Path::new(raw_path);
    if !path.is_absolute() || is_unc(raw_path) {
        return Err("候选文件不在已确认的目录中".into());
    }
    let root_path = PathBuf::from(normal_path(root));
    let relative = path
        .strip_prefix(&root_path)
        .map_err(|_| "候选文件不在已确认的目录中")?;
    let root_metadata = fs::symlink_metadata(root).map_err(|_| "所选目录已变化，请重新扫描")?;
    let mut current = root.to_path_buf();
    let mut metadata = None;
    for part in relative.components() {
        let Component::Normal(segment) = part else {
            return Err("候选文件路径无效".into());
        };
        current.push(segment);
        let entry =
            fs::symlink_metadata(&current).map_err(|_| "候选文件或上级目录已移除，请重新扫描")?;
        if is_link(&entry) || !on_same_device(&root_metadata, &entry) {
            return Err("候选文件已指向其他位置，请重新扫描".into());
        }
        metadata = Some(entry);
    }
    let meta = metadata
        .filter(fs::Metadata::is_file)
        .ok_or("候选路径不是常规文件")?;
    let canonical = fs::canonicalize(&current).map_err(|_| "候选文件已无法访问，请重新扫描")?;
    if canonical != current || !canonical.starts_with(root) {
        return Err("候选文件已指向其他位置，请重新扫描".into());
    }
    Ok((normal_path(&canonical), meta))
}

fn apply_selections(
    conn: &mut Connection,
    root: &Path,
    entries: Vec<BatchRelinkSelection>,
) -> Result<usize, String> {
    let ids: Vec<_> = entries.iter().map(|entry| entry.file_id.clone()).collect();
    validate_ids(&ids)?;
    let tx = conn.transaction().map_err(|error| error.to_string())?;
    let originals: HashMap<_, _> = load_originals(&tx, &ids)?
        .into_iter()
        .map(|original| (original.id.clone(), original))
        .collect();
    let mut changes = Vec::new();
    let mut targets = HashSet::new();
    for entry in entries {
        let stale = "原附件或关联已有变化，请重新扫描";
        let original = originals.get(&entry.file_id).ok_or(stale)?;
        if original.stored != entry.old_path
            || original.resolved != entry.old_resolved_path
            || original.exists()
        {
            return Err(stale.into());
        }
        let (canonical, metadata) = check_candidate(root, &entry.path)?;
        if signature(original.identity(), &metadata)? != entry.signature {
            return Err("候选文件或关联已有变化，请重新扫描".into());
        }
        let stored = course_paths::stored(&tx, &canonical)?;
        let occupied: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM file_assets WHERE id<>?1 AND path IN (?2,?3))",
                params![entry.file_id, stored, canonical],
                |row| row.get(0),
            )
            .map_err(|error| error.to_string())?;
        if occupied || !targets.insert(stored.clone()) {
            return Err("同一个候选文件已分配给其他附件，请修改选择后重试".into());
        }
        changes.push((entry.file_id, entry.old_path, stored));
    }

    for (id, old, new) in &changes {
        update_relinked_file(&tx, id, old, new)?;
    }
    tx.commit().map_err(|error| error.to_string())?;
    Ok(changes.len())
}

#[tauri::command]
pub async fn preview_batch_relink(
    app: AppHandle,
    directory: String,
    file_ids: Vec<String>,
) -> Result<BatchRelinkPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_ids(&file_ids)?;
        let root = scan_root(&directory)?;
        let state = app.state::<AppState>();
        let originals = {
            let conn = state.db.lock().map_err(|error| error.to_string())?;
            load_originals(&conn, &file_ids)?
        };
        scan_candidates(&root, originals)
    })
    .await
    .map_err(|_| "扫描附件的任务意外退出")?
}

#[tauri::command]
pub async fn apply_batch_relink(
    app: AppHandle,
    directory: String,
    entries: Vec<BatchRelinkSelection>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = scan_root(&directory)?;
        if normal_path(&root) != directory {
            return Err("所选目录已有变化，请重新扫描".into());
        }
        let state = app.state::<AppState>();
        let mut conn = state.db.lock().map_err(|error| error.to_string())?;
        apply_selections(&mut conn, &root, entries)
    })
    .await
    .map_err(|_| "修复附件的任务意外退出")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambiguous_candidates_and_stale_changes_preserve_all_links_until_confirmed() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir_all(dir.join("one")).unwrap();
        fs::create_dir_all(dir.join("two")).unwrap();
        let temp = |name: &str| dir.join(name);
        fs::write(temp("one/report.pdf"), "first").unwrap();
        fs::write(temp("two/report.pdf"), "other").unwrap();
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("
            CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
            CREATE TABLE courses(id TEXT PRIMARY KEY,name TEXT,folder_path TEXT);
            CREATE TABLE file_assets(id TEXT PRIMARY KEY,path TEXT UNIQUE);
            CREATE TABLE assignments(id TEXT PRIMARY KEY,title TEXT);
            CREATE TABLE assignment_files(file_id TEXT,assignment_id TEXT);
            CREATE TABLE common_files(file_id TEXT,course_id TEXT);
            CREATE TABLE module_file_links(file_id TEXT,module_id TEXT,owner_id TEXT,owner_label TEXT);
            CREATE TABLE file_history(id TEXT PRIMARY KEY,file_id TEXT,link_id TEXT,assignment_id TEXT,assignment_title TEXT,event_type TEXT,path TEXT,details TEXT,file_size INTEGER,modified_at_ms INTEGER,occurred_at TEXT);
            INSERT INTO assignments VALUES('task','Experiment');
            INSERT INTO assignment_files VALUES('file','task');").unwrap();
        let old = normal_path(&temp("missing/report.pdf"));
        conn.execute("INSERT INTO file_assets VALUES('file',?1)", [&old])
            .unwrap();
        let root = scan_root(dir.to_str().unwrap()).unwrap();
        let load = |conn: &Connection| {
            scan_candidates(&root, load_originals(conn, &["file".into()]).unwrap()).unwrap()
        };
        let preview = load(&conn);
        assert_eq!(preview.rows[0].candidates.len(), 2);
        assert_eq!(preview.rows[0].affected, ["Experiment"]);
        let select = |preview: &BatchRelinkPreview| {
            let row = &preview.rows[0];
            let candidate = row
                .candidates
                .iter()
                .find(|option| option.relative.replace('\\', "/") == "one/report.pdf")
                .unwrap();
            BatchRelinkSelection {
                file_id: row.file_id.clone(),
                old_path: row.old_path.clone(),
                old_resolved_path: row.old_resolved_path.clone(),
                path: candidate.path.clone(),
                signature: candidate.signature.clone(),
            }
        };
        fs::write(temp("one/report.pdf"), "replacement bytes").unwrap();
        assert!(apply_selections(&mut conn, &root, vec![select(&preview)]).is_err());
        assert_eq!(
            conn.query_row("SELECT path FROM file_assets", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            old
        );
        let latest = load(&conn);
        assert_eq!(
            apply_selections(&mut conn, &root, vec![select(&latest)]).unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT event_type FROM file_history", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "relocated"
        );
        assert_eq!(fs::read_to_string(temp("two/report.pdf")).unwrap(), "other");
        fs::remove_dir_all(dir).unwrap();
    }
}
