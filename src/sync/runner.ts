import type { SyncStatus } from './protocol'

type Progress = Pick<SyncStatus, 'enabled' | 'connected' | 'cursor'> & { pending: number | boolean }

/** One in-flight round; disabled devices only read their local status. */
export function createSyncRunner(adapter: { status(): Promise<Progress>; now(): Promise<Progress> }, refreshed: () => void) {
  let running = false
  let stopped = false
  let followUp: { cursor?: number } | undefined
  function takeFollowUp() {
    const next = followUp
    followUp = undefined
    return next
  }
  async function synchronize(cursor?: number): Promise<boolean> {
    try {
      const status = await adapter.status()
      if (stopped || !status.enabled || !status.connected) return true
      if (cursor !== undefined && cursor === status.cursor && !status.pending) return true
      // A later page can fail after an earlier page already updated the local database.
      try {
        const result = await adapter.now()
        if (!stopped && result.cursor !== status.cursor) refreshed()
        return true
      } catch {
        if (!stopped && (await adapter.status()).cursor !== status.cursor && !stopped) refreshed()
        return false
      }
    } catch {
      // The native service persists its last error for Settings. Avoid repeated toasts.
      return false
    }
  }
  return {
    async tick(followUpIfBusy = false, cursor?: number): Promise<boolean | undefined> {
      if (stopped) return
      if (running) {
        if (followUpIfBusy) {
          if (!followUp || cursor === undefined) followUp = { cursor }
          else if (followUp.cursor !== undefined) followUp.cursor = cursor
        }
        return
      }
      running = true
      try {
        let succeeded
        let requested: { cursor?: number } | undefined = { cursor }
        while (!stopped && requested) {
          succeeded = await synchronize(requested.cursor)
          requested = takeFollowUp()
        }
        return succeeded
      } finally { running = false }
    },
    stop() { stopped = true },
  }
}
