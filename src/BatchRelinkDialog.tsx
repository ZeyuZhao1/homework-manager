import { useRef, useState } from 'react'
import { FolderSearch } from 'lucide-react'
import { service } from './service'
import { InlineError, Modal, errorText } from './ui'
import './batchRelink.css'

interface BatchRelinkCandidate {
  path: string
  relative: string
  reason: string
  signature: string
}

interface BatchRelinkRow {
  file_id: string
  old_path: string
  old_resolved_path: string | null
  name: string
  affected: string[]
  candidates: BatchRelinkCandidate[]
  more_candidates: boolean
}

export interface BatchRelinkPreview {
  directory: string
  rows: BatchRelinkRow[]
  incomplete: boolean
}

export interface BatchRelinkSelection {
  file_id: string
  old_path: string
  old_resolved_path: string | null
  path: string
  signature: string
}

export function BatchRelinkDialog({ fileIds, onClose, onApplied }: {
  fileIds: string[]
  onClose: () => void
  onApplied: (count: number) => Promise<void>
}) {
  const requestInFlight = useRef(false)
  const [busy, setBusy] = useState<'scan' | 'save' | null>(null)
  const [preview, setPreview] = useState<BatchRelinkPreview | null>(null)
  const [selections, setSelections] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [applied, setApplied] = useState<number | null>(null)

  const entries: BatchRelinkSelection[] = preview?.rows.flatMap(row => {
    const selected = row.candidates.find(candidate => candidate.path === selections[row.file_id])
    return selected ? [{ file_id: row.file_id, old_path: row.old_path, old_resolved_path: row.old_resolved_path, path: selected.path, signature: selected.signature }] : []
  }) ?? []
  const duplicate = new Set(entries.map(entry => entry.path)).size !== entries.length
  const close = () => { if (!requestInFlight.current) onClose() }

  const scan = async (rescan = false) => {
    if (requestInFlight.current || applied !== null) return
    requestInFlight.current = true
    setBusy('scan')
    setError('')
    try {
      const directory = rescan && preview ? preview.directory : await service.pickDirectory()
      if (!directory) return
      setPreview(null)
      setSelections({})
      setPreview(await service.previewBatchRelink(directory, fileIds))
    } catch (error) {
      setError(errorText(error))
    } finally {
      requestInFlight.current = false
      setBusy(null)
    }
  }

  const commit = async () => {
    if (requestInFlight.current || !preview || (applied === null && (!entries.length || duplicate))) return
    requestInFlight.current = true
    setBusy('save')
    setError('')
    try {
      const count = applied ?? await service.applyBatchRelink(preview.directory, entries)
      setApplied(count)
      try {
        await onApplied(count)
      } catch (error) {
        setError(`已修复 ${count} 个附件，刷新列表失败。 ${errorText(error)}`)
      }
    } catch (error) {
      setError(errorText(error))
    } finally {
      requestInFlight.current = false
      setBusy(null)
    }
  }

  const readyRows = preview?.rows.filter(row => row.candidates.length).length ?? 0
  return <Modal title="批量修复失效附件" onClose={close} wide closeDisabled={!!busy} className="batch-relink-dialog" footer={<>
    {error ? <div role="alert" className="batch-relink-footer-notice"><InlineError>{error}</InlineError></div> : null}
    <button type="button" className="button button-quiet" onClick={close} disabled={!!busy}>{applied === null ? '取消' : '关闭'}</button>
    <button type="button" className="button button-primary" disabled={!!busy || (applied === null && (!entries.length || duplicate))} onClick={() => void commit()}>
      {busy === 'save' ? '正在更新…' : applied !== null ? '刷新文件列表' : entries.length ? `确认修复 ${entries.length} 项` : '确认修复'}
    </button>
  </>}>
    <div className="batch-relink-content" aria-busy={!!busy}>
      {applied !== null ? <p role="status">已修复 {applied} 个附件。</p> : <>
        <p>选择要扫描的本机目录。每项候选由你确认，作业簿只更新关联并保存历史。</p>
        <div className="batch-relink-scanner">
          <button type="button" data-initial-focus className="button button-quiet" onClick={() => void scan()} disabled={!!busy}>
            <FolderSearch size={16} aria-hidden="true" />{preview ? '更换扫描目录' : '选择扫描目录'}
          </button>
          {preview ? <button type="button" className="button button-quiet" onClick={() => void scan(true)} disabled={!!busy}>重新扫描</button> : null}
          {busy === 'scan' ? <span role="status">正在选择或扫描目录…</span> : null}
        </div>
        {preview ? <>
          <p className="batch-relink-root" title={preview.directory}>{preview.directory}</p>
          <p role="status">{preview.rows.length ? `${preview.rows.length} 个失效附件，${readyRows} 个找到候选` : '没有仍失效的本机附件。'}</p>
          {preview.incomplete ? <p className="batch-relink-warning">部分目录无法读取或扫描已达到上限。可选择更具体的目录重新扫描。</p> : null}
          {duplicate ? <div role="alert"><InlineError>同一个候选文件只能分配给一个附件，请调整选择。</InlineError></div> : null}
          <ul className="batch-relink-rows">{preview.rows.map(row => <li key={row.file_id}>
            <strong>{row.name}</strong>
            <small className="batch-relink-original" title={row.old_resolved_path ?? row.old_path}>{row.old_resolved_path ?? row.old_path}</small>
            {!!row.affected.length && <p className="batch-relink-affected">影响范围：{row.affected.join('、')}</p>}
            {row.candidates.length ? <>
              <label className="form-field">替代文件
                <select
                  aria-label={`为 ${row.name} 选择替代文件`}
                  value={selections[row.file_id] ?? ''}
                  onChange={event => setSelections(current => ({ ...current, [row.file_id]: event.target.value }))}
                  disabled={!!busy}
                >
                  <option value="">暂不修复</option>
                  {row.candidates.map(candidate => <option key={candidate.path} value={candidate.path}>{candidate.relative} · {candidate.reason}</option>)}
                </select>
              </label>
              {row.candidates.length > 1 ? <small className="batch-relink-warning">
                {row.more_candidates ? '候选过多，仅显示前 12 项。可选择更具体的目录重新扫描。' : '有多个候选，请核对目录和文件名。'}
              </small> : null}
            </> : <small>所选目录未找到同名文件</small>}
          </li>)}</ul>
        </> : null}
      </>}
    </div>
  </Modal>
}
