import { useCallback, useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, FolderOpen, Pencil, Plus, ShieldCheck, Sparkles, Trash2, X } from 'lucide-react'
import { errorText } from '../../../src/ui'
import { service } from '../../../src/service'
import { setDesktopAiMode, useDesktopAiMode } from './desktopMode'
import { ProviderEditor } from './ProviderEditor'
import { assignmentImportService } from './service'
import { assignmentRoutingFields, editableProviderOrder, maxRouteProviders } from './routing'
import type { DesktopAiMode, ModuleConfig, Provider, ProviderInput } from './types'
import { providerPresets } from '../providers'
import manifest from '../module.json'

const blankProvider: ProviderInput = {
  id: '', name: '', kind: 'bailian', base_url: providerPresets.bailian.base_url, model: providerPresets.bailian.model, has_key: false, api_key: '',
}

function ProviderOrder({ providers, order, onChange, disabled, max }: {
  providers: Provider[]
  order: string[]
  onChange: (order: string[]) => void
  disabled: boolean
  max: number
}) {
  const available = providers.filter(provider => !order.includes(provider.id))
  const ordered = order.flatMap(id => providers.filter(provider => provider.id === id))
  const move = (index: number, delta: number) => {
    if (index + delta < 0 || index + delta >= order.length) return
    const next = [...order]
    const [id] = next.splice(index, 1)
    next.splice(index + delta, 0, id)
    onChange(next)
  }
  return <>
    {ordered.length ? <ol className="provider-call-order" role="list">
      {ordered.map((provider, index) => <li key={provider.id}>
        <div className="provider-call-label">
          <strong>{index === 0 ? '首选' : `备用 ${index}`} · {provider.name}</strong>
          <small>{provider.model}{provider.has_key ? '' : ' · 未配置密钥'}</small>
        </div>
        <div className="provider-order-actions">
          <button type="button" className="icon-button" disabled={disabled} aria-disabled={index === 0} onClick={() => move(index, -1)} aria-label={`上移 ${provider.name}`} title="上移"><ArrowUp size={16} /></button>
          <button type="button" className="icon-button" disabled={disabled} aria-disabled={index === order.length - 1} onClick={() => move(index, 1)} aria-label={`下移 ${provider.name}`} title="下移"><ArrowDown size={16} /></button>
          <button type="button" className="icon-button" disabled={disabled} onClick={() => onChange(order.filter(id => id !== provider.id))} aria-label={`从调用顺序移除 ${provider.name}`} title="从调用顺序移除"><X size={16} /></button>
        </div>
      </li>)}
    </ol> : <p className="helper-text">尚未指定作业识别模型。</p>}
    <label className="form-field provider-order-add">加入调用顺序<select value="" onChange={event => { if (event.target.value && !order.includes(event.target.value) && order.length < max) onChange([...order, event.target.value]) }} disabled={disabled || !available.length || order.length >= max}>
      <option value="">{order.length >= max ? '已达到服务商上限' : '选择已配置的服务商'}</option>
      {available.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {provider.model}</option>)}
    </select></label>
  </>
}

export function SettingsCard({ enabled, onToggle, currentConfig, configError, onConfigChange }: {
  enabled: boolean
  onToggle?: (enabled: boolean) => void
  currentConfig?: ModuleConfig | null
  configError?: string
  onConfigChange?: (config: ModuleConfig) => void
}) {
  const mode = useDesktopAiMode()
  const desktopCloud = assignmentImportService.isDesktop && mode === 'personal-cloud'
  const [ownConfig, setConfig] = useState<ModuleConfig | null>(null)
  // The import drawer owns its config even while showing the embedded settings.
  const loadedConfig = onConfigChange ? currentConfig : ownConfig
  const config = loadedConfig && (loadedConfig.desktop_mode || 'local') === mode ? loadedConfig : null
  const [editor, setEditor] = useState<ProviderInput | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [draftOrder, setDraftOrder] = useState<string[] | null>(null)
  const supportsFallback = config?.supports_provider_fallback !== false
  const order = config ? (draftOrder?.filter(id => config.providers.some(provider => provider.id === id)) ?? editableProviderOrder(config)) : []
  const refresh = useCallback(async () => {
    const fresh = await assignmentImportService.config(mode)
    setConfig(fresh)
    onConfigChange?.(fresh)
  }, [mode, onConfigChange])
  useEffect(() => {
    if (!enabled || onConfigChange) return
    let active = true
    void assignmentImportService.config(mode).then(fresh => {
      if (!active) return
      setConfig(fresh)
    }).catch(e => { if (active) setMessage(errorText(e)) })
    return () => { active = false }
  }, [enabled, mode, onConfigChange])
  const execute = async (work: () => Promise<unknown>, success: string) => {
    setBusy(true); setMessage('')
    try { await work(); await refresh(); setMessage(success); return true }
    catch (e) { setMessage(errorText(e)); return false }
    finally { setBusy(false) }
  }
  const switchMode = (next: DesktopAiMode) => {
    if (mode === next) return
    try {
      setDesktopAiMode(next)
      setDraftOrder(null)
      setConfig(null)
      setMessage('')
    } catch (error) {
      setMessage(errorText(error))
    }
  }
  const remove = (id: string) => {
    if (window.confirm('确定删除此 AI 服务商及其保存的密钥吗？')) void execute(() => assignmentImportService.deleteProvider(id), '服务商已删除')
  }
  return <section className={`settings-card module-settings-card${onToggle ? '' : ' module-settings-embedded'}`} data-module={manifest.id}>
    <div className="settings-card-title">{onToggle ? <div><h2><Sparkles size={18} />AI 作业导入</h2><p>识别后审核保存；仅在点击识别时发送内容。</p></div> : null}<div className="module-card-actions">{onToggle ? <button className={`module-toggle ${enabled ? 'enabled' : ''}`} role="switch" aria-checked={enabled} onClick={() => onToggle(!enabled)}><span />{enabled ? '已开启' : '已关闭'}</button> : null}{enabled && !desktopCloud ? <button className="button button-quiet" disabled={busy} onClick={() => { setMessage(''); setEditor({ ...blankProvider }) }}><Plus size={16} />添加服务商</button> : null}</div></div>
    {!enabled ? <div className="module-disabled-message">模块已关闭。作业数据和模块配置仍会保留，重新开启后可继续使用。</div> : null}
    {enabled ? <>
    {assignmentImportService.isDesktop ? <div className="module-settings-section">
      <h3>调用方式</h3>
      <div className="ai-mode-switch" role="group" aria-label="调用方式">
        <button type="button" disabled={busy || !!editor} aria-pressed={!desktopCloud} onClick={() => switchMode('local')}>本机直连</button>
        <button type="button" disabled={busy || !!editor} aria-pressed={desktopCloud} onClick={() => switchMode('personal-cloud')}>个人云</button>
      </div>
      {desktopCloud ? <>
        <p className="helper-text">本次内容会经个人云发送给服务商。云端密钥与调用顺序在已授权的网页设置中管理。</p>
        <button className="button button-quiet" type="button" disabled={busy} onClick={() => void execute(async () => {}, '云端服务商状态已更新')}>刷新云端状态</button>
        {config?.cloud_settings_url ? <button className="button button-quiet" type="button" onClick={() => {
          const url = config.cloud_settings_url
          if (url) void service.openUrl(url).catch(cause => setMessage(errorText(cause)))
        }}>打开个人云网页</button> : null}
        {config?.providers.length ? <ol className="provider-call-order" aria-label="云端调用顺序">
          {editableProviderOrder(config).map(id => {
            const provider = config.providers.find(item => item.id === id)
            return provider ? <li key={id}><div className="provider-call-label"><strong>{provider.name} · {provider.model}</strong><small>{provider.has_key ? '云端密钥已配置' : provider.needs_credential_upgrade ? '请在网页升级密钥保护' : '云端密钥未配置'}</small></div></li> : null
          })}
        </ol> : null}
        {config && !editableProviderOrder(config).length ? <p className="helper-text">云端尚未指定作业识别服务商。</p> : null}
        {!config && !message && !configError ? <p role="status">正在读取个人云配置…</p> : null}
      </> : <p className="helper-text">使用本机保存的 API Key。首次直连请在下方编辑服务商，填写本机密钥。</p>}
    </div> : null}
    {!desktopCloud ? <>
    {assignmentImportService.isDesktop && !config && !message && !configError ? <p role="status">正在读取本机配置…</p> : null}
    {config?.providers.length ? <div className="module-settings-section">
      <h3>作业识别调用顺序</h3>
      <p className="helper-text">{supportsFallback ? '按列表顺序尝试指定的服务商。发生故障时，本次公告和附件可能再次发送给下一家，产生额外用量。' : '当前个人云只支持首选服务商。更新个人云后可添加备用服务商。'}</p>
      {config ? <ProviderOrder providers={config.providers} order={order} onChange={setDraftOrder} disabled={busy} max={supportsFallback ? maxRouteProviders : 1} /> : null}
      <button className="button button-primary" disabled={!config || busy || !draftOrder} onClick={() => {
        if (!config) return
        const routing = assignmentRoutingFields(order)
        void execute(() => assignmentImportService.saveRouting(routing.assignment_provider_id, config.material_provider_id, routing.assignment_fallback_provider_ids), '调用顺序已保存')
          .then(okay => { if (okay) setDraftOrder(null) })
      }}>保存调用顺序</button>
    </div> : null}
    <div className="module-settings-section"><h3>服务商与模型</h3>{config?.providers.map(provider => <div className="provider-row" key={provider.id}><div className="provider-icon"><Sparkles size={19} /></div><div><strong>{provider.name}</strong><small>{provider.model} · {provider.has_key ? '当前目标已配置密钥' : '当前目标未配置密钥'}</small></div><button className="icon-button" disabled={busy} onClick={() => { setMessage(''); setEditor({ ...provider, api_key: '' }) }} aria-label={`编辑 ${provider.name}`} title="编辑"><Pencil size={16} /></button>{assignmentImportService.isCloud && provider.has_key && provider.post_quantum === false ? <button className="button button-quiet provider-upgrade-key" type="button" disabled={busy} onClick={() => {
      void execute(() => assignmentImportService.upgradeCloudKey(provider.id, provider.kind, provider.base_url), '密钥已升级为后量子保护')
    }}>升级密钥保护</button> : null}{assignmentImportService.isCloud && provider.has_key ? <button className="button button-quiet provider-clear-key" disabled={busy} onClick={() => { if(window.confirm('清除这个服务商的云端密钥？服务商资料和模型分配会保留。'))void execute(() => assignmentImportService.removeCloudKey(provider.id),'云端密钥已清除') }}>清除密钥</button> : null}<button className="icon-button danger-hover" disabled={busy} onClick={() => remove(provider.id)} aria-label={`删除 ${provider.name}`} title="删除"><Trash2 size={16} /></button></div>)}{config && !config.providers.length ? <div className="settings-empty">尚未配置服务商。添加后可将模型分配给作业识别。</div> : null}</div>
    {assignmentImportService.isDesktop ? <div className="module-settings-section"><h3>提示词文件</h3><p className="helper-text">每次识别读取本地文件，修改后无需重启。用户提示词须保留 {'{content}'} 占位符。</p><p className="module-settings-path" title={config?.prompt_directory}>{config?.prompt_directory || '加载中…'}</p><button className="button button-quiet" onClick={() => { void assignmentImportService.openPromptDirectory().catch(e => setMessage(errorText(e))) }}><FolderOpen size={16} />打开提示词文件夹</button></div> : <div className="module-settings-section"><h3>{assignmentImportService.isCloud ? '云端 AI 配置' : '浏览器演示'}</h3><p className="helper-text">{assignmentImportService.isCloud ? '编辑服务商可设置密钥，留空保留原值。网页使用内置提示词。' : '演示模式不会调用模型，也不接收或保存密钥。'}</p></div>}
    </> : null}
    <p className="module-settings-security"><ShieldCheck size={17} />{desktopCloud ? '个人云使用保存在云端的凭据。' : assignmentImportService.isDesktop ? 'API Key 保存在系统安全凭据存储；数据库备份不包含密钥和提示词文件。' : assignmentImportService.isCloud ? '云端密钥独立加密保存。旧密钥可升级保护后供配对设备共用。' : '演示服务商资料仅保存在当前浏览器。'}</p>
    {message || configError ? <p className="helper-text" role="status">{message || configError}</p> : null}
    {!desktopCloud && editor ? <ProviderEditor initial={editor} error={message} onClose={() => { setEditor(null); setMessage('') }} onSave={async value => { const okay = await execute(() => assignmentImportService.saveProvider(value), '服务商已保存'); if (okay) setEditor(null) }} /> : null}
    </> : null}
  </section>
}
