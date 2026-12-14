/**
 * Browser-safe failure vocabulary and model catalog values of the configuration
 * surfaces this package serves. The redacted views live with their seam in
 * `@deepseek-ai/dsh-settings/types`, whose Cordis event declarations already
 * register that file for the Client compilation face.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

import type { LlmModelBadge } from '@deepseek-ai/dsh-llm/types'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /**
     * Every seam refusal that is not a stale write: an unregistered or malformed
     * namespace, a read-only provider, schema validation, storage.
     */
    'settings/rejected': { readonly ns: string }
    /**
     * The stored revision moved after the caller read it. Its own outcome rather
     * than an invalid request: the caller must re-read and re-apply.
     */
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
    /**
     * The provider refused a valid credential write, for example because the
     * stored document no longer parses. The details name only the reference,
     * never the value.
     */
    'credential/rejected': { readonly ref: string }
    /** Default-model initialization cannot inspect configured provider API keys. */
    'models/provider-credentials-unavailable': Record<string, never>
    /** The account provider lists no model to save as the default. */
    'models/provider-models-unavailable': { readonly provider: string }
    /** This deployment does not provide a `modelCapacity` service. */
    'models/model-capacity-unavailable': Record<string, never>
    /** Requested context window or output limit is not a positive integer or exceeds the context window. */
    'models/model-capacity-invalid': { readonly provider: string; readonly model: string }
    /** The deployment's `modelCapacity` service refused or could not save the change. */
    'models/model-capacity-rejected': { readonly provider: string; readonly model: string }
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}

/**
 * Where an effective model capacity comes from: the user's own value on this device, the serving provider's model
 * metadata, a built-in model catalog, or the provider's default for models it publishes nothing about.
 */
export type ModelCapacitySource = 'user' | 'provider' | 'catalog' | 'default'

/**
 * Context window and output limit of one model, as the deployment's model capacity service resolves them. The
 * effective values are absent when no source supplies both; the automatic values are what applies without the
 * user's own.
 */
export interface ModelCapacity {
  readonly contextWindow?: number
  readonly contextSource?: ModelCapacitySource
  readonly maxOutputTokens?: number
  readonly outputSource?: ModelCapacitySource
  readonly automaticContextWindow?: number
  readonly automaticMaxOutputTokens?: number
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
  /** Present when the deployment's model capacity service describes this model; the user may then change it. */
  readonly capacity?: ModelCapacity
  /** Provider-authored label shown beside the name; display data only. */
  readonly badge?: LlmModelBadge
}

/** The user's capacities for one catalog model; null restores the automatic value. */
export interface ModelCapacityRequest {
  readonly provider: string
  readonly model: string
  readonly contextWindow: number | null
  readonly maxOutputTokens: number | null
}

/**
 * Optional Host service that describes model capacities and keeps the user's own values. A deployment without one
 * lists no capacities and refuses changes.
 */
export interface ModelCapacityService {
  /**
   * @param provider - provider route of a listed model.
   * @param model - model id on that route.
   * @returns the model's capacities, or undefined when the service does not manage that model.
   */
  describe(provider: string, model: string): ModelCapacity | undefined
  /**
   * Replace the user's capacities of one model; the change applies to every Session and settles after the provider
   * catalog reflects it.
   * @param request - validated positive token counts, the output limit not above the context window.
   * @returns settles once saved and applied.
   * @throws {Error} When the service does not manage the model or cannot save the change.
   */
  set(request: ModelCapacityRequest): Promise<void>
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Exact model route saved as the deployment default. */
export interface ModelCatalogSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelCatalogSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Model capacities the catalog lists and the user may change; provided by a deployment that manages them. */
    modelCapacity?: ModelCapacityService
  }
}
