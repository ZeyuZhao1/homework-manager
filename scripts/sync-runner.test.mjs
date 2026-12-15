import test from 'node:test'
import assert from 'node:assert/strict'
import { createSyncRunner } from '../src/sync/runner.ts'
import { createSyncWatch } from '../src/sync/watch.ts'
import { createDesktopSyncSession } from '../src/sync/desktopSession.ts'

test('disabled and disconnected desktops never make synchronization requests', async () => {
  let requests = 0
  for (const status of [{ enabled:false, connected:true }, { enabled:true, connected:false }]) {
    const runner = createSyncRunner({ status:async()=>status, now:async()=>{ requests++ } }, ()=>{})
    await runner.tick()
  }
  assert.equal(requests, 0)
})
test('automatic rounds do not overlap and stopping suppresses late UI updates', async () => {
  let release
  let requests = 0, refreshes = 0
  const delayed = new Promise(resolve=>{release=resolve})
  const runner = createSyncRunner({ status:async()=>({enabled:true,connected:true}), now:async()=>{requests++; await delayed} }, ()=>{refreshes++})
  const first = runner.tick()
  await new Promise(resolve=>setImmediate(resolve))
  await runner.tick()
  assert.equal(requests,1)
  runner.stop(); release(); await first
  assert.equal(refreshes,0)
  await runner.tick(); assert.equal(requests,1)
})
test('remote changes announce refreshed state and network failures are retried', async () => {
  let requests=0,refreshes=0
  const runner=createSyncRunner({status:async()=>({enabled:true,connected:true,cursor:0}),now:async()=>{if(++requests===1)throw new Error('temporary');return {cursor:1}}},()=>{refreshes++})
  await runner.tick(); await runner.tick()
  assert.equal(requests,2);assert.equal(refreshes,1)
})

test('changes during a sync request one follow-up round', async () => {
  let release
  let requests = 0
  const firstRequest = new Promise(resolve => { release = resolve })
  const status = { enabled: true, connected: true, cursor: 0 }
  const runner = createSyncRunner({
    status: async () => status,
    now: async () => {
      if (++requests === 1) await firstRequest
      return status
    },
  }, () => {})
  const first = runner.tick()
  await new Promise(resolve => setImmediate(resolve))
  await runner.tick(true)
  await runner.tick(true)
  assert.equal(requests, 1)
  release()
  await first
  assert.equal(requests, 2)
})

test('an idle automatic round does not request a snapshot even when sync time changes', async () => {
  let refreshes = 0
  const runner = createSyncRunner({
    status: async () => ({ enabled: true, connected: true, cursor: 8, last_synced_at: null }),
    now: async () => ({ cursor: 8, last_synced_at: '2026-11-30T00:00:00Z' }),
  }, () => { refreshes++ })
  await runner.tick()
  assert.equal(refreshes, 0)
})

test('a current watch cursor avoids HTTP while remote changes and unsent local edits synchronize', async () => {
  let status = { enabled: true, connected: true, cursor: 8, pending: 0 }
  let requests = 0
  const runner = createSyncRunner({
    status: async () => status,
    now: async () => { requests++; return status },
  }, () => {})
  await runner.tick(true, 8)
  assert.equal(requests, 0)
  await runner.tick(true, 9)
  assert.equal(requests, 1)
  status = { ...status, pending: 1 }
  await runner.tick(true, 8)
  assert.equal(requests, 2)
})

test('the watch reconnects after a failure and ignores notices from a closed connection', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const connections = [], states = [], cursors = []
  const watch = createSyncWatch((notify, close) => {
    const connection = { notify, close, stopped: false }
    connections.push(connection)
    return () => { connection.stopped = true }
  }, notice => cursors.push(notice.cursor), live => states.push(live))
  watch.start()
  assert.deepEqual(states, [])
  connections[0].notify({ cursor: 4 })
  connections[0].close('retry')
  assert.equal(connections[0].stopped, true)
  t.mock.timers.tick(4_999)
  assert.equal(connections.length, 1)
  t.mock.timers.tick(1)
  connections[0].notify({ cursor: 5 })
  connections[1].notify({ cursor: 6 })
  assert.deepEqual(cursors, [4, 6])
  assert.deepEqual(states, [true, false, true])
  watch.stop()
  t.mock.timers.tick(900_000)
  assert.equal(connections.length, 2)
  assert.equal(connections[1].stopped, true)
})

test('legacy workers are reprobed at a low frequency and revocation halts reconnects', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const connections = []
  const watch = createSyncWatch((_notify, close) => {
    connections.push(close)
    return () => {}
  }, () => {}, () => {})
  watch.start()
  connections[0]('legacy')
  t.mock.timers.tick(899_999)
  assert.equal(connections.length, 1)
  t.mock.timers.tick(1)
  assert.equal(connections.length, 2)
  connections[1]('revoked')
  t.mock.timers.tick(1_800_000)
  assert.equal(connections.length, 2)
})

test('a failed later page still announces earlier committed pages', async () => {
  let cursor = 0, refreshes = 0
  const runner = createSyncRunner({
    status: async () => ({ enabled: true, connected: true, cursor }),
    now: async () => { cursor = 2; throw new Error('later page failed') },
  }, () => { refreshes++ })
  await runner.tick()
  assert.equal(refreshes, 1)
})

const flushJobs = () => new Promise(resolve => setImmediate(resolve))

test('resuming an up-to-date desktop waits for the watch cursor and skips empty HTTP', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let remoteNotice
  let requests = 0
  let state = { enabled: true, connected: true, cursor: 5, pending: false }
  const session = createDesktopSyncSession({
    status: async () => state,
    now: async () => { requests++; state = { ...state, pending: false }; return state },
    watch: notify => { remoteNotice = notify; return () => {} },
  }, () => {}, () => false)
  await flushJobs()
  t.mock.timers.tick(1_000)
  remoteNotice({ cursor: 5 })
  await flushJobs()
  t.mock.timers.tick(1_000)
  await flushJobs()
  assert.equal(requests, 0)
  state = { ...state, pending: true }
  session.dataChanged()
  session.dataChanged()
  t.mock.timers.tick(350)
  await flushJobs()
  assert.equal(requests, 1)
  session.stop()
  t.mock.timers.tick(900_000)
  await flushJobs()
  assert.equal(requests, 1)
})

test('disabled devices stay idle and a slow or legacy watch falls back to one pull', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const enabled of [false, true]) {
    let watches = 0
    let requests = 0
    const state = { enabled, connected: true, cursor: 8, pending: false }
    const session = createDesktopSyncSession({
      status: async () => state,
      now: async () => { requests++; return state },
      watch: (_notice, close) => { watches++; close('legacy'); return () => {} },
    }, () => {}, () => false)
    await flushJobs()
    t.mock.timers.tick(1_500)
    await flushJobs()
    assert.equal(watches, enabled ? 1 : 0)
    assert.equal(requests, enabled ? 1 : 0)
    session.stop()
  }
})
