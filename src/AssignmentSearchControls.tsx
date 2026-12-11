import { useId, useState } from 'react'
import { Bookmark, ChevronDown, Trash2 } from 'lucide-react'
import type { Course, Semester } from './types'
import { Modal, errorText } from './ui'
import { DateInput } from './DateTimeField'
import { readSavedViews, sameCriteria, savedViewLimit, storeSavedViews } from './assignmentSearch'
import type { SavedAssignmentView, SearchCriteria, SearchScope } from './assignmentSearch'
import './assignmentSearch.css'

export function AssignmentSearchControls({ criteria, courses, semesters, semesterId, onScope, onApply }: {
  criteria: SearchCriteria
  courses: Course[]
  semesters: Semester[]
  semesterId: string
  onScope: (value: SearchScope) => void
  onApply: (value: SavedAssignmentView) => void
}) {
  const [views, setViews] = useState(readSavedViews)
  const [name, setName] = useState('')
  const [editing, setEditing] = useState(false)
  const [datesOpen, setDatesOpen] = useState(false)
  const dateFieldsId = useId()
  const [error, setError] = useState('')
  const matching = views.filter(view => sameCriteria(view, criteria))
  const [choice, setChoice] = useState('')
  const active = matching.find(view => view.id === choice) || matching[0]
  const availableCourses = courses.filter(course => criteria.semester === 'all' || course.semester_id === semesterId)
  const semesterNames = new Map(semesters.map(semester => [semester.id, semester.name]))
  const applyScope = (patch: Partial<SearchScope>) => {
    const { semester, course, from, to } = { ...criteria, ...patch }
    onScope({ semester, course, from, to })
  }
  const write = (next: SavedAssignmentView[]) => {
    try { storeSavedViews(next); setViews(next); setError(''); return true }
    catch (cause) { setError(`无法保存视图。 ${errorText(cause)}`); return false }
  }
  const save = () => {
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 40) { setError('请输入 1 至 40 个字符的视图名称。'); return }
    if (criteria.from && criteria.to && criteria.from > criteria.to) { setError('截止日期范围无效。'); return }
    const existing = views.find(view => view.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase())
    if (!existing && views.length >= savedViewLimit) { setError(`最多可保存 ${savedViewLimit} 个视图。`); return }
    if (existing && !window.confirm(`更新已保存视图「${existing.name}」的筛选条件？`)) return
    const item = { ...criteria, query: criteria.query.trim(), id: existing?.id || crypto.randomUUID(), name: trimmed }
    const next = existing ? views.map(view => view.id === existing.id ? item : view) : [...views, item]
    if (write(next)) { setChoice(item.id); setEditing(false) }
  }
  const hasDates = !!(criteria.from || criteria.to)
  return <div className="assignment-search-options" role="group" aria-label="作业搜索条件">
    <div className="assignment-search-grid">
      <select className="filter-control" aria-label="搜索学期范围" value={criteria.semester} onChange={event => {
        const semester = event.target.value === 'all' ? 'all' : 'current'
        const course = criteria.course && (semester === 'all' || courses.some(item => item.id === criteria.course && item.semester_id === semesterId)) ? criteria.course : ''
        applyScope({ semester, course })
      }}><option value="current">当前学期</option><option value="all">所有在读学期</option></select>
      <select className="filter-control" aria-label="搜索课程范围" value={availableCourses.some(course => course.id === criteria.course) ? criteria.course : ''} onChange={event => applyScope({ course: event.target.value })}>
        <option value="">所有课程</option>
        {availableCourses.map(course => <option value={course.id} key={course.id}>{course.name}{criteria.semester === 'all' ? ` · ${semesterNames.get(course.semester_id) || ''}` : ''}</option>)}
      </select>
      <button className="filter-control date-filter-toggle" type="button" aria-label={hasDates ? '截止日期（已筛选）' : undefined}
        aria-expanded={datesOpen} aria-controls={dateFieldsId} data-filtered={hasDates || undefined}
        onClick={() => setDatesOpen(open => !open)}>截止日期<ChevronDown size={15} aria-hidden="true" /></button>
      <button className="filter-control save-view-action" type="button" onClick={() => { setError(''); setName(active?.name || ''); setEditing(true) }}><Bookmark size={16} aria-hidden="true" />保存视图</button>
      <div className="assignment-search-date-fields" id={dateFieldsId} hidden={!datesOpen}>
        <label>从<DateInput label="起始日期" type="date" value={criteria.from} max={criteria.to || undefined} onChange={from => applyScope({ from })} /></label>
        <label>到<DateInput label="结束日期" type="date" value={criteria.to} min={criteria.from || undefined} onChange={to => applyScope({ to })} /></label>
        {hasDates ? <button className="filter-control" type="button" onClick={() => applyScope({ from: '', to: '' })}>清除日期</button> : null}
        {criteria.from && criteria.to && criteria.from > criteria.to ? <small role="alert">起始日期应早于或等于结束日期。</small> : null}
      </div>
    </div>
    {views.length ? <div className="assignment-saved-views">
      <select className="filter-control" aria-label="已保存视图" value={active?.id || ''} onChange={event => {
        const view = views.find(item => item.id === event.target.value)
        if (view) { setChoice(view.id); onApply(view) }
      }}><option value="" disabled>打开已保存视图</option>{views.map(view => <option value={view.id} key={view.id}>{view.name}</option>)}</select>
      {active ? <button type="button" className="filter-control filter-control-icon" aria-label={`删除视图 ${active.name}`} onClick={() => {
        if (window.confirm(`删除已保存视图「${active.name}」？`)) write(views.filter(view => view.id !== active.id))
      }}><Trash2 size={16} aria-hidden="true" /></button> : null}
    </div> : null}
    {!editing && error ? <p className="inline-error" role="alert">{error}</p> : null}
    {editing ? <Modal title="保存作业视图" onClose={() => setEditing(false)} footer={<>
      <button className="button button-quiet" type="button" onClick={() => setEditing(false)}>取消</button>
      <button className="button button-primary" type="submit" form="saved-assignment-view-form">保存</button>
    </>}><form id="saved-assignment-view-form" onSubmit={event => { event.preventDefault(); save() }}>
      <label className="form-field">名称<input value={name} maxLength={40} data-initial-focus onChange={event => setName(event.target.value)} placeholder="例如：本周待交" /></label>
      <p className="helper-text">保存在当前设备。选择「当前学期」时，视图会随学期切换。</p>
      {error ? <p className="inline-error" role="alert">{error}</p> : null}
    </form></Modal> : null}
  </div>
}
