import { getPlannedStart, plannedStartField } from './reminders'
import { deadlineLabel, deadlineTime, deadlineZone } from './deadline'
import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { AlertCircle, CheckCircle2, ChevronRight, Clock3, ExternalLink, File, FileText, History, Pencil, Plus, X } from 'lucide-react'
import { service } from './service'
import { webSync } from './sync/web'
import { attachmentName, attachmentLocation, attachmentHint, canOpenAttachment, readableFileName, isCloudReference, isDriveReference } from './filePresentation'
import { PrintFileActions } from './printing'
import { FileContextMenu } from './FileContextMenu'
import { roleLabels, statusLabels } from './types'
import type { WorkflowAction } from './assignmentWorkflow'
import type { Assignment, Course, FileAsset, FileHistoryEvent, FileLink, FileRole, ModuleDescriptor, Status } from './types'
import './assignmentList.css'
import './assignmentViews.css'

const SharedCheckpointDialog = lazy(() => import('./SharedCheckpointDialog'))
const AssignmentWorkflowPanel = lazy(() => import('./AssignmentWorkflowPanel'))

export function errorText(error: unknown) { return error instanceof Error ? error.message : String(error) }
export const fileName = readableFileName
export function dateLabel(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
}
export function fullDate(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
}
export function dueState(item: Assignment, now = Date.now()) {
  if (!item.due_at || item.status === 'submitted') return 'none'
  const diff = deadlineTime(item.due_at, deadlineZone(item)) - now
  if (diff <= 0) return 'overdue'
  if (diff < 86400000) return 'today'
  if (diff < 7 * 86400000) return 'soon'
  return 'later'
}
export function isOpen(item: Assignment) { return item.status !== 'submitted' }
export function urlIsSafe(value: string) { try { return ['http:', 'https:'].includes(new URL(value).protocol) } catch { return false } }

const dialogStack: HTMLElement[] = []
let originalBodyOverflow = ''
const focusableControls = 'button:not(:disabled), summary, [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

export function useDialogFocus(ref: RefObject<HTMLElement | null>, onClose: () => void) {
  const close = useRef(onClose)
  useLayoutEffect(() => { close.current = onClose }, [onClose])
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!dialogStack.length) {
      originalBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
    }
    dialogStack.push(dialog)
    const controls = () => Array.from(dialog.querySelectorAll<HTMLElement>(focusableControls)).filter(element => element.getClientRects().length && !element.closest('[inert]'))
    const focusFirst = () => (controls().find(control => control.hasAttribute('data-initial-focus')) || controls()[0] || dialog).focus({ preventScroll: true })
    const isTop = () => dialogStack.at(-1) === dialog
    const isMenu = (target: EventTarget | null) => target instanceof Element && !!target.closest('[role="menu"]')
    const keydown = (event: KeyboardEvent) => {
      if (!isTop() || event.defaultPrevented || event.isComposing || event.keyCode === 229 || isMenu(event.target)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close.current()
      } else if (event.key === 'Tab') {
        const items = controls()
        const first = items[0]
        const last = items.at(-1)
        const active = document.activeElement
        if (!first) { event.preventDefault(); dialog.focus(); return }
        if (event.shiftKey && (active === first || !dialog.contains(active))) {
          event.preventDefault(); last?.focus()
        } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
          event.preventDefault(); first.focus()
        }
      }
    }
    const focusin = (event: FocusEvent) => {
      if (isTop() && event.target instanceof Node && !dialog.contains(event.target) && !isMenu(event.target)) focusFirst()
    }
    document.addEventListener('keydown', keydown)
    document.addEventListener('focusin', focusin)
    focusFirst()
    return () => {
      const wasTop = isTop()
      const index = dialogStack.indexOf(dialog)
      if (index !== -1) dialogStack.splice(index, 1)
      document.removeEventListener('keydown', keydown)
      document.removeEventListener('focusin', focusin)
      if (!dialogStack.length) document.body.style.overflow = originalBodyOverflow
      if (wasTop && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    }
  }, [ref])
}

export function Modal({ title, onClose, children, footer, wide = false, closeDisabled = false, className = '' }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; closeDisabled?: boolean; className?: string }) {
  const dialogRef = useRef<HTMLElement>(null)
  const closeModal = () => { if (!closeDisabled) onClose() }
  useDialogFocus(dialogRef, closeModal)
  return createPortal(<div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) closeModal() }}>
    <section ref={dialogRef} tabIndex={-1} className={`modal ${wide ? 'modal-wide' : ''} ${className}`} role="dialog" aria-modal="true" aria-label={title}>
      <header className="modal-header"><h2>{title}</h2><button className="icon-button glass-control" disabled={closeDisabled} onClick={closeModal} aria-label="关闭"><X size={19} /></button></header>
      <div className="modal-body">{children}</div>
      {footer ? <footer className="modal-footer">{footer}</footer> : null}
    </section>
  </div>, document.body)
}

export function AssignmentMobileSummary({ course, status, due, overdue = false, extra }: { course: string; status: ReactNode; due: string; overdue?: boolean; extra?: ReactNode }) {
  return <div className="assignment-mobile-summary">{course || extra ? <span className="assignment-card-course">{course}{extra ? <span className="assignment-card-extra">{course ? ' · ' : null}{extra}</span> : null}</span> : null}<div className="assignment-card-meta"><span className={`assignment-card-due ${overdue ? 'date-overdue' : ''}`}>{due}</span><span className="assignment-card-state">{status}</span></div><ChevronRight className="assignment-card-chevron" size={16} aria-hidden="true" /></div>
}

function moveAssignmentFocus(event: ReactKeyboardEvent<HTMLButtonElement>) {
  if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const { key } = event
  if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return
  const list = event.currentTarget.closest('tbody')?.querySelectorAll<HTMLButtonElement>('.assignment-title-button')
  if (!list?.length) return
  const current = Array.from(list).indexOf(event.currentTarget)
  const target = key === 'Home' ? 0 : key === 'End' ? list.length - 1 : current + (key === 'ArrowUp' ? -1 : 1)
  event.preventDefault()
  list[target]?.focus()
}

export function AssignmentTable({ items, courses, selectedId, onSelect, filesFor, groupRows = [], groupLabels = {}, semesters, searchMatches, sortByStart = false, mode = 'assignments', emptyFiltered = false, onResetFilters }: { items: Assignment[]; courses: Course[]; selectedId: string; onSelect: (id: string, opener?: HTMLElement | null) => void; filesFor: (id: string) => number; groupRows?: { id:string; sortAt:string|null; node:ReactNode }[]; groupLabels?: Record<string, string>; semesters?: Map<string, string>; searchMatches?: Map<string, string>; sortByStart?: boolean; mode?: 'assignments' | 'plans'; emptyFiltered?: boolean; onResetFilters?: () => void }) {
  const courseNames = new Map(courses.map(course => {
    const semester = semesters?.get(course.semester_id)
    return [course.id, semester ? `${course.name} · ${semester}` : course.name]
  }))
  const sortAt = (item: Assignment) => (sortByStart ? getPlannedStart(item) : item.due_at) || '9999'
  const sortedItems = useMemo(() => {
    if (sortByStart) return [...items].sort((a, b) => (getPlannedStart(a) || '9999').localeCompare(getPlannedStart(b) || '9999'))
    return items.map(item => ({ item, time: deadlineTime(item.due_at, deadlineZone(item)) }))
      .sort((a, b) => a.time - b.time || a.item.title.localeCompare(b.item.title)).map(row => row.item)
  }, [items, sortByStart])
  const listKey = useMemo(() => JSON.stringify(sortedItems.map(item => item.id)), [sortedItems])
  const [shown, setShown] = useState({ key: listKey, count: 100 })
  if (shown.key !== listKey) setShown({ key: listKey, count: 100 })
  const count = shown.key === listKey ? shown.count : 100
  // Keep a selected assignment visible even when it lies beyond the current page.
  const visibleItems = sortedItems.filter((item, index) => index < count || item.id === selectedId)
  const rows = [...visibleItems.map(item => {
    const course = courseNames.get(item.course_id) || '未分类课程'
    const fileCount = filesFor(item.id)
    const match = searchMatches?.get(item.id)
    const seriesTitle = groupLabels[item.id]
    const overdue = dueState(item) === 'overdue'
    const status = <span className={`status status-${item.status}`}>{statusLabels[item.status]}</span>
    const selected = selectedId === item.id
    return { key: `assignment-${item.id}`, sortAt: sortAt(item), node:
      <tr className={`assignment-row ${selected ? 'selected' : ''}`} onClick={event => {
        const opener = event.currentTarget.querySelector('button')
        opener?.focus({ preventScroll: true })
        onSelect(item.id, opener)
      }}>
        <td>
          <button type="button" className="table-title assignment-title-button" aria-current={selected || undefined} aria-label={`打开作业：${item.title}`}
            onKeyDown={service.isDesktop ? moveAssignmentFocus : undefined}>
            <FileText size={18} strokeWidth={1.8} aria-hidden="true" />
            <span>{item.title}{seriesTitle ? <small className="assignment-series-label" title={`周期作业 · ${seriesTitle}`}>{seriesTitle}</small> : null}</span>
          </button>
          {sortByStart ? <small className="assignment-search-match">计划开始 {fullDate(getPlannedStart(item))}</small> : null}
          {match ? <small className="assignment-search-match" title={match}>匹配：{match}</small> : null}
          <AssignmentMobileSummary course={course} status={status} due={item.due_at ? deadlineLabel(item.due_at, 0, deadlineZone(item), false) : '未设截止时间'} overdue={overdue} extra={seriesTitle ? '周期作业' : fileCount ? `${fileCount} 个附件` : undefined} />
        </td>
        <td title={course}>{course}</td>
        <td><span className={overdue ? 'date-overdue' : ''}>{item.due_at ? deadlineLabel(item.due_at, 0, deadlineZone(item), false) : '—'}</span></td>
        <td>{status}</td>
        <td>{item.submission_label || <span className="muted">—</span>}</td>
        <td>{fileCount ? `${fileCount} 个文件` : <span className="muted">—</span>}</td>
        <td><ChevronRight size={16} aria-hidden="true" /></td>
      </tr>,
    }
  }), ...groupRows.map(row => ({key:`group-${row.id}`,sortAt:row.sortAt||'9999',node:row.node}))]
  if (groupRows.length) rows.sort((a,b)=>a.sortAt.localeCompare(b.sortAt))
  return <div className="assignment-table-wrap"><table className="assignment-table"><thead><tr><th scope="col">{mode === 'plans' ? '计划' : '作业'}</th><th scope="col">课程</th><th scope="col">{mode === 'plans' ? '下次截止' : '截止时间'}</th><th scope="col">状态</th><th scope="col">{mode === 'plans' ? '完成进度' : '提交位置'}</th><th scope="col">文件</th><th aria-label="打开详情" /></tr></thead><tbody>{rows.map(row => <Fragment key={row.key}>{row.node}</Fragment>)}</tbody></table>{count < sortedItems.length ? <div className="assignment-list-more"><span>已显示 {visibleItems.length} / {sortedItems.length} 项</span><button type="button" onClick={() => setShown({ key: listKey, count: count + 100 })}>显示更多</button></div> : null}{rows.length === 0 ? <div className="empty-list"><CheckCircle2 size={26} aria-hidden="true" /><strong>{emptyFiltered ? '没有符合条件的作业' : '这里还没有作业'}</strong>{emptyFiltered ? <button className="button button-quiet" type="button" onClick={onResetFilters}>查看全部作业</button> : null}</div> : null}</div>
}

function LinkedFile({ link, file, printModules, onEdit, onRename, onRelink }: { link: FileLink; file?: FileAsset; printModules: ModuleDescriptor[]; onEdit: () => void; onRename: () => void; onRelink: () => void }) {
  const drive = isDriveReference(file)
  const missing = !!file?.missing && !drive
  const canRelink = service.isDesktop && missing
  const openable = canOpenAttachment(file, service.isCloud)
  const hint = file ? attachmentHint(file, service.isCloud) : ''
  const open = () => {
    if (!file || !openable) return
    void service.openFile(file.id, link.id).then(result => {
      if (result.warning) window.alert(result.warning)
    }).catch(error => window.alert(`打开文件失败：${errorText(error)}`))
  }
  return <PrintFileActions file={drive ? undefined : file} modules={drive ? [] : printModules} renderActions={actions =>
    <FileContextMenu
      menuItems={<>{!drive ? <button role="menuitem" disabled={!service.isDesktop || !file || missing} onClick={onRename} title={!service.isDesktop ? '桌面专属' : undefined}><FileText size={16} />统一命名</button> : null}{drive ? null : actions}</>}
      file={drive ? undefined : file}
      className={`linked-file ${missing && file && !isCloudReference(file.path) ? 'linked-file-missing' : ''}`}
    >
      <div className="file-glyph"><File size={18} /></div>
      <div className="linked-file-info">
        <button className="text-link file-name-link" onClick={open} disabled={!openable} title={hint || (file ? attachmentName(file) : undefined)}>
          <span>{file ? attachmentName(file) : '未知文件'}</span>{openable ? <ExternalLink size={13} /> : null}
        </button>
        <small>{roleLabels[link.role]}{link.page ? ` · 第 ${link.page} 页` : ''}{link.chapter ? ` · ${link.chapter}` : ''}{link.problem ? ` · 第 ${link.problem} 题` : ''}</small>
        {hint ? <span className="muted">{hint}</span> : null}
        {canRelink ? <button type="button" className="text-link" onClick={onRelink}>关联本机文件</button> : null}
      </div>
      <div className="file-actions"><button className="icon-button tiny" onClick={onEdit} title="编辑关联"><Pencil size={15} /></button></div>
    </FileContextMenu>
  } />
}

export function AssignmentDetail({ item, course, links, files, fileHistory, onEdit, onDelete, onAddFile, onEditLink, onRename, onStatus, onRelink, printModules, onClose, addon, onWorkflowChanged }: { item: Assignment; course?: Course; links: FileLink[]; files: FileAsset[]; fileHistory: FileHistoryEvent[]; onEdit: () => void; onDelete?: () => void; onAddFile: (role: FileRole) => void; onEditLink: (link: FileLink) => void; onRename: (link: FileLink) => void; onStatus: (status: Status) => void | Promise<void>; onRelink: (file: FileAsset) => void; printModules: ModuleDescriptor[]; onClose?: () => void; addon?: ReactNode; onWorkflowChanged: () => Promise<void> }) {
  const [checkpointRevision, setCheckpointRevision] = useState(0)
  const [workflowAction, setWorkflowAction] = useState<{ assignmentId: string; action: WorkflowAction } | null>(null)
  const commandBar = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const bar = commandBar.current
    const viewport = bar?.parentElement
    if (!bar || !viewport) return
    const measure = () => viewport.style.setProperty('--detail-command-height', `${bar.getBoundingClientRect().height}px`)
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    measure()
    return () => observer.disconnect()
  }, [])
  const [statusUpdates, setStatusUpdates] = useState<Record<string, { error?: string }>>({})
  const statusInFlight = useRef(new Set<string>())
  const update = statusUpdates[item.id]
  const statusBusy = !!update && update.error === undefined
  const statusError = update?.error
  const changeStatus = async (status: Status) => {
    const assignmentId = item.id
    if (statusInFlight.current.has(assignmentId)) return
    statusInFlight.current.add(assignmentId)
    setStatusUpdates(current => ({ ...current, [assignmentId]: {} }))
    let failure: string | undefined
    try { await onStatus(status) }
    catch (error) { failure = errorText(error) }
    finally {
      statusInFlight.current.delete(assignmentId)
      setStatusUpdates(current => {
        const next = { ...current }
        if (failure !== undefined) next[assignmentId] = { error: failure }
        else delete next[assignmentId]
        return next
      })
    }
  }
  const filesById = new Map<string, FileAsset>()
  for (const file of files) if (!filesById.has(file.id)) filesById.set(file.id, file)
  const linksByRole: Record<FileRole, FileLink[]> = { prompt: [], reference: [], solution: [] }
  const currentRoles = new Map<string, FileRole>()
  for (const link of links) {
    linksByRole[link.role].push(link)
    if (!currentRoles.has(link.file_id)) currentRoles.set(link.file_id, link.role)
  }
  const fileRow = (link: FileLink) => {
    const file = filesById.get(link.file_id)
    return <LinkedFile key={link.id} link={link} printModules={printModules} file={file} onEdit={() => onEditLink(link)} onRename={() => onRename(link)} onRelink={() => { if (file) onRelink(file) }} />
  }
  const [expandedHistoryId, setExpandedHistoryId] = useState('')
  const historyOpen = expandedHistoryId === item.id
  const [desktopHistory, setDesktopHistory] = useState<{ id: string; links: FileLink[]; items: FileHistoryEvent[]; error?: string } | null>(null)
  const [historyRetry, setHistoryRetry] = useState(0)
  const desktopHistoryReady = desktopHistory?.id === item.id && desktopHistory.links === links
  useEffect(() => {
    if (!service.isDesktop || !historyOpen) return
    let active = true
    void service.assignmentFileHistory(item.id).then(
      items => { if (active) setDesktopHistory({ id: item.id, links, items }) },
      error => { if (active) setDesktopHistory({ id: item.id, links, items: [], error: errorText(error) }) },
    )
    return () => { active = false }
  }, [item.id, links, historyOpen, historyRetry])
  const historyEvents = service.isDesktop ? (desktopHistoryReady ? desktopHistory.items : []) : fileHistory
  const historyLabels: Record<string,string> = { tracking_started:'开始追踪', content_changed:'文件内容变化', linked:'关联文件', link_updated:'更新关联', unlinked:'取消关联', common_added:'设为常用文件', common_updated:'更新常用文件', common_removed:'取消常用文件', relocated:'重新定位', renamed:'文件改名', rename_undone:'撤回改名' }
  const historicRoles = new Map<string, FileRole | 'other'>()
  if (historyOpen) for (const event of historyEvents) {
    if (event.assignment_id !== item.id || !event.details.includes('角色：') || historicRoles.has(event.file_id)) continue
    const details = event.details
    historicRoles.set(event.file_id, details.includes('我的解答') ? 'solution' : details.includes('教材参考') ? 'reference' : details.includes('题目材料') ? 'prompt' : 'other')
  }
  const historyGroups: { key: string; label: string; events: FileHistoryEvent[] }[] = [
    { key:'solution', label:'我的解答', events:[] },
    { key:'materials', label:'题目与参考', events:[] },
    { key:'other', label:'其他文件', events:[] },
  ]
  if (historyOpen) for (const event of historyEvents) {
    const role = currentRoles.get(event.file_id) || historicRoles.get(event.file_id) || 'other'
    historyGroups[role === 'solution' ? 0 : role === 'prompt' || role === 'reference' ? 1 : 2].events.push(event)
  }
  const nonEmptyHistoryGroups = historyGroups.filter(group => group.events.length)
  const submissionUrl = urlIsSafe(item.submission_url) ? item.submission_url : ''
  return <section className="detail-panel"><div className="detail-heading"><div className="detail-title-row">
    <div className="detail-title"><div className="detail-icon"><FileText size={24} /></div><div><h2>{item.title}</h2><p>{course?.name || '未匹配课程'}</p></div></div>
    {onClose ? <button className="icon-button detail-close" type="button" onClick={onClose} title="关闭详情" aria-label="关闭详情"><X size={17} aria-hidden="true" /></button> : null}
  </div></div>
  <div className="detail-viewport" data-native-overlap>
    <div className="detail-command-bar" ref={commandBar} data-native-fixed data-native-context={item.id}>
      <div className="detail-actions">
        <select data-native-control="detail-status" data-native-opaque className={`status-select status-${item.status}`} value={item.status} disabled={statusBusy} aria-busy={statusBusy} onChange={event => void changeStatus(event.target.value as Status)} aria-label="作业状态">
          {Object.entries(statusLabels).map(([key, value]) => <option value={key} key={key}>{value}</option>)}
        </select>
        {item.status === 'done' && submissionUrl ? <button type="button" className="button button-primary" data-native-control="detail-submit" data-native-tint="accent" onClick={() => { void service.openUrl(submissionUrl).catch(error => window.alert(`打开提交链接失败：${errorText(error)}`)) }}>打开提交平台</button> : null}
        <select className="detail-menu detail-add" data-native-control="detail-add" data-native-pull-down data-native-tint="accent"
          aria-label="添加附件" value="" onChange={event => {
            const role = event.currentTarget.value
            if (role === 'prompt' || role === 'solution') onAddFile(role)
          }}>
          <option value="" disabled>添加附件</option><option value="prompt">添加材料…</option><option value="solution">添加解答…</option>
        </select>
        {item.status === 'done' ? <button type="button" className="button button-quiet" data-native-control="detail-mark-submitted" disabled={statusBusy} onClick={() => void changeStatus('submitted')}>标为已提交</button> : null}
        <button className="button button-quiet detail-secondary detail-web-action" onClick={onEdit}><Pencil size={16} />编辑</button>
        <select className="detail-menu detail-more" data-native-control="detail-more" data-native-pull-down
          aria-label="更多作业操作" value="" onChange={event => {
            const action = event.currentTarget.value
            if (action === 'edit') onEdit()
            if (action === 'delete') onDelete?.()
            if (action === 'ready') void changeStatus('done')
            if (action === 'submission' || action === 'revision' || action === 'checkpoint' || action === 'shared-checkpoint') {
              setWorkflowAction({ assignmentId: item.id, action })
            }
          }}>
          <option value="" disabled>更多</option>
          {(item.status === 'todo' || item.status === 'doing') && !statusBusy ? <option value="ready">标为待提交</option> : null}
          <option value="edit">编辑作业…</option>
          {!service.isCloud ? <>
            <option value="submission">提交检查…</option>
            <option value="revision">公告修订…</option>
            <option value="checkpoint">续做位置…</option>
          </> : null}
          {service.isDesktop || service.isCloud && webSync.supportsSharedCheckpoint ? <option value="shared-checkpoint">跨设备续做…</option> : null}
          {onDelete ? <option value="delete">移入回收站</option> : null}
        </select>
      </div>
    </div>
    <div className="detail-body" key={item.id} data-native-scroll-under>{statusBusy ? <span className="detail-saving" role="status">保存中…</span> : null}{statusError ? <InlineError>{statusError}</InlineError> : null}
    <div className="detail-columns"><div className="detail-column"><h3>截止与提交</h3><div className="detail-field"><Clock3 size={18} /><div><small>截止时间</small><span>{item.due_at ? `${deadlineLabel(item.due_at, 0, deadlineZone(item), false, true)}（${deadlineZone(item)}）` : '—'}{dueState(item) === 'overdue' ? <em className="danger-text overdue-label">已逾期</em> : null}</span></div></div><div className="detail-field"><ExternalLink size={18} /><div><small>提交到</small>{item.submission_url && urlIsSafe(item.submission_url) ? <button className="text-link" onClick={() => { void service.openUrl(item.submission_url).catch(error => window.alert(`打开提交链接失败：${errorText(error)}`)) }}>{item.submission_label || '前往提交'}<ExternalLink size={14} /></button> : <span>{item.submission_label || '—'}</span>}</div></div>{item.submission_notes ? <div className="detail-field"><FileText size={18} /><div><small>提交要求</small><span>{item.submission_notes}</span></div></div> : null}
    {!service.isCloud ? <Suspense fallback={null}>
      <AssignmentWorkflowPanel key={item.id + ":" + checkpointRevision} item={item} links={links} files={files} onAssignmentChanged={onWorkflowChanged}
        action={workflowAction?.assignmentId === item.id && workflowAction.action !== 'shared-checkpoint' ? workflowAction.action : null} onCloseAction={() => setWorkflowAction(null)} />
    </Suspense> : null}
    </div>
      {links.length ? <>
        <section className="detail-column" data-empty-attachment={!linksByRole.prompt.length && !linksByRole.reference.length || undefined}>
          <h3>题目材料</h3>
          {[...linksByRole.prompt, ...linksByRole.reference].map(fileRow)}
          {!linksByRole.prompt.length && !linksByRole.reference.length ? <p className="detail-empty">尚未关联题目或教材</p> : null}
          <button type="button" className="add-inline" onClick={() => onAddFile('prompt')}><Plus size={16} aria-hidden="true" />添加材料</button>
        </section>
        <section className="detail-column" data-empty-attachment={!linksByRole.solution.length || undefined}>
          <h3>我的解答</h3>
          {linksByRole.solution.map(fileRow)}
          {!linksByRole.solution.length ? <p className="detail-empty">尚未关联解答文件</p> : null}
          <button type="button" className="add-inline" onClick={() => onAddFile('solution')}><Plus size={16} aria-hidden="true" />添加解答</button>
        </section>
      </> : <div className="detail-column">
        <h3>附件</h3>
        <p className="detail-empty">尚未添加题目材料或解答</p>
        <div className="detail-add-actions">
          <button type="button" className="add-inline" onClick={() => onAddFile('prompt')}><Plus size={16} aria-hidden="true" />添加材料</button>
          <button type="button" className="add-inline" onClick={() => onAddFile('solution')}><Plus size={16} aria-hidden="true" />添加解答</button>
        </div>
      </div>}
    </div>
    {addon}
    {getPlannedStart(item) ? <div className="detail-notes"><h3>计划开始时间</h3><p>{fullDate(getPlannedStart(item))}</p></div> : null}
    {item.description ? <div className="detail-notes"><h3>作业说明</h3><p>{item.description}</p></div> : null}{Object.keys(item.custom_fields || {}).some(key => key !== plannedStartField) ? <div className="detail-notes"><h3>自定义字段</h3><dl className="custom-detail-list">{Object.entries(item.custom_fields).map(([key,value]) => <div key={key}><dt>{key}</dt><dd>{value || "—"}</dd></div>)}</dl></div> : null}
    {!service.isCloud ? <Suspense fallback={null}>
      <AssignmentWorkflowPanel key={checkpointRevision} item={item} links={links} files={files} onAssignmentChanged={onWorkflowChanged}
        action={workflowAction?.assignmentId === item.id && workflowAction.action !== 'shared-checkpoint' ? workflowAction.action : null} onCloseAction={() => setWorkflowAction(null)} />
    </Suspense> : null}
    {workflowAction?.assignmentId === item.id && workflowAction.action === 'shared-checkpoint' ? <Suspense fallback={null}>
      <SharedCheckpointDialog assignmentId={item.id} links={links} files={files} onClose={() => setWorkflowAction(null)} onLocalSaved={() => setCheckpointRevision(value => value + 1)} />
    </Suspense> : null}
    {service.isDesktop || fileHistory.length > 0 ? <details className="assignment-file-history" open={historyOpen} onToggle={event => setExpandedHistoryId(event.currentTarget.open ? item.id : '')}><summary><History size={16} /><span>作业文件历史</span><em>{!service.isDesktop || desktopHistoryReady && !desktopHistory.error ? `${historyEvents.length} 条` : ''}</em></summary>{historyOpen ? (
      service.isDesktop && !desktopHistoryReady ? <p className="history-empty" role="status">正在读取文件历史…</p> :
      service.isDesktop && desktopHistory?.error ? <div className="history-empty"><InlineError>{desktopHistory.error}</InlineError><button type="button" className="button button-quiet" onClick={() => { setDesktopHistory(null); setHistoryRetry(value => value + 1) }}>重试</button></div> :
      nonEmptyHistoryGroups.length ? <div className="assignment-history-groups">{nonEmptyHistoryGroups.map(group => <section key={group.key}><h4>{group.label}</h4>{group.events.slice(0,30).map(event => { const asset = filesById.get(event.file_id); return <div className="assignment-history-row" key={event.id}><span className={`file-history-dot event-${event.event_type}`} /><div><div><strong>{historyLabels[event.event_type] || event.event_type}</strong><time>{fullDate(event.occurred_at)}</time></div><button className="assignment-history-file" title={asset ? attachmentLocation(asset) : fileName(event.path)} disabled={!canOpenAttachment(asset, service.isCloud)} onClick={() => { if (asset) void service.openFile(asset.id).catch(error => window.alert(`打开文件失败：${errorText(error)}`)) }}>{asset ? attachmentName(asset) : fileName(event.path)}</button>{event.details ? <small>{event.details}</small> : null}</div></div> })}</section>)}</div> : <div className="history-empty">尚无文件历史；关联解答或题目文件后会开始记录。</div>) : null}</details> : null}{item.source_name || item.source_text ? <details className="source-detail"><summary>来源内容 {item.source_name ? `· ${item.source_name}` : ''}</summary><p>{item.source_text || '没有保存来源原文'}</p></details> : null}</div></div></section>
}

export function InlineError({ children }: { children: ReactNode }) { return <div className="inline-error"><AlertCircle size={16} />{children}</div> }
