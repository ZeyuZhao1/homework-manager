# Optional personal cloud synchronization

Implementation contract, 2026-10-28. This describes the target and must not be read as a release claim.

The desktop application remains local-first. Sync is disabled until explicitly configured and enabled. Web clients require connectivity and device authorization. The service is single-owner, using a SQLite-backed Durable Object for atomic ordered mutations, R2 for explicitly confirmed uploads, and a cloud scheduler for cloud-managed recurring assignments.

## Deployment ownership

Each user deploys an independent single-owner service in their own Cloudflare account. The repository distributes code and placeholder templates, not access to the maintainer's infrastructure. Public builds have no production endpoint or authorization; desktop endpoints are configured at runtime and web API requests are same-origin. Public CI must remain local-only. See [self-hosting](../deploy/cloudflare/README.md) for the operational source of truth.

Desktop clients check `capabilities.course_paths` in `GET /api/health`. Older services still receive records and attachment metadata. Course-relative references stay local and are queued for sync when the service advertises support.

## Privacy and behavior

- No private domain, account ID, resource ID, deployment resource name, route, OAuth identity or credential belongs in the repository or a public desktop bundle. Production configuration lives outside the checkout. Public examples contain synthetic values only.
- Semester archive is an optional field on semester entities. The desktop filters that field for older Workers and reconciles the local flag against the shadow when support becomes available. Archived semesters pause recurring generation.
- Attachments synchronize names and association metadata by default. Each content upload requires explicit confirmation. A later local file change never automatically uploads a replacement.
- Local paths, course roots, filesystem signatures, native rename/undo state and module executables stay on their device. Replaying a remote change never renames, moves, deletes or uploads local files.
- Workflow receipts, attachment fingerprints, announcement revision history and local resume checkpoints stay on the desktop. Users can explicitly write or read a separate shared checkpoint on paired devices. Changes to assignment requirements and status use the existing assignment entity.
- The last server-received modification wins per modified field. Server sequence numbers determine order; replaying the same operation ID does not create a later modification. A tombstone cannot be implicitly restored by a stale edit.
- Cloud-managed recurrence is generated only by the server; offline desktop edits are queued and become effective after synchronization. Local-only installations retain their current scheduler.
- Desktop AI credentials stay in system credential storage. Web AI uses separately configured private Worker secrets, never database, backups or repository content.
- An already authorized device approves new desktop/web devices. Third-party identity provides recovery. Provider selection is configured privately.
- Browser-native limitations are explicit: native filesystem operations, native printing and external process modules remain desktop features.

## Wire API

Types live in `src/sync/protocol.ts`. All routes use JSON except attachment bodies. Errors use `{ error: string }` without credentials or raw infrastructure errors. HTTPS is required except loopback development. Browser requests are same-origin with HttpOnly, Secure sessions; desktop uses a device bearer credential in native credential storage.

| Route | Contract |
| --- | --- |
| `GET /api/health` | Public protocol and capabilities returned directly by the Worker |
| `POST /api/bootstrap` | `{ bootstrap_secret, device_name, client_type }`, one-time initial owner setup; returns device and desktop token or browser session |
| `POST /api/pair/start` | `{ device_name, client_type }` -> PairRequest |
| `POST /api/pair/poll` | `{ pair_id, poll_secret }` -> PairResult; authenticated web session established on approval |
| `POST /api/pair/approve` | Authenticated `{ code }`; short-lived, single-use approval |
| `GET /api/devices` | Authenticated `{ devices: SyncDevice[] }` |
| `DELETE /api/devices/:id` | Revoke device session |
| `POST /api/logout` | Revoke current device session |
| `GET /api/snapshot` | Authenticated CloudSnapshot; when the Worker advertises `snapshot_delta`, `?cursor=N` returns a paginated CloudSnapshotDelta if the cursor is within the server history, or a full snapshot if it is ahead |
| `POST /api/sync` | Authenticated SyncRequest -> SyncResponse |
| `GET /api/checkpoints/:assignmentId` | Authenticated, explicitly requested shared checkpoint or null |
| `PUT /api/checkpoints/:assignmentId` | Authenticated `{note,page,link_id}`; returns the saved checkpoint with server timestamp |
| `DELETE /api/checkpoints/:assignmentId` | Authenticated, clears the shared checkpoint |

| `GET /api/sync/watch` | Authenticated WebSocket when the Worker advertises `sync_watch`. Browser upgrades require same-origin Cookie authorization, desktop upgrades use a native Bearer credential |
| `PUT /api/files/:id/content` | Explicit `X-Upload-Confirmed: true`, raw body and content type; immutable R2 version, publish metadata after success |
| `GET /api/files/:id/content` | Authenticated current uploaded content |
| `DELETE /api/files/:id/content` | Remove cloud availability; no local deletion |
| `POST /api/ai/analyze` | Authenticated `{ text, file_ids?: string[], timezone?: string }`; IANA timezone for relative dates (default Asia/Shanghai); use only confirmed cloud uploads and configured private provider secret |
| `GET /api/recovery/providers` | Public enabled flags; authenticated requests also receive bound booleans, never identity/configuration values |
| `GET /api/recovery/:provider/start` | Begin OAuth with state and PKCE; `intent=bind` requires an authorized browser, `intent=login` cannot bind; absent intent preserves legacy behavior |
| `DELETE /api/recovery/:provider` | Authenticated same-origin unlink; existing device sessions remain, pending OAuth states are invalidated |
| `GET /api/recovery/:provider/callback` | Verify state, provider identity and prior binding; authorize recovered device |

Rate-limit unauthenticated pairing/bootstrap/recovery endpoints. Never return session secrets through the public change stream. Bootstrap, pairing and provider callbacks must fail closed if configuration is absent.

## Entity payloads

Payloads mirror database rows except where explicitly narrowed. Each entity has the stable source ID; `id` itself is carried as `entity_id`.

- semester: `name`; course: `semester_id,name,code`.
- Assignment records contain domain fields and `custom_fields`. Desktop clients send `trashed_at` only to servers advertising `assignment_trash`. An explicit null restores an item. Baselines omit null trash timestamps to protect remote deletions.
- file: `name,mime,size,cloud_version` (optional), nullable `course_path`. The latter is a validated `course://<course_id>/<relative_path>` reference; it carries only a course ID and paths inside that course. Absolute local `path` and course roots are never transmitted. Desktop resolves the reference against its own course directory; a device without that directory reports the asset as missing.
- link: `assignment_id,file_id,role,page,chapter,problem,note`.
- common_file: `course_id,file_id,kind,label`, ID `course_id:file_id`. Reuse of this composite ID after a tombstone requires a complete insert and either a request cursor at or beyond the deletion sequence or a deletion in the same atomic batch. Partial patches and stale inserts cannot restore it.
- module_file_link: current fields excluding local paths.
- setting: `{value}`, ID restricted to shared user-facing settings.
- module_state: `{enabled}`, built-in modules only; external installation state stays local.
- provider: `name,kind,base_url,model`, never api_key/has_key. `kind` includes OpenRouter, OpenAI, Anthropic Claude and SiliconFlow through the shared [provider presets](../modules/assignment-import/provider-presets.json). ai_setting: `{value}` for provider selection.
- recurring_series: database row fields including `rule_json,due_rule_json,status`, optional explicit `timezone`.
- recurring_occurrence: `series_id,sequence_no,scheduled_at,due_at,state,assignment_id,overridden`.
- calendar: `semester_id,week1_start_date`, entity ID is semester ID.
- history: path-free business audit fields only; file names are permitted, raw path-bearing details are not.
- import_course_map: `module_id,account_key,remote_course_id,course_id`; import_link: `module_id,account_key,remote_course_id,remote_assignment_id,assignment_id,baseline`; import_ignored: same source identity plus `baseline`. These are business provenance, never authentication cookies or credentials. Opaque deterministic IDs identify the natural source key. Newly imported courses/assignments use versioned deterministic UUIDs; pre-existing UUIDs and links are preserved.

Omitting `course_path` preserves the prior value and defaults to SQL NULL for new files. Explicit null detaches a portable reference without removing a local absolute path. When a path already belongs to another asset, the incoming ID keeps a local cloud placeholder and retains the shared reference in `sync_files`. Device-specific download locations outside course roots must not clear the shared reference.

Desktop upload confirmation binds the device, service origin, file ID, resolved path and file bytes in a local SHA-256 fingerprint. The native layer compares the confirmed fingerprint against the same buffer it sends. The fingerprint and absolute path never enter the HTTP request.

Remote application, cursor advancement and queue acknowledgements must be atomic. Pending unsent local changes must survive pulling newer server records. Parent deletion emits child tombstones. Reconnect and retries must be idempotent. Backup recovery suspends synchronization and re-establishes a baseline instead of replaying a rolled-back device identity/cursor.

An existing desktop begins an explicit baseline session before sending its initial entities. While any baseline is incomplete, cloud recurrence generation is paused, including snapshot and scheduled paths. Only the importing authorized device may import existing occurrence identifiers. Completing all initial pages ends the baseline and hands future generation to the cloud. A lost connection must not let a half-imported series generate duplicate assignments.

An authenticated pull with empty operations and no baseline command reads only the change page. A cursor at the server tip returns an empty page immediately. Web delta reads use the same pagination and include pending baseline metadata even when no entities changed. A browser merges the pages in cursor order, applies tombstones, and falls back to a full snapshot after five delta pages. Older clients continue to request full snapshots.

Sync runs the recurrence planner in the mutation transaction when a new operation affects recurrence inputs or when the last active baseline completes. Scheduled triggers and full snapshot reads also check for due work. The planner selects the required entity types and fetches assignments by ID when a plan references or generates them.

Desktop sync caches a validated health response for five minutes per active connection. Device authentication checks the stored authorization on every request and writes the device's last-seen timestamp at most every five minutes.

The notification stream sends `{ cursor, baseline_changed? }` on connect and after committed entity or baseline changes. Clients use the existing paginated HTTP endpoints to fetch data. The first notice supplies the current cursor so a reconnect can catch up without a server-side notification log. A browser also refreshes baseline metadata after connecting. Replayed operations, empty pulls and rolled-back edits do not announce entity changes. Revoking a device closes its sockets with code `4401`.

The Durable Object accepts sockets through the hibernation API and auto-responds to text `ping` with `pong`. Clients send a heartbeat after 45 seconds without a message, and retry failed connections with delays from 5 seconds to 5 minutes. Desktop clients wait 15 minutes before probing a Worker that lacks the route again. While the stream is healthy, desktop only checks its local outbox on the timer and the visible web page only pulls on change or explicit actions. If the connection or a catch-up read fails, HTTP polling resumes until recovery. Browser tabs close their socket when hidden.

### AI 服务商优先级

首选沿用 `ai_setting/assignment_provider_id`。备用顺序通过 `ai_setting/assignment_fallback_provider_ids` 同步，`value` 为最多四个服务商 ID 的 JSON 字符串数组。服务器未声明 `ai_provider_fallback` 时，桌面延后发送该设置并保留原操作 ID。客户端每次发起识别时提供本次授权的有序服务商 ID，避免在路由变更后发送给未经本次确认的目标。

### 网页 AI 凭据管理

授权设备可读取 `GET /api/ai/credentials` 的布尔配置状态，或通过 `PUT /api/ai/providers/:id/credential` 提交 `{api_key,kind,base_url}` 替换密钥，`DELETE` 清除。服务商必须存在，写入要求同源授权、限流和 8KB 请求限制；响应不含密钥。

新凭据使用 Worker 原生 ML-KEM-768 封装共享密钥，并用 AES-256-GCM 加密 API Key。部署的封装密钥对由 Worker Secret `AI_CREDENTIAL_MLKEM_SEED` 派生。密文与封装结果放在私有 R2，只能用正确的密钥与服务商 ID、类型和规范化 API Base URL 解密。凭据对象独立于 EntityStore、变更流、快照与业务备份。附件内容 API 限定 `content/<file-id>/` 前缀。旧版目标绑定的 AES-GCM 密文仍可用于网页识别，在授权网页可用带条件的单次写入升级。未绑定目标的旧密文和 `AI_PROVIDER_KEYS` 需重新录入。清除写入禁用标记。

桌面个人云模式是设备本机偏好。桌面通过已配对的设备授权读取云端服务商状态和优先级，并提交当前用户明确授权的调用顺序。显式确认的本机附件作为当次请求的临时数据供 Worker 识别，不写入 R2 附件库。桌面云端调用仅使用后量子保护的凭据。传输仍走 HTTPS，Worker 会在向服务商发请求时解密 Key。


## Drive references

File payloads additionally support `drive_id`, `drive_resource_key` (nullable), `drive_unavailable` (0/1). A Drive asset uses `gdrive-<id>`; its source ID is immutable. It has no `cloud_version` or uploaded contents. Desktop reconstructs `gdrive:<id>` and stores metadata in schema 9. Regular files may omit or use null Drive IDs; absolute local paths still never enter wire payloads.

Authenticated Drive API: `GET /api/drive/status`, `POST /api/drive/flows`, `POST /api/drive/flows/:id/poll`, `POST /api/drive/files/resolve`, `POST /api/drive/files/refresh`, `DELETE /api/drive/connection`. The public callback `GET /api/drive/callback` only completes a device-authorized, expiring state/PKCE flow; it cannot log into the application. Poll credentials are hashed and results are bound to the initiating device and consumed once. Grant-specific expiry uses 409, keeping the application's independent device session intact.

Native commands are `drive_request` with an allowlisted action and `register_drive_files`. Explicit requests work while automatic sync is paused; new references are captured by the next baseline on resume. Names/access changes append `metadata_refreshed` history. Disconnection invalidates pending generations and deletes encrypted provider credentials but retains business references.

同步变更页最多 500 条，整个 JSON 响应最多 2 MiB，包含操作确认列表。服务端可先返回操作确认，保留原游标并提示继续拉取。桌面遇到旧服务端回复超限时沿用操作 ID 并减小页数。网页导入按作业分组原子提交作业、关联与历史，同一网页会话内用相同审核内容重试时沿用原批次和记录 ID。

变更页直接使用 SQLite 已保存的 JSON，并按 UTF-8 字节计算分页上限。全量快照同步采集同一版本的原始记录，再分块发送 JSON。事务内仍会确认无实际字段变化的操作，这类操作保持游标，实时订阅也无需接收变更通知。级联删除按实体关系与索引筛选关联行，并为实际移除的关联保留历史记录。

具有 `Content-Length` 的附件上传在校验大小后流式写入私有 R2，长度未知时沿用 20 MiB 有界读取。上传成功后才提交版本与大小。并发替换时，数据库事务返回被替换的实际版本，供 Worker 清理。
