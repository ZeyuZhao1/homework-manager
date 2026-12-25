import type { KeyboardEvent } from 'react'

// Opening a Mac inspector can reflow the table into cards or hide the entire
// scroller. A saved scrollTop alone cannot preserve the row in both cases.
export function rememberListPosition(opener: HTMLElement | null) {
  const row = opener?.closest<HTMLElement>('.assignment-row, .overview-queue-item')
  const list = row?.closest<HTMLElement>('.overview-body, .task-workspace-list')
  if (!row || !list) return null
  const offset = row.getBoundingClientRect().top - list.getBoundingClientRect().top
  return () => {
    if (!row.isConnected || !row.getClientRects().length) return
    const nextOffset = row.getBoundingClientRect().top - list.getBoundingClientRect().top
    list.scrollTop += nextOffset - offset
    // Respect the sticky filter bar and a window resized since opening.
    row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
}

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
