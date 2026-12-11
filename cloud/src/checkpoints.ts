import { boundedBytes, json } from './auth'
import { ApiError, type SqlEntityStore } from './store'

type CheckpointInput = {
  link_id: string | null
  page: string
  note: string
}

type Checkpoint = CheckpointInput & {
  saved_at: string
}

const idPattern = /^[\w.:@-]{1,200}$/
const encoder = new TextEncoder()

export function initializeCheckpoints(sql: SqlStorage): void {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS shared_checkpoints (
      assignment_id TEXT PRIMARY KEY,
      link_id TEXT,
      page TEXT NOT NULL,
      note TEXT NOT NULL,
      saved_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS remove_deleted_assignment_checkpoint
      AFTER UPDATE OF data ON entities
      WHEN NEW.type = 'assignment' AND NEW.data IS NULL
      BEGIN
        DELETE FROM shared_checkpoints WHERE assignment_id = NEW.id;
      END;
  `)
}

function validLink(store: SqlEntityStore, assignmentId: string, linkId: string | null): boolean {
  return linkId !== null && store.read('link', linkId)?.data?.assignment_id === assignmentId
}

async function readInput(request: Request): Promise<CheckpointInput> {
  // Even a maximum-length UTF-8 note fits when every character is JSON escaped.
  const bytes = await boundedBytes(request, 28 * 1024)
  let data
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
  } catch { throw new ApiError(400, 'Invalid checkpoint') }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).some(key => !['link_id', 'page', 'note'].includes(key)) ||
      typeof data.note !== 'string' || typeof data.page !== 'string' ||
      (data.link_id !== null && (typeof data.link_id !== 'string' || !idPattern.test(data.link_id)))) {
    throw new ApiError(400, 'Invalid checkpoint')
  }
  const note = data.note.trim()
  const page = data.page.trim()
  if (!note || encoder.encode(note).length > 4000 || encoder.encode(page).length > 80 ||
      (page && data.link_id === null)) throw new ApiError(400, 'Invalid checkpoint')
  return { note, page, link_id: data.link_id }
}

export async function routeCheckpoint(request: Request, store: SqlEntityStore, assignmentId: string): Promise<Response> {
  if (!idPattern.test(assignmentId)) throw new ApiError(400, 'Invalid assignment ID')
  const method = request.method
  if (!['GET', 'PUT', 'DELETE'].includes(method)) return json({ error: 'Method not allowed' }, 405, { Allow: 'GET, PUT, DELETE' })
  const input = method === 'PUT' ? await readInput(request) : null
  const assignment = store.read('assignment', assignmentId)?.data
  if (!assignment || assignment.trashed_at) throw new ApiError(404, 'Assignment not found')

  if (input) {
    if (input.link_id !== null && !validLink(store, assignmentId, input.link_id)) throw new ApiError(400, 'Checkpoint link not found')
    const savedAt = new Date().toISOString()
    store.sql.exec(
      `INSERT INTO shared_checkpoints (assignment_id,link_id,page,note,saved_at)
       VALUES (?,?,?,?,?)
       ON CONFLICT(assignment_id) DO UPDATE SET
         link_id=excluded.link_id,page=excluded.page,note=excluded.note,saved_at=excluded.saved_at`,
      assignmentId, input.link_id, input.page, input.note, savedAt,
    )
    return json({ checkpoint: { ...input, saved_at: savedAt } })
  }
  if (method === 'DELETE') {
    store.sql.exec('DELETE FROM shared_checkpoints WHERE assignment_id=?', assignmentId)
    return json({ checkpoint: null })
  }
  const row = store.sql.exec<Checkpoint>(
    'SELECT link_id,page,note,saved_at FROM shared_checkpoints WHERE assignment_id=?', assignmentId,
  ).toArray()[0]
  if (!row) return json({ checkpoint: null })
  // A missing or reassigned attachment leaves the user's next-step note usable.
  return json({ checkpoint: validLink(store, assignmentId, row.link_id) ? row : { ...row, link_id: null, page: '' } })
}
