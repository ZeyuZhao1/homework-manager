import { useEffect } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { desktopSync } from './desktop'
import { createSyncRunner } from './runner'
import { createSyncWatch } from './watch'

const FOREGROUND_POLL_MS = 60_000
const BACKGROUND_POLL_MS = 300_000

export function SyncRuntime() {
  useEffect(() => {
    if (!isTauri()) return
    const runner = createSyncRunner(desktopSync, () => window.dispatchEvent(new Event('homeworkbook:sync-refreshed')))
    let timer: number | undefined
    let live = false
    let retry = false
    let stopped = false
    const schedulePoll = () => {
      window.clearTimeout(timer)
      if (stopped || !navigator.onLine) return
      timer = window.setTimeout(() => {
        if (!live || retry) { run(); return }
        // Catch local outbox writes made outside a UI event without polling the cloud.
        void desktopSync.status().then(status => {
          if (stopped) return
          if (status.enabled && status.connected && status.pending > 0) run(true)
          else schedulePoll()
        }).catch(schedulePoll)
      }, document.hidden ? BACKGROUND_POLL_MS : FOREGROUND_POLL_MS)
    }
    const run = (followUp = false, cursor?: number) => {
      if (!navigator.onLine) return
      void runner.tick(followUp, cursor).then(succeeded => {
        if (succeeded !== undefined) retry = !succeeded
        schedulePoll()
      })
    }
    const feed = createSyncWatch(desktopSync.watch, notice => run(true, notice.cursor), connected => {
      live = connected
      schedulePoll()
    })
    const focus = () => { if (!live || retry) run() }
    const dataChanged = () => run(true)
    const reconnect = () => {
      feed.stop()
      if (navigator.onLine) {
        feed.start()
        run(true)
      }
    }
    reconnect()
    window.addEventListener('focus', focus)
    window.addEventListener('online', reconnect)
    window.addEventListener('offline', reconnect)
    window.addEventListener('homeworkbook:sync-settings-changed', reconnect)
    window.addEventListener('homeworkbook:local-data-changed', dataChanged)
    document.addEventListener('visibilitychange', schedulePoll)
    return () => {
      stopped = true
      feed.stop()
      runner.stop()
      window.clearTimeout(timer)
      window.removeEventListener('focus', focus)
      window.removeEventListener('online', reconnect)
      window.removeEventListener('offline', reconnect)
      window.removeEventListener('homeworkbook:sync-settings-changed', reconnect)
      window.removeEventListener('homeworkbook:local-data-changed', dataChanged)
      document.removeEventListener('visibilitychange', schedulePoll)
    }
  }, [])
  return null
}
