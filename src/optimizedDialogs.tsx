import { deadlineZone, deadlineZoneField, defaultDeadlineZone, validDeadlineZone } from './deadline'
import { DateTimeField } from './DateTimeField'
import { moveListFocus } from './listNavigation'
import { DriveFilePicker } from './drive/DriveControls'
import { relativeCoursePath, parentCoursePath, coursePickerPath } from './filePaths'
import { useEffect, useId, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, ChevronDown, File, FilePlus2, Folder, FolderOpen, Search, Trash2, X } from 'lucide-react'
import { service } from './service'
import { attachmentName, isCloudReference, isDriveReference } from './filePresentation'
import { roleLabels, statusLabels } from './types'
import type { Assignment, Course, DirectoryEntry, FileAsset, FileLink, FileRole, NamingInput, RenamePreview, Snapshot, Status } from './types'
import { errorText, fileName, InlineError, Modal, useDialogFocus } from './ui'
import { getPlannedStart, plannedStartField, withPlannedStart } from './reminders'
import { useCourseTemplate } from './courseReuseModel'

function RecentInput({ label, value, onChange, suggestions, placeholder, multiline = false, initialFocus = false }: { label: string; value: string; onChange: (v: string) => void; suggestions: string[]; placeholder?: string; multiline?: boolean; initialFocus?: boolean }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const fieldId = useId()
  const listId = useId()
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  return <div className="form-field recent-field" ref={root}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
    onKeyDown={event => {
      if (!open || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        root.current?.querySelector<HTMLButtonElement>('.recent-toggle')?.focus()
      } else if (event.key === 'ArrowDown' && event.target === root.current?.querySelector('.recent-toggle')) {
        event.preventDefault()
        root.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus()
      }
    }}>
    <label htmlFor={fieldId}>{label}</label>
    <div className="recent-control">
      {multiline ? <textarea id={fieldId} rows={2} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} /> : <input id={fieldId} data-initial-focus={initialFocus || undefined} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} />}
      {suggestions.length ? <button type="button" className="recent-toggle" onClick={() => setOpen(current => !current)} aria-label={`选择曾用${label}`} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}><ChevronDown size={15} />曾用</button> : null}
    </div>
    {open ? <div className="recent-options" role="listbox" id={listId} aria-label={`曾用${label}`}>
      {suggestions.map(option => <button type="button" role="option" aria-selected={value === option} key={option} title={option}
        onKeyDown={event => moveListFocus(event, '.recent-options', '[role="option"]')}
        onClick={() => { onChange(option); setOpen(false); document.getElementById(fieldId)?.focus() }}>{option}</button>)}
    </div> : null}
  </div>
}

export function AssignmentEditor({ initial, courses, semesterNames, recentValues, onClose, onSave }: { initial: Assignment; courses: Course[]; semesterNames: Map<string, string>; recentValues: Snapshot['recent_values']; onClose: () => void; onSave: (item: Assignment) => Promise<void> }) {
  const [item, setItem] = useState(initial)
  const draftId = useRef(initial.id)
  const [zone, setZone] = useState(() => deadlineZone(initial))
  const [plannedStart, setPlannedStart] = useState(() => getPlannedStart(initial))
  const [fieldRows, setFieldRows] = useState(() => Object.entries(initial.custom_fields || {}).filter(([key]) => key !== plannedStartField && key !== deadlineZoneField).map(([key,value]) => ({ key,value })))
  const [changedSubmission, setChangedSubmission] = useState<Partial<Record<'submission_label' | 'submission_url' | 'submission_notes', boolean>>>({})
  const { template, loading: templateLoading, error: templateError } = useCourseTemplate(item.course_id, !initial.id)
  const submission = {
    submission_label: changedSubmission.submission_label || item.submission_label ? item.submission_label : template?.submission_label || '',
    submission_url: changedSubmission.submission_url || item.submission_url ? item.submission_url : template?.submission_url || '',
    submission_notes: changedSubmission.submission_notes || item.submission_notes ? item.submission_notes : [template?.submission_notes, template?.naming_notes].filter(Boolean).join('\n'),
  }
  const fieldLimit = 40 - Number(!!plannedStart) - Number(zone !== defaultDeadlineZone)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const update = (patch: Partial<Assignment>) => setItem(current => ({ ...current, ...patch }))
  const changeSubmission = (field: keyof typeof submission, value: string) => {
    setChangedSubmission(previous => ({ ...previous, [field]: true }))
    update({ [field]: value })
  }
  const save = async () => {
    setBusy(true); setError('')
    try {
      const keys = fieldRows.map(row => row.key.trim()).filter(Boolean)
      if (new Set(keys).size !== keys.length) throw new Error('自定义字段的名称不能重复')
      if (keys.includes(plannedStartField) || keys.includes(deadlineZoneField)) throw new Error('请使用表单内的日期和时区控件')
      if (!validDeadlineZone(zone)) throw new Error('请输入有效的 IANA 时区，例如 Asia/Shanghai')
      if (keys.length > fieldLimit) throw new Error(`当前最多可填写 ${fieldLimit} 个自定义字段`)
      if (fieldRows.some(row => !row.key.trim() && row.value.trim())) throw new Error('请填写自定义字段名称')
      const due = item.due_at === initial.due_at ? item.due_at : item.due_at ? `${item.due_at.slice(0, 16)}:00` : null
      const start = plannedStart ? `${plannedStart.slice(0, 16)}:00` : null
      if (start && !Number.isFinite(new Date(start).getTime())) throw new Error('计划开始时间无效')
      const fields = Object.fromEntries(fieldRows.filter(row => row.key.trim()).map(row => [row.key.trim(), row.value]))
      if (zone !== defaultDeadlineZone) fields[deadlineZoneField] = zone
      draftId.current ||= crypto.randomUUID()
      await onSave({ ...item, ...submission, id: draftId.current, due_at: due, custom_fields: withPlannedStart(fields, start) })
    } catch (e) { setError(errorText(e)) }
    finally { setBusy(false) }
  }
  const dirty = item !== initial || zone !== deadlineZone(initial) || plannedStart !== getPlannedStart(initial) ||
    JSON.stringify(fieldRows) !== JSON.stringify(Object.entries(initial.custom_fields || {}).filter(([key]) => key !== plannedStartField && key !== deadlineZoneField).map(([key, value]) => ({ key, value })))
  const close = () => { if (!busy && (!dirty || window.confirm('要丢弃这次尚未保存的修改吗？'))) onClose() }
  return <Modal title={item.id ? '编辑作业' : '新建作业'} onClose={close} closeDisabled={busy} wide footer={<><button className="button button-quiet" disabled={busy} onClick={close}>取消</button><button className="button button-primary" disabled={!item.title.trim() || !item.course_id || busy || templateLoading} onClick={save}>{busy ? '保存中…' : '保存作业'}</button></>}>
    <fieldset className="assignment-editor dialog-fields" disabled={busy}>
      <div className="form-grid">
        <div className="span-2"><RecentInput initialFocus label="作业标题" value={item.title} onChange={title => update({ title })} suggestions={recentValues.title || []} placeholder="例如：第 3 次习题" /></div>
        <label className="form-field">课程<select value={item.course_id} onChange={e => update({ course_id: e.target.value })}><option value="">选择课程</option>{courses.map(c => <option key={c.id} value={c.id}>{[c.name, c.code, semesterNames.get(c.semester_id)].filter(Boolean).join(' · ')}</option>)}</select></label>
        <DateTimeField label="截止时间" value={item.due_at} onChange={due_at => update({ due_at })} />
        <label className="form-field">截止时区<input value={zone} onChange={event => setZone(event.target.value)} list="assignment-time-zones" /><datalist id="assignment-time-zones">{['Asia/Shanghai', 'Asia/Tokyo', 'America/Los_Angeles', 'America/New_York', 'Europe/London', 'UTC'].map(zone => <option key={zone} value={zone} />)}</datalist></label>
        <DateTimeField label="计划开始时间" value={plannedStart} onChange={setPlannedStart} />
      </div>
      {templateError ? <p className="helper-text" role="status">{templateError}</p> : null}
      <details className="editor-more" open={!!(initial.submission_label || initial.submission_url || initial.submission_notes || Object.values(template || {}).some(Boolean))}>
        <summary>提交信息<ChevronDown size={16}/></summary>
        <div className="form-grid">
          <RecentInput label="提交平台" value={submission.submission_label} onChange={value => changeSubmission('submission_label', value)} suggestions={recentValues.submission_label || []} placeholder="Moodle / 邮件 / 课堂提交" />
          <RecentInput label="提交链接" value={submission.submission_url} onChange={value => changeSubmission('submission_url', value)} suggestions={recentValues.submission_url || []} placeholder="https://" />
          <div className="span-2"><RecentInput label="提交要求" value={submission.submission_notes} onChange={value => changeSubmission('submission_notes', value)} suggestions={recentValues.submission_notes || []} placeholder="格式、命名、提交方式等" multiline /></div>
        </div>
      </details>
      <details className="editor-more" open={!!(initial.description || Object.keys(initial.custom_fields || {}).some(key => key !== plannedStartField && key !== deadlineZoneField) || initial.status !== 'todo')}>
        <summary>说明与更多设置<ChevronDown size={16}/></summary>
        <div className="form-grid">
          <label className="form-field span-2">作业说明<textarea rows={3} value={item.description} onChange={e => update({ description: e.target.value })} placeholder="题目范围、要求或备注" /></label>
          <label className="form-field">状态<select value={item.status} onChange={e => update({ status: e.target.value as Status })}>{Object.entries(statusLabels).map(([key,value]) => <option value={key} key={key}>{value}</option>)}</select></label>
        </div>
        <div className="custom-fields"><div className="custom-fields-heading"><strong>自定义字段</strong><button type="button" className="button button-quiet" disabled={fieldRows.length >= fieldLimit} onClick={() => setFieldRows(rows => [...rows,{ key:'',value:'' }])}>添加字段</button></div>
          {fieldRows.map((row,index) => <div className="custom-field-row" key={index}><input aria-label={`字段 ${index + 1} 名称`} placeholder="字段名，例如教学周" value={row.key} onChange={e => setFieldRows(rows => rows.map((value,i) => i === index ? { ...value,key:e.target.value } : value))} /><input aria-label={`字段 ${index + 1} 内容`} placeholder="内容" value={row.value} onChange={e => setFieldRows(rows => rows.map((value,i) => i === index ? { ...value,value:e.target.value } : value))} /><button type="button" className="icon-button" title="删除字段" onClick={() => setFieldRows(rows => rows.filter((_,i) => i !== index))}><Trash2 size={16} /></button></div>)}
        </div>
      </details>
      {error ? <InlineError>{error}</InlineError> : null}
    </fieldset>
  </Modal>
}

export function FileDrawer({ snapshot, assignmentId, editing, initialRole = 'prompt', onClose, onSaved, onDelete }: { snapshot: Snapshot; assignmentId: string; editing?: FileLink; initialRole?: FileRole; onClose: () => void; onSaved: () => Promise<void>; onDelete: (id: string) => Promise<void> }) {
  const dialogRef = useRef<HTMLElement>(null)
  const [busy, setBusy] = useState(false)
  const closeDrawer = () => { if (!busy) onClose() }
  useDialogFocus(dialogRef, closeDrawer)
  const assignment = snapshot.assignments.find(a => a.id === assignmentId)!
  const course = snapshot.courses.find(c => c.id === assignment.course_id)!
  const existingFile = snapshot.files.find(f => f.id === editing?.file_id)
  const storageKey = `homeworkbook:last-folder:${course.id}`
  const [driveNames, setDriveNames] = useState<Record<string, string>>({})
  const nameForPath = (path: string) => { if (driveNames[path]) return driveNames[path]; const file = snapshot.files.find(row => row.path === path); return file ? attachmentName(file) : fileName(path) }
  const [paths, setPaths] = useState<string[]>(existingFile ? [existingFile.path] : [])
  const [role, setRole] = useState<FileRole>(editing?.role || initialRole)
  const [page, setPage] = useState(editing?.page || '')
  const [chapter, setChapter] = useState(editing?.chapter || '')
  const [problem, setProblem] = useState(editing?.problem || '')
  const [note, setNote] = useState(editing?.note || '')
  const [relative, setRelative] = useState(() => (() => { try { return localStorage.getItem(storageKey) || '' } catch { return '' } })())
  const [entries, setEntries] = useState<DirectoryEntry[]>([])
  const [query, setQuery] = useState('')
  const [error, setError] = useState('')
  const [browseError, setBrowseError] = useState('')
  useEffect(() => { try { localStorage.setItem(storageKey,relative) } catch { /* Optional folder preference. */ } }, [storageKey,relative])
  const [commonFiles, setCommonFiles] = useState(() => snapshot.common_files.filter(item => item.course_id === course.id).map(item => ({ ...item, path:snapshot.files.find(file => file.id === item.file_id)?.path || '' })).filter(item => item.path))
  const [pinPath, setPinPath] = useState('')
  const [pinKind, setPinKind] = useState<'textbook' | 'extra' | 'other'>('textbook')
  const pin = async () => { if (!pinPath || busy) return; setBusy(true); setError(''); try { const file_id = await service.saveCommonFile({ course_id:course.id, path:pinPath, kind:pinKind, label:nameForPath(pinPath) }); setCommonFiles(current => [...current.filter(item => item.file_id !== file_id), { course_id:course.id, file_id, kind:pinKind, label:nameForPath(pinPath), path:pinPath }]); setPinPath(''); setError('') } catch (e) { setError(errorText(e)) } finally { setBusy(false) } }
  const unpin = async (fileId: string) => { if (busy) return; setBusy(true); setError(''); try { await service.removeCommonFile(course.id,fileId); setCommonFiles(current => current.filter(item => item.file_id !== fileId)) } catch (e) { setError(errorText(e)) } finally { setBusy(false) } }
  const addCommonNow = async (path: string, kind: string) => { setBusy(true); setError(''); try { await service.linkFilesBatch({ assignment_id:assignmentId, paths:[path], role:kind === 'other' ? role : 'reference', page:'', chapter:'', problem:'', note:'' }); await onSaved() } catch (e) { setError(errorText(e)) } finally { setBusy(false) } }
  useEffect(() => { let live = true; const timer = window.setTimeout(() => { const request = query.trim().length >= 2 ? service.searchCourseFiles(course.id,query) : service.browseDirectory(course.id,relative); request.then(data => { if (live) { setEntries(data); setBrowseError('') } }).catch(e => { if (live) { if (relative && !query) { setRelative(''); return } setBrowseError(errorText(e)) } }) }, query.trim().length >= 2 ? 250 : 0); return () => { live = false; window.clearTimeout(timer) } }, [course.id,relative,query])
  const rememberPath = (path: string) => { const relativeFile = relativeCoursePath(course.folder_path, path); if (relativeFile !== null) setRelative(parentCoursePath(course.folder_path, relativeFile)) }
  const goDirectory = (entry: DirectoryEntry) => { if (!entry.is_dir) { setPaths(current => current.includes(entry.path) ? current.filter(p => p !== entry.path) : [...current,entry.path]); rememberPath(entry.path); return } const next = relativeCoursePath(course.folder_path, entry.path); if (next !== null) setRelative(next); setQuery('') }
  const pick = async () => { try { const files = await service.pickFiles(coursePickerPath(course.folder_path, relative)); setPaths(current => [...new Set([...current,...files])]); if (files.length) rememberPath(files.at(-1)!) } catch (e) { setError(errorText(e)) } }
  const save = async () => { setBusy(true); setError(''); try { if (editing) await service.saveFileLink({ ...editing, role,page,chapter,problem,note }); else await service.linkFilesBatch({ assignment_id:assignmentId,paths,role,page,chapter,problem,note }); await onSaved() } catch (e) { setError(errorText(e)) } finally { setBusy(false) } }
  return <><div className="drawer-scrim" onClick={closeDrawer} /><aside ref={dialogRef} tabIndex={-1} className="file-drawer" role="dialog" aria-modal="true" aria-label="关联文件"><header className="drawer-header"><h2><FolderOpen size={20} />{editing ? '编辑文件关联' : '关联文件'}</h2><button className="icon-button glass-control" onClick={closeDrawer} disabled={busy} aria-label="关闭"><X size={19} /></button></header><div className="drawer-scroll" inert={busy}><p className="drawer-intro">{assignment.title}<br /><span>{service.isCloud ? '选择文件仅保存元数据；请到文件页单独确认上传内容。' : `课程目录：${course.folder_path || '尚未关联'}`} </span></p><div className="form-grid file-role-picker"><label className="form-field span-2">文件用途<select value={role} onChange={e => setRole(e.target.value as FileRole)}>{Object.entries(roleLabels).map(([key,value]) => <option value={key} key={key}>{value}</option>)}</select></label></div>{!editing ? <>{commonFiles.length || paths.length ? <div className="common-picker"><strong>常用文件</strong>{commonFiles.length ? <div className="common-file-list">{commonFiles.map(item => <div key={item.file_id}><button type="button" className={paths.includes(item.path) ? 'picked' : ''} onClick={() => setPaths(current => current.includes(item.path) ? current : [...current,item.path])}><File size={15} /><span>{item.kind === 'textbook' ? '课本' : item.kind === 'extra' ? '补充习题' : '常用'} · {item.label && !isCloudReference(item.label) && !isDriveReference(item.label) && item.label !== nameForPath(item.path) ? `${item.label} · ` : ''}{nameForPath(item.path)}</span>{paths.includes(item.path) ? <Check size={15} /> : null}</button><button type="button" className="button button-quiet common-add-now" disabled={busy} onClick={() => void addCommonNow(item.path,item.kind)}>一键关联</button><button type="button" className="icon-button tiny" title="取消常用" onClick={() => void unpin(item.file_id)}><X size={14} /></button></div>)}</div> : <p className="helper-text">选择文件后可将课本或习题集设为本课程常用文件。</p>}{paths.length ? <div className="pin-common"><select aria-label="要设为常用的文件" value={pinPath} onChange={e => setPinPath(e.target.value)}><option value="">选择已选文件</option>{paths.map(path => <option value={path} key={path}>{nameForPath(path)}</option>)}</select><select aria-label="常用文件类型" value={pinKind} onChange={e => setPinKind(e.target.value as typeof pinKind)}><option value="textbook">课本</option><option value="extra">补充习题</option><option value="other">其他</option></select><button type="button" className="button button-quiet" disabled={!pinPath} onClick={() => void pin()}>设为常用</button></div> : null}</div> : null}<details className="editor-more file-drive-picker"><summary>Google Drive<ChevronDown size={16} /></summary><DriveFilePicker disabled={busy} onPicked={files => { setDriveNames(current => ({ ...current, ...Object.fromEntries(files.map(file => [file.path, file.name])) })); setPaths(current => [...new Set([...current, ...files.map(file => file.path)])]) }} /></details><div className="file-picker-toolbar"><button className="button button-quiet" onClick={() => { setRelative(''); setQuery('') }}><Folder size={16} />{service.isCloud ? '云端附件' : '课程目录'}</button><button className="button button-quiet" onClick={pick}><FilePlus2 size={16} />批量选择文件</button></div><div className="search-field full"><Search size={16} /><input value={query} onChange={e => setQuery(e.target.value)} placeholder={service.isCloud ? "搜索云端附件" : "搜索课程目录中的文件"} /></div>{relative ? <button className="breadcrumb glass-control glass-control-pill" onClick={() => { setRelative(parentCoursePath(course.folder_path, relative)) }}><ArrowLeft size={15} />返回上一级 <span>{relative}</span></button> : null}<div className="directory-list">{entries.slice(0,100).map(entry => <button key={entry.path} className={paths.includes(entry.path) ? 'picked' : ''} onClick={() => goDirectory(entry)}>{entry.is_dir ? <Folder size={17} /> : <File size={17} />}<span>{entry.name}</span>{entry.is_dir ? <ArrowRight size={15} /> : paths.includes(entry.path) ? <Check size={16} /> : null}</button>)}{!entries.length ? <p>当前文件夹没有可显示的文件。</p> : null}</div></> : null}<div className="form-grid"><label className="form-field">页码 <small>可留空</small><input value={page} onChange={e => setPage(e.target.value)} placeholder="例如 84–86" /></label><label className="form-field">章节 <small>可留空</small><input value={chapter} onChange={e => setChapter(e.target.value)} placeholder="例如 2.5&s2.6" /></label><label className="form-field span-2">题号 <small>可留空</small><input value={problem} onChange={e => setProblem(e.target.value)} placeholder="例如 3–6" /></label><label className="form-field span-2">备注<input value={note} onChange={e => setNote(e.target.value)} placeholder="这份文件与作业的关系" /></label></div>{error || browseError ? <InlineError>{error || browseError}</InlineError> : null}</div><div className="file-drawer-selection"><div className="selected-path"><small>已选文件（{paths.length}）</small>{paths.length ? <div className="attached-list">{paths.map(path => <div key={path}><File size={15} /><span title={isCloudReference(path) || isDriveReference(path) ? nameForPath(path) : path}>{nameForPath(path)}</span>{!editing ? <button onClick={() => setPaths(current => current.filter(p => p !== path))} aria-label="移除文件"><X size={14} /></button> : null}</div>)}</div> : <span>尚未选择</span>}</div></div><footer className="drawer-footer">{editing ? <button className="button button-danger" disabled={busy} onClick={() => onDelete(editing.id)}><Trash2 size={16} />移除关联</button> : null}<button className="button button-quiet" disabled={busy} onClick={closeDrawer}>取消</button><button className="button button-primary" onClick={save} disabled={busy || (!editing && !paths.length)}>{busy ? '保存中…' : `保存关联${!editing && paths.length > 1 ? `（${paths.length}）` : ''}`}</button></footer></aside></>
}

export function RenameDialog({ link, file, onClose, onDone }: { link: FileLink; file?: FileAsset; onClose: () => void; onDone: () => Promise<void> }) {
  const [naming, setNaming] = useState<NamingInput>({ material: file?.path.toLowerCase().includes('extra') ? 'extra' : file?.path.toLowerCase().includes('textbook') || link.role === 'reference' ? 'textbook' : link.role === 'solution' ? 'solution' : 'assignment', sections: link.chapter, version: '1', scope_kind:link.chapter.trim().startsWith('ch') ? 'chapter' : 'section' })
  const [previewState, setPreviewState] = useState<{ naming: NamingInput; result: RenamePreview } | null>(null)
  const preview = previewState?.naming === naming ? previewState.result : null
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { let live = true; service.previewRename(link.id,naming).then(result => { if (live) { setPreviewState({ naming, result }); setError('') } }).catch(e => { if (live) { setPreviewState(null); setError(errorText(e)) } }); return () => { live = false } }, [link.id,naming])
  return <Modal title="统一命名" onClose={onClose} closeDisabled={busy} footer={<><button className="button button-quiet" disabled={busy} onClick={onClose}>取消</button><button className="button button-primary" disabled={!preview || preview.conflict || preview.unchanged || busy} onClick={async () => { setBusy(true); setError(''); try { if (!preview) return; await service.renameFile(link.id,naming,preview); await onDone() } catch (e) { setError(errorText(e)) } finally { setBusy(false) } }}>确认原地重命名</button></>}><p className="modal-intro">文件只会在当前文件夹内改名。相关作业的链接会一起更新，之后可在“文件”页撤回。</p><div className="form-grid" inert={busy}><label className="form-field">材料类型<select value={naming.material} onChange={e => setNaming(current => ({ ...current,material:e.target.value }))}><option value="textbook">课本习题 · textbook</option><option value="extra">补充习题 · extra</option><option value="solution">我的解答 · solution</option><option value="assignment">作业材料 · assignment</option></select></label><label className="form-field">范围类型<select value={naming.scope_kind} onChange={e => setNaming(current => ({ ...current,scope_kind:e.target.value as NamingInput['scope_kind'] }))}><option value="section">节 · s</option><option value="chapter">章 · ch</option></select></label><label className="form-field">章节标识<input value={naming.sections} onChange={e => setNaming(current => ({ ...current,sections:e.target.value }))} placeholder={naming.scope_kind === 'chapter' ? '3' : '2.5&s2.6'} /></label><label className="form-field">版本号 <small>自定义模板可用</small><input value={naming.version} onChange={e => setNaming(current => ({ ...current,version:e.target.value }))} /></label></div><p className="helper-text">例如 MA117-textbook-hw-s2.5&s2.6.pdf，或 MA117-extra-hw-ch3.pdf。</p><div className="rename-comparison"><div><small>当前文件名</small><span>{preview ? preview.old_path : file ? attachmentName(file) : '未知文件'}</span></div><ArrowRight size={18} /><div><small>建议文件名</small><strong>{preview ? fileName(preview.new_path) : error ? '无法生成' : '生成中…'}</strong></div></div>{preview?.conflict ? <InlineError>目标文件名已存在，请调整材料类型或章节标识。</InlineError> : null}{preview?.unchanged ? <p className="helper-text">文件名已符合当前模板。</p> : null}{error ? <InlineError>{error}</InlineError> : null}</Modal>
}
