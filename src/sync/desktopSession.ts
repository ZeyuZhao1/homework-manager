import type { DesktopSyncProgress } from './desktop'
import { createSyncRunner } from './runner.ts'
import { createSyncWatch, type WatchConnection } from './watch.ts'

const FIRST_NOTICE_TIMEOUT = 1_500
const LOCAL_BATCH_DELAY = 350
const LIVE_CHECK_INTERVAL = 300_000
const POLL_INTERVAL = 60_000

export function createDesktopSyncSession(adapter: {
  status(): Promise<DesktopSyncProgress>
  now(): Promise<DesktopSyncProgress>
  watch: WatchConnection
}, refreshed: () => void, isHidden: () => boolean) {
  const runner = createSyncRunner({
    status: async () => {
      const status = await adapter.status()
      if (!status.enabled || !status.connected) stop()
      return status
    },
    now: adapter.now,
  }, refreshed)
  let timer: ReturnType<typeof setTimeout> | undefined
  let localTimer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let initialized = false
  let starting = true
  let cursor: number | undefined
  let failures = 0

  function schedule(delay: number) {
    clearTimeout(timer)
    if (!stopped) timer = setTimeout(() => run(), delay)
  }

  function run() {
    if (stopped || !initialized) return
    clearTimeout(localTimer)
    localTimer = undefined
    void runner.tick(true, cursor).then(result => {
      if (stopped || result === undefined) return
      starting = false
      failures = result ? 0 : failures + 1
      const delay = failures
        ? Math.min(LIVE_CHECK_INTERVAL, POLL_INTERVAL * 2 ** Math.min(failures - 1, 3))
        : cursor === undefined && !isHidden() ? POLL_INTERVAL : LIVE_CHECK_INTERVAL
      schedule(delay)
    })
  }

  function stop() {
    stopped = true
    clearTimeout(timer)
    clearTimeout(localTimer)
    runner.stop()
    feed.stop()
  }

  const feed = createSyncWatch(adapter.watch, notice => {
    cursor = notice.cursor
    clearTimeout(timer)
    run()
  }, (live, reason) => {
    if (live || stopped) return
    const wasLive = cursor !== undefined
    cursor = undefined
    if (reason === 'inactive' || reason === 'revoked') stop()
    else if (wasLive) schedule(FIRST_NOTICE_TIMEOUT)
  })

  function start() {
    void adapter.status().then(status => {
      if (stopped) return
      if (!status.enabled || !status.connected) { stop(); return }
      initialized = true
      schedule(FIRST_NOTICE_TIMEOUT)
      feed.start()
    }).catch(() => {
      // A temporary local read failure can recover without opening a socket.
      if (!stopped) timer = setTimeout(start, POLL_INTERVAL)
    })
  }
  start()

  return {
    focus() { if (!starting && cursor === undefined && failures === 0) run() },
    dataChanged() {
      if (stopped || !initialized || localTimer !== undefined) return
      // A short fixed window combines bursts without postponing continuous input.
      localTimer = setTimeout(() => {
        localTimer = undefined
        run()
      }, LOCAL_BATCH_DELAY)
    },
    stop,
  }
}
