use crate::db::{self, AppState};
use crate::modules::recurring_assignments as recurring;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use tauri::State;
use uuid::Uuid;

#[derive(Clone, Default, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct CourseTemplate {
    submission_label: String,
    submission_url: String,
    submission_notes: String,
    naming_notes: String,
}

fn template_table_present(conn: &Connection) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='course_templates')",
        [],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

fn create_template_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS course_templates (
            course_id TEXT PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
            submission_label TEXT NOT NULL,
            submission_url TEXT NOT NULL,
            submission_notes TEXT NOT NULL,
            naming_notes TEXT NOT NULL
        );",
    )
    .map_err(sql_error)
}

fn read_template(
    conn: &Connection,
    course_id: &str,
    table_exists: bool,
) -> Result<CourseTemplate, String> {
    if !table_exists {
        return Ok(CourseTemplate::default());
    }
    Ok(conn.query_row(
        "SELECT submission_label,submission_url,submission_notes,naming_notes FROM course_templates WHERE course_id=?1",
        [course_id],
        |row| Ok(CourseTemplate {
            submission_label: row.get(0)?,
            submission_url: row.get(1)?,
            submission_notes: row.get(2)?,
            naming_notes: row.get(3)?,
        }),
    ).optional().map_err(sql_error)?.unwrap_or_default())
}

fn store_template(
    conn: &Connection,
    course_id: &str,
    template: &CourseTemplate,
) -> Result<(), String> {
    if template == &CourseTemplate::default() {
        conn.execute(
            "DELETE FROM course_templates WHERE course_id=?1",
            [course_id],
        )
        .map_err(sql_error)?;
        return Ok(());
    }
    conn.execute(
        "INSERT INTO course_templates(course_id,submission_label,submission_url,submission_notes,naming_notes)
         VALUES (?1,?2,?3,?4,?5) ON CONFLICT(course_id) DO UPDATE SET
         submission_label=excluded.submission_label,submission_url=excluded.submission_url,
         submission_notes=excluded.submission_notes,naming_notes=excluded.naming_notes",
        params![course_id, template.submission_label, template.submission_url, template.submission_notes, template.naming_notes],
    ).map_err(sql_error)?;
    Ok(())
}

fn normalize_template(template: CourseTemplate) -> Result<CourseTemplate, String> {
    let clean = |value: String, max: usize| {
        let trimmed = value.trim();
        if trimmed.encode_utf16().count() > max || trimmed.contains('\0') {
            return Err("课程模板内容过长或包含无效字符".to_string());
        }
        Ok(trimmed.to_owned())
    };
    let submission_url = clean(template.submission_url, 2_048)?;
    if !submission_url.is_empty() {
        let url = reqwest::Url::parse(&submission_url)
            .map_err(|_| "提交链接必须是有效的 HTTP 或 HTTPS 地址")?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.has_host()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("提交链接必须是有效的 HTTP 或 HTTPS 地址，且不能包含用户名或密码".into());
        }
    }
    Ok(CourseTemplate {
        submission_label: clean(template.submission_label, 200)?,
        submission_url,
        submission_notes: clean(template.submission_notes, 4_000)?,
        naming_notes: clean(template.naming_notes, 1_000)?,
    })
}

fn ensure_course(conn: &Connection, course_id: &str) -> Result<(), String> {
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM courses WHERE id=?1)",
            [course_id],
            |row| row.get(0),
        )
        .map_err(sql_error)?;
    if exists {
        Ok(())
    } else {
        Err("课程已不存在".into())
    }
}

#[tauri::command]
pub fn read_course_template(
    state: State<'_, AppState>,
    course_id: String,
) -> Result<CourseTemplate, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    ensure_course(&conn, &course_id)?;
    read_template(&conn, &course_id, template_table_present(&conn)?)
}

#[tauri::command]
pub fn write_course_template(
    state: State<'_, AppState>,
    course_id: String,
    template: CourseTemplate,
) -> Result<(), String> {
    let template = normalize_template(template)?;
    let mut conn = state.db.lock().map_err(|error| error.to_string())?;
    let tx = conn.transaction().map_err(sql_error)?;
    ensure_course(&tx, &course_id)?;
    create_template_table(&tx)?;
    store_template(&tx, &course_id, &template)?;
    tx.commit().map_err(sql_error)
}

#[derive(Serialize)]
struct CourseSource {
    id: String,
    name: String,
    code: String,
    template: CourseTemplate,
    plans: Vec<recurring::SeriesInput>,
}

#[derive(Serialize)]
pub struct CourseReuseCourse {
    id: String,
    name: String,
    code: String,
    template: CourseTemplate,
    plans: Vec<CourseReusePlan>,
}

#[derive(Serialize)]
pub struct CourseReusePlan {
    id: String,
    name: String,
    rule_kind: String,
    original_start: Option<String>,
    original_end: Option<String>,
    max_occurrences: Option<u32>,
    timezone: Option<String>,
}

#[derive(Serialize)]
pub struct SemesterReusePreview {
    revision: String,
    courses: Vec<CourseReuseCourse>,
    week1_by_semester: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
pub struct ReusePlanInput {
    id: String,
    start_at: Option<String>,
    end_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ReuseCourseInput {
    id: String,
    copy_template: bool,
    plans: Vec<ReusePlanInput>,
}

#[derive(Debug, Deserialize)]
pub struct ApplySemesterReuse {
    source_semester_id: String,
    revision: String,
    target_semester_id: Option<String>,
    new_semester_name: String,
    week1_start_date: Option<String>,
    courses: Vec<ReuseCourseInput>,
}

#[derive(Debug, Serialize)]
pub struct SemesterReuseResult {
    semester_id: String,
    courses_created: usize,
    plans_created: usize,
}

#[derive(Debug)]
struct CourseIdentity {
    id: String,
    name: String,
    code: String,
}

fn semester_exists(conn: &Connection, semester_id: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM semesters WHERE id=?1)",
        [semester_id],
        |row| row.get(0),
    )
    .map_err(sql_error)
}

fn semester_courses(conn: &Connection, semester_id: &str) -> Result<Vec<CourseIdentity>, String> {
    let mut statement = conn
        .prepare("SELECT id,name,code FROM courses WHERE semester_id=?1 ORDER BY name,id")
        .map_err(sql_error)?;
    let rows = statement
        .query_map([semester_id], |row| {
            Ok(CourseIdentity {
                id: row.get(0)?,
                name: row.get(1)?,
                code: row.get(2)?,
            })
        })
        .map_err(sql_error)?;
    rows.collect::<Result<_, _>>().map_err(sql_error)
}

fn source_courses(conn: &Connection, semester_id: &str) -> Result<Vec<CourseSource>, String> {
    if !semester_exists(conn, semester_id)? {
        return Err("来源学期已不存在".into());
    }
    let has_templates = template_table_present(conn)?;
    let recurring_enabled = crate::modules::enabled(conn, recurring::ID)?;
    semester_courses(conn, semester_id)?
        .into_iter()
        .map(|course| {
            let template = read_template(conn, &course.id, has_templates)?;
            let plans = if recurring_enabled {
                recurring::series_for_reuse(conn, &course.id)?
            } else {
                Vec::new()
            };
            Ok(CourseSource {
                id: course.id,
                name: course.name,
                code: course.code,
                template,
                plans,
            })
        })
        .collect()
}

fn revision(courses: &[CourseSource]) -> Result<String, String> {
    let data = serde_json::to_vec(courses).map_err(|error| error.to_string())?;
    Ok(Uuid::new_v5(&Uuid::NAMESPACE_OID, &data).to_string())
}

fn plan_preview(plan: recurring::SeriesInput) -> CourseReusePlan {
    let original_start = plan.rule["start_at"]
        .as_str()
        .or_else(|| plan.rule["first_at"].as_str())
        .or_else(|| {
            plan.rule["dates"]
                .as_array()
                .and_then(|dates| dates.iter().filter_map(|date| date.as_str()).min())
        })
        .map(str::to_owned);
    CourseReusePlan {
        id: plan.id,
        name: plan.name,
        rule_kind: plan.rule["kind"].as_str().unwrap_or_default().to_owned(),
        original_start,
        original_end: plan.end_at,
        max_occurrences: plan.max_occurrences,
        timezone: plan.rule["timezone"].as_str().map(str::to_owned),
    }
}

fn preview_reuse(conn: &Connection, semester_id: &str) -> Result<SemesterReusePreview, String> {
    let source = source_courses(conn, semester_id)?;
    let revision = revision(&source)?;
    let mut statement = conn.prepare("SELECT semester_id,week1_start_date FROM recurring_semester_calendars ORDER BY semester_id").map_err(sql_error)?;
    let week1_by_semester = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(sql_error)?
        .collect::<Result<_, _>>()
        .map_err(sql_error)?;
    let courses = source
        .into_iter()
        .map(|course| CourseReuseCourse {
            id: course.id,
            name: course.name,
            code: course.code,
            template: course.template,
            plans: course.plans.into_iter().map(plan_preview).collect(),
        })
        .collect();
    Ok(SemesterReusePreview {
        revision,
        courses,
        week1_by_semester,
    })
}

#[tauri::command]
pub fn preview_semester_reuse(
    state: State<'_, AppState>,
    source_semester_id: String,
) -> Result<SemesterReusePreview, String> {
    let conn = state.db.lock().map_err(|error| error.to_string())?;
    preview_reuse(&conn, &source_semester_id)
}

fn new_target(tx: &Connection, name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name.encode_utf16().count() > 200 || name.contains('\0') {
        return Err("请填写有效的新学期名称（不超过 200 字符）".into());
    }
    let mut statement = tx
        .prepare("SELECT name FROM semesters")
        .map_err(sql_error)?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(sql_error)?;
    for current in rows {
        if normalized(&current.map_err(sql_error)?) == normalized(name) {
            return Err("已存在同名学期，请改为选择现有学期".into());
        }
    }
    let id = db::id_or_new("");
    tx.execute(
        "INSERT INTO semesters(id,name,source_root) VALUES (?1,?2,'')",
        params![id, name],
    )
    .map_err(sql_error)?;
    Ok(id)
}

fn normalized(value: &str) -> String {
    value.trim().to_lowercase()
}

fn course_conflicts(left: &CourseSource, right: &CourseIdentity) -> bool {
    let left_code = normalized(&left.code);
    let right_code = normalized(&right.code);
    if left_code.is_empty() || right_code.is_empty() {
        return normalized(&left.name) == normalized(&right.name);
    }
    left_code == right_code
}

fn apply_reuse(
    conn: &mut Connection,
    payload: ApplySemesterReuse,
) -> Result<SemesterReuseResult, String> {
    if payload.courses.is_empty() {
        return Err("请至少选择一门课程".into());
    }
    let tx = conn.transaction().map_err(sql_error)?;
    let current = source_courses(&tx, &payload.source_semester_id)?;
    if revision(&current)? != payload.revision {
        return Err("来源课程或周期计划已变化，请重新预览".into());
    }
    let target = match payload.target_semester_id {
        Some(id) => {
            if id == payload.source_semester_id {
                return Err("请选择与来源不同的目标学期".into());
            }
            if !semester_exists(&tx, &id)? {
                return Err("目标学期已不存在".into());
            }
            id
        }
        None => new_target(&tx, &payload.new_semester_name)?,
    };
    let mut existing = semester_courses(&tx, &target)?;
    let mut source: HashMap<_, _> = current
        .into_iter()
        .map(|course| (course.id.clone(), course))
        .collect();
    let courses_created = payload.courses.len();
    let mut plans_created = 0;
    for selection in payload.courses {
        let course = source
            .remove(&selection.id)
            .ok_or("所选课程重复或不属于来源学期")?;
        if existing
            .iter()
            .any(|candidate| course_conflicts(&course, candidate))
        {
            return Err(format!("目标学期已有相同课程：{}", course.name));
        }
        let id = db::id_or_new("");
        tx.execute(
            "INSERT INTO courses(id,semester_id,name,code,folder_path) VALUES (?1,?2,?3,?4,'')",
            params![id, target, course.name, course.code],
        )
        .map_err(sql_error)?;
        if selection.copy_template && course.template != CourseTemplate::default() {
            create_template_table(&tx)?;
            store_template(&tx, &id, &course.template)?;
        }
        let mut selected_ids = HashSet::new();
        for plan in selection.plans {
            if !selected_ids.insert(plan.id.clone()) {
                return Err("重复选择了同一周期计划".into());
            }
            let series = course
                .plans
                .iter()
                .find(|series| series.id == plan.id)
                .cloned()
                .ok_or("所选周期不属于该课程，或周期模块已关闭")?;
            if series.rule["kind"] == "academic_week" {
                recurring::reuse_week1(
                    &tx,
                    &target,
                    payload
                        .week1_start_date
                        .as_deref()
                        .ok_or("请设置目标学期第 1 教学周周一")?,
                )?;
            }
            recurring::copy_series_paused(
                &tx,
                series,
                &id,
                &target,
                plan.start_at.as_deref(),
                plan.end_at.as_deref(),
            )?;
            plans_created += 1;
        }
        existing.push(CourseIdentity {
            id,
            name: course.name,
            code: course.code,
        });
    }
    tx.commit().map_err(sql_error)?;
    Ok(SemesterReuseResult {
        semester_id: target,
        courses_created,
        plans_created,
    })
}

#[tauri::command]
pub fn apply_semester_reuse(
    state: State<'_, AppState>,
    payload: ApplySemesterReuse,
) -> Result<SemesterReuseResult, String> {
    let mut conn = state.db.lock().map_err(|error| error.to_string())?;
    apply_reuse(&mut conn, payload)
}

fn sql_error(error: rusqlite::Error) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicates_roll_back_the_whole_copy_and_templates_copy_without_paths() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;
           CREATE TABLE semesters(id TEXT PRIMARY KEY,name TEXT,source_root TEXT);
           CREATE TABLE courses(id TEXT PRIMARY KEY,semester_id TEXT REFERENCES semesters(id),name TEXT,code TEXT,folder_path TEXT);
           CREATE TABLE module_states(module_id TEXT PRIMARY KEY,enabled INTEGER);
           CREATE TABLE recurring_semester_calendars(semester_id TEXT PRIMARY KEY,week1_start_date TEXT);
           INSERT INTO module_states VALUES('builtin.recurring-assignments',0);
           INSERT INTO semesters VALUES('source','Source','/old'),('target','Target','');
           INSERT INTO courses VALUES('a','source','Physics','PHY','/old/physics'),('b','source','Math','MATH','/old/math'),
                                     ('conflict','target','Mathematics','math','');").unwrap();
        conn.execute("UPDATE module_states SET module_id=?1", [recurring::ID])
            .unwrap();
        create_template_table(&conn).unwrap();
        let template = CourseTemplate {
            submission_label: "Moodle".into(),
            ..Default::default()
        };
        store_template(&conn, "a", &template).unwrap();
        let preview = preview_reuse(&conn, "source").unwrap();
        let request = |ids: &[&str]| ApplySemesterReuse {
            source_semester_id: "source".into(),
            revision: preview.revision.clone(),
            target_semester_id: Some("target".into()),
            new_semester_name: String::new(),
            week1_start_date: None,
            courses: ids
                .iter()
                .map(|id| ReuseCourseInput {
                    id: (*id).into(),
                    copy_template: true,
                    plans: vec![],
                })
                .collect(),
        };
        assert!(apply_reuse(&mut conn, request(&["a", "b"])).is_err());
        assert_eq!(semester_courses(&conn, "target").unwrap().len(), 1);
        assert_eq!(
            apply_reuse(&mut conn, request(&["a"]))
                .unwrap()
                .courses_created,
            1
        );
        let (id, path): (String, String) = conn
            .query_row(
                "SELECT id,folder_path FROM courses WHERE semester_id='target' AND code='PHY'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert!(path.is_empty());
        assert_ne!(id, "a");
        assert_eq!(read_template(&conn, &id, true).unwrap(), template);
    }
}
