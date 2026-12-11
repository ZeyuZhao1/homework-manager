import { Activity, useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import type { PairRequest, PairResult } from './protocol'
import { SessionRequired, webSync } from './web'
import { IdentityProviders } from './IdentityProviders'
import { StartupScreen } from '../StartupScreen'
import { authFeedback } from './authFeedback'
import { OfflineView } from './OfflineView'
import { clearOfflineSnapshot, offlineStorageKey, readOfflineSnapshot } from './offline'
import type { OfflineSnapshot } from './offline'

function connectionError(error: unknown) {
  if (error instanceof TypeError) return '无法连接个人云端，请检查网络后重试'
  return error instanceof Error ? error.message : '无法连接个人云端'
}

export function SyncGate({ children }: { children: ReactNode }) {
  const [feedback, setFeedback] = useState(() => isTauri() ? null : authFeedback(window.location.search))
  const [ready, setReady] = useState(isTauri())
  const [authorization, setAuthorization] = useState(false)
  const [error, setError] = useState('')
  const [name, setName] = useState('我的浏览器')
  const [secret, setSecret] = useState('')
  const [bootstrap, setBootstrap] = useState(false)
  const [pair, setPair] = useState<PairRequest | null>(null)
  const [busy, setBusy] = useState(false)
  const [cached, setCached] = useState<OfflineSnapshot | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const offline = useRef(false)
  const verified = useRef(false)
  const attempt = useRef(0)

  const showOffline = useCallback(() => {
    if (import.meta.env.DEV) return false
    const snapshot = readOfflineSnapshot()
    if (!snapshot) return false
    offline.current = true
    setCached(snapshot)
    return true
  }, [])
  const expire = useCallback(() => {
    attempt.current++
    verified.current = false
    offline.current = false
    clearOfflineSnapshot()
    setCached(null)
    setReconnecting(false)
    setAuthorization(true)
    setReady(false)
  }, [])
  const initialize = useCallback(async (manual = false) => {
    if (!manual && !navigator.onLine && showOffline()) return
    const current = ++attempt.current
    setReconnecting(true)
    setError('')
    try {
      if (verified.current) await webSync.refresh()
      else await webSync.initialize()
      if (current !== attempt.current) return
      verified.current = true
      offline.current = false
      setCached(null)
      setReady(true)
      setAuthorization(false)
    } catch (reason) {
      if (current !== attempt.current) return
      if (reason instanceof SessionRequired) expire()
      else if (!(reason instanceof TypeError && showOffline())) setError(connectionError(reason))
    } finally {
      if (current === attempt.current) setReconnecting(false)
    }
  }, [expire, showOffline])

  useEffect(() => {
    if (isTauri()) return
    const address = new URL(window.location.href)
    if (['auth', 'auth_error', 'recovery'].some(key => address.searchParams.has(key))) {
      for (const key of ['auth', 'auth_error', 'recovery', 'provider']) address.searchParams.delete(key)
      window.history.replaceState(window.history.state, '', address.href)
    }
    void Promise.resolve().then(() => initialize())
    const disconnected = () => {
      if (showOffline()) {
        attempt.current++
        setReconnecting(false)
      }
    }
    const connected = () => { if (offline.current) void initialize() }
    const storageChanged = (event: StorageEvent) => {
      if ((!event.key || event.key === offlineStorageKey) && offline.current && !readOfflineSnapshot()) {
        offline.current = false
        setCached(null)
        setReady(false)
        setError('此设备的离线副本已清除')
      }
    }
    window.addEventListener('homeworkbook:session-required', expire)
    window.addEventListener('offline', disconnected)
    window.addEventListener('online', connected)
    window.addEventListener('storage', storageChanged)
    return () => {
      window.removeEventListener('homeworkbook:session-required', expire)
      window.removeEventListener('offline', disconnected)
      window.removeEventListener('online', connected)
      window.removeEventListener('storage', storageChanged)
    }
  }, [expire, initialize, showOffline])
  useEffect(() => {
    if (!pair) return
    let alive = true
    const timer = window.setInterval(() => { void webSync.request<PairResult>('/pair/poll', { pair_id: pair.pair_id, poll_secret: pair.poll_secret }).then(result => {
      if (!alive) return
      if (result.state === 'approved') { setPair(null); void initialize() }
      if (result.state === 'expired') { setPair(null); setError('配对已过期，请重新申请') }
    }).catch(e => { if (alive) { setError(connectionError(e)); setPair(null) } }) }, 3000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [pair, initialize])
  const connect = async () => {
    setBusy(true); setError('')
    try {
      if (bootstrap) { await webSync.request('/bootstrap', { bootstrap_secret: secret, device_name: name, client_type: 'web' }); setSecret(''); await initialize() }
      else setPair(await webSync.request<PairRequest>('/pair/start', { device_name: name, client_type: 'web' }))
    } catch (e) { setError(connectionError(e)) } finally { setBusy(false) }
  }
  const notice = feedback ? <div className={`sync-auth-notice ${feedback.failed ? 'is-error' : ''}`} role={feedback.failed ? 'alert' : 'status'}><span>{feedback.message}</span><button type="button" aria-label="关闭提示" onClick={() => setFeedback(null)}>×</button></div> : null
  const offlineView = cached && !authorization ? <OfflineView snapshot={cached} reconnecting={reconnecting}
    onRetry={() => void initialize(true)} onClear={() => {
      clearOfflineSnapshot()
      offline.current = false
      setCached(null)
      setReady(false)
      setError('此设备的离线副本已清除')
    }} /> : null
  if (ready && !authorization) return <>{notice}{offlineView}<Activity mode={offlineView ? 'hidden' : 'visible'}>{children}</Activity></>
  if (offlineView) return offlineView
  if (!authorization) return <>{notice}<StartupScreen error={error} onRetry={() => void initialize(true)} /></>
  return <main className="sync-gate"><section className="settings-card sync-gate-card">
    <header className="sync-gate-heading"><span className="sync-gate-mark" aria-hidden="true">簿</span><div><h1>作业簿</h1><p>连接你的个人学习空间</p></div></header>
    {notice}
    {authorization ? <>
      <div className="sync-connect-form"><label className="form-field">设备名称<input value={name} onChange={e => setName(e.target.value)} autoComplete="off" /></label><label className="checkbox-label"><input type="checkbox" checked={bootstrap} onChange={e => setBootstrap(e.target.checked)} />首次建立个人云端</label>
        {bootstrap ? <label className="form-field">一次性初始化密钥<input type="password" value={secret} onChange={e => setSecret(e.target.value)} autoComplete="off" /></label> : null}
        {pair ? <div className="sync-pair-panel" role="status"><span>在已授权设备的同步设置中输入</span><strong className="pair-code">{pair.code}</strong><span>等待授权 · {new Date(pair.expires_at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} 到期</span></div> : <button className="button button-primary" disabled={busy || !name.trim() || (bootstrap && !secret)} onClick={() => void connect()}>{busy ? '连接中…' : bootstrap ? '初始化并授权' : '申请设备配对'}</button>}
      </div>
      <div className="sync-section"><h2>账号登录</h2><p className="helper-text">使用已绑定的账号登录。</p><IdentityProviders mode="login" /></div>
    </> : <div className="sync-connect-form"><p className="helper-text" role="status">{error ? '连接暂时不可用，请重试。' : '正在连接个人服务…'}</p><button className="button button-quiet" onClick={() => void initialize()}>重新连接</button></div>}
    {error ? <p className="inline-error" role="alert">{error}</p> : null}
  </section></main>
}
