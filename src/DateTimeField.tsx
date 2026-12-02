import type { ComponentProps } from 'react'
import { CalendarDays, Clock3, X } from 'lucide-react'
import './assignmentEditor.css'

type DateInputProps = Pick<ComponentProps<'input'>, 'min' | 'max'> & {
  label: string
  type: 'date' | 'time' | 'datetime-local'
  value: string
  onChange: (value: string) => void
}

const emptyLabels = {
  date: '选择日期',
  time: '选择时间',
  'datetime-local': '选择日期和时间',
}

/** Show a consistent date and time format while keeping the platform picker. */
export function DateInput({ label, type, value, onChange, min, max }: DateInputProps) {
  const Icon = type === 'time' ? Clock3 : CalendarDays
  const displayed = value.replaceAll('-', '/').replace('T', ' ')
  return <span className={`date-time-control${value ? '' : ' is-empty'}`}>
    <span className="date-time-value" aria-hidden="true">{displayed || emptyLabels[type]}</span>
    <Icon size={18} aria-hidden="true" />
    <input type={type} aria-label={label} value={value} min={min} max={max} onChange={event => onChange(event.target.value)} />
  </span>
}

export function DateTimeField({ label, value, onChange }: { label: string; value: string | null; onChange: (value: string | null) => void }) {
  const inputValue = value?.slice(0, 16) || ''
  return <div className="form-field">
    <label className="date-time-field">
      <span>{label} <small>可留空</small></span>
      <DateInput label={label} type="datetime-local" value={inputValue} onChange={value => onChange(value || null)} />
    </label>
    {inputValue ? <button type="button" className="date-time-clear" aria-label={`清除${label}`} onClick={() => onChange(null)}><X size={13} />清除</button> : null}
  </div>
}
