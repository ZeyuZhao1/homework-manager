use crate::db::{id_or_new, AppState};
use crate::modules::ModuleDescriptor;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{multipart, Client};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}};
use tauri::State;

pub const ID: &str = "builtin.ai.assignment-import";

fn store_pasted_image(directory: &Path, data: &[u8]) -> Result<String, String> {
    if data.len() > 20 * 1024 * 1024 { return Err("粘贴图片不能超过 20 MB".into()); }
    let extension = if data.starts_with(b"\x89PNG\r\n\x1a\n") { "png" }
        else if data.starts_with(&[0xff, 0xd8, 0xff]) { "jpg" }
        else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") { "webp" }
        else { return Err("请粘贴 PNG、JPEG 或 WebP 图片".into()); };
    fs::create_dir_all(directory).map_err(|e| format!("无法创建图片目录：{e}"))?;
    let path = directory.join(format!("pasted-{}.{}", uuid::Uuid::new_v4(), extension));
    use std::io::Write;
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&path).map_err(|e| e.to_string())?;
    if let Err(error) = file.write_all(data) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(format!("保存粘贴图片失败：{error}"));
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn save_pasted_image(state: State<'_, AppState>, data: Vec<u8>) -> Result<String, String> {
    store_pasted_image(&state.modules_dir.join("assignment-import").join("clipboard"), &data)
}

#[cfg(test)]
mod clipboard_tests {
    use super::*;
    #[test]
    fn pasted_images_have_unique_local_paths_and_reject_invalid_data() {
        let dir = std::env::temp_dir().join(format!("clipboard-test-{}", uuid::Uuid::new_v4()));
        assert!(store_pasted_image(&dir, b"not an image").is_err());
        assert!(!dir.exists());
        let data = b"\x89PNG\r\n\x1a\nexample";
        let first = store_pasted_image(&dir, data).unwrap();
        let second = store_pasted_image(&dir, data).unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read(first).unwrap(), data);
        assert!(store_pasted_image(&dir, &vec![0; 20 * 1024 * 1024 + 1]).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}

pub fn registration() -> crate::modules::BuiltinModuleRegistration {
    crate::modules::BuiltinModuleRegistration {
        descriptor,
        initialize,
        before_snapshot: None,
        assignment_saved: None,
        assignment_deleted: None,
        manage: None,
    }
}
const CAPABILITY: &str = "assignment.extract";
const SYSTEM_PROMPT: &str = include_str!("prompts/assignment_system.txt");
const USER_PROMPT: &str = include_str!("prompts/assignment_user.txt");
const LEGACY_SYSTEM_PROMPT: &str = include_str!("prompts/legacy/assignment_system_v0.2.txt");
const LEGACY_USER_PROMPT: &str = include_str!("prompts/legacy/assignment_user_v0.2.txt");
// Keep the wire contract stable even when the user has an older/custom prompt.
const OUTPUT_CONTRACT: &str = r#"应用输出格式要求：只返回一个 JSON 对象，不要 Markdown 或解释。格式为 {"assignments":[{"course_name":"","title":"","description":"","due_at":null,"submission_label":"","submission_url":"","submission_notes":"","evidence":""}]}。未知字符串填空字符串；due_at 仅填已明确的本地 YYYY-MM-DDTHH:mm:ss 或 null。没有作业时返回 {"assignments":[]}。"#;

pub fn descriptor() -> ModuleDescriptor {
    let manifest: Value = serde_json::from_str(include_str!("module.json")).expect("bundled assignment-import manifest");
    ModuleDescriptor {
        id: manifest["id"].as_str().unwrap_or(ID).into(),
        name: manifest["name"].as_str().unwrap_or("AI 作业导入").into(),
        version: manifest["version"].as_str().unwrap_or(env!("CARGO_PKG_VERSION")).into(),
        capabilities: vec![CAPABILITY.into()],
        builtin: true,
        enabled: true,
    }
}

pub async fn invoke(state: State<'_, AppState>, capability: &str, input: Value) -> Result<Value, String> {
    if capability != CAPABILITY { return Err("模块不支持此功能".into()); }
    let payload: AiRequest = serde_json::from_value(input).map_err(|e| format!("作业识别输入无效：{e}"))?;
    serde_json::to_value(analyze_assignment(state, payload).await?).map_err(|e| e.to_string())
}

fn prompt_dir(data_dir: &Path) -> PathBuf { data_dir.join("modules").join("assignment-import").join("prompts") }
fn state_prompt_dir(state: &AppState) -> Result<PathBuf, String> {
    Ok(prompt_dir(state.modules_dir.parent().ok_or("模块目录无效")?))
}

fn key_entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("app.homeworkbook.local", id).map_err(|e| e.to_string())
}
fn provider_key(id: &str) -> Result<String, String> {
    key_entry(id)?.get_password().map_err(credential_error)
}

fn credential_error(error: keyring::Error) -> String {
    match error {
        keyring::Error::NoEntry => "此服务商尚未保存 API Key".into(),
        _ => "无法访问系统凭据存储；请解锁凭据管理器或钥匙串。Linux 需要运行并解锁 Secret Service（如 GNOME Keyring 或兼容的 KWallet），不会回退到明文保存。".into(),
    }
}

#[cfg(test)]
mod credential_tests {
    use super::*;

    #[test]
    #[ignore = "requires an unlocked native OS credential store"]
    fn native_credential_roundtrip() {
        let entry = key_entry(&format!("ci-smoke-{}", uuid::Uuid::new_v4())).unwrap();
        assert!(!entry.get_credential().is::<keyring::mock::MockCredential>(), "native platform must not use the mock credential store");
        // Synthetic test data only; never read or overwrite a user's provider key.
        entry.set_password("synthetic-cross-platform-test").unwrap();
        let result = entry.get_password();
        let cleanup = entry.delete_credential();
        assert_eq!(result.unwrap(), "synthetic-cross-platform-test");
        cleanup.unwrap();
        assert!(matches!(entry.get_password(), Err(keyring::Error::NoEntry)));
    }
}

fn table_exists(conn: &rusqlite::Connection, name: &str) -> Result<bool, String> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)", [name], |r| r.get(0)).map_err(|e| e.to_string())
}

pub fn initialize(conn: &rusqlite::Connection, data_dir: &Path) -> Result<(), String> {
    let prompts = prompt_dir(data_dir);
    fs::create_dir_all(&prompts).map_err(|e| e.to_string())?;
    let old_prompts = data_dir.join("prompts");
    for (name, bundled, legacy) in [
        ("assignment_system.txt", SYSTEM_PROMPT, LEGACY_SYSTEM_PROMPT),
        ("assignment_user.txt", USER_PROMPT, LEGACY_USER_PROMPT),
    ] {
        let destination = prompts.join(name);
        let existing = fs::read_to_string(&destination).ok();
        let old = fs::read_to_string(old_prompts.join(name)).ok();
        let replacement = if existing.is_some() { existing } else { old };
        if replacement.is_none() || replacement.as_deref() == Some(legacy) {
            fs::write(&destination, bundled).map_err(|e| format!("无法初始化提示词 {}：{e}", destination.display()))?;
        } else if !destination.exists() {
            fs::write(&destination, replacement.unwrap()).map_err(|e| format!("无法迁移提示词 {}：{e}", destination.display()))?;
        }
    }
    conn.execute_batch("CREATE TABLE IF NOT EXISTS assignment_import_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS assignment_import_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);").map_err(|e| e.to_string())?;
    let migrated: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM assignment_import_settings WHERE key='legacy_migrated')", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if !migrated {
        if table_exists(conn, "providers")? {
            conn.execute("INSERT OR IGNORE INTO assignment_import_providers(id,name,kind,base_url,model) SELECT id,name,kind,base_url,model FROM providers", []).map_err(|e| e.to_string())?;
        }
        for key in ["assignment_provider_id", "material_provider_id"] {
            conn.execute("INSERT OR IGNORE INTO assignment_import_settings(key,value) SELECT key,value FROM settings WHERE key=?1", [key]).map_err(|e| e.to_string())?;
        }
        conn.execute("INSERT INTO assignment_import_settings(key,value) VALUES ('legacy_migrated','1')", []).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct Provider { id:String, name:String, kind:String, base_url:String, model:String, has_key:bool }
#[derive(Debug, Deserialize)]
pub struct ProviderInput { id:String, name:String, kind:String, base_url:String, model:String, api_key:String }
#[derive(Debug, Serialize)]
pub struct ModuleConfig { providers: Vec<Provider>, assignment_provider_id:String, material_provider_id:String, prompt_directory:String }

#[tauri::command]
pub fn get_config(state: State<'_, AppState>) -> Result<ModuleConfig, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let providers = conn.prepare("SELECT id,name,kind,base_url,model FROM assignment_import_providers ORDER BY name").map_err(|e| e.to_string())?
        .query_map([], |r| { let id:String=r.get(0)?; Ok(Provider { has_key:provider_key(&id).is_ok(), id, name:r.get(1)?,kind:r.get(2)?,base_url:r.get(3)?,model:r.get(4)? }) }).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let setting = |key: &str| -> Result<String,String> { Ok(conn.query_row("SELECT value FROM assignment_import_settings WHERE key=?1", [key], |r| r.get(0)).optional().map_err(|e| e.to_string())?.unwrap_or_default()) };
    Ok(ModuleConfig { providers, assignment_provider_id:setting("assignment_provider_id")?, material_provider_id:setting("material_provider_id")?, prompt_directory:state_prompt_dir(&state)?.to_string_lossy().to_string() })
}

#[tauri::command]
pub fn save_provider(state: State<'_, AppState>, mut payload: ProviderInput) -> Result<String, String> {
    if payload.name.trim().is_empty() || payload.model.trim().is_empty() { return Err("请填写服务商名称和模型".into()); }
    let base_url = validate_provider(&payload.kind, &payload.base_url, payload.model.trim())?;
    payload.id = id_or_new(&payload.id);
    if !payload.api_key.trim().is_empty() { key_entry(&payload.id)?.set_password(payload.api_key.trim()).map_err(credential_error)?; }
    else if provider_key(&payload.id).is_err() { return Err("请填写 API Key".into()); }
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute("INSERT INTO assignment_import_providers(id,name,kind,base_url,model) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,base_url=excluded.base_url,model=excluded.model", params![payload.id,payload.name.trim(),payload.kind,base_url,payload.model.trim()]).map_err(|e| e.to_string())?;
    Ok(payload.id)
}

#[tauri::command]
pub fn delete_provider(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM assignment_import_providers WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
    conn.execute("UPDATE assignment_import_settings SET value='' WHERE value=?1 AND key IN ('assignment_provider_id','material_provider_id')", [&id]).map_err(|e| e.to_string())?;
    let _ = key_entry(&id).and_then(|e| e.delete_credential().map_err(|e| e.to_string()));
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct RoutingInput { assignment_provider_id:String, material_provider_id:String }
#[tauri::command]
pub fn save_routing(state: State<'_, AppState>, payload: RoutingInput) -> Result<(), String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    for (key,value) in [("assignment_provider_id",payload.assignment_provider_id),("material_provider_id",payload.material_provider_id)] {
        if !value.is_empty() && !conn.query_row("SELECT EXISTS(SELECT 1 FROM assignment_import_providers WHERE id=?1)", [&value], |r| r.get::<_,bool>(0)).map_err(|e| e.to_string())? { return Err("服务商不存在".into()); }
        conn.execute("INSERT INTO assignment_import_settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key,value]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct AiRequest {
    pub text: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiDraft {
    #[serde(default)] pub course_name: String,
    #[serde(default)] pub course_id: String,
    #[serde(default)] pub title: String,
    #[serde(default)] pub description: String,
    #[serde(default)] pub due_at: Option<String>,
    #[serde(default)] pub submission_label: String,
    #[serde(default)] pub submission_url: String,
    #[serde(default)] pub submission_notes: String,
    #[serde(default)] pub evidence: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AiResult {
    pub assignments: Vec<AiDraft>,
}

#[derive(Clone, Debug)]
struct ProviderConfig { id:String, kind:String, base_url:String, model:String }

fn validate_provider(kind: &str, base_url: &str, model: &str) -> Result<String, String> {
    if !matches!(kind, "bailian" | "deepseek" | "gemini" | "openrouter" | "openai" | "anthropic" | "siliconflow" | "custom") {
        return Err("无效的服务商类型".into());
    }
    if model.trim().is_empty() { return Err("请填写模型名称".into()); }
    if kind == "gemini" && !model.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')) {
        return Err("Gemini 模型名称只能包含字母、数字、连字符、下划线和点".into());
    }
    let url = reqwest::Url::parse(base_url.trim()).map_err(|_| "服务地址无效")?;
    let local_http = url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if (!local_http && url.scheme() != "https") || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err("服务地址必须使用 HTTPS，且不能包含凭据、查询参数或片段".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

fn classify(path: &str) -> Result<&'static str, String> {
    if path.starts_with("gdrive:") { return Err("Drive 关联仅保存链接，暂不支持 AI 读取".into()); }
    let ext = Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    match ext.as_str() {
        "pdf" => Ok("pdf"), "docx" => Ok("docx"),
        "png" | "jpg" | "jpeg" | "gif" | "webp" => Ok("image"),
        _ => Err(format!("不支持的导入文件格式：{ext}")),
    }
}

fn image_mime(path: &str) -> &'static str {
    match Path::new(path).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase().as_str() {
        "png" => "image/png", "gif" => "image/gif", "webp" => "image/webp", _ => "image/jpeg"
    }
}

fn check_capability(provider: &ProviderConfig, paths: &[String]) -> Result<bool, String> {
    let kind = provider.kind.as_str();
    let model = provider.model.to_ascii_lowercase();
    let file_model = kind == "bailian" && (model.starts_with("qwen-long") || model == "qwen-doc-turbo");
    let bailian_multimodal = kind == "bailian" && model.starts_with("qwen3.8-");
    let inline_pdf = bailian_multimodal || matches!(kind, "gemini" | "openrouter" | "openai" | "anthropic");
    let inline_image = inline_pdf || kind == "siliconflow" || (kind == "bailian" && model.contains("vl"))
        || (kind == "deepseek" && matches!(model.as_str(), "deepseek-flash" | "deepseek-v4-flash" | "deepseek-v4-flash-vision-exp"));
    if file_model && model == "qwen-doc-turbo" && paths.len() > 1 {
        return Err("qwen-doc-turbo 一次只支持一个文件，请分批导入或切换 qwen-long".into());
    }
    for path in paths {
        match classify(path)? {
            "pdf" if !file_model && !inline_pdf => return Err("所选模型不支持直接传入 PDF，请切换到支持 PDF 的服务商和模型".into()),
            "docx" if !file_model => return Err("DOCX 需要百炼 qwen-long 或 qwen-doc-turbo".into()),
            "image" if !file_model && !inline_image => return Err("所选模型不支持图片，请切换到支持图像输入的模型".into()),
            "image" if kind == "siliconflow" && image_mime(path) == "image/gif" => return Err("硅基流动图片导入支持 PNG、JPEG 和 WebP，请转换 GIF 后重试".into()),
            _ => {}
        }
    }
    Ok(file_model)
}

fn extract_json(content: &str) -> Result<AiResult, String> {
    let mut text = content.trim().trim_start_matches('\u{feff}').trim_start();
    // Some compatible endpoints put reasoning in content rather than a separate field.
    while let Some(reasoning) = text.strip_prefix("<think>") {
        let (_, answer) = reasoning.split_once("</think>").ok_or("模型只返回了思考内容，未返回完整的作业数据，请重试")?;
        text = answer.trim_start();
    }
    let start = text.find(['{', '[']).ok_or("模型未返回可解析的作业 JSON，请重试")?;
    // Deserialize one complete value: fences/prose after it are harmless, but never
    // fall back to an inner object when an outer array/object is truncated.
    let mut stream = serde_json::Deserializer::from_str(&text[start..]).into_iter::<Value>();
    let value = stream.next().ok_or("模型未返回作业数据")?.map_err(|error| {
        if error.is_eof() {
            "模型返回的作业 JSON 不完整，请减少本次内容或分批识别".to_string()
        } else {
            format!("模型返回的 JSON 语法无效（第 {} 行，第 {} 列），请重试", error.line(), error.column())
        }
    })?;
    let trailing = text[start + stream.byte_offset()..].trim_start();
    if trailing.starts_with(['{', '[']) {
        return Err("模型返回了多个 JSON 结果，请重试".into());
    }
    let drafts = match &value {
        Value::Array(items) => items.clone(),
        Value::Object(object) => match object.get("assignments") {
            Some(Value::Array(items)) => items.clone(),
            Some(_) => return Err("模型返回的 assignments 必须是作业数组，请重试".into()),
            None if object.contains_key("title") => vec![value.clone()],
            None => return Err("模型返回的 JSON 缺少 assignments 作业数组，请重试".into()),
        },
        _ => return Err("模型未返回作业对象或数组，请重试".into()),
    };
    let mut result = AiResult { assignments: Vec::with_capacity(drafts.len()) };
    for (index, mut draft) in drafts.into_iter().enumerate() {
        let object = draft.as_object_mut().ok_or_else(|| format!("模型返回的第 {} 项作业必须是对象，请重试", index + 1))?;
        for field in ["course_name", "course_id", "title", "description", "submission_label", "submission_url", "submission_notes", "evidence"] {
            match object.get(field) {
                None | Some(Value::Null) => { object.insert(field.into(), Value::String(String::new())); }
                Some(Value::String(_)) => {}
                Some(_) => return Err(format!("模型返回的第 {} 项作业字段 {field} 必须是字符串，请重试", index + 1)),
            }
        }
        if !matches!(object.get("due_at"), None | Some(Value::Null | Value::String(_))) {
            return Err(format!("模型返回的第 {} 项作业字段 due_at 必须是时间字符串或 null，请重试", index + 1));
        }
        result.assignments.push(serde_json::from_value(draft).map_err(|_| "模型返回的作业字段类型无效，请重试")?);
    }
    result.assignments.retain(|a| !a.title.trim().is_empty());
    if result.assignments.is_empty() { return Err("未识别出独立作业，请检查输入内容".into()); }
    for item in &mut result.assignments {
        if let Some(due) = &item.due_at {
            if chrono::NaiveDateTime::parse_from_str(due, "%Y-%m-%dT%H:%M:%S").is_err() {
                item.due_at = None;
            }
        }
    }
    Ok(result)
}

fn response_content(value: &Value) -> Result<String, String> {
    if value.get("error").is_some_and(|error| !error.is_null()) {
        return Err("服务商未完成本次识别，请检查模型和配额".into());
    }
    match value.pointer("/choices/0/finish_reason").and_then(Value::as_str) {
        Some("length") => return Err("模型输出达到长度上限，作业数据可能不完整，请减少本次内容或分批识别".into()),
        Some("content_filter") => return Err("服务商拦截了本次识别内容，请检查输入或切换模型".into()),
        Some("error") => return Err("服务商未完成本次识别，请检查模型和配额".into()),
        _ => {}
    }
    if value.pointer("/choices/0/message/refusal").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
        return Err("模型拒绝了本次识别，请检查输入或切换模型".into());
    }
    let content = value.pointer("/choices/0/message/content");
    let text = match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts.iter()
            .filter(|p| p.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<String>(),
        _ => String::new(),
    };
    if text.trim().is_empty() { return Err("服务商没有返回文字内容，请重试或切换模型".into()); }
    Ok(text)
}

fn prompt_file(directory: &Path, name: &str) -> Result<String, String> {
    let path = directory.join(name);
    let metadata = fs::metadata(&path).map_err(|e| format!("提示词文件无法读取（{}）：{e}",path.display()))?;
    if metadata.len() > 64 * 1024 { return Err("单个提示词文件不能超过 64 KB".into()); }
    let content = fs::read_to_string(&path).map_err(|e| format!("提示词文件编码或内容无效：{e}"))?;
    if content.trim().is_empty() { return Err(format!("提示词文件不能为空：{}",path.display())); }
    Ok(content)
}

fn import_prompts(directory: &Path, courses: &str, content: &str) -> Result<(String,String), String> {
    let system = prompt_file(directory,"assignment_system.txt")?;
    let template = prompt_file(directory,"assignment_user.txt")?;
    if !template.contains("{content}") { return Err("assignment_user.txt 必须包含 {content} 占位符".into()); }
    let user = template.replace("{date}",&chrono::Local::now().format("%Y-%m-%d").to_string())
        .replace("{courses}",courses).replace("{content}",content);
    Ok((system,user))
}

#[tauri::command]
pub fn prompt_directory(state: State<'_, AppState>) -> String {
    state_prompt_dir(&state).map(|p| p.to_string_lossy().to_string()).unwrap_or_default()
}

#[tauri::command]
pub fn open_prompt_directory(state: State<'_, AppState>) -> Result<(), String> {
    open::that(state_prompt_dir(&state)?).map_err(|e| format!("无法打开提示词文件夹：{e}"))
}

fn http_error(error: reqwest::Error) -> String {
    let message = if error.is_timeout() {
        "服务商请求超时，请稍后重试"
    } else if error.is_decode() {
        "服务商响应 JSON 无效，请检查 API Base URL"
    } else {
        "无法完成服务商请求，请检查网络和 API Base URL"
    };
    message.into()
}

async fn provider_json(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    if !status.is_success() {
        let hint = match status.as_u16() {
            300..=399 => "请填写服务商的最终 API Base URL",
            401 | 403 => "请检查 API Key、服务地址和模型权限",
            402 | 429 => "请检查账户余额、配额或请求频率",
            404 => "请检查 API Base URL 和模型 ID",
            413 => "请减少本次内容或分批识别",
            500..=599 => "请稍后重试",
            _ => "请检查模型和输入格式",
        };
        return Err(format!("服务商请求失败（HTTP {}），{hint}", status.as_u16()));
    }
    response.json().await.map_err(http_error)
}

fn gemini_request(system: &str, prompt: &str, files: &[(String, String)]) -> Value {
    let mut parts = vec![json!({"text":prompt})];
    for (mime, encoded) in files {
        parts.push(json!({"inline_data":{"mime_type":mime,"data":encoded}}));
    }
    json!({
        "systemInstruction":{"parts":[{"text":system}]},
        "contents":[{"role":"user","parts":parts}],
        "generationConfig":{"responseMimeType":"application/json"}
    })
}

fn gemini_response(value: &Value) -> Result<String, String> {
    match value.pointer("/candidates/0/finishReason").and_then(Value::as_str) {
        Some("MAX_TOKENS") => return Err("Gemini 输出达到长度上限，作业数据可能不完整，请减少本次内容或分批识别".into()),
        Some(reason) if reason != "STOP" => return Err("Gemini 未完成本次识别，请检查输入或切换模型".into()),
        _ => {}
    }
    let parts = value.pointer("/candidates/0/content/parts").and_then(Value::as_array)
        .ok_or("Gemini 未返回识别结果，内容可能被拦截")?;
    let text = parts.iter().filter(|p| p.get("thought").and_then(Value::as_bool) != Some(true))
        .filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<String>();
    if text.trim().is_empty() { return Err("Gemini 没有返回文字内容".into()); }
    Ok(text)
}

async fn do_gemini_import(client: &Client, provider: &ProviderConfig, key: &str, system: &str, prompt: &str, paths: &[String]) -> Result<AiResult, String> {
    let mut files = Vec::new();
    for path in paths {
        if !Path::new(path).is_file() { return Err(format!("导入文件不存在：{path}")); }
        let kind = classify(path)?;
        let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
        if size > 20 * 1024 * 1024 { return Err("单个导入文件不能超过 20 MB".into()); }
        let mime = if kind == "pdf" { "application/pdf" } else { image_mime(path) };
        files.push((mime.to_owned(), STANDARD.encode(fs::read(path).map_err(|e| e.to_string())?)));
    }
    let request = gemini_request(system, prompt, &files);
    let url = format!("{}/models/{}:generateContent", provider.base_url, provider.model);
    let response = client.post(url).header("x-goog-api-key", key).json(&request).send().await.map_err(http_error)?;
    let value = provider_json(response).await?;
    extract_json(&gemini_response(&value)?)
}

fn anthropic_response(value: &Value) -> Result<String, String> {
    match value.get("stop_reason").and_then(Value::as_str) {
        Some("max_tokens" | "model_context_window_exceeded") => return Err("Claude 输出达到长度上限，请分批识别".into()),
        Some("refusal") => return Err("模型拒绝了本次识别，请检查输入或切换模型".into()),
        Some("end_turn") => {}
        _ => return Err("Claude 未完成本次识别，请检查输入或切换模型".into()),
    }
    let text: String = value.get("content").and_then(Value::as_array).into_iter().flatten()
        .filter(|part| part["type"] == "text").filter_map(|part| part["text"].as_str()).collect();
    if text.trim().is_empty() { return Err("服务商没有返回文字内容，请重试或切换模型".into()); }
    Ok(text)
}

async fn upload_file(client: &Client, provider: &ProviderConfig, key: &str, path: &str) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    if bytes.len() > 20 * 1024 * 1024 { return Err("文件超过首版 20 MB 上传限制".into()); }
    let name = Path::new(path).file_name().unwrap_or_default().to_string_lossy().to_string();
    let mime = match classify(path)? { "pdf" => "application/pdf", "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document", _ => image_mime(path) };
    let part = multipart::Part::bytes(bytes).file_name(name).mime_str(mime).map_err(|e| e.to_string())?;
    let form = multipart::Form::new().text("purpose", "file-extract").part("file", part);
    let response = client.post(format!("{}/files",provider.base_url)).bearer_auth(key).multipart(form).send().await.map_err(http_error)?;
    let value = provider_json(response).await?;
    value.get("id").and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 512)
        .map(str::to_owned).ok_or_else(|| "文件上传未返回有效 ID".into())
}

async fn do_import(provider: &ProviderConfig, key: &str, system: &str, prompt: &str, paths: &[String]) -> Result<AiResult, String> {
    let timeout = std::time::Duration::from_secs(if paths.iter().any(|p| classify(p).ok() == Some("pdf")) { 360 } else { 120 });
    do_import_with_timeout(provider,key,system,prompt,paths,timeout).await
}

async fn do_import_with_timeout(provider: &ProviderConfig, key: &str, system: &str, prompt: &str, paths: &[String], timeout: std::time::Duration) -> Result<AiResult, String> {
    let provider = &ProviderConfig {
        base_url: validate_provider(&provider.kind, &provider.base_url, &provider.model)?,
        ..provider.clone()
    };
    let file_model = check_capability(provider, paths)?;
    let system = format!("{system}\n\n{OUTPUT_CONTRACT}");
    let client = Client::builder().timeout(timeout).redirect(reqwest::redirect::Policy::none()).build().map_err(http_error)?;
    if provider.kind == "gemini" { return do_gemini_import(&client, provider, key, &system, prompt, paths).await; }
    let anthropic = provider.kind == "anthropic";
    let mut content = vec![json!({"type":"text","text":prompt})];
    let mut uploaded = Vec::new();
    let outcome = async {
        for path in paths {
            let kind = classify(path)?;
            if !Path::new(path).is_file() { return Err(format!("导入文件不存在：{path}")); }
            let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
            if size > 20 * 1024 * 1024 { return Err("单个导入文件不能超过 20 MB".into()); }
            if file_model {
                let file_id = upload_file(&client,provider,key,path).await?;
                uploaded.push(file_id);
            } else {
                let bytes = fs::read(path).map_err(|e| e.to_string())?;
                if anthropic && kind == "image" && bytes.len() > 7_500_000 {
                    return Err("Claude 单张图片不能超过 7.5 MB，请缩小图片后重试".into());
                }
                let encoded = STANDARD.encode(bytes);
                let mime = if kind == "pdf" { "application/pdf" } else { image_mime(path) };
                if anthropic {
                    let block = if kind == "pdf" { "document" } else { "image" };
                    content.push(json!({"type":block,"source":{"type":"base64","media_type":mime,"data":encoded}}));
                } else if kind == "pdf" {
                    let name = Path::new(path).file_name().unwrap_or_default().to_string_lossy().to_string();
                    content.push(json!({"type":"file","file":{"file_data":format!("data:{mime};base64,{encoded}"),"filename":name}}));
                } else {
                    content.push(json!({"type":"image_url","image_url":{"url":format!("data:{mime};base64,{encoded}")}}));
                }
            }
        }
        if anthropic {
            let request = json!({"model":provider.model,"max_tokens":8192,"system":system,"messages":[{"role":"user","content":content}]});
            let response = client.post(format!("{}/messages", provider.base_url))
                .header("x-api-key", key).header("anthropic-version", "2023-06-01")
                .json(&request).send().await.map_err(http_error)?;
            return extract_json(&anthropic_response(&provider_json(response).await?)?);
        }
        let minimal_chat = matches!(provider.kind.as_str(), "openrouter" | "openai" | "siliconflow");
        let user_content = if file_model || (minimal_chat && paths.is_empty()) {
            Value::String(prompt.to_owned())
        } else {
            Value::Array(content)
        };
        let model = provider.model.to_ascii_lowercase();
        let developer_role = provider.kind == "openai" && (
            model.starts_with("gpt-5") || model.starts_with("gpt-6")
                || matches!(model.as_bytes(), [b'o', b'1'..=b'9', ..])
        );
        let instruction_role = if developer_role { "developer" } else { "system" };
        let mut messages = vec![json!({"role":instruction_role,"content":system})];
        for file_id in &uploaded { messages.push(json!({"role":"system","content":format!("fileid://{file_id}")})); }
        messages.push(json!({"role":"user","content":user_content}));
        let mut request = json!({"model":provider.model,"messages":messages});
        if !minimal_chat { request["temperature"] = json!(0.1); }
        if provider.kind == "openai" { request["store"] = json!(false); }
        // Only opt in for documented models; custom/file-only endpoints may reject it.
        if provider.kind == "deepseek" || (provider.kind == "bailian" &&
            ["qwen3.8-max", "qwen3.8-flash", "qwen3.7-max", "qwen3.7-plus", "qwen3.7-flash", "qwen-long"].iter().any(|prefix| model.starts_with(prefix))) {
            request["response_format"] = json!({"type":"json_object"});
        }
        let response = client.post(format!("{}/chat/completions",provider.base_url)).bearer_auth(key).json(&request).send().await.map_err(http_error)?;
        let value = provider_json(response).await?;
        extract_json(&response_content(&value)?)
    }.await;
    for file_id in uploaded {
        if let Ok(mut url) = reqwest::Url::parse(&format!("{}/files/", provider.base_url)) {
            if let Ok(mut segments) = url.path_segments_mut() { segments.pop_if_empty().push(&file_id); }
            let _ = client.delete(url).bearer_auth(key).send().await;
        }
    }
    outcome
}

#[tauri::command]
pub async fn analyze_assignment(state: State<'_, AppState>, payload: AiRequest) -> Result<AiResult, String> {
    if payload.paths.iter().any(|path| path.starts_with("gdrive:")) { return Err("Drive 关联仅保存链接，暂不支持 AI 读取".into()); }
    if payload.text.trim().is_empty() && payload.paths.is_empty() { return Err("请粘贴内容或选择文件".into()); }
    let (provider, courses) = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let selected: String = conn.query_row("SELECT value FROM assignment_import_settings WHERE key='assignment_provider_id'", [], |r| r.get(0)).optional().map_err(|e| e.to_string())?.unwrap_or_default();
        if selected.is_empty() { return Err("请先在设置中为“作业识别”指定 AI 服务商".into()); }
        let provider = conn.query_row("SELECT id,kind,base_url,model FROM assignment_import_providers WHERE id=?1", [&selected], |r| Ok(ProviderConfig{id:r.get(0)?,kind:r.get(1)?,base_url:r.get(2)?,model:r.get(3)?})).map_err(|e| e.to_string())?;
        let courses = crate::db::course_identifiers(&conn)?;
        (provider,courses)
    };
    let key = provider_key(&provider.id)?;
    let course_names = serde_json::to_string(&courses.iter().map(|(_,name,code)| json!({"name":name,"code":code})).collect::<Vec<_>>()).map_err(|e| e.to_string())?;
    let (system,prompt) = import_prompts(&state_prompt_dir(&state)?,&course_names,&payload.text)?;
    let mut result = do_import(&provider,&key,&system,&prompt,&payload.paths).await?;
    resolve_course_ids(&mut result,&courses);
    Ok(result)
}

fn resolve_course_ids(result: &mut AiResult, courses: &[(String,String,String)]) {
    for draft in &mut result.assignments {
        let matches = courses.iter().filter(|(_,name,code)| name.eq_ignore_ascii_case(draft.course_name.trim()) || (!code.is_empty() && code.eq_ignore_ascii_case(draft.course_name.trim()))).collect::<Vec<_>>();
        draft.course_id = if matches.len() == 1 { matches[0].0.clone() } else { String::new() };
    }
}

// The data contract for future textbook-page matching. No model call is made yet.
#[allow(dead_code)]
#[derive(Debug, Serialize, Deserialize)]
pub struct MaterialSuggestion {
    pub assignment_id: String,
    pub file_id: String,
    pub page: Option<String>,
    pub chapter: Option<String>,
    pub problem: Option<String>,
    pub evidence: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;
    #[test]
    fn drive_references_are_rejected_before_file_access() {
        for path in ["gdrive:abcdefghij_123", "gdrive:abcdefghij_123.pdf"] {
            assert!(classify(path).unwrap_err().contains("暂不支持 AI 读取"));
        }
        assert_eq!(classify("/notes/assignment.pdf").unwrap(), "pdf");
    }
    #[test]
    fn parses_multiple_assignments_and_unknown_due() {
        let result = extract_json(r#"{"assignments":[{"title":"A","due_at":"2026-09-25T23:59:00"},{"title":"B","due_at":null}]}"#).unwrap();
        assert_eq!(result.assignments.len(),2);
        assert_eq!(result.assignments[1].due_at,None);
    }
    #[test]
    fn parses_wrapped_json_without_consuming_trailing_prose() {
        let data = r#"{"assignments":[{"title":"题目 {A}","description":"引用：\"[1]\" 和 }","due_at":null}]}"#;
        for content in [data.to_owned(), format!("{data}\n识别完成。"), format!("说明：\n```json\n{data}\n```\n请审核。"), format!("\u{feff}<think>示例 {{\"assignments\":[]}}</think>\n{data}")] {
            let result = extract_json(&content).unwrap();
            assert_eq!(result.assignments.len(),1);
            assert_eq!(result.assignments[0].title,"题目 {A}");
            assert_eq!(result.assignments[0].description,"引用：\"[1]\" 和 }");
        }
    }
    #[test]
    fn normalizes_nullable_and_missing_text_fields() {
        let result = extract_json(r#"{"assignments":[{"title":"A","course_name":null,"course_id":null,"description":null,"submission_label":null,"submission_url":null,"submission_notes":null,"evidence":null},{"title":"B"}]}"#).unwrap();
        assert_eq!(result.assignments.len(),2);
        for draft in result.assignments {
            assert!(draft.course_name.is_empty() && draft.course_id.is_empty());
            assert!(draft.description.is_empty() && draft.submission_label.is_empty());
            assert!(draft.submission_url.is_empty() && draft.submission_notes.is_empty() && draft.evidence.is_empty());
            assert!(draft.due_at.is_none());
        }
    }
    #[test]
    fn accepts_bare_array_and_single_assignment() {
        for data in [r#"[{"title":"A"},{"title":"B"}]"#, r#"```json
[{"title":"A"},{"title":"B"}]
```"#] {
            assert_eq!(extract_json(data).unwrap().assignments.len(),2);
        }
        assert_eq!(extract_json(r#"{"title":"A"}"#).unwrap().assignments[0].title,"A");
    }
    #[test]
    fn rejects_incomplete_outer_json_instead_of_importing_inner_drafts() {
        for data in [r#"{"assignments":[{"title":"A"}]"#, r#"[{"title":"A"},"#, r#"<think>{"assignments":[{"title":"A"}]}"#] {
            assert!(extract_json(data).unwrap_err().contains("完整"));
        }
        assert!(extract_json(r#"{"assignments":[{"title":"A"}]} {"assignments":[{"title":"B"}]}"#).unwrap_err().contains("多个"));
    }
    #[test]
    fn rejects_wrong_types_with_safe_actionable_errors() {
        for (data, expected) in [
            (r#"{"assignments":null}"#, "assignments"),
            (r#"{"assignments":{"title":"A"}}"#, "assignments"),
            (r#"{"unrelated":"PRIVATE_SENTINEL"}"#, "assignments"),
            (r#"{"assignments":[null]}"#, "第 1 项"),
            (r#"{"assignments":[{"title":"A","description":{"secret":"PRIVATE_SENTINEL"}}]}"#, "description"),
            (r#"{"assignments":[{"title":"A","due_at":123}]}"#, "due_at"),
            (r#"{"assignments":[{"title":"PRIVATE_SENTINEL",}]}"#, "语法"),
        ] {
            let error = extract_json(data).unwrap_err();
            assert!(error.contains(expected),"{error}");
            assert!(!error.contains("PRIVATE_SENTINEL"),"{error}");
        }
        assert!(extract_json(r#"{"assignments":[{"title":null},{"title":"  "}]}"#).unwrap_err().contains("未识别"));
    }
    #[test]
    fn compatible_response_handles_text_parts_and_ignores_reasoning() {
        let response = json!({"choices":[{"finish_reason":"stop","message":{
            "reasoning_content":"PRIVATE_SENTINEL",
            "content":[{"type":"text","text":"{\"assignments\":["},{"type":"image_url","image_url":{}},{"type":"text","text":"{\"title\":\"A\"}]}"}]
        }}]});
        assert_eq!(extract_json(&response_content(&response).unwrap()).unwrap().assignments[0].title,"A");
    }
    #[test]
    fn compatible_response_rejects_truncation_refusal_and_empty_content() {
        for (response,expected) in [
            (json!({"choices":[{"finish_reason":"length","message":{"content":"{\"assignments\":[{\"title\":\"A\"}]}"}}]}), "长度上限"),
            (json!({"choices":[{"finish_reason":"content_filter","message":{"content":null}}]}), "拦截"),
            (json!({"choices":[{"message":{"refusal":"PRIVATE_SENTINEL","content":null}}]}), "拒绝"),
            (json!({"choices":[{"message":{"reasoning_content":"PRIVATE_SENTINEL","content":null}}]}), "没有返回文字"),
            (json!({"choices":[{"message":{"content":"  "}}]}), "没有返回文字"),
        ] {
            let error = response_content(&response).unwrap_err();
            assert!(error.contains(expected),"{error}");
            assert!(!error.contains("PRIVATE_SENTINEL"));
        }
    }
    #[test]
    fn gemini_ignores_thought_parts_and_reports_incomplete_output() {
        let response = json!({"candidates":[{"finishReason":"STOP","content":{"parts":[
            {"thought":true,"text":"{\"assignments\":[]}"},
            {"text":"{\"assignments\":["},{"text":"{\"title\":\"A\"}]}"}
        ]}}]});
        assert_eq!(extract_json(&gemini_response(&response).unwrap()).unwrap().assignments[0].title,"A");
        for (reason, expected) in [("MAX_TOKENS","长度上限"),("SAFETY","未完成")] {
            let mut blocked = response.clone();
            blocked["candidates"][0]["finishReason"] = json!(reason);
            assert!(gemini_response(&blocked).unwrap_err().contains(expected));
        }
    }

    fn mock_provider(response: Value, inspect: impl FnOnce(&str, &Value) + Send + 'static) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut bytes = Vec::new();
            let mut buffer = [0u8; 4096];
            let (headers, body_start, body_len) = loop {
                let size = stream.read(&mut buffer).unwrap();
                assert!(size > 0);
                bytes.extend_from_slice(&buffer[..size]);
                if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                    let length = headers.lines().find_map(|line| line.strip_prefix("content-length:")).unwrap().trim().parse::<usize>().unwrap();
                    break (headers, end + 4, length);
                }
            };
            while bytes.len() < body_start + body_len {
                let size = stream.read(&mut buffer).unwrap();
                assert!(size > 0);
                bytes.extend_from_slice(&buffer[..size]);
            }
            inspect(&headers, &serde_json::from_slice(&bytes[body_start..body_start + body_len]).unwrap());
            let body = response.to_string();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        (base_url, handle)
    }

    #[test]
    fn http_requests_preserve_custom_prompts_and_use_supported_json_modes() {
        for (kind, model, json_mode) in [("deepseek","deepseek-flash",true), ("bailian","qwen3.8-max",true), ("bailian","qwen-long",true), ("bailian","qwen-doc-turbo",false), ("bailian","unlisted-model",false), ("custom","qwen3.8-max",false)] {
            let response = json!({"choices":[{"finish_reason":"stop","message":{"content":"```json\n{\"assignments\":[{\"title\":\"A\",\"description\":null}]}\n```"}}]});
            let (base_url, handle) = mock_provider(response, move |_, request| {
                let expected_format = if json_mode { Some(json!({"type":"json_object"})) } else { None };
                assert_eq!(request.get("response_format"), expected_format.as_ref());
                let system = request["messages"][0]["content"].as_str().unwrap();
                assert!(system.starts_with("my custom rules\n\n"));
                assert!(system.contains(OUTPUT_CONTRACT));
            });
            let provider = ProviderConfig{id:"mock".into(),kind:kind.into(),base_url,model:model.into()};
            let result = tauri::async_runtime::block_on(do_import_with_timeout(&provider,"test","my custom rules","sample",&[],Duration::from_secs(5))).unwrap();
            handle.join().unwrap();
            assert_eq!(result.assignments[0].title,"A");
            assert!(result.assignments[0].description.is_empty());
        }
    }

    #[test]
    fn new_provider_presets_and_multimodal_http_requests() {
        let presets: Value = serde_json::from_str(include_str!("provider-presets.json")).unwrap();
        for (kind, preset) in presets.as_object().unwrap() {
            let url = preset["base_url"].as_str().unwrap();
            let model = preset["model"].as_str().unwrap();
            let url = if url.is_empty() { "https://example.invalid/v1" } else { url };
            assert!(validate_provider(kind, url, if model.is_empty() { "model" } else { model }).is_ok(), "{kind}");
        }

        let dir = std::env::temp_dir().join(format!("homeworkbook-provider-test-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("notice.pdf"), [1, 2, 3]).unwrap();
        fs::write(dir.join("notice.png"), [1, 2, 3]).unwrap();
        let paths = ["notice.png", "notice.pdf"].map(|name| dir.join(name).to_string_lossy().into_owned());
        for kind in ["openrouter", "openai", "siliconflow", "anthropic"] {
            let draft = r#"{"assignments":[{"title":"Homework"}]}"#;
            let response = if kind == "anthropic" {
                json!({"stop_reason":"end_turn","content":[{"type":"thinking","thinking":"ignored"},{"type":"text","text":draft}]})
            } else {
                json!({"choices":[{"finish_reason":"stop","message":{"content":draft}}]})
            };
            let attachment_count = if kind == "siliconflow" { 1 } else { 2 };
            let model = presets[kind]["model"].as_str().unwrap().to_owned();
            let expected_model = model.clone();
            let (base_url, handle) = mock_provider(response, move |headers, request| {
                assert_eq!(request["model"], expected_model);
                assert!(request.get("temperature").is_none() && request.get("response_format").is_none());
                if kind == "anthropic" {
                    assert!(headers.starts_with("post /v1/messages "));
                    assert!(headers.contains("x-api-key: synthetic-test") && headers.contains("anthropic-version: 2023-06-01"));
                    assert!(!headers.contains("authorization:"));
                    assert_eq!(request["max_tokens"], 8192);
                    assert!(request["system"].as_str().unwrap().contains(OUTPUT_CONTRACT));
                    assert_eq!(request["messages"][0]["content"][1], json!({"type":"image","source":{"type":"base64","media_type":"image/png","data":"AQID"}}));
                    assert_eq!(request["messages"][0]["content"][2], json!({"type":"document","source":{"type":"base64","media_type":"application/pdf","data":"AQID"}}));
                } else {
                    assert!(headers.starts_with("post /v1/chat/completions "));
                    assert!(headers.contains("authorization: bearer synthetic-test"));
                    assert_eq!(request.get("store"), if kind == "openai" { Some(&Value::Bool(false)) } else { None });
                    assert_eq!(request["messages"][0]["role"], if kind == "openai" { "developer" } else { "system" });
                    let content = request["messages"][1]["content"].as_array().unwrap();
                    assert_eq!(content.len(), 1 + attachment_count);
                    assert_eq!(content[1], json!({"type":"image_url","image_url":{"url":"data:image/png;base64,AQID"}}));
                    if attachment_count == 2 {
                        assert_eq!(content[2], json!({"type":"file","file":{"filename":"notice.pdf","file_data":"data:application/pdf;base64,AQID"}}));
                    }
                }
            });
            let provider = ProviderConfig { id: "mock".into(), kind: kind.into(), base_url, model };
            let result = tauri::async_runtime::block_on(do_import_with_timeout(&provider, "synthetic-test", "system", "sample", &paths[..attachment_count], Duration::from_secs(5))).unwrap();
            handle.join().unwrap();
            assert_eq!(result.assignments[0].title, "Homework");
            assert!(check_capability(&provider, &["notice.docx".into()]).is_err());
            if kind == "siliconflow" {
                assert!(check_capability(&provider, &["notice.pdf".into()]).is_err());
                assert!(check_capability(&provider, &["notice.gif".into()]).is_err());
            }
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn provider_failures_discard_partial_text_and_details() {
        for (reason, expected) in [("max_tokens", "长度上限"), ("model_context_window_exceeded", "长度上限"), ("refusal", "拒绝"), ("pause_turn", "未完成")] {
            let response = json!({"stop_reason":reason,"content":[{"type":"text","text":"private"}]});
            let error = anthropic_response(&response).unwrap_err();
            assert!(error.contains(expected) && !error.contains("private"));
        }
        let response = json!({"choices":[{"finish_reason":"error","message":{"content":"private"}}]});
        assert!(response_content(&response).unwrap_err().contains("未完成"));
        for url in ["http://localhost.example.invalid/v1", "https://user:secret@example.invalid/v1", "https://example.invalid/v1?key=secret", "https://example.invalid/v1#secret"] {
            let error = validate_provider("openrouter", url, "a/b").unwrap_err();
            assert!(!error.contains("secret"));
        }
    }
    #[test]
    fn editable_prompts_require_content_placeholder() {
        let directory = std::env::temp_dir().join(format!("homework-prompts-{}",Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        fs::write(directory.join("assignment_system.txt"),"custom system").unwrap();
        fs::write(directory.join("assignment_user.txt"),"课程 {courses}，内容 {content}").unwrap();
        let (system,user) = import_prompts(&directory,"Calculus","A 和 B").unwrap();
        assert_eq!(system,"custom system");
        assert!(user.contains("A 和 B"));
        fs::write(directory.join("assignment_user.txt"),"missing placeholder").unwrap();
        assert!(import_prompts(&directory,"Calculus","A 和 B").is_err());
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn bundled_prompt_keeps_runtime_data_after_shared_prefix() {
        let dir = std::env::temp_dir().join(format!("homework-prompt-order-{}",Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("assignment_system.txt"),SYSTEM_PROMPT).unwrap();
        fs::write(dir.join("assignment_user.txt"),USER_PROMPT).unwrap();
        let (system,user) = import_prompts(&dir,"[{\"name\":\"Calculus\",\"code\":\"MA117\"}]","作业 A 和作业 B").unwrap();
        assert!(!system.contains("{date}") && !system.contains("{courses}") && !system.contains("{content}"));
        assert!(user.starts_with("请按系统规则"));
        assert!(user.find("\"MA117\"").unwrap() < user.find("本地今天").unwrap());
        assert!(user.find("本地今天").unwrap() < user.find("作业 A 和作业 B").unwrap());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn deepseek_rejects_pdf() {
        let config = ProviderConfig{id:"x".into(),kind:"deepseek".into(),base_url:"https://api.deepseek.com".into(),model:"deepseek-flash".into()};
        assert!(check_capability(&config,&["hw.pdf".into()]).is_err());
        assert!(check_capability(&config,&["board.png".into()]).is_ok());
        assert!(check_capability(&config,&["old.doc".into()]).is_err());
    }
    #[test]
    fn gemini_accepts_pdf_and_images_but_rejects_docx() {
        let config = ProviderConfig{id:"g".into(),kind:"gemini".into(),base_url:"https://generativelanguage.googleapis.com/v1beta".into(),model:"gemini-2.5-flash".into()};
        assert!(check_capability(&config,&["sheet.pdf".into(),"photo.png".into()]).is_ok());
        assert!(check_capability(&config,&["sheet.docx".into()]).is_err());
        let request = gemini_request("rules","homework",&[("application/pdf".into(),"cGRm".into())]);
        assert_eq!(request["systemInstruction"]["parts"][0]["text"],"rules");
        assert_eq!(request["contents"][0]["parts"][1]["inline_data"]["mime_type"],"application/pdf");
        assert_eq!(request["generationConfig"]["responseMimeType"],"application/json");
        assert!(request["generationConfig"].get("temperature").is_none());
        let response = json!({"candidates":[{"content":{"parts":[{"text":"{\"assignments\":[{\"title\":\"A\"}]}"}]}}]});
        assert_eq!(extract_json(&gemini_response(&response).unwrap()).unwrap().assignments[0].title,"A");
    }
    #[test]
    fn migrates_legacy_settings_and_custom_prompt_once() {
        let dir = std::env::temp_dir().join(format!("homeworkbook-module-migration-{}",Uuid::new_v4()));
        fs::create_dir_all(dir.join("prompts")).unwrap();
        fs::write(dir.join("prompts/assignment_system.txt"),"my custom rules").unwrap();
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
          CREATE TABLE providers(id TEXT PRIMARY KEY,name TEXT,kind TEXT,base_url TEXT,model TEXT);
          INSERT INTO providers VALUES('old','Previous','deepseek','https://api.deepseek.com','deepseek-flash');
          INSERT INTO settings VALUES('assignment_provider_id','old');").unwrap();
        initialize(&conn,&dir).unwrap();
        let migrated: String = conn.query_row("SELECT value FROM assignment_import_settings WHERE key='assignment_provider_id'",[],|r|r.get(0)).unwrap();
        assert_eq!(migrated,"old");
        assert_eq!(fs::read_to_string(prompt_dir(&dir).join("assignment_system.txt")).unwrap(),"my custom rules");
        conn.execute("DELETE FROM assignment_import_providers WHERE id='old'",[]).unwrap();
        initialize(&conn,&dir).unwrap();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM assignment_import_providers",[],|r|r.get(0)).unwrap();
        assert_eq!(count,0);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn rejects_invalid_model_output_and_clears_bad_date() {
        assert!(extract_json("not JSON").is_err());
        assert!(extract_json(r#"{"assignments":[]}"#).is_err());
        let parsed = extract_json(r#"{"assignments":[{"title":"题目","due_at":"下周"}]}"#).unwrap();
        assert!(parsed.assignments[0].due_at.is_none());
    }
    #[test]
    fn qwen_doc_only_accepts_one_file() {
        let config = ProviderConfig{id:"x".into(),kind:"bailian".into(),base_url:"https://dashscope.aliyuncs.com/compatible-mode/v1".into(),model:"qwen-doc-turbo".into()};
        assert!(check_capability(&config,&["hw.docx".into()]).is_ok());
        assert!(check_capability(&config,&["one.pdf".into(),"two.pdf".into()]).is_err());
    }
    #[test]
    fn unknown_course_requires_review() {
        let mut parsed = extract_json(r#"{"assignments":[{"course_name":"Calculus","title":"A"},{"course_name":"Imaginary","title":"B"},{"course_name":"MA117","title":"C"}]}"#).unwrap();
        resolve_course_ids(&mut parsed,&[("course-1".into(),"Calculus".into(),"MA117".into())]);
        assert_eq!(parsed.assignments[0].course_id,"course-1");
        assert!(parsed.assignments[1].course_id.is_empty());
        assert_eq!(parsed.assignments[2].course_id,"course-1");
    }
    #[test]
    fn simulated_provider_response_and_timeout() {
        fn server(body: &str, delay: Duration) -> (String,std::thread::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}",listener.local_addr().unwrap());
            let body = body.to_owned();
            let handle = std::thread::spawn(move || {
                let (mut stream,_) = listener.accept().unwrap();
                let mut buffer = [0u8;8192];
                let _ = stream.read(&mut buffer);
                std::thread::sleep(delay);
                let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
                let _ = stream.write_all(response.as_bytes());
            });
            (url,handle)
        }
        let content = r#"{"assignments":[{"title":"Problem Set 1","due_at":null},{"title":"Problem Set 2","due_at":"2026-09-25T17:00:00"}]}"#;
        let response = json!({"choices":[{"message":{"content":content}}]}).to_string();
        let (url,handle) = server(&response,Duration::ZERO);
        let provider = ProviderConfig{id:"mock".into(),kind:"custom".into(),base_url:url,model:"mock-model".into()};
        let result = tauri::async_runtime::block_on(do_import_with_timeout(&provider,"test","system","sample",&[],Duration::from_secs(2))).unwrap();
        handle.join().unwrap();
        assert_eq!(result.assignments[0].title,"Problem Set 1");
        assert!(result.assignments[0].due_at.is_none());
        assert_eq!(result.assignments[1].title,"Problem Set 2");

        let (url,handle) = server(&response,Duration::from_millis(120));
        let slow = ProviderConfig{base_url:url,..provider};
        let error = tauri::async_runtime::block_on(do_import_with_timeout(&slow,"test","system","sample",&[],Duration::from_millis(20))).unwrap_err();
        handle.join().unwrap();
        assert!(error.contains("超时"), "{error}");
    }
    #[test]
    fn gemini_native_http_request_returns_multiple_assignments() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base_url = format!("http://{}/v1beta",listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream,_) = listener.accept().unwrap();
            let mut buffer = [0u8;8192];
            let size = stream.read(&mut buffer).unwrap();
            let request = String::from_utf8_lossy(&buffer[..size]).to_lowercase();
            assert!(request.starts_with("post /v1beta/models/gemini-2.5-flash:generatecontent "));
            assert!(request.contains("x-goog-api-key: sample-key"));
            let content = r#"{"assignments":[{"title":"Homework 1","due_at":null},{"title":"Homework 2","due_at":null}]}"#;
            let body = json!({"candidates":[{"content":{"parts":[{"text":content}]}}]}).to_string();
            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body);
            stream.write_all(response.as_bytes()).unwrap();
        });
        let provider = ProviderConfig{id:"g".into(),kind:"gemini".into(),base_url,model:"gemini-2.5-flash".into()};
        let result = tauri::async_runtime::block_on(do_import_with_timeout(&provider,"sample-key","system","two assignments",&[],Duration::from_secs(2))).unwrap();
        handle.join().unwrap();
        assert_eq!(result.assignments.len(),2);
    }
}
