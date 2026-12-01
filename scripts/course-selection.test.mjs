import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { selectedCourseId } from '../src/courseSelection.ts'

test('course selection follows the selected semester after a sync refresh', () => {
  const courses = [{ id: 'old', semester_id: 'other' }, { id: 'current', semester_id: 'term' }]
  assert.equal(selectedCourseId(courses, 'term', 'old'), 'current')
  assert.equal(selectedCourseId(courses, 'term', 'current'), 'current')
  assert.equal(selectedCourseId(courses, 'empty', 'old'), '')
})
