import { useState } from 'react'
import type { RestorePreview } from './types'
import { service } from './service'
import { errorText, InlineError, Modal } from './ui'

export function RestoreBackupDialog({ preview, onClose, onRestored }: {
  preview: RestorePreview
  onClose: () => void
  onRestored: (message: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [outcome, setOutcome] = useState('')
  const restore = async () => {
    setBusy(true)
    setError('')
    try { const message = await service.restore(preview.token); setOutcome(message); onRestored(message) }
    catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }

  if (outcome) return <Modal title="恢复完成" onClose={onClose} footer={<button className="button button-primary" onClick={onClose}>完成</button>}>
    <p role="status" style={{ overflowWrap: 'anywhere' }}>{outcome}</p>
  </Modal>

  const total = preview.semesters.reduce((count, semester) => count + semester.assignments, 0)
  return <Modal title="预览数据库恢复" onClose={onClose} closeDisabled={busy} wide footer={<>
    <button className="button button-quiet" disabled={busy} onClick={onClose}>取消</button>
    <button className="button button-primary" disabled={busy} onClick={() => void restore()}>{busy ? '正在恢复…' : '确认替换数据库'}</button>
  </>}>
    <p>将用备份中的 {total} 项作业替换当前的 {preview.live_assignments} 项作业。确认后会先创建本机恢复点，并暂停本机同步。</p>
    <ul>{preview.semesters.map((semester, index) => <li key={index}>{semester.name}{semester.archived ? '（已归档）' : ''} · {semester.courses} 门课程 · {semester.assignments} 项作业</li>)}</ul>
    <p>{preview.files} 个文件引用，其中 {preview.unresolved_files} 个本机路径当前无法访问。学习文件保留在原位置。</p>
    {error ? <InlineError>{error}</InlineError> : null}
  </Modal>
}
