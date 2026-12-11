import { deadlineZone } from './deadline'
import type { Assignment } from './types'

export interface Requirements {
  description: string
  due_at: string | null
  submission_notes: string
  submission_url: string
  deadline_zone: string
}

export interface CheckedFile {
  link_id: string
  file_id: string
  name: string
  bytes: number
  sha256: string | null
}

export interface CheckpointInput { link_id: string | null; note: string; page: string }
export interface Checkpoint extends CheckpointInput { file_name: string; saved_at: string }

export interface SubmissionInput { id: string; file: CheckedFile | null; receipt: string; mark_submitted: boolean }
export interface RevisionInput { id: string; announcement: string; before: Requirements; after: Requirements }

export type Activity =
  | { kind: 'submission'; saved_at: string; destination: string; file: CheckedFile | null; receipt: string; confirmed: boolean }
  | { kind: 'revision'; saved_at: string; announcement: string; before: Requirements; after: Requirements }

export interface Workflow { checkpoint: Checkpoint | null; activity: Activity[] }

export type SharedCheckpoint = CheckpointInput & { saved_at: string }
export type WorkflowAction = 'submission' | 'revision' | 'checkpoint' | 'shared-checkpoint'

export function requirements(item: Assignment): Requirements {
  const { description, due_at, submission_notes, submission_url } = item
  return { description, due_at, submission_notes, submission_url, deadline_zone: deadlineZone(item) }
}

export const requirementFields = [
  ['description', '作业说明'], ['due_at', '截止时间'], ['submission_notes', '提交要求'], ['submission_url', '提交链接'],
] as const
