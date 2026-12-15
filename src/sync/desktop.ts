import { Channel, invoke } from '@tauri-apps/api/core'
import { save } from '@tauri-apps/plugin-dialog'
import type { PairResult, SyncDevice, SyncStatus } from './protocol'
import type { CloseReason, WatchConnection } from './watch'
export interface DesktopSyncStatus extends SyncStatus { baseline_counts?: Record<string, number>; service_config_path?: string }
export type DesktopSyncProgress = Pick<SyncStatus, 'enabled' | 'connected' | 'cursor'> & { pending: boolean }
let inFlight: Promise<DesktopSyncStatus> | undefined
let automaticInFlight: Promise<DesktopSyncProgress> | undefined
function synchronize() {
  inFlight ??= (async () => {
    // Explicit requests can continue even when a background round is cancelled.
    await automaticInFlight?.catch(() => {})
    return invoke<DesktopSyncStatus>('sync_now')
  })().finally(() => { inFlight = undefined })
  return inFlight
}
function synchronizeAutomatically() {
  if (inFlight) return inFlight.then(status => ({ ...status, pending: status.pending > 0 }))
  automaticInFlight ??= invoke<DesktopSyncProgress>('sync_now_automatic').finally(() => { automaticInFlight = undefined })
  return automaticInFlight
}
const watch: WatchConnection = (notify, closed) => {
  const id = crypto.randomUUID()
  let stopped = false
  const events = new Channel<{ type: 'notice'; cursor: number } | { type: 'closed'; reason: CloseReason }>()
  events.onmessage = event => {
    if (stopped) return
    if (event.type === 'notice') notify({ cursor: event.cursor })
    else closed(event.reason)
  }
  const started = invoke<void>('sync_watch_start', { id, events })
  void started.catch(() => { if (!stopped) closed('retry') })
  return () => {
    stopped = true
    void started.then(() => invoke<void>('sync_watch_stop', { id })).catch(() => {})
  }
}
export const desktopSync = {
  status: () => invoke<DesktopSyncStatus>('sync_status'),
  runtimeStatus: () => invoke<DesktopSyncProgress>('sync_runtime_status'),
  automatic: synchronizeAutomatically,
  openServiceConfiguration: () => invoke<void>('sync_open_service_config_directory'),
  start: (serverUrl: string, deviceName: string) => invoke<{ pair_id: string; code: string; expires_at: string }>('sync_pair_start', { serverUrl, deviceName }),
  poll: () => invoke<PairResult>('sync_pair_poll'),
  bootstrap: (serverUrl: string, deviceName: string, bootstrapSecret: string) => invoke<DesktopSyncStatus>('sync_bootstrap', { serverUrl, deviceName, bootstrapSecret }),
  async setEnabled(enabled: boolean) { const result = await invoke<DesktopSyncStatus>('sync_set_enabled', { enabled }); window.dispatchEvent(new Event('homeworkbook:sync-settings-changed')); return result },
  now: synchronize,
  watch,
  devices: () => invoke<{ devices: SyncDevice[] }>('sync_devices'),
  approve: (code: string) => invoke<void>('sync_approve_pair', { code }),
  revoke: (deviceId: string) => invoke<void>('sync_revoke_device', { deviceId }),
  disconnect: () => invoke<DesktopSyncStatus>('sync_disconnect'),
  async upload(fileId: string, expectedPath: string) {
    await synchronize()
    const preview = await invoke<{ path: string; size: number; fingerprint: string }>('sync_prepare_upload', { fileId, expectedPath })
    if (!window.confirm('上传以下文件的完整内容到个人云端？\n' + preview.path + '\n' + preview.size + ' 字节\n仅本次上传，后续修改不会自动上传。')) {
      throw new Error('已取消上传')
    }
    await invoke('sync_upload_file', { fileId, expectedPath, fingerprint: preview.fingerprint, confirmed: true })
  },
  async download(fileId: string, name: string) { const path = await save({ defaultPath: name }); if (!path) throw new Error('已取消下载'); if (!window.confirm('下载云端附件，并将此设备的附件定位到所选位置？不会覆盖已有文件。')) throw new Error('已取消下载'); await invoke('sync_download_file', { fileId, path, confirmed: true }) },
  async removeContent(fileId: string) { await invoke('sync_remove_cloud_file', { fileId }); const status=await desktopSync.status(); if(status.enabled) await synchronize() },
}
