import type { ModuleConfig } from './types'

export const maxRouteProviders = 5
export const fallbackSetting = 'assignment_fallback_provider_ids'

function uniqueProviderIds(values: unknown[], limit: number): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && !!value && value === value.trim()))].slice(0, limit)
}

export function fallbackProviderIds(value: unknown): string[] {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return [] }
  }
  return Array.isArray(value) ? uniqueProviderIds(value, maxRouteProviders - 1) : []
}

export function configuredProviderIds(config: ModuleConfig): string[] {
  if (!config.assignment_provider_id) return []
  const fallback = fallbackProviderIds(config.assignment_fallback_provider_ids)
  return uniqueProviderIds([config.assignment_provider_id, ...fallback], maxRouteProviders)
}

export function editableProviderOrder(config: ModuleConfig): string[] {
  const available = new Set(config.providers.map(provider => provider.id))
  return configuredProviderIds(config).filter(id => available.has(id))
}

export function assignmentRoutingFields(order: string[]) {
  const [assignment_provider_id = '', ...assignment_fallback_provider_ids] = uniqueProviderIds(order, maxRouteProviders)
  return { assignment_provider_id, assignment_fallback_provider_ids }
}
