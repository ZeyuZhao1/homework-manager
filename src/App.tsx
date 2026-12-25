import { dayInZone, deadlineDay, deadlineTime, deadlineZone } from './deadline'
import { selectedCourseId } from './courseSelection'
import { rememberListPosition } from './listNavigation'
import { AssignmentSearchControls } from './AssignmentSearchControls'
import { assignmentFilters, buildAssignmentSearchIndex, emptySearchScope, matchAssignment, matchesDueRange, searchTerms } from './assignmentSearch'
import type { AssignmentFilter as Filter, SavedAssignmentView, SearchScope } from './assignmentSearch'
import { attachmentName } from './filePresentation'
import { getPlannedStart } from './reminders'
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, ArrowLeft, BookOpen, CalendarDays, ChevronDown, ChevronLeft, FileText, Folder, Inbox, ClipboardList, Repeat2, Moon, Plus, Search, Settings2, SlidersHorizontal, Sun, Trash2, X } from 'lucide-react'
import { service } from './service'
import { blankAssignment } from './types'
import type { Assignment, Course, FileAsset, FileLink, FileRole, MacosChromeState, ModuleDescriptor, Semester, Settings, Snapshot, Status } from './types'
import { AssignmentDetail, AssignmentTable, Modal, dueState, errorText, isOpen } from './ui'
import { CourseEditor, SemesterEditor } from './dialogs'
import { appModules } from './moduleRegistry'
import type { AssignmentGroup } from './moduleTypes'
import { AssignmentEditor, FileDrawer, RenameDialog } from './optimizedDialogs'
import { FilesPage, SettingsPage } from './pages'
import { ImportInbox } from './ImportInbox'
import { Overview } from './overview'
import { applyTheme } from './theme'
import type { OverviewFilter } from './overview'
import './App.css'
import './mobile.css'
import { RestoreBackupDialog } from './RestoreBackupDialog'
import type { RestorePreview } from './types'
import { StartupScreen } from './StartupScreen'
import { AssignmentTrashDialog } from './AssignmentTrashDialog'
import { cacheOfflineSnapshot } from './sync/offline'
import { importCheckIntervalMs, readImportSource } from './importSource'
import { SyncGate } from './sync/SyncGate'
import { webSync } from './sync/web'
import { connectBrowserWatch, createSyncWatch } from './sync/watch'
import { useMacosChrome } from './macosChrome'
import { macosWorkspaceVisibility, workspaceIsVisible } from './workspaceVisibility'

type View = 'overview' | 'course' | 'all' | 'files' | 'settings' | 'plans'
const quickFilters: readonly Filter[] = ['open', 'all', 'submitted']
const setupCopy = {
  semester: { title: '创建第一个学期', hint: '添加学期后，就可以按课程整理作业。', action: '添加学期' },
  archived: { title: '所有学期都已归档', hint: '在设置中添加新学期，或恢复已归档的学期。', action: '管理学期' },
  course: { title: '当前学期还没有课程', hint: '先添加一门课程，再记录作业和截止时间。', action: '添加课程' },
} as const

function isUpcoming(item: Assignment, now: number) {
  const difference = deadlineTime(item.due_at, deadlineZone(item)) - now
  return difference >= 0 && difference < 7 * 86400000
}

// A wrapped filter toolbar can grow when opening the inspector or increasing text size.
// Reserve its measured height for keyboard scrolling only while it is sticky.
function measureListControls(controls: HTMLDivElement | null) {
  const list = controls?.parentElement
  if (!controls || !list) return
  const observer = new ResizeObserver(() => {
    list.style.setProperty('--list-controls-height', controls.offsetHeight + 'px')
  })
  observer.observe(controls)
  return () => {
    observer.disconnect()
    list.style.removeProperty('--list-controls-height')
  }
}

function App() {
  const [isMobile, setIsMobile] = useState(() => !service.isMacDesktop && window.matchMedia('(max-width: 780px), (max-width: 1024px) and (pointer: coarse)').matches)
  const [narrowWorkspace, setNarrowWorkspace] = useState(false)
  const [view, setView] = useState<View>('overview')
  const [selectedId, setSelectedId] = useState('')
  const [selectedGroupId, setSelectedGroupId] = useState('')
  const [detailParentId, setDetailParentId] = useState('')
  // A file association opened on a phone has no desktop split pane of its own.
  const compactInspector = !service.isMacDesktop && !isMobile && (narrowWorkspace || view === 'files')
  const mobileDetailOpen = isMobile && !!(selectedId || selectedGroupId)
  const [moreOpen, setMoreOpen] = useState(false)
  const parentDetail = useRef<{ scrollTop: number; focus: HTMLElement | null }>({ scrollTop: 0, focus: null })
  const detailRef = useRef<HTMLElement>(null)
  const inspectorRef = useRef<HTMLElement>(null)
  const detailOpener = useRef<HTMLElement | null>(null)
  const mainRef = useRef<HTMLElement>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (service.isMacDesktop) return
    const query = window.matchMedia('(max-width: 780px), (max-width: 1024px) and (pointer: coarse)')
    const update = () => { setIsMobile(query.matches); setMoreOpen(false) }
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    if (!mobileDetailOpen) return
    const previousFocus = detailOpener.current || (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    const main = mainRef.current
    const scrollTop = main?.scrollTop || 0
    detailRef.current?.focus()
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || detailRef.current?.inert || event.isComposing || event.keyCode === 229 || document.querySelector('[role="menu"]')) return
      if (event.key === 'Escape') {
        if (document.querySelector('.modal-backdrop, .drawer-scrim')) return
        event.preventDefault(); detailRef.current?.querySelector<HTMLButtonElement>('.mobile-detail-bar button')?.click()
      }
      if (event.key !== 'Tab' || !detailRef.current?.contains(document.activeElement)) return
      const targets = Array.from(detailRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), summary, a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')).filter(element => element.getClientRects().length)
      const first = targets[0], last = targets[targets.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === detailRef.current)) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('keydown', handleKey)
      if (main) main.scrollTop = scrollTop
      if (document.querySelector('.task-workspace-detail, .compact-assignment-inspector')) return
      const target = previousFocus?.isConnected && previousFocus !== document.body ? previousFocus : main
      target?.focus({ preventScroll: true })
    }
  }, [mobileDetailOpen])
  useEffect(() => {
    if (!moreOpen) return
    const dismiss = (event: PointerEvent | FocusEvent) => { if (!moreRef.current?.contains(event.target as Node)) setMoreOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { setMoreOpen(false); moreRef.current?.querySelector('button')?.focus() } }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [moreOpen])
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  useEffect(() => {
    if (snapshot && service.isDesktop) void service.refreshAssignmentReminders().catch(() => {
      // Errors are shown when reading or applying the explicit reminder settings.
    })
  }, [snapshot])
  const workspaceReady = !!snapshot
  useEffect(() => {
    const main = mainRef.current
    if (!workspaceReady || !main) return
    // Measure after the AppKit sidebar and page insets. The default Mac window
    // leaves 780pt here. At 740pt the list and detail still get 393pt and 327pt.
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setNarrowWorkspace(entry.contentRect.width < (service.isMacDesktop ? 740 : 700))
    })
    observer.observe(main)
    return () => observer.disconnect()
  }, [workspaceReady])
  const [restorePreview, setRestorePreview] = useState<RestorePreview | null>(null)
  const [restoreLoading, setRestoreLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const hasLoaded = useRef(false)
  const [themePreview, setThemePreview] = useState<Settings['theme'] | null>(null)
  const themeWrites = useRef<Promise<void>>(Promise.resolve())
  const themeRevision = useRef(0)
  const [semesterId, setSemesterId] = useState(() => {
    try { return localStorage.getItem('homeworkbook:view:semester') || '' } catch { return '' }
  })
  const [requestedCourseId, setCourseId] = useState('')
  const courseId = selectedCourseId(snapshot?.courses || [], semesterId, requestedCourseId)
  const [assignmentGroups, setAssignmentGroups] = useState<AssignmentGroup[]>([])
  const [filter, setFilter] = useState<Filter>('open')
  const [search, setSearch] = useState('')
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const [searchScope, setSearchScope] = useState<SearchScope>(emptySearchScope)
  const [searchReset, setSearchReset] = useState(0)
  const [filesVisited, setFilesVisited] = useState(false)
  const [backToFiles, setBackToFiles] = useState(false)
  const viewMemory = useRef(new Map<string, { filter: Filter; search: string; scope: SearchScope; assignment: string; group: string; scroll: number[] }>())
  const viewKey = `${semesterId}:${view}:${view === 'course' ? courseId : ''}`
  // Only a full-screen detail creates a browser entry. Keep the selection in
  // memory so resizing never discards it or writes assignment IDs to history.
  const lastMobileDetail = useRef<{ viewKey: string; assignment: string; group: string; parent: string } | null>(null)
  const ownsMobileHistory = useRef(false)
  useEffect(() => {
    if (service.isDesktop) return
    const onPop = (event: PopStateEvent) => {
      const detail = lastMobileDetail.current
      if (event.state?.homeworkbookDetail) {
        if (!detail || detail.viewKey !== viewKey) {
          history.replaceState({ ...history.state, homeworkbookDetail: false }, '')
          return
        }
        ownsMobileHistory.current = true
        setSelectedId(detail.assignment)
        setSelectedGroupId(detail.group)
        setDetailParentId(detail.parent)
      } else if (ownsMobileHistory.current) {
        ownsMobileHistory.current = false
        setSelectedId('')
        setSelectedGroupId('')
        setDetailParentId('')
      }
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [viewKey])
  useEffect(() => {
    if (service.isDesktop) return
    if (mobileDetailOpen && !history.state?.homeworkbookDetail) {
      history.pushState({ ...history.state, homeworkbookDetail: true }, '')
      ownsMobileHistory.current = true
    }
    if (!history.state?.homeworkbookDetail) return
    if (!ownsMobileHistory.current) {
      // A reload has no selection to restore.
      history.replaceState({ ...history.state, homeworkbookDetail: false }, '')
    } else if (selectedId || selectedGroupId) {
      lastMobileDetail.current = { viewKey, assignment: selectedId, group: selectedGroupId, parent: detailParentId }
    } else {
      history.back()
    }
  }, [mobileDetailOpen, viewKey, selectedId, selectedGroupId, detailParentId])
  const scrollAreas = useCallback(() => [mainRef.current, mainRef.current?.querySelector('.task-workspace-list'), mainRef.current?.querySelector('.overview-body')], [])
  const nextScroll = useRef<number[] | null>(null)
  useEffect(() => {
    if (!snapshot || !semesterId || !snapshot.semesters.some(semester => semester.id === semesterId)) return
    try { localStorage.setItem('homeworkbook:view:semester', semesterId) } catch { /* Navigation continues with in-memory state. */ }
  }, [snapshot, semesterId])
  const searchRevision = useRef(0)
  const deferredSearch = useDeferredValue(search)
  useLayoutEffect(() => {
    if (!nextScroll.current || search !== deferredSearch) return
    const offsets = nextScroll.current
    nextScroll.current = null
    scrollAreas().forEach((area, index) => { if (area) area.scrollTop = offsets[index] || 0 })
  }, [viewKey, scrollAreas, search, deferredSearch])
  const [editor, setEditor] = useState<Assignment | null>(null)
  const [activeModuleId, setActiveModuleId] = useState<string | null>(null)
  const [importInboxOpen, setImportInboxOpen] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const supportsTrash = !service.isCloud || webSync.supportsAssignmentTrash
  const [pendingImportCount, setPendingImportCount] = useState(0)
  const [fileDrawer, setFileDrawer] = useState<{ assignmentId: string; editing?: FileLink; role?: FileRole } | null>(null)
  const [renameLink, setRenameLink] = useState<FileLink | null>(null)
  const [courseEditor, setCourseEditor] = useState<Course | null>(null)
  const [semesterEditor, setSemesterEditor] = useState<Semester | null>(null)
  const [toast, setToast] = useState('')
  const [newAssignmentId, setNewAssignmentId] = useState('')
  const [moduleDescriptors, setModuleDescriptors] = useState<ModuleDescriptor[]>([])
  const [modulesReady, setModulesReady] = useState(false)
  const indexedNavigation = useRef(new Set<string>())
  const refreshRevision = useRef(0)
  const acceptedRefresh = useRef(0)

  const refresh = useCallback(async (checkFiles = true, freshCloud = false, cachedCloud = false) => {
    const revision = ++refreshRevision.current
    const read = service.isCloud && (cachedCloud || freshCloud)
      ? (freshCloud ? webSync.refresh(true).then(() => webSync.snapshot()) : Promise.resolve(webSync.snapshot()))
      : service.snapshot(checkFiles)
    const data = await read.catch(error => { if (!hasLoaded.current) setLoadError(errorText(error)); throw error })
    // Cloud snapshots already follow server cursors. For local reads, only a newer
    // successful response supersedes this one; a failed refresh must not discard it.
    if (!service.isCloud && revision < acceptedRefresh.current) return
    acceptedRefresh.current = Math.max(acceptedRefresh.current, revision)
    hasLoaded.current = true
    setLoadError('')
    setSnapshot(previous => {
      if (checkFiles || !previous || !service.isDesktop) return data
      const known = new Map(previous.files.map(file => [file.id, file]))
      return { ...data, files: data.files.map(file => {
        const last = known.get(file.id)
        return last?.path === file.path && last.missing ? { ...file, missing: true } : file
      }) }
    })
    setSemesterId(current => current && data.semesters.some(s => s.id === current) ? current : data.semesters.find(item => !item.archived)?.id || '')
    setCourseId(current => current && data.courses.some(c => c.id === current) ? current : data.courses[0]?.id || '')
  }, [])
  useEffect(() => { refresh(true, false, true).catch(error => setToast(errorText(error))) }, [refresh])
  useEffect(() => { if (snapshot && service.isCloud) cacheOfflineSnapshot(snapshot) }, [snapshot])
  useEffect(() => { const reload = () => { void refresh().catch(error => setToast(errorText(error))) }; window.addEventListener('homeworkbook:sync-refreshed', reload); return () => window.removeEventListener('homeworkbook:sync-refreshed', reload) }, [refresh])
  useEffect(() => {
    if (!service.isCloud) return
    let live = false
    let retry = false
    let notification: number | undefined
    let cursor: number | undefined
    let baselineChanged = false
    const canRefresh = () => document.visibilityState === 'visible' && navigator.onLine
    const update = (fresh = false) => {
      if (!canRefresh()) return
      void refresh(true, fresh).then(() => { retry = false }).catch(error => { retry = true; setToast(errorText(error)) })
    }
    const poll = () => { if (!live || retry) update() }
    const watch = createSyncWatch(connectBrowserWatch, notice => {
      cursor = notice.cursor
      baselineChanged ||= notice.baseline_changed === true
      notification ??= window.setTimeout(() => {
        notification = undefined
        const changed = baselineChanged || cursor !== webSync.cursor
        baselineChanged = false
        if (changed) update(true)
      }, 250)
    }, connected => { live = connected })
    const visibility = () => {
      if (!canRefresh()) { watch.stop(); return }
      if (webSync.supportsWatch) watch.start()
      poll()
    }
    if (canRefresh() && webSync.supportsWatch) watch.start()
    const timer = window.setInterval(poll, 60_000)
    window.addEventListener('focus', poll)
    window.addEventListener('online', visibility)
    window.addEventListener('offline', visibility)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      watch.stop()
      window.clearTimeout(notification)
      window.clearInterval(timer)
      window.removeEventListener('focus', poll)
      window.removeEventListener('online', visibility)
      window.removeEventListener('offline', visibility)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [refresh])
  const refreshModules = useCallback(async () => { setModuleDescriptors(await service.listModules(appModules.map(module => module.descriptor))); setModulesReady(true) }, [])
  useEffect(() => {
    if (!workspaceReady) return
    const update = () => { void refreshModules().catch(error => setToast(errorText(error))) }
    update(); window.addEventListener('homeworkbook:module-state-changed',update)
    return () => window.removeEventListener('homeworkbook:module-state-changed',update)
  }, [refreshModules, workspaceReady])
  const currentTheme = themePreview ?? snapshot?.settings.theme
  useEffect(() => {
    if (!currentTheme) return
    applyTheme(currentTheme)
  }, [currentTheme])
  useEffect(() => {
    if (!snapshot || !modulesReady || !service.isDesktop) return
    const linkedIds = new Set(snapshot.links.map(link => link.file_id))
    const historyByFile = new Map<string, Snapshot['file_history'][number]>()
    for (const event of snapshot.file_history) if (!historyByFile.has(event.file_id)) historyByFile.set(event.file_id, event)
    const files = snapshot.files.filter(file => linkedIds.has(file.id) && !file.missing).map(file => {
      const history = historyByFile.get(file.id)
      return { path:file.path, file_size:history?.file_size ?? null, modified_at_ms:history?.modified_at_ms ?? null }
    })
    if (!files.length) return
    for (const module of moduleDescriptors.filter(item => item.enabled && item.capabilities.includes('document.navigation.index'))) {
      const key = `${module.id}:${module.version}:${JSON.stringify(files)}`
      if (indexedNavigation.current.has(key)) continue
      indexedNavigation.current.add(key)
      void service.invokeModule(module.id,'document.navigation.index',{ files }).catch(error => {
        indexedNavigation.current.delete(key)
        setToast(`“${module.name}”建立目录索引失败：${errorText(error)}`)
      })
    }
  },[snapshot,moduleDescriptors,modulesReady])
  useEffect(() => { if (!toast) return; const timer = window.setTimeout(() => setToast(''), 5000); return () => window.clearTimeout(timer) }, [toast])

  const refreshAfterWrite = async (success?: string, freshCloud = false) => {
    if (service.isDesktop) window.dispatchEvent(new Event('homeworkbook:local-data-changed'))
    try { await refresh(false, freshCloud); if (success) setToast(success) }
    catch (error) { setToast(`操作已保存，刷新失败，可重新刷新数据。${errorText(error)}`) }
  }
  const run = async (work: () => Promise<unknown>, success?: string, throwOnError = false) => {
    try { await work() } catch (error) {
      setToast(errorText(error))
      if (throwOnError) throw error
      return false
    }
    await refreshAfterWrite(success)
    return true
  }
  const semesterCourses = useMemo(() => snapshot?.courses.filter(c => c.semester_id === semesterId) || [], [snapshot?.courses, semesterId])
  const courseById = useMemo(() => new Map(snapshot?.courses.map(course => [course.id, course])), [snapshot?.courses])
  const activeCourse = courseById.get(courseId)
  const archivedSemesters = useMemo(() => new Set(snapshot?.semesters.filter(item => item.archived).map(item => item.id)), [snapshot?.semesters])
  const archivedView = archivedSemesters.has(semesterId)
  const visibleSemesters = snapshot?.semesters.filter(item => !item.archived || item.id === semesterId) || []
  const acrossSemesters = view === 'all' && searchScope.semester === 'all'
  const semesterNames = useMemo(() => new Map(snapshot?.semesters.map(item => [item.id, item.name])), [snapshot?.semesters])
  const availableSearchCourse = courseById.get(searchScope.course)
  const searchCourseId = view === 'all' && availableSearchCourse && ((acrossSemesters ? !archivedSemesters.has(availableSearchCourse.semester_id) : availableSearchCourse.semester_id === semesterId)) ? availableSearchCourse.id : ''
  const searchLinks = snapshot?.links
  const searchFiles = snapshot?.files
  const searchIndex = useMemo(() => searchLinks && searchFiles ? buildAssignmentSearchIndex({ links: searchLinks, files: searchFiles }, attachmentName) : new Map<string, string[]>(), [searchLinks, searchFiles])
  const scoped = useMemo(() => snapshot?.assignments.filter(a => {
    const course = courseById.get(a.course_id)
    return !!course && (acrossSemesters ? !archivedSemesters.has(course.semester_id) : course.semester_id === semesterId) &&
      (!archivedView || view === 'all' || view === 'course') && (view !== 'course' || a.course_id === courseId)
  }) || [], [snapshot, semesterId, view, courseId, courseById, acrossSemesters, archivedSemesters, archivedView])
  const [clock, setClock] = useState(Date.now)
  useEffect(() => {
    let timer: number | undefined
    const update = () => {
      window.clearInterval(timer)
      if (!workspaceIsVisible()) return
      setClock(Date.now())
      timer = window.setInterval(() => setClock(Date.now()), 60_000)
    }
    update()
    document.addEventListener('visibilitychange', update)
    window.addEventListener(macosWorkspaceVisibility, update)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener(macosWorkspaceVisibility, update)
    }
  }, [])
  const filterClock = ['today', 'week', 'overdue'].includes(filter) ? clock : 0
  const { filtered, searchMatches } = useMemo(() => {
    const terms = searchTerms(deferredSearch)
    const searchMatches = new Map<string, string>()
    const filtered = scoped.filter(item => {
      if (searchCourseId && item.course_id !== searchCourseId) return false
      if (view === 'all' && !matchesDueRange(item.due_at, searchScope.from, searchScope.to, deadlineZone(item))) return false
      if (filter === 'open' && !isOpen(item)) return false
      if (filter === 'doing' && item.status !== 'doing') return false
      if (filter === 'done' && item.status !== 'done') return false
      if (filter === 'submitted' && item.status !== 'submitted') return false
      if (filter === 'overdue' && dueState(item, filterClock) !== 'overdue') return false
      if (filter === 'today' && (!isOpen(item) || !item.due_at || deadlineDay(item.due_at, deadlineZone(item)) !== dayInZone(filterClock, deadlineZone(item)))) return false
      if (filter === 'week' && (!isOpen(item) || !isUpcoming(item, filterClock))) return false
      if (filter === 'planned' && (!isOpen(item) || !getPlannedStart(item))) return false
      if (!terms.length) return true
      const course = courseById.get(item.course_id)
      const match = matchAssignment(item, [course?.name, course?.code].filter(Boolean).join(' '), semesterNames.get(course?.semester_id || '') || '', searchIndex.get(item.id) || [], terms)
      if (match) searchMatches.set(item.id, match)
      return match !== null
    })
    return { filtered, searchMatches }
  }, [scoped, filter, deferredSearch, courseById, searchIndex, semesterNames, view, searchScope.from, searchScope.to, searchCourseId, filterClock])
  const openCount = scoped.filter(isOpen).length
  const fileCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const link of snapshot?.links || []) counts.set(link.assignment_id, (counts.get(link.assignment_id) || 0) + 1)
    return counts
  }, [snapshot?.links])
  const filesFor = useCallback((id: string) => fileCounts.get(id) || 0, [fileCounts])
  const enabledAppModules = useMemo(()=>modulesReady ? appModules.filter(module => moduleDescriptors.find(item => item.id === module.id)?.enabled !== false) : [],[modulesReady,moduleDescriptors])
  const printModules = useMemo(() => moduleDescriptors.filter(module => !module.builtin && module.enabled && module.capabilities.includes('file.print')), [moduleDescriptors])
  const syncModules = useMemo(() => moduleDescriptors.filter(module => module.enabled && module.capabilities.includes('assignment.sync.snapshot')), [moduleDescriptors])
  const importSourcesReady = !!snapshot && syncModules.length > 0
  useEffect(() => {
    if (!service.isDesktop || !importSourcesReady) return
    let active = true
    let timer: number | undefined
    let running = false
    const check = async () => {
      if (!active || running || !workspaceIsVisible() || !navigator.onLine) return
      running = true
      window.clearTimeout(timer)
      try {
        let count = 0
        for (const module of syncModules) {
          if (!active || !workspaceIsVisible()) return
          try {
            const source = await readImportSource(module.id)
            if (!active || !workspaceIsVisible()) return
            count += (await service.previewAssignmentImport(module.id, source)).items.length
          } catch { /* The review panel presents source errors. */ }
        }
        if (active && workspaceIsVisible()) setPendingImportCount(count)
      } finally {
        running = false
        if (active && workspaceIsVisible() && navigator.onLine) timer = window.setTimeout(() => void check(), importCheckIntervalMs)
      }
    }
    const update = () => {
      if (!workspaceIsVisible() || !navigator.onLine) window.clearTimeout(timer)
      else void check()
    }
    document.addEventListener('visibilitychange', update)
    window.addEventListener(macosWorkspaceVisibility, update)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    window.addEventListener('homeworkbook:import-reviewed', update)
    timer = window.setTimeout(() => void check(), 0)
    return () => {
      active = false
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener(macosWorkspaceVisibility, update)
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
      window.removeEventListener('homeworkbook:import-reviewed', update)
    }
  }, [importSourcesReady, syncModules])
  useEffect(() => {
    if (!snapshot || !modulesReady) return
    const extensions=enabledAppModules.flatMap(module=>module.assignmentList?[module.assignmentList]:[])
    if(!extensions.length){setAssignmentGroups([]);setSelectedGroupId('');return}
    let alive = true
    void Promise.all(extensions.map(extension=>extension.loadGroups(snapshot))).then(values=>{ if (alive) setAssignmentGroups(values.flat()) }).catch(error=>{ if (alive) setToast(errorText(error)) })
    return () => { alive = false }
  },[snapshot,modulesReady,enabledAppModules])
  // Action lists show real assignments. Plans have their own management view.
  const visibleAssignments = filtered
  const overviewGroups = useMemo(() => { const courseIds = new Set(semesterCourses.map(course => course.id)); return assignmentGroups.filter(group => courseIds.has(group.course_id)) }, [assignmentGroups, semesterCourses])
  const groupLabels = useMemo(() => Object.fromEntries(overviewGroups.flatMap(group => group.assignment_ids.map(id => [id, group.title]))), [overviewGroups])
  const selected = selectedId ? snapshot?.assignments.find(assignment => assignment.id === selectedId) : undefined
  const selectedGroup = assignmentGroups.find(group => group.id === selectedGroupId)
  const currentLinks = useMemo(() => selectedId ? snapshot?.links.filter(link => link.assignment_id === selectedId) || [] : [], [snapshot?.links, selectedId])
  const currentFileHistory = useMemo(() => {
    if (service.isDesktop || !selectedId || !snapshot) return []
    const ids = new Set(currentLinks.map(link => link.file_id))
    for (const event of snapshot.file_history) if (event.assignment_id === selectedId) ids.add(event.file_id)
    return snapshot.file_history.filter(event => ids.has(event.file_id))
  }, [snapshot, currentLinks, selectedId])
  const saveSettings = async (payload: Settings) => { const saved = await run(() => service.saveSettings(payload), '设置已保存'); if (saved) applyTheme(payload.theme) }
  const setTheme = (theme: Settings['theme']) => {
    if (!snapshot) return
    const revision = ++themeRevision.current
    setThemePreview(theme)
    applyTheme(theme)
    // Keep rapid selections ordered and avoid painting an older in-flight response.
    themeWrites.current = themeWrites.current.then(async () => {
      const saved = await run(() => service.saveSettings({ ...snapshot.settings, theme }), '主题已更新')
      if (revision !== themeRevision.current) return
      setThemePreview(null)
      if (!saved) applyTheme(snapshot.settings.theme)
    })
  }
  const restoreSearch = (value: string) => {
    setSearch(value)
    if (service.isMacDesktop) setSearchReset(++searchRevision.current)
  }
  const changeSearch = (value: string) => {
    setSearch(value)
    setSelectedId('')
  }
  const clearSearch = () => {
    restoreSearch('')
    setSelectedId('')
  }
  const hasSearchScope = acrossSemesters || !!searchCourseId || !!(view === 'all' && (searchScope.from || searchScope.to))
  const clearAssignmentFilters = () => { clearSearch(); setSearchScope(emptySearchScope); selectFilter('all') }
  const changeSearchScope = (scope: SearchScope) => { setSearchScope(scope); setSelectedId(''); setSelectedGroupId('') }
  const applySavedView = (saved: SavedAssignmentView) => {
    const { semester, course, from, to, query, filter: savedFilter } = saved
    const selectedCourse = courseById.get(course)
    const validCourse = selectedCourse && (semester === 'all' ? !archivedSemesters.has(selectedCourse.semester_id) : selectedCourse.semester_id === semesterId)
    if (course && !validCourse) setToast('保存视图中的课程在当前范围内不可用，已忽略该课程条件')
    changeSearchScope({ semester, course: validCourse ? course : '', from, to })
    selectFilter(savedFilter)
    restoreSearch(query)
  }
  const restoreListPosition = useRef<ReturnType<typeof rememberListPosition>>(null)
  const navigate = (next: View, nextSemester = semesterId, nextCourse = courseId, override?: { filter: Filter; assignment?: string }) => {
    const key = `${nextSemester}:${next}:${next === 'course' ? nextCourse : ''}`
    if (key === viewKey && !override) return
    restoreListPosition.current = null
    viewMemory.current.set(viewKey, {
      filter, search, scope: searchScope,
      assignment: view === 'files' || detailParentId ? '' : selectedId,
      group: detailParentId || selectedGroupId,
      scroll: scrollAreas().map(area => area?.scrollTop || 0),
    })
    const previous = override ? undefined : viewMemory.current.get(key)
    const assignment = override?.assignment || (previous?.assignment && snapshot?.assignments.some(item => item.id === previous.assignment) ? previous.assignment : '')
    nextScroll.current = previous?.scroll || []
    if (key === viewKey) { scrollAreas().forEach(area => { if (area) area.scrollTop = 0 }); nextScroll.current = null }
    setFiltersExpanded(false)
    setSemesterId(nextSemester); setCourseId(nextCourse); setView(next)
    setDetailParentId(''); setMoreOpen(false)
    setFilter(override?.filter || previous?.filter || 'open'); restoreSearch(previous?.search || '')
    setSearchScope(previous?.scope || emptySearchScope)
    setSelectedId(isMobile ? override?.assignment || '' : assignment)
    setSelectedGroupId(isMobile ? '' : previous?.group || '')
    setBackToFiles(false)
    if (next === 'files') { setFilesVisited(true); void refresh().catch(error => setToast(errorText(error))) }
  }
  const openCourse = (id: string) => navigate('course', semesterId, id)
  const chooseView = (next: View) => navigate(next)
  const showAssignments = (nextFilter: OverviewFilter) => navigate('all', semesterId, courseId, { filter: nextFilter })
  const rememberDetailOpener = (opener?: HTMLElement | null) => {
    detailOpener.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    if (service.isMacDesktop) restoreListPosition.current = rememberListPosition(detailOpener.current)
  }
  const openOverviewAssignment = (id: string, opener?: HTMLElement | null) => {
    rememberDetailOpener(opener)
    setBackToFiles(false)
    setDetailParentId(''); setSelectedId(id); setSelectedGroupId(''); setMoreOpen(false)
  }
  const openOverviewGroup = (id: string) => {
    rememberDetailOpener()
    setDetailParentId(''); setSelectedGroupId(id); setSelectedId(''); setMoreOpen(false)
  }
  const seriesScrollArea = () => detailRef.current?.querySelector('.mobile-detail-body') ||
    document.querySelector('.compact-assignment-inspector .modal-body') ||
    (service.isMacDesktop ? inspectorRef.current?.querySelector('.detail-series') : inspectorRef.current)
  useLayoutEffect(() => {
    const pane = inspectorRef.current
    if (!pane || (!selectedId && !selectedGroupId)) return
    pane.scrollTop = 0
    // A keyboard user should reach the new detail without tabbing through the list.
    const focused = document.activeElement
    if (focused === document.body || (focused?.matches(':focus-visible') && focused.closest('.task-workspace-list'))) {
      pane.focus({ preventScroll: true })
    }
  }, [selectedId, selectedGroupId, isMobile, compactInspector])
  const openGroupAssignment = (id: string) => {
    parentDetail.current = { scrollTop: seriesScrollArea()?.scrollTop || 0, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null }
    setDetailParentId(selectedGroupId); setSelectedGroupId(''); setSelectedId(id)
    requestAnimationFrame(() => {
      const body = detailRef.current?.querySelector('.mobile-detail-body') || document.querySelector('.compact-assignment-inspector .modal-body') || inspectorRef.current
      if (body) body.scrollTop = 0
      const target = detailRef.current || inspectorRef.current || document.querySelector<HTMLElement>('.compact-assignment-inspector')
      target?.focus({ preventScroll: true })
    })
  }
  const closeDetail = () => {
    if (detailParentId && assignmentGroups.some(group => group.id === detailParentId)) {
      setSelectedGroupId(detailParentId); setSelectedId(''); setDetailParentId('')
      requestAnimationFrame(() => { const body = seriesScrollArea(); if (body) body.scrollTop = parentDetail.current.scrollTop; if (parentDetail.current.focus?.isConnected) parentDetail.current.focus.focus({ preventScroll: true }); else detailRef.current?.focus({ preventScroll: true }) })
    } else { setSelectedId(''); setSelectedGroupId(''); setDetailParentId('') }
  }
  const clearInspector = () => {
    setSelectedId('')
    setSelectedGroupId('')
    setDetailParentId('')
    const opener = detailOpener.current
    detailOpener.current = null
    restoreListPosition.current = null
    return opener
  }
  const dismissInspector = () => {
    const restorePosition = restoreListPosition.current
    const opener = clearInspector()
    const restoreFocus = () => {
      restorePosition?.()
      const target = opener?.isConnected && opener !== document.body ? opener : mainRef.current
      target?.focus({ preventScroll: true })
    }
    if (compactInspector || service.isMacDesktop) requestAnimationFrame(restoreFocus)
    else restoreFocus()
  }
  const saveAssignment = async (payload: Assignment) => {
    const success = editor?.id ? '作业已更新' : '作业已创建'
    const { id, assignment, recent_values } = await service.saveAssignmentForView(payload, editor?.id ? editor : undefined)
    if (assignment && refreshRevision.current === acceptedRefresh.current) {
      acceptedRefresh.current = ++refreshRevision.current
      setSnapshot(previous => previous && {
        ...previous,
        assignments: previous.assignments.some(row => row.id === id)
          ? previous.assignments.map(row => row.id === id ? assignment : row)
          : [...previous.assignments, assignment],
        recent_values: { ...previous.recent_values, ...recent_values },
      })
      window.dispatchEvent(new Event('homeworkbook:local-data-changed'))
      setToast(success)
    } else await refreshAfterWrite(success, service.isCloud)
    if (!editor?.id) setNewAssignmentId(id)
    setEditor(current => current === editor ? null : current)
  }
  const setStatus = async (item: Assignment, status: Status) => {
    await service.setAssignmentStatus(item.id, status)
    acceptedRefresh.current = ++refreshRevision.current
    setSnapshot(previous => previous && { ...previous, assignments: previous.assignments.map(row => row.id === item.id ? (service.isCloud ? webSync.withAssignmentStatus(row, status) : { ...row, status }) : row) })
    setToast('状态已更新')
    if (service.isDesktop) window.dispatchEvent(new Event('homeworkbook:local-data-changed'))
    if (item.source_name === '周期作业') void refresh(false).catch(error => setToast(errorText(error)))
  }
  const deleteSelected = async () => {
    if (!selected || !supportsTrash) return
    try { await service.trashAssignment(selected.id) } catch (error) { setToast(errorText(error)); return }
    setSelectedId(''); closeDetail()
    await refreshAfterWrite('已移入回收站', true)
  }
  const deleteSemester = async (id: string) => {
    const semester = snapshot?.semesters.find(item => item.id === id)
    if (!snapshot || !semester) return
    const courseIds = new Set(snapshot.courses.filter(item => item.semester_id === id).map(item => item.id))
    const assignmentCount = snapshot.assignments.filter(item => courseIds.has(item.course_id)).length
    if (!window.confirm(`确定删除“${semester.name}”吗？\n\n将同时删除 ${courseIds.size} 门课程、${assignmentCount} 项作业及其关联记录。磁盘中的学习文件不会删除。`)) return
    const okay = await run(() => service.deleteSemester(id), '学期已删除')
    if (okay) { setSelectedId(''); setView('overview') }
  }
  const relink = async (file: FileAsset) => { const paths = await service.pickFiles(); if (paths[0]) void run(() => service.relinkFile(file.id, paths[0]), '文件已重新定位') }

  const detailGroup = selectedGroup || assignmentGroups.find(group => group.id === detailParentId)
  const detailExtension = enabledAppModules.find(module => module.id === detailGroup?.module_id)?.assignmentList
  const GroupDetail = detailExtension?.Detail
  const inspectorTools = backToFiles ? <div className="workspace-inspector-tools"><button className="workspace-back glass-control glass-control-pill" onClick={() => chooseView('files')}><ArrowLeft size={16} aria-hidden="true" />返回文件</button></div> : detailParentId ? <div className="workspace-inspector-tools">
    <button className="workspace-back glass-control glass-control-pill" onClick={closeDetail}><ArrowLeft size={16} aria-hidden="true" />返回周期计划</button>
  </div> : null
  // Keep the source plan mounted while reading a child; returning then restores
  // its scroll position and original focused control without an async reload.
  const detailContent = snapshot && (detailGroup || selected) ? <>
    {detailGroup && GroupDetail ? <div className="detail-series" hidden={!!detailParentId} inert={detailParentId ? true : undefined}><GroupDetail key={detailGroup.id} group={detailGroup} snapshot={snapshot} onRefresh={refresh} onEditAssignment={setEditor} onOpenAssignment={openGroupAssignment}/></div> : null}
    {!selectedGroup && selected ? <AssignmentDetail printModules={printModules} item={selected} onClose={!isMobile && !compactInspector ? dismissInspector : undefined} course={snapshot.courses.find(c => c.id === selected.course_id)} links={currentLinks} files={snapshot.files} fileHistory={currentFileHistory} onEdit={() => setEditor(selected)} onDelete={supportsTrash ? deleteSelected : undefined} onAddFile={role => setFileDrawer({ assignmentId: selected.id, role })} onEditLink={editing => setFileDrawer({ assignmentId: selected.id, editing })} onRename={setRenameLink} onStatus={status => setStatus(selected,status)} onWorkflowChanged={refreshAfterWrite} onRelink={relink} addon={enabledAppModules.map(module=>{const Addon=module.assignmentList?.AssignmentAddon;return Addon?<Addon key={module.id} assignment={selected} snapshot={snapshot}/>:null})}/> : null}
  </> : null

  const chooseSemester = (id: string) => {
    if (!snapshot?.semesters.some(semester => semester.id === id)) return
    navigate(view, id, snapshot.courses.find(course => course.semester_id === id)?.id || '')
  }
  const recurringModule = enabledAppModules.find(module => module.assignmentList)
  const openPlanEditor = () => { if (recurringModule) setActiveModuleId(recurringModule.id) }
  const addAssignment = () => {
    if (!semesterCourses.length || archivedView) return
    const course = view === 'course' ? activeCourse : semesterCourses.length === 1 ? semesterCourses[0] : undefined
    setEditor(blankAssignment(course?.id || ''))
  }
  const addCurrentItem = () => view === 'plans' ? openPlanEditor() : addAssignment()
  const addCourse = () => { if (semesterId && !archivedView) setCourseEditor({ id: '', semester_id: semesterId, name: '', code: '', folder_path: '' }) }
  const toggleTheme = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark')
  const showPlans = enabledAppModules.some(module => module.assignmentList)
  const showAddAssignment = !archivedView && view !== 'files' && view !== 'settings'
  const canAddAssignment = !archivedView && semesterCourses.length > 0 && (view !== 'course' || !!activeCourse)
  const showSearch = view === 'all' || view === 'course'
  const selectFilter = (next: Filter) => {
    if (next === filter) return
    setFilter(next)
    clearInspector()
  }
  const activeFilter = assignmentFilters.find(option => option.id === filter)
  const extraFilter = !quickFilters.includes(filter)
  const scopeSummary = [
    acrossSemesters && '跨学期',
    searchCourseId && availableSearchCourse?.name,
    view === 'all' && (searchScope.from || searchScope.to) && '已选日期',
  ].filter(Boolean).join(' · ')
  const inboxLabel = pendingImportCount ? `导入待审核 (${pendingImportCount})` : '导入待审核'
  const showInbox = syncModules.length > 0
  const semesters = snapshot?.semesters
  const creationModules = useMemo(() => view === 'plans' ? enabledAppModules.filter(module => !module.assignmentList) : enabledAppModules, [view, enabledAppModules])
  const chrome = useMemo<Omit<MacosChromeState, 'blocked'> | null>(() => {
    if (!service.isMacDesktop || !semesters || !modulesReady) return null
    return {
      semesters: semesters.filter(item => !item.archived || item.id === semesterId).map(({ id, name, archived }) => ({ id, name: archived ? `${name}（归档）` : name })),
      courses: semesterCourses.map(({ id, name }) => ({ id, name })),
      semesterId, courseId: view === 'course' ? courseId : '', view,
      showPlans, showSearch, searchReset, searchText: search, showAddAssignment, canAddAssignment,
      assignmentFilter: showSearch ? { selected: filter, options: [...assignmentFilters] } : null,
      tools: showAddAssignment ? [
        ...creationModules.flatMap(module => module.actionLabel ? [{ id: `module:${module.id}`, name: module.actionLabel }] : []),
        ...(showInbox ? [{ id: 'inbox', name: inboxLabel }] : []),
      ] : [],
      theme: currentTheme ?? 'system',
    }
  }, [semesters, semesterCourses, semesterId, courseId, view, showPlans, showSearch, searchReset, search, showAddAssignment, canAddAssignment, filter, creationModules, showInbox, inboxLabel, currentTheme, modulesReady])
  const nativeChrome = useMacosChrome(chrome, ({ action, value, searchReset: revision }) => {
    if (action === 'view') {
      switch (value) {
        case 'overview': case 'all': case 'files': case 'settings': chooseView(value); break
        case 'plans': if (showPlans) chooseView(value); break
      }
    } else if (action === 'semester') chooseSemester(value)
    else if (action === 'course' && semesterCourses.some(course => course.id === value)) openCourse(value)
    else if (action === 'edit-course') {
      const course = semesterCourses.find(item => item.id === value)
      if (course) setCourseEditor(course)
    }
    else if ((action === 'search-start' || action === 'search') && showSearch && revision === searchRevision.current) {
      if (service.isMacDesktop && narrowWorkspace && detailContent) clearInspector()
      if (action === 'search') setSearch(value)
    } else if (action === 'filter' && showSearch) {
      const next = assignmentFilters.find(option => option.id === value)
      if (next) selectFilter(next.id)
    } else if (action === 'tool' && showAddAssignment) {
      if (value === 'inbox' && showInbox) setImportInboxOpen(true)
      else {
        const module = enabledAppModules.find(item => item.actionLabel && value === `module:${item.id}`)
        if (module) setActiveModuleId(module.id)
      }
    } else if (action === 'quick-add-assignment' && canAddAssignment) addAssignment()
    else if (action === 'add-course' && semesterId) addCourse()
    else if (action === 'add-assignment' && showAddAssignment) addCurrentItem()
    else if (action === 'set-theme' && (value === 'system' || value === 'light' || value === 'dark')) setTheme(value)
  })

  const drawerAssignment = snapshot?.assignments.find(item => item.id === fileDrawer?.assignmentId)
  const drawerValid = !!drawerAssignment && courseById.has(drawerAssignment.course_id) &&
    (!fileDrawer?.editing || !!snapshot?.links.some(link => link.id === fileDrawer.editing?.id))
  useEffect(() => {
    if (!fileDrawer || drawerValid) return
    const frame = requestAnimationFrame(() => {
      setFileDrawer(current => current === fileDrawer ? null : current)
      if (!drawerAssignment) {
        setSelectedId(current => current === fileDrawer.assignmentId ? '' : current)
        setDetailParentId('')
        if (!isMobile) mainRef.current?.focus({ preventScroll: true })
      }
      setToast('作业或附件关联已在其他位置移除，已关闭附件编辑。')
    })
    return () => cancelAnimationFrame(frame)
  }, [fileDrawer, drawerValid, drawerAssignment, isMobile])
  const detailCovered = !!(restorePreview || editor || fileDrawer && drawerValid || renameLink || activeModuleId || importInboxOpen || courseEditor || semesterEditor)
  const webActions = nativeChrome ? creationModules.filter(module => !module.actionLabel) : creationModules
  const nativeCompactDetail = nativeChrome && narrowWorkspace && !!detailContent
  useLayoutEffect(() => {
    if (nativeChrome && !nativeCompactDetail && (selectedId || selectedGroupId)) restoreListPosition.current?.()
  }, [nativeChrome, nativeCompactDetail, selectedId, selectedGroupId])
  useEffect(() => {
    if (nativeCompactDetail) inspectorRef.current?.focus({ preventScroll: true })
  }, [nativeCompactDetail])

  if (!snapshot) return <StartupScreen error={loadError} onRetry={() => { setToast(''); setLoadError(''); void refresh().catch(error => setToast(errorText(error))) }} />
  const setup = !snapshot.semesters.length ? 'semester'
    : !semesterId ? 'archived'
    : !semesterCourses.length && !archivedView ? 'course'
    : null
  // Keep cross-semester search available when only the current semester is empty.
  const setupOnly = !!setup && !(view === 'all' && snapshot.courses.some(course => !archivedSemesters.has(course.semester_id)))
  const startSetup = () => {
    if (setup === 'semester') setSemesterEditor({ id: '', name: '', source_root: '' })
    if (setup === 'archived') chooseView('settings')
    if (setup === 'course') addCourse()
  }

  const showCompactDetail = compactInspector && !!detailContent
  const scopeToggle = view === 'all' ? <button className="scope-toggle" type="button" aria-label="筛选与视图" aria-controls="assignment-options"
    aria-expanded={filtersExpanded} data-active={hasSearchScope || undefined} onClick={() => setFiltersExpanded(open => !open)}>
    <SlidersHorizontal size={16} aria-hidden="true" />{nativeChrome ? '筛选与视图' : '筛选'}
  </button> : null
  const toastMessage = toast ? <div className="toast" role="status">
    <AlertCircle size={17} aria-hidden="true" /><span>{toast}</span>
    {toast === '作业已创建' && newAssignmentId ? <button type="button" onClick={() => {
      const assignment = snapshot.assignments.find(item => item.id === newAssignmentId)
      const course = assignment && courseById.get(assignment.course_id)
      if (course) navigate('all', course.semester_id, course.id, { filter: 'all', assignment: newAssignmentId })
      setToast('')
    }}>打开作业</button> : null}
    <button onClick={() => setToast('')} aria-label="关闭提示"><X size={15} /></button>
  </div> : null

  return <div className="app-shell" data-view={view} data-touch-layout={isMobile || undefined} data-compact-workspace={compactInspector || undefined} data-native-chrome={nativeChrome || undefined} data-native-workspace={nativeChrome && !isMobile || undefined} onDragStart={event => event.preventDefault()} onDragOver={event => event.preventDefault()} onDrop={event => event.preventDefault()}>
    {isMobile && !nativeChrome ? <header className="mobile-topbar" inert={mobileDetailOpen || undefined}><a className="mobile-brand" href="#" onClick={event => { event.preventDefault(); chooseView('overview') }}><BookOpen size={22} strokeWidth={2} /><strong>作业簿</strong></a><div className="mobile-semester"><select value={semesterId} disabled={!visibleSemesters.length} aria-label="选择学期" onChange={event => chooseSemester(event.target.value)}>{!visibleSemesters.length ? <option value="">暂无进行中的学期</option> : null}{visibleSemesters.map(semester => <option key={semester.id} value={semester.id}>{semester.name}{semester.archived ? '（归档）' : ''}</option>)}</select><ChevronDown size={14} /></div></header> : null}
    {!nativeChrome ? <aside className="sidebar"><div className="brand"><div className="brand-mark"><BookOpen size={26} strokeWidth={1.8} /></div><div><strong>作业簿</strong></div></div>
      <div className="semester-row"><CalendarDays className="semester-icon" size={16} aria-hidden="true" /><select value={semesterId} disabled={!visibleSemesters.length} onChange={event => chooseSemester(event.target.value)} aria-label="选择学期">{!visibleSemesters.length ? <option value="">暂无进行中的学期</option> : null}{visibleSemesters.map(s => <option value={s.id} key={s.id}>{s.name}{s.archived ? '（归档）' : ''}</option>)}</select><ChevronDown className="semester-chevron" size={15} aria-hidden="true" /></div>
      <nav className="main-nav" aria-label="主导航"><button className={view === 'overview' ? 'active' : ''} aria-current={view === 'overview' ? 'page' : undefined} onClick={() => chooseView('overview')}><ClipboardList size={19} />待办</button><button className={view === 'all' ? 'active' : ''} aria-current={view === 'all' ? 'page' : undefined} onClick={() => chooseView('all')}><FileText size={19} />作业</button>{enabledAppModules.some(module => module.assignmentList) ? <button className={view === 'plans' ? 'active' : ''} aria-current={view === 'plans' ? 'page' : undefined} onClick={() => chooseView('plans')}><Repeat2 size={19} />周期计划</button> : null}<button className={view === 'files' ? 'active' : ''} aria-current={view === 'files' ? 'page' : undefined} onClick={() => chooseView('files')}><Folder size={19} />文件</button><button className={view === 'settings' ? 'active' : ''} aria-current={view === 'settings' ? 'page' : undefined} onClick={() => chooseView('settings')}><Settings2 size={19} />设置</button></nav>
      <div className="sidebar-section-title"><span>我的课程</span><button className="icon-button tiny" disabled={!semesterId || archivedView} onClick={addCourse} title="添加课程"><Plus size={18} /></button></div><nav className="course-nav" aria-label="课程">{semesterCourses.map(course => <button key={course.id} className={view === 'course' && course.id === courseId ? 'active' : ''} aria-current={view === 'course' && course.id === courseId ? 'page' : undefined} onClick={() => openCourse(course.id)} title={course.name}><BookOpen className="course-nav-icon" size={18} strokeWidth={1.6} /><span>{course.name}</span></button>)}</nav>
      <div className="sidebar-bottom"><button onClick={toggleTheme}>{snapshot.settings.theme === 'dark' ? <Sun size={18} /> : <Moon size={18} />}{snapshot.settings.theme === 'system' ? '切换明暗' : snapshot.settings.theme === 'dark' ? '浅色模式' : '深色模式'}</button></div>
    </aside> : null}
    <main ref={mainRef} tabIndex={-1} className="main-content" inert={mobileDetailOpen || undefined}>

      {(view === 'course' || view === 'overview' || view === 'all' || view === 'plans') ? <>
        {!nativeCompactDetail && <div className="page-header">
          <div><h1 title={view === 'course' ? activeCourse?.name : undefined}>{view === 'course' ? activeCourse?.name || '课程' : view === 'overview' ? '待办' : view === 'plans' ? '周期计划' : '作业'}</h1>{!setupOnly && view !== 'overview' ? <p>{view === 'plans' ? `${overviewGroups.length} 个计划` : `${scoped.length} 项作业 · ${openCount} 项未提交`}</p> : null}</div>
          {!setup ? <div className="header-actions desktop-actions">
            {!nativeChrome && showInbox ? <button className="button button-quiet" onClick={() => setImportInboxOpen(true)}><Inbox size={17}/>{inboxLabel}</button> : null}
            {showAddAssignment ? webActions.map(module => <module.Action key={module.id} onOpen={() => setActiveModuleId(module.id)} />) : null}
            {!nativeChrome ? <button className="button button-primary glass-control glass-control-pill glass-control-accent" disabled={!canAddAssignment} onClick={addCurrentItem}><Plus size={18} />{view === 'plans' ? '新建周期计划' : '新建作业'}</button> : null}
          </div> : null}
          {!setup && isMobile && (!nativeChrome || webActions.length > 0) ? <div className="mobile-header-actions"><div className="mobile-more" ref={moreRef}>
            <button className="mobile-create glass-control glass-control-accent" aria-label="新增" aria-expanded={moreOpen} aria-controls="mobile-create-actions" onClick={() => setMoreOpen(open => !open)}><Plus size={23} /></button>
            {moreOpen ? <div className="mobile-more-menu" id="mobile-create-actions" onClick={() => {
              moreRef.current?.querySelector('button')?.focus({ preventScroll: true })
              setMoreOpen(false)
            }}>
              {!nativeChrome ? <button className="button button-quiet" disabled={!canAddAssignment} onClick={addCurrentItem}><Plus size={17} />{view === 'plans' ? '新建周期计划' : '新建作业'}</button> : null}
              {showAddAssignment ? webActions.map(module => <module.Action key={module.id} onOpen={() => setActiveModuleId(module.id)} />) : null}
              {!nativeChrome && showPlans && view !== 'plans' ? <button className="button button-quiet" onClick={() => chooseView('plans')}><Repeat2 size={17} />管理周期计划</button> : null}
              {syncModules.length ? <button className="button button-quiet" onClick={() => setImportInboxOpen(true)}><Inbox size={17} />导入待审核{pendingImportCount ? ` (${pendingImportCount})` : ''}</button> : null}
              {service.isCloud ? <button className="button button-quiet" onClick={() => void refresh().catch(error => setToast(errorText(error)))}>刷新数据</button> : null}
            </div> : null}
          </div></div> : null}
        </div>}
        {setup ? <section className="workspace-setup" data-standalone={setupOnly || undefined} aria-label="学习空间设置">
          {setupOnly && (setup === 'course' ? <BookOpen size={30} aria-hidden="true" /> : <CalendarDays size={30} aria-hidden="true" />)}
          <div><h2>{setupCopy[setup].title}</h2><p>{setupCopy[setup].hint}</p></div>
          <button className="button button-primary" type="button" onClick={startSetup}>{setupCopy[setup].action}</button>
        </section> : null}
        {!setupOnly && <div className="task-workspace" data-has-detail={!!detailContent && !compactInspector && !isMobile || undefined} data-native-compact-detail={nativeCompactDetail || undefined}>
          <div className="task-workspace-list" inert={nativeCompactDetail || undefined}>
            {view === 'overview' ? !setup && <Overview key={semesterId} assignments={scoped} groups={overviewGroups} courses={semesterCourses} onOpenAssignment={openOverviewAssignment} now={clock} onViewAll={showAssignments} selectedId={selectedId} /> : view === 'plans' ? <>
              {overviewGroups.length ? <AssignmentTable mode="plans" items={[]} courses={snapshot.courses} selectedId="" onSelect={openOverviewAssignment} filesFor={filesFor} groupRows={overviewGroups.flatMap(group => {
                const extension = enabledAppModules.find(module => module.id === group.module_id)?.assignmentList
                if (!extension) return []
                const Row = extension.Row
                return [{ id: group.id, sortAt: group.next_at, node: <Row group={group} selected={selectedGroupId === group.id} courseName={snapshot.courses.find(course => course.id === group.course_id)?.name || '课程'} fileCount={snapshot.module_file_links.filter(link => link.module_id === group.module_id && link.owner_id === group.id).length} onSelect={() => openOverviewGroup(group.id)} /> }]
              })} /> : <div className="empty-list"><Repeat2 size={28}/><strong>尚无周期计划</strong><span>安排每周或按序生成的作业。</span><button className="button button-primary" disabled={!semesterCourses.length} onClick={openPlanEditor}>新建周期计划</button></div>}
            </> : <>
              <div className="assignment-list-controls" ref={measureListControls} data-expanded={filtersExpanded || undefined}>
              {!nativeChrome ? <div className="section-heading assignment-toolbar">
                {view === 'course' ? <select className="mobile-course-filter" aria-label="切换课程" value={courseId} onChange={event => event.target.value ? openCourse(event.target.value) : chooseView('all')}><option value="">全部课程</option>{semesterCourses.map(course => <option key={course.id} value={course.id}>{course.name}</option>)}</select> : null}
                <div className="search-field"><Search size={16} aria-hidden="true" /><input value={search} onChange={event => changeSearch(event.target.value)} placeholder="搜索作业" aria-label="搜索作业" />{search ? <button className="search-clear" type="button" aria-label="清空搜索" onClick={event => { clearSearch(); event.currentTarget.parentElement?.querySelector('input')?.focus() }}><X size={15} aria-hidden="true" /></button> : null}</div>
                {scopeToggle}
              </div> : scopeToggle}
              {!nativeChrome ? <div className="filter-tabs" role="group" aria-label="筛选作业状态">
                {assignmentFilters.map(({ id, name }) => <button key={id} type="button" data-quick={quickFilters.includes(id) || undefined}
                  aria-pressed={filter === id} className={filter === id ? 'active' : ''} onClick={() => selectFilter(id)}>{name}</button>)}
                <label className={`mobile-filter-more${extraFilter ? ' is-filtered' : ''}`}>
                  <span>{extraFilter ? activeFilter?.name : '更多'}</span><ChevronDown size={14} aria-hidden="true" />
                  <select aria-label="筛选状态" value={filter} onChange={event => selectFilter(event.target.value as Filter)}>
                    {assignmentFilters.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                  </select>
                </label>
              </div> : null}
              {view === 'all' ? <AssignmentSearchControls criteria={{ ...searchScope, course: searchCourseId, filter, query: search }}
                courses={snapshot.courses.filter(course => !archivedSemesters.has(course.semester_id) || course.semester_id === semesterId && !acrossSemesters)} semesters={visibleSemesters} semesterId={semesterId} onScope={changeSearchScope} onApply={applySavedView} /> : null}
              <div className="workspace-results">
                {view === 'all' && supportsTrash ? <button type="button" className="assignment-trash-entry" onClick={() => setTrashOpen(true)}><Trash2 size={14} aria-hidden="true" />回收站</button> : null}
                <span role="status" aria-busy={search !== deferredSearch}>
                  {search !== deferredSearch ? '正在筛选…' : <>{activeFilter?.name}{scopeSummary && <span className="scope-summary"> · {scopeSummary}</span>} · {visibleAssignments.length} 项</>}
                </span>
                {search || hasSearchScope || !['open', 'all'].includes(filter) ? <button onClick={clearAssignmentFilters}>清除筛选</button> : null}
              </div>
              </div>
              <AssignmentTable items={visibleAssignments} courses={snapshot.courses} groupLabels={groupLabels} semesters={acrossSemesters ? semesterNames : undefined} searchMatches={searchMatches} sortByStart={filter === 'planned'} selectedId={selected?.id || ''} onSelect={openOverviewAssignment} filesFor={filesFor}
                emptyFiltered={!!deferredSearch || hasSearchScope || filter !== 'all' && scoped.length > 0} onResetFilters={clearAssignmentFilters} />
            </>}
          </div>
          {!isMobile && !compactInspector && detailContent ? <aside className="task-workspace-detail" ref={inspectorRef} tabIndex={-1}
            aria-label="当前选择的详情" onKeyDown={event => {
              // Portalled workflow dialogs handle their own Escape before the inspector.
              if (!event.currentTarget.contains(event.target as Node)) return
              if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || document.querySelector('[role="menu"]')) return
              event.preventDefault()
              if (detailParentId) closeDetail()
              else dismissInspector()
            }}>
            {inspectorTools ?? (nativeCompactDetail ? <div className="workspace-inspector-tools">
              <button className="workspace-back glass-control glass-control-pill" onClick={dismissInspector}><ArrowLeft size={16} aria-hidden="true" />{view === 'overview' ? '返回待办' : view === 'plans' ? '返回周期计划列表' : '返回作业列表'}</button>
            </div> : null)}
            {selectedGroup && !nativeCompactDetail ? <div className="workspace-inspector-tools">
              <button className="icon-button tiny" type="button" aria-label="关闭详情" title="关闭详情" onClick={dismissInspector}><X size={16} aria-hidden="true" /></button>
            </div> : null}
            {detailContent}
          </aside> : null}
        </div>}
      </> : null}
      {filesVisited ? <div hidden={view !== 'files'} style={view === 'files' ? { display: 'contents' } : undefined}><FilesPage snapshot={snapshot} onRelink={relink} onBatchApplied={async count => {
        await refresh()
        window.dispatchEvent(new Event('homeworkbook:local-data-changed'))
        setToast(`已修复 ${count} 个文件关联`)
      }} onOpenAssignment={id => {
        const assignment = snapshot.assignments.find(item => item.id === id)
        const course = assignment && courseById.get(assignment.course_id)
        if (isMobile && course) { openOverviewAssignment(id); return }
        if (course) { navigate('course', course.semester_id, course.id, { filter: 'all', assignment: id }); setBackToFiles(true) }
      }} onUndo={id => { void run(() => service.undoRename(id), '文件名已撤回') }} /></div> : null}
      {view === 'settings' ? <><SettingsPage snapshot={themePreview ? { ...snapshot, settings: { ...snapshot.settings, theme: themePreview } } : snapshot} onThemeChange={setTheme} onSaveSettings={payload => { void saveSettings(payload) }} onEditCourse={setCourseEditor} onAddSemester={() => setSemesterEditor({ id: '', name: '', source_root: '' })} onDeleteSemester={id => { void deleteSemester(id) }} onToggleSemesterArchive={semester => {
        const archive = !semester.archived
        void run(() => service.setSemesterArchived(semester.id, archive), archive ? '学期已归档' : '学期已恢复').then(saved => {
          if (saved && archive && semester.id === semesterId) {
            const active = snapshot.semesters.find(item => item.id !== semester.id && !item.archived)
            setSemesterId(active?.id || '')
            setCourseId('')
            setSelectedId('')
            setSelectedGroupId('')
          }
        })
      }} onViewArchived={id => navigate('all', id, '', { filter: 'all' })} onSemesterCopied={async result => {
        await refresh()
        window.dispatchEvent(new Event('homeworkbook:local-data-changed'))
        navigate('all', result.semester_id, '')
        setToast(`已复制 ${result.courses_created} 门课程和 ${result.plans_created} 个周期计划`)
      }} onBackup={async () => { const path = await service.pickBackupSave(); if (path) void run(() => service.backup(path), '数据库备份已保存') }} restoreLoading={restoreLoading} onRestore={async () => {
        if (restoreLoading) return
        setRestoreLoading(true)
        try { const path = await service.pickBackupOpen(); if (path) setRestorePreview(await service.previewRestore(path)) }
        catch (error) { setToast(errorText(error)) }
        finally { setRestoreLoading(false) }
      }} /></> : null}
    </main>
    {isMobile && !nativeChrome ? <nav className="mobile-bottom-nav" aria-label="主导航" inert={mobileDetailOpen || undefined}>{([{ key: 'overview', label: '待办', Icon: ClipboardList }, { key: 'all', label: '作业', Icon: FileText }, { key: 'files', label: '文件', Icon: Folder }, { key: 'settings', label: '设置', Icon: Settings2 }] as const).map(({key, label, Icon}) => <button key={key} className={view === key || key === 'all' && (view === 'course' || view === 'plans') ? 'active' : ''} aria-current={view === key || key === 'all' && (view === 'course' || view === 'plans') ? 'page' : undefined} onClick={() => chooseView(key)}><Icon size={21} strokeWidth={1.8} /><span>{label}</span></button>)}</nav> : null}
    {mobileDetailOpen ? <section className="mobile-detail-screen" ref={detailRef} tabIndex={-1} role="dialog" inert={detailCovered || undefined} aria-modal={!detailCovered} aria-label={selectedGroup ? '周期计划详情' : '作业详情'}><div className="mobile-detail-bar"><button className="glass-control" onClick={closeDetail} aria-label={view === 'files' ? '返回文件' : detailParentId ? '周期计划' : '返回'} title={detailParentId ? '周期计划' : '返回'}><ChevronLeft size={21} /></button><span>{selectedGroup ? '周期计划' : '作业详情'}</span></div><div className="mobile-detail-body">{detailContent || <p>这项作业已不在当前列表中。请返回查看其他作业。</p>}</div>{toastMessage}</section> : null}
    {showCompactDetail ? <Modal title={selectedGroup ? '周期计划详情' : '作业详情'} className="compact-assignment-inspector" onClose={detailParentId ? closeDetail : dismissInspector}>{inspectorTools}{detailContent}{toastMessage}</Modal> : null}
    {restorePreview ? <RestoreBackupDialog preview={restorePreview} onClose={() => {
      void service.cancelRestore(restorePreview.token).catch(error => setToast(errorText(error)))
      setRestorePreview(null)
    }} onRestored={message => {
      viewMemory.current.clear()
      setSelectedId('')
      setSelectedGroupId('')
      void run(async () => {}, message)
    }} /> : null}
    {trashOpen ? <AssignmentTrashDialog courses={snapshot.courses} onClose={() => setTrashOpen(false)} onChanged={() => refreshAfterWrite(undefined, true)} /> : null}
    {editor ? <AssignmentEditor initial={editor} courses={editor.id ? snapshot.courses : semesterCourses} semesterNames={semesterNames} recentValues={snapshot.recent_values} onClose={() => setEditor(null)} onSave={saveAssignment} /> : null}
    {enabledAppModules.filter(module => module.id === activeModuleId).map(module => <module.Overlay key={module.id} snapshot={snapshot} onClose={() => setActiveModuleId(null)} onSettings={() => { setActiveModuleId(null); chooseView('settings') }} onSaved={async () => { setActiveModuleId(null); await run(async () => {}, module.savedMessage) }} />)}
    {importInboxOpen && syncModules.length ? <ImportInbox modules={syncModules} snapshot={snapshot} onClose={() => setImportInboxOpen(false)} onSaved={async () => { await refresh(false); window.dispatchEvent(new Event('homeworkbook:import-reviewed')) }}/> : null}
    {fileDrawer && drawerValid ? <FileDrawer snapshot={snapshot} assignmentId={fileDrawer.assignmentId} editing={fileDrawer.editing} initialRole={fileDrawer.role} onClose={() => setFileDrawer(null)} onSaved={async () => { setFileDrawer(current => current === fileDrawer ? null : current); await run(async () => {}, '文件关联已保存') }} onDelete={async id => { const okay = await run(() => service.unlinkFile(id), '文件关联已移除', true); if (!okay) throw new Error('移除失败，请重试'); setFileDrawer(null) }} /> : null}
    {renameLink ? <RenameDialog link={renameLink} file={snapshot.files.find(f => f.id === renameLink.file_id)} onClose={() => setRenameLink(null)} onDone={async () => { await refresh(); setRenameLink(current => current === renameLink ? null : current); setToast('文件已原地重命名，可在文件页撤回') }} /> : null}
    {courseEditor ? <CourseEditor initial={courseEditor} semesters={snapshot.semesters} onClose={() => setCourseEditor(null)} onSave={async value => { const okay = await run(() => service.saveCourse(value), '课程已保存', true); if (!okay) throw new Error('课程保存失败，请重试'); setCourseEditor(null) }} /> : null}
    {semesterEditor ? <SemesterEditor initial={semesterEditor} onClose={() => setSemesterEditor(null)} onSave={async value => { const okay = await run(() => service.saveSemester(value), '学期已保存', true); if (!okay) throw new Error('学期保存失败，请重试'); setSemesterEditor(null) }} /> : null}
    {!mobileDetailOpen && !showCompactDetail && toastMessage}
  </div>
}

export default function Application() { return <SyncGate><App /></SyncGate> }
