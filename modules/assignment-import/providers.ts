import presets from './provider-presets.json' with { type: 'json' }

export const providerPresets = presets
export type ProviderKind = keyof typeof presets

export function isProviderKind(kind: unknown): kind is ProviderKind {
  return typeof kind === 'string' && Object.hasOwn(presets, kind)
}
