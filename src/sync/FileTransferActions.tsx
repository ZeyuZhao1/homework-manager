import { useState } from 'react'
import { isDriveReference } from '../filePresentation'
import { DriveFileActions } from '../drive/DriveControls'
import { service } from '../service'
import type { FileAsset } from '../types'
import { desktopSync } from './desktop'
import { webSync } from './web'

export function FileTransferActions({ file }: { file: FileAsset }) {
  const drive = isDriveReference(file)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const run = async (work: () => Promise<unknown>) => { setBusy(true); setMessage(''); try { await work(); window.dispatchEvent(new Event('homeworkbook:sync-refreshed')); setMessage('操作完成') } catch (e) { setMessage(e instanceof Error ? e.message : typeof e === 'string' ? e : '操作失败') } finally { setBusy(false) } }
  if (drive) return <DriveFileActions file={file} />
  if (!service.isDesktop && !service.isCloud) return null
  const name = file.name || file.path.split(/[\\/]/).at(-1) || 'attachment'
  return <div className="file-transfer-actions"><small>{file.cloud_available ? '云端内容可用' : '仅附件元数据'}</small><button className="button button-quiet" disabled={busy || (service.isDesktop && file.missing)} onClick={() => void run(() => service.isDesktop ? desktopSync.upload(file.id, file.path) : webSync.uploadFile(file.id))}>{busy ? '处理中…' : '手动上传内容'}</button>{service.isDesktop && file.cloud_available ? <button className="button button-quiet" disabled={busy} onClick={() => void run(() => desktopSync.download(file.id, name))}>下载到所选位置</button> : null}{file.cloud_available ? <button className="button button-quiet" disabled={busy} onClick={() => { if (window.confirm('移除云端附件内容？文件元数据和本地文件都会保留。')) void run(() => service.isDesktop ? desktopSync.removeContent(file.id) : webSync.request(`/files/${encodeURIComponent(file.id)}/content`, undefined, 'DELETE')) }}>移除云端内容</button> : null}{message ? <small role="status">{message}</small> : null}</div>
}
