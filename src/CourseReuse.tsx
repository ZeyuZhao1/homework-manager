import { useState } from 'react'
import { service } from './service'
import { InlineError, Modal, errorText } from './ui'
import type { Course, Snapshot } from './types'
import { courseTemplateFields, emptyCourseTemplate, useCourseTemplate } from './courseReuseModel'
import type { CourseTemplate, ReusePlanInput, SemesterReusePreview, SemesterReuseResult } from './courseReuseModel'
import './courseReuse.css'

export function CourseTemplateDialog({ course, onClose }: { course: Course; onClose: () => void }) {
  const { template, error, loading } = useCourseTemplate(course.id)
  const [changes, setChanges] = useState<Partial<CourseTemplate>>({})
  const [saveError, setSaveError] = useState('')
  const [busy, setBusy] = useState(false)
  const values = { ...emptyCourseTemplate, ...template, ...changes }
  const save = async () => {
    setBusy(true); setSaveError('')
    try { await service.writeCourseTemplate(course.id, values); onClose() }
    catch (cause) { setSaveError(errorText(cause)) }
    finally { setBusy(false) }
  }
  return <Modal title={`${course.name} · 课程模板`} onClose={onClose} closeDisabled={busy} footer={<>
    <button className="button button-quiet" type="button" disabled={busy} onClick={onClose}>取消</button>
    <button className="button button-primary" type="submit" form="course-template-form" disabled={busy || !template}>保存模板</button>
  </>}>
    <form id="course-template-form" onSubmit={event => { event.preventDefault(); void save() }}>
      <p className="helper-text">填写此课程新建作业时的默认值。留空可清除该项默认值。</p>
      <fieldset className="dialog-fields" disabled={busy || !template}>
        {courseTemplateFields.map(([key, label, maxLength]) => <label key={key} className="form-field">{label}
          {key.endsWith('notes') ? <textarea maxLength={maxLength} rows={3} value={values[key]} onChange={event => setChanges(previous => ({ ...previous, [key]: event.target.value }))} />
            : <input data-initial-focus={key === 'submission_label' || undefined} maxLength={maxLength} value={values[key]} onChange={event => setChanges(previous => ({ ...previous, [key]: event.target.value }))} />}
        </label>)}
      </fieldset>
      {loading ? <p role="status">正在读取课程模板…</p> : null}
      {error || saveError ? <InlineError>{saveError || error}</InlineError> : null}
    </form>
  </Modal>
}

export function SemesterReuseDialog({ snapshot, initialSourceId, onClose, onCopied }: {
  snapshot: Snapshot; initialSourceId?: string; onClose: () => void; onCopied: (result: SemesterReuseResult) => void | Promise<void>
}) {
  const [source, setSource] = useState(initialSourceId || snapshot.semesters[0]?.id || '')
  const [target, setTarget] = useState('')
  const [name, setName] = useState('')
  const [preview, setPreview] = useState<SemesterReusePreview | null>(null)
  const [selected, setSelected] = useState<Record<string, boolean>>({})
  const [templates, setTemplates] = useState<Record<string, boolean>>({})
  const [plans, setPlans] = useState<Record<string, ReusePlanInput>>({})
  const [week1, setWeek1] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [applied, setApplied] = useState<SemesterReuseResult | null>(null)
  const courses = (preview?.courses || []).filter(course => selected[course.id]).map(course => ({
    id: course.id,
    copy_template: templates[course.id] !== false,
    plans: course.plans.flatMap(plan => plans[plan.id] ? [plans[plan.id]] : []),
  }))
  const pickedPlans = (preview?.courses || []).filter(course => selected[course.id]).flatMap(course => course.plans.filter(plan => plans[plan.id]))
  const needsWeek1 = pickedPlans.some(plan => plan.rule_kind === 'academic_week')
  const existingWeek1 = preview?.week1_by_semester[target]
  const week1Date = existingWeek1 || week1
  const canApply = !!courses.length && !!(target || name.trim()) && (!needsWeek1 || !!week1Date) &&
    pickedPlans.every(plan => (plan.rule_kind === 'academic_week' || !!plans[plan.id]?.start_at) &&
      (!plan.original_end || !!plans[plan.id]?.end_at))
  const previewSource = async () => {
    setBusy(true); setError(''); setPreview(null)
    try {
      const value = await service.previewSemesterReuse(source)
      setPreview(value); setSelected({}); setTemplates({}); setPlans({})
    } catch (cause) { setError(errorText(cause)) }
    finally { setBusy(false) }
  }
  const changePlan = (id: string, changes: Partial<ReusePlanInput>) => setPlans(previous => ({
    ...previous, [id]: { ...(previous[id] || { id, start_at: null, end_at: null }), ...changes },
  }))
  const apply = async () => {
    if (!preview || (!applied && !canApply)) return
    setBusy(true); setError('')
    try {
      const result = applied || await service.applySemesterReuse({ source_semester_id: source, revision: preview.revision,
        target_semester_id: target || null, new_semester_name: name, week1_start_date: needsWeek1 ? week1Date : null, courses })
      setApplied(result)
      await onCopied(result)
      onClose()
    } catch (cause) { setError(errorText(cause)) }
    finally { setBusy(false) }
  }

  return <Modal title="复用学期" onClose={onClose} closeDisabled={busy} wide footer={<>
    <button className="button button-quiet" type="button" disabled={busy} onClick={onClose}>{applied ? '关闭' : '取消'}</button>
    <button className="button button-primary" type="button" disabled={busy || (applied ? false : !canApply)} onClick={() => void apply()}>
      {busy ? '处理中…' : applied ? '刷新列表' : `确认复制${courses.length ? ` ${courses.length} 门课程` : ''}`}
    </button>
  </>}>
    <p className="helper-text">选好课程后确认复制。新课程的目录留空。原学期、作业和学习文件保留在原处。</p>
    <fieldset className="dialog-fields form-grid" disabled={busy || !!applied}>
      <label className="form-field">来源学期<select value={source} onChange={event => {
        setSource(event.target.value); setPreview(null); setSelected({}); setPlans({})
        if (event.target.value === target) setTarget('')
      }}>{snapshot.semesters.map(semester => <option key={semester.id} value={semester.id}>{semester.name}</option>)}</select></label>
      <label className="form-field">目标学期<select value={target} onChange={event => setTarget(event.target.value)}>
        <option value="">新建学期</option>{snapshot.semesters.filter(semester => semester.id !== source).map(semester => <option value={semester.id} key={semester.id}>{semester.name}</option>)}
      </select></label>
      {!target ? <label className="form-field">新学期名称<input value={name} maxLength={200} onChange={event => setName(event.target.value)} /></label> : null}
      <div className="span-2"><button type="button" className="button button-quiet" onClick={() => void previewSource()} disabled={!source}>预览来源课程</button></div>
      {preview && !preview.courses.length ? <p className="span-2" role="status">来源学期尚无课程。</p> : null}
      {preview ? <div className="semester-reuse-courses span-2">
        {preview.courses.map(course => <section key={course.id} className="semester-reuse-course">
          <label className="checkbox-label"><input type="checkbox" checked={!!selected[course.id]} onChange={event => setSelected(previous => ({ ...previous, [course.id]: event.target.checked }))} />{course.name}{course.code ? ` · ${course.code}` : ''}</label>
          {selected[course.id] ? <>
            {Object.values(course.template).some(Boolean) ? <label className="checkbox-label"><input type="checkbox" checked={templates[course.id] !== false} onChange={event => setTemplates(previous => ({ ...previous, [course.id]: event.target.checked }))} />复制课程模板</label> : null}
            {course.plans.map(plan => <div key={plan.id} className="semester-reuse-plan">
              <label className="checkbox-label"><input type="checkbox" checked={!!plans[plan.id]} onChange={event => {
                if (event.target.checked) changePlan(plan.id, {})
                else setPlans(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => id !== plan.id)))
              }} />{plan.name} · 复制为暂停的周期计划</label>
              {plans[plan.id] ? <div className="form-grid">
                {plan.rule_kind !== 'academic_week' ? <label className="form-field">新起算时间<input type="datetime-local" value={plans[plan.id].start_at || ''} onChange={event => changePlan(plan.id, { start_at: event.target.value || null })} /></label> : null}
                <label className="form-field">新结束时间{plan.original_end ? '（必填）' : '（可选）'}<input type="datetime-local" value={plans[plan.id].end_at || ''} onChange={event => changePlan(plan.id, { end_at: event.target.value || null })} /></label>
                {plan.original_start || plan.original_end ? <small className="helper-text span-2">原起止时间 {plan.original_start?.replace('T', ' ') || '按教学周'} 至 {plan.original_end?.replace('T', ' ') || '未设置'}</small> : null}
              </div> : null}
            </div>)}
          </> : null}
        </section>)}
      </div> : null}
      {needsWeek1 ? <label className="form-field">第 1 教学周的周一<input type="date" value={week1Date} readOnly={!!existingWeek1} onChange={event => setWeek1(event.target.value)} /></label> : null}
    </fieldset>
    {applied ? <p role="status">课程已复制，可刷新列表查看结果。</p> : null}
    {error ? <div role="alert"><InlineError>{error}</InlineError></div> : null}
  </Modal>
}
