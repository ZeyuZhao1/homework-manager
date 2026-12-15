import { invoke, isTauri } from '@tauri-apps/api/core'
import { open, save } from '@tauri-apps/plugin-dialog'
import { openUrl } from '@tauri-apps/plugin-opener'
import type { Assignment, CommonFile, Course, DirectoryEntry, FileHistoryEvent, FileHistoryPage, FileLink, FileRole, LinkBatchInput, LinkInput, ModuleDescriptor, NamingInput, OpenFileResult, RenamePreview, Semester, Settings, Snapshot } from './types'
import type { ApplyImport, ImportPreview, RemoteSnapshot } from './importSync'
import { cloudService, webSync } from './sync/web'
import type { MacosChromeState } from './types'
import type { AssignmentSaveResult, TrashedAssignment } from './types'
import type { DriveFileInfo } from './drive/types'
import type { BatchRelinkPreview, BatchRelinkSelection } from './BatchRelinkDialog'
import type { ApplySemesterReuse, CourseTemplate, SemesterReusePreview, SemesterReuseResult } from './courseReuseModel'
import type { ReminderResult, ReminderSettings } from './reminders'
import { attachmentName, isCloudReference, isDriveReference } from './filePresentation'
import { requirements, requirementFields } from './assignmentWorkflow'
import type { CheckpointInput, CheckedFile, RevisionInput, SharedCheckpoint, SubmissionInput, Workflow } from './assignmentWorkflow'

const desktop = isTauri()
const root = 'D:\\share\\University\\Year 1 Fall'
const semesterId = 'preview-semester'
const previewCourses: Course[] = ['思政', 'Calculus', 'Earth Science', 'Linear Algebra', 'Physics'].map((name, index) => ({ id: `preview-course-${index}`, semester_id: semesterId, name, code: ['', 'MA117', '', 'MA113', 'PHY105'][index], folder_path: `${root}\\${name}` }))
const previewAssignments: Assignment[] = [
  { id: 'sample-1', course_id: previewCourses[1].id, title: '第 3 次作业：微分方程', description: '完成指定习题并上传 PDF。', due_at: '2026-09-20T23:59:00', status: 'doing', submission_label: 'Moodle', submission_url: 'https://moodle.example.edu', submission_notes: '按课程要求提交 PDF。', source_name: '课程平台', source_text: '', created_at: '', updated_at: '', custom_fields: {} },
  { id: 'sample-2', course_id: previewCourses[1].id, title: '第 4 次作业：多元函数', description: '教材第 84 页第 3–6 题', due_at: '2026-09-27T23:59:00', status: 'todo', submission_label: '课程平台', submission_url: '', submission_notes: '', source_name: '', source_text: '', created_at: '', updated_at: '', custom_fields: {} },
  { id: 'sample-3', course_id: previewCourses[1].id, title: '习题课练习 2', description: '', due_at: '2026-09-18T18:00:00', status: 'done', submission_label: '邮件', submission_url: '', submission_notes: '', source_name: '', source_text: '', created_at: '', updated_at: '', custom_fields: {} },
]
type PreviewSnapshot = Snapshot & { workflows?: Record<string, Workflow>; trashed?: Record<string, string> }
let previewState: PreviewSnapshot = {
  semesters: [{ id: semesterId, name: '2026 秋季', source_root: root }], courses: previewCourses, assignments: previewAssignments,
  files: [
    { id: 'sample-file-1', path: `${root}\\Calculus\\03-problems\\homework\\calextra 2026 Fall.pdf`, missing: false },
    { id: 'sample-file-2', path: `${root}\\Calculus\\03-problems\\solutions\\MA117-Textbook-Homework-1.pdf`, missing: false },
  ],
  links: [
    { id: 'sample-link-1', assignment_id: 'sample-1', file_id: 'sample-file-1', role: 'prompt', page: '', chapter: '', problem: '', note: '' },
    { id: 'sample-link-2', assignment_id: 'sample-1', file_id: 'sample-file-2', role: 'solution', page: '', chapter: '', problem: '', note: '' },
  ],
  module_file_links: [], common_files: [], renames: [], file_history: [], settings: { theme: 'light', naming_template: '{course_code}-{material}-hw-{scope}' }, recent_values: {},
}

try { const saved = localStorage.getItem('homeworkbook-preview'); if (saved) previewState = JSON.parse(saved) as PreviewSnapshot; previewState.recent_values ||= {}; previewState.common_files ||= []; previewState.module_file_links ||= []; previewState.file_history ||= []; previewState.assignments.forEach(a => { a.custom_fields ||= {} }); if (['{course}-{assignment}-{role}-v{version}','{course_code}-{material}-hw-{sections}'].includes(previewState.settings.naming_template)) previewState.settings.naming_template = '{course_code}-{material}-hw-{scope}' } catch { /* preview data is disposable */ }
function persist() { localStorage.setItem('homeworkbook-preview', JSON.stringify(previewState)) }
function clone(): Snapshot {
  const { workflows: _workflows, trashed, ...snapshot } = previewState
  const assignments = snapshot.assignments.filter(item => !trashed?.[item.id])
  const links = snapshot.links.filter(link => !trashed?.[link.assignment_id])
  return structuredClone({ ...snapshot, assignments, links })
}
function newId() { return crypto.randomUUID() }
const previewModuleKey = (moduleId: string) => `homeworkbook-preview-module-${moduleId}`
function trackPreview(fileId: string, eventType: FileHistoryEvent['event_type'], path: string, link?: Partial<FileLink>, details = '') {
  previewState.file_history.unshift({ id:newId(), file_id:fileId, link_id:link?.id || '', assignment_id:link?.assignment_id || '', assignment_title:previewState.assignments.find(a => a.id === link?.assignment_id)?.title || '', event_type:eventType, path, details, file_size:null, modified_at_ms:null, occurred_at:new Date().toISOString() })
}

function previewAssignment(id: string) {
  if (webSync.isCloud) throw new Error('作业交付与续做记录需要桌面应用')
  const assignment = previewState.assignments.find(row => row.id === id)
  if (!assignment) throw new Error('作业已不存在')
  return assignment
}

function previewAttachment(assignmentId: string, linkId: string) {
  const link = previewState.links.find(row => row.id === linkId && row.assignment_id === assignmentId)
  const file = previewState.files.find(row => row.id === link?.file_id)
  if (!file) throw new Error('此文件已不再关联到该作业')
  return file
}

function previewWorkflow(id: string): Workflow {
  const workflow = structuredClone(previewState.workflows?.[id] ?? { checkpoint: null, activity: [] })
  if (workflow.checkpoint?.link_id && !previewState.links.some(link => link.assignment_id === id && link.id === workflow.checkpoint?.link_id)) {
    workflow.checkpoint.link_id = null
  }
  return workflow
}

function storePreviewWorkflow(assignment: Assignment, workflow: Workflow) {
  const next = {
    ...previewState,
    assignments: previewState.assignments.map(row => row.id === assignment.id ? assignment : row),
    workflows: { ...previewState.workflows, [assignment.id]: workflow },
  }
  localStorage.setItem('homeworkbook-preview', JSON.stringify(next))
  previewState = next
}

export type MacosContentControl = {
  id: string
  kind: 'button' | 'segments' | 'select' | 'menu'
  x: number
  y: number
  width: number
  height: number
  label: string
  options: { id: string; name: string }[]
  selected: string
  disabled: boolean
  context?: string
  opaque?: boolean
  tint?: 'accent' | 'destructive'
  symbol?: 'plus' | 'pencil' | 'trash' | 'chevron.left' | 'chevron.right'
}

const localService = {
  isDesktop: desktop,
  isMacDesktop: desktop && /Macintosh/.test(navigator.userAgent),
  async updateMacosChrome(state: MacosChromeState): Promise<boolean> {
    return this.isMacDesktop ? invoke<boolean>('update_macos_chrome', { state }) : false
  },
  async updateMacosContentControls(controls: MacosContentControl[]): Promise<boolean> {
    return this.isMacDesktop ? invoke<boolean>('update_macos_content_controls', { controls }) : false
  },
  async driveRequest<T = unknown>(action: string, payload?: unknown): Promise<T> {
    if (!desktop) throw new Error('Google Drive 需要连接个人云端')
    return invoke<T>('drive_request', { action, payload: payload ?? null })
  },
  async registerDriveFiles(files: DriveFileInfo[]): Promise<string[]> {
    if (desktop) return invoke<string[]>('register_drive_files', { files })
    throw new Error('Google Drive 需要连接个人云端，演示模式不可用')
  },
  get isCloud() { return webSync.isCloud },
  async openSystemPrint(fileId: string): Promise<void> { if (!desktop) throw new Error('浏览器预览无法执行系统打印，请使用桌面应用'); const { printSystemFile } = await import('./systemPrint'); return printSystemFile(fileId) },
  async readSystemPrintDocument(fileId: string): Promise<ArrayBuffer> { if (!desktop) throw new Error('浏览器预览无法读取打印文件'); return invoke<ArrayBuffer>('read_system_print_document', { fileId }) },
  async showSystemPrintDialog(): Promise<void> { if (!desktop) throw new Error('浏览器预览无法打开系统打印对话框'); return invoke<void>('show_system_print_dialog') },
  async snapshot(checkFiles = true): Promise<Snapshot> { return desktop ? invoke<Snapshot>('load_snapshot', { checkFiles }) : clone() },
  async assignmentFileHistory(assignmentId: string): Promise<FileHistoryEvent[]> {
    if (desktop) return invoke<FileHistoryEvent[]>('assignment_file_history', { assignmentId })
    const ids = new Set(previewState.links.filter(link => link.assignment_id === assignmentId).map(link => link.file_id))
    for (const event of previewState.file_history) if (event.assignment_id === assignmentId) ids.add(event.file_id)
    return previewState.file_history.filter(event => ids.has(event.file_id)).slice(0, 150)
  },
  async fileHistoryPage(fileId: string, before: string | null): Promise<FileHistoryPage> {
    if (desktop) return invoke<FileHistoryPage>('file_history_page', { fileId, before })
    const history = clone().file_history.filter(event => event.file_id === fileId)
    const start = before ? history.findIndex(event => event.id === before) + 1 : 0
    const items = history.slice(start, start + 50)
    return { items, next_before: start + items.length < history.length ? items.at(-1)?.id || null : null }
  },
  async saveSemester(payload: Semester) {
    if (desktop) return invoke<string>('save_semester', { payload })
    const id = payload.id || newId(); previewState.semesters = [...previewState.semesters.filter(x => x.id !== id), { ...payload, id }]; persist(); return id
  },
  async setSemesterArchived(id: string, archived: boolean) {
    if (desktop) return invoke<void>('set_semester_archived', { id, archived })
    previewState.semesters = previewState.semesters.map(item => item.id === id ? { ...item, archived: archived ? 1 : 0 } : item)
    persist()
  },
  async deleteSemester(id: string) {
    if (desktop) return invoke<void>('delete_semester', { id })
    if (previewState.semesters.length <= 1) throw new Error('至少需要保留一个学期')
    const courseIds = new Set(previewState.courses.filter(c => c.semester_id === id).map(c => c.id))
    const assignmentIds = new Set(previewState.assignments.filter(a => courseIds.has(a.course_id)).map(a => a.id))
    previewState.links.filter(link => assignmentIds.has(link.assignment_id)).forEach(link => { const file = previewState.files.find(f => f.id === link.file_id); if (file) trackPreview(file.id,'unlinked',file.path,link,'因删除学期移除关联') })
    previewState.common_files.filter(item => courseIds.has(item.course_id)).forEach(item => { const file = previewState.files.find(f => f.id === item.file_id); if (file) trackPreview(file.id,'common_removed',file.path,undefined,`删除学期时取消常用文件：${item.label}`) })
    previewState.semesters = previewState.semesters.filter(s => s.id !== id)
    previewState.courses = previewState.courses.filter(c => !courseIds.has(c.id))
    previewState.assignments = previewState.assignments.filter(a => !assignmentIds.has(a.id))
    previewState.links = previewState.links.filter(link => !assignmentIds.has(link.assignment_id))
    previewState.common_files = previewState.common_files.filter(item => !courseIds.has(item.course_id))
    persist()
  },
  async saveCourse(payload: Course) {
    if (desktop) return invoke<string>('save_course', { payload })
    const id = payload.id || newId(); previewState.courses = [...previewState.courses.filter(x => x.id !== id), { ...payload, id }]; persist(); return id
  },
  async setAssignmentStatus(id: string, status: Assignment['status']) {
    if (desktop) return invoke<void>('set_assignment_status', { id, status })
    const assignment = previewState.assignments.find(item => item.id === id)
    if (!assignment) throw new Error('作业已不存在')
    assignment.status = status
    persist()
  },
  async saveAssignment(payload: Assignment, original?: Assignment) {
    if (desktop) return invoke<string>('save_assignment', { payload, original })
    const id = payload.id || newId(); previewState.assignments = [...previewState.assignments.filter(x => x.id !== id), { ...payload, id }]
    for (const field of ['title', 'submission_label', 'submission_url', 'submission_notes'] as const) { const value = payload[field].trim(); if (value) previewState.recent_values[field] = [value, ...(previewState.recent_values[field] || []).filter(v => v !== value)].slice(0, 12) }
    persist(); return id
  },
  async saveAssignmentForView(payload: Assignment, original?: Assignment): Promise<AssignmentSaveResult> {
    if (desktop) return invoke('save_assignment_for_view', { payload, original })
    return { id: await this.saveAssignment(payload, original) }
  },
  async saveAssignmentsBatch(assignments: Assignment[], paths: string[], fileRole: FileRole): Promise<string[]> {
    if (desktop) return invoke<string[]>('save_assignments_batch', { payload: { assignments, paths, file_role: fileRole } })
    const ids: string[] = []
    for (const assignment of assignments) {
      const id = await this.saveAssignment(assignment)
      for (const path of paths) await this.linkFile({ id: '', assignment_id: id, path, role: fileRole, page: '', chapter: '', problem: '', note: '' })
      ids.push(id)
    }
    return ids
  },
  async deleteAssignment(id: string) {
    if (desktop) return invoke<void>('delete_assignment', { id })
    previewState.links.filter(link => link.assignment_id === id).forEach(link => { const file = previewState.files.find(f => f.id === link.file_id); if (file) trackPreview(file.id,'unlinked',file.path,link,'因删除作业移除关联') })
    previewState.assignments = previewState.assignments.filter(x => x.id !== id); previewState.links = previewState.links.filter(x => x.assignment_id !== id)
    if (previewState.trashed) delete previewState.trashed[id]
    if (previewState.workflows) delete previewState.workflows[id]
    persist()
  },
  async listTrashedAssignments(): Promise<TrashedAssignment[]> {
    if (desktop) return invoke('list_trashed_assignments')
    return previewState.assignments.flatMap(({ id, title, course_id }) => {
      const trashed_at = previewState.trashed?.[id]
      return trashed_at ? [{ id, title, course_id, trashed_at }] : []
    })
  },
  async trashAssignment(id: string): Promise<void> {
    if (desktop) return invoke('trash_assignment', { id })
    previewAssignment(id)
    previewState.trashed = { ...previewState.trashed, [id]: previewState.trashed?.[id] || new Date().toISOString() }
    persist()
  },
  async restoreTrashedAssignment(id: string): Promise<void> {
    if (desktop) return invoke('restore_trashed_assignment', { id })
    if (!previewState.trashed?.[id]) throw new Error('回收站中已没有这项作业')
    delete previewState.trashed[id]
    persist()
  },
  async purgeTrashedAssignment(id: string): Promise<void> {
    if (desktop) return invoke('purge_trashed_assignment', { id })
    if (!previewState.trashed?.[id]) throw new Error('回收站中已没有这项作业')
    await this.deleteAssignment(id)
  },
  async saveSettings(payload: Settings) {
    if (desktop) return invoke<void>('save_settings', { payload })
    previewState.settings = payload; persist()
  },
  async linkFile(payload: LinkInput) {
    if (desktop) return invoke<string>('link_file', { payload })
    let file = previewState.files.find(x => x.path === payload.path)
    if (!file) { file = { id: newId(), path: payload.path, missing: false }; previewState.files.push(file) }
    const existed = previewState.links.some(x => x.id === payload.id); const id = payload.id || newId(); const link = { ...payload, id, file_id: file.id }; previewState.links = [...previewState.links.filter(x => x.id !== id), link]; trackPreview(file.id,existed ? 'link_updated' : 'linked',file.path,link,`角色：${payload.role}`); persist(); return id
  },
  async linkFilesBatch(payload: LinkBatchInput): Promise<number> {
    if (desktop) return invoke<number>('link_files_batch', { payload })
    let created = 0
    for (const path of [...new Set(payload.paths)]) { await this.linkFile({ ...payload, id: '', path }); created++ }
    return created
  },
  async saveFileLink(payload: FileLink) {
    if (desktop) return invoke<void>('save_file_link', { payload })
    previewState.links = previewState.links.map(x => x.id === payload.id ? payload : x); const file = previewState.files.find(x => x.id === payload.file_id); if (file) trackPreview(file.id,'link_updated',file.path,payload,`角色：${payload.role}`); persist()
  },
  async unlinkFile(id: string) {
    if (desktop) return invoke<void>('unlink_file', { id })
    const link = previewState.links.find(x => x.id === id); const file = previewState.files.find(x => x.id === link?.file_id); if (link && file) trackPreview(file.id,'unlinked',file.path,link,`角色：${link.role}`); previewState.links = previewState.links.filter(x => x.id !== id); persist()
  },
  async linkModuleFiles(payload: { course_id?: string; module_id: string; owner_type: string; owner_id: string; owner_label: string; paths: string[]; role: string; note: string }): Promise<number> {
    if (desktop) return invoke<number>('link_module_files', { payload })
    let created = 0
    for (const path of [...new Set(payload.paths)]) {
      let file = previewState.files.find(item => item.path === path)
      if (!file) { file = { id:newId(), path, missing:false }; previewState.files.push(file) }
      if (!previewState.module_file_links.some(link => link.module_id === payload.module_id && link.owner_id === payload.owner_id && link.file_id === file.id)) {
        previewState.module_file_links.push({ id:newId(), module_id:payload.module_id, owner_type:payload.owner_type, owner_id:payload.owner_id, owner_label:payload.owner_label, file_id:file.id, role:payload.role, note:payload.note })
        trackPreview(file.id,'module_linked',file.path,undefined,`周期任务 · ${payload.owner_label}`); created++
      }
    }
    persist(); return created
  },
  async unlinkModuleFile(id: string) {
    if (desktop) return invoke<void>('unlink_module_file', { id })
    const link = previewState.module_file_links.find(item => item.id === id); const file = previewState.files.find(item => item.id === link?.file_id)
    if (link && file) trackPreview(file.id,'module_unlinked',file.path,undefined,`周期任务 · ${link.owner_label}`)
    previewState.module_file_links = previewState.module_file_links.filter(item => item.id !== id); persist()
  },
  async saveCommonFile(payload: { course_id: string; path: string; kind: CommonFile['kind']; label: string }) {
    if (desktop) return invoke<string>('save_common_file', { payload })
    let file = previewState.files.find(x => x.path === payload.path)
    if (!file) { file = { id: newId(), path: payload.path, missing: false }; previewState.files.push(file) }
    const existed = previewState.common_files.some(x => x.course_id === payload.course_id && x.file_id === file.id); const label = payload.label || file.path.split(/[\\/]/).at(-1) || file.path; previewState.common_files = [...previewState.common_files.filter(x => x.course_id !== payload.course_id || x.file_id !== file.id), { course_id:payload.course_id, file_id:file.id, kind:payload.kind, label }]; trackPreview(file.id,existed ? 'common_updated' : 'common_added',file.path,undefined,`常用文件：${label}`); persist(); return file.id
  },
  async removeCommonFile(courseId: string, fileId: string) {
    if (desktop) return invoke<void>('remove_common_file', { courseId, fileId })
    const item = previewState.common_files.find(x => x.course_id === courseId && x.file_id === fileId); const file = previewState.files.find(x => x.id === fileId); if (item && file) trackPreview(file.id,'common_removed',file.path,undefined,`取消常用文件：${item.label}`); previewState.common_files = previewState.common_files.filter(x => x.course_id !== courseId || x.file_id !== fileId); persist()
  },
  async relinkFile(fileId: string, path: string) {
    if (desktop) return invoke<void>('relink_file', { fileId, path })
    const oldPath = previewState.files.find(x => x.id === fileId)?.path || ''; previewState.files = previewState.files.map(x => x.id === fileId ? { ...x, path, missing: false } : x); trackPreview(fileId,'relocated',path,undefined,`原路径：${oldPath}`); persist()
  },
  async browseDirectory(courseId: string, relativePath: string): Promise<DirectoryEntry[]> {
    if (desktop) return invoke<DirectoryEntry[]>('browse_directory', { courseId, relativePath })
    return relativePath ? [] : [{ name: '01-sources', path: `${root}\\Calculus\\01-sources`, is_dir: true }, { name: '03-problems', path: `${root}\\Calculus\\03-problems`, is_dir: true }, ...previewState.files.map(f => ({ name: f.path.split('\\').at(-1) || f.path, path: f.path, is_dir: false }))]
  },
  async searchCourseFiles(courseId: string, query: string): Promise<DirectoryEntry[]> {
    if (desktop) return invoke<DirectoryEntry[]>('search_course_files', { courseId, query })
    return previewState.files.filter(f => f.path.toLowerCase().includes(query.toLowerCase())).map(f => ({ name: f.path.split('\\').at(-1) || f.path, path: f.path, is_dir: false }))
  },
  async previewRename(linkId: string, naming: NamingInput): Promise<RenamePreview> {
    if (desktop) return invoke<RenamePreview>('preview_rename', { linkId, naming })
    const link = previewState.links.find(x => x.id === linkId)!
    const file = previewState.files.find(x => x.id === link.file_id)!
    const assignment = previewState.assignments.find(x => x.id === link.assignment_id)!
    const course = previewState.courses.find(x => x.id === assignment.course_id)!
    const extension = file.path.match(/\.[^.\\]+$/)?.[0] || ''
    const sections = naming.sections || link.chapter
    if (['{sections}','{scope}'].some(token => previewState.settings.naming_template.includes(token)) && !sections) throw new Error('请填写章节或节标识')
    const prefix = naming.scope_kind === 'chapter' ? 'ch' : 's'
    const scope = sections.startsWith(prefix) ? sections : `${prefix}${sections.replace(/^(ch|s)/,'')}`
    const newPath = file.path.slice(0, file.path.lastIndexOf('\\') + 1) + `${course.code || course.name}-${naming.material || (file.path.toLowerCase().includes('extra') ? 'extra' : link.role === 'reference' ? 'textbook' : link.role === 'solution' ? 'solution' : 'assignment')}-hw-${scope}${extension}`
    return { file_size: 0, modified_at_ms: 0, file_id: file.id, old_path: file.path, new_path: newPath, conflict: false, unchanged: newPath === file.path }
  },
  async renameFile(linkId: string, naming: NamingInput, expected: RenamePreview) {
    if (desktop) return invoke<string>('rename_file', { linkId, naming, expected })
    const p = await this.previewRename(linkId, naming)
    if (p.file_id !== expected.file_id || p.old_path !== expected.old_path || p.new_path !== expected.new_path) throw new Error('文件已改变，请重新预览')
    const id = newId(); const link = previewState.links.find(x => x.id === linkId); previewState.files = previewState.files.map(x => x.id === p.file_id ? { ...x, path: p.new_path } : x); previewState.renames.unshift({ id, file_id: p.file_id, old_path: p.old_path, new_path: p.new_path, changed_at: new Date().toISOString(), undone_at: null }); trackPreview(p.file_id,'renamed',p.new_path,link,`原路径：${p.old_path}`); persist(); return id
  },
  async undoRename(id: string) {
    if (desktop) return invoke<void>('undo_rename', { id })
    const event = previewState.renames.find(x => x.id === id); if (!event) return
    previewState.files = previewState.files.map(x => x.id === event.file_id ? { ...x, path: event.old_path } : x); event.undone_at = new Date().toISOString(); trackPreview(event.file_id,'rename_undone',event.old_path,undefined,`撤回名称：${event.new_path}`); persist()
  },
  async pickFiles(defaultPath?: string): Promise<string[]> { if (!desktop) return []; const picked = await open({ title: '选择作业文件', multiple: true, directory: false, defaultPath }); return picked ? (Array.isArray(picked) ? picked : [picked]) : [] },
  async previewBatchRelink(directory: string, fileIds: string[]): Promise<BatchRelinkPreview> {
    if (!desktop) throw new Error('批量修复失效附件需要桌面应用')
    return invoke('preview_batch_relink', { directory, fileIds })
  },
  async applyBatchRelink(directory: string, entries: BatchRelinkSelection[]): Promise<number> {
    if (!desktop) throw new Error('批量修复失效附件需要桌面应用')
    return invoke('apply_batch_relink', { directory, entries })
  },
  async readCourseTemplate(courseId: string): Promise<CourseTemplate> {
    if (!desktop) return { submission_label: '', submission_url: '', submission_notes: '', naming_notes: '' }
    return invoke('read_course_template', { courseId })
  },
  async writeCourseTemplate(courseId: string, template: CourseTemplate): Promise<void> {
    if (!desktop) throw new Error('课程模板需要桌面应用')
    return invoke('write_course_template', { courseId, template })
  },
  async previewSemesterReuse(sourceSemesterId: string): Promise<SemesterReusePreview> {
    if (!desktop) throw new Error('学期复用需要桌面应用')
    return invoke('preview_semester_reuse', { sourceSemesterId })
  },
  async applySemesterReuse(payload: ApplySemesterReuse): Promise<SemesterReuseResult> {
    if (!desktop) throw new Error('学期复用需要桌面应用')
    return invoke('apply_semester_reuse', { payload })
  },
  async getAssignmentReminders(): Promise<ReminderResult> {
    return desktop ? invoke('get_assignment_reminders') : this.refreshAssignmentReminders()
  },
  async saveAssignmentReminders(settings: ReminderSettings): Promise<ReminderResult> {
    if (!desktop) throw new Error('本地提醒需要桌面应用')
    return invoke('save_assignment_reminders', { settings })
  },
  async refreshAssignmentReminders(): Promise<ReminderResult> {
    if (!desktop) return { settings: { on_start: false, due_minutes: null, show_title: false }, mode: 'preview', permission: 'not_required', scheduled: 0 }
    return invoke('refresh_assignment_reminders')
  },
  async pickDirectory(): Promise<string | null> { if (!desktop) return null; const picked = await open({ title: '选择文件夹', directory: true, multiple: false }); return typeof picked === 'string' ? picked : null },
  async pickBackupSave(): Promise<string | null> { if (!desktop) return null; return save({ title: '导出作业簿备份', defaultPath: 'homework-backup.db', filters: [{ name: 'SQLite 数据库', extensions: ['db'] }] }) },
  async pickBackupOpen(): Promise<string | null> { if (!desktop) return null; const picked = await open({ title: '选择要恢复的作业簿备份', multiple: false, filters: [{ name: 'SQLite 数据库', extensions: ['db'] }] }); return typeof picked === 'string' ? picked : null },
  async backup(path: string) { if (desktop) return invoke<void>('backup_database', { path }) },
  async previewRestore(path: string) {
    if (!desktop) throw new Error('数据库恢复需要桌面应用')
    return invoke<import('./types').RestorePreview>('preview_database_restore', { path })
  },
  async cancelRestore(token: string) { if (desktop) await invoke<void>('cancel_database_restore', { token }) },
  async restore(token: string) {
    if (!desktop) throw new Error('数据库恢复需要桌面应用')
    return invoke<string>('restore_database', { token })
  },
  async compactDatabase() { if (desktop) return invoke<void>('compact_database') },
  async readSharedCheckpoint(assignmentId: string): Promise<SharedCheckpoint | null> {
    if (desktop) return invoke('read_shared_checkpoint', { assignmentId })
    throw new Error('跨设备续做需要授权的个人云')
  },
  async writeSharedCheckpoint(assignmentId: string, input: CheckpointInput): Promise<SharedCheckpoint> {
    if (desktop) return invoke('write_shared_checkpoint', { assignmentId, input })
    throw new Error('跨设备续做需要授权的个人云')
  },
  async deleteSharedCheckpoint(assignmentId: string): Promise<void> {
    if (desktop) return invoke('delete_shared_checkpoint', { assignmentId })
    throw new Error('跨设备续做需要授权的个人云')
  },
  async readAssignmentWorkflow(assignmentId: string): Promise<Workflow> {
    if (desktop) return invoke('read_assignment_workflow', { assignmentId })
    previewAssignment(assignmentId)
    return previewWorkflow(assignmentId)
  },
  async saveAssignmentCheckpoint(assignmentId: string, input: CheckpointInput | null): Promise<void> {
    if (desktop) return invoke('save_assignment_checkpoint', { assignmentId, input })
    const assignment = previewAssignment(assignmentId)
    const workflow = previewWorkflow(assignmentId)
    const file = input?.link_id ? previewAttachment(assignmentId, input.link_id) : undefined
    if (input && (!input.note.trim() || input.page.trim() && !file)) throw new Error('请填写下一步，并为页码选择附件')
    workflow.checkpoint = input ? { ...input, note: input.note.trim(), page: input.page.trim(), file_name: file ? attachmentName(file) : '', saved_at: new Date().toISOString() } : null
    storePreviewWorkflow(assignment, workflow)
  },
  async inspectAssignmentSubmission(assignmentId: string, linkId: string): Promise<CheckedFile> {
    if (desktop) return invoke('inspect_assignment_submission', { assignmentId, linkId })
    previewAssignment(assignmentId)
    const file = previewAttachment(assignmentId, linkId)
    if (file.missing || isCloudReference(file.path) || isDriveReference(file)) throw new Error('文件检查需要本机可读的附件')
    return { link_id: linkId, file_id: file.id, name: attachmentName(file), bytes: 0, sha256: null }
  },
  async recordAssignmentSubmission(assignmentId: string, input: SubmissionInput): Promise<void> {
    if (desktop) return invoke('record_assignment_submission', { assignmentId, input })
    const assignment = previewAssignment(assignmentId)
    if (input.file) {
      const current = await localService.inspectAssignmentSubmission(assignmentId, input.file.link_id)
      if (current.file_id !== input.file.file_id || current.name !== input.file.name) throw new Error('文件版本已变化，请重新检查再保存')
    }
    const workflow = previewWorkflow(assignmentId)
    const saved_at = new Date().toISOString()
    workflow.activity.unshift({ kind: 'submission', saved_at, file: input.file, destination: assignment.submission_label, receipt: input.receipt.trim(), confirmed: input.mark_submitted })
    storePreviewWorkflow(input.mark_submitted ? { ...assignment, status: 'submitted', updated_at: saved_at } : assignment, workflow)
  },
  async applyAssignmentRevision(assignmentId: string, input: RevisionInput): Promise<void> {
    if (desktop) return invoke('apply_assignment_revision', { assignmentId, input })
    const assignment = previewAssignment(assignmentId)
    const before = requirements(assignment)
    if ([...requirementFields.map(([field]) => field), 'deadline_zone' as const].some(field => before[field] !== input.before[field])) throw new Error('作业要求已变化，请关闭后重新检查修订')
    if (!input.announcement.trim() || input.after.deadline_zone !== before.deadline_zone) throw new Error('公告原文或截止时区无效')
    const workflow = previewWorkflow(assignmentId)
    const saved_at = new Date().toISOString()
    const { description, due_at, submission_notes, submission_url } = input.after
    workflow.activity.unshift({ kind: 'revision', saved_at, announcement: input.announcement.trim(), before, after: input.after })
    storePreviewWorkflow({ ...assignment, description, due_at, submission_notes, submission_url, updated_at: saved_at }, workflow)
  },
  async openFile(fileId: string, linkId?: string, resumePage?: string): Promise<OpenFileResult> { if (desktop) return invoke<OpenFileResult>('open_file', { fileId, linkId:linkId || null, resumePage: resumePage || null }); return { used_module:false, location_applied:false, warning:null } },
  async openFileDirectory(fileId: string): Promise<void> { if (!desktop) throw new Error('请在桌面应用中打开所在文件夹'); return invoke<void>('open_file_directory', { fileId }) },
  async invokeModule<T>(moduleId: string, capability: string, input: unknown): Promise<T> { if (!desktop) throw new Error('浏览器预览不运行本地模块'); return invoke<T>('invoke_module', { moduleId, capability, input }) },
  async previewAssignmentImport(moduleId: string, snapshot: RemoteSnapshot): Promise<ImportPreview> { if (!desktop) throw new Error('浏览器预览不运行本地模块'); return invoke<ImportPreview>('preview_assignment_import', { moduleId, snapshot }) },
  async applyAssignmentImport(payload: ApplyImport): Promise<number> { if (!desktop) throw new Error('浏览器预览不运行本地模块'); return invoke<number>('apply_assignment_import', { payload }) },
  async listModules(builtins: Omit<ModuleDescriptor,'enabled'>[] = []): Promise<ModuleDescriptor[]> { return desktop ? invoke<ModuleDescriptor[]>('list_modules') : builtins.map(module => ({ ...module, enabled:localStorage.getItem(previewModuleKey(module.id)) !== 'false' })) },
  async setModuleEnabled(moduleId: string, enabled: boolean) { if (desktop) return invoke<void>('set_module_enabled', { moduleId, enabled }); localStorage.setItem(previewModuleKey(moduleId), String(enabled)) },
  async modulesDirectory(): Promise<string> { return desktop ? invoke<string>('modules_directory') : '%APPDATA%\\app.homeworkbook.local\\modules' },
  async openModulesDirectory() { if (desktop) return invoke<void>('open_modules_directory') },
  async openUrl(url: string) { if (desktop) return openUrl(url); window.open(url, '_blank', 'noopener,noreferrer') },
}

export const service = new Proxy(localService, {
  get(target, key, receiver) {
    if (!desktop && webSync.isCloud && key in cloudService) return Reflect.get(cloudService, key)
    return Reflect.get(target, key, receiver)
  },
})
