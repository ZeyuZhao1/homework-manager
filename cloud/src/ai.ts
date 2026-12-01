import type { EntityStore } from './store'
import type { ProviderKind } from '../../modules/assignment-import/providers'
import { CredentialError, canonicalAiTarget, readAiCredential, readAiCredentialStatus } from './ai-credentials'
import { systemPrompt, userPrompt } from './ai-prompts'

class AiError extends Error { constructor(message: string, readonly status = 400) { super(message) } }
class TerminalAiError extends AiError {}
type Row = Record<string, unknown>
type Provider = { kind: ProviderKind; base_url: string; model: string }
const MAX_BODY = 2 * 1024 * 1024
const MAX_FILE = 20 * 1024 * 1024
// Base64 plus JSON is bounded below the Workers isolate memory budget. Sequential uploads
// also keep subrequests bounded (at most 4 uploads + generation + 4 cleanup requests).
const MAX_TOTAL = 20 * 1024 * 1024
const MAX_FILES = 4
const MAX_PROVIDERS = 5
const MAX_DESKTOP_BODY = MAX_BODY + MAX_TOTAL + 32 * 1024
const object = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
function fail(message: string): never { throw new AiError(message) }
function safeError(error: unknown) {
  return error instanceof AiError || error instanceof CredentialError
    ? error : new AiError('云端识别请求失败或超时，请稍后重试', 502)
}
async function boundedJson(input: Request | Response, limit = MAX_BODY, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted()
  if (Number(input.headers.get('content-length')) > limit) fail('请求或响应超过大小限制')
  const reader = input.body?.getReader()
  if (!reader) fail('请求或响应为空')
  const chunks: Uint8Array[] = []; let length = 0
  try {
    while (true) {
      const { done, value } = await (signal ? withAbort(signal, () => reader.read()) : reader.read())
      if (done) break
      length += value.byteLength
      if (length > limit) fail('请求或响应超过大小限制')
      chunks.push(value)
    }
  } catch (error) {
    // Async cancellation cannot be allowed to extend the body read deadline.
    void reader.cancel().catch(() => {})
    throw error
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(length); let at = 0
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length }
  try { return JSON.parse(new TextDecoder().decode(bytes)) } catch { return fail('请求或响应 JSON 无效') }
}
function classify(name: string) {
  const ext = name.split('.').pop()?.toLowerCase()
  if (ext === 'pdf') return { type: 'pdf', mime: 'application/pdf' }
  if (ext === 'docx') return { type: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }
  const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
  if (ext && mime[ext]) return { type: 'image', mime: mime[ext] }
  return fail('仅支持 PDF、DOCX、PNG、JPEG、GIF 或 WebP 文件')
}
function capability(p: Provider, names: string[]) {
  const model = p.model.toLowerCase()
  const fileModel = p.kind === 'bailian' && (model.startsWith('qwen-long') || model === 'qwen-doc-turbo')
  const bailianMultimodal = p.kind === 'bailian' && model.startsWith('qwen3.8-')
  const inlinePdf = bailianMultimodal || ['gemini', 'openrouter', 'openai', 'anthropic'].includes(p.kind)
  const inlineImage = inlinePdf || p.kind === 'siliconflow' || (p.kind === 'bailian' && model.includes('vl'))
    || (p.kind === 'deepseek' && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model))
  if (fileModel && model === 'qwen-doc-turbo' && names.length > 1) fail('qwen-doc-turbo 一次只支持一个文件')
  for (const name of names) {
    const { type, mime } = classify(name)
    if (type === 'pdf' && !fileModel && !inlinePdf) fail('所选模型不支持直接传入 PDF，请切换到支持 PDF 的服务商和模型')
    if (type === 'docx' && !fileModel) fail('DOCX 需要百炼 qwen-long 或 qwen-doc-turbo')
    if (type === 'image' && !fileModel && !inlineImage) fail('所选模型不支持图片，请切换到支持图像输入的模型')
    if (mime === 'image/gif' && p.kind === 'siliconflow') fail('硅基流动图片导入支持 PNG、JPEG 和 WebP，请转换 GIF 后重试')
  }
  return fileModel
}
function base64(bytes: Uint8Array) {
  const parts: string[] = []
  for (let start = 0; start < bytes.length; start += 0x6000) parts.push(btoa(String.fromCharCode(...bytes.subarray(start, start + 0x6000))))
  return parts.join('')
}
export function extractAssignments(content: string, courses: { id: string; name: string; code: string }[]) {
  let text = content.trim().replace(/^\uFEFF/, '').trimStart()
  while (text.startsWith('<think>')) { const end = text.indexOf('</think>'); if (end < 0) fail('模型只返回了思考内容'); text = text.slice(end + 8).trimStart() }
  const start = text.search(/[{[]/)
  if (start < 0) fail('模型未返回可解析的作业 JSON')
  // Scan one complete outer JSON value; never rescue inner objects from truncation.
  let quoted = false; let escaped = false; const stack: string[] = []; let end = -1
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (quoted) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') quoted = false; continue }
    if (c === '"') { quoted = true; continue }
    if (c === '{' || c === '[') stack.push(c)
    else if (c === '}' || c === ']') { if (stack.pop() !== (c === '}' ? '{' : '[')) fail('模型返回的 JSON 语法无效'); if (!stack.length) { end = i + 1; break } }
  }
  if (end < 0) fail('模型返回的作业 JSON 不完整，请减少本次内容或分批识别')
  let value: unknown
  try { value = JSON.parse(text.slice(start, end)) } catch { return fail('模型返回的 JSON 语法无效') }
  if (/^[{[]/.test(text.slice(end).trimStart())) fail('模型返回了多个 JSON 结果')
  const row = object(value)
  const items = Array.isArray(value) ? value : 'assignments' in row ? row.assignments : 'title' in row ? [row] : null
  if (!Array.isArray(items)) fail('模型返回的 assignments 必须是作业数组')
  if (items.length > 500) fail('单次识别作业过多，请分批识别')
  const assignments = items.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(`第 ${index + 1} 项作业必须是对象`)
    const input = object(item); const draft: Record<string, string | null> = {}
    for (const field of ['course_name', 'course_id', 'title', 'description', 'submission_label', 'submission_url', 'submission_notes', 'evidence']) {
      const v = input[field]
      if (v != null && typeof v !== 'string') fail(`第 ${index + 1} 项作业字段 ${field} 必须是字符串`)
      draft[field] = typeof v === 'string' ? v : ''
    }
    const due = input.due_at
    if (due != null && typeof due !== 'string') fail(`第 ${index + 1} 项作业字段 due_at 必须是时间字符串或 null`)
    const date = typeof due === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(due) ? new Date(`${due}Z`) : null
    draft.due_at = date && !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 19) === due ? due as string : null
    const name = (draft.course_name || '').toLowerCase()
    const matches = courses.filter(course => course.name.toLowerCase() === name || (!!course.code && course.code.toLowerCase() === name))
    draft.course_id = name && matches.length === 1 ? matches[0].id : ''
    return draft
  }).filter(draft => draft.title?.trim())
  if (!items.length) throw new TerminalAiError('未识别出独立作业，请检查输入内容')
  if (!assignments.length) fail('模型未返回带标题的作业草稿')
  return { assignments }
}
function textBlocks(parts: unknown) {
  if (!Array.isArray(parts)) return ''
  return parts.map(object).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('')
}

function responseText(value: unknown, kind: ProviderKind) {
  const root = object(value)
  if (kind === 'gemini') {
    const candidate = object(Array.isArray(root.candidates) ? root.candidates[0] : null)
    if (candidate.finishReason === 'MAX_TOKENS') fail('模型输出达到长度上限，请分批识别')
    if (object(root.promptFeedback).blockReason || ['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(String(candidate.finishReason))) throw new TerminalAiError('服务商拦截了本次识别内容')
    if (candidate.finishReason && candidate.finishReason !== 'STOP') fail('服务商未完成本次识别，请检查输入或切换模型')
    const parts = object(candidate.content).parts
    if (!Array.isArray(parts)) fail('Gemini 未返回识别结果，内容可能被拦截')
    const text = parts.filter(p => object(p).thought !== true).map(p => typeof object(p).text === 'string' ? object(p).text : '').join('')
    if (!text.trim()) fail('服务商没有返回文字内容')
    return text
  }
  if (kind === 'anthropic') {
    if (root.stop_reason === 'max_tokens' || root.stop_reason === 'model_context_window_exceeded') fail('Claude 输出达到长度上限，请分批识别')
    if (root.stop_reason === 'refusal') throw new TerminalAiError('模型拒绝了本次识别')
    if (root.stop_reason !== 'end_turn') fail('Claude 未完成本次识别，请检查输入或切换模型')
    const text = textBlocks(root.content)
    if (!text.trim()) fail('服务商没有返回文字内容')
    return text
  }
  const choice = object(Array.isArray(root.choices) ? root.choices[0] : null)
  if (root.error != null || choice.finish_reason === 'error') fail('服务商未完成本次识别，请检查模型和配额')
  if (choice.finish_reason === 'length') fail('模型输出达到长度上限，请分批识别')
  if (choice.finish_reason === 'content_filter') throw new TerminalAiError('服务商拦截了本次识别内容')
  const message = object(choice.message)
  if (typeof message.refusal === 'string' && message.refusal.trim()) throw new TerminalAiError('模型拒绝了本次识别')
  const text = typeof message.content === 'string' ? message.content : textBlocks(message.content)
  if (!text.trim()) fail('服务商没有返回文字内容')
  return text
}

type AttachmentMetadata = { name: string; size: number; type: string; mime: string }
type SourceFile = AttachmentMetadata & { version: string }
type DesktopFile = AttachmentMetadata & { file: File }
type Attachment = AttachmentMetadata & { bytes: ArrayBuffer }
type CourseMatch = { id: string; name: string; code: string }

function aiSetting(store: EntityStore, key: string) {
  const value = store.read('ai_setting', key)?.data?.value
  return typeof value === 'string' ? value : ''
}

function configuredProviderOrder(store: EntityStore) {
  const primary = aiSetting(store, 'assignment_provider_id')
  const raw = aiSetting(store, 'assignment_fallback_provider_ids')
  let fallbacks: unknown = []
  if (raw.length <= 4096) {
    try { fallbacks = JSON.parse(raw) } catch { /* Retain the primary for malformed legacy settings. */ }
  }
  const ids: string[] = Array.isArray(fallbacks) ? fallbacks.filter(id => typeof id === 'string' && id.trim() && id.length <= 512) : []
  return { primary, fallbacks: [...new Set(ids)].filter(id => id !== primary).slice(0, MAX_PROVIDERS - 1) }
}

export async function desktopAiConfig(env: Env, store: EntityStore) {
  const providers = []
  for (const row of store.snapshot().entities) {
    if (row.entity_type !== 'provider') continue
    const target = canonicalAiTarget(row.data?.kind, row.data?.base_url)
    if (!target || typeof row.data?.model !== 'string' || typeof row.data.name !== 'string') continue
    let status = { has_key: false, post_quantum: false }
    try { status = await readAiCredentialStatus(env, row.entity_id, target) }
    catch (error) { if (!(error instanceof CredentialError)) throw error }
    providers.push({ id: row.entity_id, name: row.data.name, model: row.data.model, ...target,
      has_key: status.has_key && status.post_quantum, needs_credential_upgrade: status.has_key && !status.post_quantum })
  }
  const { primary, fallbacks } = configuredProviderOrder(store)
  return {
    providers, assignment_provider_id: primary, assignment_fallback_provider_ids: fallbacks,
    material_provider_id: aiSetting(store, 'material_provider_id'), supports_provider_fallback: true,
    prompt_directory: '个人云使用应用内置默认提示词',
  }
}

function configuredProviders(store: EntityStore, approved: unknown) {
  if (approved !== undefined && (!Array.isArray(approved) || approved.length > MAX_PROVIDERS ||
      approved.some(id => typeof id !== 'string' || !id.trim() || id.length > 512) || new Set(approved).size !== approved.length)) {
    fail('识别服务商列表无效')
  }
  const { primary, fallbacks } = configuredProviderOrder(store)
  if (!primary) fail('请先为作业识别指定 AI 服务商')
  // Clients that predate routing cannot give informed approval for other destinations.
  if (!Array.isArray(approved)) return [primary]
  const allowed = new Set(approved)
  const selected = [primary, ...fallbacks].filter(id => allowed.has(id))
  if (!selected.length || selected.length !== approved.length || selected.some((id, index) => id !== approved[index])) {
    fail('已配置的识别服务商有变更，请重新打开导入窗口')
  }
  return selected
}

async function withAbort<T>(signal: AbortSignal, operation: () => Promise<T>) {
  signal.throwIfAborted()
  let cancel: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try { return await Promise.race([operation(), aborted]) }
  finally { if (cancel) signal.removeEventListener('abort', cancel) }
}

async function desktopAiInput(request: Request, signal: AbortSignal): Promise<{ input: Row; files: DesktopFile[] }> {
  const contentType = request.headers.get('content-type') || ''
  const mime = contentType.split(';', 1)[0].trim().toLowerCase()
  if (mime === 'application/json') return { input: object(await boundedJson(request, MAX_BODY, signal)), files: [] }
  if (mime !== 'multipart/form-data' || contentType.length > 512) throw new AiError('仅支持 JSON 或表单识别请求', 415)
  if (request.headers.get('X-AI-Upload-Confirmed') !== 'true') fail('请先确认向个人云发送本次附件')
  const tooLarge = () => new AiError('附件或请求超过大小限制', 413)
  if (Number(request.headers.get('content-length')) > MAX_DESKTOP_BODY) throw tooLarge()
  const reader = request.body?.getReader()
  if (!reader) fail('识别请求为空')

  let size = 0
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await withAbort(signal, () => reader.read())
        if (done) { controller.close(); return }
        size += value.byteLength
        if (size > MAX_DESKTOP_BODY) throw tooLarge()
        controller.enqueue(value)
      } catch (error) {
        controller.error(error)
        void reader.cancel().catch(() => {})
      }
    },
    cancel() { return reader.cancel() },
  })
  let form: FormData
  try {
    form = await withAbort(signal, () => new Response(stream, { headers: { 'content-type': contentType } }).formData())
  } catch {
    signal.throwIfAborted()
    if (size > MAX_DESKTOP_BODY) throw tooLarge()
    return fail('附件表单格式无效')
  }
  const inputValues = form.getAll('input')
  for (const field of form.keys()) if (field !== 'input' && field !== 'attachments') fail('附件表单包含不支持的字段')
  if (inputValues.length !== 1 || typeof inputValues[0] !== 'string') fail('请提供一份识别输入')
  const raw = inputValues[0]
  if (raw.length > MAX_BODY || new TextEncoder().encode(raw).length > MAX_BODY) throw tooLarge()
  let input: Row
  try { input = object(JSON.parse(raw)) }
  catch { return fail('识别输入 JSON 无效') }
  const values = form.getAll('attachments')
  if (!values.length || values.length > MAX_FILES) fail('请提供 1 到 4 个附件')
  return { input, files: values.map(file => {
    if (typeof file === 'string' || !file.name || file.name === '.' || file.name === '..' ||
        new TextEncoder().encode(file.name).length > 1024 || /[\/\\\x00-\x1f\x7f]/.test(file.name)) fail('附件名称无效')
    return { file, name: file.name, size: file.size, ...classify(file.name) }
  }) }
}

async function loadAttachments(env: Env, files: SourceFile[], signal: AbortSignal): Promise<Attachment[]> {
  const attachments: Attachment[] = []
  for (const file of files) {
    const blob = await withAbort(signal, () => env.FILES.get(file.version))
    if (!blob || blob.size !== file.size) fail('附件内容不可用或大小已变更，请重新上传')
    const bytes = await withAbort(signal, () => blob.arrayBuffer())
    if (bytes.byteLength !== file.size) fail('附件内容不可用或大小已变更，请重新上传')
    attachments.push({ ...file, bytes })
  }
  return attachments
}

async function analyzeWithProvider(provider: Provider, key: string, fileModel: boolean, files: Attachment[],
  prompt: string, courses: CourseMatch[], signal: AbortSignal, cleanupDeadline: number) {
  const uploaded: string[] = []
  const gemini = provider.kind === 'gemini'
  const anthropic = provider.kind === 'anthropic'
  const headers: Record<string, string> = gemini ? { 'x-goog-api-key': key }
    : anthropic ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : { Authorization: `Bearer ${key}` }
  const send = async (path: string, body: BodyInit, json: boolean) => {
    signal.throwIfAborted()
    const response = await withAbort(signal, () => fetch(`${provider.base_url}${path}`, {
      method: 'POST', headers: { ...headers, ...(json ? { 'Content-Type': 'application/json' } : {}) }, body, signal, redirect: 'manual',
    }))
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new AiError(`服务商请求失败 (${response.status})，请检查私密配置、模型和配额`, 502)
    }
    return boundedJson(response, MAX_BODY, signal)
  }
  const cleanup = async (id: string) => {
    const budget = Math.min(10000, cleanupDeadline - Date.now())
    if (budget <= 0) return
    const cleanupSignal = AbortSignal.timeout(budget)
    await withAbort(cleanupSignal, async () => {
      const response = await fetch(`${provider.base_url}/files/${encodeURIComponent(id)}`, {
        method: 'DELETE', headers, signal: cleanupSignal, redirect: 'manual',
      })
      await response.body?.cancel()
    })
  }
  try {
    const content: unknown[] = [{ type: 'text', text: prompt }]; const parts: unknown[] = [{ text: prompt }]
    for (const file of files) {
      signal.throwIfAborted()
      const { type, mime, bytes } = file
      if (fileModel) {
        const form = new FormData(); form.append('purpose', 'file-extract'); form.append('file', new Blob([bytes], { type: mime }), file.name)
        const result = object(await send('/files', form, false))
        if (typeof result.id !== 'string' || !result.id || result.id.length > 512 || ['.', '..'].includes(result.id)) fail('服务商文件上传未返回有效 ID')
        uploaded.push(result.id)
      } else {
        const encoded = base64(new Uint8Array(bytes))
        if (gemini) parts.push({ inline_data: { mime_type: mime, data: encoded } })
        else if (anthropic) content.push({ type: type === 'pdf' ? 'document' : 'image', source: { type: 'base64', media_type: mime, data: encoded } })
        else if (type === 'pdf') content.push({ type: 'file', file: { file_data: `data:${mime};base64,${encoded}`, filename: file.name } })
        else content.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${encoded}` } })
      }
    }
    let path: string
    let body: Row
    if (gemini) {
      path = `/models/${provider.model}:generateContent`
      body = { systemInstruction: { parts: [{ text: systemPrompt }] }, contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json' } }
    } else if (anthropic) {
      path = '/messages'
      body = { model: provider.model, max_tokens: 8192, system: systemPrompt, messages: [{ role: 'user', content }] }
    } else {
      path = '/chat/completions'
      const minimalChat = ['openrouter', 'openai', 'siliconflow'].includes(provider.kind)
      const userContent = fileModel || (minimalChat && !files.length) ? prompt : content
      const instructionRole = provider.kind === 'openai' && /^(gpt-[56]|o[1-9])/i.test(provider.model) ? 'developer' : 'system'
      body = { model: provider.model, messages: [{ role: instructionRole, content: systemPrompt }, ...uploaded.map(id => ({ role: 'system', content: `fileid://${id}` })), { role: 'user', content: userContent }] }
      if (!minimalChat) body.temperature = 0.1
      if (provider.kind === 'openai') body.store = false
      if (provider.kind === 'deepseek' || (provider.kind === 'bailian' && ['qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen-long'].some(prefix => provider.model.toLowerCase().startsWith(prefix)))) body.response_format = { type: 'json_object' }
    }
    const result = await send(path, JSON.stringify(body), true)
    signal.throwIfAborted()
    return extractAssignments(responseText(result, provider.kind), courses)
  } finally {
    // Cleanup is independent of cancellation, but bounded by the attempt's reserved time.
    await Promise.allSettled(uploaded.map(cleanup))
  }
}

export async function handleAi(request: Request, env: Env, store: EntityStore, desktop = false): Promise<Response> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  const startedAt = Date.now()
  const controller = new AbortController()
  const overall = AbortSignal.any([request.signal, controller.signal])
  try {
    overall.throwIfAborted()
    const desktopInput = desktop ? await desktopAiInput(request, AbortSignal.any([overall, AbortSignal.timeout(120000)])) : undefined
    const input = desktopInput?.input ?? object(await boundedJson(request, MAX_BODY, overall))
    if (desktop && (!Array.isArray(input.provider_ids) || !input.provider_ids.length ||
        Object.keys(input).some(field => !['text', 'timezone', 'provider_ids'].includes(field)))) fail('桌面识别输入或授权服务商列表无效')
    if (typeof input.text !== 'string' || (input.file_ids !== undefined && (!Array.isArray(input.file_ids) || !input.file_ids.every(id => typeof id === 'string')))) fail('识别输入格式无效')
    const text = input.text as string; const ids = [...new Set((input.file_ids || []) as string[])]
    if (input.timezone !== undefined && (typeof input.timezone !== 'string' || input.timezone.length > 100 || !input.timezone)) fail('识别时区无效')
    const timezone = typeof input.timezone === 'string' ? input.timezone : 'Asia/Shanghai'
    let today: string
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
      const part = (type: string) => parts.find(item => item.type === type)?.value || ''
      today = `${part('year')}-${part('month')}-${part('day')}`
    } catch { return fail('识别时区无效，请使用 IANA 时区名称') }
    if (!text.trim() && !ids.length && !desktopInput?.files.length) fail('请粘贴内容或选择文件')
    if (ids.length > MAX_FILES) fail('网页识别每次最多 4 个附件，请分批识别')
    if (store.read('module_state', 'builtin.ai.assignment-import')?.data?.enabled === false) fail('AI 作业导入模块已关闭')
    const selected = configuredProviders(store, input.provider_ids)
    const sourceFiles = ids.map(id => {
      const data = store.read('file', id)?.data
      if (id.startsWith('gdrive-') || data?.drive_id) fail('Google Drive 引用不能通过 AI 导入发送')
      if (!data || typeof data.cloud_version !== 'string' || !data.cloud_version.startsWith(`content/${id}/`) || typeof data.name !== 'string') return fail('附件内容尚未确认上传，请先上传后识别')
      return { name: data.name, version: data.cloud_version, size: Number(data.size), ...classify(data.name) }
    })
    const files = desktopInput?.files ?? sourceFiles
    let total = 0
    for (const file of files) { if (!Number.isFinite(file.size) || file.size < 0 || file.size > MAX_FILE) fail('单个附件不能超过 20 MB'); total += file.size }
    if (total > MAX_TOTAL) fail('云端识别附件合计不能超过 20 MiB，请分批识别')
    const courses = store.snapshot().entities.filter(row => row.entity_type === 'course' && row.data).map(row => ({ id: row.entity_id, name: String(row.data?.name || ''), code: String(row.data?.code || '') }))
    const prompt = userPrompt.replaceAll('{date}', today).replaceAll('{courses}', JSON.stringify(courses.map(({ name, code }) => ({ name, code })))).replaceAll('{content}', text)
    const maxDuration = files.some(file => file.type === 'pdf') ? 360000 : 120000
    const deadline = (desktop ? startedAt : Date.now()) + maxDuration
    if (deadline <= Date.now()) throw new AiError('云端识别请求超时，请稍后重试', 502)
    timeout = setTimeout(() => controller.abort(), deadline - Date.now())
    let attachments: Attachment[] | undefined
    const failures: string[] = []
    let eligibilityError: unknown
    let attemptError: unknown
    for (let i = 0; i < selected.length; i++) {
      overall.throwIfAborted()
      const id = selected[i]
      let key: string
      let provider: Provider
      let fileModel: boolean
      try {
        const metadata = store.read('provider', id)?.data
        if (!metadata || typeof metadata.model !== 'string' || !metadata.model.trim()) fail('服务商配置无效')
        const target = canonicalAiTarget(metadata.kind, metadata.base_url)
        if (!target) fail('请检查服务商类型和 HTTPS 服务地址，地址不能包含凭据、查询参数或片段')
        provider = { ...target, model: metadata.model.trim() }
        if (provider.kind === 'gemini' && !/^[A-Za-z0-9_.-]+$/.test(provider.model)) fail('Gemini 模型名称无效')
        fileModel = capability(provider, files.map(file => file.name))
        if (provider.kind === 'anthropic' && files.some(file => file.type === 'image' && file.size > 7_500_000)) fail('Claude 单张图片不能超过 7.5 MB，请缩小图片后重试')
        const credential = await withAbort(overall, () => readAiCredential(env, id, target, desktop))
        if (!credential) throw new AiError(desktop ? '请在已授权的作业簿网页添加或升级云端 API Key' : '请在 AI 服务商设置中填写网页 API Key；桌面密钥不会上传', 503)
        key = credential
      } catch (error) {
        overall.throwIfAborted()
        eligibilityError = error
        failures.push(`第 ${i + 1} 项：${safeError(error).message}`)
        continue
      }

      // Load immutable inputs once, prior to the first remote request. A missing attachment is
      // a request error and must not be treated as a provider failure.
      attachments ??= desktopInput
        ? await Promise.all(desktopInput.files.map(async ({ file, ...metadata }) => ({ ...metadata, bytes: await withAbort(overall, () => file.arrayBuffer()) })))
        : await loadAttachments(env, sourceFiles, overall)
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new AiError('云端识别请求超时，请稍后重试', 502)
      const attempt = new AbortController()
      const attemptBudget = Math.max(1, Math.floor(remaining / (selected.length - i)))
      const cleanupReserve = fileModel && attachments.length ? Math.min(10000, Math.floor(attemptBudget / 3)) : 0
      const cleanupDeadline = Math.min(deadline, Date.now() + attemptBudget)
      const timer = setTimeout(() => attempt.abort(), attemptBudget - cleanupReserve)
      const signal = AbortSignal.any([overall, attempt.signal])
      try {
        const result = await analyzeWithProvider(provider, key, fileModel, attachments, prompt, courses, signal, cleanupDeadline)
        overall.throwIfAborted()
        return Response.json({ ...result, provider_id: id }, { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        overall.throwIfAborted()
        if (error instanceof TerminalAiError) throw error
        attemptError = attempt.signal.aborted ? new AiError('服务商识别超时，请稍后重试', 502) : safeError(error)
        failures.push(`第 ${i + 1} 项：${safeError(attemptError).message}`)
      } finally { clearTimeout(timer) }
    }
    const failure = safeError(attemptError ?? eligibilityError)
    if (selected.length === 1) throw failure
    throw new AiError(['调用列表中没有服务商完成识别。', ...failures].join('\n'), failure.status)
  } catch (error) {
    // Do not expose provider body, URL, user content, request headers, or infrastructure errors.
    const failure = safeError(error)
    const message = request.signal.aborted ? '已取消本次识别' : controller.signal.aborted ? '云端识别请求超时，请稍后重试'
      : failure.message
    return Response.json({ error: message }, {
      status: request.signal.aborted ? 499 : controller.signal.aborted ? 502 : failure.status,
      headers: { 'Cache-Control': 'no-store' },
    })
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}
