//! Explicit sharing of a resume position. No paths or credential material enter its payload.
use super::{ensure_active, read_config, request, sync_capabilities, SYNC_CAPABILITIES};
use crate::db::AppState;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SharedCheckpointInput {
    link_id: Option<String>,
    page: String,
    note: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SharedCheckpoint {
    link_id: Option<String>,
    page: String,
    note: String,
    saved_at: String,
}

fn valid_id(id: &str) -> bool {
    (1..=200).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.:@-".contains(&byte))
}

fn validate_payload(link_id: Option<&str>, page: &str, note: &str) -> Result<(), String> {
    if note.is_empty() || note.len() > 4000 || page.len() > 80 {
        return Err("请填写下一步，文字或页码需在长度限制内".into());
    }
    if link_id.is_some_and(|id| !valid_id(id)) || (!page.is_empty() && link_id.is_none()) {
        return Err("请选择有效的关联附件".into());
    }
    Ok(())
}

impl SharedCheckpointInput {
    fn into_body(mut self) -> Result<Value, String> {
        self.page = self.page.trim().to_owned();
        self.note = self.note.trim().to_owned();
        validate_payload(self.link_id.as_deref(), &self.page, &self.note)?;
        serde_json::to_value(self).map_err(|_| "无法读取续做位置".into())
    }
}

fn parse_checkpoint(response: Value) -> Result<Option<SharedCheckpoint>, String> {
    let value = response
        .get("checkpoint")
        .ok_or("个人云返回的续做位置格式无效")?;
    let checkpoint: Option<SharedCheckpoint> =
        serde_json::from_value(value.clone()).map_err(|_| "个人云返回的续做位置格式无效")?;
    if let Some(row) = &checkpoint {
        validate_payload(row.link_id.as_deref(), &row.page, &row.note)?;
        chrono::DateTime::parse_from_rfc3339(&row.saved_at)
            .map_err(|_| "个人云返回的续做时间无效")?;
    }
    Ok(checkpoint)
}

async fn checkpoint_request(
    state: &AppState,
    assignment_id: &str,
    method: Method,
    body: Option<Value>,
) -> Result<Option<SharedCheckpoint>, String> {
    if !valid_id(assignment_id) {
        return Err("作业标识无效".into());
    }
    let config = read_config(state)?;
    ensure_active(state, &config)?;
    let capabilities = sync_capabilities(
        &SYNC_CAPABILITIES,
        &config,
        request(&config, Method::GET, "/api/health", None, false),
    )
    .await;
    if !capabilities.shared_checkpoint {
        return Err("当前个人云暂不支持同步续做位置".into());
    }
    ensure_active(state, &config)?;
    let path = format!("/api/checkpoints/{assignment_id}");
    let response = request(&config, method, &path, body, true).await?;
    ensure_active(state, &config)?;
    parse_checkpoint(response)
}

#[tauri::command]
pub async fn read_shared_checkpoint(
    state: State<'_, AppState>,
    assignment_id: String,
) -> Result<Option<SharedCheckpoint>, String> {
    checkpoint_request(&state, &assignment_id, Method::GET, None).await
}

#[tauri::command]
pub async fn write_shared_checkpoint(
    state: State<'_, AppState>,
    assignment_id: String,
    input: SharedCheckpointInput,
) -> Result<SharedCheckpoint, String> {
    let body = input.into_body()?;
    checkpoint_request(&state, &assignment_id, Method::PUT, Some(body))
        .await?
        .ok_or_else(|| "个人云未返回已保存的续做位置".into())
}

#[tauri::command]
pub async fn delete_shared_checkpoint(
    state: State<'_, AppState>,
    assignment_id: String,
) -> Result<(), String> {
    match checkpoint_request(&state, &assignment_id, Method::DELETE, None).await? {
        None => Ok(()),
        Some(_) => Err("个人云未确认清除续做位置".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn checkpoint_payload_is_path_free_and_rejects_unsafe_ids() {
        let input = SharedCheckpointInput {
            link_id: Some("attachment-link".into()),
            note: "  完成第二题  ".into(),
            page: " 12 ".into(),
        };
        assert_eq!(
            input.into_body().unwrap(),
            json!({ "link_id": "attachment-link", "note": "完成第二题", "page": "12" })
        );
        assert!(validate_payload(None, "12", "完成第二题").is_err());
        assert!(validate_payload(Some("../../attachment"), "", "继续").is_err());
        assert!(validate_payload(Some("a%20b"), "", "继续").is_err());
        assert!(validate_payload(None, "", &"续".repeat(1334)).is_err());
        assert!(serde_json::from_value::<SharedCheckpointInput>(json!({
            "link_id": null, "note": "继续", "page": "", "file_name": "local.pdf"
        }))
        .is_err());
    }

    #[test]
    fn checkpoint_response_requires_the_explicit_envelope_and_a_valid_time() {
        assert_eq!(
            parse_checkpoint(json!({ "checkpoint": null })).unwrap(),
            None
        );
        assert!(parse_checkpoint(json!({})).is_err());
        let make = |saved_at| json!({ "checkpoint": { "link_id": null, "note": "继续", "page": "", "saved_at": saved_at } });
        assert!(parse_checkpoint(make("2026-12-10T01:02:03.004Z"))
            .unwrap()
            .is_some());
        assert!(parse_checkpoint(make("yesterday")).is_err());
    }
}
