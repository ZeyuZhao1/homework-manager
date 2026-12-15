import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import { attachmentName, attachmentLocation, canOpenAttachment } from '../src/filePresentation.ts'

const compile = source => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText
const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`
const protocol = moduleUrl(compile(await readFile(new URL('../src/sync/protocol.ts', import.meta.url), 'utf8')))
const driveLinks = moduleUrl(compile(await readFile(new URL('../src/drive/links.ts', import.meta.url), 'utf8')))
const adapter = compile((await readFile(new URL('../src/sync/web.ts', import.meta.url), 'utf8')).replace('import.meta.env.DEV', 'false')).replace(/from ['"]\.\/protocol['"]/g, `from '${protocol}'`).replace(/from ['"]\.\.\/drive\/links['"]/g, `from '${driveLinks}'`)
let instance = 0

async function fixture(t, { delta = false } = {}) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const window = new EventTarget()
  window.confirm = () => false
  Object.defineProperty(globalThis, 'window', { value: window, configurable: true })
  t.after(() => { if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else delete globalThis.window })
  const server = { cursor: 1, calls: [], operations: new Set(), unauthorized: false, rows: [
    { entity_type: 'semester', entity_id: 's1', seq: 1, data: { name: 'Term' } },
    { entity_type: 'course', entity_id: 'c1', seq: 1, data: { semester_id: 's1', name: 'Course', code: '' } },
    { entity_type: 'assignment', entity_id: 'a1', seq: 1, data: { course_id: 'c1', title: 'Task', description: '', due_at: null, status: 'todo', submission_label: '', submission_url: '', submission_notes: '', source_name: '', source_text: '', created_at: '', updated_at: '', custom_fields: {} } },
  ] }
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    server.calls.push({ url, init })
    assert.ok(url.startsWith('/api/'), 'browser endpoints must remain same origin')
    assert.equal(init.credentials, 'same-origin')
    if (server.unauthorized) return Response.json({ error: 'Session required' }, { status: 401 })
    if (url === '/api/health') return Response.json({ protocol: 1, capabilities: { snapshot_delta: delta } })
    if (url === '/api/snapshot') return Response.json({ cursor: server.cursor, entities: server.rows, server_time: '2026-10-28T12:00:00Z' })
    if (url === '/api/sync') {
      const input = JSON.parse(init.body)
      for (const operation of input.operations) {
        if (server.operations.has(operation.operation_id)) continue
        for (const change of operation.changes) {
          const old = server.rows.find(row => row.entity_id === change.entity_id && row.entity_type === change.entity_type)
          server.rows = server.rows.filter(row => row !== old)
          server.rows.push({ ...change, seq: ++server.cursor, data: change.data === null ? null : { ...old?.data, ...change.data } })
        }
        server.operations.add(operation.operation_id)
      }
      return Response.json({ cursor: server.cursor, changes: [], acknowledged: input.operations.map(operation => operation.operation_id), has_more: false, server_time: '' })
    }
    if (url.endsWith('/content') && init.method === 'PUT') {
      assert.equal(init.headers['X-Upload-Confirmed'], 'true')
      const id = url.split('/')[3]
      server.rows.find(row => row.entity_type === 'file' && row.entity_id === id).data.cloud_version = 'test-content-version'
      ++server.cursor
      return Response.json({ uploaded: true })
    }
    throw new Error(`Unexpected mocked request: ${url}`)
  })
  const api = await import(`${moduleUrl(adapter)}#instance-${++instance}`)
  await api.webSync.initialize()
  return { ...api, server, window }
}

test('incremental snapshots page through changes and apply tombstones without another full download', async t => {
  const { webSync } = await fixture(t, { delta: true })
  const requests = []
  const baselines = [{ device_id: 'desktop', name: 'Desktop', started_at: '2026-10-28T12:00:00Z' }]
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url)
    if (url === '/api/snapshot?cursor=1') return Response.json({
      cursor: 2, has_more: true, server_time: '', pending_baselines: baselines,
      changes: [{ entity_type: 'assignment', entity_id: 'a1', data: null, seq: 2 }],
    })
    if (url === '/api/snapshot?cursor=2') return Response.json({
      cursor: 3, has_more: false, server_time: '', pending_baselines: baselines,
      changes: [{ entity_type: 'course', entity_id: 'c1', data: { name: 'Updated', semester_id: 's1' }, seq: 3 }],
    })
    if (url === '/api/snapshot?cursor=3') return Response.json({
      cursor: 3, has_more: false, server_time: '', pending_baselines: [], changes: [],
    })
    throw new Error(`Unexpected request ${url}`)
  })
  await webSync.refresh()
  assert.deepEqual(webSync.snapshot().assignments, [])
  assert.equal(webSync.snapshot().courses[0].name, 'Updated')
  assert.deepEqual(webSync.pendingBaselines(), baselines)
  await webSync.refresh()
  assert.deepEqual(webSync.pendingBaselines(), [])
  assert.deepEqual(requests, ['/api/snapshot?cursor=1', '/api/snapshot?cursor=2', '/api/snapshot?cursor=3'])
})

test('a restored server can replace the browser cursor without a late response reapplying old data', async t => {
  const { webSync } = await fixture(t, { delta: true })
  let finishOld
  const pending = new Promise(resolve => { finishOld = resolve })
  let requests = 0
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/snapshot?cursor=1')
    if (++requests === 1) return pending
    return Response.json({ cursor: 0, entities: [], server_time: '' })
  })
  const earlier = webSync.refresh()
  assert.equal((await webSync.refresh(true)).cursor, 0)
  finishOld(Response.json({
    cursor: 2, has_more: false, server_time: '',
    changes: [{ entity_type: 'assignment', entity_id: 'a1', data: { title: 'Obsolete' }, seq: 2 }],
  }))
  assert.equal((await earlier).cursor, 0)
  assert.deepEqual(webSync.snapshot().assignments, [])
})

test('cloud snapshot preserves domain records while local directories stay empty', async t => {
  const { cloudService, webSync } = await fixture(t)
  const snapshot = await cloudService.snapshot()
  assert.equal(webSync.isCloud, true)
  assert.equal(snapshot.courses[0].folder_path, '')
  assert.equal(snapshot.semesters[0].source_root, '')
  assert.equal(snapshot.assignments[0].title, 'Task')
})

test('editing an old form patches only edited fields after a newer remote refresh', async t => {
  const { cloudService, webSync, server } = await fixture(t)
  const opened = webSync.snapshot().assignments[0]
  server.rows.find(row => row.entity_id === 'a1').data.title = 'Updated remotely'
  ++server.cursor
  await webSync.refresh()
  await cloudService.saveAssignment({ ...opened, status: 'doing' })
  const sync = server.calls.find(call => call.url === '/api/sync')
  assert.deepEqual(JSON.parse(sync.init.body).operations[0].changes[0].data, { status: 'doing' })
  assert.equal(webSync.snapshot().assignments[0].title, 'Updated remotely')
})

test('semester and course saves never transmit local path fields', async t => {
  const { cloudService, server } = await fixture(t)
  await cloudService.saveSemester({ id: 's1', name: 'Updated term', source_root: '/private/term-root' })
  await cloudService.saveCourse({ id: 'c1', semester_id: 's1', name: 'Updated course', code: '', folder_path: 'C:\\private\\course-root' })
  const transmitted = server.calls.filter(call => call.url === '/api/sync').map(call => call.init.body).join('\n')
  assert.doesNotMatch(transmitted, /private|source_root|folder_path|course-root|term-root/)
})

test('cancelled content upload creates metadata only and never transfers file bytes', async t => {
  const { webSync, server } = await fixture(t)
  const selected = webSync.stageFile(new File(['synthetic-private-content'], 'notes.pdf', { type: 'application/pdf' }))
  await assert.rejects(webSync.prepareAiFiles([selected]), /取消上传/)
  assert.equal(webSync.entities('file').length, 1)
  assert.equal(server.calls.filter(call => call.init.method === 'PUT').length, 0)
  assert.ok(server.calls.every(call => !String(call.init.body).includes('synthetic-private-content')))
})

test('staged selections reuse metadata across analysis retry and later audited association', async t => {
  const { cloudService, webSync, server, window } = await fixture(t)
  const selected = webSync.stageFile(new File(['test-content'], 'notes.pdf', { type: 'application/pdf' }))
  let confirmations = 0
  window.confirm = () => { confirmations++; return true }
  const ids = await webSync.prepareAiFiles([selected])
  assert.equal(confirmations, 1)
  assert.deepEqual(await webSync.prepareAiFiles([selected]), ids)
  assert.equal(confirmations, 1, 'already uploaded content requires no repeated transfer')
  await cloudService.linkFile({ id: '', assignment_id: 'a1', path: selected, role: 'prompt', page: '', chapter: '', problem: '', note: '' })
  assert.equal(webSync.entities('file').length, 1)
  assert.equal(webSync.snapshot().links[0].file_id, ids[0])
  assert.equal(webSync.snapshot().file_history[0].event_type, 'linked')
  assert.equal(server.calls.filter(call => call.init.method === 'PUT').length, 1)
})

test('expired web authorization fails closed and never restores preview mode', async t => {
  const { cloudService, webSync, SessionRequired, server, window } = await fixture(t)
  let expired = false
  window.addEventListener('homeworkbook:session-required', () => { expired = true })
  server.unauthorized = true
  await assert.rejects(cloudService.snapshot(), SessionRequired)
  assert.equal(expired, true)
  assert.equal(webSync.isCloud, true)
})

test('remote desktop attachment names hide internal locators and require download', () => {
  const remote = { id: 'file-id', path: 'cloud://internal-id', name: 'worksheet.pdf', missing: true, cloud_available: true }
  assert.equal(attachmentName(remote), 'worksheet.pdf')
  assert.doesNotMatch(attachmentLocation(remote), /internal-id|cloud:\/\//)
  assert.equal(canOpenAttachment(remote, false), false)
})

test('metadata-only browser attachments cannot pretend to be openable content', () => {
  const file = { id: 'file-id', path: 'cloud:file-id/worksheet.pdf', name: 'worksheet.pdf', missing: false, cloud_available: false }
  assert.equal(canOpenAttachment(file, true), false)
  assert.equal(canOpenAttachment({ ...file, cloud_available: true }, true), true)
})

test('Drive references preserve metadata and association without uploaded content or AI reads', async t => {
  const { cloudService, webSync, server, window } = await fixture(t)
  const info = { id: 'abcdefghij_drive_1', name: '讲义 / 第 1 章', mime_type: 'application/vnd.google-apps.document', resource_key: 'sample_resource_key' }
  const [id] = await cloudService.registerDriveFiles([info])
  assert.equal(id, `gdrive-${info.id}`)
  await cloudService.linkFile({ id: '', assignment_id: 'a1', path: `gdrive:${info.id}`, role: 'reference', page: '12–15', chapter: '第一章', problem: '3, 5', note: '' })
  const snapshot = webSync.snapshot(), file = snapshot.files.find(row => row.id === id)
  assert.equal(file.name, info.name); assert.equal(file.drive_id, info.id); assert.equal(file.missing, false); assert.equal(file.cloud_available, false)
  assert.equal(canOpenAttachment(file, true), true); assert.match(attachmentLocation(file), /Google Drive/)
  const opened = []; window.open = (...args) => { opened.push(args[0]); return null }
  await cloudService.openFile(id)
  assert.equal(opened[0], `https://drive.google.com/file/d/${info.id}/view?resourcekey=${info.resource_key}`)
  await assert.rejects(webSync.prepareAiFiles([file.path]), /Drive/)
  await assert.rejects(webSync.uploadFile(id), /Drive/)
  assert.equal(server.calls.some(call => call.url.includes('/content')), false)
  await cloudService.registerDriveFiles([{ ...info, name: '更新后的讲义', unavailable: true }])
  assert.equal(webSync.snapshot().files.find(row => row.id === id).drive_unavailable, true)
  assert.equal(webSync.snapshot().links[0].page, '12–15')
  assert.equal(webSync.snapshot().file_history.some(row => row.event_type === 'metadata_refreshed'), true)
})

test('simultaneous snapshot readers share one request and a failed read can retry', async t => {
  const { webSync, server } = await fixture(t)
  let finish
  t.mock.method(globalThis, 'fetch', () => { server.calls.push({url:'/api/snapshot'}); return new Promise(resolve => { finish = resolve }) })
  const before = server.calls.length
  const a = webSync.refresh(), b = webSync.refresh()
  assert.equal(a, b)
  assert.equal(server.calls.length, before + 1)
  finish(Response.json({cursor:server.cursor,entities:server.rows,server_time:''}))
  await a
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline') })
  await assert.rejects(webSync.refresh(), /offline/)
  t.mock.method(globalThis, 'fetch', async () => Response.json({cursor:server.cursor,entities:server.rows,server_time:''}))
  await webSync.refresh()
})

test('a write obtains a fresh snapshot instead of joining an older in-flight read', async t => {
  const { webSync, cloudService, server } = await fixture(t)
  let finishOld, reads = 0
  const stale = structuredClone({cursor:server.cursor,entities:server.rows,server_time:''})
  t.mock.method(globalThis, 'fetch', async (url,init={}) => {
    if(url==='/api/snapshot' && ++reads===1) return new Promise(resolve=>{finishOld=resolve})
    if(url==='/api/sync') {
      const data=JSON.parse(init.body).operations[0].changes[0].data
      Object.assign(server.rows.find(r=>r.entity_id==='a1').data,data);server.cursor++
      return Response.json({cursor:server.cursor,changes:[],acknowledged:JSON.parse(init.body).operations.map(operation=>operation.operation_id),has_more:false,server_time:''})
    }
    return Response.json({cursor:server.cursor,entities:server.rows,server_time:''})
  })
  const old = webSync.refresh()
  await cloudService.saveAssignment({...webSync.snapshot().assignments[0],status:'doing'})
  assert.equal(webSync.snapshot().assignments[0].status,'doing')
  finishOld(Response.json(stale));await old
  assert.equal(webSync.snapshot().assignments[0].status,'doing')
})

test('snapshot freshness follows server cursor rather than request start order', async t => {
  const { webSync, server } = await fixture(t)
  const pending = []
  t.mock.method(globalThis, 'fetch', () => new Promise((resolve, reject) => pending.push({ resolve, reject })))
  const earlier = webSync.refresh(), later = webSync.refresh(true)
  pending[1].resolve(Response.json({ cursor: server.cursor + 1, entities: server.rows, server_time: 'first' }))
  await later
  pending[0].resolve(Response.json({ cursor: server.cursor + 2, entities: server.rows, server_time: 'newer' }))
  assert.equal((await earlier).server_time, 'newer')
  const recovery = webSync.refresh(), failed = webSync.refresh(true)
  pending[3].reject(new TypeError('offline'))
  await assert.rejects(failed, /offline/)
  pending[2].resolve(Response.json({ cursor: server.cursor + 3, entities: server.rows, server_time: 'recovered' }))
  assert.equal((await recovery).server_time, 'recovered')
})

test('aborting attachment preparation after metadata prevents upload confirmation and transfer', async t => {
  const { webSync, server, window } = await fixture(t)
  const controller = new AbortController()
  const selected=webSync.stageFile(new File(['private synthetic'],'cancel.pdf',{type:'application/pdf'}))
  let prompts=0;window.confirm=()=>{prompts++;return true}
  const original=globalThis.fetch
  t.mock.method(globalThis,'fetch',async(url,init)=>{const response=await original(url,init);if(url==='/api/sync')controller.abort();return response})
  await assert.rejects(webSync.prepareAiFiles([selected],controller.signal),{name:'AbortError'})
  assert.equal(prompts,0)
  assert.equal(server.calls.filter(c=>c.init?.method==='PUT').length,0)
})

test('aborted model requests forward the abort signal and do not complete',async t=>{
  const { webSync }=await fixture(t)
  const controller=new AbortController()
  t.mock.method(globalThis,'fetch',(_url,init)=>new Promise((resolve,reject)=>{
    assert.equal(init.signal,controller.signal)
    init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true})
  }))
  const pending=webSync.request('/ai/analyze',{text:'synthetic'},undefined,controller.signal)
  controller.abort()
  await assert.rejects(pending,{name:'AbortError'})
})

test('assignment batch retries a rejected attachment write as one operation with audit history', async t => {
  const { cloudService, webSync, server } = await fixture(t)
  const selection = webSync.stageFile(new File(['never uploaded'], 'assignment.pdf'))
  const inputs = webSync.snapshot().assignments.map(row => ({ ...row, id: '', title: 'Imported assignment' }))
  const original = globalThis.fetch
  const operationIds = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/sync') {
      const [operation] = JSON.parse(init.body).operations
      if (operation.changes.some(change => change.entity_type === 'link')) {
        operationIds.push(operation.operation_id)
        if (operationIds.length === 1) return Response.json({ error: 'Temporary attachment write failure' }, { status: 503 })
      }
    }
    return original(url, init)
  })
  await assert.rejects(cloudService.saveAssignmentsBatch(inputs, [selection], 'prompt'), { retrySameBatch: true })
  assert.equal(server.rows.filter(row => row.entity_type === 'assignment').length, 1)
  const [id] = await cloudService.saveAssignmentsBatch(structuredClone(inputs), [selection], 'prompt')
  assert.equal(operationIds[0], operationIds[1])
  assert.equal(webSync.snapshot().assignments.length, 2)
  assert.equal(webSync.snapshot().links[0].assignment_id, id)
  assert.equal(webSync.snapshot().file_history[0].assignment_title, 'Imported assignment')
  assert.equal(webSync.snapshot().files.length, 1)
  assert.equal(server.calls.filter(call => call.init.method === 'PUT').length, 0)
})

test('assignment batch reuses acknowledgments and IDs after the response and the snapshot are lost', async t => {
  const { cloudService, webSync, server } = await fixture(t)
  const [assignment] = webSync.snapshot().assignments
  const inputs = Array.from({ length: 25 }, (_, i) => ({ ...assignment, id: '', title: 'Draft ' + i, source_text: '課'.repeat(50_000) }))
  const original = globalThis.fetch
  const submitted = []
  let lose = 2, failSnapshot = true
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/api/sync') {
      const body = JSON.parse(init.body)
      const operation = body.operations[0]
      submitted.push(operation.operation_id)
      assert.ok(Buffer.byteLength(init.body) <= 2 * 1024 * 1024)
      assert.ok(operation.changes.length <= 500)
      if (submitted[0] !== operation.operation_id && lose > 0) {
        await original(url, init)
        lose--
        throw new TypeError('response lost')
      }
    }
    if (url === '/api/snapshot' && failSnapshot) { failSnapshot = false; throw new TypeError('snapshot unavailable') }
    return original(url, init)
  })
  await assert.rejects(cloudService.saveAssignmentsBatch(inputs, [], 'prompt'), { retrySameBatch: true, message: /已确认 1\/2 组/ })
  assert.equal(submitted[1], submitted[2])
  await assert.rejects(cloudService.saveAssignmentsBatch(inputs.map(a => ({ ...a })), [], 'prompt'), { retrySameBatch: true, message: /已确认 2\/2 组/ })
  assert.equal(submitted[1], submitted[3])
  const ids = await cloudService.saveAssignmentsBatch(inputs, [], 'prompt')
  assert.equal(submitted.length, 4, 'once acknowledged, only the snapshot should be retried')
  assert.equal(ids.length, inputs.length)
  assert.equal(new Set(ids).size, inputs.length)
  assert.equal(server.rows.filter(row => row.entity_type === 'assignment').length, inputs.length + 1)
})

test('assignment batch preflights all fields before writing metadata or any group', async t => {
  const { cloudService, webSync, server } = await fixture(t)
  const inputs = webSync.snapshot().assignments.map(row => ({ ...row, id: '', title: 'Length limits', source_text: '𠮷'.repeat(50_001) }))
  const selection = webSync.stageFile(new File(['only staged'], 'draft.pdf'))
  await assert.rejects(cloudService.saveAssignmentsBatch(inputs, [selection], 'prompt'), /来源原文.*100000/)
  assert.equal(server.calls.filter(call => call.url === '/api/sync').length, 0)
})

test('a confirmed manual save remains successful when the view refresh fails', async t => {
  const { cloudService, webSync, server } = await fixture(t)
  const original = globalThis.fetch
  const draft = { ...webSync.snapshot().assignments[0], id: 'draft-fixed-id', title: 'New homework' }
  let blocked = true
  t.mock.method(globalThis, 'fetch', (url, init) =>
    url === '/api/snapshot' && blocked ? Promise.resolve(Response.json({ error: 'Temporary failure' }, { status: 503 })) : original(url, init))
  assert.equal(await cloudService.saveAssignment(draft), draft.id)
  assert.equal(server.calls.filter(call => call.url === '/api/sync').length, 1)
  blocked = false
  assert.equal((await cloudService.snapshot()).assignments.filter(row => row.title === draft.title).length, 1)
})

test('manual retry keeps its entity and operation IDs after losing both responses', async t => {
  const { cloudService, webSync, server } = await fixture(t)
  const original = globalThis.fetch
  const draft = { ...webSync.snapshot().assignments[0], id: 'draft-fixed-id', title: 'New homework' }
  let lost = 2
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const response = await original(url, init)
    if (url === '/api/sync' && lost-- > 0) throw new TypeError('response lost')
    return response
  })
  await assert.rejects(cloudService.saveAssignment(draft), /response lost/)
  assert.equal(await cloudService.saveAssignment({ ...draft }), draft.id)
  const operations = server.calls.filter(call => call.url === '/api/sync').map(call => JSON.parse(call.init.body).operations[0])
  assert.equal(operations.length, 3)
  assert.equal(new Set(operations.map(operation => operation.operation_id)).size, 1)
  assert.equal(server.rows.filter(row => row.data?.title === draft.title).length, 1)
})

test('status and semester archive changes are scoped field patches', async t => {
  const { cloudService, server } = await fixture(t)
  await cloudService.setAssignmentStatus('a1', 'done')
  await cloudService.setSemesterArchived('s1', true)
  assert.deepEqual(server.calls.filter(call => call.url === '/api/sync').map(call => JSON.parse(call.init.body).operations[0].changes[0].data), [
    { status: 'done' }, { archived: 1 },
  ])
  const snapshot = await cloudService.snapshot()
  assert.equal(snapshot.semesters[0].archived, 1)
  assert.equal(snapshot.assignments[0].status, 'done')
  assert.equal(snapshot.assignments[0].title, 'Task')
})

test('web attachment batch writes links and audit together and skips an already linked file', async t => {
  const { cloudService, webSync, server } = await fixture(t)
  const paths = ['one.pdf', 'two.pdf'].map(name => webSync.stageFile(new File(['synthetic'], name)))
  const input = { assignment_id: 'a1', paths, role: 'solution', page: '', chapter: '', problem: '', note: '' }
  assert.equal(await cloudService.linkFilesBatch(input), 2)
  assert.equal(await cloudService.linkFilesBatch(input), 0)
  const writes = server.calls.filter(call => call.url === '/api/sync')
    .map(call => JSON.parse(call.init.body).operations[0].changes)
    .filter(changes => changes.some(change => change.entity_type === 'link'))
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].map(change => change.entity_type), ['link', 'history', 'link', 'history'])
})

test('browser displays localized cloud errors while preserving status and Chinese details', async t => {
  const { webSync } = await fixture(t)
  let reply = { error: 'Bootstrap unavailable', status: 403 }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: reply.error }, { status: reply.status }))
  await assert.rejects(webSync.request('/bootstrap', {}), { status: 403, message: /检查初始化密钥/ })
  reply = { error: 'Request failed', status: 503 }
  await assert.rejects(webSync.request('/health'), { status: 503, message: /个人云端暂时无法处理请求/ })
  reply = { error: '请先配置识别模型。', status: 400 }
  await assert.rejects(webSync.request('/ai/analyze', {}), { status: 400, message: '请先配置识别模型。' })
})

test('a rapid status reversal sends the requested state even before a snapshot arrives', async t => {
  const { cloudService, server } = await fixture(t)
  server.calls.length = 0
  await cloudService.setAssignmentStatus('a1', 'doing')
  await cloudService.setAssignmentStatus('a1', 'todo')
  assert.deepEqual(server.calls.map(({ url, init }) => [url, JSON.parse(init.body).operations[0].changes[0].data]), [
    ['/api/sync', { status: 'doing' }],
    ['/api/sync', { status: 'todo' }],
  ])
  assert.equal(server.rows.find(row => row.entity_id === 'a1').data.status, 'todo')
})

test('saveAssignmentForView leaves view refresh to its caller', async t => {
  const { cloudService, server } = await fixture(t)
  const { assignments: [task] } = await cloudService.snapshot()
  server.calls.length = 0
  await cloudService.saveAssignmentForView({ ...task, title: 'Updated' })
  const next = await cloudService.snapshot()
  assert.equal(next.assignments[0].title, 'Updated')
  assert.deepEqual(server.calls.map(({ url }) => url), ['/api/sync', '/api/snapshot'])
})
