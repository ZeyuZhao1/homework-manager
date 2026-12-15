use crate::db::{id_or_new, AppState};
use crate::modules::ModuleDescriptor;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{multipart, Client};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    future::{poll_fn, Future},
    io::Read,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, LazyLock, Mutex},
    task::Poll,
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::Notify;
use uuid::Uuid;

pub const ID: &str = "builtin.ai.assignment-import";
const MAX_FILE_BYTES: usize = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 20 * 1024 * 1024;
const MAX_FILES: usize = 4;
const MAX_ROUTE_PROVIDERS: usize = 5;
const PRIMARY_ROUTE_KEY: &str = "assignment_provider_id";
const FALLBACK_ROUTE_KEY: &str = "assignment_fallback_provider_ids";
const MAX_TEXT_BYTES: usize = 2 * 1024 * 1024;
const MAX_PROMPT_BYTES: usize = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(10);
const CANCELLED: &str = "已取消本次 AI 识别";
const TIMED_OUT: &str = "服务商请求超时，请稍后重试";
const NO_ASSIGNMENTS: &str = "未识别出独立作业，请检查输入内容";
const CONTENT_BLOCKED: &str = "服务商拦截了本次识别内容，请检查输入或切换模型";
const REFUSAL: &str = "模型拒绝了本次识别，请检查输入或切换模型";

fn store_pasted_image(directory: &Path, data: &[u8]) -> Result<String, String> {
    if data.len() > MAX_FILE_BYTES { return Err("粘贴图片不能超过 20 MB".into()); }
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
    // Keep the bound credential separate from legacy raw keys and older apps.
    keyring::Entry::new("app.homeworkbook.local.ai-provider-v1", id).map_err(credential_error)
}

#[derive(Serialize, Deserialize)]
struct BoundKey {
    kind: String,
    base_url: String,
    key: String,
}

fn credential_key(bytes: &[u8], provider: &ProviderConfig) -> Result<String, String> {
    let target = validate_provider(&provider.kind, &provider.base_url, &provider.model)?;
    let record: BoundKey = serde_json::from_slice(bytes).map_err(|_| "请重新填写此服务商的 API Key")?;
    if record.kind != provider.kind || record.base_url != target || record.key.is_empty() {
        return Err("请为当前服务商类型和地址重新填写 API Key".into());
    }
    Ok(record.key)
}

fn provider_key(provider: &ProviderConfig) -> Result<String, String> {
    let bytes = key_entry(&provider.id)?.get_secret().map_err(credential_error)?;
    credential_key(&bytes, provider)
}

fn credential_error(error: keyring::Error) -> String {
    match error {
        keyring::Error::NoEntry => "请为当前服务商类型和地址填写 API Key".into(),
        _ => "无法访问系统凭据存储；请解锁凭据管理器或钥匙串。Linux 需要运行并解锁 Secret Service（如 GNOME Keyring 或兼容的 KWallet），不会回退到明文保存。".into(),
    }
}

#[cfg(test)]
mod credential_tests {
    use super::*;

    #[test]
    fn a_credential_is_available_only_for_its_canonical_kind_and_endpoint() {
        let key = Uuid::new_v4().to_string();
        let mut provider = ProviderConfig {
            id: "fixture".into(), kind: "deepseek".into(),
            base_url: " https://PROVIDER.invalid:443/v1/// ".into(), model: "deepseek-flash".into(),
        };
        let stored = serde_json::to_vec(&BoundKey {
            kind: provider.kind.clone(), base_url: "https://provider.invalid/v1".into(), key: key.clone(),
        }).unwrap();
        assert_eq!(credential_key(&stored, &provider).unwrap(), key);
        assert!(credential_key(key.as_bytes(), &provider).is_err());
        provider.model = "deepseek-v4-flash".into();
        assert_eq!(credential_key(&stored, &provider).unwrap(), key);
        provider.base_url = "https://provider.invalid/v2".into();
        assert!(credential_key(&stored, &provider).is_err());
        provider.base_url = "https://provider.invalid/v1".into();
        provider.kind = "custom".into();
        assert!(credential_key(&stored, &provider).is_err());
    }

    #[test]
    #[ignore = "requires an unlocked native OS credential store"]
    fn native_credential_roundtrip() {
        let provider = ProviderConfig {
            id: format!("ci-smoke-{}", Uuid::new_v4()), kind: "custom".into(),
            base_url: "https://provider.invalid/v1".into(), model: "fixture".into(),
        };
        let entry = key_entry(&provider.id).unwrap();
        assert!(!entry.get_credential().is::<keyring::mock::MockCredential>(), "native platform must not use the mock credential store");
        // Synthetic test data only; never read or overwrite a user's provider key.
        let key = Uuid::new_v4().to_string();
        let stored = serde_json::to_vec(&BoundKey { kind: provider.kind.clone(), base_url: provider.base_url.clone(), key: key.clone() }).unwrap();
        entry.set_secret(&stored).unwrap();
        let result = provider_key(&provider);
        let cleanup = entry.delete_credential();
        assert_eq!(result.unwrap(), key);
        cleanup.unwrap();
        assert!(matches!(entry.get_secret(), Err(keyring::Error::NoEntry)));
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

#[derive(Debug, Serialize, Deserialize)]
pub struct Provider { id:String, name:String, kind:String, base_url:String, model:String, has_key:bool }
#[derive(Deserialize)]
pub struct ProviderInput { id:String, name:String, kind:String, base_url:String, model:String, api_key:String }
#[derive(Debug, Serialize)]
pub struct ModuleConfig {
    providers: Vec<Provider>,
    assignment_provider_id: String,
    assignment_fallback_provider_ids: Vec<String>,
    material_provider_id: String,
    prompt_directory: String,
}

fn routing_setting(conn: &rusqlite::Connection, key: &str) -> Result<String, String> {
    conn.query_row("SELECT value FROM assignment_import_settings WHERE key=?1", [key], |row| row.get(0))
        .optional().map(|value| value.unwrap_or_default()).map_err(|error| error.to_string())
}

fn fallback_ids(conn: &rusqlite::Connection) -> Result<Vec<String>, String> {
    let raw = routing_setting(conn, FALLBACK_ROUTE_KEY)?;
    let ids: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(ids)
}

fn ordered_route(primary: &str, fallback: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let backup = fallback.into_iter().filter(|id| id != primary && !id.is_empty() && seen.insert(id.clone()))
        .take(MAX_ROUTE_PROVIDERS - 1);
    (!primary.is_empty()).then(|| primary.to_owned()).into_iter().chain(backup).collect()
}

fn write_routing_setting(conn: &rusqlite::Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute("INSERT INTO assignment_import_settings(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key,value])
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn write_fallback(conn: &rusqlite::Connection, fallback: &[String]) -> Result<(), String> {
    let value = serde_json::to_string(fallback).map_err(|error| error.to_string())?;
    write_routing_setting(conn, FALLBACK_ROUTE_KEY, &value)
}

#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<ModuleConfig, String> {
    let mut config = local_config(&state)?;
    // A system keychain prompt can take seconds. Keep the UI and database available.
    tauri::async_runtime::spawn_blocking(move || {
        for provider in &mut config.providers {
            let target = ProviderConfig {
                id: provider.id.clone(),
                kind: provider.kind.clone(),
                base_url: provider.base_url.clone(),
                model: provider.model.clone(),
            };
            provider.has_key = provider_key(&target).is_ok();
        }
        config
    }).await.map_err(|_| "读取本机服务商凭据失败".to_owned())
}

fn local_config(state: &AppState) -> Result<ModuleConfig, String> {
    let conn = state.db.lock().map_err(|e| e.to_string())?;
    let providers = conn.prepare("SELECT id,name,kind,base_url,model FROM assignment_import_providers ORDER BY name").map_err(|e| e.to_string())?
        .query_map([], |r| Ok(Provider {
            id: r.get(0)?, name: r.get(1)?, kind: r.get(2)?, base_url: r.get(3)?, model: r.get(4)?, has_key: false,
        })).map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>,_>>().map_err(|e| e.to_string())?;
    let primary = routing_setting(&conn, PRIMARY_ROUTE_KEY)?;
    let fallback_ids = ordered_route(&primary, fallback_ids(&conn)?).into_iter()
        .filter(|id| id != &primary && providers.iter().any(|provider| &provider.id == id))
        .collect();
    Ok(ModuleConfig {
        providers,
        assignment_provider_id: primary,
        assignment_fallback_provider_ids: fallback_ids,
        material_provider_id: routing_setting(&conn, "material_provider_id")?,
        prompt_directory: state_prompt_dir(state)?.to_string_lossy().to_string()
    })
}

#[tauri::command]
pub fn save_provider(state: State<'_, AppState>, mut payload: ProviderInput) -> Result<String, String> {
    if payload.name.trim().is_empty() || payload.model.trim().is_empty() { return Err("请填写服务商名称和模型".into()); }
    let base_url = validate_provider(&payload.kind, &payload.base_url, payload.model.trim())?;
    payload.id = id_or_new(&payload.id);
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let transaction = conn.transaction().map_err(|e| e.to_string())?;
    transaction.execute("INSERT INTO assignment_import_providers(id,name,kind,base_url,model) VALUES (?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,base_url=excluded.base_url,model=excluded.model", params![payload.id,payload.name.trim(),payload.kind,base_url,payload.model.trim()]).map_err(|e| e.to_string())?;
    let key = payload.api_key.trim();
    if key.is_empty() {
        transaction.commit().map_err(|e| e.to_string())?;
    } else {
        reqwest::header::HeaderValue::from_str(key).map_err(|_| "API Key 不能包含控制字符")?;
        let record = BoundKey { kind:payload.kind, base_url, key:key.to_owned() };
        let value = serde_json::to_vec(&record).map_err(|_| "无法保存 API Key")?;
        let entry = key_entry(&payload.id)?;
        let previous = match entry.get_secret() {
            Ok(value) => Some(value),
            Err(keyring::Error::NoEntry) => None,
            Err(error) => return Err(credential_error(error)),
        };
        entry.set_secret(&value).map_err(credential_error)?;
        if let Err(error) = transaction.commit() {
            let restored = match previous {
                Some(value) => entry.set_secret(&value),
                None => entry.delete_credential(),
            };
            if restored.is_err() { return Err("服务商配置保存失败，无法还原系统凭据，请重新填写 API Key".into()); }
            return Err(error.to_string());
        }
    }
    Ok(payload.id)
}

#[tauri::command]
pub fn delete_provider(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    let transaction = conn.transaction().map_err(|e| e.to_string())?;
    transaction.execute("DELETE FROM assignment_import_providers WHERE id=?1", [&id]).map_err(|e| e.to_string())?;
    let primary = routing_setting(&transaction, PRIMARY_ROUTE_KEY)?;
    let fallback = fallback_ids(&transaction)?;
    if primary == id {
        let mut route = ordered_route(&primary, fallback).into_iter().filter(|candidate| candidate != &id);
        let mut next_primary = String::new();
        for candidate in route.by_ref() {
            if transaction.query_row("SELECT EXISTS(SELECT 1 FROM assignment_import_providers WHERE id=?1)", [&candidate], |row| row.get::<_, bool>(0))
                .map_err(|error| error.to_string())? {
                next_primary = candidate;
                break;
            }
        }
        write_routing_setting(&transaction, PRIMARY_ROUTE_KEY, &next_primary)?;
        write_fallback(&transaction, &route.collect::<Vec<_>>())?;
    } else if fallback.contains(&id) {
        write_fallback(&transaction, &fallback.into_iter().filter(|candidate| candidate != &id).collect::<Vec<_>>())?;
    }
    transaction.execute("UPDATE assignment_import_settings SET value='' WHERE value=?1 AND key='material_provider_id'", [&id]).map_err(|e| e.to_string())?;
    transaction.commit().map_err(|e| e.to_string())?;
    let _ = key_entry(&id).and_then(|e| e.delete_credential().map_err(credential_error));
    if let Ok(legacy) = keyring::Entry::new("app.homeworkbook.local", &id) { let _ = legacy.delete_credential(); }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct RoutingInput {
    assignment_provider_id: String,
    assignment_fallback_provider_ids: Option<Vec<String>>,
    material_provider_id: String,
}

fn save_provider_route(conn: &mut rusqlite::Connection, payload: RoutingInput) -> Result<(), String> {
    let transaction = conn.transaction().map_err(|e| e.to_string())?;
    if let Some(fallback) = &payload.assignment_fallback_provider_ids {
        if fallback.len() >= MAX_ROUTE_PROVIDERS || (!fallback.is_empty() && payload.assignment_provider_id.is_empty()) {
            return Err("请先设置首选服务商；包含首选在内最多可设置 5 个服务商".into());
        }
        let mut seen = HashSet::from([payload.assignment_provider_id.as_str()]);
        if fallback.iter().any(|id| id.is_empty() || !seen.insert(id)) {
            return Err("调用顺序中的服务商必须唯一".into());
        }
    }
    for provider_id in [&payload.assignment_provider_id, &payload.material_provider_id].into_iter()
        .filter(|id| !id.is_empty()).chain(payload.assignment_fallback_provider_ids.iter().flatten()) {
        if !transaction.query_row("SELECT EXISTS(SELECT 1 FROM assignment_import_providers WHERE id=?1)", [provider_id], |row| row.get::<_,bool>(0)).map_err(|e| e.to_string())? {
            return Err("服务商不存在".into());
        }
    }
    write_routing_setting(&transaction, PRIMARY_ROUTE_KEY, &payload.assignment_provider_id)?;
    write_routing_setting(&transaction, "material_provider_id", &payload.material_provider_id)?;
    if let Some(fallback) = payload.assignment_fallback_provider_ids {
        write_fallback(&transaction, &fallback)?;
    }
    transaction.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_routing(state: State<'_, AppState>, payload: RoutingInput) -> Result<(), String> {
    let mut conn = state.db.lock().map_err(|e| e.to_string())?;
    save_provider_route(&mut conn, payload)
}

#[derive(Debug, Deserialize)]
pub struct AiRequest {
    pub text: String,
    pub paths: Vec<String>,
    pub request_id: Option<String>,
    pub provider_ids: Option<Vec<String>>,
}

#[derive(Default)]
struct AnalysisCancellation {
    cancelled: AtomicBool,
    notification: Notify,
}

impl AnalysisCancellation {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        self.notification.notify_one();
    }

    fn check(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Relaxed) { Err(CANCELLED.into()) } else { Ok(()) }
    }

    async fn race<F: Future>(&self, work: F) -> Result<F::Output, String> {
        let mut notification = std::pin::pin!(self.notification.notified());
        let mut work = std::pin::pin!(work);
        poll_fn(|context| {
            if notification.as_mut().poll(context).is_ready() {
                Poll::Ready(Err(CANCELLED.into()))
            } else {
                work.as_mut().poll(context).map(Ok)
            }
        }).await
    }
}

enum AnalysisState {
    Running(Arc<AnalysisCancellation>),
    Cancelled(Instant),
}

const PENDING_CANCEL_TTL: Duration = Duration::from_secs(360);
const MAX_PENDING_CANCELS: usize = 128;
static ANALYSES: LazyLock<Mutex<HashMap<Uuid, AnalysisState>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

struct AnalysisRegistration {
    id: Option<Uuid>,
    cancellation: Arc<AnalysisCancellation>,
}

fn parse_analysis_id(value: &str) -> Result<Uuid, String> {
    Uuid::parse_str(value).map_err(|_| "AI 识别请求 ID 无效".into())
}

fn remove_expired_cancellations(requests: &mut HashMap<Uuid, AnalysisState>) {
    requests.retain(|_, state| !matches!(state, AnalysisState::Cancelled(at) if at.elapsed() >= PENDING_CANCEL_TTL));
}

impl AnalysisRegistration {
    fn start(value: Option<&str>) -> Result<Self, String> {
        let id = value.map(parse_analysis_id).transpose()?;
        let cancellation = Arc::new(AnalysisCancellation::default());
        if let Some(id) = id {
            let mut requests = ANALYSES.lock().map_err(|_| "无法启动 AI 识别")?;
            remove_expired_cancellations(&mut requests);
            match requests.entry(id) {
                std::collections::hash_map::Entry::Vacant(entry) => { entry.insert(AnalysisState::Running(Arc::clone(&cancellation))); }
                std::collections::hash_map::Entry::Occupied(entry) => match entry.get() {
                    AnalysisState::Running(_) => return Err("此 AI 识别请求已在运行".into()),
                    AnalysisState::Cancelled(_) => return Err(CANCELLED.into()),
                },
            }
        }
        Ok(Self { id, cancellation })
    }
}

impl Drop for AnalysisRegistration {
    fn drop(&mut self) {
        if let (Some(id), Ok(mut requests)) = (self.id, ANALYSES.lock()) {
            if matches!(requests.get(&id), Some(AnalysisState::Running(signal)) if Arc::ptr_eq(signal, &self.cancellation)) {
                requests.remove(&id);
            }
        }
    }
}

#[tauri::command]
pub fn cancel_assignment_analysis(request_id: String) -> Result<(), String> {
    let id = parse_analysis_id(&request_id)?;
    let mut requests = ANALYSES.lock().map_err(|_| "无法取消 AI 识别")?;
    remove_expired_cancellations(&mut requests);
    if let Some(state) = requests.get(&id) {
        if let AnalysisState::Running(signal) = state { signal.cancel(); }
        return Ok(());
    }
    // A cancel can reach Tauri before the matching invoke_module command is registered.
    let pending = || requests.iter().filter_map(|(id, state)| match state {
        AnalysisState::Cancelled(at) => Some((*id, *at)),
        _ => None,
    });
    if pending().count() >= MAX_PENDING_CANCELS {
        if let Some((oldest, _)) = pending().min_by_key(|(_, at)| *at) { requests.remove(&oldest); }
    }
    requests.insert(id, AnalysisState::Cancelled(Instant::now()));
    Ok(())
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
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
    if drafts.is_empty() { return Err(NO_ASSIGNMENTS.into()); }
    let mut result = AiResult { assignments: Vec::with_capacity(drafts.len()), provider_id: None };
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
    if result.assignments.is_empty() { return Err("未识别出有标题的作业，请重试".into()); }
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
        Some("content_filter") => return Err(CONTENT_BLOCKED.into()),
        Some("error") => return Err("服务商未完成本次识别，请检查模型和配额".into()),
        _ => {}
    }
    if value.pointer("/choices/0/message/refusal").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
        return Err(REFUSAL.into());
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
    const MAX_BYTES: u64 = 64 * 1024;
    let path = directory.join(name);
    if !path.is_file() { return Err(format!("提示词文件无法读取：{}", path.display())); }
    let file = fs::File::open(&path).map_err(|e| format!("提示词文件无法读取（{}）：{e}",path.display()))?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| format!("提示词文件无法读取：{e}"))?;
    if bytes.len() > MAX_BYTES as usize { return Err("单个提示词文件不能超过 64 KB".into()); }
    let content = String::from_utf8(bytes).map_err(|_| "提示词文件编码无效，请使用 UTF-8")?;
    if content.trim().is_empty() { return Err(format!("提示词文件不能为空：{}",path.display())); }
    Ok(content)
}

fn import_prompts(directory: &Path, courses: &str, content: &str) -> Result<(String,String), String> {
    let system = prompt_file(directory,"assignment_system.txt")?;
    let template = prompt_file(directory,"assignment_user.txt")?;
    if !template.contains("{content}") { return Err("assignment_user.txt 必须包含 {content} 占位符".into()); }
    let today = crate::deadline::wall_now(None)?.chars().take(10).collect::<String>();
    let placeholders = [("{date}", today.as_str()), ("{courses}", courses), ("{content}", content)];
    let mut remainder = template.as_str();
    let mut user = String::new();
    while let Some(start) = remainder.find('{') {
        user.push_str(&remainder[..start]);
        remainder = &remainder[start..];
        if let Some((placeholder, value)) = placeholders.iter().find(|(name, _)| remainder.starts_with(name)) {
            if value.len() > MAX_PROMPT_BYTES.saturating_sub(user.len()) { return Err("渲染后的提示词超过 4 MB，请缩短文字或提示词".into()); }
            user.push_str(value);
            remainder = &remainder[placeholder.len()..];
        } else {
            user.push('{');
            remainder = &remainder[1..];
        }
    }
    if remainder.len() > MAX_PROMPT_BYTES.saturating_sub(user.len()) { return Err("渲染后的提示词超过 4 MB，请缩短文字或提示词".into()); }
    user.push_str(remainder);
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
    let mut response = response;
    let too_large = "服务商响应超过 2 MB，请减少本次内容或分批识别";
    if response.content_length().is_some_and(|length| length > MAX_RESPONSE_BYTES as u64) {
        return Err(too_large.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(http_error)? {
        if chunk.len() > MAX_RESPONSE_BYTES - bytes.len() { return Err(too_large.into()); }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "服务商响应 JSON 无效，请检查 API Base URL".into())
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
    if value.pointer("/promptFeedback/blockReason").and_then(Value::as_str).is_some_and(|reason| reason != "BLOCK_REASON_UNSPECIFIED") {
        return Err(CONTENT_BLOCKED.into());
    }
    match value.pointer("/candidates/0/finishReason").and_then(Value::as_str) {
        Some("SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII" | "IMAGE_SAFETY") => return Err(CONTENT_BLOCKED.into()),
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

async fn do_gemini_import(client: &Client, provider: &ProviderConfig, key: &str, system: &str, prompt: &str, attachments: &[Attachment], cancellation: &AnalysisCancellation) -> Result<AiResult, String> {
    let files = attachments.iter().map(|file| (file.mime.to_owned(), STANDARD.encode(&file.bytes))).collect::<Vec<_>>();
    let request = gemini_request(system, prompt, &files);
    let url = format!("{}/models/{}:generateContent", provider.base_url, provider.model);
    let request = client.post(url).header("x-goog-api-key", key).json(&request);
    cancellation.check()?;
    let response = request.send().await.map_err(http_error)?;
    let value = provider_json(response).await?;
    extract_json(&gemini_response(&value)?)
}

fn anthropic_response(value: &Value) -> Result<String, String> {
    match value.get("stop_reason").and_then(Value::as_str) {
        Some("max_tokens" | "model_context_window_exceeded") => return Err("Claude 输出达到长度上限，请分批识别".into()),
        Some("refusal") => return Err(REFUSAL.into()),
        Some("end_turn") => {}
        _ => return Err("Claude 未完成本次识别，请检查输入或切换模型".into()),
    }
    let text: String = value.get("content").and_then(Value::as_array).into_iter().flatten()
        .filter(|part| part["type"] == "text").filter_map(|part| part["text"].as_str()).collect();
    if text.trim().is_empty() { return Err("服务商没有返回文字内容，请重试或切换模型".into()); }
    Ok(text)
}

struct Attachment {
    name: String,
    kind: &'static str,
    mime: &'static str,
    bytes: Vec<u8>,
}

fn attachment_size(path: &str, metadata: fs::Metadata, remaining: usize, anthropic_image: bool) -> Result<usize, String> {
    if !metadata.is_file() { return Err(format!("导入路径不是文件：{path}")); }
    let size = metadata.len();
    if size > MAX_FILE_BYTES as u64 { return Err("单个导入文件不能超过 20 MB".into()); }
    if anthropic_image && size > 7_500_000 { return Err("Claude 单张图片不能超过 7.5 MB，请缩小图片后重试".into()); }
    if size > remaining as u64 { return Err("本次识别附件合计不能超过 20 MB，请分批识别".into()); }
    Ok(size as usize)
}

fn read_attachments(paths: &[String], anthropic: bool, cancellation: &AnalysisCancellation) -> Result<Vec<Attachment>, String> {
    let mut remaining = MAX_TOTAL_BYTES;
    // Validate every attachment before allocating or sending content.
    for path in paths {
        cancellation.check()?;
        let kind = classify(path)?;
        let metadata = fs::metadata(path).map_err(|err| format!("无法读取导入文件 {path}：{err}"))?;
        remaining -= attachment_size(path, metadata, remaining, anthropic && kind == "image")?;
    }
    let mut attachments = Vec::with_capacity(paths.len());
    let mut remaining = MAX_TOTAL_BYTES;
    for path in paths {
        cancellation.check()?;
        let kind = classify(path)?;
        let file = fs::File::open(path).map_err(|err| format!("无法打开导入文件 {path}：{err}"))?;
        let metadata = file.metadata().map_err(|err| format!("无法读取导入文件 {path}：{err}"))?;
        let expected = attachment_size(path, metadata, remaining, anthropic && kind == "image")?;
        let per_file_limit = if anthropic && kind == "image" { 7_500_000 } else { MAX_FILE_BYTES };
        let limit = remaining.min(per_file_limit);
        let mut bytes = Vec::with_capacity(expected);
        file.take(limit as u64 + 1).read_to_end(&mut bytes).map_err(|err| format!("无法读取导入文件 {path}：{err}"))?;
        if bytes.len() > limit { return Err("导入文件大小已变更并超过限制，请检查附件后重试".into()); }
        remaining -= bytes.len();
        let mime = match kind { "pdf" => "application/pdf", "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document", _ => image_mime(path) };
        let name = Path::new(path).file_name().unwrap_or_default().to_string_lossy().into_owned();
        attachments.push(Attachment { name, kind, mime, bytes });
    }
    Ok(attachments)
}

async fn upload_file(client: &Client, provider: &ProviderConfig, key: &str, file: &Attachment) -> Result<String, String> {
    let part = multipart::Part::bytes(file.bytes.clone()).file_name(file.name.clone()).mime_str(file.mime).map_err(|e| e.to_string())?;
    let form = multipart::Form::new().text("purpose", "file-extract").part("file", part);
    let response = client.post(format!("{}/files",provider.base_url)).bearer_auth(key).multipart(form).send().await.map_err(http_error)?;
    let value = provider_json(response).await?;
    value.get("id").and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 512 && !matches!(*id, "." | ".."))
        .map(str::to_owned).ok_or_else(|| "文件上传未返回有效 ID".into())
}

#[cfg(test)]
async fn do_import_with_timeout(provider: &ProviderConfig, key: &str, system: &str, prompt: &str, paths: &[String], timeout: Duration) -> Result<AiResult, String> {
    do_import(provider, key, system, prompt, paths, timeout, Arc::new(AnalysisCancellation::default())).await
}

#[cfg(test)]
async fn do_import(provider: &ProviderConfig, key: &str, system: &str, prompt: &str, paths: &[String], timeout: Duration, cancellation: Arc<AnalysisCancellation>) -> Result<AiResult, String> {
    cancellation.check()?;
    if paths.len() > MAX_FILES { return Err("每次识别最多 4 个附件，请分批识别".into()); }
    let provider = &ProviderConfig {
        base_url: validate_provider(&provider.kind, &provider.base_url, &provider.model)?,
        ..provider.clone()
    };
    let file_model = check_capability(provider, paths)?;
    let attachments = read_attachments(paths, provider.kind == "anthropic", &cancellation)?;
    perform_import(provider, key, system, prompt, &attachments, file_model, timeout, CLEANUP_TIMEOUT, &cancellation).await
}

async fn perform_import(provider: &ProviderConfig, key: &str, system: &str, prompt: &str, attachments: &[Attachment], file_model: bool, timeout: Duration, cleanup_timeout: Duration, cancellation: &AnalysisCancellation) -> Result<AiResult, String> {
    cancellation.check()?;
    let system = format!("{system}\n\n{OUTPUT_CONTRACT}");
    let client = Client::builder().redirect(reqwest::redirect::Policy::none()).build().map_err(http_error)?;
    let anthropic = provider.kind == "anthropic";
    let mut uploaded = Vec::new();
    let work = async {
        let mut content = vec![json!({"type":"text","text":prompt})];
        if provider.kind == "gemini" { return do_gemini_import(&client, provider, key, &system, prompt, attachments, cancellation).await; }
        for file in attachments {
            cancellation.check()?;
            if file_model {
                let file_id = upload_file(&client,provider,key,file).await?;
                uploaded.push(file_id);
            } else {
                let encoded = STANDARD.encode(&file.bytes);
                let mime = file.mime;
                if anthropic {
                    let block = if file.kind == "pdf" { "document" } else { "image" };
                    content.push(json!({"type":block,"source":{"type":"base64","media_type":mime,"data":encoded}}));
                } else if file.kind == "pdf" {
                    content.push(json!({"type":"file","file":{"file_data":format!("data:{mime};base64,{encoded}"),"filename":file.name}}));
                } else {
                    content.push(json!({"type":"image_url","image_url":{"url":format!("data:{mime};base64,{encoded}")}}));
                }
            }
        }
        cancellation.check()?;
        if anthropic {
            let request = json!({"model":provider.model,"max_tokens":8192,"system":system,"messages":[{"role":"user","content":content}]});
            let request = client.post(format!("{}/messages", provider.base_url))
                .header("x-api-key", key).header("anthropic-version", "2023-06-01")
                .json(&request);
            cancellation.check()?;
            let response = request.send().await.map_err(http_error)?;
            return extract_json(&anthropic_response(&provider_json(response).await?)?);
        }
        let minimal_chat = matches!(provider.kind.as_str(), "openrouter" | "openai" | "siliconflow");
        let user_content = if file_model || (minimal_chat && attachments.is_empty()) {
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
        let request = client.post(format!("{}/chat/completions",provider.base_url)).bearer_auth(key).json(&request);
        cancellation.check()?;
        let response = request.send().await.map_err(http_error)?;
        let value = provider_json(response).await?;
        extract_json(&response_content(&value)?)
    };
    let outcome = match cancellation.race(tokio::time::timeout(timeout, work)).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(TIMED_OUT.into()),
        Err(error) => Err(error),
    };
    cleanup_uploads(&client, provider, key, uploaded, cleanup_timeout).await;
    cancellation.check()?;
    outcome
}

async fn cleanup_uploads(client: &Client, provider: &ProviderConfig, key: &str, uploaded: Vec<String>, timeout: Duration) {
    let mut requests = tokio::task::JoinSet::new();
    for file_id in uploaded {
        if let Ok(mut url) = reqwest::Url::parse(&format!("{}/files/", provider.base_url)) {
            if let Ok(mut segments) = url.path_segments_mut() { segments.pop_if_empty().push(&file_id); }
            let request = client.delete(url).bearer_auth(key);
            requests.spawn(async move { let _ = request.send().await; });
        }
    }
    let _ = tokio::time::timeout(timeout, async { while requests.join_next().await.is_some() {} }).await;
}

fn authorized_route(primary: &str, fallback: Vec<String>, requested: Option<Vec<String>>) -> Result<Vec<String>, String> {
    if primary.is_empty() { return Ok(Vec::new()); }
    let Some(requested) = requested else {
        return Ok(vec![primary.to_owned()]);
    };
    let configured = ordered_route(primary, fallback);
    let mut remaining = configured.iter();
    if requested.is_empty() || requested.len() > MAX_ROUTE_PROVIDERS
        || requested.iter().any(|entry| !remaining.any(|id| id == entry)) {
        return Err("服务商调用顺序已变化，请重新打开 AI 导入后重试".into());
    }
    Ok(requested)
}

async fn try_route(
    providers: Vec<Option<ProviderConfig>>,
    system: &str,
    prompt: &str,
    paths: &[String],
    attachments: &[Attachment],
    deadline: Instant,
    cancellation: &AnalysisCancellation,
    key_for: impl Fn(&ProviderConfig) -> Result<String, String>,
) -> Result<AiResult, String> {
    let count = providers.len();
    let mut errors = Vec::with_capacity(count);
    for (index, provider) in providers.into_iter().enumerate() {
        cancellation.check()?;
        let attempt: Result<AiResult, String> = async {
            let mut provider = provider.ok_or("服务商配置已不存在")?;
            provider.base_url = validate_provider(&provider.kind, &provider.base_url, &provider.model)?;
            let file_model = check_capability(&provider, paths)?;
            if provider.kind == "anthropic" && attachments.iter().any(|file| file.kind == "image" && file.bytes.len() > 7_500_000) {
                return Err("Claude 单张图片不能超过 7.5 MB，请缩小图片后重试".into());
            }
            let key = key_for(&provider)?;
            cancellation.check()?;
            let remaining = deadline.checked_duration_since(Instant::now()).ok_or(TIMED_OUT)?;
            let attempt_budget = remaining / (count - index) as u32;
            let cleanup = if file_model && !attachments.is_empty() { CLEANUP_TIMEOUT.min(attempt_budget / 4) } else { Duration::ZERO };
            let mut result = perform_import(&provider, &key, system, prompt, attachments, file_model, attempt_budget - cleanup, cleanup, cancellation).await?;
            result.provider_id = Some(provider.id);
            Ok(result)
        }.await;
        cancellation.check()?;
        match attempt {
            Ok(result) => return Ok(result),
            Err(error) if matches!(error.as_str(), NO_ASSIGNMENTS | CONTENT_BLOCKED | REFUSAL) => return Err(error),
            Err(error) => errors.push(error),
        }
    }
    if count == 1 { return Err(errors.pop().unwrap_or_else(|| TIMED_OUT.into())); }
    let details = errors.into_iter().enumerate().map(|(index, error)| format!("第 {} 项：{error}", index + 1)).collect::<Vec<_>>().join("\n");
    Err(format!("调用列表中没有服务商完成识别。\n{details}"))
}

#[tauri::command]
pub async fn analyze_assignment(state: State<'_, AppState>, payload: AiRequest) -> Result<AiResult, String> {
    let request = AnalysisRegistration::start(payload.request_id.as_deref())?;
    if payload.paths.len() > MAX_FILES { return Err("每次识别最多 4 个附件，请分批识别".into()); }
    if payload.text.len() > MAX_TEXT_BYTES { return Err("本次输入文字不能超过 2 MB，请分批识别".into()); }
    if payload.text.trim().is_empty() && payload.paths.is_empty() { return Err("请粘贴内容或选择文件".into()); }
    let kinds = payload.paths.iter().map(|path| classify(path)).collect::<Result<Vec<_>, _>>()?;
    let timeout = Duration::from_secs(if kinds.contains(&"pdf") { 360 } else { 120 });
    let deadline = Instant::now() + timeout;
    let (providers, courses) = {
        let conn = state.db.lock().map_err(|e| e.to_string())?;
        let primary = routing_setting(&conn, PRIMARY_ROUTE_KEY)?;
        let route = authorized_route(&primary, fallback_ids(&conn)?, payload.provider_ids)?;
        if route.is_empty() { return Err("请先在设置中为“作业识别”指定 AI 服务商".into()); }
        let mut provider_query = conn.prepare("SELECT id,kind,base_url,model FROM assignment_import_providers WHERE id=?1").map_err(|e| e.to_string())?;
        let providers = route.into_iter().map(|id| provider_query.query_row([id], |r| Ok(ProviderConfig{id:r.get(0)?,kind:r.get(1)?,base_url:r.get(2)?,model:r.get(3)?})).optional())
            .collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
        (providers, crate::db::course_identifiers(&conn)?)
    };
    request.cancellation.check()?;
    let course_names = serde_json::to_string(&courses.iter().map(|(_,name,code)| json!({"name":name,"code":code})).collect::<Vec<_>>()).map_err(|e| e.to_string())?;
    let (system,prompt) = import_prompts(&state_prompt_dir(&state)?,&course_names,&payload.text)?;
    let pending = deadline.checked_duration_since(Instant::now()).ok_or(TIMED_OUT)?;
    let read_paths = payload.paths.clone();
    let worker_cancellation = Arc::clone(&request.cancellation);
    let reader = tauri::async_runtime::spawn_blocking(move || read_attachments(&read_paths, false, &worker_cancellation));
    let attachments = match request.cancellation.race(tokio::time::timeout(pending, reader)).await? {
        Ok(Ok(result)) => result?,
        Ok(Err(_)) => return Err("无法读取导入文件".into()),
        Err(_) => {
            request.cancellation.cancel();
            return Err("读取导入文件超时，请检查文件后重试".into());
        }
    };
    let mut result = try_route(providers, &system, &prompt, &payload.paths, &attachments, deadline, &request.cancellation, provider_key).await?;
    resolve_course_ids(&mut result,&courses);
    Ok(result)
}

#[derive(Serialize, Deserialize)]
struct CloudAiProvider {
    #[serde(flatten)]
    provider: Provider,
    #[serde(default)]
    needs_credential_upgrade: bool,
}

#[derive(Serialize, Deserialize)]
pub struct CloudAiConfig {
    providers: Vec<CloudAiProvider>,
    assignment_provider_id: String,
    assignment_fallback_provider_ids: Vec<String>,
    material_provider_id: String,
    prompt_directory: String,
    supports_provider_fallback: bool,
    #[serde(skip_deserializing)]
    cloud_settings_url: String,
}

#[derive(Deserialize)]
pub struct CloudAiRequest {
    text: String,
    paths: Vec<String>,
    request_id: Option<String>,
    provider_ids: Vec<String>,
    timezone: Option<String>,
    #[serde(default)]
    confirm_upload: bool,
}

impl CloudAiRequest {
    fn validate(&self) -> Result<Duration, String> {
        if !self.paths.is_empty() && !self.confirm_upload {
            return Err("请先确认将本次附件发送至个人云".into());
        }
        if self.paths.len() > MAX_FILES {
            return Err("每次识别最多 4 个附件，请分批识别".into());
        }
        if self.text.len() > MAX_TEXT_BYTES {
            return Err("本次输入文字不能超过 2 MiB，请分批识别".into());
        }
        if self.text.trim().is_empty() && self.paths.is_empty() {
            return Err("请粘贴内容或选择文件".into());
        }
        if self.provider_ids.is_empty()
            || self.provider_ids.len() > MAX_ROUTE_PROVIDERS
            || self.provider_ids.iter().collect::<HashSet<_>>().len() != self.provider_ids.len()
            || self.provider_ids.iter().any(|id| {
                id.is_empty()
                    || id.len() > 200
                    || !id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.:@-".contains(&b))
            })
        {
            return Err("请确认本次个人云调用的服务商顺序".into());
        }
        if self.timezone.as_ref().is_some_and(|timezone| {
            timezone.is_empty() || timezone.len() > 100 || timezone.chars().any(char::is_control)
        }) {
            return Err("识别时区无效".into());
        }
        let mut pdf = false;
        for path in &self.paths {
            if !Path::new(path).is_absolute() {
                return Err("只支持本次选中的本机附件".into());
            }
            pdf |= classify(path)? == "pdf";
        }
        Ok(Duration::from_secs(if pdf { 360 } else { 120 }))
    }

    fn input_json(&self) -> Result<String, String> {
        let mut input = json!({ "text": self.text, "provider_ids": self.provider_ids });
        if let Some(timezone) = &self.timezone {
            input["timezone"] = Value::String(timezone.clone());
        }
        let encoded = input.to_string();
        if encoded.len() > MAX_TEXT_BYTES {
            return Err("本次云端识别文字请求超过 2 MiB，请分批识别".into());
        }
        Ok(encoded)
    }
}

fn ensure_cloud_import_enabled(state: &AppState) -> Result<(), String> {
    let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
    if !crate::modules::enabled(&conn, ID)? {
        return Err("AI 作业导入模块已关闭，请先在设置中开启".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn get_cloud_ai_config(state: State<'_, AppState>) -> Result<CloudAiConfig, String> {
    ensure_cloud_import_enabled(&state)?;
    let connection = crate::sync::CloudAiConnection::open(&state).await?;
    let response = connection
        .config_request(&state)?
        .send()
        .await
        .map_err(cloud_transport_error)?;
    let mut config: CloudAiConfig = cloud_response(response).await?;
    connection.ensure_active(&state)?;
    config.cloud_settings_url = connection.origin().into();
    Ok(config)
}

fn cloud_request_body(
    builder: reqwest::RequestBuilder,
    input: String,
    attachments: Vec<Attachment>,
) -> Result<reqwest::RequestBuilder, String> {
    if attachments.is_empty() {
        return Ok(builder
            .header("Content-Type", "application/json")
            .body(input));
    }
    let mut form = multipart::Form::new().text("input", input);
    for file in attachments {
        if file.name.is_empty()
            || file.name.len() > 1024
            || matches!(file.name.as_str(), "." | "..")
            || file.name.bytes().any(|byte| byte.is_ascii_control() || matches!(byte, b'/' | b'\\'))
        {
            return Err("附件名称无效，请重命名后重试".into());
        }
        let part = multipart::Part::bytes(file.bytes)
            .file_name(file.name)
            .mime_str(file.mime)
            .map_err(|_| "附件格式无效")?;
        form = form.part("attachments", part);
    }
    Ok(builder
        .header("X-AI-Upload-Confirmed", "true")
        .multipart(form))
}

#[tauri::command]
pub async fn analyze_assignment_in_cloud(
    state: State<'_, AppState>,
    payload: CloudAiRequest,
) -> Result<AiResult, String> {
    let timeout = payload.validate()?;
    let input = payload.input_json()?;
    let request = AnalysisRegistration::start(payload.request_id.as_deref())?;
    request.cancellation.check()?;
    let cancellation = &request.cancellation;
    let attempt = async {
        ensure_cloud_import_enabled(&state)?;
        let connection = crate::sync::CloudAiConnection::open(&state).await?;
        cancellation.check()?;
        let read_paths = payload.paths;
        let reader_cancellation = Arc::clone(cancellation);
        let attachments = tauri::async_runtime::spawn_blocking(move || {
            read_attachments(&read_paths, false, &reader_cancellation)
        })
        .await
        .map_err(|_| "无法读取导入文件")??;
        cancellation.check()?;
        ensure_cloud_import_enabled(&state)?;
        let builder = connection.analysis_request(&state)?.timeout(timeout);
        let response = cloud_request_body(builder, input, attachments)?
            .send()
            .await
            .map_err(cloud_transport_error)?;
        let mut result: AiResult = cloud_response(response).await?;
        if !result
            .provider_id
            .as_ref()
            .is_some_and(|id| payload.provider_ids.contains(id))
        {
            return Err("个人云返回了未经本次授权的服务商，请刷新配置后重试".into());
        }
        cancellation.check()?;
        connection.ensure_active(&state)?;
        // Use the local current course list to avoid relying on stale cloud IDs.
        let courses = {
            let conn = state.db.lock().map_err(|_| "数据库繁忙")?;
            if !crate::modules::enabled(&conn, ID)? {
                return Err("AI 作业导入模块已关闭，请先在设置中开启".into());
            }
            crate::db::course_identifiers(&conn)?
        };
        resolve_course_ids(&mut result, &courses);
        Ok(result)
    };
    match cancellation
        .race(tokio::time::timeout(timeout, attempt))
        .await?
    {
        Ok(result) => result,
        Err(_) => {
            cancellation.cancel();
            Err("云端识别超时，请稍后重试".into())
        }
    }
}

fn cloud_transport_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "云端识别请求超时，请稍后重试".into()
    } else {
        "无法完成个人云 AI 请求，请检查网络和设备授权".into()
    }
}

async fn cloud_response<T: serde::de::DeserializeOwned>(
    mut response: reqwest::Response,
) -> Result<T, String> {
    let status = response.status();
    if status.is_success() {
        let bytes = cloud_response_bytes(&mut response, MAX_RESPONSE_BYTES).await?;
        return serde_json::from_slice(&bytes).map_err(|_| "个人云 AI 响应格式无效".into());
    }
    let error = cloud_response_bytes(&mut response, 8192)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    Err(cloud_failure(
        status.as_u16(),
        error
            .as_ref()
            .and_then(|value| value.get("error")?.as_str()),
    ))
}

async fn cloud_response_bytes(
    response: &mut reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, String> {
    const TOO_LARGE: &str = "个人云 AI 响应超过大小限制";
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err(TOO_LARGE.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(cloud_transport_error)? {
        if chunk.len() > limit - bytes.len() {
            return Err(TOO_LARGE.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn cloud_failure(status: u16, error: Option<&str>) -> String {
    // Private HTTP data never goes into error output. Keep the fixed, actionable
    // response messages from the repository's Worker.
    if let Some(
        message @ ("已配置的识别服务商有变更，请重新打开导入窗口"
        | "请在 AI 服务商设置中填写网页 API Key；桌面密钥不会上传"
        | "云端识别请求超时，请稍后重试"
        | "AI 作业导入模块已关闭"
        | "未识别出独立作业，请检查输入内容"
        | "服务商拦截了本次识别内容，请检查输入或切换模型"),
    ) = error
    {
        return message.into();
    }
    if error.is_some_and(|text| text.starts_with("调用列表中没有服务商完成识别。")) {
        return "调用列表中没有服务商完成云端识别，请检查云端密钥、模型与配额".into();
    }
    let hint = match status {
        300..=399 => "请检查个人云服务地址",
        401 | 403 => "请检查设备授权或重新配对",
        404 => "请将个人云更新到支持桌面 AI 的版本",
        409 => "请重新打开 AI 作业导入以刷新个人云配置",
        413 => "请减少本次文字或附件",
        429 => "请求过于频繁，请稍后重试",
        400..=499 => "请检查识别内容和附件",
        _ => "请检查个人云的 AI 配置、服务商权限和配额",
    };
    format!("个人云 AI 请求失败（HTTP {status}），{hint}")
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
    fn cloud_request_fixture() -> CloudAiRequest {
        CloudAiRequest {
            text: "确认后的作业公告".into(),
            paths: vec![],
            request_id: None,
            provider_ids: vec!["provider-a".into(), "provider-b".into()],
            timezone: Some("America/New_York".into()),
            confirm_upload: false,
        }
    }

    #[test]
    fn cloud_ai_validates_explicit_upload_and_excludes_native_paths_from_json() {
        let mut payload = cloud_request_fixture();
        assert_eq!(payload.validate().unwrap(), Duration::from_secs(120));
        payload.paths = vec![std::env::temp_dir()
            .join("chosen-assignment.pdf")
            .to_string_lossy()
            .into_owned()];
        assert!(payload.validate().unwrap_err().contains("确认"));
        payload.confirm_upload = true;
        assert_eq!(payload.validate().unwrap(), Duration::from_secs(360));
        let input: Value = serde_json::from_str(&payload.input_json().unwrap()).unwrap();
        assert_eq!(
            input,
            json!({
                "text":"确认后的作业公告", "provider_ids":["provider-a","provider-b"], "timezone":"America/New_York"
            })
        );
        payload.paths = vec!["gdrive:assignment.pdf".into()];
        assert!(payload.validate().is_err());
        payload.paths.clear();
        payload.provider_ids.push("provider-a".into());
        assert!(payload.validate().is_err());
    }

    #[test]
    fn cloud_ai_serialized_json_is_bounded_before_upload() {
        let mut payload = cloud_request_fixture();
        payload.text = "\u{0000}".repeat(MAX_TEXT_BYTES / 2);
        assert!(payload.validate().is_ok());
        assert!(payload.input_json().unwrap_err().contains("2 MiB"));
    }

    #[test]
    fn cloud_ai_sets_confirmation_only_on_multipart_attachment_requests() {
        let client = Client::new();
        let build = || client.post("https://cloud.example.test/api/ai/desktop/analyze");
        let text = cloud_request_body(build(), "{}".into(), vec![])
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(text.headers()["content-type"], "application/json");
        assert!(!text.headers().contains_key("X-AI-Upload-Confirmed"));
        let attachment = Attachment {
            name: "homework.pdf".into(),
            kind: "pdf",
            mime: "application/pdf",
            bytes: vec![1, 2, 3],
        };
        let files = cloud_request_body(build(), "{}".into(), vec![attachment])
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(files.headers()["X-AI-Upload-Confirmed"], "true");
        assert!(files.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("multipart/form-data; boundary="));
    }

    #[test]
    fn cloud_ai_does_not_echo_unsanitized_remote_errors() {
        let unsafe_error = "任意远程错误明细";
        assert!(!cloud_failure(502, Some(unsafe_error)).contains(unsafe_error));
        assert!(cloud_failure(401, None).contains("重新配对"));
        assert!(
            cloud_failure(400, Some("已配置的识别服务商有变更，请重新打开导入窗口"))
                .contains("重新打开导入窗口")
        );
    }

    #[test]
    fn local_import_preflights_attachment_count_and_bytes() {
        let directory = std::env::temp_dir().join(format!("homework-ai-limits-{}", Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let path = |name: &str| directory.join(name).to_string_lossy().into_owned();
        let small = path("small.pdf");
        let big = path("big.pdf");
        fs::File::create(&small).unwrap().set_len(1).unwrap();
        let large_file = fs::File::create(&big).unwrap();
        let cancellation = AnalysisCancellation::default();
        large_file.set_len(MAX_FILE_BYTES as u64 + 1).unwrap();
        assert!(read_attachments(&[big.clone()], false, &cancellation).err().unwrap().contains("单个"));
        large_file.set_len(MAX_FILE_BYTES as u64).unwrap();
        assert!(read_attachments(&[small.clone(), big], false, &cancellation).err().unwrap().contains("合计"));
        let provider = ProviderConfig { id: "fixture".into(), kind: "openai".into(), base_url: "https://provider.invalid".into(), model: "mock".into() };
        let too_many = vec![small; MAX_FILES + 1];
        let error = tauri::async_runtime::block_on(do_import_with_timeout(&provider, &Uuid::new_v4().to_string(), "system", "sample", &too_many, Duration::from_secs(1))).unwrap_err();
        assert!(error.contains("最多 4 个"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn cancellation_can_overtake_registration_and_never_cancels_a_different_request() {
        let early = Uuid::new_v4().to_string();
        cancel_assignment_analysis(early.clone()).unwrap();
        assert_eq!(AnalysisRegistration::start(Some(&early)).err().unwrap(), CANCELLED);
        let first = Uuid::new_v4().to_string();
        let second = Uuid::new_v4().to_string();
        let active = AnalysisRegistration::start(Some(&first)).unwrap();
        let unrelated = AnalysisRegistration::start(Some(&second)).unwrap();
        assert!(AnalysisRegistration::start(Some(&first)).is_err());
        cancel_assignment_analysis(first.clone()).unwrap();
        assert_eq!(active.cancellation.check().unwrap_err(), CANCELLED);
        assert!(unrelated.cancellation.check().is_ok());
        drop(active);
        assert!(!ANALYSES.lock().unwrap().contains_key(&Uuid::parse_str(&first).unwrap()));
    }

    #[test]
    fn cancellation_and_timeout_both_clean_up_known_uploads() {
        use std::io::{BufRead, BufReader};
        use std::net::TcpStream;

        fn next_request(listener: &TcpListener) -> (String, TcpStream) {
            let deadline = Instant::now() + Duration::from_secs(3);
            let (mut stream, _) = loop {
                match listener.accept() {
                    Ok(connection) => break connection,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
                    Err(error) => panic!("mock server did not receive request: {error}"),
                }
            };
            // macOS can inherit nonblocking mode from the listener.
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut first_line = String::new();
            reader.read_line(&mut first_line).unwrap();
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" { break; }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") { length = value.trim().parse().unwrap(); }
            }
            reader.read_exact(&mut vec![0; length]).unwrap();
            (first_line, stream)
        }

        let attachment = std::env::temp_dir().join(format!("homework-ai-cancel-{}.pdf", Uuid::new_v4()));
        fs::write(&attachment, b"example").unwrap();
        for cancel in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let provider = ProviderConfig { id: "fixture".into(), kind: "bailian".into(), base_url: format!("http://{}/v1", listener.local_addr().unwrap()), model: "qwen-long".into() };
            let id = Uuid::new_v4().to_string();
            let request = AnalysisRegistration::start(Some(&id)).unwrap();
            let server = std::thread::spawn(move || {
                let (upload, mut stream) = next_request(&listener);
                assert!(upload.starts_with("POST /v1/files "));
                let body = r#"{"id":"temporary-file"}"#;
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
                drop(stream);
                let (generation, _unfinished) = next_request(&listener);
                assert!(generation.starts_with("POST /v1/chat/completions "));
                if cancel { cancel_assignment_analysis(id).unwrap(); }
                let (cleanup, mut stream) = next_request(&listener);
                assert!(cleanup.starts_with("DELETE /v1/files/temporary-file "));
                write!(stream, "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n").unwrap();
            });
            let timeout = if cancel { Duration::from_secs(2) } else { Duration::from_millis(500) };
            let result = tauri::async_runtime::block_on(do_import(&provider, &Uuid::new_v4().to_string(), "system", "sample", &[attachment.to_string_lossy().into_owned()], timeout, Arc::clone(&request.cancellation)));
            server.join().unwrap();
            assert_eq!(result.unwrap_err(), if cancel { CANCELLED } else { TIMED_OUT });
        }
        fs::remove_file(attachment).unwrap();
    }

    #[test]
    fn desktop_rejects_oversized_streamed_provider_response() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let provider = ProviderConfig { id: "fixture".into(), kind: "custom".into(), base_url: format!("http://{}", listener.local_addr().unwrap()), model: "mock".into() };
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            stream.set_write_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut request = [0; 8192];
            assert_ne!(stream.read(&mut request).unwrap(), 0);
            write!(stream, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n", MAX_RESPONSE_BYTES + 1).unwrap();
            let _ = stream.write_all(&vec![b'x'; MAX_RESPONSE_BYTES + 1]);
            let _ = stream.write_all(b"\r\n0\r\n\r\n");
        });
        let error = tauri::async_runtime::block_on(do_import_with_timeout(&provider, &Uuid::new_v4().to_string(), "system", "sample", &[], Duration::from_secs(3))).unwrap_err();
        server.join().unwrap();
        assert!(error.contains("响应超过 2 MB"), "{error}");
    }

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
        for (reason, expected) in [("MAX_TOKENS","长度上限"),("SAFETY","拦截")] {
            let mut blocked = response.clone();
            blocked["candidates"][0]["finishReason"] = json!(reason);
            assert!(gemini_response(&blocked).unwrap_err().contains(expected));
        }
    }

    fn mock_provider(response: Value, inspect: impl FnOnce(&str, &Value) + Send + 'static) -> (String, std::thread::JoinHandle<()>) {
        mock_provider_http(200, Some(response), inspect)
    }

    fn mock_provider_http(status: u16, response: Option<Value>, inspect: impl FnOnce(&str, &Value) + Send + 'static) -> (String, std::thread::JoinHandle<()>) {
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
            let Some(response) = response else { return; };
            let body = response.to_string();
            write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
        });
        (base_url, handle)
    }

    fn route_provider(id: &str, base_url: String) -> ProviderConfig {
        ProviderConfig { id: id.into(), kind: "custom".into(), base_url, model: "test-model".into() }
    }

    #[test]
    fn fallback_uses_a_separate_provider_and_only_its_bound_credential() {
        let (first, first_server) = mock_provider_http(429, Some(json!({"error": "upstream details"})), |headers, _| {
            assert!(headers.contains("authorization: bearer first-fixture"));
        });
        let (second, second_server) = mock_provider(json!({"choices":[{"finish_reason":"stop","message":{"content":"{\"assignments\":[{\"title\":\"B\"}]}"}}]}), |headers, body| {
            assert!(headers.contains("authorization: bearer second-fixture"));
            assert!(body.to_string().contains("synthetic source"));
        });
        let result = tauri::async_runtime::block_on(try_route(
            vec![Some(route_provider("first", first)), Some(route_provider("second", second))],
            "system", "synthetic source", &[], &[], Instant::now() + Duration::from_secs(6),
            &AnalysisCancellation::default(), |provider| Ok(format!("{}-fixture", provider.id))
        )).unwrap();
        first_server.join().unwrap();
        second_server.join().unwrap();
        assert_eq!(result.provider_id.as_deref(), Some("second"));
        assert_eq!(result.assignments[0].title, "B");
    }

    #[test]
    fn cancellation_and_terminal_responses_do_not_contact_backup() {
        for (reply, expected) in [
            (None, CANCELLED),
            (Some(json!({"choices":[{"finish_reason":"content_filter"}]})), CONTENT_BLOCKED),
            (Some(json!({"choices":[{"finish_reason":"stop","message":{"content":"{\"assignments\":[]}"}}]})), NO_ASSIGNMENTS),
        ] {
            let cancel = reply.is_none();
            let signal = Arc::new(AnalysisCancellation::default());
            let server_signal = Arc::clone(&signal);
            // Cancellation may close the connection as soon as the request is read.
            let (first, server) = mock_provider_http(200, reply, move |_, _| {
                if cancel { server_signal.cancel(); }
            });
            let backup = TcpListener::bind("127.0.0.1:0").unwrap();
            backup.set_nonblocking(true).unwrap();
            let result = tauri::async_runtime::block_on(try_route(
                vec![Some(route_provider("first", first)), Some(route_provider("backup", format!("http://{}/v1", backup.local_addr().unwrap())))],
                "system", "synthetic source", &[], &[], Instant::now() + Duration::from_secs(6),
                &signal, |_| Ok("synthetic-key".into())
            ));
            server.join().unwrap();
            assert_eq!(result.unwrap_err(), expected);
            assert_eq!(backup.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
        }
    }

    #[test]
    fn only_the_disclosed_ordered_subsequence_is_authorized() {
        let backup = vec!["b".to_owned(), "c".to_owned()];
        assert_eq!(authorized_route("a", backup.clone(), None).unwrap(), ["a"]);
        assert!(authorized_route("", backup.clone(), Some(vec!["b".into()])).unwrap().is_empty());
        assert_eq!(authorized_route("a", backup.clone(), Some(vec!["a".into(), "c".into()])).unwrap(), ["a", "c"]);
        for invalid in [vec!["c".into(), "b".into()], vec!["x".into()], vec!["b".into(), "b".into()], Vec::new()] {
            assert!(authorized_route("a", backup.clone(), Some(invalid)).is_err());
        }
    }

    #[test]
    fn route_save_is_atomic_and_legacy_routing_preserves_backups() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE assignment_import_settings(key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE assignment_import_providers(id TEXT PRIMARY KEY);
            INSERT INTO assignment_import_providers VALUES ('primary'), ('backup');").unwrap();
        let make = |backup, material: &str| RoutingInput {
            assignment_provider_id: "primary".into(),
            assignment_fallback_provider_ids: backup,
            material_provider_id: material.into(),
        };
        save_provider_route(&mut conn, make(Some(vec!["backup".into()]), "")).unwrap();
        assert!(save_provider_route(&mut conn, make(Some(Vec::new()), "missing")).is_err());
        assert!(save_provider_route(&mut conn, make(Some(vec!["primary".into()]), "")).is_err());
        assert_eq!(fallback_ids(&conn).unwrap(), ["backup"]);
        save_provider_route(&mut conn, make(None, "backup")).unwrap();
        assert_eq!(fallback_ids(&conn).unwrap(), ["backup"]);
        save_provider_route(&mut conn, make(Some(Vec::new()), "")).unwrap();
        assert!(fallback_ids(&conn).unwrap().is_empty());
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
