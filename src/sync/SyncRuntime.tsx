import { useEffect } from 'react'
import { service } from '../service'
import { macosWorkspaceVisibility, workspaceIsVisible } from '../workspaceVisibility'
import { desktopSync } from './desktop'
import { createDesktopSyncSession } from './desktopSession'

export function SyncRuntime() {
  useEffect(() => {
    if (!service.isDesktop) return
    let session: ReturnType<typeof createDesktopSyncSession> | undefined
    const pause = () => {
      session?.stop()
      session = undefined
    }
    const visible = () => !service.isMacDesktop || workspaceIsVisible()
    const reconnect = () => {
      pause()
      if (!navigator.onLine || !visible()) return
      session = createDesktopSyncSession({
        status: desktopSync.runtimeStatus,
        now: desktopSync.automatic,
        watch: desktopSync.watch,
      }, () => window.dispatchEvent(new Event('homeworkbook:sync-refreshed')), () => document.hidden)
    }
    const focus = () => session?.focus()
    const dataChanged = () => session?.dataChanged()
    const visibility = () => {
      if (!visible()) pause()
      else if (!session) reconnect()
    }
    reconnect()
    window.addEventListener('focus', focus)
    window.addEventListener('online', reconnect)
    window.addEventListener('offline', reconnect)
    window.addEventListener('homeworkbook:sync-settings-changed', reconnect)
    window.addEventListener('homeworkbook:local-data-changed', dataChanged)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener(macosWorkspaceVisibility, visibility)
    return () => {
      pause()
      window.removeEventListener('focus', focus)
      window.removeEventListener('online', reconnect)
      window.removeEventListener('offline', reconnect)
      window.removeEventListener('homeworkbook:sync-settings-changed', reconnect)
      window.removeEventListener('homeworkbook:local-data-changed', dataChanged)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener(macosWorkspaceVisibility, visibility)
    }
  }, [])
  return null
}
