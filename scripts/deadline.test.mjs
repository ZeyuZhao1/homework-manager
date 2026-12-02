import test from 'node:test'
import assert from 'node:assert/strict'
import { deadlineDay, deadlineLabel, deadlineTime } from '../src/deadline.ts'

test('an existing wall-clock deadline is consistent across device time zones', () => {
  const previous = process.env.TZ
  try {
    for (const zone of ['Asia/Shanghai', 'America/Los_Angeles', 'UTC']) {
      process.env.TZ = zone
      const now = Date.parse('2026-09-20T16:30:00Z')
      assert.equal(deadlineTime('2026-09-20T23:59:00'), Date.parse('2026-09-20T15:59:00Z'))
      assert.equal(deadlineLabel('2026-09-20T23:59:00', now), '昨天 23:59')
      assert.equal(deadlineDay('2026-09-20T23:59:00'), '2026-09-20')
    }
  } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous }
})

test('DST gaps and overlaps use the same disambiguation as desktop reminders', () => {
  const zone = 'America/New_York'
  assert.equal(deadlineTime('2026-03-08T02:30:00', zone), Date.parse('2026-03-08T07:30:00Z'))
  assert.equal(deadlineTime('2026-11-01T01:30:00', zone), Date.parse('2026-11-01T05:30:00Z'))
  assert.equal(deadlineTime('2026-03-08', zone), Date.parse('2026-03-09T04:00:00Z'))
  assert.equal(deadlineTime('2026-02-30T00:00:00', zone), Infinity)
})
