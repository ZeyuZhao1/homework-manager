import type { Provider } from './types'

const maxTextBytes = 2 * 1024 * 1024
const maxFileBytes = 20 * 1024 * 1024
const maxFiles = 4
const imageExtensions = ['png', 'jpg', 'jpeg', 'gif', 'webp']

export function attachmentSupport(provider: Provider) {
  const { kind } = provider
  const model = provider.model.toLowerCase()
  const singleFile = kind === 'bailian' && model === 'qwen-doc-turbo'
  const docx = kind === 'bailian' && (model.startsWith('qwen-long') || singleFile)
  const pdf = docx || (kind === 'bailian' && model.startsWith('qwen3.8-')) || ['gemini', 'openrouter', 'openai', 'anthropic'].includes(kind)
  const image = pdf || kind === 'siliconflow' || (kind === 'bailian' && model.includes('vl'))
    || (kind === 'deepseek' && ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(model))
  return { pdf, docx, image, gif: image && kind !== 'siliconflow', singleFile }
}

export function attachmentSummary(provider: Provider) {
  const support = attachmentSupport(provider)
  const formats = [support.image && (support.gif ? '图片' : 'PNG、JPEG、WebP'), support.pdf && 'PDF', support.docx && 'DOCX'].filter(Boolean)
  if (!formats.length) return '仅支持文字'
  const note = ['gemini', 'openrouter', 'openai', 'siliconflow'].includes(provider.kind) ? '，模型须支持相应输入' : ''
  return `可选附件 ${formats.join('、')}${note}${support.singleFile ? '，一次限 1 个' : ''}`
}

export function sourceIssue(text: string, paths: string[], provider?: Provider, fileSize?: (path: string) => number | undefined) {
  if (text.length > maxTextBytes || new TextEncoder().encode(text).byteLength > maxTextBytes) return '公告文字不能超过 2 MiB，请缩减本次内容。'
  if (paths.length > maxFiles) return '每次最多识别 4 个附件，请移除部分附件后继续。'
  const support = provider && attachmentSupport(provider)
  if (support?.singleFile && paths.length > 1) return 'qwen-doc-turbo 每次只支持 1 个附件，请分批识别或切换模型。'
  let total = 0
  for (const path of paths) {
    const name = path.split(/[/\\]/).at(-1) || path
    const extension = /\.([^.]+)$/.exec(name)?.[1].toLowerCase() ?? ''
    if (path.startsWith('gdrive:')) return 'Drive 链接无法用于 AI 识别，请选择本地附件。'
    if (!['pdf', 'docx', ...imageExtensions].includes(extension)) return `无法识别附件“${name}”，请选择 PDF、DOCX、PNG、JPEG、GIF 或 WebP。`
    if (extension === 'pdf' && support && !support.pdf) return '所选模型无法直接识别 PDF，请移除 PDF 或切换模型。'
    if (extension === 'docx' && support && !support.docx) return 'DOCX 需要百炼 qwen-long 或 qwen-doc-turbo，请移除 DOCX 或切换模型。'
    if (imageExtensions.includes(extension) && support && !support.image) return '所选模型无法识别图片，请移除图片或切换模型。'
    if (extension === 'gif' && support && !support.gif) return '所选服务商支持 PNG、JPEG 和 WebP，请移除 GIF 或转换图片格式。'
    const size = fileSize?.(path) ?? 0
    if (provider?.kind === 'anthropic' && imageExtensions.includes(extension) && size > 7_500_000) return 'Claude 单张图片不能超过 7.5 MB。'
    if (size > maxFileBytes) return `附件“${name}”超过 20 MiB，请移除附件或缩小文件。`
    total += size
  }
  if (total > maxFileBytes) return '附件合计不能超过 20 MiB，请分批识别或缩小文件。'
  return ''
}

export function preflightRoute(
  text: string, paths: string[], providers: Provider[], fileSize?: (path: string) => number | undefined,
) {
  const issue = sourceIssue(text, paths, undefined, fileSize)
  const candidates: Provider[] = []
  const skipped: { provider: Provider; reason: string }[] = []
  if (!issue) for (const provider of providers) {
    const reason = !provider.model.trim() ? '未填写模型名称。'
      : !provider.has_key ? '当前连接目标缺少 API Key。'
        : sourceIssue('', paths, provider, fileSize)
    if (reason) skipped.push({ provider, reason })
    else candidates.push(provider)
  }
  return { issue, candidates, skipped }
}
