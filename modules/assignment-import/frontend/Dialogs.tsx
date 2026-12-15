import { DateTimeField } from '../../../src/DateTimeField'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ClipboardEvent } from 'react'
import { ArrowLeft, Check, ChevronDown, File, Settings2, Sparkles, Trash2, Upload, X } from 'lucide-react'
import { service } from '../../../src/service'
import type { Course, ModuleDescriptor } from '../../../src/types'
import { errorText, fileName, InlineError, useDialogFocus } from '../../../src/ui'
import manifest from '../module.json'
import { attachmentSummary, preflightRoute } from './preflight'
import { configuredProviderIds } from './routing'
import { assignmentImportService } from './service'
import { useDesktopAiMode } from './desktopMode'
import { SettingsCard } from './SettingsCard'
import type { AiDraft, ModuleConfig } from './types'
import './importFlow.css'

export function AiDrawer({ courses, onClose, onSaved }: { courses: Course[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const dialogRef = useRef<HTMLElement>(null)
  const headerRef = useRef<HTMLHeadingElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  const reviewHeadingRef = useRef<HTMLHeadingElement>(null)
  const focusSettingsButton = useRef(false)
  const readinessId = useId()
  const feedbackId = useId()
  const [busy, setBusy] = useState(false)
  const analyzeController = useRef<AbortController | null>(null)
  const creating = useRef(false)
  const [saved, setSaved] = useState(false)
  const [retrySameBatch, setRetrySameBatch] = useState(false)
  const [text, setText] = useState('')
  const [paths, setPaths] = useState<string[]>([])
  const [pastedImages, setPastedImages] = useState<Record<string, string>>({})
  const [pasting, setPasting] = useState(0)
  const [drafts, setDrafts] = useState<AiDraft[]>([])
  const [step, setStep] = useState<'source' | 'review'>('source')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const leaveSettings = () => setSettingsOpen(false)
  const cancelAnalyze = () => {
    analyzeController.current?.abort()
    analyzeController.current = null
    setBusy(false)
  }
  const close = () => {
    if (settingsOpen) { leaveSettings(); return }
    if (busy && step === 'review') return
    analyzeController.current?.abort()
    onClose()
  }
  useDialogFocus(dialogRef, close)
  useLayoutEffect(() => {
    if (settingsOpen) headerRef.current?.focus({ preventScroll: true })
    else if (step === 'review') reviewHeadingRef.current?.focus({ preventScroll: true })
    else if (focusSettingsButton.current && settingsButtonRef.current) settingsButtonRef.current.focus({ preventScroll: true })
    else textareaRef.current?.focus({ preventScroll: true })
    if (!settingsOpen) focusSettingsButton.current = false
  }, [settingsOpen, step])
  const [snapshot, setSnapshot] = useState<{ text: string; paths: string[]; sourceName: string; moduleId: string } | null>(null)
  const [error, setError] = useState('')
  const [sourceName, setSourceName] = useState('')
  const [recognizedBy, setRecognizedBy] = useState('')
  const [modules, setModules] = useState<ModuleDescriptor[]>([{ ...manifest, builtin: true, enabled: true }])
  const [moduleId, setModuleId] = useState(manifest.id)
  const mode = useDesktopAiMode()
  const [loadedConfig, setConfig] = useState<ModuleConfig | null>(null)
  const config = loadedConfig && (loadedConfig.desktop_mode || 'local') === mode ? loadedConfig : null
  const [configFailure, setConfigFailure] = useState<{ mode: typeof mode; message: string } | null>(null)
  const configError = configFailure?.mode === mode ? configFailure.message : ''
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; analyzeController.current?.abort() } }, [])
  useEffect(() => { void service.listModules().then(items => { const enabled = items.filter(module => module.enabled && module.capabilities.includes('assignment.extract')); if (enabled.length) { setModules(enabled); setModuleId(current => enabled.some(module => module.id === current) ? current : enabled[0].id) } }).catch(() => {}) }, [])
  const updateConfig = useCallback((fresh: ModuleConfig) => { setConfig(fresh); setConfigFailure(null) }, [])
  const isBuiltin = moduleId === manifest.id
  const desktopCloud = isBuiltin && assignmentImportService.isDesktop && mode === 'personal-cloud'
  const live = assignmentImportService.isDesktop || assignmentImportService.isCloud
  useEffect(() => {
    if (!isBuiltin || !live) return
    let active = true
    void assignmentImportService.config(mode).then(fresh => { if (active) updateConfig(fresh) }).catch(reason => { if (active) setConfigFailure({ mode, message: errorText(reason) }) })
    return () => { active = false }
  }, [isBuiltin, live, mode, updateConfig])

  const configuredIds = isBuiltin && live && config ? configuredProviderIds(config) : []
  const configured = config?.providers
  const ordered = configuredIds.flatMap(id => configured?.filter(provider => provider.id === id) ?? [])
  const route = isBuiltin && live ? preflightRoute(text, paths, ordered, assignmentImportService.attachmentSize) : null
  const primary = route?.candidates[0]
  const setupIssue = !isBuiltin || !live ? ''
    : configError ? (desktopCloud ? configError : '无法读取模型设置，请打开模型设置重试。')
      : !config ? '正在读取模型设置…'
        : !config.providers.length ? '请添加服务商、填写密钥，并指定作业识别模型。'
          : !ordered.length ? '请在模型设置中指定作业识别调用顺序。'
            : !route?.issue && !primary && !route?.skipped.some(({ provider }) => provider.has_key && provider.model.trim()) ? '请为调用顺序中的连接目标配置模型和 API Key。' : ''
  const incompatible = route?.skipped.find(({ provider }) => provider.has_key && provider.model.trim())
  const attachmentIssue = route?.issue || (!setupIssue && !primary ? incompatible?.reason || '' : '')
  const canAnalyze = !busy && !pasting && !setupIssue && !attachmentIssue && Boolean(text.trim() || paths.length)
  const sourceMatches = snapshot !== null && snapshot.text === text && snapshot.sourceName === sourceName && snapshot.moduleId === moduleId && snapshot.paths.length === paths.length && snapshot.paths.every((path, index) => path === paths[index])
  const paste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = Array.from(event.clipboardData.items).filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter((file): file is globalThis.File => !!file)
    if (!images.length) return
    event.preventDefault()
    if (busy) return
    const pastedText = event.clipboardData.getData('text/plain')
    if (pastedText) {
      const { selectionStart, selectionEnd } = event.currentTarget
      setText(current => current.slice(0, selectionStart) + pastedText + current.slice(selectionEnd))
    }
    setPasting(current => current + 1)
    setError('')
    try {
      for (const image of images) {
        const path = await assignmentImportService.savePastedImage(image)
        const preview = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result))
          reader.onerror = () => reject(new Error('读取图片预览失败'))
          reader.readAsDataURL(image)
        })
        if (!mounted.current) return
        setPaths(current => [...current, path])
        setPastedImages(current => ({ ...current, [path]: preview }))
      }
    } catch (reason) { if (mounted.current) setError(errorText(reason)) }
    finally { if (mounted.current) setPasting(current => current - 1) }
  }
  const pick = async () => {
    setError('')
    try { const files = await service.pickFiles(); if (mounted.current) setPaths(current => [...current, ...files]) }
    catch (e) { if (mounted.current) setError(errorText(e)) }
  }
  const analyze = async () => {
    if (!canAnalyze || analyzeController.current) return
    const confirmUpload = desktopCloud && paths.length > 0
    if (confirmUpload && !window.confirm(`将本次公告和 ${paths.length} 个附件通过个人云发送给列出的 AI 服务商？`)) return
    const controller = new AbortController()
    analyzeController.current = controller
    setBusy(true); setError('')
    try {
      const authorized = route?.candidates.map(provider => provider.id)
      const result = await assignmentImportService.analyze(text, paths, moduleId, controller.signal, authorized, config?.supports_provider_fallback === true, desktopCloud ? { confirmUpload } : undefined)
      if (!mounted.current || controller.signal.aborted) return
      if (!Array.isArray(result.assignments)) throw new Error('识别模块返回格式无效')
      if (!result.assignments.length) throw new Error('没有识别到作业，请补充来源内容后重试。')
      const used = route?.candidates.find(provider => provider.id === result.provider_id)
      setRecognizedBy(used ? `${used.name} · ${used.model}` : '')
      setDrafts(result.assignments)
      setSnapshot({ text, paths: [...paths], sourceName, moduleId })
      setSaved(false)
      setRetrySameBatch(false)
      setStep('review')
    } catch (e) { if (mounted.current && !controller.signal.aborted) setError(errorText(e)) }
    finally {
      if (analyzeController.current === controller) {
        analyzeController.current = null
        if (mounted.current) setBusy(false)
      }
    }
  }
  const update = (index: number, patch: Partial<AiDraft>) => setDrafts(current => current.map((draft, i) => i === index ? { ...draft, ...patch } : draft))
  const create = async () => {
    if (creating.current || !drafts.length || !snapshot || !sourceMatches) return
    creating.current = true
    setBusy(true); setError('')
    let draftsSaved = saved
    try {
      if (!draftsSaved) {
        await assignmentImportService.saveDrafts(drafts, snapshot.paths, snapshot.sourceName, snapshot.text)
        draftsSaved = true
        if (mounted.current) setSaved(true)
      }
      await onSaved()
    } catch (e) {
      if (!mounted.current) return
      if (e && typeof e === 'object' && 'retrySameBatch' in e && e.retrySameBatch === true) setRetrySameBatch(true)
      setError(draftsSaved ? `作业已创建，列表刷新失败。${errorText(e)}` : errorText(e))
    } finally { creating.current = false; if (mounted.current) setBusy(false) }
  }
  const incomplete = drafts.some(draft => !draft.title.trim() || !courses.some(course => course.id === draft.course_id))
  const reviewLocked = busy || retrySameBatch || saved
  const modeLabel = desktopCloud ? '个人云 · ' : assignmentImportService.isDesktop ? '本机直连 · ' : ''
  const modelLabel = modeLabel + (primary ? `${primary.name} · ${primary.model}` : 'AI 作业导入')
  const title = settingsOpen ? '作业识别模型设置' : '导入作业'
  return <><div className="drawer-scrim" onClick={close} /><aside ref={dialogRef} tabIndex={-1} className="ai-drawer import-flow" role="dialog" aria-modal="true" aria-label={title}>
    <header className="drawer-header"><h2 ref={headerRef} tabIndex={-1}>{settingsOpen ? <Settings2 size={20} /> : <Sparkles size={20} />}{title}</h2><button className="icon-button glass-control" disabled={busy && step === 'review'} onClick={close} aria-label={settingsOpen ? '关闭设置' : '关闭'}>{settingsOpen ? <ArrowLeft size={19} /> : <X size={19} />}</button></header>
    {settingsOpen ? null : <div className="import-progress" aria-label="导入步骤"><span className={step === 'source' ? 'current' : 'done'} aria-current={step === 'source' ? 'step' : undefined}>1 <b>添加来源</b></span><i /><span className={step === 'review' ? 'current' : ''} aria-current={step === 'review' ? 'step' : undefined}>2 <b>审核并创建</b></span></div>}
    <div className="drawer-scroll import-scroll" hidden={settingsOpen}>
      {step === 'source' ? <section className="import-section">
        <h3>添加作业内容</h3><p className="import-intro">粘贴课程公告或截图，也可以选择题目文件。</p>
        <label className="form-field import-source-label">公告内容<textarea ref={textareaRef} data-initial-focus aria-label="作业来源文字或图片" onPaste={paste} disabled={busy} className="source-textarea" value={text} onChange={e => { setText(e.target.value); setError('') }} placeholder="粘贴作业公告文字或截图…" rows={5} /></label>
        <button className="upload-box" disabled={busy} onClick={() => void pick()}><Upload size={19} /><span>添加 PDF、图片或 DOCX 文件</span></button>
        {paths.length ? <div className="attached-list">{paths.map((path, i) => <div key={`${path}-${i}`}>{pastedImages[path] ? <img className="pasted-image-preview" src={pastedImages[path]} alt="粘贴的题目图片" /> : <File size={15} />}<span title={path}>{fileName(path)}</span><button disabled={busy} onClick={() => setPaths(current => current.filter((_, index) => index !== i))} aria-label={`移除附件 ${fileName(path)}`}><X size={14} /></button></div>)}</div> : null}
        <details className="import-options"><summary>来源与识别选项</summary><div><label className="form-field">来源平台 <small>可留空</small><input disabled={busy} value={sourceName} onChange={e => setSourceName(e.target.value)} placeholder="例如 Moodle、课程群、邮件" /></label>{modules.length > 1 ? <label className="form-field">识别模块<select disabled={busy} value={moduleId} onChange={e => { setModuleId(e.target.value); setError('') }}>{modules.map(module => <option key={module.id} value={module.id}>{module.name}{module.builtin ? ' · 内置' : ' · 外部'}</option>)}</select></label> : null}</div></details>
        {route && ordered.length > 1 && (route.candidates.length || route.skipped.length) ? <div className="import-provider-route">
          <h4>本次调用顺序</h4>
          {route.candidates.length ? <ol>{route.candidates.map(provider => <li key={provider.id}>{provider.name} · {provider.model}</li>)}</ol> : null}
          {route.skipped.map(({ provider, reason }) => <p key={provider.id}>跳过 {provider.name} · {reason}</p>)}
          {route.candidates.length > 1 ? <p>遇到故障后，本次公告和附件可能再次发送给下一家，产生额外用量。</p> : null}
        </div> : null}
        <p className="helper-text import-privacy">{desktopCloud ? '点击开始识别后，本次内容会经个人云转发。发送本机附件前需确认，个人云不会将这些附件存入文件库。' : assignmentImportService.isCloud ? '点击开始识别后，网页会逐个请求确认尚未上传的附件。支持粘贴 PNG、JPEG、WebP 图片，图片暂存于当前页面。' : assignmentImportService.isDesktop ? '点击开始识别后才发送本次内容。可粘贴 PNG、JPEG、WebP 图片，图片保存在应用本地。' : '浏览器演示使用示例结果。'}{live && isBuiltin ? ' 每次最多 4 个附件，合计最多 20 MiB。' : ''}</p>
        {snapshot && drafts.length ? <div className="import-return">{sourceMatches ? <><span>上次审核的修改仍保留。</span><button className="button button-quiet" disabled={busy || pasting > 0} onClick={() => { setError(''); setStep('review') }}>返回审核</button></> : <span>来源已更改，原审核结果暂不可创建。恢复原来源可继续审核，或重新识别生成新结果。</span>}</div> : null}
      </section> : <section className="import-section">
        <h3 ref={reviewHeadingRef} tabIndex={-1}>审核识别结果</h3><p className="import-intro">共识别 {drafts.length} 项。{recognizedBy ? `识别模型 ${recognizedBy}。 ` : ''}检查课程与截止时间，展开可查看完整内容。</p>
        {drafts.map((draft, index) => {
          const course = courses.find(item => item.id === draft.course_id)
          const missing = [!draft.title.trim() ? '缺少标题' : '', !course ? '请选择课程' : '', !draft.due_at ? '未识别截止时间' : ''].filter(Boolean)
          return <details className="import-draft" key={index}>
            <summary><span className="import-draft-title">{draft.title || '未填写标题'}</span><span className="import-draft-meta">{course?.name || draft.course_name || '未匹配课程'} · {draft.due_at ? draft.due_at.slice(0, 16).replace('T', ' ') : '无截止时间'}</span>{missing.length ? <span className="import-missing">{missing.join(' · ')}</span> : null}<ChevronDown className="import-draft-chevron" size={16} aria-hidden="true" /></summary>
            <fieldset className="import-draft-fields" aria-label={`作业 ${index + 1}`} disabled={reviewLocked}><div className="import-draft-actions"><strong>作业 {index + 1}</strong><button className="button button-quiet danger-hover" onClick={() => setDrafts(current => current.filter((_, i) => i !== index))}><Trash2 size={16} />移除</button></div>
              <label className="form-field">课程<select value={draft.course_id} onChange={e => update(index, { course_id: e.target.value })}><option value="">请选择课程</option>{courses.map(c => <option value={c.id} key={c.id}>{c.name}</option>)}</select></label>
              <label className="form-field">作业标题<input value={draft.title} onChange={e => update(index, { title: e.target.value })} /></label>
              <DateTimeField label="截止时间" value={draft.due_at} onChange={value => update(index, { due_at: value ? `${value}:00` : null })} />
              <label className="form-field">提交位置<input value={draft.submission_label} onChange={e => update(index, { submission_label: e.target.value })} /></label>
              <label className="form-field">提交链接<input value={draft.submission_url} onChange={e => update(index, { submission_url: e.target.value })} /></label>
              <label className="form-field">提交备注<textarea rows={2} value={draft.submission_notes} onChange={e => update(index, { submission_notes: e.target.value })} /></label>
              <label className="form-field">说明<textarea rows={2} value={draft.description} onChange={e => update(index, { description: e.target.value })} /></label>
              {draft.evidence ? <div className="evidence"><span>原文依据</span>{draft.evidence}</div> : null}
            </fieldset>
          </details>
        })}
        {!drafts.length ? <p className="helper-text">已移除全部结果，返回来源可重新识别。</p> : incomplete ? <p className="import-required">请展开标记的作业，填写标题并选择课程后创建。</p> : null}
      </section>}
    </div>
    {settingsOpen ? <div className="drawer-scroll import-scroll"><SettingsCard enabled currentConfig={config} configError={configError} onConfigChange={updateConfig} /></div> : null}
    <footer className="drawer-footer import-footer">
      {!settingsOpen && step === 'source' ? <div className="import-readiness">
        <div id={readinessId} aria-live="polite">
          <strong>{!isBuiltin ? modules.find(module => module.id === moduleId)?.name : !live ? '浏览器演示 · 模拟识别' : modelLabel}</strong>
          {isBuiltin && live ? <span>{setupIssue || (route && route.candidates.length > 1 ? `故障时可能再次发送给 ${route.candidates.slice(1).map(provider => provider.name).join('、')}` : primary ? `已配置密钥 · ${attachmentSummary(primary)}` : null)}</span> : null}
        </div>
        {isBuiltin ? <button ref={settingsButtonRef} className="button button-quiet" disabled={busy} onClick={() => { focusSettingsButton.current = true; setError(''); setSettingsOpen(true) }}><Settings2 size={16} />模型设置</button> : null}
      </div> : null}
      {!settingsOpen ? <div id={feedbackId} className="import-feedback">
        {busy ? <span className="import-busy" role="status">{step === 'source' ? (route && route.candidates.length > 1 ? '正在按调用顺序识别。已发出的请求可能继续由服务商处理。' : '正在识别，已发出的请求可能继续由服务商处理。') : saved ? '正在刷新作业列表…' : '正在创建作业，请等待完成。'}</span> : null}
        {error || (step === 'source' && attachmentIssue) ? <div role="alert"><InlineError>{error || attachmentIssue}</InlineError></div> : null}
      </div> : null}
      <div className="import-actions">
        {settingsOpen ? <button className="button button-primary" onClick={leaveSettings}>返回导入</button> : step === 'source' ? <>
          <button className="button button-quiet" onClick={busy ? cancelAnalyze : close}>{busy ? '取消识别' : '取消'}</button>
          <button className="button button-primary" aria-describedby={`${readinessId} ${feedbackId}`} onClick={() => void analyze()} disabled={!canAnalyze}><Sparkles size={16} />{busy ? '识别中…' : pasting ? '正在保存图片…' : '开始识别'}</button>
        </> : <>
          <button className="button button-quiet" disabled={reviewLocked} onClick={() => { setError(''); setStep('source') }}>返回来源</button>
          <button className="button button-primary" aria-describedby={feedbackId} onClick={() => void create()} disabled={busy || !drafts.length || incomplete || !sourceMatches}><Check size={17} />{saved ? '刷新作业列表' : busy ? '创建中…' : retrySameBatch ? '继续创建' : `确认创建（${drafts.length}）`}</button>
        </>}
      </div>
    </footer>
  </aside></>
}
