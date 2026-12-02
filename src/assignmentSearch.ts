import type { Assignment, Snapshot } from './types'

export const assignmentFilters = [
  { id: 'open', name: '未提交' },
  { id: 'all', name: '全部' },
  { id: 'doing', name: '进行中' },
  { id: 'done', name: '待提交' },
  { id: 'overdue', name: '已逾期' },
  { id: 'week', name: '7 天内' },
  { id: 'submitted', name: '已提交' },
  { id: 'today', name: '今日截止' },
  { id: 'planned', name: '已安排开始' },
] as const
export type AssignmentFilter = (typeof assignmentFilters)[number]['id']
export type SearchScope = { semester: 'current' | 'all'; course: string; from: string; to: string }
export type SearchCriteria = SearchScope & { query: string; filter: AssignmentFilter }
export type SavedAssignmentView = SearchCriteria & { id: string; name: string }

export const emptySearchScope: SearchScope = { semester: 'current', course: '', from: '', to: '' }
export const savedViewLimit = 30
const storageKey = 'homeworkbook:assignment-views:v1'

export function decodeSavedViews(raw: string | null): SavedAssignmentView[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]')
    if (!Array.isArray(parsed)) return []
    const used = new Set<string>()
    return parsed.slice(0, savedViewLimit).flatMap(item => {
      if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' || !item.name.trim() ||
          typeof item.query !== 'string' || !assignmentFilters.some(filter => filter.id === item.filter) ||
          !['current', 'all'].includes(item.semester) || typeof item.course !== 'string' ||
          ![item.from, item.to].every(date => typeof date === 'string' && (!date || /^\d{4}-\d{2}-\d{2}$/.test(date))) ||
          (item.from && item.to && item.to < item.from) || used.has(item.id)) return []
      used.add(item.id)
      return [{ id: item.id, name: item.name.trim().slice(0, 40), query: item.query, filter: item.filter,
        semester: item.semester, course: item.course, from: item.from, to: item.to }]
    })
  } catch {
    return []
  }
}

export function readSavedViews() {
  try { return decodeSavedViews(localStorage.getItem(storageKey)) } catch { return [] }
}

export function storeSavedViews(views: SavedAssignmentView[]) {
  localStorage.setItem(storageKey, JSON.stringify(views))
}

export function sameCriteria(left: SearchCriteria, right: SearchCriteria) {
  return left.semester === right.semester && left.course === right.course && left.from === right.from &&
    left.to === right.to && left.query.trim() === right.query.trim() && left.filter === right.filter
}

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase()

export function buildAssignmentSearchIndex(snapshot: Pick<Snapshot, 'files' | 'links'>, fileName: (file: Snapshot['files'][number]) => string) {
  const names = new Map(snapshot.files.map(file => [file.id, fileName(file)]))
  const index = new Map<string, string[]>()
  for (const link of snapshot.links) {
    const values = [names.get(link.file_id), link.page, link.chapter, link.problem].filter((value): value is string => !!value)
    const previous = index.get(link.assignment_id)
    if (previous) previous.push(...values.filter(value => !previous.includes(value)))
    else if (values.length) index.set(link.assignment_id, values)
  }
  return index
}

export function searchTerms(query: string) {
  return [...new Set(normalize(query.trim()).split(/\s+/).filter(Boolean))]
}

export function matchAssignment(assignment: Assignment, course: string, semester: string, names: string[], terms: string[]): string | null {
  if (!terms.length) return ''
  const fields = [
    { label: '', value: assignment.title },
    { label: '作业说明', value: assignment.description },
    { label: '课程', value: course },
    { label: '学期', value: semester },
    { label: '提交位置', value: assignment.submission_label || '' },
    { label: '提交链接', value: assignment.submission_url || '' },
    ...names.map(name => ({ label: `附件 · ${name}`, value: name })),
  ].map(field => ({ ...field, value: normalize(field.value) }))
  const labels = new Set<string>()
  for (const term of terms) {
    const matched = fields.find(field => field.value.includes(term))
    if (!matched) return null
    if (matched.label) labels.add(matched.label)
  }
  return [...labels].join('、')
}

export function matchesDueRange(due: string | null, from: string, to: string) {
  if (!from && !to) return true
  if (!due) return false
  const date = new Date(due)
  if (!Number.isFinite(date.getTime())) return false
  const localDay = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return (!from || localDay >= from) && (!to || localDay <= to)
}
