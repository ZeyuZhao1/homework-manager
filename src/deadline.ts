import { Temporal } from '@js-temporal/polyfill'

export const defaultDeadlineZone = 'Asia/Shanghai'
export const deadlineZoneField = 'homeworkbook.deadline_timezone'
type DeadlineRecord = { custom_fields?: Record<string, string> }

export function deadlineZone(item: DeadlineRecord) {
  return item.custom_fields?.[deadlineZoneField] || defaultDeadlineZone
}

export function validDeadlineZone(value: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return !!value && !/^[+-]/.test(value)
  } catch { return false }
}

function deadlineZoned(value: string, zone: string) {
  if (/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return Temporal.Instant.from(value).toZonedDateTimeISO(zone)
  return Temporal.PlainDateTime.from(value).toZonedDateTime(zone)
}

export function deadlineTime(value: string | null, zone = defaultDeadlineZone) {
  if (!value) return Infinity
  try {
    const date = deadlineZoned(value, zone)
    return (/^\d{4}-\d{2}-\d{2}$/.test(value) ? date.add({ days: 1 }) : date).epochMilliseconds
  } catch { return Infinity }
}

export function deadlineDay(value: string, zone = defaultDeadlineZone) {
  try { return deadlineZoned(value, zone).toPlainDate().toString() }
  catch { return '' }
}

export function dayInZone(now: number, zone = defaultDeadlineZone) {
  try { return Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate().toString() }
  catch { return '' }
}

export function deadlineLabel(value: string | null, now: number, zone = defaultDeadlineZone, relative = true, includeYear = false) {
  if (!value) return '未安排日期'
  try {
    const date = deadlineZoned(value, zone)
    let day = `${includeYear ? `${date.year}年` : ''}${date.month}月${date.day}日`
    if (relative) {
      const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate()
      const labels: Record<number, string> = { [-1]: '昨天', 0: '今天', 1: '明天' }
      day = labels[today.until(date.toPlainDate()).days] || (date.year !== today.year && !includeYear ? `${date.year}年${day}` : day)
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return day
    return `${day} ${String(date.hour).padStart(2, '0')}:${String(date.minute).padStart(2, '0')}`
  } catch { return '日期无效' }
}
