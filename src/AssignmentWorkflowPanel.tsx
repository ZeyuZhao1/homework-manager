import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { Bookmark, FileCheck, History } from 'lucide-react'
import { service } from './service'
import { attachmentName, canOpenAttachment } from './filePresentation'
import { DateInput } from './DateTimeField'
import { deadlineLabel, deadlineTime } from './deadline'
import { getPlannedStart } from './reminders'
import { errorText, fullDate, InlineError, Modal, urlIsSafe } from './ui'
import { requirements, requirementFields } from './assignmentWorkflow'
import type { Activity, CheckedFile, Checkpoint, CheckpointInput, Requirements, Workflow } from './assignmentWorkflow'
import type { Assignment, FileAsset, FileLink } from './types'
import './assignmentWorkflow.css'

const PdfPreview = lazy(() => import('./WorkflowPdfPreview'))
type Attachment = { link: FileLink; file: FileAsset }
type View = 'checkpoint' | 'submission' | 'revision' | 'resume'

function Changes({ before, after }: { before: Requirements; after: Requirements }) {
  const changed = requirementFields.filter(([field]) => before[field] !== after[field])
  if (!changed.length) return <p className="helper-text">仅记录公告原文，现有作业要求保持原值。</p>
  return <dl className="workflow-changes">{changed.map(([field, label]) => {
    const display = (value: Requirements) => field === 'due_at' && value.due_at
      ? deadlineLabel(value.due_at, 0, value.deadline_zone, false, true)
      : value[field] || '未设置'
    return <div key={field}><dt>{label}</dt><dd><span>原值</span> {display(before)}</dd><dd><span>新值</span> {display(after)}</dd></div>
  })}</dl>
}

function HistoryRecord({ entry }: { entry: Activity }) {
  return <details className="workflow-record">
    <summary><strong>{entry.kind === 'revision' ? '公告修订' : entry.confirmed ? '人工确认已提交' : '交付准备'}</strong><time>{fullDate(entry.saved_at)}</time></summary>
    {entry.kind === 'revision' ? <>
      <Changes before={entry.before} after={entry.after} />
      <p className="workflow-text">{entry.announcement}</p>
    </> : <>
      {entry.destination ? <p>提交平台 · {entry.destination}</p> : null}
      {entry.file ? <FileCheckDetails file={entry.file} /> : null}
      {entry.receipt ? urlIsSafe(entry.receipt)
        ? <button type="button" className="text-link" onClick={() => void service.openUrl(entry.receipt).catch(error => window.alert(errorText(error)))}>打开回执链接</button>
        : <p className="workflow-text">{entry.receipt}</p> : null}
    </>}
  </details>
}

function FileCheckDetails({ file }: { file: CheckedFile }) {
  return <div className="workflow-file">
    <strong>{file.name}</strong>
    {file.sha256 ? <><small>{file.bytes.toLocaleString('zh-CN')} 字节</small><code>SHA-256 {file.sha256}</code></> :
      <small>浏览器预览使用示例文件，本机文件指纹在桌面版计算。</small>}
  </div>
}

function AttachmentSelect({ attachments, value, onChange }: { attachments: Attachment[]; value: string; onChange: (value: string) => void }) {
  return <label className="form-field">关联文件<select value={value} onChange={event => onChange(event.target.value)}>
    <option value="">未选择文件</option>
    {attachments.map(({ link, file }) => <option key={link.id} value={link.id}>{attachmentName(file)}{link.role === 'solution' ? ' · 解答' : ''}</option>)}
  </select></label>
}

function useWorkflowAction(onDone: () => void | Promise<void>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const execute = async (work: () => Promise<void>, close = true) => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await work(); if (close) await onDone() }
    catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  return { busy, error, execute }
}

type EditorProps = { item: Assignment; onClose: () => void; onDone: () => Promise<void> }
const pdfFile = (file: FileAsset) => /\.pdf$/i.test(attachmentName(file))

function CheckpointEditor({ item, checkpoint, attachments, onClose, onDone }: EditorProps & { checkpoint: Checkpoint | null; attachments: Attachment[] }) {
  const [note, setNote] = useState(checkpoint?.note || '')
  const [linkId, setLinkId] = useState(checkpoint?.link_id || '')
  const [page, setPage] = useState(checkpoint?.link_id ? checkpoint.page : '')
  const { busy, error, execute } = useWorkflowAction(onDone)
  const input: CheckpointInput = { note, link_id: linkId || null, page }
  return <Modal title="保存续做位置" closeDisabled={busy} onClose={onClose} footer={<>
    {checkpoint ? <button className="button button-quiet" disabled={busy} onClick={() => void execute(() => service.saveAssignmentCheckpoint(item.id, null))}>清除续做位置</button> : null}
    <button className="button button-quiet" disabled={busy} onClick={onClose}>取消</button>
    <button className="button button-primary" disabled={busy || !note.trim()} onClick={() => void execute(() => service.saveAssignmentCheckpoint(item.id, input))}>保存位置</button>
  </>}>
    <fieldset className="dialog-fields workflow-fields" disabled={busy}>
      <label className="form-field">下一步<textarea rows={3} maxLength={1000} data-initial-focus value={note} onChange={event => setNote(event.target.value)} placeholder="例如检查第 3(b) 题的边界条件" /></label>
      <AttachmentSelect attachments={attachments} value={linkId} onChange={id => { setLinkId(id); setPage(attachments.find(row => row.link.id === id)?.link.page || '') }} />
      {linkId ? <label className="form-field">文件页码或定位标识<input value={page} maxLength={20} onChange={event => setPage(event.target.value)} placeholder="例如 6" /></label> : null}
    </fieldset>
    {error ? <div role="alert"><InlineError>{error}</InlineError></div> : null}
  </Modal>
}

function ResumeDialog({ checkpoint, attachment, onClose }: { checkpoint: Checkpoint; attachment?: Attachment; onClose: () => void }) {
  const [warning, setWarning] = useState('')
  const { busy, error, execute } = useWorkflowAction(onClose)
  const open = () => void execute(async () => {
    if (!attachment) return
    const result = await service.openFile(attachment.file.id, attachment.link.id, checkpoint.page)
    setWarning(result.warning || (checkpoint.page && !result.location_applied ? `文件已打开。请前往 ${checkpoint.page}。` : '文件已打开。'))
  }, false)
  const available = !!attachment && canOpenAttachment(attachment.file, false)
  return <Modal title="继续上次的作业" onClose={onClose} wide footer={<>
    <button className="button button-quiet" onClick={onClose}>关闭</button>
    {available ? <button className="button button-primary" disabled={busy} onClick={open}>打开关联文件</button> : null}
  </>}>
    <p className="workflow-text">{checkpoint.note}</p>
    {checkpoint.file_name ? <p className="helper-text">{attachment ? attachmentName(attachment.file) : checkpoint.file_name}{checkpoint.page ? ` · 位置 ${checkpoint.page}` : ''}</p> : null}
    {checkpoint.file_name && !available ? <p className="helper-text">当前无法访问此附件。可保留下一步说明，并从作业附件重新定位或更新续做位置。</p> : null}
    {service.isDesktop && available && attachment && pdfFile(attachment.file) && !attachment.file.drive_id ? <Suspense fallback={<p role="status">正在加载预览…</p>}>
      <PdfPreview fileId={attachment.file.id} startPage={Number(checkpoint.page || attachment.link.page) || 1} />
    </Suspense> : null}
    {warning ? <p role="status">{warning}</p> : null}
    {error ? <div role="alert"><InlineError>{error}</InlineError></div> : null}
  </Modal>
}

function SubmissionEditor({ item, attachments, onClose, onDone }: EditorProps & { attachments: Attachment[] }) {
  const [id] = useState(() => crypto.randomUUID())
  const [linkId, setLinkId] = useState(attachments.find(row => row.link.role === 'solution')?.link.id || '')
  const [checked, setChecked] = useState<CheckedFile | null>(null)
  const [receipt, setReceipt] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const { busy, error, execute } = useWorkflowAction(onDone)
  const select = (next: string) => { setLinkId(next); setChecked(null) }
  const save = () => void execute(() => service.recordAssignmentSubmission(item.id, { id, file: checked, receipt, mark_submitted: confirmed }))
  return <Modal title="提交检查与回执" wide onClose={onClose} closeDisabled={busy} footer={<>
    <button className="button button-quiet" disabled={busy} onClick={onClose}>取消</button>
    <button className="button button-primary" disabled={busy || (!!linkId && !checked) || (!checked && !receipt.trim() && !confirmed)} onClick={save}>保存交付记录</button>
  </>}>
    <p className="helper-text">先核对本次文件，再到课程平台提交。你可以先保存准备记录，或在看到成功回执后确认已提交。</p>
    {item.submission_notes ? <p className="workflow-text"><strong>课程提交要求</strong> · {item.submission_notes}</p> : null}
    <fieldset className="dialog-fields workflow-fields" disabled={busy}>
      <div className="workflow-attachment">
        <AttachmentSelect attachments={attachments} value={linkId} onChange={select} />
        <button className="button button-quiet" type="button" disabled={!linkId} onClick={() => void execute(async () => {
          setChecked(null)
          setChecked(await service.inspectAssignmentSubmission(item.id, linkId))
        }, false)}>{checked ? '重新检查' : '检查文件'}</button>
      </div>
      {checked ? <FileCheckDetails file={checked} /> : null}
      {checked?.sha256 && /\.pdf$/i.test(checked.name) ? <Suspense fallback={<p role="status">正在加载预览…</p>}>
        <PdfPreview key={checked.sha256} fileId={checked.file_id} startPage={1} />
      </Suspense> : null}
      {urlIsSafe(item.submission_url) ? <button type="button" className="button button-quiet" onClick={() => void execute(() => service.openUrl(item.submission_url), false)}>打开提交平台</button> : null}
      <label className="form-field">回执链接或说明<textarea rows={2} maxLength={1000} value={receipt} onChange={event => setReceipt(event.target.value)} placeholder="例如平台回执链接、编号或提交时间" /></label>
      <label className="checkbox-label"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />我已核对平台结果，标记为已提交</label>
    </fieldset>
    {busy ? <p role="status">正在处理…</p> : null}
    {error ? <div role="alert"><InlineError>{error}</InlineError></div> : null}
  </Modal>
}

function RevisionEditor({ item, onClose, onDone }: EditorProps) {
  const [id] = useState(() => crypto.randomUUID())
  const [before] = useState(() => requirements(item))
  const [after, setAfter] = useState(before)
  const [announcement, setAnnouncement] = useState('')
  const [dueMode, setDueMode] = useState('keep')
  const [editing, setEditing] = useState(true)
  const previewStart = useRef<HTMLDivElement>(null)
  useEffect(() => { if (!editing) previewStart.current?.focus() }, [editing])
  const { busy, error, execute } = useWorkflowAction(onDone)
  const newDue = deadlineTime(after.due_at, after.deadline_zone)
  const plan = getPlannedStart(item)
  const dueChanged = after.due_at !== before.due_at
  const hitsPlan = dueChanged && !!after.due_at && !!plan && newDue <= new Date(plan).getTime()
  const invalidUrl = after.submission_url !== before.submission_url && !!after.submission_url && !urlIsSafe(after.submission_url)
  const needsReview = item.status === 'done' || item.status === 'submitted'
  const update = (patch: Partial<Requirements>) => setAfter(current => ({ ...current, ...patch }))
  return <Modal title="作业公告修订" wide onClose={onClose} closeDisabled={busy} footer={<>
    <button className="button button-quiet" disabled={busy} onClick={editing ? onClose : () => setEditing(true)}>{editing ? '取消' : '返回修改'}</button>
    {editing ? <button key="preview" className="button button-primary" disabled={!announcement.trim() || dueMode === 'set' && !after.due_at || invalidUrl} onClick={() => setEditing(false)}>预览修订与影响</button> :
      <button key="apply" className="button button-primary" disabled={busy} onClick={() => void execute(() => service.applyAssignmentRevision(item.id, { id, announcement, before, after }))}>确认应用修订</button>}
  </>}>
    {editing ? <div className="workflow-fields">
      <label className="form-field">新公告原文<textarea data-initial-focus rows={4} maxLength={6000} value={announcement} onChange={event => setAnnouncement(event.target.value)} /></label>
      <p className="helper-text">对照公告修改受影响的字段。可以仅保存原文供日后核对。</p>
      <label className="form-field">作业说明<textarea rows={3} maxLength={6000} value={after.description} onChange={event => update({ description: event.target.value })} /></label>
      <label className="form-field">截止时间 <small>{before.due_at ? deadlineLabel(before.due_at, 0, before.deadline_zone, false, true) : '未设置'} · {before.deadline_zone}</small>
        <select aria-label="调整截止时间" value={dueMode} onChange={event => {
          setDueMode(event.target.value)
          update({ due_at: event.target.value === 'keep' ? before.due_at : null })
        }}><option value="keep">保留原值</option><option value="set">指定新时间</option><option value="clear">清除截止时间</option></select>
      </label>
      {dueMode === 'set' ? <label className="form-field">新截止时间
        <DateInput type="datetime-local" label="新截止时间" value={after.due_at?.slice(0, 16) || ''} onChange={value => update({ due_at: value ? `${value}:00` : null })} />
      </label> : null}
      <label className="form-field">提交要求<textarea rows={2} maxLength={2000} value={after.submission_notes} onChange={event => update({ submission_notes: event.target.value })} /></label>
      <label className="form-field">提交链接<input type="url" maxLength={2048} value={after.submission_url} onChange={event => update({ submission_url: event.target.value.trim() })} /></label>
      {invalidUrl ? <p role="alert">请输入有效的 HTTP 或 HTTPS 链接。</p> : null}
    </div> : <>
      <div ref={previewStart} tabIndex={-1} aria-label="修订差异预览"><Changes before={before} after={after} /></div>
      <ul className="workflow-impacts">
        {dueChanged ? <li>待办、日历和截止提醒将使用新时间。{hitsPlan ? '现有计划开始时间已不早于新截止，请另行调整计划。' : ''}</li> : null}
        {needsReview && requirementFields.some(([field]) => before[field] !== after[field]) ? <li>此作业已完成内容或已提交。请复核现有解答是否仍符合要求，提交状态和回执将保留。</li> : null}
        {before.submission_notes !== after.submission_notes || before.submission_url !== after.submission_url ? <li>提交说明或链接发生变化，请重新核对交付文件和平台。</li> : null}
      </ul>
      <details><summary>查看新公告原文</summary><p className="workflow-text">{announcement}</p></details>
    </>}
    {error ? <div role="alert"><InlineError>{error}</InlineError></div> : null}
  </Modal>
}

export default function AssignmentWorkflowPanel({ item, links, files, onAssignmentChanged }: { item: Assignment; links: FileLink[]; files: FileAsset[]; onAssignmentChanged: () => Promise<void> }) {
  const [view, setView] = useState<View | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [state, setState] = useState<{ workflow?: Workflow; error?: string }>({})
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let current = true
    void service.readAssignmentWorkflow(item.id).then(
      workflow => { if (current) setState({ workflow }) },
      reason => { if (current) setState({ error: errorText(reason) }) },
    )
    return () => { current = false }
  }, [item.id, links, retry])
  const attachments = useMemo(() => {
    const byId = new Map(files.map(file => [file.id, file]))
    return links.flatMap(link => {
      const file = byId.get(link.file_id)
      return file ? [{ link, file }] : []
    })
  }, [files, links])
  const { workflow, error } = state
  const checkpoint = workflow?.checkpoint
  const close = () => setView(null)
  const finish = async (changesAssignment: boolean) => {
    close()
    setRetry(value => value + 1)
    if (changesAssignment) await onAssignmentChanged()
  }
  const editor = { item, onClose: close, onDone: () => finish(view !== 'checkpoint') }
  return <section className="detail-notes workflow-panel">
    <h3>交付与续做</h3>
    {error ? <div role="alert"><InlineError>{error}</InlineError><button className="text-link" onClick={() => setRetry(value => value + 1)}>重新读取</button></div> : null}
    {checkpoint ? <p className="workflow-text">{checkpoint.note}</p> : null}
    <div className="workflow-actions">
      <button className="button button-quiet" disabled={!workflow} onClick={() => setView('submission')}><FileCheck size={16} />提交检查与回执</button>
      <button className="button button-quiet" disabled={!workflow} onClick={() => setView('revision')}><History size={16} />添加公告修订</button>
      {checkpoint ? <button className="button button-quiet" onClick={() => setView('resume')}>继续上次的位置</button> : null}
      <button className="button button-quiet" disabled={!workflow} onClick={() => setView('checkpoint')}><Bookmark size={16} />{checkpoint ? '编辑续做位置' : '保存续做位置'}</button>
    </div>
    {workflow?.activity.length ? <details className="workflow-history" onToggle={event => setHistoryOpen(event.currentTarget.open)}><summary>交付与公告历史 · {workflow.activity.length} 条</summary>
      {historyOpen ? workflow.activity.map((entry, index) => <HistoryRecord key={`${entry.saved_at}-${index}`} entry={entry} />) : null}
    </details> : null}
    {view === 'checkpoint' ? <CheckpointEditor {...editor} checkpoint={checkpoint || null} attachments={attachments} /> : null}
    {view === 'resume' && checkpoint ? <ResumeDialog checkpoint={checkpoint} attachment={attachments.find(row => row.link.id === checkpoint.link_id)} onClose={close} /> : null}
    {view === 'submission' ? <SubmissionEditor {...editor} attachments={attachments.filter(({ file }) => !file.missing && !file.drive_id && !file.path.startsWith('cloud:'))} /> : null}
    {view === 'revision' ? <RevisionEditor {...editor} /> : null}
  </section>
}
