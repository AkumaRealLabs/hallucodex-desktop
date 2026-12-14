/** Shared projection of the live LLM registry into the browser model catalog. */

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import type {
  ModelCapacityRequest,
  ModelCatalog,
  ModelReasoning,
} from './types.ts'

/**
 * Build the browser model catalog without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
async function buildModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const defaultSelection = ctx.agentDefaultModel.currentSelection()
  const providers = ctx.llm.listProviders()
  const capacities = ctx.get('modelCapacity')
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        let reasoning: ModelReasoning | undefined
        if (resolved.reasoning !== undefined) {
          reasoning = {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...(effort.description === undefined ? {} : { description: effort.description }),
            })),
            ...(resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort }),
          }
        }
        const capacity = capacities?.describe(provider.id, model.id)
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(capacity === undefined ? {} : { capacity }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
      }
    } catch (error) {
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
    .filter(group => group.models.length > 0)
  return {
    default: { ...defaultSelection },
    routableProviders: groups.map(group => group.id),
    groups,
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}

/**
 * Check configured provider API-key references independently of model availability.
 * @param ctx - Host registry, settings, and credential services.
 * @returns whether any API-key provider has a configured credential.
 */
async function hasProviderApiKey(ctx: Context): Promise<boolean> {
  const settings = ctx.get('settings')
  const credentials = ctx.get('credentials')
  if (settings === undefined || credentials === undefined) {
    throw new RemoteError('models/provider-credentials-unavailable', 'provider credentials are unavailable', {})
  }
  const namespaces = settings.describe({ redactSecrets: true })
  for (const provider of ctx.llm.listConfigurableProviders()) {
    if (provider.provider === 'deepseek-account') continue
    let profile = namespaces.find(namespace => namespace.ns === provider.settingsNs)?.value
    for (const key of provider.settingsPath) {
      profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
    }
    if (typeof profile !== 'object' || profile === null) continue
    const ref: unknown = Reflect.get(profile, 'apiKeyEnv')
    if (typeof ref === 'string' && ref.length > 0
      && (await credentials.describe(credentialRef(ref))).configured) return true
  }
  return false
}

const tokenCount = (value: number | null): boolean => value === null || (Number.isSafeInteger(value) && value > 0)

/**
 * Replace the user's capacities of one catalog model through the deployment's model capacity service.
 * @param ctx - Host context carrying the optional `modelCapacity` service.
 * @param request - capacities from the Client.
 * @returns after the service saves the change and the catalog reflects it.
 * @throws RemoteError `models/model-capacity-unavailable` without a service, `models/model-capacity-invalid` for a
 * count that is not a positive integer or an output limit above the context window, and
 * `models/model-capacity-rejected` when the service refuses or cannot save the change.
 */
async function updateModelCapacity(ctx: Context, request: ModelCapacityRequest): Promise<void> {
  const service = ctx.get('modelCapacity')
  if (service === undefined) {
    throw new RemoteError('models/model-capacity-unavailable', 'this deployment does not manage model capacities', {})
  }
  const details = { provider: request.provider, model: request.model }
  const { contextWindow, maxOutputTokens } = request
  if (!tokenCount(contextWindow) || !tokenCount(maxOutputTokens)
    || (contextWindow !== null && maxOutputTokens !== null && maxOutputTokens > contextWindow)) {
    throw new RemoteError('models/model-capacity-invalid',
      'model capacities must be positive integers with the output limit not above the context window', details)
  }
  try { await service.set(request) }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RemoteError('models/model-capacity-rejected', message, details, { cause: error })
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host model catalog and default-selection commands. */
    modelController: ModelController
  }
}

/** Global model selection API over the LLM registry and the configured Agent default. */
export class ModelController extends TypertRemoteService {
  static inject = ['llm', 'agentDefaultModel']

  /** @param ctx - Host context containing the model and configuration services. */
  constructor(ctx: Context) {
    super(ctx, 'modelController', { namespace: 'models' })
  }

  /**
   * Make the default an account model after login when no provider API key is configured.
   * A saved default naming a listed account model is retained with its reasoning effort.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx)
    const models = catalog.groups.find(group => group.id === provider)?.models ?? []
    const model = models[0]
    if (model === undefined) throw new RemoteError('models/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const saved = this.ctx.agentDefaultModel.currentSelection()
    if (saved.provider === provider && models.some(listed => listed.id === saved.model)) return
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote
  catalog(): Promise<ModelCatalog> {
    return buildModelCatalog(this.ctx)
  }

  /**
   * Replace the user's own context window and output limit of one catalog model; the change applies to every Session.
   * @param request - provider route, model id, and positive token counts; null restores the automatic value.
   * @returns after the change is saved and the catalog reflects it.
   * @throws RemoteError `models/model-capacity-unavailable`, `models/model-capacity-invalid`, or
   * `models/model-capacity-rejected`.
   */
  @Remote
  setModelCapacity(request: ModelCapacityRequest): Promise<void> {
    return updateModelCapacity(this.ctx, request)
  }
}
