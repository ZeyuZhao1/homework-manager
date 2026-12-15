import type { SyncNotice } from '../../src/sync/protocol'
import { ApiError } from './store'

const deviceTag = (deviceId: string) => `sync:${deviceId}`

export class SyncWatch {
  constructor(private ctx: DurableObjectState, private cursor: () => number) {}

  open(deviceId: string) {
    const tag = deviceTag(deviceId)
    if (this.ctx.getWebSockets(tag).length >= 8) throw new ApiError(429, 'Too many sync connections')
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    this.ctx.acceptWebSocket(server, [tag])
    const notice: SyncNotice = { cursor: this.cursor(), baseline_changed: true }
    server.send(JSON.stringify(notice))
    return new Response(null, { status: 101, webSocket: client })
  }

  publish(previous?: number, baselineChanged = false, current?: number) {
    if (current !== undefined && current === previous && !baselineChanged) return
    const clients = this.ctx.getWebSockets()
    if (!clients.length) return
    const cursor = current ?? this.cursor()
    if (cursor === previous && !baselineChanged) return
    const notice: SyncNotice = { cursor, ...(baselineChanged ? { baseline_changed: true } : {}) }
    const message = JSON.stringify(notice)
    for (const socket of clients) {
      try { socket.send(message) } catch { /* The client can resume at its last cursor. */ }
    }
  }

  revoke(deviceId: string) {
    for (const socket of this.ctx.getWebSockets(deviceTag(deviceId))) {
      try { socket.close(4401, 'Device authorization revoked') } catch { /* Already closed. */ }
    }
  }
}
