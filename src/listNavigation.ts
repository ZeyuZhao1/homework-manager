import type { KeyboardEvent } from 'react'

export function moveListFocus(event: KeyboardEvent<HTMLButtonElement>, listSelector: string, itemSelector: string) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
    event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const { key } = event
  if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End') return
  const list = event.currentTarget.closest(listSelector)?.querySelectorAll<HTMLButtonElement>(itemSelector)
  if (!list?.length) return
  const current = Array.from(list).indexOf(event.currentTarget)
  if (current === -1) return
  const target = key === 'Home' ? 0 : key === 'End' ? list.length - 1 : current + (key === 'ArrowUp' ? -1 : 1)
  event.preventDefault()
  list[target]?.focus()
}
