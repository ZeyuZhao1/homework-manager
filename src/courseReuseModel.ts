import { useEffect, useState } from 'react'
import { service } from './service'

export type CourseTemplate = { submission_label: string; submission_url: string; submission_notes: string; naming_notes: string }
export const emptyCourseTemplate: CourseTemplate = { submission_label: '', submission_url: '', submission_notes: '', naming_notes: '' }
export const courseTemplateFields = [
  ['submission_label', '默认提交平台', 200],
  ['submission_url', '默认提交链接', 2048],
  ['submission_notes', '默认提交要求', 4000],
  ['naming_notes', '文件命名要求', 1000],
] as const

export type SemesterReusePlan = { id: string; name: string; rule_kind: string; original_start: string | null; original_end: string | null; max_occurrences: number | null; timezone: string | null }
export type SemesterReusePreview = {
  revision: string
  courses: { id: string; name: string; code: string; template: CourseTemplate; plans: SemesterReusePlan[] }[]
  week1_by_semester: Record<string, string>
}
export type ReusePlanInput = { id: string; start_at: string | null; end_at: string | null }
export type ApplySemesterReuse = {
  source_semester_id: string; revision: string; target_semester_id: string | null; new_semester_name: string; week1_start_date: string | null
  courses: { id: string; copy_template: boolean; plans: ReusePlanInput[] }[]
}
export type SemesterReuseResult = { semester_id: string; courses_created: number; plans_created: number }

export function useCourseTemplate(courseId: string, enabled = true) {
  const id = enabled && service.isDesktop ? courseId : ''
  const [response, setResponse] = useState({ id: '', template: null as CourseTemplate | null, error: '' })
  useEffect(() => {
    if (!id) return
    let active = true
    void service.readCourseTemplate(id).then(
      template => { if (active) setResponse({ id, template, error: '' }) },
      () => { if (active) setResponse({ id, template: null, error: '无法读取课程模板，仍可手动填写。' }) },
    )
    return () => { active = false }
  }, [id])
  return id && response.id === id ? { ...response, loading: false } : { template: null, error: '', loading: !!id }
}
