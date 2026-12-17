/** Persistent capability-only cache for official Pi vendor model catalogs. */
import { readFileSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type {
  HalluCodexVendorCatalog,
  HalluCodexVendorCatalogModel,
  HalluCodexVendorCatalogProvider,
  HalluCodexVendorReasoningCompat,
} from '@deepseek-ai/dsh-desktop-host/hallucodex'

/** Disk schema version for `<userData>/hallucodex-model-catalog.json`. */
export const VENDOR_CATALOG_CACHE_SCHEMA_VERSION = 1

/** Vendor-run Pi catalog providers that HalluCodex synchronizes, in resolution order. */
export const HALLUCODEX_VENDOR_CATALOG_PROVIDERS: readonly HalluCodexVendorCatalogProvider[] = [
  'anthropic', 'openai', 'xai', 'meta', 'deepseek', 'moonshotai', 'kimi-coding',
  'zai', 'minimax', 'xiaomi', 'ant-ling', 'qwen-token-plan', 'google',
]

const PROVIDER_SET: ReadonlySet<string> = new Set(HALLUCODEX_VENDOR_CATALOG_PROVIDERS)
const OWN_MODEL_FILTERS: Readonly<Partial<Record<HalluCodexVendorCatalogProvider, RegExp>>> = {
  'qwen-token-plan': /^qwen/u,
  'google': /^gemini-/u,
}

const KNOWN_APIS: ReadonlySet<string> = new Set([
  'openai-completions', 'mistral-conversations', 'openai-responses', 'azure-openai-responses',
  'openai-codex-responses', 'anthropic-messages', 'bedrock-converse-stream', 'google-generative-ai',
  'google-vertex', 'google-interactions', 'pi-messages',
])
const THINKING_LEVEL_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const THINKING_FORMATS: ReadonlySet<string> = new Set([
  'ant-ling', 'baseten', 'chat-template', 'deepseek', 'openai', 'openrouter',
  'qwen', 'qwen-chat-template', 'string-thinking', 'together', 'zai',
])
const THINKING_BUDGET_FIELDS: ReadonlySet<string> = new Set([
  'thinking_budget', 'thinking_budget_tokens', 'thinking_token_budget',
])
const CHAT_TEMPLATE_VARS: ReadonlySet<string> = new Set(['thinking.budget', 'thinking.effort', 'thinking.enabled'])
const MAX_MODELS_PER_PROVIDER = 2000
const MAX_CAPACITY = 100_000_000
const MAX_ETAG_LENGTH = 256
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u

/** One persisted provider record inside the local model-capability cache. */
export interface CachedVendorProviderRecord {
  readonly etag?: string
  /** Last timestamp (ms) when the provider was confirmed current (HTTP 200 or 304). */
  readonly checkedAt: number
  /** Last timestamp (ms) when the provider's normalized model capabilities changed. */
  readonly updatedAt: number
  readonly models: readonly HalluCodexVendorCatalogModel[]
}

/** Read-only summary of one cached provider for diagnostics and tests. */
export interface VendorCatalogProviderStatus {
  readonly etag?: string
  readonly checkedAt: number
  readonly updatedAt: number
  readonly modelCount: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isProvider(value: string): value is HalluCodexVendorCatalogProvider {
  return PROVIDER_SET.has(value)
}

function isSafeString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLength && !CONTROL_CHARS.test(value)
}

function isCapacityInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_CAPACITY
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

type ThinkingFormatValue = NonNullable<HalluCodexVendorReasoningCompat['thinkingFormat']>
type ThinkingBudgetFieldValue = NonNullable<HalluCodexVendorReasoningCompat['thinkingTokenBudgetField']>
type ChatTemplateMap = NonNullable<HalluCodexVendorReasoningCompat['chatTemplateKwargs']>
type ChatTemplateEntry = ChatTemplateMap[string]

function parseThinkingFormat(value: unknown): ThinkingFormatValue | undefined {
  if (typeof value !== 'string' || !THINKING_FORMATS.has(value)) return undefined
  switch (value) {
    case 'ant-ling':
    case 'baseten':
    case 'chat-template':
    case 'deepseek':
    case 'openai':
    case 'openrouter':
    case 'qwen':
    case 'qwen-chat-template':
    case 'string-thinking':
    case 'together':
    case 'zai':
      return value
    default:
      return undefined
  }
}

function parseThinkingBudgetField(value: unknown): ThinkingBudgetFieldValue | undefined {
  if (typeof value !== 'string' || !THINKING_BUDGET_FIELDS.has(value)) return undefined
  switch (value) {
    case 'thinking_budget':
    case 'thinking_budget_tokens':
    case 'thinking_token_budget':
      return value
    default:
      return undefined
  }
}

function parseChatTemplateKwargs(value: unknown): ChatTemplateMap | undefined {
  if (!isRecord(value)) return undefined
  const entries = Object.entries(value)
  if (entries.length === 0 || entries.length > 32) return undefined
  const parsed: Record<string, ChatTemplateEntry> = {}
  for (const [key, entry] of entries) {
    if (!isSafeString(key, 64) || key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined
    if (entry === null || typeof entry === 'boolean' || (typeof entry === 'number' && Number.isFinite(entry))
      || (typeof entry === 'string' && entry.length <= 256 && !CONTROL_CHARS.test(entry))) {
      parsed[key] = entry
      continue
    }
    if (!isRecord(entry)) return undefined
    const variable = entry.$var
    const omitWhenOff = entry.omitWhenOff
    if (typeof variable !== 'string' || !CHAT_TEMPLATE_VARS.has(variable)
      || (omitWhenOff !== undefined && typeof omitWhenOff !== 'boolean')) {
      return undefined
    }
    const typedVar = variable === 'thinking.budget'
      ? 'thinking.budget'
      : variable === 'thinking.effort'
        ? 'thinking.effort'
        : 'thinking.enabled'
    parsed[key] = omitWhenOff === undefined ? { $var: typedVar } : { $var: typedVar, omitWhenOff }
  }
  return Object.keys(parsed).length === 0 ? undefined : parsed
}

function parseThinkingLevelMap(value: unknown): HalluCodexVendorCatalogModel['thinkingLevelMap'] {
  if (!isRecord(value)) return undefined
  const map: NonNullable<HalluCodexVendorCatalogModel['thinkingLevelMap']> = {}
  let count = 0
  for (const key of THINKING_LEVEL_KEYS) {
    const level = value[key]
    if (level === undefined) continue
    if (level === null || isSafeString(level, 64)) {
      map[key] = level
      count++
    }
  }
  return count === 0 ? undefined : map
}

function parseReasoningCompat(api: string, value: unknown): HalluCodexVendorReasoningCompat | undefined {
  if (!isRecord(value)) return undefined
  if (api === 'anthropic-messages') {
    const compat: HalluCodexVendorReasoningCompat = {
      ...typeof value.forceAdaptiveThinking === 'boolean' ? { forceAdaptiveThinking: value.forceAdaptiveThinking } : {},
      ...typeof value.allowEmptySignature === 'boolean' ? { allowEmptySignature: value.allowEmptySignature } : {},
    }
    return Object.keys(compat).length === 0 ? undefined : compat
  }
  if (api === 'openai-completions') {
    const thinkingFormat = parseThinkingFormat(value.thinkingFormat)
    const thinkingTokenBudgetField = parseThinkingBudgetField(value.thinkingTokenBudgetField)
    const chatTemplateKwargs = parseChatTemplateKwargs(value.chatTemplateKwargs)
    const chatTemplateArgs = parseChatTemplateKwargs(value.chatTemplateArgs)
    const compat: HalluCodexVendorReasoningCompat = {
      ...thinkingFormat === undefined ? {} : { thinkingFormat },
      ...typeof value.supportsReasoningEffort === 'boolean' ? { supportsReasoningEffort: value.supportsReasoningEffort } : {},
      ...typeof value.supportsDeveloperRole === 'boolean' ? { supportsDeveloperRole: value.supportsDeveloperRole } : {},
      ...typeof value.requiresReasoningContentOnAssistantMessages === 'boolean'
        ? { requiresReasoningContentOnAssistantMessages: value.requiresReasoningContentOnAssistantMessages } : {},
      ...typeof value.requiresThinkingAsText === 'boolean' ? { requiresThinkingAsText: value.requiresThinkingAsText } : {},
      ...chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs },
      ...chatTemplateArgs === undefined ? {} : { chatTemplateArgs },
      ...typeof value.supportsThinkingTokenBudget === 'boolean' ? { supportsThinkingTokenBudget: value.supportsThinkingTokenBudget } : {},
      ...thinkingTokenBudgetField === undefined ? {} : { thinkingTokenBudgetField },
    }
    return Object.keys(compat).length === 0 ? undefined : compat
  }
  return undefined
}

/**
 * Validate and extract only model-capability fields from one untrusted Pi catalog entry.
 * Endpoint URLs, credentials, headers, pricing, proxy settings, and unknown fields are never copied.
 * @param raw - Untrusted entry object from Pi's remote catalog or local cache.
 * @param expectedId - Optional enclosing map key that `raw.id` must match when parsed from an object map.
 * @returns A detached capability-only model entry, or undefined when the entry is non-chat or invalid.
 */
export function parseVendorCatalogModel(raw: unknown, expectedId?: string): HalluCodexVendorCatalogModel | undefined {
  if (!isRecord(raw)) return undefined
  const type = raw.type
  if (type !== undefined && type !== 'chat') return undefined
  const id = raw.id
  if (!isSafeString(id, 512)) return undefined
  if (expectedId !== undefined && id !== expectedId) return undefined
  const api = raw.api
  if (typeof api !== 'string' || !KNOWN_APIS.has(api)) return undefined
  const input = raw.input
  if (!Array.isArray(input) || !input.includes('text')) return undefined
  const modalities: readonly ('text' | 'image')[] = input.includes('image') ? ['text', 'image'] : ['text']
  const reasoning = raw.reasoning
  if (typeof reasoning !== 'boolean') return undefined
  const contextWindow = raw.contextWindow
  const maxTokens = raw.maxTokens
  if (!isCapacityInt(contextWindow) || !isCapacityInt(maxTokens)) return undefined
  const thinkingLevelMap = parseThinkingLevelMap(raw.thinkingLevelMap)
  const compat = parseReasoningCompat(api, raw.compat)
  return {
    id, api, input: modalities, reasoning, contextWindow, maxTokens,
    ...thinkingLevelMap === undefined ? {} : { thinkingLevelMap },
    ...compat === undefined ? {} : { compat },
  }
}

/**
 * Parse a remote Pi provider catalog payload (`Record<modelId, Model>`) into sorted capability-only entries.
 * Individual malformed or non-chat entries are skipped; non-object roots or payloads exceeding the entry limit return undefined.
 * @param payload - Parsed JSON from `GET https://pi.dev/api/models/providers/{provider}`.
 * @returns Sorted unique capability-only entries, or undefined when the root container is malformed.
 */
export function parseRemoteVendorCatalog(payload: unknown): readonly HalluCodexVendorCatalogModel[] | undefined {
  if (!isRecord(payload)) return undefined
  const entries = Object.entries(payload)
  if (entries.length > MAX_MODELS_PER_PROVIDER) return undefined
  const models: HalluCodexVendorCatalogModel[] = []
  const seen = new Set<string>()
  for (const [key, raw] of entries) {
    if (seen.has(key)) continue
    const parsed = parseVendorCatalogModel(raw, key)
    if (parsed === undefined) continue
    seen.add(parsed.id)
    models.push(parsed)
  }
  models.sort((left, right) => left.id.localeCompare(right.id))
  return models
}

function normalizeEtag(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length >= 1 && trimmed.length <= MAX_ETAG_LENGTH && !CONTROL_CHARS.test(trimmed) ? trimmed : undefined
}

function canonicalModelsKey(models: readonly HalluCodexVendorCatalogModel[]): string {
  return JSON.stringify(models)
}

/**
 * Read a persisted vendor catalog cache file for the active pi-ai version.
 * Missing, corrupt, wrong-schema, or pi-version-mismatched files return an empty map so built-in pi-ai remains usable.
 * @param file - Cache file path under the application's userData directory.
 * @param piVersion - Bundled pi-ai SemVer string that the cached metadata must match.
 * @returns Validated cached records grouped by provider id.
 */
export function readVendorCatalogCache(
  file: string,
  piVersion: string,
): Map<HalluCodexVendorCatalogProvider, CachedVendorProviderRecord> {
  const providers = new Map<HalluCodexVendorCatalogProvider, CachedVendorProviderRecord>()
  let saved: unknown
  try { saved = JSON.parse(readFileSync(file, 'utf8')) }
  catch (_readError) { return providers /* Missing or damaged cache falls back to bundled pi-ai. */ }
  if (!isRecord(saved) || saved.schemaVersion !== VENDOR_CATALOG_CACHE_SCHEMA_VERSION || saved.piVersion !== piVersion) {
    return providers
  }
  const rawProviders = saved.providers
  if (!isRecord(rawProviders)) return providers
  for (const [provider, record] of Object.entries(rawProviders)) {
    if (!isProvider(provider) || !isRecord(record)) continue
    const { checkedAt, updatedAt, models: rawModels } = record
    if (!isTimestamp(checkedAt) || !isTimestamp(updatedAt) || !Array.isArray(rawModels) || rawModels.length > MAX_MODELS_PER_PROVIDER) {
      continue
    }
    const models: HalluCodexVendorCatalogModel[] = []
    const seen = new Set<string>()
    for (const rawModel of rawModels) {
      const parsed = parseVendorCatalogModel(rawModel)
      if (parsed === undefined || seen.has(parsed.id)) continue
      seen.add(parsed.id)
      models.push(parsed)
    }
    if (models.length === 0) continue
    models.sort((left, right) => left.id.localeCompare(right.id))
    const etag = normalizeEtag(record.etag)
    providers.set(provider, {
      ...etag === undefined ? {} : { etag },
      checkedAt,
      updatedAt,
      models,
    })
  }
  return providers
}

/** Atomic local cache of official Pi vendor model capabilities scoped to one pi-ai version. */
export class HalluCodexVendorCatalogStore {
  #providers: Map<HalluCodexVendorCatalogProvider, CachedVendorProviderRecord>
  #knownVendorModelIds: Set<string> = new Set()
  #writes: Promise<void> = Promise.resolve()

  /**
   * @param file - Cache path inside userData; undefined keeps the cache in memory only.
   * @param piVersion - Bundled pi-ai SemVer string stamped onto every persisted snapshot.
   * @param initial - Preloaded validated provider records.
   */
  constructor(
    private readonly file: string | undefined,
    readonly piVersion: string,
    initial: Map<HalluCodexVendorCatalogProvider, CachedVendorProviderRecord> = new Map(),
  ) {
    this.#providers = initial
    this.#rebuildKnownIds()
  }

  /**
   * Load the persisted vendor catalog cache synchronously without blocking startup on network I/O.
   * @param file - Cache file path under userData.
   * @param piVersion - Bundled pi-ai SemVer string.
   * @returns A store populated with validated records compatible with `piVersion`.
   */
  static load(file: string, piVersion: string): HalluCodexVendorCatalogStore {
    return new HalluCodexVendorCatalogStore(file, piVersion, readVendorCatalogCache(file, piVersion))
  }

  /**
   * Read one provider's cached record.
   * @param provider - Vendor provider id.
   * @returns The cached record, or undefined if none is cached yet.
   */
  getProvider(provider: HalluCodexVendorCatalogProvider): CachedVendorProviderRecord | undefined {
    return this.#providers.get(provider)
  }

  /**
   * Check whether a model id is already covered by a cached vendor entry (case-insensitive, applying provider own-model filters).
   * @param modelId - Authorized New API model id.
   * @returns True when the cached overlay already carries vendor metadata for `modelId`.
   */
  hasVendorModel(modelId: string): boolean {
    return this.#knownVendorModelIds.has(modelId.toLowerCase())
  }

  /**
   * Build the detached Host IPC overlay from all cached providers.
   * @returns A provider-to-models overlay, or undefined when the cache is empty.
   */
  getHostCatalog(): HalluCodexVendorCatalog | undefined {
    if (this.#providers.size === 0) return undefined
    const catalog: Partial<Record<HalluCodexVendorCatalogProvider, readonly HalluCodexVendorCatalogModel[]>> = {}
    for (const [provider, record] of this.#providers) {
      if (record.models.length > 0) catalog[provider] = record.models
    }
    return Object.keys(catalog).length === 0 ? undefined : catalog
  }

  /**
   * Read-only per-provider metadata summary for diagnostics and verification.
   * @returns Provider sync timestamps, ETags, and model counts.
   */
  getStatus(): Readonly<Partial<Record<HalluCodexVendorCatalogProvider, VendorCatalogProviderStatus>>> {
    const summary: Partial<Record<HalluCodexVendorCatalogProvider, VendorCatalogProviderStatus>> = {}
    for (const [provider, record] of this.#providers) {
      summary[provider] = {
        ...record.etag === undefined ? {} : { etag: record.etag },
        checkedAt: record.checkedAt,
        updatedAt: record.updatedAt,
        modelCount: record.models.length,
      }
    }
    return summary
  }

  /**
   * Record an HTTP 304 confirmation, advancing `checkedAt` while preserving `updatedAt` and cached models.
   * @param provider - Confirmed vendor provider.
   * @param checkedAt - Confirmation timestamp (ms).
   * @param etag - Optional updated ETag header from the 304 response.
   * @returns Settles once the updated timestamp has been queued for persistence.
   */
  async recordNotModified(provider: HalluCodexVendorCatalogProvider, checkedAt: number, etag?: string): Promise<void> {
    const existing = this.#providers.get(provider)
    if (existing === undefined) return
    const nextEtag = normalizeEtag(etag) ?? existing.etag
    this.#providers.set(provider, {
      ...existing,
      ...nextEtag === undefined ? {} : { etag: nextEtag },
      checkedAt,
    })
    await this.#persist()
  }

  /**
   * Record validated capability-only models from an HTTP 200 response and persist atomically.
   * @param provider - Vendor provider id.
   * @param models - Non-empty sorted capability-only models from the remote response.
   * @param checkedAt - Fetch completion timestamp (ms).
   * @param etag - Optional ETag header from the 200 response.
   * @returns Whether the provider's normalized capability data changed relative to the previous cache.
   */
  async recordModels(
    provider: HalluCodexVendorCatalogProvider,
    models: readonly HalluCodexVendorCatalogModel[],
    checkedAt: number,
    etag?: string,
  ): Promise<boolean> {
    if (models.length === 0) return false
    const existing = this.#providers.get(provider)
    const changed = existing === undefined || canonicalModelsKey(existing.models) !== canonicalModelsKey(models)
    const nextEtag = normalizeEtag(etag)
    this.#providers.set(provider, {
      ...nextEtag === undefined ? {} : { etag: nextEtag },
      checkedAt,
      updatedAt: changed ? checkedAt : existing.updatedAt,
      models,
    })
    if (changed) this.#rebuildKnownIds()
    await this.#persist()
    return changed
  }

  /** Wait for every queued disk write to finish before process shutdown. */
  async flush(): Promise<void> {
    await this.#writes
  }

  #rebuildKnownIds(): void {
    const ids = new Set<string>()
    for (const [provider, record] of this.#providers) {
      const filter = OWN_MODEL_FILTERS[provider]
      for (const model of record.models) {
        if (filter === undefined || filter.test(model.id)) ids.add(model.id.toLowerCase())
      }
    }
    this.#knownVendorModelIds = ids
  }

  #persist(): Promise<void> {
    if (this.file === undefined) return Promise.resolve()
    const target = this.file
    const payload = `${JSON.stringify({
      schemaVersion: VENDOR_CATALOG_CACHE_SCHEMA_VERSION,
      piVersion: this.piVersion,
      providers: Object.fromEntries(this.#providers),
    })}\n`
    const write = this.#writes.then(async () => {
      try {
        await writeFileAtomic(target, payload, { mode: 0o600, dirMode: 0o700 })
      } catch (error) {
        console.warn('hallucodex: failed to persist model catalog cache', error)
      }
    })
    this.#writes = write.then(() => {}, () => {})
    return write
  }
}
