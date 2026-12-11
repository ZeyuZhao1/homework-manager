import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
const temp = await mkdtemp(join(tmpdir(), 'homework-ai-test-'))
const providersUrl = new URL('../../modules/assignment-import/providers.ts', import.meta.url).href
const { providerPresets } = await import(providersUrl)
for (const name of ['ai', 'ai-prompts', 'ai-credentials']) {
  const source = await readFile(new URL(`../src/${name}.ts`, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText.replace("'./ai-prompts'", "'./ai-prompts.mjs'").replace("'./ai-credentials'", "'./ai-credentials.mjs'").replace("'../../modules/assignment-import/providers'", JSON.stringify(providersUrl))
  await writeFile(join(temp, `${name}.mjs`), js)
}
const { canonicalAiTarget, readAiCredential, readAiCredentialStatus, saveAiCredential, upgradeAiCredential, deleteAiCredential } = await import(pathToFileURL(join(temp, 'ai-credentials.mjs')))
const { handleAi, extractAssignments } = await import(pathToFileURL(join(temp, 'ai.mjs')))
after(() => rm(temp, { recursive: true, force: true }))
class Store {
  rows = new Map()
  add(type, id, data) { this.rows.set(`${type}:${id}`, { entity_type: type, entity_id: id, data, seq: 1 }); return this }
  read(type, id) { return this.rows.get(`${type}:${id}`) }
  snapshot() { return { entities: [...this.rows.values()] } }
  listLive(types) { return [...this.rows.values()].filter(row => types.includes(row.entity_type) && row.data) }
  commit() { assert.fail('AI must never persist unreviewed drafts') }
}
const setup = (kind = 'deepseek', model = 'deepseek-flash') => new Store().add('ai_setting', 'assignment_provider_id', { value: 'provider' }).add('provider', 'provider', { kind, model, base_url: 'https://provider.invalid/v1' }).add('course', 'course', { name: 'Calculus', code: 'M1' })
const request = (text = 'announcement', file_ids = []) => new Request('https://app.invalid/api/ai/analyze', { method: 'POST', body: JSON.stringify({ text, file_ids }) })
const draft = { title: 'Homework', course_name: 'm1', course_id: 'untrusted-id', due_at: '2026-02-30T10:00:00' }
const compatible = content => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }] })
const testKey = crypto.randomUUID()
async function handleAiWithKey(request, files, store) {
  const env = vaultEnvironment(files)
  const { kind, base_url: baseUrl } = store.read('provider', 'provider').data
  await saveAiCredential(env, 'provider', canonicalAiTarget(kind, baseUrl), testKey)
  return handleAi(request, env, store)
}

test('real HTTP adapter selects synchronized routing, authenticates privately, sends prompts and returns review drafts', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++; assert.equal(url, 'https://provider.invalid/v1/chat/completions'); assert.equal(options.headers.Authorization, `Bearer ${testKey}`); assert.equal(options.redirect, 'manual'); assert.ok(options.signal)
    const body = JSON.parse(options.body); assert.deepEqual(body.response_format, { type: 'json_object' }); assert.match(body.messages[1].content[0].text, /"name":"Calculus","code":"M1"/); assert.match(body.messages[1].content[0].text, /announcement/)
    return compatible({ assignments: [draft] })
  })
  const response = await handleAiWithKey(request(), undefined, setup()); assert.equal(response.status, 200)
  const result = await response.json(); assert.equal(result.assignments[0].course_id, 'course'); assert.equal(result.assignments[0].due_at, null); assert.equal(calls, 1)
})
test('provider errors and network exceptions never expose remote body, key or input', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('REMOTE_PRIVATE_CONTENT', { status: 429 }))
  let response = await handleAiWithKey(request('PRIVATE_ANNOUNCEMENT'), undefined, setup()); assert.equal(response.status, 502); assert.doesNotMatch(await response.text(), new RegExp(`REMOTE_PRIVATE_CONTENT|${testKey}|PRIVATE_ANNOUNCEMENT`))
  globalThis.fetch.mock.mockImplementation(async () => { throw new Error('secret or URL with credentials') })
  response = await handleAiWithKey(request(), undefined, setup()); assert.doesNotMatch(await response.text(), /credentials/)
})
test('missing private secret, disabled module and unconfirmed R2 attachments fail before provider requests', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('must not send'))
  let response = await handleAi(request(), { FILES: {} }, setup()); assert.equal(response.status, 503)
  const store = setup().add('file', 'f', { name: 'a.png', size: 1 })
  response = await handleAiWithKey(request('', ['f']), undefined, store); assert.equal(response.status, 400)
  store.add('module_state', 'builtin.ai.assignment-import', { enabled: false })
  response = await handleAiWithKey(request(), undefined, store); assert.equal(response.status, 400)
})
test('R2 confirmed image is read only by stored immutable version and encoded for Gemini', async t => {
  const version = 'content/f/random-version'
  const store = setup('gemini', 'gemini-2.5-flash').add('file', 'f', { name: 'notice.png', cloud_version: version, size: 3 })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /models\/gemini-2.5-flash:generateContent$/); assert.equal(options.headers['x-goog-api-key'], testKey)
    const body = JSON.parse(options.body); assert.deepEqual(body.contents[0].parts[1], { inline_data: { mime_type: 'image/png', data: 'AQID' } })
    assert.deepEqual(body.generationConfig, { responseMimeType: 'application/json' })
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'private reasoning' }, { text: JSON.stringify([draft]) }] } }] })
  })
  const response = await handleAiWithKey(request('', ['f']), { [version]: { size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } }, store); assert.equal(response.status, 200)
})
test('qwen file upload cleans remote temporary files even when generation fails', async t => {
  const store = setup('bailian', 'qwen-long').add('file', 'f', { name: 'notice.docx', cloud_version: 'content/f/v', size: 1 })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.method])
    if (options.method === 'DELETE') return new Response(null, { status: 204 })
    if (url.endsWith('/files')) { assert.ok(options.body instanceof FormData); return Response.json({ id: 'file-id' }) }
    assert.equal(JSON.parse(options.body).messages[1].content, 'fileid://file-id'); return new Response('private remote error', { status: 500 })
  })
  const response = await handleAiWithKey(request('', ['f']), { 'content/f/v': { size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer } }, store)
  assert.equal(response.status, 502); assert.deepEqual(calls.map(c => c[1]), ['POST', 'POST', 'DELETE'])
})
test('capability, aggregate memory and request limits reject before reading R2', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('must not send'))
  const store = setup().add('file', 'f', { name: 'a.pdf', cloud_version: 'content/f/v', size: 1 })
  let response = await handleAiWithKey(request('', ['f']), undefined, store); assert.equal(response.status, 400)
  for (let i = 0; i < 2; i++) store.add('file', `f${i}`, { name: 'a.png', cloud_version: `content/f${i}/v`, size: 11 * 1024 * 1024 })
  response = await handleAiWithKey(request('', ['f0', 'f1']), undefined, store); assert.equal(response.status, 400)
  response = await handleAiWithKey(request('x'.repeat(2 * 1024 * 1024)), undefined, store); assert.equal(response.status, 400)
})

const desktopUrl = 'https://app.invalid/api/ai/desktop/analyze'
function desktopMultipart(input, attachments, confirmed = true) {
  const form = new FormData()
  form.append('input', JSON.stringify(input))
  for (const [name, bytes] of attachments) form.append('attachments', new Blob([bytes]), name)
  return new Request(desktopUrl, { method: 'POST', headers: confirmed ? { 'X-AI-Upload-Confirmed': 'true' } : {}, body: form })
}

test('desktop cloud analysis shares the existing router and holds confirmed attachments only for this request', async t => {
  const store = setup('gemini', 'gemini-2.5-flash').add('ai_setting', 'assignment_fallback_provider_ids', { value: '["backup"]' })
    .add('provider', 'backup', { kind: 'gemini', model: 'gemini-2.5-flash', base_url: 'https://backup.invalid/v1' })
  const env = vaultEnvironment(), localKey = crypto.randomUUID()
  for (const [id, host] of [['provider', 'provider'], ['backup', 'backup']]) {
    await saveAiCredential(env, id, canonicalAiTarget('gemini', `https://${host}.invalid/v1`), localKey)
  }
  const credentials = () => JSON.stringify([...env.objects.entries()])
  const before = credentials()
  const originalGet = env.FILES.get
  t.mock.method(env.FILES, 'get', async name => { assert.match(name, /^_private\/ai-credentials\//); return originalGet(name) })
  t.mock.method(env.FILES, 'put', () => assert.fail('desktop request must not persist attachment bytes'))
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url)
    assert.equal(options.headers['x-goog-api-key'], localKey)
    assert.deepEqual(JSON.parse(options.body).contents[0].parts[1], { inline_data: { mime_type: 'image/png', data: 'AQID' } })
    if (url.startsWith('https://provider.invalid/')) return new Response('upstream failure', { status: 429 })
    return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify([draft]) }] } }] })
  })
  const response = await handleAi(desktopMultipart({ text: '', provider_ids: ['provider', 'backup'] }, [['notice.png', Uint8Array.of(1, 2, 3)]]), env, store, true)
  assert.equal(response.status, 200)
  const result = await response.text()
  assert.equal(JSON.parse(result).provider_id, 'backup')
  assert.ok(!result.includes(localKey))
  assert.equal(calls.length, 2)
  assert.equal(credentials(), before)
})

test('desktop input rejects ambiguous routes, unconfirmed files and oversized streams before upstream calls', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('must not send'))
  const store = setup(), env = vaultEnvironment()
  const input = { text: 'notice', provider_ids: ['provider'] }
  const bytes = Uint8Array.of(1)
  const request = body => new Request(desktopUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  for (const invalid of [request({ text: 'notice' }), request({ ...input, file_ids: ['f'] }), request({ ...input, provider_ids: ['unknown'] }),
    desktopMultipart(input, [['notice.png', bytes]], false), desktopMultipart(input, Array.from({ length: 5 }, () => ['notice.png', bytes])),
    desktopMultipart(input, [['notice.unsupported', bytes]])]) {
    assert.equal((await handleAi(invalid, env, store, true)).status, 400)
  }
  // Feed a controlled stream so the test can observe cancellation without
  // relying on Node's multipart request producer after the consumer rejects it.
  const boundary = 'homework-size-test'
  const prefix = new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="attachments"; filename="notice.png"\r\nContent-Type: image/png\r\n\r\n`)
  const chunk = new Uint8Array(1024 * 1024)
  let pulls = 0
  let cancelled = false
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(pulls++ === 0 ? prefix : chunk) },
    cancel() { cancelled = true },
  })
  const oversized = new Request(desktopUrl, {
    method: 'POST', duplex: 'half', body: stream,
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'X-AI-Upload-Confirmed': 'true' },
  })
  const response = await handleAi(oversized, env, store, true)
  assert.equal(response.status, 413)
  assert.equal(cancelled, true)
})
test('strict outer JSON parsing, field types, course ambiguity and actual calendar dates', () => {
  const courses = [{ id: 'a', name: 'Calculus', code: 'M1' }]
  const result = extractAssignments('```json\n<think>ignored</think>\n' + JSON.stringify([draft]) + '\n``` trailing', courses)
  assert.equal(result.assignments[0].course_id, 'a'); assert.equal(result.assignments[0].due_at, null)
  assert.throws(() => extractAssignments('{"assignments":[' + JSON.stringify(draft), courses), /不完整/)
  assert.throws(() => extractAssignments(JSON.stringify({ assignments: [{ title: 1 }] }), courses), /title/)
  assert.throws(() => extractAssignments('{} {}', courses), /多个/)
  assert.equal(extractAssignments(JSON.stringify(draft), [...courses, { id: 'b', name: 'Other', code: 'M1' }]).assignments[0].course_id, '')
  assert.equal(extractAssignments('<think>not data</think>' + JSON.stringify({ ...draft, due_at: '2024-02-29T10:00:00' }), courses).assignments[0].due_at, '2024-02-29T10:00:00')
})
test('truncation, refusals, blocked content and empty responses are distinct and omit raw model data', async t => {
  const cases = [
    [{ choices: [{ finish_reason: 'length', message: { content: 'private' } }] }, /长度上限/],
    [{ choices: [{ message: { refusal: 'private' } }] }, /拒绝/],
    [{ choices: [{ finish_reason: 'content_filter' }] }, /拦截/],
    [{ choices: [{ message: { reasoning_content: 'private', content: '' } }] }, /没有返回文字/],
  ]
  const mocked = t.mock.method(globalThis, 'fetch', async () => Response.json(cases[0][0]))
  for (const [value, pattern] of cases) { mocked.mock.mockImplementation(async () => Response.json(value)); const response = await handleAiWithKey(request(), undefined, setup()); const text = await response.text(); assert.equal(response.status, 400); assert.match(text, pattern); assert.doesNotMatch(text, /private/) }
})
test('custom compatible APIs retain text requests without unsupported JSON mode', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body); assert.equal(body.response_format, undefined); assert.equal(body.messages[1].content[0].type, 'text')
    return Response.json({ choices: [{ message: { content: [{ type: 'reasoning', text: 'not data' }, { type: 'text', text: JSON.stringify(draft) }] } }] })
  })
  assert.equal((await handleAiWithKey(request(), undefined, setup('custom', 'model'))).status, 200)
})
test('new presets send the documented endpoints, headers and content formats', async t => {
  const bytes = new Uint8Array([1, 2, 3])
  const file = { size: bytes.length, arrayBuffer: async () => bytes.buffer }
  const files = { 'content/image/v': file, 'content/pdf/v': file }
  const mocked = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected request'))
  for (const kind of ['openrouter', 'openai', 'siliconflow', 'anthropic']) {
    const { base_url, model } = providerPresets[kind]
    const store = setup(kind, model).add('provider', 'provider', { kind, model, base_url })
      .add('file', 'image', { name: 'notice.png', cloud_version: 'content/image/v', size: file.size })
      .add('file', 'pdf', { name: 'notice.pdf', cloud_version: 'content/pdf/v', size: file.size })
    const ids = kind === 'siliconflow' ? ['image'] : ['image', 'pdf']
    for (const attachments of [[], ids]) {
      mocked.mock.mockImplementation(async (url, options) => {
        assert.equal(options.redirect, 'manual')
        const body = JSON.parse(options.body)
        assert.equal(body.model, model)
        assert.equal(body.temperature, undefined)
        assert.equal(body.response_format, undefined)
        if (kind === 'anthropic') {
          assert.equal(url, `${base_url}/messages`)
          assert.equal(options.headers['x-api-key'], testKey)
          assert.equal(options.headers['anthropic-version'], '2023-06-01')
          assert.equal(options.headers.Authorization, undefined)
          assert.equal(body.max_tokens, 8192)
          assert.match(body.system, /assignments/)
          const content = body.messages[0].content
          assert.equal(content.length, 1 + attachments.length)
          if (attachments.length) {
            assert.deepEqual(content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } })
            assert.deepEqual(content[2], { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AQID' } })
          }
          return Response.json({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'ignored' }, { type: 'text', text: JSON.stringify(draft) }] })
        }
        assert.equal(url, `${base_url}/chat/completions`)
        assert.equal(options.headers.Authorization, `Bearer ${testKey}`)
        assert.equal(body.store, kind === 'openai' ? false : undefined)
        assert.equal(body.messages[0].role, kind === 'openai' ? 'developer' : 'system')
        const content = body.messages[1].content
        if (attachments.length) {
          assert.equal(content.length, 1 + attachments.length)
          assert.deepEqual(content[1], { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } })
          if (attachments.length === 2) assert.deepEqual(content[2], { type: 'file', file: { filename: 'notice.pdf', file_data: 'data:application/pdf;base64,AQID' } })
        } else {
          assert.match(content, /announcement/)
        }
        return compatible(draft)
      })
      const response = await handleAiWithKey(request('announcement', attachments), files, store)
      assert.equal(response.status, 200, kind)
      assert.equal((await response.json()).assignments[0].course_id, 'course')
    }
  }
  assert.equal(mocked.mock.callCount(), 8)
})
test('new provider response failures discard partial drafts and remote detail', async t => {
  const cases = [
    ['openrouter', { error: { message: 'private' } }, /未完成/],
    ['openrouter', { choices: [{ finish_reason: 'error', message: { content: JSON.stringify(draft) } }] }, /未完成/],
    ['anthropic', { stop_reason: 'refusal' }, /拒绝/],
    ['anthropic', { stop_reason: 'max_tokens' }, /长度上限/],
  ]
  const mocked = t.mock.method(globalThis, 'fetch', async () => assert.fail('unexpected request'))
  for (const [kind, response, pattern] of cases) {
    mocked.mock.mockImplementation(async () => Response.json({ content: [{ type: 'text', text: JSON.stringify(draft) }], ...response }))
    const result = await handleAiWithKey(request(), undefined, setup(kind, providerPresets[kind].model))
    assert.equal(result.status, 400)
    const text = await result.text()
    assert.match(text, pattern)
    assert.doesNotMatch(text, /private|Homework/)
  }
})
test('provider response body is bounded even without content-length', async t => {
  let cancelled = false
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)) }, cancel() { cancelled = true } })))
  const response = await handleAiWithKey(request(), undefined, setup()); assert.equal(response.status, 400); assert.equal(cancelled, true)
})
test('network generation receives finite timeout and aborts without leaking exception text', async t => {
  const timeout = t.mock.method(globalThis, 'setTimeout', callback => { queueMicrotask(callback); return 0 })
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.signal.aborted) throw new Error('private timed-out content')
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('private timed-out content')), { once: true }))
  })
  const response = await handleAiWithKey(request(), undefined, setup()); assert.equal(response.status, 502); assert.match(await response.text(), /超时/); assert.equal(timeout.mock.calls[0].arguments[1], 120000)
})
test('relative-date prompt uses validated caller timezone, with Asia/Shanghai default', async t => {
  const prompts = []
  t.mock.method(globalThis, 'fetch', async (_url, options) => { prompts.push(JSON.parse(options.body).messages[1].content[0].text); return compatible(draft) })
  const body = timezone => new Request('https://app.invalid/api/ai/analyze', { method: 'POST', body: JSON.stringify({ text: 'announcement', timezone }) })
  const now = new Date(); const date = zone => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  assert.equal((await handleAiWithKey(body('America/Los_Angeles'), undefined, setup())).status, 200)
  assert.match(prompts[0], new RegExp(date('America/Los_Angeles')))
  assert.equal((await handleAiWithKey(body(undefined), undefined, setup())).status, 200)
  assert.match(prompts[1], new RegExp(date('Asia/Shanghai')))
  assert.equal((await handleAiWithKey(body('not-a-timezone'), undefined, setup())).status, 400); assert.equal(prompts.length, 2)
})

// Every key and master below is generated for this run; no credentials enter fixtures.
const randomHex = size => [...crypto.getRandomValues(new Uint8Array(size))].map(n => n.toString(16).padStart(2, '0')).join('')
function vaultEnvironment(files = {}) {
  const objects = new Map()
  return {
    objects,
    AI_CREDENTIAL_ENCRYPTION_KEY: randomHex(32),
    AI_CREDENTIAL_MLKEM_SEED: randomHex(64),
    FILES: {
      get: async name => {
        const data = objects.get(name)
        return data ? { size: data.length, etag: data, json: async () => JSON.parse(data) } : files[name] || null
      },
      put: async (name, value, options) => {
        if (options?.onlyIf && options.onlyIf.etagMatches !== objects.get(name)) return null
        objects.set(name, value)
        return { etag: value }
      },
    },
  }
}
test('vault uses randomized post-quantum envelopes and authenticates the provider identity and target', async () => {
  const env = vaultEnvironment(), key = crypto.randomUUID()
  const target = canonicalAiTarget('deepseek', 'https://provider.invalid/v1')
  const equivalent = canonicalAiTarget('deepseek', ' https://PROVIDER.invalid:443/v1/// ')
  assert.deepEqual(equivalent, target)
  assert.equal(canonicalAiTarget('deepseek', 'https://provider.invalid/v1?'), undefined)
  assert.equal(canonicalAiTarget('deepseek', 'https://provider.invalid/v1#'), undefined)
  await saveAiCredential(env, 'provider', target, key)
  const first = env.objects.get('_private/ai-credentials/provider')
  assert.doesNotMatch(first, new RegExp(key)); assert.equal(await readAiCredential(env, 'provider', equivalent, true), key)
  const record = JSON.parse(first)
  assert.equal(record.version, 3)
  assert.equal(record.scheme, 'ML-KEM-768/HKDF-SHA-256/AES-256-GCM')
  assert.equal(atob(record.encapsulation).length, 1088)
  assert.deepEqual(await readAiCredentialStatus(env, 'provider', target), { has_key: true, post_quantum: true })
  await saveAiCredential(env, 'provider', target, key)
  const second = JSON.parse(env.objects.get('_private/ai-credentials/provider'))
  assert.notEqual(record.iv, second.iv)
  assert.notEqual(record.encapsulation, second.encapsulation)
  env.objects.set('_private/ai-credentials/provider', JSON.stringify({ ...record, encapsulation: second.encapsulation }))
  await assert.rejects(readAiCredential(env, 'provider', target), error => error.status === 503)
  env.objects.set('_private/ai-credentials/provider', first)
  env.objects.set('_private/ai-credentials/other', first)
  await assert.rejects(readAiCredential(env, 'other', target), error => error.status === 503)
  await assert.rejects(readAiCredential({ ...env, AI_CREDENTIAL_MLKEM_SEED: undefined }, 'provider', target), error => error.status === 503)
  await assert.rejects(readAiCredential({ ...env, AI_CREDENTIAL_MLKEM_SEED: randomHex(64) }, 'provider', target), error => error.status === 503)
  for (const changed of [{ ...target, kind: 'custom' }, { ...target, base_url: 'https://provider.invalid/v2' }]) {
    assert.equal(await readAiCredential(env, 'provider', changed), undefined)
    env.objects.set('_private/ai-credentials/provider', JSON.stringify({ ...JSON.parse(first), ...changed }))
    await assert.rejects(readAiCredential(env, 'provider', changed), error => error.status === 503)
    env.objects.set('_private/ai-credentials/provider', first)
  }
  const empty = vaultEnvironment(); delete empty.AI_CREDENTIAL_MLKEM_SEED
  await assert.rejects(saveAiCredential(empty, 'provider', target, key), error => error.status === 503)
  assert.equal(empty.objects.size, 0)
  for (const invalid of ['', ' ', 'x'.repeat(4097), 'a\nb', 'a\u0000b']) await assert.rejects(saveAiCredential(env, 'provider', target, invalid), error => error.status === 400)
})
async function legacyCredential(env, id, target, key) {
  const encoder = new TextEncoder()
  const raw = Uint8Array.from(env.AI_CREDENTIAL_ENCRYPTION_KEY.match(/../g), pair => parseInt(pair, 16))
  const master = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const additionalData = encoder.encode(JSON.stringify([2, id, target.kind, target.base_url]))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, master, encoder.encode(key))
  return JSON.stringify({ version: 2, ...target, iv: Buffer.from(iv).toString('base64'), ciphertext: Buffer.from(ciphertext).toString('base64') })
}
test('authenticated V2 credentials keep working on the web until upgraded without re-entry', async () => {
  const env = vaultEnvironment(), target = canonicalAiTarget('deepseek', 'https://provider.invalid/v1'), key = crypto.randomUUID()
  const path = '_private/ai-credentials/provider'
  const before = await legacyCredential(env, 'provider', target, key)
  env.objects.set(path, before)
  assert.equal(await readAiCredential(env, 'provider', target), key)
  assert.equal(await readAiCredential(env, 'provider', target, true), undefined)
  assert.deepEqual(await readAiCredentialStatus(env, 'provider', target), { has_key: true, post_quantum: false })
  assert.equal(env.objects.get(path), before, 'reads never mutate the old envelope')
  assert.equal(await upgradeAiCredential(env, 'provider', target), true)
  assert.equal(JSON.parse(env.objects.get(path)).version, 3)
  assert.doesNotMatch(env.objects.get(path), new RegExp(key))
  assert.equal(await readAiCredential({ ...env, AI_CREDENTIAL_ENCRYPTION_KEY: undefined }, 'provider', target, true), key)
  assert.equal(await upgradeAiCredential(env, 'provider', target), false)
})
test('concurrent credential clearing wins over migration of the old value', async () => {
  const env = vaultEnvironment(), target = canonicalAiTarget('deepseek', 'https://provider.invalid/v1')
  const path = '_private/ai-credentials/provider'
  env.objects.set(path, await legacyCredential(env, 'provider', target, crypto.randomUUID()))
  const put = env.FILES.put
  env.FILES.put = async (name, value, options) => {
    if (options?.onlyIf) await deleteAiCredential(env, 'provider')
    return put(name, value, options)
  }
  await assert.rejects(upgradeAiCredential(env, 'provider', target), error => error.status === 409)
  assert.deepEqual(JSON.parse(env.objects.get(path)), { version: 3, disabled: true })
  assert.deepEqual(await readAiCredentialStatus(env, 'provider', target), { has_key: false, post_quantum: false })
})
test('legacy keys need re-entry and synchronized target edits prevent upstream requests', async t => {
  const env = vaultEnvironment(), legacy = crypto.randomUUID(), replacement = crypto.randomUUID()
  const store = setup()
  const target = canonicalAiTarget('deepseek', 'https://provider.invalid/v1')
  env.AI_PROVIDER_KEYS = JSON.stringify({ provider: legacy })
  assert.equal(await readAiCredential(env, 'provider', target), undefined)
  env.objects.set('_private/ai-credentials/provider', JSON.stringify({ version: 1, iv: 'legacy-iv', ciphertext: 'legacy-ciphertext' }))
  assert.equal(await readAiCredential(env, 'provider', target), undefined)
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://provider.invalid/v1/chat/completions')
    assert.equal(options.headers.Authorization, `Bearer ${replacement}`)
    return compatible(draft)
  })
  assert.equal((await handleAi(request(), env, store)).status, 503)
  await saveAiCredential(env, 'provider', target, replacement)
  store.add('provider', 'provider', { ...target, base_url: 'https://different.invalid/v1', model: 'deepseek-flash' })
  assert.equal((await handleAi(request(), env, store)).status, 503)
  store.add('provider', 'provider', { ...target, kind: 'custom', model: 'deepseek-flash' })
  assert.equal((await handleAi(request(), env, store)).status, 503)
  assert.equal(fetchMock.mock.callCount(), 0)
  store.add('provider', 'provider', { ...target, name: 'Renamed', model: 'deepseek-v4-flash' })
  const before = JSON.stringify(store.snapshot())
  const response = await handleAi(request(), env, store)
  assert.equal(response.status, 200); assert.equal(JSON.stringify(store.snapshot()), before)
  assert.ok(!JSON.stringify(store.snapshot()).includes(replacement)); assert.ok(!(await response.text()).includes(replacement))
  await deleteAiCredential(env, 'provider')
  assert.equal((await handleAi(request(), env, store)).status, 503)
})


test('upstream redirects are rejected without leaking credentials or following Location', async t => {
 let calls=0
 t.mock.method(globalThis, 'fetch', async (_url,options) => {calls++;assert.equal(options.redirect,'manual');return new Response(null,{status:307,headers:{Location:'https://redirect.invalid/private'}})})
 const response=await handleAiWithKey(request(),undefined,setup());assert.equal(response.status,502);assert.equal(calls,1);assert.doesNotMatch(await response.text(),new RegExp(`redirect\\.invalid|${testKey}`))
})

const routedRequest = (provider_ids, file_ids = [], signal) => new Request('https://app.invalid/api/ai/analyze', {
  method: 'POST',
  signal,
  body: JSON.stringify({ text: 'synthetic assignment', provider_ids, file_ids }),
})

async function twoProviderRoute(kind = 'deepseek', model = 'deepseek-flash', files) {
  const store = setup(kind, model)
    .add('ai_setting', 'assignment_fallback_provider_ids', { value: JSON.stringify(['backup']) })
    .add('provider', 'backup', { kind, model, base_url: 'https://backup.invalid/v1' })
    .add('provider', 'unapproved', { kind, model, base_url: 'https://unapproved.invalid/v1' })
  const env = vaultEnvironment(files)
  const backupKey = crypto.randomUUID()
  await saveAiCredential(env, 'provider', canonicalAiTarget(kind, 'https://provider.invalid/v1'), testKey)
  await saveAiCredential(env, 'backup', canonicalAiTarget(kind, 'https://backup.invalid/v1'), backupKey)
  return { store, env, backupKey }
}

test('routed cloud fails over from provider HTTP, network, and malformed response errors with separate bound keys', async t => {
  const { store, env, backupKey } = await twoProviderRoute()
  let failPrimary = () => new Response('PRIVATE', { status: 429 })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const host = new URL(url).hostname
    calls.push(host)
    assert.equal(options.headers.Authorization, `Bearer ${host === 'provider.invalid' ? testKey : backupKey}`)
    if (host === 'provider.invalid') return failPrimary()
    assert.equal(host, 'backup.invalid')
    return compatible(draft)
  })
  const failures = [
    failPrimary,
    () => { throw new Error('PRIVATE') },
    () => Response.json({ choices: [{ message: { content: '{' } }] }),
    () => compatible({ assignments: [{}] }),
  ]
  for (const failure of failures) {
    calls.length = 0
    failPrimary = failure
    const response = await handleAi(routedRequest(['provider', 'backup']), env, store)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).provider_id, 'backup')
    assert.deepEqual(calls, ['provider.invalid', 'backup.invalid'])
  }
})

test('only ordered authorized route members may be called and legacy clients remain primary-only', async t => {
  const { store, env } = await twoProviderRoute()
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    const host = new URL(url).hostname
    calls.push(host)
    return host === 'provider.invalid' ? new Response(null, { status: 503 }) : compatible(draft)
  })
  assert.equal((await handleAi(request(), env, store)).status, 502)
  assert.deepEqual(calls.splice(0), ['provider.invalid'])
  for (const invalid of [[], ['backup', 'provider'], ['provider', 'unapproved'], ['provider', 'provider']]) {
    assert.equal((await handleAi(routedRequest(invalid), env, store)).status, 400)
    assert.deepEqual(calls, [])
  }
  const allowedSubset = await handleAi(routedRequest(['backup']), env, store)
  assert.equal((await allowedSubset.json()).provider_id, 'backup')
  assert.deepEqual(calls, ['backup.invalid'])
})

test('unavailable credentials and incompatible attachments skip the configured provider without sending data', async t => {
  const file = { size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
  const { store, env } = await twoProviderRoute('openrouter', 'vision', { 'content/f/v': file })
  store.add('file', 'f', { name: 'task.pdf', cloud_version: 'content/f/v', size: 3 })
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => { calls.push(new URL(url).hostname); return compatible(draft) })
  store.add('provider', 'provider', { kind: 'custom', model: 'text', base_url: 'https://provider.invalid/v1' })
  let response = await handleAi(routedRequest(['provider', 'backup'], ['f']), env, store)
  assert.equal((await response.json()).provider_id, 'backup')
  assert.deepEqual(calls.splice(0), ['backup.invalid'])
  store.add('provider', 'provider', { kind: 'openrouter', model: 'vision', base_url: 'https://provider.invalid/v1' })
  await deleteAiCredential(env, 'provider')
  response = await handleAi(routedRequest(['provider', 'backup'], ['f']), env, store)
  assert.equal((await response.json()).provider_id, 'backup')
  assert.deepEqual(calls.splice(0), ['backup.invalid'])
  store.add('file', 'f', { name: 'task.pdf', cloud_version: 'content/f/missing', size: 3 })
  response = await handleAi(routedRequest(['provider', 'backup'], ['f']), env, store)
  assert.equal(response.status, 400)
  assert.deepEqual(calls, [])
})

test('policy blocks, valid no-results and request abort stop fallback', async t => {
  const { store, env } = await twoProviderRoute()
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ finish_reason: 'content_filter' }] }))
  assert.equal((await handleAi(routedRequest(['provider', 'backup']), env, store)).status, 400)
  assert.equal(fetchMock.mock.callCount(), 1)
  fetchMock.mock.mockImplementation(async () => compatible({ assignments: [] }))
  assert.equal((await handleAi(routedRequest(['provider', 'backup']), env, store)).status, 400)
  assert.equal(fetchMock.mock.callCount(), 2)
  const controller = new AbortController()
  fetchMock.mock.mockImplementation(async (_url, { signal }) => {
    controller.abort()
    assert.equal(signal.aborted, true)
    return new Response(null, { status: 502 })
  })
  const response = await handleAi(routedRequest(['provider', 'backup'], [], controller.signal), env, store)
  assert.equal(response.status, 499)
  assert.equal(fetchMock.mock.callCount(), 3)
})

test('an upstream body that stalls is cancelled within its share and fallback can finish', async t => {
  const { store, env } = await twoProviderRoute()
  const realTimeout = globalThis.setTimeout
  const timings = []
  t.mock.method(globalThis, 'setTimeout', (callback, wait) => {
    timings.push(wait)
    return realTimeout(callback, timings.length === 2 ? 20 : wait)
  })
  let firstAborted = false
  t.mock.method(globalThis, 'fetch', async url => new URL(url).hostname === 'provider.invalid'
    ? new Response(new ReadableStream({ cancel() { firstAborted = true } }))
    : compatible(draft))
  const response = await handleAi(routedRequest(['provider', 'backup']), env, store)
  assert.equal((await response.json()).provider_id, 'backup')
  assert.equal(firstAborted, true)
  assert.equal(timings[0], 120000)
  assert(timings[1] > 0 && timings[1] <= 60000)
  assert(timings[2] > timings[1] && timings[2] <= 120000)
})

test('confirmed attachment bytes are read once and each failed provider cleans its own upload before fallback', async t => {
  let reads = 0
  const file = { size: 1, arrayBuffer: async () => { reads++; return new Uint8Array([1]).buffer } }
  const { store, env } = await twoProviderRoute('bailian', 'qwen-long', { 'content/f/v': file })
  store.add('file', 'f', { name: 'task.docx', cloud_version: 'content/f/v', size: 1 })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const host = new URL(url).hostname
    calls.push([host, options.method])
    if (options.method === 'DELETE') {
      assert.ok(url.endsWith(`/files/${host}`))
      assert.equal(options.signal.aborted, false)
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/files')) return Response.json({ id: host })
    assert.equal(JSON.parse(options.body).messages[1].content, `fileid://${host}`)
    return host === 'provider.invalid' ? new Response(null, { status: 503 }) : compatible(draft)
  })
  const response = await handleAi(routedRequest(['provider', 'backup'], ['f']), env, store)
  assert.equal((await response.json()).provider_id, 'backup')
  assert.equal(reads, 1)
  assert.deepEqual(calls, ['provider.invalid', 'backup.invalid'].flatMap(host => ['POST', 'POST', 'DELETE'].map(method => [host, method])))
})

test('exhausting the route reports sanitized reasons in configured order', async t => {
  const { store, env } = await twoProviderRoute()
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).hostname === 'provider.invalid') return new Response('PRIVATE_FIRST', { status: 429 })
    throw new Error('PRIVATE_SECOND')
  })
  const response = await handleAi(routedRequest(['provider', 'backup']), env, store)
  assert.equal(response.status, 502)
  const { error } = await response.json()
  assert.match(error, /第 1 项：服务商请求失败 \(429\)\D+第 2 项：云端识别请求失败/)
  assert.doesNotMatch(error, /PRIVATE|\.invalid/)
})
