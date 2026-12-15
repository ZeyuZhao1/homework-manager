import type { SyncNotice } from './protocol'

export type CloseReason = 'retry' | 'legacy' | 'inactive' | 'revoked'
export type WatchConnection = (notify: (notice: SyncNotice) => void, closed: (reason: CloseReason) => void) => () => void

/** While the watch is unavailable, the caller can run its existing HTTP polling. */
export function createSyncWatch(connect: WatchConnection, notify: (notice: SyncNotice) => void, setLive: (live: boolean, reason?: CloseReason) => void) {
  let running = false
  let generation = 0
  let failures = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let disconnect: (() => void) | undefined

  function attempt() {
    const connection = ++generation
    let live = false
    const cleanup = connect(notice => {
      if (connection !== generation) return
      if (!live) {
        live = true
        failures = 0
        setLive(true)
      }
      notify(notice)
    }, reason => {
      if (connection !== generation) return
      generation++
      disconnect?.()
      disconnect = undefined
      setLive(false, reason)
      if (reason === 'inactive' || reason === 'revoked') {
        running = false
        return
      }
      const delay = reason === 'legacy' ? 900_000 : Math.min(300_000, 5_000 * 2 ** Math.min(failures++, 6))
      timer = setTimeout(attempt, delay)
    })
    if (connection === generation) disconnect = cleanup
    else cleanup()
  }

  return {
    start() {
      if (running) return
      running = true
      attempt()
    },
    stop() {
      running = false
      generation++
      clearTimeout(timer)
      disconnect?.()
      disconnect = undefined
      failures = 0
      setLive(false)
    },
  }
}

export const connectBrowserWatch: WatchConnection = (notify, closed) => {
  const url = new URL('/api/sync/watch', window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  let socket: WebSocket
  try { socket = new WebSocket(url) } catch {
    queueMicrotask(() => closed('retry'))
    return () => {}
  }
  let timer = setTimeout(() => closed('retry'), 12_000)
  function keepAlive() {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (socket.readyState !== WebSocket.OPEN) { closed('retry'); return }
      try { socket.send('ping') } catch { closed('retry'); return }
      timer = setTimeout(() => closed('retry'), 12_000)
    }, 45_000)
  }
  socket.onmessage = event => {
    if (event.data === 'pong') { keepAlive(); return }
    if (typeof event.data !== 'string' || event.data.length > 1024) { closed('retry'); return }
    try {
      const message = JSON.parse(event.data)
      if (!Number.isSafeInteger(message?.cursor) || message.cursor < 0) { closed('retry'); return }
      keepAlive()
      notify({ cursor: message.cursor, baseline_changed: message.baseline_changed === true })
    } catch { closed('retry') }
  }
  socket.onerror = () => closed('retry')
  socket.onclose = event => {
    if (event.code === 4401) {
      closed('revoked')
      window.dispatchEvent(new Event('homeworkbook:session-required'))
    } else closed('retry')
  }
  return () => {
    clearTimeout(timer)
    socket.onmessage = socket.onclose = socket.onerror = null
    socket.close()
  }
}
