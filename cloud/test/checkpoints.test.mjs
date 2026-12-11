import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const require = createRequire(realpathSync(new URL('../node_modules/wrangler/package.json', import.meta.url)))
const { build } = require('esbuild')
const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
const origin = 'https://checkpoints.invalid'
const bootstrap = 'synthetic-checkpoint-test-bootstrap'

test('shared checkpoints stay behind authorization and outside assignment sync feeds', async t => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/index.ts', import.meta.url))],
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
    external: ['cloudflare:workers'],
  })
  const worker = new Miniflare(convertV4MiniflareOptions({
    name: 'checkpoint-test', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-10-28',
    durableObjects: { SPACE: { className: 'PersonalSpace', useSQLite: true } },
    r2Buckets: ['FILES'],
    bindings: { PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: bootstrap },
  }))
  t.after(() => worker.dispose())
  let session
  const api = (path, { method = 'GET', payload, auth = session, from = origin } = {}) => worker.dispatchFetch(`${origin}${path}`, {
    method, headers: {
      Origin: from,
      ...(auth ? auth : {}),
      ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
  })
  const created = await api('/api/bootstrap', {
    method: 'POST', payload: { bootstrap_secret: bootstrap, device_name: 'Synthetic desktop', client_type: 'desktop' },
  })
  assert.equal(created.status, 200)
  session = { Authorization: `Bearer ${(await created.json()).token}` }
  const pair = await api('/api/pair/start', { method: 'POST', payload: { device_name: 'Synthetic mobile', client_type: 'web' }, auth: null })
  assert.equal(pair.status, 200)
  const pending = await pair.json()
  assert.equal((await api('/api/pair/approve', { method: 'POST', payload: { code: pending.code } })).status, 200)
  const approved = await api('/api/pair/poll', { method: 'POST', payload: pending, auth: null })
  assert.equal(approved.status, 200)
  const cookie = approved.headers.getSetCookie().find(value => value.startsWith('__Host-homework_session='))
  assert.ok(cookie)
  const mobile = { Cookie: cookie.split(';')[0] }

  let cursor = 0
  const mutate = async (...changes) => {
    const response = await api('/api/sync', {
      method: 'POST', payload: { cursor, operations: [{ operation_id: crypto.randomUUID(), changes }] },
    })
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    cursor = data.cursor
  }
  const change = (entity_type, entity_id, data) => ({ entity_type, entity_id, data })
  await mutate(
    change('semester', 'semester', { name: 'Synthetic term' }),
    change('course', 'course', { semester_id: 'semester', name: 'Synthetic course' }),
    change('assignment', 'first', { course_id: 'course', title: 'First assignment' }),
    change('assignment', 'second', { course_id: 'course', title: 'Second assignment' }),
    change('file', 'file', { name: 'fixture.pdf' }),
    change('link', 'link', { assignment_id: 'first', file_id: 'file', role: 'prompt' }),
  )
  const path = '/api/checkpoints/first'
  const note = '核对第二个等式'
  const payload = { link_id: 'link', page: '12', note }
  assert.equal((await api('/api/health')).status, 200)
  assert.equal((await (await api('/api/health')).json()).capabilities.shared_checkpoint, true)
  assert.equal((await api(path, { auth: null })).status, 401)
  assert.deepEqual(await (await api(path, { auth: mobile })).json(), { checkpoint: null })
  assert.equal((await api(path, { auth: mobile, from: 'https://other.invalid', method: 'PUT', payload })).status, 403)
  assert.equal((await api(path, { method: 'PUT', payload: { ...payload, file_name: 'fixture.pdf' } })).status, 400)
  assert.equal((await api(path, { method: 'PUT', payload: { ...payload, note: '大'.repeat(1400) } })).status, 400)
  assert.equal((await api(path, { method: 'PUT', payload: { ...payload, note: 'a'.repeat(30_000) } })).status, 413)
  assert.equal((await api('/api/checkpoints/second', { method: 'PUT', payload })).status, 400)
  const saved = await api(path, { method: 'PUT', payload: { ...payload, note: `  ${note}  ` } })
  assert.equal(saved.status, 200)
  assert.equal(saved.headers.get('cache-control'), 'no-store')
  const { checkpoint } = await saved.json()
  assert.match(checkpoint.saved_at, /^\d{4}-\d\d-\d\dT.+Z$/)
  assert.deepEqual(checkpoint, { ...payload, saved_at: checkpoint.saved_at })
  assert.deepEqual(await (await api(path, { auth: mobile })).json(), { checkpoint })
  const snapshot = await (await api('/api/snapshot')).json()
  assert.equal(snapshot.cursor, cursor)
  assert.equal(JSON.stringify(snapshot).includes(note), false)

  await mutate(change('assignment', 'first', { trashed_at: '2026-12-10T10:00:00.000Z' }))
  assert.equal((await api(path)).status, 404)
  await mutate(change('assignment', 'first', { trashed_at: null }))
  assert.deepEqual(await (await api(path)).json(), { checkpoint })
  await mutate(change('link', 'link', null))
  assert.deepEqual(await (await api(path)).json(), { checkpoint: { ...checkpoint, link_id: null, page: '' } })
  assert.equal((await api(path, { method: 'DELETE', auth: mobile })).status, 200)
  assert.deepEqual(await (await api(path)).json(), { checkpoint: null })
  assert.equal((await api(path, { method: 'DELETE' })).status, 200)
  assert.equal((await api(path, { method: 'PUT', payload: { link_id: null, page: '', note } })).status, 200)
  await mutate(change('assignment', 'first', null))
  assert.equal((await api(path)).status, 404)
})
