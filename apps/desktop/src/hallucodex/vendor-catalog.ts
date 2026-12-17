/** Background synchronization of official Pi vendor model catalogs with ETag checks and unknown-model early refresh. */
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type {
  HalluCodexVendorCatalog,
  HalluCodexVendorCatalogProvider,
} from '@deepseek-ai/dsh-desktop-host/hallucodex'
import { compareVersions } from './release-check.ts'
import {
  HALLUCODEX_VENDOR_CATALOG_PROVIDERS,
  HalluCodexVendorCatalogStore,
  parseRemoteVendorCatalog,
  type VendorCatalogProviderStatus,
} from './vendor-catalog-store.ts'

/** Official Pi model catalog origin; requests carry no HalluCodex credentials, account data, or model lists. */
export const HALLUCODEX_PI_CATALOG_ORIGIN = 'https://pi.dev'

/** Default background check interval (4 hours), matching Pi's remote catalog cadence. */
export const VENDOR_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000

/** Per-provider cooldown (15 minutes) preventing uncatalogued private models from triggering repeated fetches. */
export const VENDOR_CATALOG_UNKNOWN_COOLDOWN_MS = 15 * 60 * 1000

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_MAX_CONCURRENCY = 4
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z.-]+)?$/u

const PROVIDER_PREFIX_HINTS: readonly (readonly [RegExp, readonly HalluCodexVendorCatalogProvider[]])[] = [
  [/^claude-/iu, ['anthropic']],
  [/^(?:gpt-|o1(?:$|-)|o3(?:$|-)|o4(?:$|-)|chatgpt-|chat-latest$)/iu, ['openai']],
  [/^gemini-/iu, ['google']],
  [/^grok-/iu, ['xai']],
  [/^(?:muse-|llama)/iu, ['meta']],
  [/^deepseek-/iu, ['deepseek']],
  [/^(?:kimi-|k\d)/iu, ['moonshotai', 'kimi-coding']],
  [/^glm-/iu, ['zai']],
  [/^minimax-/iu, ['minimax']],
  [/^mimo-/iu, ['xiaomi']],
  [/^ling-/iu, ['ant-ling']],
  [/^qwen/iu, ['qwen-token-plan']],
]

/** Dependencies and schedule settings for {@link HalluCodexVendorCatalogService}. */
export interface HalluCodexVendorCatalogOptions {
  /** Cache file path under userData; omit for memory-only operation in tests. */
  readonly file?: string
  /** Bundled `@earendil-works/pi-ai` SemVer string used for Pi schema negotiation and cache compatibility. */
  readonly piVersion: string
  /** Trusted network fetch (Electron `net.fetch` in production so system proxies apply). */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
  /** Remote catalog origin override for tests; defaults to {@link HALLUCODEX_PI_CATALOG_ORIGIN}. */
  readonly origin?: string
  /** Periodic background refresh interval in ms; defaults to 4 hours. */
  readonly refreshIntervalMs?: number
  /** Per-provider cooldown in ms for unknown-model early refresh; defaults to 15 minutes. */
  readonly unknownCooldownMs?: number
  /** Per-request network timeout in ms; defaults to 15 seconds. */
  readonly requestTimeoutMs?: number
  /** Maximum simultaneous provider fetches; defaults to 4. */
  readonly maxConcurrency?: number
  /** Initial built-in vendor model ids, when known before Host boot. */
  readonly builtinModelIds?: readonly string[]
  /** Clock override for deterministic tests. */
  readonly now?: () => number
  /** Called only when at least one provider's normalized capability data actually changed. */
  readonly onChange?: (catalog: HalluCodexVendorCatalog | undefined) => void
}

/**
 * Resolve the actual bundled `@earendil-works/pi-ai` version from the Desktop Host runtime directory.
 * @param runtimeDir - Desktop Host runtime directory (`resources.dsh`).
 * @returns The installed pi-ai SemVer string, or undefined when unavailable.
 */
export function resolveRuntimePiAiVersion(runtimeDir: string): string | undefined {
  const hostLink = join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host')
  const manifestPaths: string[] = [
    join(hostLink, 'node_modules', '@earendil-works', 'pi-ai', 'package.json'),
    join(runtimeDir, 'node_modules', '@earendil-works', 'pi-ai', 'package.json'),
  ]
  let realHost: string | undefined
  try { realHost = realpathSync(hostLink) }
  catch (_realpathError) { /* Runtime directory may not exist yet in unit-test environments. */ }
  if (realHost !== undefined && realHost !== hostLink) {
    manifestPaths.unshift(join(realHost, 'node_modules', '@earendil-works', 'pi-ai', 'package.json'))
  }
  for (const manifestPath of manifestPaths) {
    let manifest: unknown
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) }
    catch (_readError) { continue /* Try the next candidate runtime node_modules path. */ }
    if (typeof manifest === 'object' && manifest !== null) {
      const version: unknown = Reflect.get(manifest, 'version')
      if (typeof version === 'string' && SEMVER.test(version)) return version
    }
  }
  return undefined
}

/**
 * Infer which official vendor catalog provider(s) could define an unknown authorized model id.
 * Unrecognized model prefixes return all vendor providers so brand-new model families can still be discovered
 * (gated by per-provider cooldowns).
 * @param modelId - Authorized New API model id absent from bundled and cached catalogs.
 * @returns Candidate vendor provider ids to check.
 */
export function inferVendorCatalogProviders(modelId: string): readonly HalluCodexVendorCatalogProvider[] {
  for (const [pattern, providers] of PROVIDER_PREFIX_HINTS) {
    if (pattern.test(modelId)) return providers
  }
  return HALLUCODEX_VENDOR_CATALOG_PROVIDERS
}

async function readBoundedJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body) return undefined
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) return undefined
      chunks.push(chunk.value)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    const parsed: unknown = JSON.parse(text)
    return parsed
  } catch (_readOrParseError) {
    return undefined
  } finally {
    await reader.cancel().catch((_cancelError: unknown) => { /* The response read has already completed or failed. */ })
    reader.releaseLock()
  }
}

function isMinimumVersionCompatible(headerValue: string | null, piVersion: string): boolean {
  if (headerValue === null) return true
  const trimmed = headerValue.trim()
  if (trimmed === '') return true
  if (!SEMVER.test(trimmed) || !SEMVER.test(piVersion)) return false
  return compareVersions(trimmed, piVersion) <= 0
}

/**
 * Owns local cache loading, 4-hour ETag background refresh, unknown-model early refresh, and hot-update notifications
 * for official Pi vendor model catalogs without touching New API credentials or active turns.
 */
export class HalluCodexVendorCatalogService {
  private readonly store: HalluCodexVendorCatalogStore
  private readonly origin: string
  private readonly refreshIntervalMs: number
  private readonly unknownCooldownMs: number
  private readonly requestTimeoutMs: number
  private readonly maxConcurrency: number
  private readonly now: () => number
  private readonly abortController = new AbortController()
  private readonly inFlight = new Map<HalluCodexVendorCatalogProvider, Promise<boolean>>()
  private readonly lastUnknownAttemptAt = new Map<HalluCodexVendorCatalogProvider, number>()
  private readonly tracked = new Set<Promise<unknown>>()
  private builtinModelIds: ReadonlySet<string> | undefined
  private observedAuthorizedModels: readonly string[] = []
  private timer: ReturnType<typeof setInterval> | undefined
  private disposed = false

  constructor(private readonly options: HalluCodexVendorCatalogOptions) {
    this.store = options.file === undefined
      ? new HalluCodexVendorCatalogStore(undefined, options.piVersion)
      : HalluCodexVendorCatalogStore.load(options.file, options.piVersion)
    this.origin = (options.origin ?? HALLUCODEX_PI_CATALOG_ORIGIN).replace(/\/+$/u, '')
    this.refreshIntervalMs = options.refreshIntervalMs ?? VENDOR_CATALOG_REFRESH_INTERVAL_MS
    this.unknownCooldownMs = options.unknownCooldownMs ?? VENDOR_CATALOG_UNKNOWN_COOLDOWN_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)
    this.now = options.now ?? Date.now
    if (options.builtinModelIds !== undefined) this.builtinModelIds = new Set(options.builtinModelIds.map(id => id.toLowerCase()))
  }

  /** @returns The current capability-only overlay for Host IPC, or undefined when nothing is cached. */
  getHostCatalog(): HalluCodexVendorCatalog | undefined {
    return this.store.getHostCatalog()
  }

  /** @returns Per-provider cache timestamps, ETags, and model counts for diagnostics and tests. */
  getStatus(): Readonly<Partial<Record<HalluCodexVendorCatalogProvider, VendorCatalogProviderStatus>>> {
    return this.store.getStatus()
  }

  /** Start the 4-hour periodic refresh timer and kick off one non-blocking startup check for stale providers. */
  start(): void {
    if (this.disposed || this.timer !== undefined) return
    this.timer = setInterval(() => {
      if (!this.disposed) void this.refreshAll({ force: false })
    }, this.refreshIntervalMs)
    this.timer.unref()
    void this.refreshAll({ force: false })
  }

  /**
   * Record the bundled pi-ai model ids reported by the Desktop Host and check any already-observed authorized models.
   * @param modelIds - Built-in vendor model ids from the running Host.
   * @returns Settles once any triggered unknown-model refresh completes.
   */
  setBuiltinModels(modelIds: readonly string[]): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    this.builtinModelIds = new Set(modelIds.map(id => id.toLowerCase()))
    if (this.observedAuthorizedModels.length > 0) {
      return this.triggerUnknownModelRefresh(this.observedAuthorizedModels)
    }
    return Promise.resolve(false)
  }

  /**
   * Observe the currently authorized New API models and trigger a cooldown-gated early refresh when any model is
   * absent from both bundled pi-ai and the cached online catalog.
   * @param modelIds - Authorized model ids from the active New API catalog.
   * @returns Settles once any triggered early refreshes finish (resolves immediately when nothing needs refreshing).
   */
  observeAuthorizedModels(modelIds: readonly string[]): Promise<boolean> {
    this.observedAuthorizedModels = [...modelIds]
    if (this.disposed || this.builtinModelIds === undefined) return Promise.resolve(false)
    return this.triggerUnknownModelRefresh(modelIds)
  }

  /**
   * Refresh all vendor providers (or only stale/uncached providers when `force` is false) with bounded concurrency.
   * @param options - Set `force: true` to check every provider immediately (still honoring ETags for 304).
   * @returns True if at least one provider's normalized model capabilities changed.
   */
  refreshAll(options?: { readonly force?: boolean }): Promise<boolean> {
    return this.refreshProviders(HALLUCODEX_VENDOR_CATALOG_PROVIDERS, options)
  }

  /**
   * Refresh a specific subset of vendor providers with bounded concurrency and in-flight request deduplication.
   * @param providers - Vendor provider ids to check.
   * @param options - Set `force: true` to bypass the 4-hour staleness check.
   * @returns True if at least one provider's normalized model capabilities changed.
   */
  refreshProviders(
    providers: readonly HalluCodexVendorCatalogProvider[],
    options?: { readonly force?: boolean },
  ): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    const force = options?.force === true
    const now = this.now()
    const targets: HalluCodexVendorCatalogProvider[] = []
    const seen = new Set<HalluCodexVendorCatalogProvider>()
    for (const provider of providers) {
      if (seen.has(provider)) continue
      seen.add(provider)
      if (!force) {
        const cached = this.store.getProvider(provider)
        if (cached !== undefined && now - cached.checkedAt < this.refreshIntervalMs) continue
      }
      targets.push(provider)
    }
    if (targets.length === 0) return Promise.resolve(false)
    const operation = this.runBounded(targets)
    return this.track(operation)
  }

  /** Stop the background timer, cancel in-flight fetches, and await pending cache writes. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.abortController.abort()
    while (this.tracked.size > 0) await Promise.allSettled([...this.tracked])
    await this.store.flush()
  }

  private triggerUnknownModelRefresh(modelIds: readonly string[]): Promise<boolean> {
    if (this.disposed || this.builtinModelIds === undefined) return Promise.resolve(false)
    const now = this.now()
    const candidates = new Set<HalluCodexVendorCatalogProvider>()
    for (const id of modelIds) {
      if (this.builtinModelIds.has(id.toLowerCase()) || this.store.hasVendorModel(id)) continue
      for (const provider of inferVendorCatalogProviders(id)) candidates.add(provider)
    }
    if (candidates.size === 0) return Promise.resolve(false)
    const eligible: HalluCodexVendorCatalogProvider[] = []
    for (const provider of candidates) {
      const lastAttempt = this.lastUnknownAttemptAt.get(provider)
      if (lastAttempt !== undefined && now - lastAttempt < this.unknownCooldownMs) continue
      this.lastUnknownAttemptAt.set(provider, now)
      eligible.push(provider)
    }
    if (eligible.length === 0) return Promise.resolve(false)
    return this.refreshProviders(eligible, { force: true })
  }

  private async runBounded(providers: readonly HalluCodexVendorCatalogProvider[]): Promise<boolean> {
    let cursor = 0
    let anyChanged = false
    const worker = async (): Promise<void> => {
      while (!this.disposed) {
        const index = cursor++
        if (index >= providers.length) return
        const provider = providers[index]
        if (provider === undefined) return
        const changed = await this.fetchProvider(provider)
        if (changed) anyChanged = true
      }
    }
    const workers = Array.from({ length: Math.min(this.maxConcurrency, providers.length) }, () => worker())
    await Promise.all(workers)
    return anyChanged
  }

  private fetchProvider(provider: HalluCodexVendorCatalogProvider): Promise<boolean> {
    const existing = this.inFlight.get(provider)
    if (existing !== undefined) return existing
    const task = this.fetchProviderOnce(provider).finally(() => {
      if (this.inFlight.get(provider) === task) this.inFlight.delete(provider)
    })
    this.inFlight.set(provider, task)
    return this.track(task)
  }

  private async fetchProviderOnce(provider: HalluCodexVendorCatalogProvider): Promise<boolean> {
    if (this.disposed) return false
    const cached = this.store.getProvider(provider)
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': `pi/${this.options.piVersion}`,
    }
    if (cached?.etag !== undefined && cached.models.length > 0) {
      headers['if-none-match'] = cached.etag
    }
    const url = `${this.origin}/api/models/providers/${provider}`
    let response: Response
    try {
      response = await this.options.fetch(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.any([this.abortController.signal, AbortSignal.timeout(this.requestTimeoutMs)]),
      })
    } catch (_networkError) {
      return false
    }
    if (this.isDisposed()) {
      await response.body?.cancel().catch((_cancelError: unknown) => { /* Disposed during response arrival. */ })
      return false
    }
    const minimumVersion = response.headers.get('x-pi-model-catalog-minimum-version')
    if (!isMinimumVersionCompatible(minimumVersion, this.options.piVersion)) {
      await response.body?.cancel().catch((_cancelError: unknown) => { /* Incompatible catalog body is discarded. */ })
      return false
    }
    const etag = response.headers.get('etag') ?? undefined
    const checkedAt = this.now()
    if (response.status === 304) {
      await response.body?.cancel().catch((_cancelError: unknown) => { /* 304 responses carry no body. */ })
      await this.store.recordNotModified(provider, checkedAt, etag)
      return false
    }
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (!response.ok || !contentType.startsWith('application/json')) {
      await response.body?.cancel().catch((_cancelError: unknown) => { /* Non-JSON or error response body is discarded. */ })
      return false
    }
    const payload = await readBoundedJson(response, MAX_RESPONSE_BYTES)
    if (this.isDisposed()) return false
    const models = parseRemoteVendorCatalog(payload)
    // Never replace valid cached capabilities with an empty or malformed response.
    if (models === undefined || models.length === 0) return false
    const changed = await this.store.recordModels(provider, models, checkedAt, etag)
    if (changed && !this.isDisposed()) this.emitChange()
    return changed
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  private emitChange(): void {
    try {
      this.options.onChange?.(this.store.getHostCatalog())
    } catch (_observerError) {
      // Observer failures never corrupt the cached catalog or halt background synchronization.
    }
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(() => {}, () => {})
    this.tracked.add(settled)
    void settled.then(() => { this.tracked.delete(settled) })
    return operation
  }
}
