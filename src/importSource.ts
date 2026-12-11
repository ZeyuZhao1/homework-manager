import { service } from './service'
import type { RemoteSnapshot } from './importSync'

export const importCheckIntervalMs = 5 * 60_000
const pending = new Map<string, Promise<RemoteSnapshot>>()
const recent = new Map<string, { source: RemoteSnapshot; checked: number }>()

export async function readImportSource(id: string, force = false): Promise<RemoteSnapshot> {
  const running = pending.get(id)
  if (running) return running
  const cached = recent.get(id)
  if (!force && cached && Date.now() - cached.checked < importCheckIntervalMs) return cached.source
  const request = service.invokeModule<RemoteSnapshot>(id, 'assignment.sync.snapshot', {})
  pending.set(id, request)
  try {
    const source = await request
    recent.set(id, { source, checked: Date.now() })
    return source
  } finally {
    pending.delete(id)
  }
}
