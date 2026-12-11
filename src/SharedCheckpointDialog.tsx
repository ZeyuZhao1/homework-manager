import { useEffect, useRef, useState } from 'react'
import { service } from './service'
import { attachmentName, canOpenAttachment } from './filePresentation'
import { errorText, fullDate, InlineError, Modal } from './ui'
import type { Checkpoint, CheckpointInput, SharedCheckpoint } from './assignmentWorkflow'
import type { FileAsset, FileLink } from './types'
import './assignmentWorkflow.css'

const blank: CheckpointInput = { note: '', page: '', link_id: null }

export default function SharedCheckpointDialog({ assignmentId, links, files, onClose, onLocalSaved }: {
  assignmentId: string
  links: FileLink[]
  files: FileAsset[]
  onClose: () => void
  onLocalSaved: () => void
}) {
  const [input, setInput] = useState<CheckpointInput>(blank)
  const [remote, setRemote] = useState<SharedCheckpoint | null>(null)
  const [local, setLocal] = useState<Checkpoint | null>(null)
  const [busy, setBusy] = useState(true)
  const [ready, setReady] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const request = useRef<{ retry: number; promise: Promise<SharedCheckpoint | null> } | null>(null)

  useEffect(() => {
    let active = true
    if (request.current?.retry !== retry) request.current = { retry, promise: service.readSharedCheckpoint(assignmentId) }
    void request.current.promise.then(checkpoint => {
      if (!active) return
      setRemote(checkpoint)
      setInput(checkpoint ? { note: checkpoint.note, page: checkpoint.page, link_id: checkpoint.link_id } : blank)
      setReady(true)
    }, reason => { if (active) setError(errorText(reason)) }).finally(() => { if (active) setBusy(false) })
    if (service.isDesktop) void service.readAssignmentWorkflow(assignmentId).then(workflow => {
      if (active) setLocal(workflow.checkpoint)
    }, () => {})
    return () => { active = false }
  }, [assignmentId, retry])

  const fileById = new Map(files.map(file => [file.id, file]))
  const attachments = links.flatMap(link => {
    const file = fileById.get(link.file_id)
    return file ? [{ link, file }] : []
  })
  const linked = attachments.find(({ link }) => link.id === input.link_id)
  const update = (patch: Partial<CheckpointInput>) => {
    setInput(value => ({ ...value, ...patch }))
    setFeedback('')
  }
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(''); setFeedback('')
    try { await action() } catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  const currentInput = (): CheckpointInput => ({ note: input.note, link_id: linked?.link.id ?? null, page: linked ? input.page : '' })
  const upload = () => void run(async () => {
    const saved = await service.writeSharedCheckpoint(assignmentId, currentInput())
    setRemote(saved); setFeedback('已同步到个人云')
  })

  return <Modal title="跨设备续做" onClose={onClose} closeDisabled={busy && ready} footer={<>
    <button type="button" className="button button-quiet" onClick={onClose} disabled={busy && ready}>关闭</button>
    {ready ? <button type="button" className="button button-primary" onClick={upload} disabled={busy || !input.note.trim()}>同步位置</button> : null}
  </>}>
    <p className="helper-text">只同步你在这里确认的下一步说明和附件位置。</p>
    {!ready && busy ? <p role="status">正在读取续做位置…</p> : null}
    {!ready && error ? <button type="button" className="text-link" onClick={() => { setBusy(true); setError(''); setRetry(value => value + 1) }}>重试</button> : null}
    {ready ? <div className="workflow-fields">
      {remote ? <p className="helper-text">云端更新于 {fullDate(remote.saved_at)}</p> : null}
      <label className="form-field">下一步<textarea rows={3} maxLength={1000} value={input.note} disabled={busy} onChange={event => update({ note: event.target.value })} /></label>
      {attachments.length ? <label className="form-field">关联附件<select value={linked?.link.id || ''} disabled={busy}
        onChange={event => update({ link_id: event.target.value || null, page: '' })}>
        <option value="">不关联附件</option>
        {attachments.map(({link,file}) => <option key={link.id} value={link.id}>{attachmentName(file)}</option>)}
      </select></label> : null}
      {linked ? <label className="form-field">页码或定位<input maxLength={20} value={input.page} disabled={busy} onChange={event => update({ page: event.target.value })} /></label> : null}
      <div className="workflow-actions">
        {local ? <button type="button" className="text-link" disabled={busy} onClick={() => update({ note: local.note, page: local.page, link_id: local.link_id })}>使用本机记录</button> : null}
        {service.isDesktop && remote && input.note.trim() ? <button type="button" className="text-link" disabled={busy} onClick={() => void run(async () => {
          await service.saveAssignmentCheckpoint(assignmentId, currentInput())
          onLocalSaved()
          setFeedback('已保存到本机')
        })}>保存到本机</button> : null}
        {linked && canOpenAttachment(linked.file, service.isCloud) ? <button type="button" className="text-link" disabled={busy} onClick={() => void run(async () => {
          const result = await service.openFile(linked.file.id, linked.link.id, input.page)
          if (result.warning) setFeedback(result.warning)
        })}>打开附件</button> : null}
        {remote ? <button type="button" className="text-link danger-text" disabled={busy} onClick={() => {
          if (!window.confirm('清除其他设备可读取的云端续做位置？')) return
          void run(async () => { await service.deleteSharedCheckpoint(assignmentId); setRemote(null); setInput(blank); setFeedback('已清除云端位置') })
        }}>清除云端位置</button> : null}
      </div>
    </div> : null}
    {error ? <div role="alert"><InlineError>{error}</InlineError></div> : null}
    {feedback ? <p role="status" className="helper-text">{feedback}</p> : null}
  </Modal>
}
