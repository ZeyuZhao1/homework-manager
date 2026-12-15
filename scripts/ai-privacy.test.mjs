import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
const temp = await mkdtemp(join(tmpdir(), 'homework-ai-privacy-'))
const source = name => readFile(new URL(`../modules/assignment-import/frontend/${name}.ts`, import.meta.url), 'utf8')
const compile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
const providersUrl = new URL('../modules/assignment-import/providers.ts', import.meta.url).href
await writeFile(join(temp, 'routing.mjs'), compile(await source('routing')))
await writeFile(join(temp, 'preview.mjs'), compile(await source('previewConfig')).replace("'../providers'", JSON.stringify(providersUrl)).replace("'./routing'", "'./routing.mjs'"))
await writeFile(join(temp, 'preflight.mjs'), compile(await source('preflight')))
const { safePreviewConfig, loadPreviewConfig, previewKey } = await import(pathToFileURL(join(temp, 'preview.mjs')))
const { sourceIssue, attachmentSummary, preflightRoute } = await import(pathToFileURL(join(temp, 'preflight.mjs')))
const { configuredProviderIds, assignmentRoutingFields } = await import(pathToFileURL(join(temp, 'routing.mjs')))
const manifest = JSON.parse(await readFile(new URL('../modules/assignment-import/module.json', import.meta.url), 'utf8'))
let serviceSource = compile(await source('service')).replace(/^import .*$/gm, '')
serviceSource = `import {loadPreviewConfig,previewKey,safePreviewConfig} from './preview.mjs';
import {sourceIssue} from './preflight.mjs';
import {assignmentRoutingFields,configuredProviderIds,fallbackProviderIds,fallbackSetting} from './routing.mjs';
import {isProviderKind} from ${JSON.stringify(providersUrl)};
const manifest=${JSON.stringify(manifest)};
export const runtime = { desktop: false, cloud: false, service: {}, webSync: {}, invoke: () => { throw Error('desktop only') } };
const isTauri = () => runtime.desktop;
const readDesktopAiMode = () => runtime.mode || 'local';
const service = new Proxy({}, { get: (_target, key) => runtime.service[key] });
const webSync = new Proxy({}, { get: (_target, key) => key === 'isCloud' ? runtime.cloud : runtime.webSync[key] });
const invoke = (...args) => runtime.invoke(...args);\n` + serviceSource
await writeFile(join(temp, 'service.mjs'), serviceSource)
const { assignmentImportService, runtime } = await import(pathToFileURL(join(temp, 'service.mjs')))
after(() => rm(temp, { recursive: true, force: true }))
const metadata = { id: 'provider', name: 'Test', kind: 'custom', base_url: 'https://provider.invalid/v1', model: 'model' }
function storage(initial = '') { let value = initial; return { getItem: () => value, setItem: (key, next) => { assert.equal(key, previewKey); value = next }, get value() { return value } } }
test('historical preview credentials are purged on load and never copied to persisted configuration', () => {
  const local = storage(JSON.stringify({ providers: [{ ...metadata, api_key: 'historical-test-placeholder', has_key: true, nested: { token: 'old-placeholder' } }], assignment_provider_id: 'provider', api_key: 'top-level-placeholder' }))
  const config = loadPreviewConfig(local)
  assert.equal(config.providers[0].has_key, false); assert.doesNotMatch(local.value, /historical-test-placeholder|old-placeholder|top-level-placeholder|api_key|nested/)
  assert.equal(config.assignment_provider_id, 'provider')
})
test('allowlist migration never accesses historical credential property values', () => {
  const provider = { ...metadata }
  Object.defineProperty(provider, 'api_key', { enumerable: true, get() { assert.fail('historical key must not be accessed') } })
  Object.defineProperty(provider, 'has_key', { enumerable: true, get() { assert.fail('historical credential status must not be trusted') } })
  assert.deepEqual(safePreviewConfig({ providers: [provider] }).providers, [{ ...metadata, has_key: false }])
})
test('preview saveProvider uses metadata only and never reads or persists an entered key', async t => {
  const local = storage(); const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage'); Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true }); t.after(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage })
  const payload = { ...metadata, has_key: true }
  Object.defineProperty(payload, 'api_key', { enumerable: true, get() { assert.fail('browser must not read API key') } })
  await assignmentImportService.saveProvider(payload)
  assert.deepEqual(JSON.parse(local.value).providers, [{ ...metadata, has_key: false }]); assert.doesNotMatch(local.value, /api_key/)
})
test('malformed historical preview state is replaced with safe defaults', () => {
  const local = storage('{broken'); assert.deepEqual(loadPreviewConfig(local).providers, []); assert.doesNotThrow(() => JSON.parse(local.value))
})
test('provider presets survive preview reload as metadata only', async () => {
  const { providerPresets } = await import(providersUrl)
  const providers = Object.entries(providerPresets).map(([kind, preset]) => ({ ...metadata, id: kind, kind, model: preset.model, base_url: preset.base_url }))
  const local = storage(JSON.stringify({ providers: [...providers, { ...metadata, kind: '__proto__' }] }))
  assert.deepEqual(loadPreviewConfig(local).providers, providers.map(provider => ({ ...provider, has_key: false })))
})
test('selected provider accepts only its supported attachment formats and bounded batches', () => {
  assert.equal(attachmentSummary(metadata), '仅支持文字')
  assert.match(sourceIssue('', ['C:\\examples\\lesson.PNG'], metadata), /无法识别图片/)
  const docModel = { ...metadata, kind: 'bailian', model: 'qwen-doc-turbo' }
  assert.match(attachmentSummary(docModel), /DOCX.*一次限 1 个/)
  assert.equal(sourceIssue('', ['/tmp/lesson.DOCX'], docModel), '')
  assert.match(sourceIssue('', ['/tmp/lesson.docx', '/tmp/lesson2.pdf'], docModel), /只支持 1 个/)
  assert.match(sourceIssue('', ['/tmp/lesson.gif'], { ...metadata, kind: 'siliconflow' }), /转换图片格式/)
  const mib = 1024 * 1024
  assert.match(sourceIssue('', ['selected:a/lesson.pdf', 'selected:b/lesson.pdf'], undefined, () => 11 * mib), /合计不能超过/)
  assert.match(sourceIssue('课'.repeat(700_000), []), /公告文字不能超过/)
})
test('cloud credential status and explicit writes are bound to the current request target', async t => {
  const original = { ...runtime }
  t.after(() => Object.assign(runtime, original))
  const calls = []
  let provider = { ...metadata, base_url: 'https://PROVIDER.invalid:443/v1/' }
  runtime.cloud = true
  runtime.webSync = {
    entities: kind => kind === 'provider' ? [provider] : [{ id: 'assignment_provider_id', value: provider.id }],
    request: async (...args) => {
      calls.push(args)
      return { credentials: { [provider.id]: { has_key: true, kind: 'custom', base_url: 'https://provider.invalid/v1' } } }
    },
    mutate: async input => calls.push(input),
    patch: (kind, id, input) => ({ kind, id, input }),
  }
  assert.equal((await assignmentImportService.config()).providers[0].has_key, true)
  provider = { ...provider, base_url: 'https://different.invalid/v1' }
  assert.equal((await assignmentImportService.config()).providers[0].has_key, false)
  await assignmentImportService.saveProvider({ ...provider, has_key: false, api_key: 'synthetic-placeholder' })
  assert.deepEqual(calls.at(-1), ['/ai/providers/provider/credential', { api_key: 'synthetic-placeholder', kind: 'custom', base_url: 'https://different.invalid/v1' }, 'PUT'])
  assert.equal('api_key' in calls.at(-2)[0].input, false)
})
test('an oversized cloud batch is blocked before attachment upload', async t => {
  const original = { ...runtime }
  t.after(() => Object.assign(runtime, original))
  runtime.cloud = true
  runtime.webSync = {
    aiFileSize: () => 21 * 1024 * 1024,
    prepareAiFiles: () => assert.fail('file must be rejected before upload'),
  }
  await assert.rejects(assignmentImportService.analyze('', ['selected:a/lesson.png'], manifest.id), /附件.*超过 20 MiB/)
})
test('canceling desktop AI sends the same request ID and discards a late result', async t => {
  const original = { ...runtime }
  t.after(() => Object.assign(runtime, original))
  const calls = []
  const pending = Promise.withResolvers()
  runtime.desktop = true
  runtime.invoke = async (...args) => { calls.push(args) }
  runtime.service = { invokeModule: async (...args) => { calls.push(args); return pending.promise } }
  const controller = new AbortController()
  const result = assignmentImportService.analyze('announcement', [], manifest.id, controller.signal)
  const requestId = calls[0][2].request_id
  assert.match(requestId, /^[0-9a-f-]{36}$/)
  controller.abort()
  assert.deepEqual(calls[1], ['cancel_assignment_analysis', { requestId }])
  pending.resolve({ assignments: [] })
  await assert.rejects(result, { name: 'AbortError' })
})

test('provider ordering keeps the legacy primary and accepts only configured explicit backups', () => {
  const config = safePreviewConfig({ assignment_provider_id: 'legacy', assignment_fallback_provider_ids: '["backup","backup",null,"backup2","backup3","backup4","extra"]' })
  assert.deepEqual(configuredProviderIds(config), ['legacy', 'backup', 'backup2', 'backup3', 'backup4'])
  assert.deepEqual(configuredProviderIds({ ...config, assignment_provider_id: '' }), [])
  assert.deepEqual(assignmentRoutingFields(['backup', 'legacy', 'backup']), { assignment_provider_id: 'backup', assignment_fallback_provider_ids: ['legacy'] })
})
test('preflight skips a missing credential and attachment mismatch without widening authorization', () => {
  const optional = { ...metadata, has_key: false, kind: 'gemini', id: 'no-key' }
  const textOnly = { ...metadata, has_key: true, id: 'text-only' }
  const supported = { ...metadata, has_key: true, kind: 'openrouter', id: 'backup' }
  const last = { ...supported, id: 'last' }
  const providers = [optional, textOnly, supported, last]
  const review = preflightRoute('announcement', ['selected:x/material.pdf'], providers)
  assert.equal(review.issue, '')
  assert.deepEqual(review.candidates.map(provider => provider.id), ['backup', 'last'])
  assert.match(review.skipped[0].reason, /API Key/)
  assert.match(review.skipped[1].reason, /PDF/)
  const invalid = preflightRoute('', ['selected:x/material.exe'], providers)
  assert.match(invalid.issue, /无法识别附件/)
  assert.deepEqual(invalid.candidates, [])
})
test('web routing sends the prior and backup settings atomically only to supporting personal cloud', async t => {
  const original = { ...runtime }
  t.after(() => Object.assign(runtime, original))
  let supported = false
  const writes = []
  runtime.cloud = true
  runtime.webSync = {
    request: async () => ({ capabilities: { ai_provider_fallback: supported } }),
    patch: (kind, id, input) => ({ kind, id, input }),
    mutate: async mutations => writes.push(mutations),
  }
  await assert.rejects(assignmentImportService.saveRouting('a', '', ['b']), /需要更新/)
  assert.deepEqual(writes, [])
  await assignmentImportService.saveRouting('a', '', [])
  assert.deepEqual(writes[0].map(row => row.id), ['assignment_provider_id', 'material_provider_id'])
  supported = true
  await assignmentImportService.saveRouting('b', '', ['a', 'c'])
  assert.deepEqual(writes[1], [
    { kind: 'ai_setting', id: 'assignment_provider_id', input: { value: 'b' } },
    { kind: 'ai_setting', id: 'material_provider_id', input: { value: '' } },
    { kind: 'ai_setting', id: 'assignment_fallback_provider_ids', input: { value: '["a","c"]' } },
  ])
})
test('web analysis verifies cloud capability before uploads and sends only the visible authorized list', async t => {
  const original = { ...runtime }
  t.after(() => Object.assign(runtime, original))
  let supported = false
  let prepared = false
  const requests = []
  runtime.cloud = true
  runtime.webSync = {
    aiFileSize: () => 0,
    request: async (path, input) => {
      if (path === '/health') return { capabilities: { ai_provider_fallback: supported } }
      requests.push({ path, input })
      return { assignments: [], provider_id: 'b' }
    },
    prepareAiFiles: async () => { prepared = true; return ['file-1'] },
  }
  await assert.rejects(assignmentImportService.analyze('announcement', ['/tmp/file.pdf'], manifest.id, undefined, ['b'], true), /暂不支持/)
  assert.equal(prepared, false)
  supported = true
  const result = await assignmentImportService.analyze('announcement', ['/tmp/file.pdf'], manifest.id, undefined, ['b'], true)
  assert.equal(prepared, true)
  assert.equal(result.provider_id, 'b')
  assert.equal(requests[0].path, '/ai/analyze')
  assert.deepEqual(requests[0].input.provider_ids, ['b'])
  assert.deepEqual(requests[0].input.file_ids, ['file-1'])
})

test('desktop AI reads personal cloud only after mode selection and forwards no API key', async t => {
  const original = { ...runtime }
  t.after(() => { delete runtime.mode; Object.assign(runtime, original) })
  const calls = []
  runtime.desktop = true
  runtime.invoke = async (command, input) => {
    calls.push([command, input])
    return command === 'analyze_assignment_in_cloud'
      ? { assignments: [], provider_id: metadata.id }
      : { providers: [{ ...metadata, has_key: true }], assignment_provider_id: metadata.id }
  }
  runtime.service = { invokeModule: () => assert.fail('cloud must not fall back to local credentials') }
  assert.equal((await assignmentImportService.config()).desktop_mode, 'local')
  assert.deepEqual(calls.map(([command]) => command), ['get_config'])
  runtime.mode = 'personal-cloud'
  assert.equal((await assignmentImportService.config()).desktop_mode, 'personal-cloud')
  assert.equal(calls.at(-1)[0], 'get_cloud_ai_config')
  await assert.rejects(assignmentImportService.analyze('notice', ['/tmp/test.pdf'], manifest.id, undefined, [metadata.id], false, { confirmUpload: false }), /确认/)
  assert.equal(calls.length, 2)
  const result = await assignmentImportService.analyze('notice', ['/tmp/test.pdf'], manifest.id, undefined, [metadata.id], false, { confirmUpload: true })
  assert.equal(result.provider_id, metadata.id)
  const [command, { payload }] = calls.at(-1)
  assert.equal(command, 'analyze_assignment_in_cloud')
  assert.deepEqual(payload.provider_ids, [metadata.id])
  assert.equal(payload.confirm_upload, true)
  assert.equal('api_key' in payload, false)
  assert.match(payload.request_id, /^[0-9a-f-]{36}$/)
  await assert.rejects(assignmentImportService.analyze('notice', [], 'external.module', undefined, [metadata.id], false, { confirmUpload: true }), /确认/)
  assert.equal(calls.length, 3)
})

test('returning to local mode rejects stale cloud dispatch and uses the local module', async t => {
  const original = { ...runtime }
  t.after(() => { delete runtime.mode; Object.assign(runtime, original) })
  runtime.desktop = true
  runtime.mode = 'personal-cloud'
  const calls = []
  runtime.invoke = async command => {
    calls.push(command)
    return { providers: [], assignment_provider_id: '' }
  }
  runtime.service = { invokeModule: async (id, action) => {
    assert.equal(id, manifest.id)
    calls.push(action)
    return { assignments: [] }
  } }
  await assignmentImportService.config()
  runtime.mode = 'local'
  await assert.rejects(assignmentImportService.analyze('notice', [], manifest.id, undefined,
    [metadata.id], false, { confirmUpload: false }), /调用方式已切换/)
  assert.equal((await assignmentImportService.config()).desktop_mode, 'local')
  await assignmentImportService.analyze('notice', [], manifest.id, undefined, [metadata.id])
  assert.deepEqual(calls, ['get_cloud_ai_config', 'get_config', 'assignment.extract'])
})

test('upgrading a cloud credential submits only the bound provider target', async t => {
  const original = { ...runtime }
  t.after(() => Object.assign(runtime, original))
  const calls = []
  runtime.cloud = true
  runtime.webSync = { request: async (...args) => calls.push(args) }
  await assignmentImportService.upgradeCloudKey('my-provider', 'custom', 'https://provider.invalid:443/v1/')
  assert.deepEqual(calls, [['/ai/providers/my-provider/credential/upgrade', {
    kind: 'custom', base_url: 'https://provider.invalid/v1',
  }, 'POST']])
})
