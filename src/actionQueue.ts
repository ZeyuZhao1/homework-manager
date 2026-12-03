import { deadlineLabel, deadlineTime, deadlineZone } from './deadline.ts'
import type { Assignment, Course } from './types'
import type { AssignmentGroup } from './moduleTypes'

export type ActionTab = 'items' | 'handling' | 'done'
export type ActionItem = { assignment: Assignment; course: string; series: string | null; overdue: boolean }

/** A queue contains real assignments only; recurring series are context, not additional work. */
export function buildActionQueue(assignments: Assignment[], groups: AssignmentGroup[], courses: Course[], now = Date.now()) {
  const courseNames = new Map(courses.map(course => [course.id, course.name]))
  const seriesNames = new Map<string, string>()
  for (const group of groups) for (const id of group.assignment_ids) {
    if (!seriesNames.has(id)) seriesNames.set(id, group.title)
  }
  const unique = new Map<string, Assignment>()
  for (const assignment of assignments) if (!unique.has(assignment.id)) unique.set(assignment.id, assignment)
  const items: ActionItem[] = [...unique.values()]
    .filter(assignment => assignment.status !== 'submitted')
    .map(assignment => {
      const time = deadlineTime(assignment.due_at, deadlineZone(assignment))
      return {
      assignment,
      course: courseNames.get(assignment.course_id) || '课程',
      series: seriesNames.get(assignment.id) || (assignment.source_name === '周期作业' ? assignment.source_text || '周期作业' : null),
      overdue: time <= now, time,
      }
    })
    .sort((a, b) => a.time - b.time || a.assignment.title.localeCompare(b.assignment.title) || a.assignment.id.localeCompare(b.assignment.id))
  return {
    items,
    handling: items.filter(item => item.assignment.status === 'todo' || item.assignment.status === 'doing'),
    done: items.filter(item => item.assignment.status === 'done'),
    overdueCount: items.filter(item => item.overdue).length,
  }
}

export function formatActionDeadline(value: string | null, now = Date.now(), zone?: string): string {
  return deadlineLabel(value, now, zone)
}
