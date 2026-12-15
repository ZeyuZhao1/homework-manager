import type { CheckpointInput, SharedCheckpoint } from '../assignmentWorkflow'
import type { CloudSnapshot, CloudSnapshotDelta, EntityData, EntityType, SyncEntity, SyncMutation, SyncOperation, SyncResponse } from './protocol'
import { oversizedSyncTextField, syncLimits } from './protocol'
import type { DriveFileInfo } from '../drive/types'
import { driveFileUrl, validDriveId, validDriveKey } from '../drive/links'
import type { Assignment, CommonFile, Course, FileHistoryEvent, FileLink, LinkBatchInput, LinkInput, ModuleDescriptor, Semester, Settings, Snapshot, TrashedAssignment } from '../types'

let cloud = false
let state: CloudSnapshot = { cursor: 0, entities: [], server_time: '' }
const picked = new Map<string, File>()
const selectedIds = new Map<string, string>()
// Form spreads preserve this symbol, while JSON serialization never transmits it.
// Compare edits with what the user opened, even if background refresh pulled newer fields.
const baseline = Symbol('cloud-form-baseline')
function editable<T extends object>(row: T): T { return Object.assign(row, { [baseline]: { ...row } }) }
export class SessionRequired extends Error {}
class RequestFailed extends Error {
  readonly status: number
  constructor(message: string, status: number) { super(message); this.status = status }
}
const serverErrorLabels = new Map([
  ['Bootstrap unavailable', '无法初始化个人云端，请检查初始化密钥和服务配置'],
  ['Already initialized', '个人云端已初始化，请使用设备配对或已绑定账号登录'],
  ['Invalid device', '请输入有效的设备名称'],
  ['Invalid code', '配对码格式无效'],
  ['Pairing code unavailable', '配对码无效或已过期，请重新申请'],
  ['Invalid pairing', '配对信息无效，请重新申请'],
  ['At least one semester must remain', '至少需要保留一个学期'],
  ['Desktop baseline upload is pending', '桌面端正在上传初始数据，请稍后重试'],
  ['Invalid recurrence configuration', '周期计划设置无效，请检查安排和截止规则'],
  ['Invalid recurrence action', '此周期作业无法执行所选操作，请刷新后重试'],
  ['No uploaded content', '此附件尚未上传内容'],
  ['Assignment not found', '这项作业尚未同步到个人云，或已移入回收站'],
  ['Checkpoint link not found', '找不到附件关联，请先同步作业与附件信息'],
  ['Assignment is not in the trash', '这项作业已不在回收站'],
])
const statusErrorLabels: Record<number, string> = {
  400: '请求内容无效，请检查填写项',
  403: '个人云端拒绝了此操作，请检查设备授权或服务配置',
  404: '个人云端未找到请求的内容',
  409: '个人云端的数据已变化，请刷新后重试',
  413: '请求超出大小限制，请减少内容后重试',
  429: '操作太频繁，请稍后重试',
}
function requestErrorLabel(status: number, error: unknown) {
  const message = typeof error === 'string' ? error : ''
  const translated = serverErrorLabels.get(message)
  if (translated) return translated
  if (/\p{Script=Han}/u.test(message)) return message
  return statusErrorLabels[status] ?? (status >= 500 ? `个人云端暂时无法处理请求（HTTP ${status}），请稍后重试` : `个人云端请求失败（HTTP ${status}）`)
}
async function request<T>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, { method, credentials: 'same-origin', headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), ...(signal ? { signal } : {}) })
  if (response.status === 401) { window.dispatchEvent(new Event('homeworkbook:session-required')); throw new SessionRequired('请先授权此设备') }
  if (!response.ok) { const result = await response.json().catch(() => ({})); throw new RequestFailed(requestErrorLabel(response.status, result?.error), response.status) }
  return response.status === 204 ? undefined as T : response.json()
}
function entities(type: EntityType) { return state.entities.filter(row => row.entity_type === type && row.data !== null).map(row => ({ ...row.data, id: row.entity_id })) as (EntityData & { id: string })[] }
let snapshotRead: Promise<CloudSnapshot> | undefined
let loaded = false
let supportsDelta = false
let supportsSyncWatch = false
let supportsAssignmentTrash = false
let supportsSharedCheckpoint = false
let snapshotGeneration = 0
let requestRevision = 0
let acceptedRevision = 0
const entityKey = (row: SyncEntity) => `${row.entity_type}:${row.entity_id}`

async function readSnapshot(): Promise<CloudSnapshot> {
  const generation = snapshotGeneration
  // Long absences can span many pages. Bound the number of round trips before taking a full snapshot.
  const deltaLimit = 5
  for (let page = 0; page <= deltaLimit; page++) {
    const from = supportsDelta && loaded && page < deltaLimit ? state.cursor : undefined
    const revision = ++requestRevision
    const next = await request<CloudSnapshot | CloudSnapshotDelta>(from === undefined ? '/snapshot' : `/snapshot?cursor=${from}`)
    if (generation !== snapshotGeneration) return state
    const current = next.cursor > state.cursor || (next.cursor === state.cursor && revision > acceptedRevision)
    if ('entities' in next) {
      const reset = from !== undefined && next.cursor < from && state.cursor === from && revision > acceptedRevision
      if (reset) snapshotGeneration++
      if (!loaded || current || reset) {
        state = next
        loaded = true
        acceptedRevision = Math.max(acceptedRevision, revision)
      }
      return state
    }

    let cursor = from
    for (const change of next.changes) {
      if (cursor === undefined || !Number.isSafeInteger(change.seq) || change.seq <= cursor) throw new Error('云端增量顺序无效，请重试')
      cursor = change.seq
    }
    if (cursor !== next.cursor || (next.has_more && cursor === from)) throw new Error('云端增量游标无效，请重试')
    if (current) {
      let rows = state.entities
      if (next.cursor > state.cursor) {
        const indexed = new Map(rows.map(row => [entityKey(row), row]))
        for (const change of next.changes) {
          if (change.seq <= state.cursor) continue
          const key = entityKey(change)
          indexed.delete(key)
          if (change.data !== null) indexed.set(key, change)
        }
        rows = [...indexed.values()]
      }
      state = { cursor: next.cursor, entities: rows, server_time: next.server_time, pending_baselines: next.pending_baselines }
      acceptedRevision = Math.max(acceptedRevision, revision)
    }
    if (!next.has_more) return state
  }
  throw new Error('云端完整快照不可用，请重试')
}

function refresh(fresh = false): Promise<CloudSnapshot> {
  if (snapshotRead && !fresh) return snapshotRead
  const work = readSnapshot()
  snapshotRead = work
  const release = () => { if (snapshotRead === work) snapshotRead = undefined }
  void work.then(release, release)
  return work
}
const syncFieldLabels: Record<string, string> = {
  title: '作业标题', description: '说明', source_name: '来源平台', source_text: '来源原文',
  submission_label: '提交位置', submission_url: '提交链接', submission_notes: '提交备注',
}

function checkSyncFields(data: EntityData | null) {
  const field = oversizedSyncTextField(data)
  if (field) throw new Error(`${syncFieldLabels[field] ?? field}超过同步上限，请缩短后重试（${syncLimits.maxFieldCodeUnits} 个 UTF-16 代码单元）`)
}

const syncBody = (operation: SyncOperation, cursor = state.cursor) => ({ cursor, operations: [operation], limit: 1 })
const sendOperation = (operation: SyncOperation, signal?: AbortSignal) => request<SyncResponse>('/sync', syncBody(operation), 'POST', signal)
async function mutate(changes: SyncMutation[], operationId: string = crypto.randomUUID(), refreshView = true) {
  if (!changes.length) return
  for (const change of changes) checkSyncFields(change.data)
  const operation = { operation_id: operationId, changes }
  let result: SyncResponse
  try { result = await sendOperation(operation) } catch (error) { if (error instanceof TypeError) result = await sendOperation(operation); else throw error }
  if (!result.acknowledged.includes(operationId)) throw new Error('同步服务尚未确认写入')
  if (refreshView) await refresh(true)
}
function patch(type: EntityType, id: string, data: EntityData, original?: EntityData): SyncMutation {
  const old = original || entities(type).find(row => row.id === id)
  return { entity_type: type, entity_id: id, data: Object.fromEntries(Object.entries(data).filter(([key, value]) => key !== 'id' && JSON.stringify(old?.[key]) !== JSON.stringify(value))) }
}
async function save(type: EntityType, input: { id?: string }, data: EntityData) { const id = input.id || crypto.randomUUID(); const original = (input as { [baseline]?: EntityData })[baseline]; await mutate([patch(type, id, data, original)]); return id }
const pendingAssignments = new Map<string, { signature: string; operation: SyncOperation }>()
async function saveAssignment(input: Assignment, refreshView = true) {
  const id = input.id || crypto.randomUUID()
  const data = { ...input }
  const signature = JSON.stringify(data)
  const pending = pendingAssignments.get(id)
  const original = (input as Assignment & { [baseline]?: EntityData })[baseline]
  const operation = pending?.signature === signature ? pending.operation : {
    operation_id: crypto.randomUUID(), changes: [patch('assignment', id, data, original)],
  }
  checkSyncFields(operation.changes[0].data)
  pendingAssignments.set(id, { signature, operation })
  const send = async () => {
    const result = await sendOperation(operation, AbortSignal.timeout(60_000))
    if (!result.acknowledged.includes(operation.operation_id)) throw new Error('同步服务尚未确认写入')
  }
  try { await send() } catch (error) {
    if (!(error instanceof TypeError)) throw error
    await send()
  }
  if (pendingAssignments.get(id)?.operation === operation) pendingAssignments.delete(id)
  // A confirmed write is complete. The caller can retry loading the view.
  if (refreshView) await refresh(true).catch(() => {})
  return id
}
const remove = (type: EntityType, id: string) => mutate([{ entity_type: type, entity_id: id, data: null }])
function history(fileId: string, event: FileHistoryEvent['event_type'], link?: Partial<FileLink>, assignmentTitle?: string): SyncMutation {
  const file = entities('file').find(row => row.id === fileId)
  return { entity_type: 'history', entity_id: crypto.randomUUID(), data: { file_id: fileId, link_id: link?.id || '', assignment_id: link?.assignment_id || '', assignment_title: assignmentTitle ?? entities('assignment').find(row => row.id === link?.assignment_id)?.title ?? '', event_type: event, file_name: String(file?.name || ''), occurred_at: new Date().toISOString() } }
}
function snapshot(): Snapshot {
  const rows = <T,>(type: EntityType) => entities(type) as unknown as T[]
  const assignments = rows<Assignment & { trashed_at?: string | null }>('assignment')
    .filter(row => !row.trashed_at)
    .map(({ trashed_at: _trashedAt, ...row }) => editable({ ...row, custom_fields: row.custom_fields || {} }))
  const active = new Set(assignments.map(row => row.id))
  const settings: Settings = { theme: 'light', naming_template: '{course_code}-{material}-hw-{scope}' }
  for (const row of entities('setting')) if (row.id === 'theme' || row.id === 'naming_template') Object.assign(settings, { [row.id]: row.value })
  return { semesters: rows<Semester>('semester').map(row => editable({ ...row, source_root: '' })), courses: rows<Course>('course').map(row => editable({ ...row, folder_path: '' })), assignments, files: entities('file').map(row => ({ id: row.id, name: String(row.name || '未命名文件'), path: row.drive_id ? `gdrive:${String(row.drive_id)}` : `cloud:${row.id}/${String(row.name || '未命名文件')}`, missing: false, cloud_available: !!row.cloud_version, mime: String(row.mime || 'application/octet-stream'), ...(row.drive_id ? { drive_id: String(row.drive_id), drive_resource_key: typeof row.drive_resource_key === 'string' ? row.drive_resource_key : undefined, drive_unavailable: !!row.drive_unavailable } : {}) })), links: rows<FileLink>('link').filter(link => active.has(link.assignment_id)).map(editable), common_files: rows('common_file'), module_file_links: rows('module_file_link'), renames: [], file_history: entities('history').map(row => ({ ...row, path: String(row.file_name || ''), details: '', file_size: null, modified_at_ms: null })) as unknown as FileHistoryEvent[], settings: editable(settings), recent_values: {} }
}
function existingFile(path: string) {
  const selectedId = selectedIds.get(path)
  return entities('file').find(row => row.id === selectedId || row.id === path || path.startsWith(`cloud:${row.id}/`) || (row.drive_id && path === `gdrive:${row.drive_id}`))
}

async function resolveFile(path: string) {
  const existing = existingFile(path)
  if (existing) return existing.id
  const file = picked.get(path)
  if (!file) throw new Error(path.startsWith('gdrive:') ? '请先通过 Google Drive 选择或解析此文件' : '请重新选择文件；本地路径不能作为云端附件')
  const id = selectedIds.get(path) ?? crypto.randomUUID()
  selectedIds.set(path, id)
  picked.set(id, file)
  // Retrying a lost metadata response keeps the same entity and operation ID.
  await mutate([patch('file', id, { name: file.name, mime: file.type || 'application/octet-stream', size: file.size })], id)
  return id
}

type AssignmentBatch = {
  operations: SyncOperation[]
  ids: string[]
  acknowledged: number
  uncertain: boolean
  running?: Promise<string[]>
}
const pendingAssignmentBatches = new Map<string, AssignmentBatch>()
const assignmentBatchStarts = new Map<string, Promise<AssignmentBatch>>()
const wireBytes = (value: string) => new TextEncoder().encode(value).length

function groupAssignmentChanges(rows: SyncMutation[][]): SyncOperation[] {
  const operations: SyncOperation[] = []
  let operation: SyncOperation = { operation_id: crypto.randomUUID(), changes: [] }
  // Reserve space for the largest possible cursor to keep retried groups within the same budget.
  const overhead = wireBytes(JSON.stringify(syncBody(operation, Number.MAX_SAFE_INTEGER)))
  let bytes = overhead
  for (const changes of rows) {
    const rowBytes = wireBytes(JSON.stringify(changes)) - 2
    if (overhead + rowBytes > syncLimits.maxBodyBytes || changes.length > syncLimits.maxChanges) throw new Error('单条作业及其附件超出同步批次上限，请缩短作业内容或减少附件')
    const separator = operation.changes.length ? 1 : 0
    if (operation.changes.length + changes.length > syncLimits.maxChanges || bytes + rowBytes + separator > syncLimits.maxBodyBytes) {
      operations.push(operation)
      operation = { operation_id: crypto.randomUUID(), changes: [] }
      bytes = overhead
    }
    if (operation.changes.length) bytes++
    operation.changes.push(...changes)
    bytes += rowBytes
  }
  if (operation.changes.length) operations.push(operation)
  return operations
}

async function createAssignmentBatch(inputs: Assignment[], paths: string[], role: LinkInput['role']): Promise<AssignmentBatch> {
  if (!inputs.length) throw new Error('没有可创建的作业')
  if (1 + paths.length * 2 > syncLimits.maxChanges) throw new Error('单条作业的附件过多，请减少附件')
  for (const assignment of inputs) {
    if (!assignment.title.trim() || !assignment.course_id) throw new Error('请为每条作业确认课程和标题')
    checkSyncFields({ ...assignment })
  }
  if (!['prompt', 'reference', 'solution'].includes(role)) throw new Error('无效的文件角色')
  const files: string[] = []
  for (const path of paths) files.push(await resolveFile(path))
  const ids = inputs.map(() => crypto.randomUUID())
  const rows = inputs.map((assignment, i) => {
    const id = ids[i]
    return [
      patch('assignment', id, { ...assignment }),
      ...files.flatMap(fileId => {
        const link = { id: crypto.randomUUID(), assignment_id: id, file_id: fileId, role, page: '', chapter: '', problem: '', note: '' }
        return [patch('link', link.id, link), history(fileId, 'linked', link, assignment.title)]
      }),
    ]
  })
  return { operations: groupAssignmentChanges(rows), ids, acknowledged: 0, uncertain: false }
}

async function submitAssignmentBatch(batch: AssignmentBatch) {
  for (const operation of batch.operations.slice(batch.acknowledged)) {
    const send = () => sendOperation(operation, AbortSignal.timeout(60_000))
    try {
      let result
      try { result = await send() } catch (error) {
        if (!(error instanceof TypeError)) throw error
        batch.uncertain = true
        result = await send()
      }
      if (!result.acknowledged.includes(operation.operation_id)) throw new Error('同步服务尚未确认写入')
    } catch (error) {
      if (!(error instanceof SessionRequired || error instanceof RequestFailed && error.status < 500 && error.status !== 408)) batch.uncertain = true
      throw error
    }
    batch.acknowledged++
    batch.uncertain = false
  }
  await refresh(true)
  return batch.ids
}

async function saveAssignmentsBatch(assignments: Assignment[], paths: string[], role: LinkInput['role']): Promise<string[]> {
  // Use the reviewed payload to locate unfinished work even when the drawer is reopened.
  // Store only its digest as the lookup key, never source text or local paths in browser storage.
  const encoded = new TextEncoder().encode(JSON.stringify([assignments, paths, role]))
  const key = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoded)), byte => byte.toString(16).padStart(2, '0')).join('')
  let batch = pendingAssignmentBatches.get(key)
  if (!batch) {
    let start = assignmentBatchStarts.get(key)
    if (!start) {
      start = createAssignmentBatch(assignments, paths, role)
      assignmentBatchStarts.set(key, start)
    }
    try {
      batch = await start
      pendingAssignmentBatches.set(key, batch)
    } finally { assignmentBatchStarts.delete(key) }
  }
  if (batch.running) return batch.running
  const current = batch
  current.running = submitAssignmentBatch(current).then(ids => {
    pendingAssignmentBatches.delete(key)
    return ids
  }).catch(error => {
    if (!current.acknowledged && !current.uncertain) {
      pendingAssignmentBatches.delete(key)
      throw error
    }
    const progress = `已确认 ${current.acknowledged}/${current.operations.length} 组`
    const reason = error instanceof Error ? error.message : '同步失败'
    throw Object.assign(new Error(`${progress}，请保持审核内容不变后重试。${reason}`), { retrySameBatch: true })
  }).finally(() => { current.running = undefined })
  return current.running
}

async function upload(id: string, file: File, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (entities('file').find(row => row.id === id)?.drive_id) throw new Error('Drive 关联仅保存链接，不能上传文件内容')
  if (file.size > syncLimits.maxFileBytes) throw new Error('文件不能超过 20 MB')
  if (!window.confirm(`上传“${file.name}”的完整内容到个人云端？\n仅本次上传；后续修改不会自动上传。`)) throw new Error('已取消上传；仅保留附件元数据')
  signal?.throwIfAborted()
  const response = await fetch(`/api/files/${encodeURIComponent(id)}/content`, { ...(signal ? { signal } : {}), method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Upload-Confirmed': 'true' }, body: file })
  if (!response.ok) throw new Error('附件上传失败，请检查授权和连接后重试')
  picked.delete(id)
  await refresh(true)
}
async function pickFiles(): Promise<string[]> {
  return new Promise(resolve => {
    const input = document.createElement('input'); input.type = 'file'; input.multiple = true
    input.onchange = () => { const ids = Array.from(input.files || []).map(file => { const id = `selected:${crypto.randomUUID()}/${file.name}`; picked.set(id, file); return id }); resolve(ids); input.remove() }
    input.oncancel = () => { resolve([]); input.remove() }; input.style.display = 'none'; document.body.append(input); input.click()
  })
}
const desktopOnly = async (): Promise<never> => { throw new Error('此功能需要桌面应用') }
export const webSync = {
  get isCloud() { return cloud }, request, entities, mutate, patch, refresh, snapshot, pickFiles,
  get supportsWatch() { return supportsSyncWatch },
  get supportsAssignmentTrash() { return supportsAssignmentTrash },
  get supportsSharedCheckpoint() { return supportsSharedCheckpoint },
  withAssignmentStatus(assignment: Assignment, status: Assignment['status']) { return editable({ ...assignment, status }) },
  get cursor() { return state.cursor },
  pendingBaselines() { return state.pending_baselines || [] },
  async initialize() {
    if (import.meta.env.DEV) return false
    cloud = true
    loaded = false
    const generation = ++snapshotGeneration
    const health = await request<{ capabilities?: { snapshot_delta?: boolean; sync_watch?: boolean; assignment_trash?: boolean; shared_checkpoint?: boolean } }>('/health')
    if (generation === snapshotGeneration) {
      supportsDelta = health.capabilities?.snapshot_delta === true
      supportsSyncWatch = health.capabilities?.sync_watch === true
      supportsAssignmentTrash = health.capabilities?.assignment_trash === true
      supportsSharedCheckpoint = health.capabilities?.shared_checkpoint === true
    }
    await refresh(true)
    return true
  },
  async uploadFile(id: string) { if (entities('file').find(row => row.id === id)?.drive_id) throw new Error('Drive 关联仅保存链接，不能上传文件内容'); let file = picked.get(id); if (!file) { const ids = await pickFiles(); file = ids[0] ? picked.get(ids[0]) : undefined } if (!file) throw new Error('未选择文件，未上传任何内容'); await upload(id, file) },
  aiFileSize(path: string) {
    const size = picked.get(path)?.size ?? existingFile(path)?.size
    return typeof size === 'number' ? size : undefined
  },
  stageFile(file: File) { const id = `selected:${crypto.randomUUID()}/${file.name}`; picked.set(id, file); return id },
  async prepareAiFiles(paths: string[], signal?: AbortSignal) { signal?.throwIfAborted(); const ids: string[] = []; for (const path of paths) { signal?.throwIfAborted(); const id = await resolveFile(path); signal?.throwIfAborted(); if (entities('file').find(row => row.id === id)?.drive_id) throw new Error('Drive 链接暂不支持 AI 读取，请选择本地附件'); if (!entities('file').find(row => row.id === id)?.cloud_version) { const file = picked.get(id); if (!file) throw new Error('请先为附件上传内容'); await upload(id, file, signal) } signal?.throwIfAborted(); ids.push(id) } return ids },
}
export const cloudService = {
  async snapshot() { await refresh(); return snapshot() },
  async readSharedCheckpoint(assignmentId: string): Promise<SharedCheckpoint | null> {
    return (await request<{checkpoint: SharedCheckpoint | null}>(`/checkpoints/${encodeURIComponent(assignmentId)}`)).checkpoint
  },
  async writeSharedCheckpoint(assignmentId: string, input: CheckpointInput): Promise<SharedCheckpoint> {
    const { checkpoint } = await request<{ checkpoint: SharedCheckpoint }>(`/checkpoints/${encodeURIComponent(assignmentId)}`, input, 'PUT')
    return checkpoint
  },
  async deleteSharedCheckpoint(assignmentId: string): Promise<void> {
    await request(`/checkpoints/${encodeURIComponent(assignmentId)}`, undefined, 'DELETE')
  },

  async registerDriveFiles(files: DriveFileInfo[]): Promise<string[]> {
    if (!files.length || files.length > 100) throw new Error('每次请选择 1 至 100 个 Drive 文件')
    const changes: SyncMutation[] = [], ids: string[] = []
    for (const file of files) {
      if (!validDriveId(file.id) || !validDriveKey(file.resource_key) || !file.name.trim() || new TextEncoder().encode(file.name).length > 1024 || /[\u0000-\u001f\u007f-\u009f]/.test(file.name) || !file.mime_type.includes('/') || file.mime_type === 'application/vnd.google-apps.folder') throw new Error('Drive 文件信息无效')
      const id = `gdrive-${file.id}`, previous = entities('file').find(row => row.id === id)
      if (previous && previous.drive_id !== file.id) throw new Error('Drive 文件标识冲突')
      const key = file.resource_key || (typeof previous?.drive_resource_key === 'string' ? previous.drive_resource_key : undefined)
      const data = { name: file.name, mime: file.mime_type, drive_id: file.id, drive_resource_key: key || null, drive_unavailable: file.unavailable ? 1 : 0 }
      changes.push(patch('file', id, data))
      if (previous && (previous.name !== file.name || !!previous.drive_unavailable !== !!file.unavailable)) changes.push({ entity_type: 'history', entity_id: crypto.randomUUID(), data: { file_id: id, link_id: '', assignment_id: '', assignment_title: '', event_type: 'metadata_refreshed', file_name: file.name, occurred_at: new Date().toISOString() } })
      ids.push(id)
    }
    await mutate(changes); return ids
  },
  saveSemester: (input: Semester) => save('semester', input, { name: input.name }),
  setSemesterArchived: (id: string, archived: boolean) => mutate([patch('semester', id, { archived: archived ? 1 : 0 })], undefined, false),
  async deleteSemester(id: string) { if (entities('semester').length <= 1) throw new Error('至少需要保留一个学期'); await remove('semester', id) },
  saveCourse: (input: Course) => save('course', input, { semester_id: input.semester_id, name: input.name, code: input.code }),
  saveAssignment: (input: Assignment) => saveAssignment(input),
  async saveAssignmentForView(input: Assignment) { return { id: await saveAssignment(input, false) } },
  setAssignmentStatus: (id: string, status: Assignment['status']) => mutate([{ entity_type: 'assignment', entity_id: id, data: { status } }], undefined, false),
  deleteAssignment: (id: string) => remove('assignment', id),
  async listTrashedAssignments(): Promise<TrashedAssignment[]> {
    return entities('assignment').flatMap(row => typeof row.trashed_at === 'string' && typeof row.title === 'string' && typeof row.course_id === 'string'
      ? [{ id: row.id, title: row.title, course_id: row.course_id, trashed_at: row.trashed_at }] : [])
  },
  trashAssignment: (id: string) => mutate([{ entity_type: 'assignment', entity_id: id, data: { trashed_at: new Date().toISOString() } }], undefined, false),
  restoreTrashedAssignment: (id: string) => mutate([{ entity_type: 'assignment', entity_id: id, data: { trashed_at: null } }], undefined, false),
  purgeTrashedAssignment: (id: string) => mutate([{ entity_type: 'assignment', entity_id: id, data: null, require_trashed: true }], undefined, false),
  saveAssignmentsBatch,
  saveSettings: (settings: Settings) => { const original = (settings as unknown as { [baseline]?: EntityData })[baseline]; return mutate(Object.entries(settings).filter(([key, value]) => !original || original[key] !== value).map(([key, value]) => patch('setting', key, { value }))) },
  async linkFile(input: LinkInput) { const file_id = await resolveFile(input.path); const id = input.id || crypto.randomUUID(); const data = { assignment_id: input.assignment_id, file_id, role: input.role, page: input.page, chapter: input.chapter, problem: input.problem, note: input.note }; await mutate([patch('link', id, data), history(file_id, input.id ? 'link_updated' : 'linked', { ...data, id })]); return id },
  async linkFilesBatch(input: LinkBatchInput) {
    if (!['prompt', 'reference', 'solution'].includes(input.role)) throw new Error('无效的文件角色')
    const paths = [...new Set(input.paths)]
    if (!paths.length) throw new Error('请至少选择一个文件')
    if (paths.length * 2 > syncLimits.maxChanges) throw new Error('附件过多，请分批关联')
    await refresh(true)
    const existing = new Set(entities('link')
      .filter(row => row.assignment_id === input.assignment_id && row.role === input.role).map(row => row.file_id))
    const changes: SyncMutation[] = []
    for (const path of paths) {
      const file_id = await resolveFile(path)
      if (existing.has(file_id)) continue
      existing.add(file_id)
      const { assignment_id, role, page, chapter, problem, note } = input
      const link = { id: crypto.randomUUID(), assignment_id, file_id, role, page, chapter, problem, note }
      changes.push(patch('link', link.id, link), history(file_id, 'linked', link))
    }
    await mutate(changes, undefined, false)
    return changes.length / 2
  },
  saveFileLink: (input: FileLink) => mutate([patch('link', input.id, { ...input }, (input as unknown as { [baseline]?: EntityData })[baseline]), history(input.file_id, 'link_updated', input)]),
  async unlinkFile(id: string) { const link = entities('link').find(row => row.id === id) as unknown as FileLink | undefined; await mutate([{ entity_type: 'link', entity_id: id, data: null }, ...(link ? [history(link.file_id, 'unlinked', link)] : [])]) },
  async saveCommonFile(input: { course_id: string; path: string; kind: CommonFile['kind']; label: string }) { const file_id = await resolveFile(input.path); const id = `${input.course_id}:${file_id}`; const existed = entities('common_file').some(row => row.id === id); await mutate([patch('common_file', id, { course_id: input.course_id, file_id, kind: input.kind, label: input.label }), history(file_id, existed ? 'common_updated' : 'common_added')]); return file_id },
  removeCommonFile: (courseId: string, fileId: string) => mutate([{ entity_type: 'common_file', entity_id: `${courseId}:${fileId}`, data: null }, history(fileId, 'common_removed')]),
  async linkModuleFiles(input: { module_id: string; owner_type: string; owner_id: string; owner_label: string; paths: string[]; role: string; note: string }) { let count = 0; for (const path of input.paths) { const file_id = await resolveFile(path); if (entities('module_file_link').some(row => row.module_id === input.module_id && row.owner_id === input.owner_id && row.file_id === file_id)) continue; await mutate([patch('module_file_link', crypto.randomUUID(), { module_id: input.module_id, owner_type: input.owner_type, owner_id: input.owner_id, owner_label: input.owner_label, file_id, role: input.role, note: input.note }), history(file_id, 'module_linked')]); count++ } return count },
  async unlinkModuleFile(id: string) { const link = entities('module_file_link').find(row => row.id === id); await mutate([{ entity_type: 'module_file_link', entity_id: id, data: null }, ...(link ? [history(String(link.file_id), 'module_unlinked')] : [])]) },
  async browseDirectory() { return snapshot().files.map(file => ({ name: file.name || file.path.split('/').at(-1) || file.path, path: file.path, is_dir: false })) },
  async searchCourseFiles(_courseId: string, query: string) { return (await cloudService.browseDirectory()).filter(file => file.name.toLowerCase().includes(query.toLowerCase())) },
  pickFiles,
  async openFile(id: string) { const file = entities('file').find(row => row.id === id); if (file?.drive_id) { const opened = window.open(driveFileUrl(String(file.drive_id), typeof file.drive_resource_key === 'string' ? file.drive_resource_key : undefined), '_blank', 'noopener,noreferrer'); void opened; return { used_module: false, location_applied: false, warning: null } } if (!file?.cloud_version) throw new Error('此附件只有元数据，尚未上传内容'); const response = await fetch(`/api/files/${encodeURIComponent(id)}/content`, { credentials: 'same-origin' }); if (!response.ok) throw new Error('无法读取附件'); const url = URL.createObjectURL(await response.blob()); const link = document.createElement('a'); link.href = url; link.download = String(file.name || 'attachment'); link.click(); setTimeout(() => URL.revokeObjectURL(url), 60000); return { used_module: false, location_applied: false, warning: null } },
  async listModules(builtins: Omit<ModuleDescriptor, 'enabled'>[] = []) { if (!loaded) await refresh(); return builtins.map(module => ({ ...module, enabled: entities('module_state').find(row => row.id === module.id)?.enabled !== false })) },
  setModuleEnabled: (id: string, enabled: boolean) => mutate([patch('module_state', id, { enabled })]),
  modulesDirectory: async () => '桌面专属',
  pickDirectory: desktopOnly, pickBackupSave: desktopOnly, pickBackupOpen: desktopOnly, backup: desktopOnly, restore: desktopOnly, compactDatabase: desktopOnly, openFileDirectory: desktopOnly, openModulesDirectory: desktopOnly, relinkFile: desktopOnly, previewRename: desktopOnly, renameFile: desktopOnly, undoRename: desktopOnly, invokeModule: desktopOnly, previewAssignmentImport: desktopOnly, applyAssignmentImport: desktopOnly,
}
