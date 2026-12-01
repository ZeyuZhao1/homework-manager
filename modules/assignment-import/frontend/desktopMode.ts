import { isTauri } from '@tauri-apps/api/core'
import { useSyncExternalStore } from 'react'
import type { DesktopAiMode } from './types'

const storageKey = 'homeworkbook:ai:desktop-mode'
const changed = 'homeworkbook:ai-desktop-mode-changed'

export function readDesktopAiMode(): DesktopAiMode {
  if (!isTauri()) return 'local'
  try { return localStorage.getItem(storageKey) === 'personal-cloud' ? 'personal-cloud' : 'local' }
  catch { return 'local' }
}

function subscribe(notify: () => void) {
  window.addEventListener(changed, notify)
  window.addEventListener('storage', notify)
  return () => {
    window.removeEventListener(changed, notify)
    window.removeEventListener('storage', notify)
  }
}

export function setDesktopAiMode(mode: DesktopAiMode) {
  localStorage.setItem(storageKey, mode)
  window.dispatchEvent(new Event(changed))
}

export function useDesktopAiMode() {
  return useSyncExternalStore<DesktopAiMode>(subscribe, readDesktopAiMode, () => 'local')
}
