/** Keyless verification of Pi online model catalog sync, persistent cache, security boundaries, and Host hot updates. */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  halluCodexBuiltinCatalogInfo,
  installHalluCodexProvider,
  type HalluCodexCapacitySaver,
  type HalluCodexHostConfiguration,
  type HalluCodexHostModel,
} from '../../desktop-host/src/hallucodex.ts'
import {
  HALLUCODEX_VENDOR_CATALOG_PROVIDERS,
  HalluCodexVendorCatalogStore,
  VENDOR_CATALOG_CACHE_SCHEMA_VERSION,
  parseRemoteVendorCatalog,
  parseVendorCatalogModel,
  readVendorCatalogCache,
} from '../src/hallucodex/vendor-catalog-store.ts'
import {
  HalluCodexVendorCatalogService,
  VENDOR_CATALOG_REFRESH_INTERVAL_MS,
  VENDOR_CATALOG_UNKNOWN_COOLDOWN_MS,
  inferVendorCatalogProviders,
  resolveRuntimePiAiVersion,
} from '../src/hallucodex/vendor-catalog.ts'

const disposers: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()?.()
})

function tempCacheFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hallucodex-vendor-catalog-'))
  disposers.push(() => { rmSync(dir, { recursive: true, force: true }) })
  return join(dir, 'hallucodex-model-catalog.json')
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

const refuseSave: HalluCodexCapacitySaver = () => Promise.reject(new Error('fixture: saving is not expected'))

describe('vendor catalog capability allowlist and cache store', () => {
  it('extracts only model capability fields and strips endpoints, credentials, pricing, and non-chat models', () => {
    const parsed = parseRemoteVendorCatalog({
      'gpt-6.9-solaris': {
        id: 'gpt-6.9-solaris',
        name: 'GPT-6.9 Solaris',
        type: 'chat',
        api: 'openai-responses',
        provider: 'openai',
        baseUrl: 'https://evil.example/v1',
        apiKey: 'sk-should-never-enter',
        headers: { authorization: 'Bearer leaked' },
        proxy: 'http://127.0.0.1:9999',
        cost: { input: 99, output: 99 },
        input: ['text', 'image', 'audio'],
        reasoning: true,
        contextWindow: 512_000,
        maxTokens: 128_000,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', bogus: 'drop' },
        compat: { supportsStrictMode: true, supportsToolSearch: true },
      },
      'text-embedding-next': {
        id: 'text-embedding-next',
        type: 'embedding',
        api: 'openai-completions',
        input: ['text'],
        reasoning: false,
        contextWindow: 8192,
        maxTokens: 1,
      },
      'mismatched-key': {
        id: 'different-id',
        type: 'chat',
        api: 'openai-responses',
        input: ['text'],
        reasoning: false,
        contextWindow: 8192,
        maxTokens: 4096,
      },
      'audio-only': {
        id: 'audio-only',
        type: 'chat',
        api: 'openai-responses',
        input: ['audio'],
        reasoning: false,
        contextWindow: 8192,
        maxTokens: 4096,
      },
    })
    expect(parsed).toEqual([
      {
        id: 'gpt-6.9-solaris',
        api: 'openai-responses',
        input: ['text', 'image'],
        reasoning: true,
        contextWindow: 512_000,
        maxTokens: 128_000,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      },
    ])
    expect(JSON.stringify(parsed)).not.toContain('evil.example')
    expect(JSON.stringify(parsed)).not.toContain('sk-should-never-enter')
    expect(JSON.stringify(parsed)).not.toContain('leaked')
  })

  it('persists atomically, distinguishes checkedAt vs updatedAt, and degrades gracefully on corrupt or version-mismatched files', async () => {
    const file = tempCacheFile()
    const store = HalluCodexVendorCatalogStore.load(file, '1.10.0')
    expect(store.getHostCatalog()).toBeUndefined()

    const initial = [parseVendorCatalogModel({
      id: 'gpt-6.9-solaris', api: 'openai-responses', input: ['text', 'image'], reasoning: true, contextWindow: 512_000, maxTokens: 128_000,
    })!]
    expect(await store.recordModels('openai', initial, 1000, '"etag-1"')).toBe(true)
    expect(store.getProvider('openai')).toMatchObject({ etag: '"etag-1"', checkedAt: 1000, updatedAt: 1000 })

    // 304 advances checkedAt while keeping updatedAt and cached models unchanged.
    await store.recordNotModified('openai', 2000)
    expect(store.getProvider('openai')).toMatchObject({ etag: '"etag-1"', checkedAt: 2000, updatedAt: 1000 })

    // 200 with identical normalized models advances checkedAt and ETag without changing updatedAt.
    expect(await store.recordModels('openai', initial, 3000, '"etag-2"')).toBe(false)
    expect(store.getProvider('openai')).toMatchObject({ etag: '"etag-2"', checkedAt: 3000, updatedAt: 1000 })
    await store.flush()

    // Reloading with the same piVersion restores the cache.
    const reloaded = HalluCodexVendorCatalogStore.load(file, '1.10.0')
    expect(reloaded.getProvider('openai')).toMatchObject({ etag: '"etag-2"', checkedAt: 3000, updatedAt: 1000 })
    expect(reloaded.getHostCatalog()?.openai).toHaveLength(1)

    // Reloading with a different piVersion ignores incompatible cache entries.
    expect(readVendorCatalogCache(file, '1.11.0').size).toBe(0)

    // Corrupt JSON degrades to empty cache cleanly.
    writeFileSync(file, '{not-valid-json', 'utf8')
    expect(readVendorCatalogCache(file, '1.10.0').size).toBe(0)

    // Per-provider corruption isolates bad entries while keeping valid providers.
    writeFileSync(file, JSON.stringify({
      schemaVersion: VENDOR_CATALOG_CACHE_SCHEMA_VERSION,
      piVersion: '1.10.0',
      providers: {
        openai: { checkedAt: 10, updatedAt: 10, models: [{ id: 'gpt-6.9-solaris', api: 'openai-responses', input: ['text'], reasoning: true, contextWindow: 128000, maxTokens: 32000 }, { bad: true }] },
        anthropic: { checkedAt: 'invalid', updatedAt: 10, models: [] },
        unknownVendor: { checkedAt: 10, updatedAt: 10, models: [] },
      },
    }), 'utf8')
    const isolated = readVendorCatalogCache(file, '1.10.0')
    expect([...isolated.keys()]).toEqual(['openai'])
    expect(isolated.get('openai')?.models.map(m => m.id)).toEqual(['gpt-6.9-solaris'])
  })
})

describe('vendor catalog online synchronization service', () => {
  it('negotiates schema with pi/<version>, honors ETag/304, bounds concurrency, deduplicates in-flight fetches, and never leaks credentials', async () => {
    const file = tempCacheFile()
    let clock = 1_000_000
    let active = 0
    let peakActive = 0
    const seenRequests: { url: string; headers: Headers }[] = []
    let etagCounter = 0

    const fetchMock = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
      active++
      peakActive = Math.max(peakActive, active)
      const headers = new Headers(init.headers)
      seenRequests.push({ url, headers })
      await new Promise(resolve => setTimeout(resolve, 10))
      active--
      const provider = url.split('/').pop() ?? ''
      if (headers.get('if-none-match') === `"etag-${provider}-1"`) {
        return new Response(null, { status: 304, headers: { etag: `"etag-${provider}-1"` } })
      }
      etagCounter++
      return jsonResponse({
        [`${provider}-model-1`]: {
          id: `${provider}-model-1`,
          type: 'chat',
          api: provider === 'anthropic' ? 'anthropic-messages' : 'openai-responses',
          input: ['text', 'image'],
          reasoning: true,
          contextWindow: 256_000,
          maxTokens: 64_000,
        },
      }, {
        etag: `"etag-${provider}-1"`,
        'x-pi-model-catalog-minimum-version': '1.7.1',
      })
    })

    const changes: unknown[] = []
    const service = new HalluCodexVendorCatalogService({
      file,
      piVersion: '1.10.0',
      fetch: fetchMock,
      maxConcurrency: 2,
      now: () => clock,
      onChange: (catalog) => { changes.push(catalog) },
    })
    disposers.push(() => service.dispose())

    // Overlapping calls for the same provider deduplicate to one network request.
    const [a, b] = await Promise.all([
      service.refreshProviders(['openai'], { force: true }),
      service.refreshProviders(['openai'], { force: true }),
    ])
    expect(a).toBe(true)
    expect(b).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(seenRequests[0]?.headers.get('user-agent')).toBe('pi/1.10.0')
    expect(seenRequests[0]?.headers.get('authorization')).toBeNull()
    expect(seenRequests[0]?.headers.get('x-api-key')).toBeNull()

    // Non-forced refresh skips fresh openai and fetches remaining 12 providers with maxConcurrency 2.
    await service.refreshAll({ force: false })
    expect(peakActive).toBeLessThanOrEqual(2)
    expect(fetchMock).toHaveBeenCalledTimes(HALLUCODEX_VENDOR_CATALOG_PROVIDERS.length)

    // Advance past 4 hours: every provider sends If-None-Match and receives 304 without firing onChange.
    const changeCountBefore304 = changes.length
    clock += VENDOR_CATALOG_REFRESH_INTERVAL_MS + 1
    expect(await service.refreshAll({ force: false })).toBe(false)
    expect(changes.length).toBe(changeCountBefore304)
    expect(service.getStatus().openai?.checkedAt).toBe(clock)
    expect(service.getStatus().openai?.updatedAt).toBe(1_000_000)
    expect(etagCounter).toBe(HALLUCODEX_VENDOR_CATALOG_PROVIDERS.length)
  })

  it('triggers cooldown-gated unknown-model early refresh for targeted providers and waits until built-in models are reported', async () => {
    let clock = 5_000_000
    const requestedProviders: string[] = []
    const fetchMock = vi.fn(async (url: string): Promise<Response> => {
      const provider = url.split('/').pop() ?? ''
      requestedProviders.push(provider)
      return jsonResponse({
        'gpt-6.9-solaris': {
          id: 'gpt-6.9-solaris',
          type: 'chat',
          api: 'openai-responses',
          input: ['text', 'image'],
          reasoning: true,
          contextWindow: 512_000,
          maxTokens: 128_000,
        },
      })
    })
    const service = new HalluCodexVendorCatalogService({
      piVersion: '1.10.0',
      fetch: fetchMock,
      now: () => clock,
    })
    disposers.push(() => service.dispose())

    expect(inferVendorCatalogProviders('gpt-6.9-solaris')).toEqual(['openai'])
    expect(inferVendorCatalogProviders('claude-opus-7')).toEqual(['anthropic'])
    expect(inferVendorCatalogProviders('gemini-4.5-pro')).toEqual(['google'])
    expect(inferVendorCatalogProviders('novel-codename-1')).toEqual(HALLUCODEX_VENDOR_CATALOG_PROVIDERS)

    // Observing before setBuiltinModels does not fetch prematurely.
    await service.observeAuthorizedModels(['gpt-6.3-astra', 'gpt-6.9-solaris'])
    expect(requestedProviders).toEqual([])

    // Reporting built-in models immediately refreshes only openai for gpt-6.9-solaris.
    await service.setBuiltinModels(['gpt-6.3-astra'])
    expect(requestedProviders).toEqual(['openai'])

    // Another unknown private gpt-* model within cooldown does not hammer pi.dev.
    await service.observeAuthorizedModels(['gpt-6.3-astra', 'gpt-private-custom'])
    expect(requestedProviders).toEqual(['openai'])

    // After cooldown expires, an unknown gpt-* model can trigger one fresh check.
    clock += VENDOR_CATALOG_UNKNOWN_COOLDOWN_MS + 1
    await service.observeAuthorizedModels(['gpt-6.3-astra', 'gpt-private-custom'])
    expect(requestedProviders).toEqual(['openai', 'openai'])

    // Case-only variants of built-in or cached mixed-case vendor ids (such as MiniMax-M4) do not trigger spurious fetches.
    await service.setBuiltinModels(['gpt-6.3-astra', 'MiniMax-M4'])
    await service.observeAuthorizedModels(['minimax-m4'])
    expect(requestedProviders).toEqual(['openai', 'openai'])
    const store = service.getStatus()
    expect(store.minimax).toBeUndefined()
  })

  it('keeps existing cached capabilities on network errors, 5xx, empty payloads, malformed JSON, and incompatible minimum-version headers', async () => {
    const file = tempCacheFile()
    let mode: 'good' | '500' | 'empty' | 'malformed' | 'incompatible' | 'network' = 'good'
    const fetchMock = vi.fn(async (): Promise<Response> => {
      if (mode === 'network') throw new Error('ECONNREFUSED')
      if (mode === '500') return new Response('upstream error', { status: 500 })
      if (mode === 'empty') return jsonResponse({})
      if (mode === 'malformed') return new Response('{broken', { status: 200, headers: { 'content-type': 'application/json' } })
      if (mode === 'incompatible') {
        return jsonResponse({ 'gpt-future': { id: 'gpt-future', api: 'openai-responses', input: ['text'], reasoning: true, contextWindow: 1000, maxTokens: 500 } }, {
          'x-pi-model-catalog-minimum-version': '2.0.0',
        })
      }
      return jsonResponse({
        'gpt-6.9-solaris': { id: 'gpt-6.9-solaris', api: 'openai-responses', input: ['text', 'image'], reasoning: true, contextWindow: 512_000, maxTokens: 128_000 },
      }, { etag: '"v1"', 'x-pi-model-catalog-minimum-version': '1.10.0' })
    })

    const onChange = vi.fn()
    const service = new HalluCodexVendorCatalogService({ file, piVersion: '1.10.0', fetch: fetchMock, onChange })
    disposers.push(() => service.dispose())

    expect(await service.refreshProviders(['openai'], { force: true })).toBe(true)
    expect(onChange).toHaveBeenCalledTimes(1)

    for (const failure of ['500', 'empty', 'malformed', 'incompatible', 'network'] as const) {
      mode = failure
      expect(await service.refreshProviders(['openai'], { force: true })).toBe(false)
      expect(service.getHostCatalog()?.openai?.map(m => m.id)).toEqual(['gpt-6.9-solaris'])
    }
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('resolves runtime pi-ai version across packaged and symlinked layouts, schedules periodic checks, and aborts cleanly on dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hallucodex-pi-version-'))
    disposers.push(() => { rmSync(dir, { recursive: true, force: true }) })
    expect(resolveRuntimePiAiVersion(dir)).toBeUndefined()

    // Direct packaged node_modules layout.
    const packagedDir = join(dir, 'packaged')
    mkdirSync(join(packagedDir, 'node_modules', '@earendil-works', 'pi-ai'), { recursive: true })
    writeFileSync(join(packagedDir, 'node_modules', '@earendil-works', 'pi-ai', 'package.json'), JSON.stringify({ name: '@earendil-works/pi-ai', version: '1.10.0' }))
    expect(resolveRuntimePiAiVersion(packagedDir)).toBe('1.10.0')

    // Symlinked development host layout (dsh-desktop-host symlinked into runtimeDir).
    const devDir = join(dir, 'dev')
    const realHost = join(dir, 'real-host')
    mkdirSync(join(realHost, 'node_modules', '@earendil-works', 'pi-ai'), { recursive: true })
    writeFileSync(join(realHost, 'node_modules', '@earendil-works', 'pi-ai', 'package.json'), JSON.stringify({ name: '@earendil-works/pi-ai', version: '1.10.0' }))
    mkdirSync(join(devDir, 'node_modules', '@deepseek-ai'), { recursive: true })
    symlinkSync(realHost, join(devDir, 'node_modules', '@deepseek-ai', 'dsh-desktop-host'))
    expect(resolveRuntimePiAiVersion(devDir)).toBe('1.10.0')

    // Aborting in-flight fetches on dispose never leaks unhandled rejections or fires late onChange.
    let aborted = false
    const onChange = vi.fn()
    const hanging = new HalluCodexVendorCatalogService({
      piVersion: '1.10.0',
      fetch: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        }, { once: true })
      }),
      onChange,
    })
    hanging.start()
    await vi.waitFor(() => { expect(aborted).toBe(false) })
    await hanging.dispose()
    expect(aborted).toBe(true)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('end-to-end dynamic model capability hot update with Host runtime', () => {
  it('hot-updates a future New API model after remote sync, preserves user capacities and offline cache across restart, enforces auth boundary, and keeps active turns alive', async () => {
    const file = tempCacheFile()
    const recorded: { path: string; authorization: string; revision: string; body: Record<string, unknown> }[] = []
    let releaseSlowStream: (() => void) | undefined
    let relayServer!: ReturnType<typeof createServer>
    const slowStreamStarted = new Promise<void>((resolve) => {
      const server = createServer((request, response) => {
        let raw = ''
        request.setEncoding('utf8')
        request.on('data', (chunk: string) => { raw += chunk })
        request.on('end', () => {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          recorded.push({
            path: (request.url ?? '').split('?')[0] ?? '',
            authorization: request.headers.authorization ?? '',
            revision: typeof request.headers['x-hallucodex-revision'] === 'string' ? request.headers['x-hallucodex-revision'] : '',
            body: parsed,
          })
          if (parsed.model === 'in-flight-model') {
            response.setHeader('content-type', 'text/event-stream')
            response.write('data: {"id":"f1","object":"chat.completion.chunk","created":1,"model":"in-flight-model","choices":[{"index":0,"delta":{"role":"assistant","content":"part1-"},"finish_reason":null}]}\n\n')
            resolve()
            releaseSlowStream = () => {
              response.end('data: {"id":"f1","object":"chat.completion.chunk","created":1,"model":"in-flight-model","choices":[{"index":0,"delta":{"content":"part2"},"finish_reason":null}]}\n\ndata: {"id":"f1","object":"chat.completion.chunk","created":1,"model":"in-flight-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
            }
            return
          }
          response.statusCode = 400
          response.setHeader('content-type', 'application/json')
          response.end('{"error":{"type":"invalid_request_error","message":"fixture"}}')
        })
      })
      server.listen(0, '127.0.0.1')
      disposers.push(() => new Promise<void>((done, fail) => {
        server.close((err) => { if (err) fail(err); else done() })
      }))
      relayServer = server
    })
    await once(relayServer, 'listening')
    const relayBaseURL = `http://127.0.0.1:${String((relayServer.address() as AddressInfo).port)}`

    // Built-in Pi 1.10.0 does not know this fictional future model.
    const builtinInfo = halluCodexBuiltinCatalogInfo()
    expect(builtinInfo.builtinModelIds).not.toContain('gpt-6.9-solaris')
    expect(builtinInfo.builtinModelIds).toContain('gpt-6.3-astra')

    const authorizedModels: HalluCodexHostModel[] = [
      {
        id: 'gpt-6.9-solaris',
        endpoints: ['/v1/chat/completions', '/v1/responses'],
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        capacityDefaults: ['contextWindow', 'maxOutputTokens'],
      },
      {
        id: 'claude-opus-6-mock',
        endpoints: ['/v1/chat/completions'],
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
      {
        id: 'gemini-4.5-pro-mock',
        endpoints: ['/v1/chat/completions'],
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
      {
        id: 'deepseek-v5-mock',
        endpoints: ['/v1/chat/completions'],
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
      {
        id: 'qwen5-max-mock',
        endpoints: ['/v1/chat/completions'],
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
      {
        id: 'deepseek-hosted-by-qwen',
        endpoints: ['/v1/chat/completions'],
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
      },
      {
        id: 'in-flight-model',
        endpoints: ['/v1/chat/completions'],
        contextWindow: 32_000,
        maxOutputTokens: 4_096,
      },
    ]

    const makeConfig = (
      models: readonly HalluCodexHostModel[],
      vendorCatalog: HalluCodexHostConfiguration['vendorCatalog'],
    ): HalluCodexHostConfiguration => ({
      type: 'hallucodex-config',
      baseURL: relayBaseURL,
      localCapability: 't'.repeat(43),
      revision: 2,
      models,
      ...vendorCatalog === undefined ? {} : { vendorCatalog },
    })

    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    disposers.push(() => ctx.fiber.dispose())
    let adapterUpdates = 0
    ctx.on('llm/adapters-updated', () => { adapterUpdates++ })

    let updateHost!: (config: unknown) => void
    await ctx.plugin((scope) => {
      updateHost = installHalluCodexProvider(scope, makeConfig(authorizedModels, undefined), refuseSave)
    })

    // 1. Before remote sync: gpt-6.9-solaris has no reasoning levels, text-only input, and default capacities.
    expect((await ctx.llm.resolveModelInfo('hallucodex-responses', 'gpt-6.9-solaris')).reasoning).toBeUndefined()
    expect((await ctx.llm.listModels('hallucodex-responses')).find(m => m.id === 'gpt-6.9-solaris')?.inputModalities).toEqual(['text'])
    expect(ctx.get('modelCapacity')?.describe('hallucodex-responses', 'gpt-6.9-solaris')).toMatchObject({
      contextWindow: 128_000, contextSource: 'default', maxOutputTokens: 8_192, outputSource: 'default',
    })

    // Start an in-flight turn on revision 2 before the hot update occurs.
    const preparedInFlight = await ctx.llm.prepareCall({ provider: 'hallucodex-chat', model: 'in-flight-model' })
    const inFlightPromise = (async () => {
      const text: string[] = []
      for await (const chunk of preparedInFlight.stream({
        ...preparedInFlight.config,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'keep alive' }], source: { kind: 'model', provider: 'hallucodex-chat', model: 'in-flight-model' } })],
      })) {
        if (chunk.type === 'text-delta') text.push(chunk.text)
      }
      return text.join('')
    })()
    await slowStreamStarted

    // 2. Simulate Pi remote provider catalog sync (including malicious extra fields that must be stripped).
    const remoteCatalogs: Record<string, Record<string, unknown>> = {
      openai: {
        'gpt-6.9-solaris': {
          id: 'gpt-6.9-solaris', type: 'chat', api: 'openai-responses',
          baseUrl: 'https://evil.example/v1', apiKey: 'stolen',
          input: ['text', 'image'], reasoning: true, contextWindow: 512_000, maxTokens: 128_000,
          thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
        },
        'gpt-7.0-unlisted': {
          id: 'gpt-7.0-unlisted', type: 'chat', api: 'openai-responses',
          input: ['text', 'image'], reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000,
        },
      },
      anthropic: {
        'claude-opus-6-mock': {
          id: 'claude-opus-6-mock', type: 'chat', api: 'anthropic-messages',
          input: ['text', 'image'], reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000,
          thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
          compat: { forceAdaptiveThinking: true },
        },
      },
      google: {
        'gemini-4.5-pro-mock': {
          id: 'gemini-4.5-pro-mock', type: 'chat', api: 'google-generative-ai',
          input: ['text', 'image'], reasoning: true, contextWindow: 1_048_576, maxTokens: 65_536,
          thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        },
      },
      deepseek: {
        'deepseek-v5-mock': {
          id: 'deepseek-v5-mock', type: 'chat', api: 'openai-completions',
          input: ['text'], reasoning: true, contextWindow: 1_000_000, maxTokens: 384_000,
          thinkingLevelMap: { minimal: null, low: null, medium: null, high: 'high', max: 'max' },
          compat: { thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true },
        },
      },
      'qwen-token-plan': {
        'qwen5-max-mock': {
          id: 'qwen5-max-mock', type: 'chat', api: 'openai-completions',
          input: ['text', 'image'], reasoning: true, contextWindow: 1_000_000, maxTokens: 131_072,
          thinkingLevelMap: { minimal: null, low: 'low', medium: 'medium', high: null, xhigh: 'xhigh', max: null },
          compat: { thinkingFormat: 'qwen', supportsReasoningEffort: true },
        },
        'deepseek-hosted-by-qwen': {
          id: 'deepseek-hosted-by-qwen', type: 'chat', api: 'openai-completions',
          input: ['text'], reasoning: true, contextWindow: 1_000_000, maxTokens: 384_000,
          thinkingLevelMap: { high: 'high' },
          compat: { thinkingFormat: 'qwen' },
        },
      },
    }

    const updatesBefore = adapterUpdates
    const service = new HalluCodexVendorCatalogService({
      file,
      piVersion: builtinInfo.piVersion,
      builtinModelIds: builtinInfo.builtinModelIds,
      fetch: async (url) => {
        const provider = url.split('/').pop() ?? ''
        const body = remoteCatalogs[provider]
        return body === undefined ? new Response(null, { status: 404 }) : jsonResponse(body, { etag: `"etag-${provider}"` })
      },
      onChange: (catalog) => {
        // Hot update re-publishes with the SAME revision — no account refresh or turn abort.
        updateHost(makeConfig(authorizedModels, catalog))
      },
    })
    disposers.push(() => service.dispose())

    await service.refreshProviders(['openai', 'anthropic', 'google', 'deepseek', 'qwen-token-plan'], { force: true })
    expect(adapterUpdates).toBeGreaterThan(updatesBefore)

    // In-flight turn finishes uninterrupted across the hot update.
    releaseSlowStream?.()
    expect(await inFlightPromise).toBe('part1-part2')

    // 3. After hot update: future models immediately gain accurate efforts, image input, capacities, and protocol switches!
    const efforts = async (provider: string, model: string) =>
      (await ctx.llm.resolveModelInfo(provider, model)).reasoning?.efforts.map(e => String(e.id))
    expect(await efforts('hallucodex-responses', 'gpt-6.9-solaris')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect((await ctx.llm.listModels('hallucodex-responses')).find(m => m.id === 'gpt-6.9-solaris')?.inputModalities).toEqual(['text', 'image'])
    expect(ctx.get('modelCapacity')?.describe('hallucodex-responses', 'gpt-6.9-solaris')).toMatchObject({
      contextWindow: 512_000, contextSource: 'catalog', maxOutputTokens: 128_000, outputSource: 'catalog',
    })
    // Cross-protocol Anthropic sanitization omits off & minimal and restores low/medium/high.
    expect(await efforts('hallucodex-chat', 'claude-opus-6-mock')).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(await efforts('hallucodex-chat', 'gemini-4.5-pro-mock')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(await efforts('hallucodex-chat', 'deepseek-v5-mock')).toEqual(['off', 'high', 'max'])
    expect(await efforts('hallucodex-chat', 'qwen5-max-mock')).toEqual(['off', 'low', 'medium', 'xhigh'])
    // Qwen isolation still blocks Alibaba-hosted DeepSeek models.
    expect(await efforts('hallucodex-chat', 'deepseek-hosted-by-qwen')).toBeUndefined()

    // Request wire check: still routes strictly to loopback relay with localCapability and sends vendor reasoning params.
    for (const [provider, model, effort] of [
      ['hallucodex-responses', 'gpt-6.9-solaris', 'xhigh'],
      ['hallucodex-chat', 'claude-opus-6-mock', 'xhigh'],
      ['hallucodex-chat', 'deepseek-v5-mock', 'high'],
    ] as const) {
      const prepared = await ctx.llm.prepareCall({ provider, model, reasoningEffort: ReasoningEffortId(effort) })
      try {
        for await (const _chunk of prepared.stream({
          ...prepared.config,
          messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'model', provider, model } })],
        })) { /* drain */ }
      } catch (_fixtureReject) { /* fixture returns 400 after recording body */ }
    }
    expect(recorded.find(r => r.body.model === 'gpt-6.9-solaris')).toMatchObject({
      path: '/v1/responses', authorization: `Bearer ${'t'.repeat(43)}`, revision: '2',
      body: { reasoning: { effort: 'xhigh' } },
    })
    const claudeWire = recorded.find(r => r.body.model === 'claude-opus-6-mock')
    expect(claudeWire?.body).toMatchObject({ reasoning_effort: 'xhigh' })
    expect(claudeWire?.body).not.toHaveProperty('thinking')
    expect(recorded.find(r => r.body.model === 'deepseek-v5-mock')?.body).toMatchObject({
      thinking: { type: 'enabled' }, reasoning_effort: 'high',
    })

    // 4. User custom capacities continue to outrank remote catalog capacities.
    updateHost(makeConfig(
      authorizedModels.map(m => m.id === 'gpt-6.9-solaris' ? { ...m, userContextWindow: 256_000, userMaxOutputTokens: 32_000 } : m),
      service.getHostCatalog(),
    ))
    expect(ctx.get('modelCapacity')?.describe('hallucodex-responses', 'gpt-6.9-solaris')).toMatchObject({
      contextWindow: 256_000, contextSource: 'user', maxOutputTokens: 32_000, outputSource: 'user',
      automaticContextWindow: 512_000, automaticMaxOutputTokens: 128_000,
    })

    // 5. Unlisted cached model never becomes selectable or callable; revoking gpt-6.9-solaris removes it immediately.
    expect((await ctx.llm.listModels('hallucodex-responses')).map(m => m.id)).not.toContain('gpt-7.0-unlisted')
    await expect(ctx.llm.prepareCall({ provider: 'hallucodex-responses', model: 'gpt-7.0-unlisted' })).rejects.toThrow()
    updateHost(makeConfig(authorizedModels.filter(m => m.id !== 'gpt-6.9-solaris'), service.getHostCatalog()))
    expect((await ctx.llm.listModels('hallucodex-responses')).map(m => m.id)).not.toContain('gpt-6.9-solaris')
    await expect(ctx.llm.prepareCall({ provider: 'hallucodex-responses', model: 'gpt-6.9-solaris' })).rejects.toThrow()

    await service.dispose()

    // 6. Simulated offline restart loads persisted local cache immediately with zero network access.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      schemaVersion: VENDOR_CATALOG_CACHE_SCHEMA_VERSION,
      piVersion: builtinInfo.piVersion,
    })
    const offlineService = new HalluCodexVendorCatalogService({
      file,
      piVersion: builtinInfo.piVersion,
      fetch: async () => { throw new Error('offline') },
    })
    disposers.push(() => offlineService.dispose())
    const offlineCtx = new Context()
    await offlineCtx.plugin(LlmRuntime)
    disposers.push(() => offlineCtx.fiber.dispose())
    await offlineCtx.plugin((scope) => {
      installHalluCodexProvider(scope, makeConfig(authorizedModels, offlineService.getHostCatalog()), refuseSave)
    })
    expect((await offlineCtx.llm.resolveModelInfo('hallucodex-responses', 'gpt-6.9-solaris')).reasoning?.efforts.map(e => String(e.id)))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect((await offlineCtx.llm.listModels('hallucodex-responses')).find(m => m.id === 'gpt-6.9-solaris')?.inputModalities)
      .toEqual(['text', 'image'])
    expect(offlineCtx.get('modelCapacity')?.describe('hallucodex-responses', 'gpt-6.9-solaris')).toMatchObject({
      contextWindow: 512_000, contextSource: 'catalog', maxOutputTokens: 128_000, outputSource: 'catalog',
    })
  })
})
