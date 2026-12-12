import test from 'node:test'
import assert from 'node:assert/strict'
import { desktopSync } from '../src/sync/desktop.ts'

test('desktop upload synchronizes before preview and confirms the exact path and byte count each time', async t => {
  const previous = globalThis.window
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous })
  const calls = []
  const input = { fileId: 'file', expectedPath: '/course/notes.pdf' }
  let approved = false
  let changed = false
  globalThis.window = {
    __TAURI_INTERNALS__: {
      async invoke(command, args) {
        calls.push(command)
        if (command === 'sync_now') return {}
        if (command === 'sync_prepare_upload') {
          assert.deepEqual(args, input)
          if (changed) throw new Error('附件位置已改变')
          return { path: input.expectedPath, size: 1234, fingerprint: 'preview-1' }
        }
        assert.equal(command, 'sync_upload_file')
        assert.deepEqual(args, { ...input, fingerprint: 'preview-1', confirmed: true })
      },
    },
    confirm(message) {
      calls.push('confirm')
      assert.ok(message.includes(input.expectedPath))
      assert.ok(message.includes('1234 字节'))
      return approved
    },
  }
  const upload = () => desktopSync.upload(input.fileId, input.expectedPath)
  await assert.rejects(upload(), /取消/)
  assert.deepEqual(calls.splice(0), ['sync_now', 'sync_prepare_upload', 'confirm'])
  approved = true
  await upload()
  assert.deepEqual(calls.splice(0), ['sync_now', 'sync_prepare_upload', 'confirm', 'sync_upload_file'])
  changed = true
  await assert.rejects(upload(), /位置已改变/)
  assert.deepEqual(calls, ['sync_now', 'sync_prepare_upload'])
})
