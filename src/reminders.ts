import type { Assignment } from './types'

export const plannedStartField = 'homeworkbook.planned_start_at'

export function getPlannedStart(assignment: Pick<Assignment, 'custom_fields'>): string | null {
  const date = assignment.custom_fields?.[plannedStartField]
  if (!date || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(date)) return null
  return Number.isFinite(new Date(date).getTime()) ? date : null
}

export function withPlannedStart(fields: Assignment['custom_fields'], date: string | null): Assignment['custom_fields'] {
  const next = { ...fields }
  if (date) next[plannedStartField] = date
  else delete next[plannedStartField]
  return next
}

export type ReminderSettings = {
  on_start: boolean
  due_minutes: number | null
  show_title: boolean
}

export const defaultReminderSettings: ReminderSettings = { on_start: false, due_minutes: null, show_title: false }

export type ReminderResult = {
  settings: ReminderSettings
  mode: 'system' | 'while_running' | 'unavailable' | 'preview'
  permission: 'unknown' | 'granted' | 'denied' | 'not_required'
  scheduled: number
}
