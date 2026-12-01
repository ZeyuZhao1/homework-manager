import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAssignmentSearchIndex, decodeSavedViews, matchAssignment, matchesDueRange, sameCriteria, searchTerms } from '../src/assignmentSearch.ts'
import { getPlannedStart, plannedStartField, withPlannedStart } from '../src/reminders.ts'

test('search includes attachment names and semester and combines normalized terms', () => {
  const file = { id: 'file-1', path: '回执 ＰＤＦ' }
  const links = [{ file_id: file.id, assignment_id: 'a' }, { file_id: file.id, assignment_id: 'a' }]
  const index = buildAssignmentSearchIndex({ files: [file], links }, item => item.path)
  assert.deepEqual(index.get('a'), ['回执 ＰＤＦ'])
  const item = { title: '实验 6', description: '示波器读数' }
  assert.equal(matchAssignment(item, '物理', '秋季', index.get('a'), searchTerms('秋季  pdf')), '学期、附件 · 回执 ＰＤＦ')
  assert.equal(matchAssignment(item, '物理', '秋季', [], searchTerms('实验 不存在')), null)
})
test('saved criteria reopen with deadline range and discard malformed preferences', () => {
  const item = { id: 'view', name: '期末', semester: 'all', course: 'physics', query: '报告', from: '2026-12-02', to: '2026-12-04', filter: 'planned' }
  const decoded = decodeSavedViews(JSON.stringify([item, { ...item, id: 'bad', from: 'tomorrow' }, item, null]))
  assert.deepEqual(decoded, [item])
  assert.equal(sameCriteria(item, { ...item, query: ' 报告 ' }), true)
  assert.equal(matchesDueRange('2026-12-04T23:59:00', item.from, item.to), true)
  assert.equal(matchesDueRange('2026-12-05T00:00:00', item.from, item.to), false)
  assert.equal(matchesDueRange(null, item.from, item.to), false)
})
test('planned start edit retains unrelated fields and removes the schedule when cleared', () => {
  const start = '2026-12-01T08:00:00'
  const fields = withPlannedStart({ chapter: '1' }, start)
  assert.equal(getPlannedStart({ custom_fields: fields }), start)
  assert.deepEqual(withPlannedStart(fields, null), { chapter: '1' })
  assert.equal(getPlannedStart({ custom_fields: { [plannedStartField]: '2026-12-01' } }), null)
})
