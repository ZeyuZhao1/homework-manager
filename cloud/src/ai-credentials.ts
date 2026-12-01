import { isProviderKind, type ProviderKind } from '../../modules/assignment-import/providers'

// Credentials never enter EntityStore, snapshots, change feeds or application backups.
// Keep this namespace private: file APIs only accept content/<file-id>/ versions.
const PREFIX = '_private/ai-credentials/'
const MAX_STORED_BYTES = 16 * 1024
const encoder = new TextEncoder()
const ML_KEM = 'ML-KEM-768'
const V3_SCHEME = 'ML-KEM-768/HKDF-SHA-256/AES-256-GCM'
const KEM_CIPHERTEXT_BYTES = 1088

// Enabled by webcrypto_modern_algorithms. The generated Worker types predate these methods.
type KemCrypto = SubtleCrypto & {
  getPublicKey(privateKey: CryptoKey, usages: string[]): Promise<CryptoKey>
  encapsulateBits(algorithm: string, publicKey: CryptoKey): Promise<{ sharedKey: ArrayBuffer; ciphertext: ArrayBuffer }>
  decapsulateBits(algorithm: string, privateKey: CryptoKey, ciphertext: Uint8Array): Promise<ArrayBuffer>
}
type CredentialRecord = {
  version?: unknown
  disabled?: unknown
  kind?: unknown
  base_url?: unknown
  scheme?: unknown
  encapsulation?: unknown
  iv?: unknown
  ciphertext?: unknown
}
export type AiCredentialTarget = { kind: ProviderKind; base_url: string }

export function canonicalAiTarget(kind: unknown, baseUrl: unknown): AiCredentialTarget | undefined {
  if (!isProviderKind(kind) || typeof baseUrl !== 'string') return
  let url: URL
  try { url = new URL(baseUrl.trim()) } catch { return }
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
  if ((!local && url.protocol !== 'https:') || url.username || url.password || /[?#]/.test(url.href)) return
  return { kind, base_url: url.href.replace(/\/+$/, '') }
}

export class CredentialError extends Error {
  constructor(message: string, readonly status = 503) { super(message) }
}
function unavailable(): never {
  throw new CredentialError('网页 AI 密钥不可用，请检查 Worker 的凭据加密配置，必要时重新填写服务商 API Key')
}

function objectKey(provider: string) { return `${PREFIX}${encodeURIComponent(provider)}` }

function secretBytes(value: string | undefined, size: number) {
  if (!value || value.length !== size * 2 || !/^[a-fA-F0-9]+$/.test(value)) unavailable()
  return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16))
}

async function legacyMasterKey(env: Env) {
  const bytes = secretBytes(env.AI_CREDENTIAL_ENCRYPTION_KEY, 32)
  try { return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt']) }
  finally { bytes.fill(0) }
}

async function vaultMaterial(env: Env) {
  const seed = secretBytes(env.AI_CREDENTIAL_MLKEM_SEED, 64)
  const subtle = crypto.subtle as KemCrypto
  try {
    const root = await subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits'])
    // One domain-separated expansion gives independent KEM seed and private HKDF salt.
    // The salt also authenticates vault writes even if the encapsulation public key is disclosed.
    const expanded = new Uint8Array(await subtle.deriveBits({
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode('homeworkbook:ai-vault:v3'),
      info: encoder.encode('ML-KEM-768 seed || credential key salt'),
    }, root, 96 * 8))
    try {
      const privateKey = await subtle.importKey('raw-seed', expanded.subarray(0, 64), ML_KEM, false, ['decapsulateBits'])
      return { subtle, privateKey, salt: expanded.slice(64) }
    } finally {
      expanded.fill(0)
    }
  } finally {
    seed.fill(0)
  }
}

async function payloadKey(shared: ArrayBuffer, salt: Uint8Array, context: Uint8Array, usage: 'encrypt' | 'decrypt') {
  const bytes = new Uint8Array(shared)
  try {
    const secret = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey'])
    return await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: context },
      secret,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage],
    )
  } finally {
    bytes.fill(0)
    salt.fill(0)
  }
}

function encoded(bytes: Uint8Array) { return btoa(String.fromCharCode(...bytes)) }

function decoded(value: unknown, size?: number) {
  if (typeof value !== 'string') unavailable()
  const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0))
  if (size !== undefined && bytes.length !== size) unavailable()
  return bytes
}

function associatedData(version: 2 | 3, provider: string, target: AiCredentialTarget) {
  const targetIdentity = [provider, target.kind, target.base_url]
  return encoder.encode(JSON.stringify(version === 2 ? [2, ...targetIdentity] : [3, V3_SCHEME, ...targetIdentity]))
}

function validKey(key: string) {
  return key.trim() && key.length <= 4096 && /^[\x20-\x7e\x80-\xff]+$/.test(key)
}

async function loadCredential(env: Env, provider: string) {
  const stored = await env.FILES.get(objectKey(provider))
  if (!stored) return undefined
  if (stored.size > MAX_STORED_BYTES) unavailable()
  return { etag: stored.etag, record: await stored.json<CredentialRecord>() }
}

async function decryptCredential(env: Env, provider: string, target: AiCredentialTarget, record: CredentialRecord, requirePostQuantum = false) {
  // V1 and deployment-supplied keys predate target binding and require explicit re-entry.
  if (record.version === 1) return undefined
  if (record.version !== 2 && record.version !== 3) unavailable()
  if (record.disabled === true || record.kind !== target.kind || record.base_url !== target.base_url) return undefined
  if (record.version === 2 && requirePostQuantum) return undefined
  const additionalData = associatedData(record.version, provider, target)
  const iv = decoded(record.iv, 12)
  const ciphertext = decoded(record.ciphertext)
  let key: CryptoKey
  if (record.version === 2) {
    key = await legacyMasterKey(env)
  } else {
    if (record.scheme !== V3_SCHEME) unavailable()
    const encapsulation = decoded(record.encapsulation, KEM_CIPHERTEXT_BYTES)
    const { subtle, privateKey, salt } = await vaultMaterial(env)
    try { key = await payloadKey(await subtle.decapsulateBits(ML_KEM, privateKey, encapsulation), salt, additionalData, 'decrypt') }
    finally { salt.fill(0) }
  }
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ciphertext))
  try {
    const value = new TextDecoder().decode(plaintext)
    if (!validKey(value)) unavailable()
    return value
  } finally {
    plaintext.fill(0)
  }
}

async function sealCredential(env: Env, provider: string, target: AiCredentialTarget, key: string) {
  const { subtle, privateKey, salt } = await vaultMaterial(env)
  const additionalData = associatedData(3, provider, target)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  try {
    const publicKey = await subtle.getPublicKey(privateKey, ['encapsulateBits'])
    const { sharedKey, ciphertext: encapsulation } = await subtle.encapsulateBits(ML_KEM, publicKey)
    const sealingKey = await payloadKey(sharedKey, salt, additionalData, 'encrypt')
    const plaintext = encoder.encode(key.trim())
    try {
      const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, sealingKey, plaintext)
      const value = JSON.stringify({ version: 3, scheme: V3_SCHEME, ...target,
        encapsulation: encoded(new Uint8Array(encapsulation)), iv: encoded(iv), ciphertext: encoded(new Uint8Array(ciphertext)) })
      if (encoder.encode(value).byteLength > MAX_STORED_BYTES) throw new CredentialError('服务地址过长', 400)
      return value
    } finally {
      plaintext.fill(0)
    }
  } finally {
    salt.fill(0)
  }
}

const httpMetadata = { contentType: 'application/json' }

export async function readAiCredential(env: Env, provider: string, target: AiCredentialTarget, requirePostQuantum = false): Promise<string | undefined> {
  try {
    const loaded = await loadCredential(env, provider)
    return loaded && await decryptCredential(env, provider, target, loaded.record, requirePostQuantum)
  } catch (error) { if (error instanceof CredentialError) throw error; return unavailable() }
}

export async function readAiCredentialStatus(env: Env, provider: string, target: AiCredentialTarget): Promise<{ has_key: boolean; post_quantum: boolean }> {
  try {
    const loaded = await loadCredential(env, provider)
    const has_key = !!(loaded && await decryptCredential(env, provider, target, loaded.record))
    return { has_key, post_quantum: has_key && loaded?.record.version === 3 }
  } catch (error) { if (error instanceof CredentialError) throw error; return unavailable() }
}

export async function saveAiCredential(env: Env, provider: string, target: AiCredentialTarget, key: string): Promise<void> {
  if (!validKey(key)) throw new CredentialError('API Key 必须为 1–4096 个字符，且可用作 HTTP 请求头', 400)
  try {
    const value = await sealCredential(env, provider, target, key)
    await env.FILES.put(objectKey(provider), value, { httpMetadata })
  } catch (error) { if (error instanceof CredentialError) throw error; unavailable() }
}

export async function upgradeAiCredential(env: Env, provider: string, target: AiCredentialTarget): Promise<boolean> {
  try {
    const loaded = await loadCredential(env, provider)
    const key = loaded && await decryptCredential(env, provider, target, loaded.record)
    if (!loaded || !key) throw new CredentialError('当前服务商没有可升级的匹配密钥，请重新填写', 409)
    if (loaded.record.version === 3) return false
    if (!loaded.etag) unavailable()
    const value = await sealCredential(env, provider, target, key)
    // A concurrent save or clear must win over a migration of its previous value.
    const written = await env.FILES.put(objectKey(provider), value, { onlyIf: { etagMatches: loaded.etag }, httpMetadata })
    if (!written) throw new CredentialError('密钥已在另一请求中变更，请刷新后重试', 409)
    return true
  } catch (error) { if (error instanceof CredentialError) throw error; return unavailable() }
}

export async function deleteAiCredential(env: Env, provider: string): Promise<void> {
  try { await env.FILES.put(objectKey(provider), JSON.stringify({ version: 3, disabled: true }), { httpMetadata }) }
  catch { unavailable() }
}
