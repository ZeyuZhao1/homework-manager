export type Status = 'todo' | 'doing' | 'done' | 'submitted'
export type FileRole = 'prompt' | 'reference' | 'solution'
export type Theme = 'light' | 'dark' | 'system'

export interface RestorePreview {
  token: string
  semesters: { name: string; archived: boolean; courses: number; assignments: number }[]
  files: number
  unresolved_files: number
  live_assignments: number
}

export interface Semester { id: string; name: string; source_root: string; archived?: 0 | 1 }
export interface Course { id: string; semester_id: string; name: string; code: string; folder_path: string }
export interface Assignment {
  id: string
  course_id: string
  title: string
  description: string
  due_at: string | null
  status: Status
  submission_label: string
  submission_url: string
  submission_notes: string
  source_name: string
  source_text: string
  created_at: string
  updated_at: string
  custom_fields: Record<string, string>
}
export interface FileAsset { id: string; path: string; missing: boolean; name?: string; cloud_available?: boolean; mime?: string; drive_id?: string; drive_resource_key?: string; drive_unavailable?: boolean }
export interface CommonFile { course_id: string; file_id: string; kind: 'textbook' | 'extra' | 'other'; label: string }
export interface FileLink { id: string; assignment_id: string; file_id: string; role: FileRole; page: string; chapter: string; problem: string; note: string }
export interface RenameEvent { id: string; file_id: string; old_path: string; new_path: string; changed_at: string; undone_at: string | null }
export interface FileHistoryPage { items: FileHistoryEvent[]; next_before: string | null }
export interface FileHistoryEvent { id: string; file_id: string; link_id: string; assignment_id: string; assignment_title: string; event_type: 'tracking_started' | 'content_changed' | 'linked' | 'link_updated' | 'unlinked' | 'common_added' | 'common_updated' | 'common_removed' | 'module_linked' | 'module_unlinked' | 'relocated' | 'renamed' | 'rename_undone' | 'metadata_refreshed'; path: string; details: string; file_size: number | null; modified_at_ms: number | null; occurred_at: string }
export interface ModuleFileLink { id: string; module_id: string; owner_type: string; owner_id: string; owner_label: string; file_id: string; role: string; note: string }
export interface Settings { theme: Theme; naming_template: string; drive_desktop_root?: string }
export interface Snapshot { semesters: Semester[]; courses: Course[]; assignments: Assignment[]; files: FileAsset[]; links: FileLink[]; module_file_links: ModuleFileLink[]; common_files: CommonFile[]; renames: RenameEvent[]; file_history: FileHistoryEvent[]; settings: Settings; recent_values: Record<string, string[]> }
export interface TrashedAssignment { id: string; title: string; course_id: string; trashed_at: string }
export interface AssignmentSaveResult { id: string; assignment?: Assignment | null; recent_values?: Snapshot['recent_values'] | null }
export interface LinkInput { id: string; assignment_id: string; path: string; role: FileRole; page: string; chapter: string; problem: string; note: string }
export interface LinkBatchInput { assignment_id: string; paths: string[]; role: FileRole; page: string; chapter: string; problem: string; note: string }
export interface DirectoryEntry { name: string; path: string; is_dir: boolean }
export interface RenamePreview { file_size: number; modified_at_ms: number; file_id: string; old_path: string; new_path: string; conflict: boolean; unchanged: boolean }
export interface NamingInput { material: string; sections: string; version: string; scope_kind: 'section' | 'chapter' }
export interface ModuleDescriptor { id: string; name: string; version: string; capabilities: string[]; builtin: boolean; enabled: boolean }
export interface OpenFileResult { used_module: boolean; location_applied: boolean; warning: string | null }

export const statusLabels: Record<Status, string> = { todo: '待做', doing: '进行中', done: '待提交', submitted: '已提交' }
export const roleLabels: Record<FileRole, string> = { prompt: '题目材料', reference: '教材参考', solution: '我的解答' }

export function blankAssignment(courseId = ''): Assignment {
  return { id: '', course_id: courseId, title: '', description: '', due_at: null, status: 'todo', submission_label: '', submission_url: '', submission_notes: '', source_name: '', source_text: '', created_at: '', updated_at: '', custom_fields: {} }
}

export type MacosChromeState = {
  semesters: Pick<Semester, 'id' | 'name'>[]
  courses: Pick<Course, 'id' | 'name'>[]
  semesterId: string
  courseId: string
  view: 'overview' | 'all' | 'course' | 'plans' | 'files' | 'settings'
  showPlans: boolean
  showSearch: boolean
  searchReset: number
  searchText: string
  showAddAssignment: boolean
  canAddAssignment: boolean
  assignmentFilter: { selected: string; options: { id: string; name: string }[] } | null
  tools: { id: string; name: string }[]
  theme: Theme
  blocked: boolean
}
