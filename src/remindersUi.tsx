import { useEffect, useState } from 'react'
import { Bell } from 'lucide-react'
import { service } from './service'
import { errorText } from './ui'
import type { ReminderResult, ReminderSettings } from './reminders'

export function ReminderSettingsCard() {
  const [result, setResult] = useState<ReminderResult | null>(null)
  const [settings, setSettings] = useState<ReminderSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    if (!service.isDesktop) return
    let active = true
    void service.getAssignmentReminders().then(value => {
      if (!active) return
      setResult(value)
      setSettings(value.settings)
    }).catch(reason => { if (active) setError(errorText(reason)) })
    return () => { active = false }
  }, [reload])

  const save = async () => {
    if (!settings) return
    setBusy(true); setError(''); setSaved(false)
    try {
      const value = await service.saveAssignmentReminders(settings)
      setResult(value); setSettings(value.settings); setSaved(true)
    } catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  if (!service.isDesktop) return null
  const edited = settings && result && (
    settings.on_start !== result.settings.on_start ||
    settings.due_minutes !== result.settings.due_minutes ||
    settings.show_title !== result.settings.show_title
  )
  return <section className="settings-card" data-keep-macos-window={busy || edited ? '' : undefined}>
    <div className="settings-card-title"><div><h2>本机作业提醒</h2><p>在这台设备设置计划开始和交作业前的通知。</p></div><Bell size={20} aria-hidden="true" /></div>
    {settings && result ? <fieldset className="dialog-fields" disabled={busy || result.mode === 'unavailable'}>
      <div className="form-grid">
        <label className="checkbox-label"><input type="checkbox" checked={settings.on_start} onChange={event => {
          setSettings({ ...settings, on_start: event.target.checked }); setSaved(false)
        }} />到计划开始时间时提醒</label>
        <label className="form-field">截止前提醒<select aria-label="截止前提醒" value={settings.due_minutes ?? ''} onChange={event => {
          setSettings({ ...settings, due_minutes: event.target.value ? Number(event.target.value) : null }); setSaved(false)
        }}><option value="">关闭</option><option value="15">提前 15 分钟</option><option value="60">提前 1 小时</option><option value="1440">提前 1 天</option></select></label>
        <label className="checkbox-label span-2"><input type="checkbox" checked={settings.show_title} onChange={event => {
          setSettings({ ...settings, show_title: event.target.checked }); setSaved(false)
        }} />在通知里显示作业标题</label>
      </div>
      <button className="button button-quiet" type="button" onClick={() => void save()}>{busy ? '正在应用…' : '应用提醒设置'}</button>
    </fieldset> : error ? <button className="button button-quiet" onClick={() => { setError(''); setReload(value => value + 1) }}>重新读取设置</button> : <p role="status">正在读取提醒设置…</p>}
    {result?.mode === 'system' ? <p className="helper-text">已安排的 macOS 通知由系统送达。应用打开时会更新提醒。</p> : null}
    {result?.mode === 'while_running' ? <p className="helper-text">应用进程运行期间发送系统通知。</p> : null}
    {result?.mode === 'unavailable' ? <p className="helper-text">当前运行环境不支持系统提醒。macOS 请打开打包后的应用。</p> : null}
    {result?.permission === 'denied' ? <p className="helper-text">通知权限已关闭。请在系统设置中允许作业簿发送通知，再应用提醒设置。</p> : null}
    {error ? <div className="inline-error" role="alert">{error}</div> : null}
    {saved ? <p className="helper-text" role="status">设置已保存{result?.scheduled ? `，目前有 ${result.scheduled} 条待提醒` : ''}。</p> : null}
  </section>
}
