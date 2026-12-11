import { useEffect, useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { service } from './service'
import { errorText, fullDate, InlineError, Modal } from './ui'
import type { Course, TrashedAssignment } from './types'
import './assignmentTrash.css'

export function AssignmentTrashDialog({ courses, onClose, onChanged }: {
  courses: Course[]
  onClose: () => void
  onChanged: () => Promise<void>
}) {
  const [rows, setRows] = useState<TrashedAssignment[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let active = true
    void service.listTrashedAssignments().then(entries => {
      if (active) setRows(entries.sort((left, right) => right.trashed_at.localeCompare(left.trashed_at)))
    }, reason => { if (active) setError(errorText(reason)) })
    return () => { active = false }
  }, [revision])

  const act = async (row: TrashedAssignment, purge: boolean) => {
    if (purge && !window.confirm(`彻底删除「${row.title}」？作业和关联记录将无法恢复。`)) return
    setBusy(row.id)
    setError('')
    try {
      if (purge) await service.purgeTrashedAssignment(row.id)
      else await service.restoreTrashedAssignment(row.id)
      setRows(current => current?.filter(item => item.id !== row.id) ?? null)
      await onChanged()
    } catch (reason) { setError(errorText(reason)) }
    finally { setBusy('') }
  }

  return <Modal title="作业回收站" className="assignment-trash-dialog" onClose={onClose} closeDisabled={!!busy} footer={
    <button type="button" className="button button-quiet" onClick={onClose} disabled={!!busy}>关闭</button>
  }>
    {error ? <div role="alert"><InlineError>{error}</InlineError>
      {rows === null ? <button type="button" className="text-link" onClick={() => { setError(''); setRevision(value => value + 1) }}>重试</button> : null}
    </div> : null}
    {rows === null && !error ? <p role="status">正在读取回收站…</p> : null}
    {rows?.length ? <ul className="assignment-trash-list">{rows.map(row => <li key={row.id}>
      <div><strong>{row.title}</strong><small>{courses.find(course => course.id === row.course_id)?.name || '原课程'} · {fullDate(row.trashed_at)}</small></div>
      <div className="assignment-trash-actions">
        <button type="button" className="text-link" aria-label={`恢复 ${row.title}`} disabled={!!busy} onClick={() => void act(row, false)}><RotateCcw size={15} aria-hidden="true" />恢复</button>
        <button type="button" className="icon-button danger-hover" aria-label={`彻底删除 ${row.title}`} title="彻底删除" disabled={!!busy} onClick={() => void act(row, true)}><Trash2 size={16} aria-hidden="true" /></button>
      </div>
    </li>)}</ul> : rows && <p className="helper-text">回收站为空。</p>}
  </Modal>
}
