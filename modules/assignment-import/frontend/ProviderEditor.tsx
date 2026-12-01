import { useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { service } from '../../../src/service'
import { errorText, InlineError, Modal } from '../../../src/ui'
import { isProviderKind, providerPresets } from '../providers'
import { assignmentImportService, canonicalProviderUrl } from './service'
import type { ProviderInput } from './types'

export function ProviderEditor({ initial, error, onClose, onSave }: { initial: ProviderInput; error: string; onClose: () => void; onSave: (value: ProviderInput) => Promise<void> }) {
  const [item, setItem] = useState(initial)
  const cloudId = useRef(initial.id || crypto.randomUUID())
  const [saving, setSaving] = useState(false)
  const [docsError, setDocsError] = useState('')
  const preset = isProviderKind(item.kind) ? providerPresets[item.kind] : providerPresets.custom
  const targetChanged = (() => {
    if (!initial.has_key) return false
    if (item.kind !== initial.kind) return true
    try { return canonicalProviderUrl(item.base_url) !== canonicalProviderUrl(initial.base_url) } catch { return true }
  })()
  const keyHint = targetChanged ? '已更改连接目标，需要输入适用的密钥' : item.has_key ? '当前目标已配置，留空保留原密钥' : '填写后可识别，可留空先保存配置'
  const save = async () => { if(saving)return;setSaving(true);try { await onSave({ ...item, id: assignmentImportService.isCloud ? cloudId.current : item.id }) } finally { setSaving(false) } }
  const chooseKind = (kind: string) => {
    if (!isProviderKind(kind)) return
    setDocsError('')
    setItem(current => ({
      ...current, kind,
      base_url: kind === 'custom' ? current.base_url : providerPresets[kind].base_url,
      model: kind === 'custom' ? current.model : providerPresets[kind].model,
    }))
  }
  return <Modal title={item.id ? '编辑 AI 服务商' : '添加 AI 服务商'} onClose={onClose} closeDisabled={saving} className="provider-editor" wide footer={<>
    {error ? <div className="provider-save-error" role="alert">{error}</div> : null}
    <button className="button button-quiet" disabled={saving} onClick={onClose}>取消</button>
    <button className="button button-primary" disabled={saving || !item.name.trim() || !item.model.trim() || !item.base_url.trim()} onClick={() => void save()}>{saving ? '保存中…' : '保存服务商'}</button>
  </>}>
    <div className="form-grid">
      <label className="form-field">名称<input data-initial-focus value={item.name} onChange={e => setItem({ ...item, name: e.target.value })} placeholder={preset.label} /></label>
      <label className="form-field">类型<select value={item.kind} onChange={e => chooseKind(e.target.value)}>
        {Object.entries(providerPresets).map(([kind, { label }]) => <option key={kind} value={kind}>{label}</option>)}
      </select></label>
      <label className="form-field span-2">API Base URL<input value={item.base_url} onChange={e => setItem({ ...item, base_url: e.target.value })} placeholder="https://…/v1" /></label>
      <label className="form-field">模型名称<input value={item.model} onChange={e => setItem({ ...item, model: e.target.value })} placeholder={preset.model || '填写模型 ID'} /></label>
      {assignmentImportService.isDesktop || assignmentImportService.isCloud
        ? <label className="form-field">API Key <small aria-live="polite">{keyHint}</small>
          <input type="password" value={item.api_key} onChange={e => setItem({ ...item, api_key: e.target.value })} autoComplete="new-password" spellCheck={false} maxLength={4096} placeholder={assignmentImportService.isDesktop ? '仅保存到系统安全凭据存储' : '加密保存到个人云端，不会回显'} />
        </label>
        : <p className="helper-text">浏览器演示只保存服务商资料，不接收 API Key。</p>}
    </div>
    <div className="provider-info"><ShieldCheck size={18} /><span>{preset.hint} {preset.docs
      ? <button className="text-link" onClick={() => { setDocsError(''); void service.openUrl(preset.docs).catch(e => setDocsError(errorText(e))) }}>官方文档</button>
      : null}</span></div>
    {docsError ? <InlineError>{docsError}</InlineError> : null}
  </Modal>
}
