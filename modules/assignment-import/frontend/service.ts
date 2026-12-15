import { invoke, isTauri } from '@tauri-apps/api/core'
import { service } from '../../../src/service'
import { webSync } from '../../../src/sync/web'
import type { AiAnalyzeRequest } from '../../../src/sync/protocol'
import { isProviderKind } from '../providers'
import manifest from '../module.json'
import { sourceIssue } from './preflight'
import { readDesktopAiMode } from './desktopMode'
import { assignmentRoutingFields, configuredProviderIds, fallbackProviderIds, fallbackSetting } from './routing'
import { loadPreviewConfig, previewKey, safePreviewConfig } from './previewConfig'
import type { AiDraft, AiResult, DesktopAiMode, ModuleConfig, ProviderInput } from './types'

function previewConfig(): ModuleConfig {
  try { return loadPreviewConfig(localStorage) } catch { return safePreviewConfig(null) }
}
// Purge old preview credentials as soon as the browser loads this module.
if (!isTauri()) previewConfig()
function persist(config: ModuleConfig) { localStorage.setItem(previewKey, JSON.stringify(safePreviewConfig(config))) }

export function canonicalProviderUrl(value: string): string {
  let url: URL
  try { url = new URL(value.trim()) } catch { throw new Error('服务地址无效') }
  if (url.username || url.password || /[?#]/.test(url.href) || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) throw new Error('服务地址必须使用 HTTPS，且不能包含凭据、查询参数或片段')
  return url.href.replace(/\/+$/, '')
}

function matchesCredential(credential: { has_key: boolean; kind?: string; base_url?: string } | undefined, kind: string, baseUrl: string) {
  if (!credential?.has_key || credential.kind !== kind) return false
  try { return credential.base_url === canonicalProviderUrl(baseUrl) } catch { return false }
}

async function cloudSupportsProviderFallback(signal?: AbortSignal) {
  const health = await webSync.request<{ capabilities?: { ai_provider_fallback?: boolean } }>('/health', undefined, 'GET', signal)
  return health.capabilities?.ai_provider_fallback === true
}

export const assignmentImportService = {
  get isCloud() { return webSync.isCloud },
  get isDesktop() { return isTauri() },
  attachmentSize(path: string) { return webSync.isCloud ? webSync.aiFileSize(path) : undefined },
  async savePastedImage(file: File): Promise<string> {
    if (file.size > 20 * 1024 * 1024) throw new Error('粘贴图片不能超过 20 MB')
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('请粘贴 PNG、JPEG 或 WebP 图片')
    if (webSync.isCloud) return webSync.stageFile(file)
    if (!isTauri()) return `preview-pasted/${crypto.randomUUID()}.${file.type.split('/')[1]}`
    return invoke<string>('save_pasted_image', { data: Array.from(new Uint8Array(await file.arrayBuffer())) })
  },
  async config(mode: DesktopAiMode = readDesktopAiMode()): Promise<ModuleConfig> {
    if (isTauri()) {
      const command = mode === 'personal-cloud' ? 'get_cloud_ai_config' : 'get_config'
      return { ...await invoke<ModuleConfig>(command), desktop_mode: mode }
    }
    // Also purge legacy preview credentials when entering the online application.
    const preview = previewConfig()
    if (!webSync.isCloud) return preview
    const [{ credentials }, supports_provider_fallback] = await Promise.all([
      webSync.request<{ credentials: Record<string, { has_key: boolean; kind?: string; base_url?: string; post_quantum?: boolean }> }>('/ai/credentials'),
      cloudSupportsProviderFallback(),
    ])
    const setting = (id: string) => String(webSync.entities('ai_setting').find(row => row.id === id)?.value || '')
    const providers = webSync.entities('provider').flatMap(row => {
      if (!isProviderKind(row.kind)) return []
      const base_url = String(row.base_url || '')
      const credential = credentials[row.id]
      const has_key = matchesCredential(credential, row.kind, base_url)
      return [{ id: row.id, name: String(row.name || ''), kind: row.kind, base_url, model: String(row.model || ''), has_key,
        post_quantum: has_key ? credential?.post_quantum : undefined }]
    })
    return {
      providers, assignment_provider_id: setting('assignment_provider_id'),
      assignment_fallback_provider_ids: supports_provider_fallback ? fallbackProviderIds(setting(fallbackSetting)) : [],
      supports_provider_fallback, material_provider_id: setting('material_provider_id'), prompt_directory: '云端使用应用内置默认提示词',
    }
  },
  async saveProvider(payload: ProviderInput): Promise<string> {
    if (isTauri()) return invoke<string>('save_provider', { payload })
    const config = previewConfig()
    const id = payload.id || crypto.randomUUID()
    const { name, kind, base_url, model } = payload
    const metadata = { name: name.trim(), kind, base_url: canonicalProviderUrl(base_url), model: model.trim() }
    if (!metadata.name || !metadata.model || !isProviderKind(kind)) throw new Error('请完整填写服务商信息')
    if (kind === 'gemini' && !/^[A-Za-z0-9_.-]+$/.test(metadata.model)) throw new Error('Gemini 模型名称无效')
    if (webSync.isCloud) {
      await webSync.mutate([webSync.patch('provider', id, metadata)])
      const apiKey = payload.api_key.trim()
      if (apiKey) await webSync.request(`/ai/providers/${encodeURIComponent(id)}/credential`, { api_key: apiKey, kind, base_url: metadata.base_url }, 'PUT')
      return id
    }
    config.providers = [...config.providers.filter(item => item.id !== id), { ...metadata, id, has_key: false }]
    persist(config)
    return id
  },
  async deleteProvider(id: string): Promise<void> {
    if (isTauri()) return invoke<void>('delete_provider', { id })
    const config = webSync.isCloud ? await assignmentImportService.config() : previewConfig()
    const order = configuredProviderIds(config)
    const routing = assignmentRoutingFields(order.filter(providerId => providerId !== id))
    if (webSync.isCloud) {
      await assignmentImportService.removeCloudKey(id)
      await webSync.mutate([
        { entity_type: 'provider', entity_id: id, data: null },
        ...(order.includes(id) ? [
          webSync.patch('ai_setting', 'assignment_provider_id', { value: routing.assignment_provider_id }),
          ...(config.supports_provider_fallback ? [webSync.patch('ai_setting', fallbackSetting, { value: JSON.stringify(routing.assignment_fallback_provider_ids) })] : []),
        ] : []),
        ...(config.material_provider_id === id ? [webSync.patch('ai_setting', 'material_provider_id', { value: '' })] : []),
      ])
      return
    }
    config.providers = config.providers.filter(item => item.id !== id)
    if (config.material_provider_id === id) config.material_provider_id = ''
    persist({ ...config, ...routing })
  },
  async upgradeCloudKey(id: string, kind: string, base_url: string): Promise<void> {
    if (!webSync.isCloud) throw new Error('请在已授权的个人云网页升级密钥')
    await webSync.request(`/ai/providers/${encodeURIComponent(id)}/credential/upgrade`, { kind, base_url: canonicalProviderUrl(base_url) }, 'POST')
  },
  async removeCloudKey(id: string): Promise<void> {
    if (!webSync.isCloud) throw new Error('此操作仅用于网页云端密钥')
    await webSync.request(`/ai/providers/${encodeURIComponent(id)}/credential`, undefined, 'DELETE')
  },
  async saveRouting(assignment_provider_id: string, material_provider_id: string, assignment_fallback_provider_ids?: string[]): Promise<void> {
    const routing = { assignment_provider_id, material_provider_id, ...(assignment_fallback_provider_ids !== undefined ? { assignment_fallback_provider_ids } : {}) }
    if (isTauri()) return invoke<void>('save_routing', { payload: routing })
    if (webSync.isCloud) {
      const supported = assignment_fallback_provider_ids !== undefined && await cloudSupportsProviderFallback()
      if (assignment_fallback_provider_ids?.length && !supported) throw new Error('当前个人云版本需要更新后才能保存故障回退顺序。')
      await webSync.mutate([
        webSync.patch('ai_setting', 'assignment_provider_id', { value: assignment_provider_id }),
        webSync.patch('ai_setting', 'material_provider_id', { value: material_provider_id }),
        ...(supported ? [webSync.patch('ai_setting', fallbackSetting, { value: JSON.stringify(assignment_fallback_provider_ids) })] : []),
      ])
      return
    }
    persist({ ...previewConfig(), ...routing })
  },
  async openPromptDirectory(): Promise<void> { if (isTauri()) return invoke<void>('open_prompt_directory') },
  async analyze(text: string, paths: string[], moduleId: string, signal?: AbortSignal, provider_ids?: string[], requireFallbackSupport = false, desktopCloud?: { confirmUpload: boolean }): Promise<AiResult> {
    signal?.throwIfAborted()
    if (moduleId === manifest.id && (isTauri() || webSync.isCloud)) {
      const issue = sourceIssue(text, paths, undefined, assignmentImportService.attachmentSize)
      if (issue) throw new Error(issue)
    }
    if (isTauri()) {
      // A settings change can land between the render, upload confirmation and dispatch.
      if (moduleId === manifest.id && Boolean(desktopCloud) !== (readDesktopAiMode() === 'personal-cloud')) {
        throw new Error('调用方式已切换，请核对当前模型后重新识别。')
      }
      const requestId = moduleId === manifest.id ? crypto.randomUUID() : undefined
      const cancel = () => { if (requestId) void invoke<void>('cancel_assignment_analysis', { requestId }).catch(() => undefined) }
      if (requestId) signal?.addEventListener('abort', cancel, { once: true })
      try {
        if (desktopCloud && (!requestId || !provider_ids?.length || (paths.length > 0 && !desktopCloud.confirmUpload))) {
          throw new Error('请先确认云端服务商和本次附件发送。')
        }
        const result = desktopCloud
          ? await invoke<AiResult>('analyze_assignment_in_cloud', { payload: { text, paths, request_id: requestId, provider_ids,
            confirm_upload: desktopCloud.confirmUpload, timezone: 'Asia/Shanghai' } })
          : await service.invokeModule<AiResult>(moduleId, 'assignment.extract', requestId ? { text, paths, request_id: requestId, ...(provider_ids ? { provider_ids } : {}) } : { text, paths })
        signal?.throwIfAborted()
        return result
      } finally { signal?.removeEventListener('abort', cancel) }
    }
    if (webSync.isCloud) {
      if (moduleId !== manifest.id) throw new Error('网页仅支持内置 AI 识别模块')
      if ((requireFallbackSupport || (provider_ids?.length ?? 0) > 1) && !await cloudSupportsProviderFallback(signal)) {
        throw new Error('个人云暂不支持此调用顺序，请重新打开导入或更新个人云。')
      }
      signal?.throwIfAborted()
      const file_ids = await webSync.prepareAiFiles(paths, signal)
      signal?.throwIfAborted()
      const payload: AiAnalyzeRequest = { text, file_ids, timezone: 'Asia/Shanghai', ...(provider_ids ? { provider_ids } : {}) }
      return webSync.request<AiResult>('/ai/analyze', payload, undefined, signal)
    }
    return { assignments: [{ course_name: 'Calculus', course_id: 'preview-course-1', title: text.match(/(?:作业|Problem Set)[^\n。]*/)?.[0] || '示例导入作业', description: text.slice(0, 150), due_at: null, submission_label: '', submission_url: '', submission_notes: '', evidence: '浏览器预览示例' }] }
  },
  async saveDrafts(drafts: AiDraft[], paths: string[], sourceName: string, sourceText: string): Promise<string[]> {
    const assignments = drafts.map(draft => ({ id: '', course_id: draft.course_id, title: draft.title, description: draft.description, due_at: draft.due_at, status: 'todo' as const, submission_label: draft.submission_label, submission_url: draft.submission_url, submission_notes: draft.submission_notes, source_name: sourceName, source_text: sourceText, created_at: '', updated_at: '', custom_fields: {} }))
    return service.saveAssignmentsBatch(assignments, paths, 'prompt')
  },
}
