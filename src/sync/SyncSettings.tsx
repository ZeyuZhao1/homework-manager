import { clearOfflineSnapshot } from './offline'
import { useEffect, useState } from 'react'
import { ChevronDown, Laptop, RefreshCw } from 'lucide-react'
import { service } from '../service'
import type { PairRequest, SyncDevice } from './protocol'
import { desktopSync } from './desktop'
import type { DesktopSyncStatus } from './desktop'
import { webSync } from './web'
import { IdentityProviders } from './IdentityProviders'
import { macosWorkspaceVisibility, workspaceIsVisible } from '../workspaceVisibility'

const entityLabels: Record<string, string> = {
  semester: '学期', course: '课程', assignment: '作业', file: '附件', link: '作业文件关联',
  common_file: '常用文件', module_file_link: '周期共享文件', setting: '外观与命名设置', module_state: '内置模块开关',
  provider: '服务商配置', ai_setting: 'AI 路由', recurring_series: '周期计划', recurring_occurrence: '周期节点',
  calendar: '教学周日历', history: '文件历史', import_course_map: '来源课程映射', import_link: '来源作业映射', import_ignored: '来源忽略记录',
}

export function SyncSettings() {
  const [status, setStatus] = useState<DesktopSyncStatus | null>(null)
  const [url, setUrl] = useState('')
  const [name, setName] = useState('我的电脑')
  const [secret, setSecret] = useState('')
  const [bootstrap, setBootstrap] = useState(false)
  const [code, setCode] = useState('')
  const [pair, setPair] = useState<Pick<PairRequest, 'code' | 'expires_at'> | null>(null)
  const [devices, setDevices] = useState<SyncDevice[]>([])
  const [devicesLoaded, setDevicesLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const load = async () => {
    if (service.isDesktop) {
      try { const next = await desktopSync.status(); setStatus(next); setUrl(next.server_url); if (next.device_name) setName(next.device_name); if (!next.device_id) { setDevices([]); setDevicesLoaded(false) } return next }
      catch (error) { setStatus(null); setUrl(''); setDevices([]); setDevicesLoaded(false); throw error }
    }
    else if (service.isCloud) { setDevices((await webSync.request<{ devices: SyncDevice[] }>('/devices')).devices); setDevicesLoaded(true) }
  }
  const loadDevices = async () => { setDevices(service.isDesktop ? (await desktopSync.devices()).devices : (await webSync.request<{ devices: SyncDevice[] }>('/devices')).devices); setDevicesLoaded(true) }
  const run = async (work: () => Promise<unknown>, success = '操作完成') => { setBusy(true); setMessage(''); setFailed(false); try { await work(); await load(); setMessage(success) } catch (e) { setFailed(true); setMessage(e instanceof Error ? e.message : '操作失败') } finally { setBusy(false) } }
  const reloadConfiguration = async () => { const next = await load(); if (next?.server_url !== status?.server_url) setPair(null); window.dispatchEvent(new Event('homeworkbook:sync-settings-changed')) }
  const recovery = async (provider: 'github' | 'google') => { const target = new URL(url.trim()); if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))) throw new Error('个人服务需要 HTTPS 地址'); target.pathname = `/api/recovery/${provider}/start`; target.search = '?intent=login'; target.hash = ''; await service.openUrl(target.toString()) }
  useEffect(() => { void Promise.resolve().then(load).catch(e => { setFailed(true); setMessage(e.message) }) }, [])
  useEffect(() => {
    if (!pair) return
    let live = true
    let pending = false
    let timer: number | undefined
    const poll = async () => {
      if (pending || (service.isMacDesktop && !workspaceIsVisible())) return
      pending = true
      try {
        const result = await desktopSync.poll()
        if (!live) return
        if (result.state === 'approved') {
          setPair(null); void load(); setMessage('配对成功；请确认后开启同步')
        } else if (result.state === 'expired') {
          setPair(null); setFailed(true); setMessage('配对已过期，请重新申请')
        }
      } catch (error) {
        if (live) { setPair(null); setFailed(true); setMessage(error instanceof Error ? error.message : String(error)) }
      } finally {
        pending = false
      }
    }
    const schedule = () => {
      window.clearInterval(timer)
      if (service.isMacDesktop && !workspaceIsVisible()) return
      timer = window.setInterval(() => void poll(), 3000)
    }
    schedule()
    document.addEventListener('visibilitychange', schedule)
    window.addEventListener(macosWorkspaceVisibility, schedule)
    return () => {
      live = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', schedule)
      window.removeEventListener(macosWorkspaceVisibility, schedule)
    }
  }, [pair])
  if (!service.isDesktop && !service.isCloud) return <section className="settings-card sync-settings"><div className="settings-card-title"><div><h2>个人多设备同步</h2><p>当前为浏览器演示。实际网页版通过同源个人服务连接；桌面同步默认关闭。</p></div></div></section>
  const pendingBaselines = service.isCloud ? webSync.pendingBaselines() : []
  const baselineEntries = Object.entries(status?.baseline_counts || {})
  const baselineTotal = baselineEntries.reduce((sum, [, count]) => sum + count, 0)
  const editingPair = !status?.device_id && (url !== (status?.server_url || '') || name !== (status?.device_name || '我的电脑') || bootstrap)
  const keepWindow = service.isMacDesktop && (busy || pair || editingPair || code)
  return <section className="settings-card sync-settings" aria-label="个人多设备同步" data-keep-macos-window={keepWindow ? '' : undefined}>
    <div className="settings-card-title"><div><h2>个人多设备同步</h2><p>{service.isDesktop ? '连接你自己部署的 Cloudflare 服务，在设备间同步。' : '当前浏览器通过已授权的个人云端会话在线使用。'}</p></div>{service.isCloud ? <span className="sync-badge is-active">在线使用</span> : null}</div>
    {service.isDesktop && status ? <div className="sync-status-panel" role="status">
      <div className="sync-status-heading"><Laptop size={18} aria-hidden="true" /><strong>{status.enabled ? '此设备已开启同步' : status.connected ? '此设备已暂停同步' : '此设备尚未配对'}</strong></div>
      <dl className="sync-status-stats"><div><dt>待发送更改</dt><dd>{status.pending}<small> 项</small></dd></div><div><dt>最近同步</dt><dd className="sync-status-date">{status.last_synced_at ? new Date(status.last_synced_at).toLocaleString() : '尚未同步'}</dd></div></dl>
    </div> : null}
    {pendingBaselines.length ? <p className="inline-error" role="status">正在等待 {pendingBaselines.map(device => device.name).join('、')} 完成首次导入，云端周期生成暂时暂停。请让该设备联网完成同步；若设备已经遗失，可刷新下方设备列表并撤销其授权后核对计划。</p> : null}
    {service.isDesktop ? <>
      {status?.error ? <p className="inline-error">{status.error}</p> : null}
      {!status?.device_id ? <div className="sync-section sync-connect-form">
        <div className="form-grid"><label className="form-field span-2">个人服务地址<input type="url" placeholder="https://your-private-service.example" value={url} onChange={e => setUrl(e.target.value)} autoComplete="off" spellCheck={false} /></label><label className="form-field span-2">设备名称<input value={name} onChange={e => setName(e.target.value)} /></label></div>
        <label className="checkbox-label"><input type="checkbox" checked={bootstrap} onChange={e => setBootstrap(e.target.checked)} />首次初始化个人服务</label>
        {bootstrap ? <label className="form-field">一次性初始化密钥<input type="password" value={secret} onChange={e => setSecret(e.target.value)} autoComplete="off" /></label> : null}
        {pair ? <div className="sync-pair-panel" role="status"><span>在已授权设备的同步设置中输入</span><strong className="pair-code">{pair.code}</strong><span>等待批准 · {new Date(pair.expires_at).toLocaleTimeString()} 到期</span></div> : <div className="sync-actions"><button className="button button-primary" disabled={busy || !url || !name || (bootstrap && !secret)} onClick={() => void run(async () => { if (bootstrap) { await desktopSync.bootstrap(url.trim(), name.trim(), secret); setSecret('') } else setPair(await desktopSync.start(url.trim(), name.trim())) }, bootstrap ? '初始化成功；请确认后开启同步' : '等待其他设备批准')}>{busy ? '连接中…' : bootstrap ? '初始化' : '申请设备配对'}</button></div>}
      </div> : <div className="sync-section">
        <div className="sync-actions sync-primary-actions">{status.enabled ? <button className="button button-primary" disabled={busy || !status.enabled} onClick={() => void run(async () => { await desktopSync.now(); window.dispatchEvent(new Event('homeworkbook:sync-refreshed')) }, '已完成同步')}><RefreshCw size={15} aria-hidden="true" />立即同步</button> : null}<button className={status.enabled ? "button button-quiet" : "button button-primary"} disabled={busy} onClick={() => void run(async () => { if (!window.confirm(status.enabled ? '暂停本设备同步？\n云管理周期仍由云端执行，本机不会接管生成；暂停期间修改会在恢复同步后生效。' : '开启同步并发送当前课程、作业、周期计划和附件元数据？\n本地路径和实际附件内容不会随此操作上传。')) throw new Error('已取消修改同步设置'); await desktopSync.setEnabled(!status.enabled) }, '同步设置已更新')}>{status.enabled ? '暂停同步' : '开启同步'}</button></div>
        <p className="helper-text">暂停或断开仅影响本设备。云端仍会生成由它管理的周期作业。</p>
      </div>}
    </> : null}
    {message ? <p role={failed ? 'alert' : 'status'} className={failed ? 'inline-error' : 'sync-feedback'}>{message}</p> : null}
    {service.isCloud || status?.device_id ? <details className="sync-disclosure">
      <summary><span>设备管理<small>批准新设备与查看授权</small></span><ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="sync-disclosure-content">
      <div className="sync-section"><h3>批准新设备</h3><p className="helper-text">输入新设备上显示的配对码，确认授予访问权限。</p><div className="sync-pair-approval"><label className="form-field"><span className="sync-visually-hidden">新设备配对码</span><input aria-label="新设备配对码" placeholder="输入配对码" value={code} onChange={e => setCode(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} /></label><button className="button button-quiet" disabled={busy || !code.trim()} onClick={() => void run(async () => { if (service.isDesktop) await desktopSync.approve(code.trim()); else await webSync.request('/pair/approve', { code: code.trim() }); setCode('') }, '设备已授权')}>批准配对</button></div></div>
      <div className="sync-section"><div className="sync-section-heading"><h3>已授权设备</h3><button className="button button-quiet" disabled={busy} onClick={() => void run(loadDevices, '设备列表已刷新')}>刷新设备</button></div><p className="helper-text">{service.isDesktop ? '点击刷新才联网查询；同步关闭时，打开设置不会自动请求个人服务。' : '查看已授权设备；可随时撤销不再使用的设备。'}</p>
        {devices.length ? <div className="sync-device-list">{devices.map(device => <div className="sync-device" key={device.id}><span className="sync-device-icon" aria-hidden="true">{device.client_type === 'desktop' ? 'PC' : 'Web'}</span><div className="sync-device-info"><strong>{device.name}{device.current ? <span className="sync-badge">当前设备</span> : null}</strong><small>{device.client_type === 'desktop' ? '桌面应用' : '浏览器'} · 最近访问 {new Date(device.last_seen_at).toLocaleString()}</small></div><button className="button button-quiet" disabled={busy} onClick={() => { if (window.confirm(`撤销“${device.name}”的访问权限？`)) void run(async () => { if (service.isDesktop) await desktopSync.revoke(device.id); else { await webSync.request(`/devices/${encodeURIComponent(device.id)}`, undefined, 'DELETE'); if (device.current) window.location.reload() } }, '已撤销设备') }}>撤销</button></div>)}</div> : <div className="sync-empty"><strong>{devicesLoaded ? '暂无已授权设备' : '设备列表尚未加载'}</strong><span>{devicesLoaded ? '配对后，设备会显示在这里。' : '点击“刷新设备”查看当前授权。'}</span></div>}
      </div>
      </div>
    </details> : null}
    {service.isDesktop ? <details className="sync-disclosure">
      <summary><span>服务与同步范围<small>配置文件、首次同步内容与断开连接</small></span><ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="sync-disclosure-content">
      <details className="sync-baseline sync-config"><summary><span>服务配置文件</span><span className="sync-detail-hint">管理</span></summary><p className="helper-text">{status?.service_config_path || '用户数据目录中的 services.json'}<br />安装更新保留此文件。切换到新服务需重新配对。</p><div className="sync-actions"><button className="button button-quiet" disabled={busy} onClick={() => void run(() => desktopSync.openServiceConfiguration(), '已打开配置文件夹')}>打开文件夹</button><button className="button button-quiet" disabled={busy} onClick={() => void run(reloadConfiguration, '已读取服务配置')}>重新读取</button></div></details>
        {baselineEntries.length ? <details className="sync-baseline"><summary><span>首次同步内容<small>{baselineEntries.length} 类 · 共 {baselineTotal} 项</small></span><span className="sync-detail-hint">查看明细</span></summary><dl className="sync-baseline-grid">{baselineEntries.map(([key, count]) => <div key={key}><dt>{entityLabels[key] || '其他项目'}</dt><dd>{count}</dd></div>)}</dl><p className="helper-text">这里只包含记录和附件元数据，实际附件需另行确认上传。</p></details> : null}
        {status?.device_id ? <div className="sync-actions"><button className="button button-quiet" disabled={busy} onClick={() => { if (window.confirm('断开此设备的同步连接？本地记录会保留。\n云管理周期仍由云端执行，本机不会接管生成。')) void run(() => desktopSync.disconnect(), '已断开连接') }}>断开连接</button></div> : null}
        <p className="helper-text">本地路径和系统凭据保留在这台设备。附件内容每次单独确认后上传。</p>
      </div>
    </details> : null}
    <details className="sync-disclosure"><summary><span>{service.isDesktop ? '身份恢复' : '账号与登录'}</span><ChevronDown size={16} aria-hidden="true" /></summary><div className="sync-disclosure-content"><p className="helper-text">{service.isDesktop ? '先在已授权网页绑定 GitHub 或 Google。恢复后可批准新设备；桌面授权不会自动登录网页。' : '绑定后可直接登录新设备。'}</p><div className="sync-actions sync-identity-actions">{service.isDesktop ? <><button className="button button-quiet" disabled={busy || !url} onClick={() => void run(() => recovery('github'), '已打开浏览器恢复入口')}>GitHub</button><button className="button button-quiet" disabled={busy || !url} onClick={() => void run(() => recovery('google'), '已打开浏览器恢复入口')}>Google</button></> : <><IdentityProviders mode="bind" /><button className="button button-quiet" disabled={busy} onClick={() => void run(async () => { await webSync.request('/logout', {}); clearOfflineSnapshot(); window.location.reload() })}>退出此设备</button></>}</div></div></details>
  </section>
}
