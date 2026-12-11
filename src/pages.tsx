import { OfflineSettings } from './sync/OfflineView'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { ChevronRight, ChevronDown, ChevronUp, Cloud, ExternalLink, FileText, Folder, FolderOpen, History, Link2, Monitor, Pencil, Plus, Puzzle, RotateCcw, Search, Upload, X } from 'lucide-react'
import { service } from './service'
import { roleLabels } from './types'
import type { Course, FileAsset, ModuleDescriptor, Settings, Snapshot } from './types'
import { CalendarSettingsCard } from './extensions/calendar/CalendarSettingsCard'
import { appModules } from './moduleRegistry'
import { PrintSettingsDialog } from './printing'
import { errorText, fileName, fullDate } from './ui'
import { attachmentName, attachmentLocation, canOpenAttachment, isCloudReference, isDriveReference } from './filePresentation'
import { desktopSync } from './sync/desktop'
import { DriveSettings } from './drive/DriveControls'
import { SyncSettings } from './sync/SyncSettings'
import './mobileSurfaces.css'
import './fileRelations.css'
import './workspacePages.css'
import type { SemesterReuseResult } from './courseReuseModel'
import { FileTransferActions } from './sync/FileTransferActions'

const ReminderSettingsCard = lazy(() => import('./remindersUi').then(module => ({ default: module.ReminderSettingsCard })))
const BatchRelinkDialog = lazy(() => import('./BatchRelinkDialog').then(module => ({ default: module.BatchRelinkDialog })))
const CourseTemplateDialog = lazy(() => import('./CourseReuse').then(module => ({ default: module.CourseTemplateDialog })))
const SemesterReuseDialog = lazy(() => import('./CourseReuse').then(module => ({ default: module.SemesterReuseDialog })))

const fileBatchSize = 100

type FileIndex = { links: Snapshot['links']; moduleLinks: Snapshot['module_file_links']; commonFiles: Snapshot['common_files']; events: Snapshot['file_history']; courses: Course[]; courseIds: Set<string> }

function FileRelations({ file, relations, assignments, onOpenAssignment }: { file: FileAsset; relations: FileIndex; assignments: Map<string, Snapshot['assignments'][number]>; onOpenAssignment: (id: string) => void }) {
  const [expanded, setExpanded] = useState(false)
  const { links, moduleLinks, commonFiles, courses } = relations
  const assignmentCount = new Set(links.map(link => link.assignment_id)).size
  const courseSummary = courses.length > 1 ? `${courses[0].name} 等 ${courses.length} 门科目` : courses[0]?.name
  const relationSummary = [assignmentCount ? `${assignmentCount} 个作业` : '', moduleLinks.length ? `${moduleLinks.length} 个周期任务` : '', commonFiles.length ? '常用文件' : ''].filter(Boolean).join(' · ')
  return <details className="file-relation-details" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>
      <span className="file-relation-summary-text">{courseSummary ? <span className="file-relation-course">{courseSummary}</span> : null}<span>{relationSummary || '文件详情'}</span></span>
      <ChevronDown size={14} aria-hidden="true" />
    </summary>
    {expanded ? <div className="file-relation-content">
      {courses.length ? <div className="file-relation-courses">{courses.map(course => <span key={course.id}>{course.name}</span>)}</div> : null}
      {links.length ? <div className="file-relation-links">{links.map(link => <button className="file-relation-assignment" key={link.id} onClick={() => onOpenAssignment(link.assignment_id)}>
        <span className="file-relation-assignment-main"><span className="file-relation-assignment-title">{assignments.get(link.assignment_id)?.title || '未知作业'}</span><span className="file-relation-role">{roleLabels[link.role]}</span></span>
        {[link.chapter, link.page ? `第 ${link.page} 页` : '', link.problem ? `题号 ${link.problem}` : '', link.note].filter(Boolean).length ? <span className="file-relation-note">{[link.chapter, link.page ? `第 ${link.page} 页` : '', link.problem ? `题号 ${link.problem}` : '', link.note].filter(Boolean).join(' · ')}</span> : null}
        <ChevronRight size={15} aria-hidden="true" />
      </button>)}</div> : null}
      {moduleLinks.map(link => <p className="file-relation-owner" key={link.id}>周期任务 · {link.owner_label}{link.note ? ` · ${link.note}` : ''}</p>)}
      {commonFiles.map(item => <p className="file-relation-owner" key={item.course_id}>常用文件{item.label ? ` · ${item.label}` : ''}</p>)}
      {!links.length && !moduleLinks.length && !commonFiles.length ? <p className="file-relation-owner">暂无当前关联，文件记录仍保留。</p> : null}
      <div className="file-relation-location"><span>文件位置</span><p>{attachmentLocation(file)}</p></div>
    </div> : null}
  </details>
}

export function FilesPage({ snapshot, onRelink, onOpenAssignment, onUndo, onBatchApplied }: { snapshot: Snapshot; onBatchApplied: (count: number) => Promise<void>; onRelink: (file: FileAsset) => void; onOpenAssignment: (id: string) => void; onUndo: (id: string) => void }) {
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(fileBatchSize)
  const [missingOnly, setMissingOnly] = useState(false)
  const [repairIds, setRepairIds] = useState<string[] | null>(null)
  const [typeFilter, setTypeFilter] = useState('')
  const [courseFilter, setCourseFilter] = useState('')
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    if (!service.isDesktop) return
    let active = true
    const update = () => { void desktopSync.status().then(status => { if (active) setConnected(status.connected) }).catch(() => {}) }
    update()
    window.addEventListener('homeworkbook:sync-settings-changed', update)
    return () => { active = false; window.removeEventListener('homeworkbook:sync-settings-changed', update) }
  }, [])
  const [historyFileId, setHistoryFileId] = useState('')
  const [historyPage, setHistoryPage] = useState<{ items: Snapshot['file_history']; next: string | null; loading: boolean; error: string }>({ items: [], next: null, loading: false, error: '' })
  const historyRequest = useRef(0)
  const fetchHistory = async (fileId: string, before: string | null) => {
    const request = ++historyRequest.current
    setHistoryPage(current => ({ items: before ? current.items : [], next: before, loading: true, error: '' }))
    try {
      const page = await service.fileHistoryPage(fileId, before)
      if (request === historyRequest.current) setHistoryPage(current => ({ items: before ? [...current.items, ...page.items] : page.items, next: page.next_before, loading: false, error: '' }))
    } catch (error) {
      if (request === historyRequest.current) setHistoryPage(current => ({ ...current, loading: false, error: errorText(error) }))
    }
  }
  const toggleHistory = (fileId: string) => {
    if (historyFileId === fileId) { historyRequest.current++; setHistoryFileId(''); return }
    setHistoryFileId(fileId)
    if (service.isDesktop) void fetchHistory(fileId, null)
  }
  const { usedFiles, assignments } = useMemo(() => {
    const assignments = new Map(snapshot.assignments.map(assignment => [assignment.id, assignment]))
    const courseOrder = new Map(snapshot.courses.map((course, index) => [course.id, index]))
    const courseById = new Map(snapshot.courses.map(course => [course.id, course]))
    const fileIndex = new Map<string, FileIndex>()
    const getFile = (id: string) => {
      let entry = fileIndex.get(id)
      if (!entry) { entry = { links: [], moduleLinks: [], commonFiles: [], events: [], courses: [], courseIds: new Set() }; fileIndex.set(id, entry) }
      return entry
    }
    snapshot.links.forEach(link => { const entry = getFile(link.file_id); entry.links.push(link); const courseId = assignments.get(link.assignment_id)?.course_id; if (courseId) entry.courseIds.add(courseId) })
    snapshot.module_file_links.forEach(link => getFile(link.file_id).moduleLinks.push(link))
    snapshot.common_files.forEach(item => { const entry = getFile(item.file_id); entry.commonFiles.push(item); entry.courseIds.add(item.course_id) })
    snapshot.file_history.forEach(event => getFile(event.file_id).events.push(event))
    fileIndex.forEach(entry => { entry.courses = [...entry.courseIds].map(id => courseById.get(id)).filter((course): course is Course => !!course).sort((a, b) => courseOrder.get(a.id)! - courseOrder.get(b.id)!) })
    const usedFiles = snapshot.files.filter(file => service.isCloud || fileIndex.has(file.id)).map(file => {
      const relations = getFile(file.id)
      return { file, relations, owners: relations.moduleLinks.map(link => `周期任务 · ${link.owner_label}`).join('、') }
    })
    return { usedFiles, assignments }
  }, [snapshot])
  const typeOf = (path: string) => { const ext = path.split(' · ')[0].split('.').at(-1)?.toLowerCase(); return ext === 'pdf' ? 'pdf' : ['doc','docx'].includes(ext || '') ? 'word' : ['png','jpg','jpeg','webp','gif','bmp','tif','tiff'].includes(ext || '') ? 'image' : 'other' }
  const needle = query.trim().toLowerCase()
  const hasFilters = !!(needle || missingOnly || typeFilter || courseFilter)
  const visible = useMemo(() => usedFiles.filter(({ file, relations, owners }) => {
    if (missingOnly && !(isDriveReference(file) ? file.drive_unavailable : file.missing)) return false
    if (typeFilter && typeOf(attachmentName(file)) !== typeFilter) return false
    if (courseFilter && !relations.courseIds.has(courseFilter)) return false
    if (!needle) return true
    const path = isCloudReference(file.path) || isDriveReference(file) ? '' : file.path
    return `${attachmentName(file)} ${path} ${owners}`.toLowerCase().includes(needle)
  }), [usedFiles, missingOnly, typeFilter, courseFilter, needle])
  const eventLabels: Record<string,string> = { tracking_started:'开始追踪', content_changed:'检测到文件变化', linked:'关联到作业', link_updated:'更新关联信息', unlinked:'移除关联', common_added:'设为常用文件', common_updated:'更新常用文件', common_removed:'取消常用文件', module_linked:'关联到周期任务', module_unlinked:'取消周期关联', relocated:'重新定位', renamed:'文件改名', rename_undone:'撤回改名' }
  const sizeLabel = (size: number | null) => size === null ? '' : size < 1024 ? `${size} B` : size < 1048576 ? `${(size / 1024).toFixed(1)} KB` : `${(size / 1048576).toFixed(1)} MB`
  const missingCount = usedFiles.filter(({ file }) => isDriveReference(file) ? file.drive_unavailable : file.missing).length
  const clearFilters = () => { setLimit(fileBatchSize); setQuery(''); setMissingOnly(false); setTypeFilter(''); setCourseFilter('') }
  const repairable = service.isDesktop ? visible.filter(({ file }) => file.missing && !isDriveReference(file) && !isCloudReference(file.path)).map(({ file }) => file.id) : []
  return <section className="file-workspace">
    <header className="page-header"><div><h1>文件</h1><p>{usedFiles.length} 个关联文件{missingCount ? <> · <span className="danger-text">{missingCount} 个链接待修复</span></> : null}</p></div></header>
    <div className="file-page-toolbar" data-native-fixed>
      <div className="search-field filter-control"><Search size={17} aria-hidden="true" /><input value={query} onChange={event => { setQuery(event.target.value); setLimit(fileBatchSize) }} placeholder="搜索文件名或路径" aria-label="搜索文件" /></div>
      <select className="filter-control" data-native-control="file-type" aria-label="按文件类型筛选" value={typeFilter} onChange={event => { setTypeFilter(event.target.value); setLimit(fileBatchSize) }}><option value="">全部类型</option><option value="pdf">PDF</option><option value="word">Word 文档</option><option value="image">图片</option><option value="other">其他</option></select>
      <select className="filter-control" data-native-control="file-course" aria-label="按课程筛选" value={courseFilter} onChange={event => { setCourseFilter(event.target.value); setLimit(fileBatchSize) }}><option value="">全部课程</option>{snapshot.courses.map(course => <option key={course.id} value={course.id}>{course.name}</option>)}</select>
      <label className="checkbox-label"><input type="checkbox" aria-label="仅显示失效链接" checked={missingOnly} onChange={event => { setMissingOnly(event.target.checked); setLimit(fileBatchSize) }} />仅失效</label>
    </div>
    <div className="file-workspace-body">
      {hasFilters || repairable.length ? <div className="workspace-results">
        {hasFilters ? <span role="status">{visible.length} 个匹配文件</span> : null}
        <div className="file-result-actions">
          {hasFilters ? <button type="button" onClick={clearFilters}><X size={14} aria-hidden="true" />清除筛选</button> : null}
          {repairable.length ? <button type="button" onClick={() => setRepairIds(repairable)} aria-label={`批量修复 ${repairable.length} 个失效附件`}><Link2 size={15} aria-hidden="true" />批量修复</button> : null}
        </div>
      </div> : null}
      <div className="file-page-list">
        {visible.slice(0, limit).map(({ file, relations }) => {
          const name = attachmentName(file)
          const drive = isDriveReference(file)
          const cloud = isCloudReference(file.path)
          const unavailable = drive ? !!file.drive_unavailable : file.missing
          const canOpen = canOpenAttachment(file, service.isCloud)
          const canRelink = service.isDesktop && unavailable && !drive
          const canTransfer = drive || service.isCloud || service.isDesktop && (connected || file.cloud_available)
          const expanded = historyFileId === file.id
          let events = relations.events
          if (expanded && service.isDesktop) {
            const latestLoaded = historyPage.items[0]
            const loadedIndex = relations.events.findIndex(event => event.id === latestLoaded?.id)
            const newer = loadedIndex >= 0 ? relations.events.slice(0, loadedIndex) : relations.events.filter(event => !latestLoaded || event.occurred_at > latestLoaded.occurred_at)
            events = [...newer.slice(0, 50), ...historyPage.items]
          }
          const location = drive
            ? file.drive_unavailable ? 'Google Drive · 暂不可访问' : 'Google Drive'
            : cloud ? file.cloud_available ? '云端内容可用' : '仅有文件信息'
            : file.missing ? '本机文件未找到' : '本机文件可用'
          return <article className="file-page-item" aria-label={name} key={file.id}>
            <div className="file-page-row">
              <div className={`file-page-icon ${unavailable ? 'missing' : ''}`}><FileText size={21} aria-hidden="true" /></div>
              <div className="file-page-main">
                <strong>{canOpen ? <button type="button" className="file-name-action" aria-label={`${service.isCloud && !drive ? '下载' : '打开'} ${name}`} onClick={() => {
                  void service.openFile(file.id).catch(error => window.alert(`打开文件失败：${errorText(error)}`))
                }}><span>{name}</span><ExternalLink size={14} aria-hidden="true" /></button> : name}</strong>
                <small className={`file-availability ${unavailable ? 'is-unavailable' : ''}`}>{location}</small>
                <FileRelations file={file} relations={relations} assignments={assignments} onOpenAssignment={onOpenAssignment} />
              </div>
              <div className="file-page-actions">
                {canRelink ? <button type="button" className="button button-quiet" onClick={() => onRelink(file)}><Link2 size={16} aria-hidden="true" />{cloud ? '关联本机文件' : '重新定位'}</button> : null}
                {service.isDesktop || events.length ? <button type="button" className="button button-quiet file-history-toggle" onClick={() => toggleHistory(file.id)} aria-expanded={expanded} aria-label={`${name}的历史记录`}>
                  <History size={16} aria-hidden="true" />历史{expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                </button> : null}
                {canTransfer ? <details className="file-transfer-options">
                  <summary>{drive ? 'Drive 操作' : '云端操作'}<ChevronDown size={14} aria-hidden="true" /></summary>
                  <FileTransferActions file={file} />
                </details> : null}
              </div>
            </div>
            {expanded ? <div className="file-history-panel">{events.map(event => <div className="file-history-event" key={event.id}>
              <span className={`file-history-dot event-${event.event_type}`} />
              <div>
                <div className="file-history-heading"><strong>{eventLabels[event.event_type] || event.event_type}</strong><time>{fullDate(event.occurred_at)}</time></div>
                {event.assignment_title ? assignments.has(event.assignment_id) ? <button className="text-link" onClick={() => onOpenAssignment(event.assignment_id)}>{event.assignment_title}</button> : <span className="muted">曾关联：{event.assignment_title}</span> : null}
                {event.details ? <p>{event.details}</p> : null}
                <small title={fileName(event.path)}>{fileName(event.path)}{event.file_size !== null ? ` · ${sizeLabel(event.file_size)}` : ''}</small>
              </div>
            </div>)}
              {service.isDesktop && historyPage.loading ? <p role="status">正在读取历史…</p> : null}
              {service.isDesktop && historyPage.error ? <p className="inline-error" role="alert">{historyPage.error}</p> : null}
              {service.isDesktop && !historyPage.loading && !historyPage.error && !events.length ? <p className="helper-text">暂无历史记录</p> : null}
              {service.isDesktop && !historyPage.loading && (historyPage.next || historyPage.error) ? <button className="button button-quiet" onClick={() => void fetchHistory(file.id, historyPage.next)}>{historyPage.error ? '重试' : '更早的记录'}</button> : null}
            </div> : null}
          </article>
        })}
        {visible.length > fileBatchSize ? <div className="assignment-list-more">
          <span role="status">已显示 {Math.min(limit, visible.length)} / {visible.length} 个文件</span>
          {limit < visible.length ? <button type="button" onClick={() => setLimit(current => current + fileBatchSize)}>显示更多文件</button> : null}
        </div> : null}
        {!visible.length ? <div className="empty-list">
          <FolderOpen size={26} aria-hidden="true" /><strong>{hasFilters ? '没有符合筛选条件的文件' : '还没有关联文件'}</strong>
          {hasFilters ? <button className="button button-quiet" type="button" onClick={clearFilters}>清除筛选</button> : <span>从作业详情添加题目材料或解答。</span>}
        </div> : null}
      </div>
      {service.isDesktop ? <details className="history-section"><summary>可撤回的改名 <span>{snapshot.renames.length ? `${snapshot.renames.length} 条记录` : '暂无记录'}</span><ChevronDown size={15} /></summary><p>只有最近一次仍有效的改名可以撤回；文件被外部修改后会阻止撤回。</p>{snapshot.renames.map(event => <div className="history-row" key={event.id}><RotateCcw size={17} /><div><strong>{fileName(event.new_path)}</strong><small>原名：{fileName(event.old_path)} · {fullDate(event.changed_at)}</small></div>{event.undone_at ? <span className="muted">已撤回</span> : <button className="button button-quiet" onClick={() => onUndo(event.id)}>撤回</button>}</div>)}{!snapshot.renames.length ? <div className="history-empty">尚无改名记录</div> : null}</details> : null}
    </div>
    {repairIds ? <Suspense fallback={<p role="status">正在打开批量修复…</p>}><BatchRelinkDialog fileIds={repairIds} onClose={() => setRepairIds(null)} onApplied={onBatchApplied} /></Suspense> : null}
  </section>
}

const phoneQuery = '(max-width: 780px), (max-width: 1024px) and (pointer: coarse)'
const subscribePhone = (notify: () => void) => {
  if (service.isMacDesktop) return () => {}
  const query = window.matchMedia(phoneQuery)
  query.addEventListener('change', notify)
  return () => query.removeEventListener('change', notify)
}
function MobileSettingsSection({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  const mobile = useSyncExternalStore(subscribePhone, () => !service.isMacDesktop && window.matchMedia(phoneQuery).matches, () => false)
  if (!mobile) return children
  return <details className="mobile-setting-section"><summary><span>{title}<small>{description}</small></span><ChevronRight size={18} /></summary><div>{children}</div></details>
}

export function SettingsPage({ snapshot, onSaveSettings, onThemeChange, onEditCourse, onAddSemester, onDeleteSemester, onBackup, onRestore, restoreLoading, onSemesterCopied, onToggleSemesterArchive, onViewArchived }: { snapshot: Snapshot; onSemesterCopied: (result: SemesterReuseResult) => Promise<void>; onSaveSettings: (value: Settings) => void; onThemeChange: (theme: Settings['theme']) => void; onEditCourse: (course: Course) => void; onAddSemester: () => void; onDeleteSemester: (semesterId: string) => void; onBackup: () => void; onRestore: () => void; restoreLoading: boolean; onToggleSemesterArchive: (semester: Snapshot['semesters'][number]) => void; onViewArchived: (id: string) => void }) {
  const [settings, setSettings] = useState(snapshot.settings)
  const [modules, setModules] = useState<ModuleDescriptor[]>([])
  const [modulePath, setModulePath] = useState('')
  const [moduleBusy, setModuleBusy] = useState('')
  const [printingModuleId, setPrintingModuleId] = useState('')
  const [templateCourse, setTemplateCourse] = useState<Course | null>(null)
  const [reuseSource, setReuseSource] = useState('')
  const [connection, setConnection] = useState('sync')
  const settingsScroll = useRef<HTMLDivElement>(null)
  const [category, setCategory] = useState<'learning' | 'appearance' | 'connections' | 'extensions'>('learning')
  useEffect(() => setSettings(current => ({ ...current, naming_template: snapshot.settings.naming_template })), [snapshot.settings.naming_template])
  useEffect(() => { void service.modulesDirectory().then(setModulePath).catch(() => {}); void service.listModules(appModules.map(module => module.descriptor)).then(setModules).catch(() => {}) }, [])
  const update = (patch: Partial<Settings>) => setSettings(current => ({ ...current, ...patch }))
  const setEnabled = async (moduleId: string, enabled: boolean) => {
    setModuleBusy(moduleId)
    try {
      await service.setModuleEnabled(moduleId, enabled)
      setModules(current => current.map(module => module.id === moduleId ? { ...module, enabled } : module))
      window.dispatchEvent(new CustomEvent('homeworkbook:module-state-changed'))
    } catch (error) { window.alert(`切换模块失败：${errorText(error)}`) }
    finally { setModuleBusy('') }
  }
  const printingModule = modules.find(module => module.id === printingModuleId && module.enabled)
  const categories = [
    { id: 'learning', icon: Folder, title: '学习组织', description: '学期与课程' },
    { id: 'appearance', icon: Monitor, title: '外观', description: service.isDesktop ? '主题与文件命名' : '界面主题' },
    { id: 'connections', icon: Cloud, title: '连接与数据', description: service.isDesktop ? '同步、Drive 与备份' : '同步与 Drive' },
    { id: 'extensions', icon: Puzzle, title: '扩展功能', description: '功能模块与设置' },
  ] as const
  const connections = [
    { id: 'sync', label: '同步' },
    { id: 'drive', label: 'Google Drive' },
    ...(service.isDesktop ? [{ id: 'backup', label: '备份' }] : []),
  ]
  const chooseConnection = (id: string) => {
    setConnection(id)
    settingsScroll.current?.scrollTo({ top: 0 })
  }
  return <><header className="page-header"><div><h1>设置</h1></div></header>
    <div className="workspace-settings" data-keep-macos-window={settings.naming_template !== snapshot.settings.naming_template ? '' : undefined}>
      <nav className="settings-category-nav" aria-label="设置分类">{categories.map(item => <button key={item.id} type="button" className={category === item.id ? 'active' : ''} aria-current={category === item.id ? 'page' : undefined} onClick={() => { setCategory(item.id); settingsScroll.current?.scrollTo({ top: 0 }) }}><item.icon size={17} aria-hidden="true" /><span><strong>{item.title}</strong><small>{item.description}</small></span></button>)}</nav>
      <div className="settings-category-content" data-native-overlap data-connections={category === 'connections' || undefined}>
        {category === 'connections' ? <div className="connection-switcher touch-segments" role="group" aria-label="连接与数据分类" data-native-fixed>
          {connections.map(item => <button key={item.id} type="button" aria-pressed={connection === item.id} data-native-control={`settings-${item.id}`}
            data-native-tint={connection === item.id ? 'accent' : undefined} onClick={() => chooseConnection(item.id)}>{item.label}</button>)}
        </div> : null}
        <div className="settings-scroll" ref={settingsScroll} data-native-scroll-under>
        <div className="settings-column" hidden={category !== 'learning'}>
          <section className="settings-card">
            <div className="settings-card-title">
              <div><h2>学期与课程目录</h2><p>文件仍在原位置；目录用于按课程浏览和搜索。</p></div>
              <button className="button button-quiet" onClick={onAddSemester}><Plus size={16} />添加学期</button>
            </div>
            {snapshot.semesters.map(semester => {
              const courses = snapshot.courses.filter(course => course.semester_id === semester.id)
              const canDelete = snapshot.semesters.length > 1
              return <div className="semester-settings" key={semester.id}>
                <div className="semester-settings-heading">
                  <div>
                    <strong>{semester.name}{semester.archived ? '（已归档）' : ''}</strong>
                    <small>{semester.source_root || '未关联学期根目录'}</small>
                  </div>
                  <div className="semester-settings-actions">
                    <button className="button button-quiet mobile-add-course" type="button" disabled={!!semester.archived} onClick={() => onEditCourse({ id: '', semester_id: semester.id, name: '', code: '', folder_path: '' })}><Plus size={15} />课程</button>
                    <select className="filter-control semester-actions-menu" aria-label={`学期操作：${semester.name}`} value="" onChange={event => {
                      const action = event.currentTarget.value
                      if (action === 'reuse') setReuseSource(semester.id)
                      if (action === 'archive') onToggleSemesterArchive(semester)
                      if (action === 'history') onViewArchived(semester.id)
                      if (action === 'delete' && canDelete) onDeleteSemester(semester.id)
                    }}>
                      <option value="" disabled>更多</option>
                      {semester.archived ? <option value="history">查看历史作业</option> : null}
                      {service.isDesktop && courses.length ? <option value="reuse">复用学期…</option> : null}
                      <option value="archive">{semester.archived ? '恢复学期' : '归档学期'}</option>
                      {canDelete ? <option value="delete">删除学期…</option> : null}
                    </select>
                  </div>
                </div>
                {courses.map(course => <div key={course.id} className="course-settings-with-template">
                  <button className="course-settings-row" aria-label={`编辑课程：${course.name}`} onClick={() => onEditCourse(course)}>
                    <Folder size={17} aria-hidden="true" />
                    <span>{course.name}<small title={course.folder_path || undefined}>{course.folder_path || '未关联文件夹'}</small></span>
                    <Pencil size={15} aria-hidden="true" />
                  </button>
                  {service.isDesktop ? <button className="course-template-action text-link" type="button" aria-label={`课程模板：${course.name}`} onClick={() => setTemplateCourse(course)}>模板</button> : null}
                </div>)}
              </div>
            })}
          </section>
        </div>
        <div className="settings-column" hidden={category !== 'appearance'}><section className="settings-card"><div className="settings-card-title"><div><h2>外观</h2><p>选择应用的显示主题，修改后立即生效。</p></div></div><div className="form-grid"><label className="form-field">界面主题<select value={snapshot.settings.theme} onChange={e => onThemeChange(e.target.value as Settings['theme'])}><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select></label>{service.isDesktop ? <label className="form-field span-2">命名模板<input value={settings.naming_template} onChange={e => update({ naming_template:e.target.value })} /></label> : null}</div>{service.isDesktop ? <p className="helper-text">可用字段：{'{course_code}'}、{'{material}'}、{'{scope}'}（s 节或 ch 章）；兼容 {'{sections}'}；也兼容 {'{semester}'}、{'{course}'}、{'{assignment}'}、{'{role}'}、{'{version}'}。原文件扩展名会保留。</p> : null}{service.isDesktop ? <button className="button button-primary" onClick={() => onSaveSettings({ ...settings, theme: snapshot.settings.theme })}>保存命名模板</button> : null}</section></div>
        <div className="settings-column connection-settings" hidden={category !== 'connections' || connection !== 'sync'}><SyncSettings />{service.isCloud && category === 'connections' && connection === 'sync' ? <OfflineSettings /> : null}</div>
        <div className="settings-column connection-settings" hidden={category !== 'connections' || connection !== 'drive'}><DriveSettings desktopRoot={snapshot.settings.drive_desktop_root} onDesktopRootChange={drive_desktop_root => onSaveSettings({ ...snapshot.settings, drive_desktop_root })} /></div>
        <div className="settings-column connection-settings" hidden={category !== 'connections' || connection !== 'backup'}>
          {service.isDesktop ? <section className="settings-card"><div className="settings-card-title"><div><h2>数据库备份</h2><p>备份作业、关联路径、文件历史、模块开关、常用文件、自定义字段和设置；不包含实际文件、提示词文件或 API 密钥。</p></div></div><div className="backup-buttons"><button className="button button-quiet" onClick={onBackup}><Upload size={16} />导出备份</button><button className="button button-quiet" onClick={onRestore} disabled={restoreLoading}><RotateCcw size={16} />{restoreLoading ? '正在检查备份…' : '预览并恢复备份'}</button><button className="button button-quiet" onClick={() => { void service.compactDatabase().then(() => window.alert("数据库已压缩")).catch(e => window.alert(`压缩失败：${errorText(e)}`)) }}>压缩数据库</button></div></section> : null}
        </div>
        <div className="settings-column" hidden={category !== 'extensions'}><CalendarSettingsCard />{service.isDesktop && category === 'extensions' ? <Suspense fallback={<p role="status">正在打开本机提醒设置…</p>}><ReminderSettingsCard /></Suspense> : null}{appModules.map(module => { const descriptor = modules.find(item => item.id === module.id); const enabled = descriptor?.enabled ?? false; return <MobileSettingsSection key={module.id} title={module.descriptor.name} description={enabled ? "已开启 · 点击管理" : "未开启 · 点击设置"}><module.SettingsCard enabled={enabled} snapshot={snapshot} onToggle={next => { if (descriptor && moduleBusy !== module.id) void setEnabled(module.id,next) }} /></MobileSettingsSection> })}{service.isDesktop ? <section className="settings-card"><div className="settings-card-title"><div><h2>其他功能模块</h2><p>没有专属设置界面的模块在这里管理；关闭后主程序会拒绝调用。</p></div></div>{modules.filter(module => !appModules.some(item => item.id === module.id)).map(module => <div className="module-row" key={module.id}><div><strong>{module.name} · {module.builtin ? "内置" : "外部"}</strong><small>v{module.version} · {module.capabilities.join("、")}</small>{!module.builtin && module.capabilities.includes('file.print.configure') ? <button className="button button-quiet" disabled={!module.enabled || moduleBusy === module.id} onClick={() => setPrintingModuleId(module.id)}>打印设置</button> : null}</div><button className={`module-toggle ${module.enabled ? 'enabled' : ''}`} role="switch" aria-checked={module.enabled} disabled={moduleBusy === module.id} onClick={() => { void setEnabled(module.id,!module.enabled) }}><span />{module.enabled ? '已开启':'已关闭'}</button></div>)}{!modules.filter(module => !appModules.some(item => item.id === module.id)).length ? <div className="settings-empty">当前没有其他模块。</div> : null}<p className="helper-text">模块目录：{modulePath || "加载中…"}</p><div className="backup-buttons"><button className="button button-quiet" onClick={() => { void service.openModulesDirectory().catch(e => window.alert(errorText(e))) }}><FolderOpen size={16} />打开模块目录</button><button className="button button-quiet" onClick={() => { void service.listModules(appModules.map(module => module.descriptor)).then(items => { setModules(items); window.dispatchEvent(new CustomEvent('homeworkbook:module-state-changed')) }).catch(e => window.alert(errorText(e))) }}>刷新模块</button></div></section> : null}</div>
        </div>
      </div>
    </div><Suspense fallback={<p role="status">正在打开学期与课程设置…</p>}>{templateCourse ? <CourseTemplateDialog course={templateCourse} onClose={() => setTemplateCourse(null)} /> : null}{reuseSource ? <SemesterReuseDialog snapshot={snapshot} initialSourceId={reuseSource} onClose={() => setReuseSource('')} onCopied={onSemesterCopied} /> : null}</Suspense>{printingModule ? <PrintSettingsDialog key={printingModule.id} module={printingModule} onClose={() => setPrintingModuleId('')} /> : null}</>
}
