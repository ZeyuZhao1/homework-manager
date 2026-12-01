import type { ProviderKind } from '../providers'

export interface Provider {
  id: string
  name: string
  kind: ProviderKind
  base_url: string
  model: string
  has_key: boolean
  post_quantum?: boolean
  needs_credential_upgrade?: boolean
}
export interface ProviderInput extends Provider { api_key: string }
export type DesktopAiMode = 'local' | 'personal-cloud'
export interface ModuleConfig {
  desktop_mode?: DesktopAiMode
  cloud_settings_url?: string
  providers: Provider[]
  assignment_provider_id: string
  assignment_fallback_provider_ids?: string[]
  supports_provider_fallback?: boolean
  material_provider_id: string
  prompt_directory: string
}
export interface AiDraft {
  course_name: string
  course_id: string
  title: string
  description: string
  due_at: string | null
  submission_label: string
  submission_url: string
  submission_notes: string
  evidence: string
}
export interface AiResult { assignments: AiDraft[]; provider_id?: string }
