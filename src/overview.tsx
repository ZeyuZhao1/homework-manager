import { deadlineZone } from './deadline'
import { lazy, Suspense, useMemo, useRef, useState } from 'react'
import { ChevronRight, CircleAlert, ListTodo } from 'lucide-react'
import { moveListFocus } from './listNavigation'
import { statusLabels } from './types'
import type { Assignment, Course } from './types'
import type { AssignmentGroup } from './moduleTypes'
import { buildActionQueue, formatActionDeadline } from './actionQueue'
import type { ActionTab } from './actionQueue'
import { CalendarBoundary } from './extensions/calendar/CalendarBoundary'
import { setTodoLayout, useCalendarEnabled, useTodoLayout } from './extensions/calendar/preferences'
import './overview.css'

const queueTabs: ReadonlyArray<{ id: ActionTab; label: string; empty: string }> = [
  { id: 'items', label: '全部待办', empty: '暂无未提交的作业' },
  { id: 'handling', label: '需要处理', empty: '暂无需要处理的作业' },
  { id: 'done', label: '待提交', empty: '暂无待提交的作业' },
]

const CalendarView = lazy(() => import('./extensions/calendar/CalendarView').then(module => ({ default: module.CalendarView })))

export type OverviewFilter = 'overdue' | 'today' | 'week' | 'done' | 'all'

export function Overview({ assignments, groups, courses, now, onOpenAssignment, onViewAll, selectedId = '' }: {
  selectedId?: string
  now: number
  assignments: Assignment[]
  groups: AssignmentGroup[]
  courses: Course[]
  onOpenAssignment: (id: string, opener?: HTMLElement) => void
  onViewAll: (filter: OverviewFilter) => void
}) {
  const calendarEnabled = useCalendarEnabled()
  const layout = useTodoLayout()
  const [layoutError, setLayoutError] = useState('')
  const [tab, setTab] = useState<ActionTab>('items')
  const [visibleCount, setVisibleCount] = useState(50)
  const bodyRef = useRef<HTMLDivElement>(null)
  const chooseTab = (next: ActionTab) => {
    setTab(next)
    setVisibleCount(50)
    bodyRef.current?.scrollTo({ top: 0 })
  }
  const queue = useMemo(() => buildActionQueue(assignments, groups, courses, now), [assignments, groups, courses, now])
  const visible = queue[tab]
  const chooseLayout = (next: 'list' | 'calendar') => { setLayoutError(''); try { setTodoLayout(next) } catch (error) { setLayoutError(error instanceof Error ? error.message : '无法切换视图') } }

  return <div className="overview-content" data-native-overlap>
    <div className="overview-controls" data-native-fixed>
      <div className="overview-meta">
        <div className="overview-summary">
          <span><strong>{queue.items.length}</strong> 项未提交</span>
          {queue.overdueCount ? <button className="text-link is-overdue" onClick={() => onViewAll('overdue')}>{queue.overdueCount} 项逾期</button> : null}
          <button className="text-link" onClick={() => onViewAll('today')}>今日截止</button>
        </div>
        <div className="overview-all"><button type="button" aria-label="查看完整作业列表" data-native-control="overview-all" data-native-symbol="chevron.right" onClick={() => onViewAll('all')}>作业列表 <ChevronRight size={16} aria-hidden="true" /></button></div>
      </div>
      <div className="overview-selectors">
        <div className="overview-tabs touch-segments" role="group" aria-label="筛选待办" data-native-control="overview-tabs">
          {queueTabs.map(({ id, label }) => <button type="button" key={id} className={tab === id ? 'active' : ''} aria-pressed={tab === id} onClick={() => chooseTab(id)}>{label}</button>)}
        </div>
        {calendarEnabled ? <div className="overview-layout touch-segments" role="group" aria-label="待办视图" data-native-control="overview-layout">
          {([['list', '清单'], ['calendar', '日历']] as const).map(([key, label]) => <button type="button" key={key} aria-pressed={layout === key} className={layout === key ? 'active' : ''} onClick={() => chooseLayout(key)}>{label}</button>)}
        </div> : null}
      </div>
      {layoutError && calendarEnabled ? <p role="alert" className="inline-error">{layoutError}</p> : null}
    </div>
    <div className="overview-body" ref={bodyRef} data-native-scroll-under>
      {calendarEnabled && layout === 'calendar' ? <CalendarBoundary onFallback={() => chooseLayout('list')}><Suspense fallback={<p className="overview-queue-empty" role="status">正在打开日历…</p>}><CalendarView filterKey={tab} items={visible} now={now} onOpenAssignment={onOpenAssignment} /></Suspense></CalendarBoundary> : <section className="overview-queue" aria-labelledby="overview-queue-title">
        <div className="overview-queue-heading">
          <h2 id="overview-queue-title">按截止时间</h2>
          {tab !== 'items' ? <span role="status">{visible.length} 项</span> : null}
        </div>
        {visible.length ? <div className="overview-queue-list">{visible.slice(0, visibleCount).map(({ assignment, course, series, overdue }) =>
          <button type="button" aria-current={selectedId === assignment.id || undefined} className={`overview-queue-item${selectedId === assignment.id ? ' selected' : ''}`} key={assignment.id}
            onKeyDown={event => moveListFocus(event, '.overview-queue-list', '.overview-queue-item')}
            onClick={event => onOpenAssignment(assignment.id, event.currentTarget)}>
            <span className="overview-queue-main"><strong>{assignment.title}</strong><span className="overview-queue-meta">{series?.startsWith(`${course} `) ? series : [course, series].filter(Boolean).join(' · ')}</span></span>
            <span className="overview-queue-aside">
              <span className={`overview-queue-date${overdue ? ' is-overdue' : ''}`}>
                {overdue && <><CircleAlert size={14} aria-hidden="true" /><span className="overdue-caption">已逾期</span></>}
                {formatActionDeadline(assignment.due_at, now, deadlineZone(assignment))}
              </span>
              <span className={`status status-${assignment.status}`}>{statusLabels[assignment.status]}</span>
            </span>
            <ChevronRight className="overview-queue-arrow" size={18} aria-hidden="true" />
          </button>)}</div> : <div className="overview-queue-empty"><ListTodo size={22} aria-hidden="true" /><p>{queueTabs.find(option => option.id === tab)?.empty}</p></div>}
        {visible.length > visibleCount ? <div className="overview-more"><span>已显示 {visibleCount} / {visible.length} 项</span><button className="button button-quiet" onClick={() => setVisibleCount(count => count + 50)}>显示更多</button></div> : null}
      </section>}
    </div>
  </div>
}
