/** Private native-to-Host model publication; no upstream account credentials enter the Host. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { resolveImageAttachmentAccess, type AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '@deepseek-ai/dsh-llm-pi-ai/profiles'
import type { PiAiModality, PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import type { AnthropicMessagesCompat, Api, ChatTemplateKwargValue, KnownApi, Model, OpenAICompletionsCompat, ThinkingLevelMap, ThinkingTokenBudgetField } from '@earendil-works/pi-ai'
import { getBuiltinModels, getBuiltinProviders, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ModelCapacity, ModelCapacityRequest, ModelCapacitySource } from '@deepseek-ai/dsh-api-settings-controller/types'

/** Capacity fields of a relayed model. */
export type HalluCodexCapacityField = 'contextWindow' | 'maxOutputTokens'

/** Native authenticated catalog entry with the user's own capacities for it. */
export interface HalluCodexHostModel {
  readonly id: string
  readonly endpoints: readonly string[]
  /** Server-published context window; absent when the server publishes none. */
  readonly contextWindow?: number
  /** Server-published output limit; absent when the server publishes none. */
  readonly maxOutputTokens?: number
  /** Server-published capacities that are server defaults rather than model metadata. */
  readonly capacityDefaults?: readonly HalluCodexCapacityField[]
  /** Context window the user set for this model on this server. */
  readonly userContextWindow?: number
  /** Output limit the user set for this model on this server. */
  readonly userMaxOutputTokens?: number
}

/**
 * Host-to-main request to replace the user's capacities of one model on the signed-in server; null restores the
 * automatic value. The main process answers with the same type and request id, and an error when it refuses or cannot
 * save, after it has sent the configuration that applies the change.
 */
export interface HalluCodexCapacityRequest {
  readonly type: 'hallucodex-set-capacity'
  readonly requestId: number
  readonly model: string
  readonly contextWindow: number | null
  readonly maxOutputTokens: number | null
}

/**
 * Saves the user's capacities of one model through the main process.
 * @param model - model id from the applied configuration.
 * @param contextWindow - positive context window, or null for the automatic value.
 * @param maxOutputTokens - positive output limit, or null for the automatic value.
 * @returns settles after the configuration that applies the change has been delivered; rejects when it is refused.
 */
export type HalluCodexCapacitySaver = (model: string, contextWindow: number | null, maxOutputTokens: number | null) => Promise<void>

/** Vendor-run pi-ai catalog providers whose model capabilities HalluCodex resolves. */
export type HalluCodexVendorCatalogProvider =
  | 'anthropic' | 'openai' | 'xai' | 'meta' | 'deepseek' | 'moonshotai' | 'kimi-coding'
  | 'zai' | 'minimax' | 'xiaomi' | 'ant-ling' | 'qwen-token-plan' | 'google'

/** Reasoning-only compatibility switches allowed from a vendor catalog entry. */
export interface HalluCodexVendorReasoningCompat {
  readonly forceAdaptiveThinking?: boolean | undefined
  readonly allowEmptySignature?: boolean | undefined
  readonly thinkingFormat?: OpenAICompletionsCompat['thinkingFormat']
  readonly supportsReasoningEffort?: boolean | undefined
  readonly supportsDeveloperRole?: boolean | undefined
  readonly requiresReasoningContentOnAssistantMessages?: boolean | undefined
  readonly requiresThinkingAsText?: boolean | undefined
  readonly chatTemplateKwargs?: OpenAICompletionsCompat['chatTemplateKwargs']
  readonly chatTemplateArgs?: OpenAICompletionsCompat['chatTemplateArgs']
  readonly supportsThinkingTokenBudget?: boolean | undefined
  readonly thinkingTokenBudgetField?: OpenAICompletionsCompat['thinkingTokenBudgetField']
}

/** Validated capability-only model metadata from one official Pi vendor catalog. */
export interface HalluCodexVendorCatalogModel {
  readonly id: string
  readonly api: Api
  readonly input: readonly ('text' | 'image')[]
  readonly reasoning: boolean
  readonly contextWindow: number
  readonly maxTokens: number
  readonly thinkingLevelMap?: ThinkingLevelMap
  readonly compat?: HalluCodexVendorReasoningCompat
}

/** Cached Pi vendor catalog overlay grouped by vendor provider id. */
export type HalluCodexVendorCatalog = Readonly<Partial<Record<HalluCodexVendorCatalogProvider, readonly HalluCodexVendorCatalogModel[]>>>

/** Runtime bundled pi-ai version and vendor-visible built-in model ids reported to the main process. */
export interface HalluCodexBuiltinCatalogInfo {
  readonly piVersion: string
  readonly builtinModelIds: readonly string[]
}

/** Main-to-Host private message. localCapability grants only access to this process's limited loopback relay. */
export interface HalluCodexHostConfiguration {
  readonly type: 'hallucodex-config'
  readonly baseURL: string
  readonly localCapability: string
  readonly revision: number
  readonly models: readonly HalluCodexHostModel[]
  /** Optional validated capability-only Pi vendor catalog overlay, merged ahead of bundled pi-ai. */
  readonly vendorCatalog?: HalluCodexVendorCatalog
}

const routes = [
  { id: 'hallucodex-chat', name: 'HalluCodex Chat', endpoint: '/v1/chat/completions', api: 'openai-completions' },
  { id: 'hallucodex-responses', name: 'HalluCodex Responses', endpoint: '/v1/responses', api: 'openai-responses' },
  { id: 'hallucodex-anthropic', name: 'HalluCodex Messages', endpoint: '/v1/messages', api: 'anthropic-messages' },
] as const

const isCapacityField = (value: unknown): value is HalluCodexCapacityField => value === 'contextWindow' || value === 'maxOutputTokens'

const MAX_VENDOR_CATALOG_MODELS_PER_PROVIDER = 2000
const MAX_VENDOR_CAPACITY = 100_000_000
const VENDOR_CATALOG_PROVIDERS: readonly HalluCodexVendorCatalogProvider[] = [
  'anthropic', 'openai', 'xai', 'meta', 'deepseek', 'moonshotai', 'kimi-coding',
  'zai', 'minimax', 'xiaomi', 'ant-ling', 'qwen-token-plan', 'google',
]
const VENDOR_CATALOG_PROVIDER_SET: ReadonlySet<string> = new Set(VENDOR_CATALOG_PROVIDERS)
const KNOWN_VENDOR_APIS: ReadonlySet<string> = new Set<KnownApi>([
  'openai-completions', 'mistral-conversations', 'openai-responses', 'azure-openai-responses',
  'openai-codex-responses', 'anthropic-messages', 'bedrock-converse-stream', 'google-generative-ai',
  'google-vertex', 'google-interactions', 'pi-messages',
])
const THINKING_LEVEL_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const THINKING_FORMATS: ReadonlySet<string> = new Set<NonNullable<OpenAICompletionsCompat['thinkingFormat']>>([
  'ant-ling', 'baseten', 'chat-template', 'deepseek', 'openai', 'openrouter',
  'qwen', 'qwen-chat-template', 'string-thinking', 'together', 'zai',
])
const THINKING_BUDGET_FIELDS: ReadonlySet<string> = new Set<ThinkingTokenBudgetField>([
  'thinking_budget', 'thinking_budget_tokens', 'thinking_token_budget',
])
const CHAT_TEMPLATE_VARS: ReadonlySet<string> = new Set(['thinking.budget', 'thinking.effort', 'thinking.enabled'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isVendorCatalogProvider(value: string): value is HalluCodexVendorCatalogProvider {
  return VENDOR_CATALOG_PROVIDER_SET.has(value)
}

function isKnownVendorApi(value: string): value is KnownApi {
  return KNOWN_VENDOR_APIS.has(value)
}

function isThinkingFormat(value: string): value is NonNullable<OpenAICompletionsCompat['thinkingFormat']> {
  return THINKING_FORMATS.has(value)
}

function isThinkingBudgetField(value: string): value is ThinkingTokenBudgetField {
  return THINKING_BUDGET_FIELDS.has(value)
}

function invalidVendorCatalog(): never {
  throw /* plain-error: IPC configuration validation fails closed on malformed vendor capability data. */ new Error('hallucodex Host: invalid vendor catalog')
}

function parseChatTemplateKwargs(value: unknown): Record<string, ChatTemplateKwargValue> {
  if (!isRecord(value)) invalidVendorCatalog()
  const entries = Object.entries(value)
  if (entries.length > 32) invalidVendorCatalog()
  const parsed: Record<string, ChatTemplateKwargValue> = {}
  for (const [key, entry] of entries) {
    if (key.length < 1 || key.length > 64 || /[\u0000-\u001f\u007f]/u.test(key) || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      invalidVendorCatalog()
    }
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean' || (typeof entry === 'number' && Number.isFinite(entry))) {
      parsed[key] = entry
      continue
    }
    if (!isRecord(entry)) invalidVendorCatalog()
    const variable = entry.$var
    const omitWhenOff = entry.omitWhenOff
    if (typeof variable !== 'string' || !CHAT_TEMPLATE_VARS.has(variable)
      || (omitWhenOff !== undefined && typeof omitWhenOff !== 'boolean')) {
      invalidVendorCatalog()
    }
    const typedVar = variable === 'thinking.budget'
      ? 'thinking.budget'
      : variable === 'thinking.effort'
        ? 'thinking.effort'
        : 'thinking.enabled'
    parsed[key] = omitWhenOff === undefined ? { $var: typedVar } : { $var: typedVar, omitWhenOff }
  }
  return parsed
}

function parseVendorThinkingLevelMap(value: unknown): ThinkingLevelMap {
  if (!isRecord(value)) invalidVendorCatalog()
  const allowed = new Set<string>(THINKING_LEVEL_KEYS)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalidVendorCatalog()
  }
  const map: ThinkingLevelMap = {}
  for (const key of THINKING_LEVEL_KEYS) {
    const level = value[key]
    if (level === undefined) continue
    if (level !== null && (typeof level !== 'string' || level.length < 1 || level.length > 64 || /[\u0000-\u001f\u007f]/u.test(level))) {
      invalidVendorCatalog()
    }
    map[key] = level
  }
  return map
}

function parseVendorReasoningCompat(api: KnownApi, value: unknown): HalluCodexVendorReasoningCompat | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) invalidVendorCatalog()
  if (api === 'anthropic-messages') {
    const { forceAdaptiveThinking, allowEmptySignature } = value
    if ((forceAdaptiveThinking !== undefined && typeof forceAdaptiveThinking !== 'boolean')
      || (allowEmptySignature !== undefined && typeof allowEmptySignature !== 'boolean')) {
      invalidVendorCatalog()
    }
    const compat: HalluCodexVendorReasoningCompat = {
      ...forceAdaptiveThinking === undefined ? {} : { forceAdaptiveThinking },
      ...allowEmptySignature === undefined ? {} : { allowEmptySignature },
    }
    return Object.keys(compat).length === 0 ? undefined : compat
  }
  if (api === 'openai-completions') {
    const {
      thinkingFormat, supportsReasoningEffort, supportsDeveloperRole, requiresReasoningContentOnAssistantMessages,
      requiresThinkingAsText, chatTemplateKwargs, chatTemplateArgs, supportsThinkingTokenBudget, thinkingTokenBudgetField,
    } = value
    if ((thinkingFormat !== undefined && (typeof thinkingFormat !== 'string' || !isThinkingFormat(thinkingFormat)))
      || (supportsReasoningEffort !== undefined && typeof supportsReasoningEffort !== 'boolean')
      || (supportsDeveloperRole !== undefined && typeof supportsDeveloperRole !== 'boolean')
      || (requiresReasoningContentOnAssistantMessages !== undefined && typeof requiresReasoningContentOnAssistantMessages !== 'boolean')
      || (requiresThinkingAsText !== undefined && typeof requiresThinkingAsText !== 'boolean')
      || (supportsThinkingTokenBudget !== undefined && typeof supportsThinkingTokenBudget !== 'boolean')
      || (thinkingTokenBudgetField !== undefined && (typeof thinkingTokenBudgetField !== 'string' || !isThinkingBudgetField(thinkingTokenBudgetField)))) {
      invalidVendorCatalog()
    }
    const compat: HalluCodexVendorReasoningCompat = {
      ...thinkingFormat === undefined ? {} : { thinkingFormat },
      ...supportsReasoningEffort === undefined ? {} : { supportsReasoningEffort },
      ...supportsDeveloperRole === undefined ? {} : { supportsDeveloperRole },
      ...requiresReasoningContentOnAssistantMessages === undefined ? {} : { requiresReasoningContentOnAssistantMessages },
      ...requiresThinkingAsText === undefined ? {} : { requiresThinkingAsText },
      ...chatTemplateKwargs === undefined ? {} : { chatTemplateKwargs: parseChatTemplateKwargs(chatTemplateKwargs) },
      ...chatTemplateArgs === undefined ? {} : { chatTemplateArgs: parseChatTemplateKwargs(chatTemplateArgs) },
      ...supportsThinkingTokenBudget === undefined ? {} : { supportsThinkingTokenBudget },
      ...thinkingTokenBudgetField === undefined ? {} : { thinkingTokenBudgetField },
    }
    return Object.keys(compat).length === 0 ? undefined : compat
  }
  return undefined
}

function parseVendorCatalog(value: unknown): HalluCodexVendorCatalog | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) invalidVendorCatalog()
  const result: Partial<Record<HalluCodexVendorCatalogProvider, HalluCodexVendorCatalogModel[]>> = {}
  for (const [provider, rawModels] of Object.entries(value)) {
    if (!isVendorCatalogProvider(provider) || !Array.isArray(rawModels) || rawModels.length > MAX_VENDOR_CATALOG_MODELS_PER_PROVIDER) {
      invalidVendorCatalog()
    }
    const models: HalluCodexVendorCatalogModel[] = []
    const seen = new Set<string>()
    for (const raw of rawModels) {
      if (!isRecord(raw)) invalidVendorCatalog()
      const { id, api, input, reasoning, contextWindow, maxTokens, thinkingLevelMap, compat } = raw
      if (typeof id !== 'string' || id.length < 1 || id.length > 512 || /[\u0000-\u001f\u007f]/u.test(id) || seen.has(id)
        || typeof api !== 'string' || !isKnownVendorApi(api)
        || !Array.isArray(input) || input.length < 1 || input.length > 2
        || !input.every((modality: unknown): modality is 'text' | 'image' => modality === 'text' || modality === 'image')
        || !input.includes('text')
        || typeof reasoning !== 'boolean'
        || typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow < 1 || contextWindow > MAX_VENDOR_CAPACITY
        || typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > MAX_VENDOR_CAPACITY) {
        invalidVendorCatalog()
      }
      seen.add(id)
      const modalities: ('text' | 'image')[] = input.includes('image') ? ['text', 'image'] : ['text']
      const parsedLevels = thinkingLevelMap === undefined ? undefined : parseVendorThinkingLevelMap(thinkingLevelMap)
      const parsedCompat = parseVendorReasoningCompat(api, compat)
      models.push({
        id, api, input: modalities, reasoning, contextWindow, maxTokens,
        ...parsedLevels === undefined ? {} : { thinkingLevelMap: parsedLevels },
        ...parsedCompat === undefined ? {} : { compat: parsedCompat },
      })
    }
    if (models.length > 0) result[provider] = models
  }
  return Object.keys(result).length === 0 ? undefined : result
}

/**
 * Read one optional token count of an untrusted model entry.
 * @param model - entry object.
 * @param field - property name.
 * @returns the positive safe integer, or undefined when the property is absent.
 */
function capacityField(model: object, field: string): number | undefined {
  const value: unknown = Reflect.get(model, field)
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('hallucodex Host: invalid model capacity')
  return value
}

/**
 * Validate a main-process IPC configuration before it can change model routing.
 * @param value - untrusted process message.
 * @returns a detached configuration with bounded local credentials and model data.
 */
export function parseHalluCodexHostConfiguration(value: unknown): HalluCodexHostConfiguration {
  if (typeof value !== 'object' || value === null || !('type' in value) || value.type !== 'hallucodex-config'
    || !('baseURL' in value) || typeof value.baseURL !== 'string'
    || !('localCapability' in value) || typeof value.localCapability !== 'string'
    || !/^[A-Za-z0-9_-]{43,128}$/u.test(value.localCapability)
    || !('revision' in value) || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !('models' in value) || !Array.isArray(value.models) || value.models.length > 10_000) {
    throw new Error('hallucodex Host: invalid native configuration')
  }
  const url = new URL(value.baseURL)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash || url.origin !== value.baseURL) {
    throw new Error('hallucodex Host: relay must use exact numeric loopback')
  }
  const models: HalluCodexHostModel[] = []
  const seen = new Set<string>()
  for (const raw of value.models) {
    const model: unknown = raw
    if (typeof model !== 'object' || model === null || !('id' in model) || typeof model.id !== 'string'
      || model.id.length < 1 || model.id.length > 512 || /[\u0000-\u001f\u007f]/u.test(model.id)
      || !('endpoints' in model) || !Array.isArray(model.endpoints)
      || !model.endpoints.every((endpoint: unknown) => typeof endpoint === 'string' && routes.some(route => route.endpoint === endpoint))) {
      throw new Error('hallucodex Host: invalid model metadata')
    }
    if (seen.has(model.id)) throw new Error('hallucodex Host: duplicate model')
    seen.add(model.id)
    const contextWindow = capacityField(model, 'contextWindow')
    const maxOutputTokens = capacityField(model, 'maxOutputTokens')
    const userContextWindow = capacityField(model, 'userContextWindow')
    const userMaxOutputTokens = capacityField(model, 'userMaxOutputTokens')
    const defaults: unknown = Reflect.get(model, 'capacityDefaults')
    if ((contextWindow !== undefined && maxOutputTokens !== undefined && maxOutputTokens > contextWindow)
      || (userContextWindow !== undefined && userMaxOutputTokens !== undefined && userMaxOutputTokens > userContextWindow)
      || (defaults !== undefined && (!Array.isArray(defaults) || defaults.length > 2 || new Set(defaults).size !== defaults.length
        || !defaults.every((field: unknown) => field === 'contextWindow' || field === 'maxOutputTokens')))) {
      throw new Error('hallucodex Host: invalid model capacity')
    }
    models.push({
      id: model.id, endpoints: model.endpoints.map((endpoint: string) => endpoint),
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxOutputTokens === undefined ? {} : { maxOutputTokens },
      ...Array.isArray(defaults) && defaults.length > 0 ? { capacityDefaults: defaults.filter(isCapacityField) } : {},
      ...userContextWindow === undefined ? {} : { userContextWindow },
      ...userMaxOutputTokens === undefined ? {} : { userMaxOutputTokens },
    })
  }
  const vendorCatalog = parseVendorCatalog(Reflect.get(value, 'vendorCatalog'))
  return {
    type: 'hallucodex-config', baseURL: url.origin, localCapability: value.localCapability, revision: value.revision, models,
    ...vendorCatalog === undefined ? {} : { vendorCatalog },
  }
}

/**
 * pi-ai catalog providers run by the vendor that makes their models, in lookup order, each limited to its own models
 * when it also hosts other vendors'. Gateway catalogs are excluded: their reasoning wire values target the gateway's
 * own API rather than the vendor behind the relay.
 */
type VendorReasoningCatalog = {
  readonly provider: HalluCodexVendorCatalogProvider & BuiltinProvider
  readonly ownModels?: RegExp
}

const REASONING_CATALOGS: readonly VendorReasoningCatalog[] = [
  { provider: 'anthropic' }, { provider: 'openai' }, { provider: 'xai' }, { provider: 'meta' }, { provider: 'deepseek' },
  { provider: 'moonshotai' }, { provider: 'kimi-coding' }, { provider: 'zai' }, { provider: 'minimax' }, { provider: 'xiaomi' },
  { provider: 'ant-ling' },
  // Alibaba's token plan also serves DeepSeek, GLM, Kimi and MiniMax models with Alibaba's thinking parameters.
  { provider: 'qwen-token-plan', ownModels: /^qwen/u },
]

/**
 * pi-ai catalog providers whose models the relay serves through Chat Completions rather than their own protocol, each
 * limited to the models whose thinking New API's Gemini channels configure; those channels ignore a requested strength
 * for other models. They translate a Chat Completions `reasoning_effort` into the Gemini thinking level of the same
 * name, so these entries' effort levels apply on a Chat Completions route; their protocol switches do not.
 */
const CHAT_COMPLETIONS_REASONING_CATALOGS: readonly (VendorReasoningCatalog & { readonly ownModels: RegExp })[] = [
  { provider: 'google', ownModels: /^gemini-/u },
]

/** Gemini models that take a thinking budget, which their catalog entries give no levels for. */
const THINKING_BUDGET_MODELS = /^gemini-2\.5-/u

/**
 * Effort levels of {@link THINKING_BUDGET_MODELS}. New API turns `low`, `medium` and `high` into distinct thinking
 * budgets, and `minimal`, `xhigh` and `max` into one of those. There is no off level: pi-ai sends the off value for an
 * unselected effort as well, so an off level would turn off thinking that the model's default leaves on.
 */
const THINKING_BUDGET_LEVELS: ThinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null }

/** Anthropic Messages switches that decide how thinking is requested and replayed. */
const ANTHROPIC_REASONING_COMPAT = ['forceAdaptiveThinking', 'allowEmptySignature'] as const satisfies readonly (keyof AnthropicMessagesCompat)[]

/** Chat Completions switches that decide how thinking is requested and replayed, and which instruction role a reasoning model gets. */
const COMPLETIONS_REASONING_COMPAT = [
  'thinkingFormat', 'supportsReasoningEffort', 'supportsDeveloperRole', 'requiresReasoningContentOnAssistantMessages',
  'requiresThinkingAsText', 'chatTemplateKwargs', 'chatTemplateArgs', 'supportsThinkingTokenBudget', 'thinkingTokenBudgetField',
] as const satisfies readonly (keyof OpenAICompletionsCompat)[]

/** Lookup tables over {@link REASONING_CATALOGS} and {@link CHAT_COMPLETIONS_REASONING_CATALOGS} with optional overlay. */
interface VendorCatalogIndex {
  /** First vendor entry for each protocol and exact model id. */
  readonly models: ReadonlyMap<string, HalluCodexVendorCatalogModel>
  /** First vendor entry for each protocol and lowercased model id, used only when exact lookup misses. */
  readonly modelsLower: ReadonlyMap<string, HalluCodexVendorCatalogModel>
  /** Protocols of the vendor entries in each model name family. */
  readonly families: ReadonlyMap<string, ReadonlySet<string>>
  /** First Chat Completions reasoning entry with known levels, for each exact model id. */
  readonly chatCompletionsModels: ReadonlyMap<string, HalluCodexVendorCatalogModel>
  /** Lowercased fallback for {@link chatCompletionsModels}. */
  readonly chatCompletionsModelsLower: ReadonlyMap<string, HalluCodexVendorCatalogModel>
  /** First cross-protocol reasoning entry with sanitized levels, for each exact model id. */
  readonly crossProtocolModels: ReadonlyMap<string, HalluCodexVendorCatalogModel>
  /** Lowercased fallback for {@link crossProtocolModels}. */
  readonly crossProtocolModelsLower: ReadonlyMap<string, HalluCodexVendorCatalogModel>
  /** Lowercased model ids listed with image input across effective vendor and built-in catalogs. */
  readonly imageModelIds: ReadonlySet<string>
}

let builtinVendorCatalog: VendorCatalogIndex | undefined

const catalogKey = (api: string, id: string) => `${api}\n${id}`

function lookupModel<T>(exact: ReadonlyMap<string, T>, lower: ReadonlyMap<string, T>, id: string): T | undefined {
  return exact.get(id) ?? lower.get(id.toLowerCase())
}

/** Leading letters of a model id, lowercased, such as `claude` or `gpt`: one vendor names a family with them. */
const modelFamily = (id: string) => /^[a-z]+/u.exec(id.toLowerCase())?.[0]

/**
 * Sanitize a vendor entry's thinking levels for cross-protocol use on Chat Completions.
 * `off` is always pinned to `null` so an unselected default never sends `reasoning_effort: "none"` and no
 * non-functional off option is offered. For Anthropic entries that only declare extended levels, `minimal` defaults to
 * `null` and `low`/`medium`/`high` are stated explicitly so only supported levels appear.
 * @param model - vendor catalog entry whose reasoning levels are borrowed.
 * @returns sanitized thinking level map, or undefined when the entry declares none.
 */
function sanitizeBorrowedThinkingMap(model: HalluCodexVendorCatalogModel): ThinkingLevelMap | undefined {
  const map = model.thinkingLevelMap
  if (map === undefined) return undefined
  const sanitized: ThinkingLevelMap = model.api === 'anthropic-messages'
    ? {
      ...map,
      off: null,
      minimal: map.minimal ?? null,
      low: map.low === undefined ? 'low' : map.low,
      medium: map.medium === undefined ? 'medium' : map.medium,
      high: map.high === undefined ? 'high' : map.high,
    }
    : { ...map, off: null }
  return Object.values(sanitized).every(level => level === null) ? undefined : sanitized
}

function builtinCatalogEntry(model: Model<Api>): HalluCodexVendorCatalogModel {
  const compat: HalluCodexVendorReasoningCompat | undefined = speaks(model, 'anthropic-messages')
    ? definedFields(model.compat, ANTHROPIC_REASONING_COMPAT)
    : speaks(model, 'openai-completions')
      ? definedFields(model.compat, COMPLETIONS_REASONING_COMPAT)
      : undefined
  return {
    id: model.id,
    api: model.api,
    input: model.input.includes('image') ? ['text', 'image'] : ['text'],
    reasoning: model.reasoning,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...model.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: model.thinkingLevelMap },
    ...compat === undefined || Object.keys(compat).length === 0 ? {} : { compat },
  }
}

function mergedProviderEntries(
  provider: HalluCodexVendorCatalogProvider & BuiltinProvider,
  overlay: HalluCodexVendorCatalog | undefined,
): readonly HalluCodexVendorCatalogModel[] {
  const builtins = getBuiltinModels(provider).map(builtinCatalogEntry)
  const remote = overlay?.[provider]
  if (remote === undefined || remote.length === 0) return builtins
  const overridden = new Set(remote.map(model => model.id.toLowerCase()))
  return [...remote, ...builtins.filter(model => !overridden.has(model.id.toLowerCase()))]
}

function buildVendorCatalogIndex(overlay?: HalluCodexVendorCatalog): VendorCatalogIndex {
  const hasOverlay = overlay !== undefined && Object.keys(overlay).length > 0
  if (!hasOverlay && builtinVendorCatalog !== undefined) return builtinVendorCatalog
  const models = new Map<string, HalluCodexVendorCatalogModel>()
  const modelsLower = new Map<string, HalluCodexVendorCatalogModel>()
  const families = new Map<string, Set<string>>()
  const crossProtocolModels = new Map<string, HalluCodexVendorCatalogModel>()
  const crossProtocolModelsLower = new Map<string, HalluCodexVendorCatalogModel>()
  const mergedByProvider = new Map<HalluCodexVendorCatalogProvider, readonly HalluCodexVendorCatalogModel[]>()
  const entriesFor = (provider: HalluCodexVendorCatalogProvider & BuiltinProvider): readonly HalluCodexVendorCatalogModel[] => {
    const cached = mergedByProvider.get(provider)
    if (cached !== undefined) return cached
    const entries = mergedProviderEntries(provider, overlay)
    mergedByProvider.set(provider, entries)
    return entries
  }
  for (const { provider, ownModels } of REASONING_CATALOGS) {
    for (const model of entriesFor(provider)) {
      if (ownModels !== undefined && !ownModels.test(model.id)) continue
      const lowerId = model.id.toLowerCase()
      const key = catalogKey(model.api, model.id)
      const lowerKey = catalogKey(model.api, lowerId)
      if (!models.has(key)) models.set(key, model)
      if (!modelsLower.has(lowerKey)) modelsLower.set(lowerKey, model)
      const family = modelFamily(model.id)
      if (family !== undefined) families.set(family, (families.get(family) ?? new Set()).add(model.api))
      if (model.reasoning && model.thinkingLevelMap !== undefined
        && (!crossProtocolModels.has(model.id) || !crossProtocolModelsLower.has(lowerId))) {
        const thinkingLevelMap = sanitizeBorrowedThinkingMap(model)
        if (thinkingLevelMap !== undefined) {
          const borrowed = { ...model, thinkingLevelMap }
          if (!crossProtocolModels.has(model.id)) crossProtocolModels.set(model.id, borrowed)
          if (!crossProtocolModelsLower.has(lowerId)) crossProtocolModelsLower.set(lowerId, borrowed)
        }
      }
    }
  }
  const chatCompletionsModels = new Map<string, HalluCodexVendorCatalogModel>()
  const chatCompletionsModelsLower = new Map<string, HalluCodexVendorCatalogModel>()
  for (const { provider, ownModels } of CHAT_COMPLETIONS_REASONING_CATALOGS) {
    for (const model of entriesFor(provider)) {
      const lowerId = model.id.toLowerCase()
      if (!ownModels.test(model.id) || (chatCompletionsModels.has(model.id) && chatCompletionsModelsLower.has(lowerId))) continue
      const thinkingLevelMap = model.thinkingLevelMap ?? (THINKING_BUDGET_MODELS.test(model.id) ? THINKING_BUDGET_LEVELS : undefined)
      if (thinkingLevelMap !== undefined) {
        const entry = { ...model, thinkingLevelMap }
        if (!chatCompletionsModels.has(model.id)) chatCompletionsModels.set(model.id, entry)
        if (!chatCompletionsModelsLower.has(lowerId)) chatCompletionsModelsLower.set(lowerId, entry)
      }
    }
  }
  const imageModelIds = new Set<string>()
  for (const provider of getBuiltinProviders()) {
    const entries = isVendorCatalogProvider(provider) ? entriesFor(provider) : getBuiltinModels(provider)
    for (const model of entries) {
      if (model.input.includes('image')) imageModelIds.add(model.id.toLowerCase())
    }
  }
  const index: VendorCatalogIndex = {
    models, modelsLower, families, chatCompletionsModels, chatCompletionsModelsLower,
    crossProtocolModels, crossProtocolModelsLower, imageModelIds,
  }
  if (!hasOverlay) builtinVendorCatalog = index
  return index
}

/**
 * Read the bundled pi-ai version and the model ids known to its built-in vendor catalogs.
 * @returns The runtime pi-ai version and sorted unique built-in vendor model ids.
 */
export function halluCodexBuiltinCatalogInfo(): HalluCodexBuiltinCatalogInfo {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-ai'))
  let dir = dirname(entry)
  let version = '0.0.0'
  for (let depth = 0; depth < 4; depth++) {
    let manifest: unknown
    try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }
    catch (_readError) { dir = dirname(dir); continue }
    if (isRecord(manifest) && manifest.name === '@earendil-works/pi-ai' && typeof manifest.version === 'string') {
      version = manifest.version
      break
    }
    dir = dirname(dir)
  }
  const ids = new Set<string>()
  for (const { provider, ownModels } of REASONING_CATALOGS) {
    for (const model of getBuiltinModels(provider)) {
      if (ownModels === undefined || ownModels.test(model.id)) ids.add(model.id)
    }
  }
  for (const { provider, ownModels } of CHAT_COMPLETIONS_REASONING_CATALOGS) {
    for (const model of getBuiltinModels(provider)) {
      if (ownModels.test(model.id)) ids.add(model.id)
    }
  }
  return { piVersion: version, builtinModelIds: [...ids].sort() }
}

/** First vendor catalog entry for each protocol and model id (exact match first, lowercased fallback). */
function vendorCatalogModel(index: VendorCatalogIndex, api: string, id: string): HalluCodexVendorCatalogModel | undefined {
  return index.models.get(catalogKey(api, id)) ?? index.modelsLower.get(catalogKey(api, id.toLowerCase()))
}

/**
 * Input modalities of a relayed model. Modalities belong to the model rather than to a protocol or host, so every pi-ai
 * catalog takes part: the model accepts images when an entry with its id (exact or case-folded) in any catalog does,
 * and a model no catalog lists accepts text only.
 * @param index - active vendor catalog index.
 * @param id - relayed model id.
 * @returns the modalities to declare on the model's route.
 */
function modelInput(index: VendorCatalogIndex, id: string): PiAiModality[] {
  return index.imageModelIds.has(id.toLowerCase()) ? ['text', 'image'] : ['text']
}

function speaks<T extends Api>(model: Model<Api>, api: T): model is Model<T> {
  return model.api === api
}

function definedFields<T extends object, K extends keyof T>(source: T | undefined, fields: readonly K[]): Partial<Pick<T, K>> {
  const picked: Partial<Pick<T, K>> = {}
  for (const field of fields) {
    if (source?.[field] !== undefined) picked[field] = source[field]
  }
  return picked
}

/**
 * Give a relayed model the reasoning of the vendor catalog entry with the same id and protocol, or on a Chat Completions
 * route without one, of the {@link CHAT_COMPLETIONS_REASONING_CATALOGS} entry or a sanitized cross-protocol
 * {@link REASONING_CATALOGS} entry with the same id. The entry's effort levels carry over, and a same-protocol entry's
 * thinking-related compat switches too; cross-protocol entries supply only sanitized effort levels. Capacity,
 * modalities, cost and every other vendor switch stay as given, and a model without a reasoning entry is returned
 * unchanged.
 * @param model - materialized relay model.
 * @param index - active vendor catalog index.
 * @returns the model, reasoning like its vendor entry when one exists.
 */
function withVendorReasoning(model: Model<Api>, index: VendorCatalogIndex): Model<Api> {
  const vendor = vendorCatalogModel(index, model.api, model.id)
    ?? (speaks(model, 'openai-completions')
      ? lookupModel(index.chatCompletionsModels, index.chatCompletionsModelsLower, model.id)
        ?? lookupModel(index.crossProtocolModels, index.crossProtocolModelsLower, model.id)
      : undefined)
  if (vendor?.reasoning !== true) return model
  const reasoning = {
    reasoning: true,
    ...vendor.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: { ...vendor.thinkingLevelMap } },
  }
  if (speaks(model, 'anthropic-messages') && vendor.api === 'anthropic-messages') {
    return { ...model, ...reasoning, compat: { ...model.compat, ...definedFields(vendor.compat, ANTHROPIC_REASONING_COMPAT) } }
  }
  if (speaks(model, 'openai-completions') && vendor.api === 'openai-completions') {
    return { ...model, ...reasoning, compat: { ...model.compat, ...definedFields(vendor.compat, COMPLETIONS_REASONING_COMPAT) } }
  }
  return { ...model, ...reasoning }
}

/**
 * Pick the one route that lists a model, among its advertised endpoints: the protocol of its vendor catalog entry,
 * otherwise a protocol of the vendor entries in its name family, which places a model newer than the installed catalog
 * beside its siblings, otherwise the first advertised route. Ties follow Chat Completions, Responses, Messages order;
 * New API exposes Chat Completions for most channel types and lists endpoints in that fixed order, so the order says
 * nothing about a channel. A family match only places the model and grants no reasoning levels.
 * @param model - authenticated catalog entry.
 * @param index - active vendor catalog index.
 * @returns the route, or undefined when the model advertises no relay endpoint.
 */
function modelRoute(model: HalluCodexHostModel, index: VendorCatalogIndex): (typeof routes)[number] | undefined {
  const advertised = routes.filter(route => model.endpoints.includes(route.endpoint))
  const family = modelFamily(model.id)
  const familyProtocols = family === undefined ? undefined : index.families.get(family)
  return advertised.find(route => vendorCatalogModel(index, route.api, model.id) !== undefined)
    ?? advertised.find(route => familyProtocols?.has(route.api) === true)
    ?? advertised[0]
}

/** One effective capacity and where it comes from. */
interface CapacityValue {
  readonly value: number
  readonly source: ModelCapacitySource
}

/** Effective capacities of a runnable model. */
interface ResolvedCapacity {
  readonly context: CapacityValue
  readonly output: CapacityValue
}

/** Vendor catalog entry with the model's id and the protocol of its route. */
function vendorEntry(model: HalluCodexHostModel, index: VendorCatalogIndex): HalluCodexVendorCatalogModel | undefined {
  const route = modelRoute(model, index)
  return route === undefined ? undefined : vendorCatalogModel(index, route.api, model.id)
}

const CAPACITY_PRECEDENCE: Readonly<Record<ModelCapacitySource, number>> = { user: 3, provider: 2, catalog: 1, default: 0 }

function capacityValue(
  model: HalluCodexHostModel, field: HalluCodexCapacityField, vendor: HalluCodexVendorCatalogModel | undefined, withUser: boolean,
): CapacityValue | undefined {
  const user = field === 'contextWindow' ? model.userContextWindow : model.userMaxOutputTokens
  if (withUser && user !== undefined) return { value: user, source: 'user' }
  const server = model[field]
  if (server !== undefined && model.capacityDefaults?.includes(field) !== true) return { value: server, source: 'provider' }
  if (vendor !== undefined) return { value: field === 'contextWindow' ? vendor.contextWindow : vendor.maxTokens, source: 'catalog' }
  return server === undefined ? undefined : { value: server, source: 'default' }
}

/**
 * Resolve each capacity from the first source that supplies it: the user's value, server metadata, the vendor catalog
 * entry with the same id and protocol, then the server default. An output limit above the context window is fitted
 * like the server fits a defaulted side: the value from the lower-precedence source moves to the other one.
 * @param model - parsed catalog entry.
 * @param index - active vendor catalog index.
 * @param withUser - whether the user's own values take part.
 * @returns both capacities, or undefined when a source is missing for either.
 */
function resolveCapacity(model: HalluCodexHostModel, index: VendorCatalogIndex, withUser: boolean): ResolvedCapacity | undefined {
  const vendor = vendorEntry(model, index)
  const context = capacityValue(model, 'contextWindow', vendor, withUser)
  const output = capacityValue(model, 'maxOutputTokens', vendor, withUser)
  if (context === undefined || output === undefined) return undefined
  if (output.value <= context.value) return { context, output }
  return CAPACITY_PRECEDENCE[output.source] > CAPACITY_PRECEDENCE[context.source]
    ? { context: { ...context, value: output.value }, output }
    : { context, output: { ...output, value: context.value } }
}

/**
 * Describe one model's capacities: server metadata counts as the provider's, a server default as the default.
 * @param model - parsed catalog entry.
 * @param index - active vendor catalog index.
 * @returns the effective values when sources supply both, and the automatic values that apply without the user's own.
 */
function describeCapacity(model: HalluCodexHostModel, index: VendorCatalogIndex): ModelCapacity {
  const effective = resolveCapacity(model, index, true)
  const vendor = vendorEntry(model, index)
  const automatic = resolveCapacity(model, index, false)
  const automaticContext = automatic?.context.value ?? capacityValue(model, 'contextWindow', vendor, false)?.value
  const automaticOutput = automatic?.output.value ?? capacityValue(model, 'maxOutputTokens', vendor, false)?.value
  return {
    ...effective === undefined ? {} : {
      contextWindow: effective.context.value, contextSource: effective.context.source,
      maxOutputTokens: effective.output.value, outputSource: effective.output.source,
    },
    ...automaticContext === undefined ? {} : { automaticContextWindow: automaticContext },
    ...automaticOutput === undefined ? {} : { automaticMaxOutputTokens: automaticOutput },
  }
}

/**
 * Correct a saved default model selection for a configuration. A selection outside HalluCodex becomes the unselected
 * placeholder, and a selection of a model the configuration lists on another route moves to that route without its
 * reasoning effort, whose levels belong to the route.
 * @param configuration - applied native configuration.
 * @param saved - current default selection.
 * @returns the selection to save, or undefined when the saved one stands.
 */
export function halluCodexDefaultSelection(configuration: HalluCodexHostConfiguration, saved: ModelSelection): ModelSelection | undefined {
  if (!routes.some(route => route.id === saved.provider)) return { provider: 'hallucodex-responses', model: 'select-a-model' }
  const index = buildVendorCatalogIndex(configuration.vendorCatalog)
  const model = configuration.models.find(entry => entry.id === saved.model)
  const route = model === undefined || resolveCapacity(model, index, true) === undefined ? undefined : modelRoute(model, index)
  return route === undefined || route.id === saved.provider ? undefined : { provider: route.id, model: saved.model }
}

/**
 * Register three protocol-specific native routes in the actual Harness LLM runtime. Each model is listed on one route
 * only, chosen by {@link modelRoute}, and only while {@link resolveCapacity} finds both of its capacities. The
 * `modelCapacity` service describes the capacities of each model on its route and saves the user's changes.
 * @param ctx - owned Host plugin context with the LLM service available.
 * @param initial - authenticated native configuration.
 * @param saveCapacity - saves a capacity change through the main process.
 * @returns a model publication updater; registration and service disposal belong to ctx.
 */
export function installHalluCodexProvider(
  ctx: Context, initial: HalluCodexHostConfiguration, saveCapacity: HalluCodexCapacitySaver,
): (value: unknown) => void {
  let current = parseHalluCodexHostConfiguration(initial)
  let currentIndex = buildVendorCatalogIndex(current.vendorCatalog)
  const routed = (provider: string, id: string) => {
    const model = current.models.find(entry => entry.id === id)
    return model !== undefined && modelRoute(model, currentIndex)?.id === provider ? model : undefined
  }
  const profiles = (configuration: HalluCodexHostConfiguration, index: VendorCatalogIndex) => {
    const capacities = new Map(configuration.models.map(model => [model.id, resolveCapacity(model, index, true)]))
    const providers: Record<string, PiAiProviderProfile> = {}
    for (const route of routes) {
      providers[route.id] = {
        displayName: route.name, api: route.api,
        baseURL: route.api === 'anthropic-messages' ? configuration.baseURL : `${configuration.baseURL}/v1`,
        retryPolicy: { mode: 'normal', maxRetries: 0 },
        headers: { 'x-hallucodex-revision': String(configuration.revision) },
        models: configuration.models.flatMap((model) => {
          const capacity = capacities.get(model.id)
          if (modelRoute(model, index) !== route || capacity === undefined) return []
          // A chosen output limit caps every request; a catalog figure only sizes the model, as for other pi-ai routes.
          return [{
            id: model.id, name: model.id, contextWindow: capacity.context.value, input: modelInput(index, model.id),
            ...capacity.output.source === 'catalog' ? {} : { maxTokens: capacity.output.value },
          }]
        }),
      }
    }
    const resolvedProfiles = resolveProfiles(providers, 'deferred')
    for (const [route, profile] of resolvedProfiles) {
      const piProvider = profile.piProvider
      if (piProvider === undefined) continue
      const models = piProvider.getModels().map((model) => {
        const output = capacities.get(model.id)?.output
        return withVendorReasoning(output?.source === 'catalog' ? { ...model, maxTokens: output.value } : model, index)
      })
      resolvedProfiles.set(route, { ...profile, piProvider: { ...piProvider, getModels: () => models } })
    }
    return resolvedProfiles
  }
  let resolved = profiles(current, currentIndex)
  const adapter = new PiAiAdapter({
    profiles: () => resolved,
    resolveApiKey: () => Promise.resolve(current.localCapability),
    auth: {
      credentials: {
        read: () => Promise.resolve(undefined), list: () => Promise.resolve([]),
        modify: () => Promise.reject(new Error('hallucodex Host: provider credential storage is disabled')),
        delete: () => Promise.resolve(),
      },
      authContext: { env: () => Promise.resolve(undefined), fileExists: () => Promise.resolve(false) },
    },
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments, hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath), ref,
    ),
  })
  const llm = ctx.get('llm')
  if (!llm) throw new Error('hallucodex Host: LLM service unavailable')
  let registration: AdapterRegistrationHandle | undefined
  ctx.effect(() => { registration = llm.registerAdapter(routes.map(route => route.id), adapter); return registration })
  ctx.provide('modelCapacity', {
    describe: (provider: string, id: string) => {
      const model = routed(provider, id)
      return model === undefined ? undefined : describeCapacity(model, currentIndex)
    },
    set: async ({ provider, model, contextWindow, maxOutputTokens }: ModelCapacityRequest) => {
      if (routed(provider, model) === undefined) throw new Error(`hallucodex Host: model "${model}" is not listed on "${provider}"`)
      await saveCapacity(model, contextWindow, maxOutputTokens)
    },
  })
  return (value: unknown) => {
    const next = parseHalluCodexHostConfiguration(value)
    if (next.baseURL !== current.baseURL || next.localCapability !== current.localCapability) {
      throw new Error('hallucodex Host: relay identity cannot change during a Host lifetime')
    }
    if (next.revision < current.revision) throw new Error('hallucodex Host: stale native configuration')
    const nextIndex = buildVendorCatalogIndex(next.vendorCatalog)
    const nextProfiles = profiles(next, nextIndex)
    current = next
    currentIndex = nextIndex
    resolved = nextProfiles
    registration?.replace(routes.map(route => route.id))
  }
}

/** Opening line that names the product; the branded profile turns the upstream harness identity off. */
export const HALLUCODEX_IDENTITY = 'You are an AI agent powered by HalluCodex.'

/**
 * Lead every agent's system prompt with the HalluCodex identity, at the placement of the harness opener.
 * Agent-preset personas shadow only the deployment persona sections, so this line reaches every preset.
 * @param ctx - Host root context; the section follows the systemPrompt service across reloads.
 */
export function installHalluCodexIdentity(ctx: Context): void {
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: 'hallucodex:identity',
      order: promptCtx.systemPrompt.getSectionOrder('HARNESS_IDENTITY'),
      text: HALLUCODEX_IDENTITY,
    })
  })
}
