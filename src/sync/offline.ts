import type { Snapshot, Status } from '../types'
import { statusLabels } from '../types'
import { deadlineTime, deadlineZone } from '../deadline'
import { getPlannedStart } from '../reminders'

export const offlineStorageKey = 'homeworkbook:offline-workspace:v1'
export const offlineCacheChanged = 'homeworkbook:offline-workspace-changed'
const taskLimit = 1000
const pendingStatuses = new Set<Status>(['todo', 'doing', 'done'])

export interface OfflineTask {
  id: string
  title: string
  course: string
  status: Status
  deadline: string | null
  zone: string
  plannedStart: string | null
}

export interface OfflineSnapshot {
  savedAt: string
  total: number
  tasks: OfflineTask[]
}

// Retain the current authenticated view in memory so opting in needs no extra request.
let onlineSnapshot: Snapshot | undefined
let clearedForSession = false
let clearRevision = 0

function readStored(): OfflineSnapshot | null {
  try {
    const value = JSON.parse(localStorage.getItem(offlineStorageKey) ?? 'null') as OfflineSnapshot | null
    if (!value || typeof value.savedAt !== 'string' || !Number.isFinite(Date.parse(value.savedAt))
      || !Number.isInteger(value.total) || !Array.isArray(value.tasks)
      || value.total < value.tasks.length || value.tasks.length > taskLimit) return null
    const valid = value.tasks.every(task => !!task
      && ['id', 'title', 'course', 'zone'].every(key => typeof task[key as keyof OfflineTask] === 'string')
      && Object.hasOwn(statusLabels, task.status)
      && [task.deadline, task.plannedStart].every(date => date === null || typeof date === 'string'))
    return valid ? value : null
  } catch { return null }
}

export function readOfflineSnapshot(): OfflineSnapshot | null {
  return clearedForSession ? null : readStored()
}

function readConsent() {
  // Keep a structurally valid empty record enabled, including an account with no pending tasks.
  return !clearedForSession && readStored() !== null
}

function buildOfflineSnapshot(data: Snapshot): OfflineSnapshot {
  const archived = new Set(data.semesters.filter(term => term.archived).map(term => term.id))
  const courses = new Map(data.courses.filter(course => !archived.has(course.semester_id)).map(course => [course.id, course.name]))
  const tasks = data.assignments.filter(item => courses.has(item.course_id) && pendingStatuses.has(item.status)).map(item => ({
    id: item.id,
    title: item.title.slice(0, 300),
    course: courses.get(item.course_id)!.slice(0, 160),
    status: item.status,
    deadline: item.due_at,
    zone: deadlineZone(item),
    plannedStart: getPlannedStart(item),
  }))
  const priority = (task: OfflineTask) => deadlineTime(task.deadline, task.zone)
  tasks.sort((left, right) => priority(left) - priority(right) || left.title.localeCompare(right.title))
  return { savedAt: new Date().toISOString(), total: tasks.length, tasks: tasks.slice(0, taskLimit) }
}

function store(snapshot: Snapshot) {
  const next = buildOfflineSnapshot(snapshot)
  localStorage.setItem(offlineStorageKey, JSON.stringify(next))
  window.dispatchEvent(new Event(offlineCacheChanged))
}

export function cacheOfflineSnapshot(data: Snapshot) {
  onlineSnapshot = data
  if (!readConsent()) return
  try { store(data) } catch { /* Keep the last successfully saved snapshot and its timestamp. */ }
}

export function clearOfflineSnapshot(forgetOnlineData = true) {
  clearRevision++
  if (forgetOnlineData) onlineSnapshot = undefined
  clearedForSession = true
  try { localStorage.removeItem(offlineStorageKey) } catch { /* Keep offline data hidden for this session. */ }
  window.dispatchEvent(new Event(offlineCacheChanged))
}

function waitForShell(worker: ServiceWorker) {
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (worker.state === 'activated') finish()
      else if (worker.state === 'redundant') finish(new Error('离线页面未能准备完成，请重试'))
    }
    const timer = window.setTimeout(() => finish(new Error('准备离线页面超时，请重试')), 15_000)
    function finish(error?: Error) {
      worker.removeEventListener('statechange', check)
      window.clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    worker.addEventListener('statechange', check)
    check()
  })
}

export const canEnableOffline = () => window.isSecureContext && 'serviceWorker' in navigator

export async function enableOfflineSnapshot() {
  if (!canEnableOffline()) throw new Error('当前浏览器无法保存离线页面')
  if (!onlineSnapshot) throw new Error('请先联网读取待办')
  const revision = clearRevision
  const registration = await navigator.serviceWorker.register('/offline-worker.js', { scope: '/', updateViaCache: 'none' })
  const worker = registration.active ?? registration.installing ?? registration.waiting
  if (!worker) throw new Error('离线页面暂不可用，请重试')
  await waitForShell(worker)
  if (!onlineSnapshot || revision !== clearRevision) throw new Error('请先授权此设备再启用离线查看')
  clearedForSession = false
  store(onlineSnapshot)
}
