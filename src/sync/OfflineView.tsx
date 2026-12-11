import { useEffect, useState } from 'react'
import { BookOpen, WifiOff } from 'lucide-react'
import { statusLabels } from '../types'
import { deadlineLabel } from '../deadline'
import {
  canEnableOffline, clearOfflineSnapshot, enableOfflineSnapshot, offlineCacheChanged, offlineStorageKey, readOfflineSnapshot,
} from './offline'
import type { OfflineSnapshot } from './offline'
import './offlineView.css'

const refreshTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false })

export function OfflineSettings() {
  const [snapshot, setSnapshot] = useState(readOfflineSnapshot)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const enabled = snapshot !== null
  useEffect(() => {
    const update = () => setSnapshot(readOfflineSnapshot())
    const onStorage = (event: StorageEvent) => { if (!event.key || event.key === offlineStorageKey) update() }
    window.addEventListener(offlineCacheChanged, update)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(offlineCacheChanged, update)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const toggle = async () => {
    setError('')
    if (enabled) {
      clearOfflineSnapshot(false)
      return
    }
    setBusy(true)
    try { await enableOfflineSnapshot() }
    catch (reason) { setError(reason instanceof Error ? reason.message : '无法准备离线页面，请重试') }
    finally { setBusy(false) }
  }

  return <section className="settings-card offline-settings" aria-labelledby="offline-settings-title">
    <div className="settings-card-title offline-settings-heading">
      <div>
        <h2 id="offline-settings-title">离线查看</h2>
        <p>在此设备保存待办和日期，断网时可以查看。关闭后清除副本。</p>
      </div>
      <button type="button" className="button button-quiet" role="switch" aria-checked={enabled}
        aria-label="离线查看" disabled={busy || !canEnableOffline()} onClick={() => void toggle()}>
        {busy ? '正在准备…' : enabled ? '已开启' : '开启'}
      </button>
    </div>
    {error ? <p className="inline-error" role="alert">{error}</p> : null}
    {snapshot ? <p className="helper-text" role="status">已保存 {snapshot.tasks.length} 项 · {refreshTime.format(new Date(snapshot.savedAt))}</p> : null}
    {!canEnableOffline() ? <p className="helper-text">请在支持离线网页的浏览器中通过 HTTPS 打开。</p> : null}
  </section>
}

export function OfflineView({ snapshot, reconnecting, onRetry, onClear }: {
  snapshot: OfflineSnapshot
  reconnecting: boolean
  onRetry: () => void
  onClear: () => void
}) {
  const [now] = useState(Date.now)
  return <main className="offline-workspace">
    <header className="offline-header">
      <div className="offline-brand"><BookOpen size={19} aria-hidden="true" />作业簿</div>
      <div className="offline-title">
        <h1>离线待办</h1>
        <button type="button" className="button button-quiet" disabled={reconnecting} onClick={onRetry}>
          {reconnecting ? '正在连接…' : '重新连接'}
        </button>
      </div>
      <p className="offline-timestamp" role="status"><WifiOff size={15} aria-hidden="true" />只读 · <time dateTime={snapshot.savedAt}>更新于 {refreshTime.format(new Date(snapshot.savedAt))}</time></p>
    </header>
    {snapshot.tasks.length ? <ul className="offline-tasks">
      {snapshot.tasks.map(task => {
        const due = task.deadline ? deadlineLabel(task.deadline, now, task.zone) : ''
        const start = task.plannedStart ? deadlineLabel(task.plannedStart, now) : ''
        return <li className="offline-task" key={task.id}>
          <div className="offline-task-name"><strong>{task.title}</strong><span>{task.course}</span></div>
          <div className="offline-task-meta">
            <span className={`status status-${task.status}`}>{statusLabels[task.status]}</span>
            {due ? <span>截止 {due}</span> : null}
            {start ? <span>计划 {start}</span> : null}
          </div>
        </li>
      })}
    </ul> : <p className="offline-empty">上次同步时没有待办。</p>}
    {snapshot.total > snapshot.tasks.length ? <p className="offline-empty">已显示最近截止的 {snapshot.tasks.length} / {snapshot.total} 项待办。</p> : null}
    <footer className="offline-footer">
      <button type="button" className="text-link" onClick={onClear}>清除本机离线副本</button>
    </footer>
  </main>
}
