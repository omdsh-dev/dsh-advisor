/**
 * Advisor settings card store (plan dsh-advisor-settings-gateway-n5, task 2).
 * One snapshot over the wire faces the card renders from; the host stays the
 * single fact source — every mutation writes through the host `advisor` config
 * gateway (`connection.rpc.call('/api', 'advisor/get' | 'advisor/set', …)`),
 * and the page re-renders from the next get, pushed or refetched.
 *
 * Data-source split (KD-G3):
 * - the **advisor config** reads/writes ride the gateway RPC channel
 *   (`/api/advisor/get` returns `{ config }`, `/api/advisor/set` accepts
 *   `{ patch }` and returns the new composed config) — the `advisor` settings
 *   namespace is NOT on the apiproxy exposed-namespaces whitelist, so the
 *   old `api.settings.describe`/`mutate` path is dead for it and the gateway
 *   is the only web-visible channel (host side: `src/gateway.ts`, `@Remote`
 *   get/set against the live `AdvisorSettingsBridge` source);
 * - the **provider/model directory** and the settings namespaces ride the
 *   client Remote assembly (`ctx.remote.llm.listConfigurableProviders` /
 *   `ctx.remote.settings.describe` / `ctx.remote.models.catalog` — the
 *   alpha.2 replacement for the removed `connection.api` surface; the
 *   `llm-deepseek` namespaces ARE in the exposed describe set).
 *
 * The returned config is the RESOLVED config (through the host hard gate):
 * absent keys (provider/model/disabledReason) are omitted by the wire
 * normalization, never present-as-undefined — the draft seeds treat them as
 * missing. Apply diffs the draft against the last-read config (the seed) and
 * sends only the changed keys as the `{ patch }`; clearing a provider/model
 * the seed pins stores an explicit `''` override (the gateway merge cannot
 * express an unset, and the resolver treats `''` as absent). Clearing a number
 * input leaves the field empty and omits the key from the patch.
 *
 * The join mirrors the ui-models Models page (store.ts):
 * - **configured** provider = its settings namespace resolves AND its profile
 *   resolves (`settingsPath` empty → whole section, else `getPath` on the
 *   namespace value);
 * - **model options** = the provider profile's declared `models` first
 *   (KD-S2), else the `llm.models` catalog group for that provider, else
 *   empty options + a reason (guidance copy lives in the card);
 * - the **draft** is seeded from the RESOLVED advisor config so the form
 *   always shows the effective configuration (KD-G5: `advisor.get` failure →
 *   the card shows the config-channel notice instead of a writable-looking
 *   form — never a hard load error, and never Apply).
 */

import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type { LlmConfigurableProvider } from '@deepseek-ai/dsh-llm/types'
import type { SettingsDescribeValue, SettingsNamespaceView } from '@deepseek-ai/dsh-settings/types'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { SettingsSchemaService } from '@deepseek-ai/dsh-client-ui-settings/client'
import {
  DEFAULT_ADVISOR_NOTE_MAX_CHARS,
  DEFAULT_NEXT_PROMPT_MAX_CHARS,
  MAX_ADVISOR_NOTE_MAX_CHARS,
  MAX_NEXT_PROMPT_MAX_CHARS,
  MIN_ADVISOR_NOTE_MAX_CHARS,
  MIN_NEXT_PROMPT_MAX_CHARS,
} from '../text-limit.js'
/**
 * The schema face the card store uses: ui-settings owns the immutable
 * path writers (`ctx.settingsSchema`); this narrow pick hides the Cordis
 * service identity from the store and its tests.
 */
export type SettingsSchemaOperations = Pick<
  SettingsSchemaService, 'getPath' | 'setPath' | 'deletePath'
>

/**
 * The wire face the card store uses (KD-G3, alpha.2): the provider/model
 * directory and the settings describe surface ride the client Remote
 * assembly (`ctx.remote` — `llm.listConfigurableProviders`,
 * `settings.describe`, `models.catalog`); the advisor config itself
 * stays on the gateway RPC channel (`rpc.call('/api', …)`) because the
 * `advisor` namespace is not exposed on the settings describe wire. Narrow
 * pick of the assembled `ClientRemote` so the store and its tests never
 * depend on the generated namespace surface.
 */
export interface AdvisorStoreRemote {
  llm: { listConfigurableProviders(): Promise<RemoteResult<LlmConfigurableProvider[]>> }
  settings: { describe(): Promise<RemoteResult<SettingsDescribeValue>> }
  models: { catalog(): Promise<RemoteResult<ModelCatalog>> }
}

/**
 * The wire `config` value the host gateway returns — mirror of the node-side
 * `ResolvedAdvisorConfig` (src/config.ts). Kept as a local structural type
 * because the client bundle may not value-import the node-side module: the
 * wire normalization omits absent keys (provider/model/disabledReason are
 * simply missing from the JSON), so every optional key reads as undefined.
 */
export interface AdvisorConfigView {
  /**
   * Read-only wire fact — the post-gate switch (false while the gate blocks).
   * NOT a draft field: there is no config-level `enabled` key (2026-09-26;
   * the plugin-row toggle is the switch), so the draft cannot write it and
   * the card renders it nowhere.
   */
  enabled: boolean
  /** Resolved model mode: official auxiliary model or the explicit custom pair. */
  modelMode?: 'auxiliary' | 'custom'
  /** Provider route; absent when unset. */
  provider?: string
  /** Model id; absent when unset. */
  model?: string
  /** System prompt override ('' = built-in reviewer prompt). */
  systemPrompt: string
  /** Cooldown after a delivered interrupt; integer ≥ 0. */
  immuneTurns: number
  /** Delta window; integer ≥ 0, 0 = unbounded. */
  maxDeltaMessages: number
  /**
   * Opt-in prose fallback switch (KD-I2, issue #102). Absent on plain-object
   * entries → the runtime default false, mirroring src/config.ts.
   */
  proseFallback?: boolean
  /**
   * Thinking-effort override (plan dsh-advisor-reasoning-effort, T1/T2);
   * absent = automatic — the runtime sends the smallest declared effort.
   * The wire omits the key while unset (host readConfig never emits
   * present-as-undefined).
   */
  reasoningEffort?: string
  /**
   * Next-prompt suggestion switch (plan dsh-advisor-next-prompt-n12, T1):
   * whether the reviewer may store a suggested next prompt for the session's
   * composer (the web ghost surface reads it through `/api/advisor/suggestion`).
   * The resolver defaults it to true (src/config.ts `z.boolean().default(true)`),
   * so a containment wire that omitted the key still reads the default.
   */
  nextPrompt?: boolean
  /**
   * Session default switch (GitHub issue #124): whether a session with no
   * own enable override starts enabled. The resolver's default is true, so a
   * containment wire that omitted the key still reads the default.
   */
  defaultEnabled?: boolean
  /**
   * Bound on the stored next-prompt suggestion in code points (GitHub issue
   * #155); integer in [50, 2000]. A schema-defaulted number, so the resolved wire
   * always carries it.
   */
  nextPromptMaxChars?: number
  /** Bound on the delivered advice note in code points (GitHub issue #155); integer in [128, 4096]. */
  noteMaxChars?: number
  /** Present iff the advisor is disabled by the explicit model gate. */
  disabledReason?: string
}

/** One provider row the card offers (configured providers only, KD-S2). */
export interface ProviderOption {
  /** Provider route id. */
  provider: string
  /** Human-readable provider name. */
  displayName: string
  /** Settings namespace whose section configures this provider. */
  settingsNs: string
  /** Path from that section's root to the provider's profile object. */
  settingsPath: readonly string[]
  /** Whether the profile resolves (always true inside the option list). */
  configured: boolean
}

/** One model option offered for a provider. */
export interface ModelOption {
  id: string
  name: string
  description?: string
}

/**
 * One thinking-effort option the T2 capability endpoint declares for a
 * `${provider}\u0000${model}` key (client mirror of the gateway wire shape —
 * the store never value-imports the node-side module).
 */
export interface ReasoningEffortOption {
  /** Effort id written to the host config ('low' | 'high' | 'off' | adapter-specific). */
  id: string
  /** Human-readable label; the card falls back to the id when it is empty. */
  name: string
  /** Optional adapter-supplied description. */
  description?: string
}

/**
 * The wire payload of `/api/advisor/modelReasoning` (src/gateway.ts, T2):
 * the declared efforts on success, or a plugin-domain tagged error carried in
 * RETURNED data (never a thrown coded failure).
 */
type AdvisorModelReasoningPayload =
  | { efforts: readonly ReasoningEffortOption[] }
  | { error: { tag: string; message: string } }

/** Why a provider offers no model options (KD-S2 empty case → guidance copy). */
export type ModelsEmptyReason =
  /** The resolved profile declares an (empty) `models` list — profile wins. */
  | 'profile-empty'
  /** No profile models; the catalog group exists but is empty. */
  | 'catalog-empty'
  /** No profile models; the catalog has no group for this provider. */
  | 'unavailable'

/**
 * The user-layer draft the form edits
 * (provider/model/systemPrompt/immuneTurns/maxDeltaMessages/proseFallback/reasoningEffort/nextPrompt/defaultEnabled).
 */
export interface AdvisorDraft {
  /** Model mode: official auxiliary model (default) or the explicit custom pair. */
  modelMode: 'auxiliary' | 'custom'
  /** Provider route; required (non-empty) in custom mode. */
  provider?: string
  /** Model id; required (non-empty) in custom mode. */
  model?: string
  /** Optional system prompt override; '' = built-in reviewer prompt. */
  systemPrompt: string
  /** Cooldown after a delivered interrupt; integer ≥ 0, default 3. Cleared input → undefined (left unchanged on apply). */
  immuneTurns?: number
  /** Delta window; integer ≥ 0, default 60, 0 = unbounded. Cleared input → undefined (left unchanged on apply). */
  maxDeltaMessages?: number
  /** Opt-in prose fallback (KD-I2, issue #102); default false. */
  proseFallback?: boolean
  /**
   * Thinking-effort override (plan dsh-advisor-reasoning-effort); absent/'' =
   * automatic — the runtime sends the smallest effort the model declares.
   * Mirroring the provider/model clear semantics: a cleared select with a
   * seeded value diffs to an explicit '' override, unseeded → omitted.
   */
  reasoningEffort?: string
  /**
   * Next-prompt suggestion switch (plan dsh-advisor-next-prompt-n12, T3);
   * the resolver's default is true — the seed shows the effective value and
   * never invents one the wire does not pin (an absent key reads the
   * schema default below).
   */
  nextPrompt?: boolean
  /**
   * Session default switch (GitHub issue #124); the resolver's default is
   * true — the seed shows the effective value and never invents one the wire
   * does not pin (an absent key reads the schema default below).
   */
  defaultEnabled?: boolean
  /**
   * Bound on the stored next-prompt suggestion in code points (GitHub issue
   * #155); integer in [50, 2000], default 120. Cleared input → undefined (left
   * unchanged on apply).
   */
  nextPromptMaxChars?: number
  /**
   * Bound on the delivered advice note in code points (GitHub issue #155);
   * integer in [128, 4096], default 768. Cleared input → undefined (left
   * unchanged on apply).
   */
  noteMaxChars?: number
}

/** Why an Apply failed (copy keys resolve in the card; raw text passes through). */
export type ApplyFailure =
  | { kind: 'gate'; reason: 'provider' | 'model' }
  | { kind: 'message'; message: string }

/** Apply lifecycle feedback the form renders. */
export type ApplyState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; failure: ApplyFailure }

/** Page snapshot. */
export interface AdvisorSettingsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** Whole-load failure text; write failures stay in the apply state. */
  error: string | null
  /** Whether the settings provider accepts writes. */
  writable: boolean
  /** Configured provider options (KD-S2: configured providers only). */
  providers: readonly ProviderOption[]
  /** Model options per provider route, once resolved. */
  modelsByProvider: Readonly<Record<string, readonly ModelOption[]>>
  /** Empty-options reason per provider route (KD-S2 guidance). */
  modelsEmptyReason: Readonly<Record<string, ModelsEmptyReason>>
  /**
   * Thinking-effort options per `${provider}\u0000${model}` key, resolved
   * through the T2 capability endpoint (plan dsh-advisor-reasoning-effort) —
   * cached on success only and invalidated on every load() like the model
   * caches (a failed resolution never pollutes this record).
   */
  modelReasoning: Readonly<Record<string, readonly ReasoningEffortOption[]>>
  /**
   * Capability resolution state per key: 'loading' while the first fetch for
   * the key is in flight, 'ready' once the options cached, 'unavailable'
   * when the endpoint gave the DEFINITIVE no-efforts verdict. A lookup
   * FAILURE (tagged `advisor/model-reasoning-failed`, a transport failure or
   * a throw) is not a verdict: it leaves NO entry here, so the next
   * `ensureModelReasoning` re-probes instead of latching. The card renders
   * only the auto option + the unavailable hint for 'unavailable', and the
   * plain stored label for an entry-less key.
   */
  modelReasoningState: Readonly<Record<string, 'loading' | 'ready' | 'unavailable'>>
  /** Namespace views by ns, for the provider join. */
  namespaces: Readonly<Record<string, SettingsNamespaceView>>
  /**
   * Whether the `advisor.get` gateway endpoint was reachable on the last load
   * (KD-G3/G5): success = a writable form; failure (gateway not ready, no
   * settings service on the host) = the card shows the config-channel
   * notice instead of a writable-looking form and never offers Save.
   */
  advisorPresent: boolean
  /**
   * Latch of the last SETTLED readiness: true iff the last ready update
   * resolved `config === undefined` (qc1 S-2 fix wave). The snapshot cannot
   * tell a "refresh of a degraded card" from a "first mount not yet settled"
   * while `status === 'loading'` (both read loading + advisorPresent=false),
   * so the card derives its degraded notice from this latch during loading —
   * keeping the config-channel notice visible through a background refresh
   * of a degraded card. Set ONLY in the ready update (the load-error path
   * leaves it alone — the error state has its own always-on branch).
   */
  degraded: boolean
  /**
   * Whether the draft holds edits a save would write — the save/discard
   * disabled semantics (upstream CardShell.dirty). Derived as
   * `patchFor(draft)` non-empty (KD-U2, plan
   * dsh-advisor-plugin-config-card-ux task 2), recomputed on load (seed
   * settled, real config resolved only), every draft mutation, discard and a
   * successful apply — always inside the same `store.update` callback that
   * mutates the draft/seed, never via a snapshot read + second write.
   */
  dirty: boolean
  /** The form draft (seeded from the resolved config; never re-seeded by refreshes). */
  draft: AdvisorDraft
  /** Apply lifecycle feedback. */
  applyState: ApplyState
}

/** The schema-defaulted advisor config used when no config resolves. */
function defaultDraft(): AdvisorDraft {
  return {
    modelMode: 'auxiliary',
    systemPrompt: '',
    immuneTurns: 3,
    maxDeltaMessages: 60,
    nextPromptMaxChars: DEFAULT_NEXT_PROMPT_MAX_CHARS,
    noteMaxChars: DEFAULT_ADVISOR_NOTE_MAX_CHARS,
  }
}

/** A non-empty string field (whitespace-only reads as absent, mirroring the hard gate). */
function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** A bounded integer field with a schema-default fallback. */
function numberField(
  value: unknown,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback
}

/**
 * The draft a resolved gateway config resolves to. Absent keys (the wire
 * normalization omits provider/model/disabledReason) read as missing — the
 * seed never invents values the host does not pin.
 */
function draftOfConfig(config: AdvisorConfigView | undefined): AdvisorDraft {
  const provider = stringField(config?.provider)
  const model = stringField(config?.model)
  return {
    modelMode: config?.modelMode === 'auxiliary' || config?.modelMode === 'custom'
      ? config.modelMode
      : config?.provider !== undefined || config?.model !== undefined ? 'custom' : 'auxiliary',
    provider,
    model,
    systemPrompt: typeof config?.systemPrompt === 'string' ? config.systemPrompt : '',
    immuneTurns: numberField(config?.immuneTurns, 3),
    maxDeltaMessages: numberField(config?.maxDeltaMessages, 60),
    // GitHub issue #155: the two text bounds are schema-defaulted numbers, so
    // the wire always carries them; the fallbacks mirror the schema defaults
    // for the degraded wires (S1 containment).
    nextPromptMaxChars: numberField(
      config?.nextPromptMaxChars,
      DEFAULT_NEXT_PROMPT_MAX_CHARS,
      MIN_NEXT_PROMPT_MAX_CHARS,
      MAX_NEXT_PROMPT_MAX_CHARS,
    ),
    noteMaxChars: numberField(
      config?.noteMaxChars,
      DEFAULT_ADVISOR_NOTE_MAX_CHARS,
      MIN_ADVISOR_NOTE_MAX_CHARS,
      MAX_ADVISOR_NOTE_MAX_CHARS,
    ),
    // The scalar fields show the effective values: the gateway returns the
    // resolved config, so the wire carries both keys whenever the resolver
    // defined them (the schema default fills false on the normal path); this
    // fallback covers the containment wires whose raw entry omitted the key
    // (the gateway's S1 fallback mirrors the raw source verbatim). No
    // maxTokens seed since the 2026-10-18 ruling (budget removed).
    proseFallback: typeof config?.proseFallback === 'boolean' ? config.proseFallback : false,
    // Thinking-effort override (T1 key): absent on the wire → automatic —
    // the seed never invents a value the host does not pin.
    reasoningEffort: stringField(config?.reasoningEffort),
    // Next-prompt switch (plan dsh-advisor-next-prompt-n12, T3): the
    // resolver defaults it to true (src/config.ts `z.boolean().default(true)`)
    // — the seed shows the effective value, so a wire that omitted the key
    // still reads the default rather than inventing the opposite.
    nextPrompt: typeof config?.nextPrompt === 'boolean' ? config.nextPrompt : true,
    // Session default switch (GitHub issue #124): the resolved contract types
    // it as a plain boolean (schema default true), so an omitted-key
    // containment wire still seeds the default — never the opt-in behavior.
    defaultEnabled: typeof config?.defaultEnabled === 'boolean' ? config.defaultEnabled : true,
  }
}

/** KD-S4 client-form gate: a non-empty provider and model are required in custom mode. */
function gateFailure(draft: AdvisorDraft): 'provider' | 'model' | undefined {
  if (draft.modelMode !== 'custom') return undefined
  if (draft.provider === undefined) return 'provider'
  if (draft.model === undefined) return 'model'
  return undefined
}

/**
 * The advisor settings card controller (one per settings surface).
 */
export class AdvisorSettingsStore {
  /** The snapshot the card renders from (uSES-safe store). */
  readonly store: SnapshotStore<AdvisorSettingsState> = createSnapshotStore<AdvisorSettingsState>({
    status: 'idle',
    error: null,
    writable: false,
    providers: [],
    modelsByProvider: {},
    modelsEmptyReason: {},
    modelReasoning: {},
    modelReasoningState: {},
    namespaces: {},
    advisorPresent: false,
    // qc1 S-2: the degraded latch defaults false — a first mount / healthy
    // card is never degraded, so a healthy first load renders nothing (the
    // latch only flips on a settled degraded ready state).
    degraded: false,
    // KD-U2: dirty derives from the patch diff against the seed
    // (recomputeDirty below — patchFor non-empty), recomputed on
    // load/mutation/discard/apply; the store default is clean.
    dirty: false,
    draft: defaultDraft(),
    applyState: { kind: 'idle' },
  })

  /** Latest load wins; an older response never overwrites a newer one. */
  private generation = 0

  /** Host-scoped model catalog; cached only on success (a transient failure stays uncached and is refetched). */
  private catalog: ModelCatalog['groups'] | undefined

  /** In-flight host-scoped catalog fetch; one promise shared across providers. */
  private catalogPromise: Promise<void> | undefined

  /**
   * Bumped by every successful load(): an in-flight catalog fetch started
   * before a bump is stale (the connection/reset invalidation that triggered
   * the reload happened mid-fetch) and caches nothing (qc1 W-1 / qc3 S-1).
   */
  private catalogGeneration = 0

  /** In-flight model resolutions (one per provider). */
  private inflightModels = new Set<string>()

  /**
   * In-flight capability resolutions, one promise per
   * `${provider}\u0000${model}` key. The promise IS the dedupe identity: a
   * stale settle can only clear the entry it registered, never a successor's
   * (qc3 S-1).
   */
  private inflightReasoning = new Map<string, Promise<void>>()

  /**
   * Bumped by every successful load(): a capability fetch started before the
   * bump is stale (the invalidation that triggered the reload happened
   * mid-fetch) and caches nothing — the same generation-fence shape as
   * `catalogGeneration` (qc1 W-1 / qc3 S-1).
   */
  private reasoningGeneration = 0

  /** The draft is seeded once (first load); refreshes never clobber edits. */
  private draftSeeded = false

  /** The resolved advisor config at the last get/apply (patch diff baseline). */
  private seed: AdvisorDraft = defaultDraft()

  /**
   * @param remote - the client Remote assembly face (llm/settings/models
   *   namespaces) for the provider/model directory (the advisor namespace is
   *   NOT on that wire).
   * @param rpc - the connection's generic RPC caller for the host gateway
   *   channel (`/api`), injected from the connection handle.
   */
  constructor(
    private readonly remote: AdvisorStoreRemote,
    private readonly rpc: ClientConnectionRpc,
    private readonly schema: SettingsSchemaOperations,
  ) {}

  /** Profile-declared models (the provider's `models` directory), when the profile has one. */
  private profileModels(profile: unknown): readonly ModelOption[] | undefined {
    const models = this.schema.getPath(profile, ['models'])
    if (!Array.isArray(models)) return undefined
    return models.flatMap((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null) return []
      const model = entry as { id?: unknown; name?: unknown; description?: unknown }
      if (typeof model.id !== 'string' || model.id.length === 0) return []
      return [{
        id: model.id,
        name: typeof model.name === 'string' ? model.name : model.id,
        ...typeof model.description === 'string' ? { description: model.description } : {},
      }]
    })
  }

  /**
   * Refresh the whole page snapshot: the provider directory and the settings
   * namespaces in parallel, then the advisor config over the gateway channel,
   * then the provider join and the draft seed. A provider-directory failure
   * keeps the last good rows and surfaces the error; an `advisor.get` failure
   * is NOT a page error (KD-G5 — the card shows the config-channel notice,
   * the provider directory stays usable). The draft is seeded only on the
   * first load — pushed refreshes never discard in-progress edits (mirror the
   * ProviderEditor draft lifetime).
   * @returns nothing; the snapshot carries the outcome.
   */
  async load(): Promise<void> {
    const generation = ++this.generation
    this.store.update((s) => { s.status = 'loading'; s.error = null })
    let providers: LlmConfigurableProvider[]
    let writable: boolean
    let views: SettingsNamespaceView[]
    try {
      const [providersResult, settingsResult] = await Promise.all([
        this.remote.llm.listConfigurableProviders(),
        this.remote.settings.describe(),
      ])
      if (!providersResult.ok) throw new Error(providersResult.error.message)
      if (!settingsResult.ok) throw new Error(settingsResult.error.message)
      providers = providersResult.value
      writable = settingsResult.value.writable
      views = settingsResult.value.namespaces
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((s) => {
        s.status = 'error'
        s.error = error instanceof Error ? error.message : String(error)
      })
      return
    }
    if (generation !== this.generation) return

    // The advisor config rides the gateway channel, NOT describe (the
    // namespace is off the apiproxy whitelist). A get failure — transport
    // down, gateway not ready, no settings service on the host — resolves to
    // advisorPresent=false (config-channel notice), never a hard load error.
    let config: AdvisorConfigView | undefined
    try {
      const getResult = await this.rpc.call('/api', 'advisor/get', { args: {} })
      if (getResult.ok) {
        config = (getResult.value as { config: AdvisorConfigView }).config
      }
    } catch {
      // Unreachable channel → same notice path (KD-G5 fallback).
    }
    if (generation !== this.generation) return

    const namespaces: Record<string, SettingsNamespaceView> = Object.fromEntries(
      views.map(view => [view.ns, view]),
    )
    const options: ProviderOption[] = []
    for (const entry of providers) {
      const namespace = namespaces[entry.settingsNs]
      const configured = namespace !== undefined
        && (entry.settingsPath.length === 0 || this.schema.getPath(namespace.value, entry.settingsPath) !== undefined)
      if (!configured) continue
      options.push({
        provider: entry.provider,
        displayName: entry.displayName,
        settingsNs: entry.settingsNs,
        settingsPath: entry.settingsPath,
        configured,
      })
    }
    this.seed = draftOfConfig(config)
    // The draft is seeded only from a REAL config (QC tri I-1): when the
    // first load's get fails (gateway down), seeding the schema defaults and
    // marking the draft seeded would freeze the form on defaults — once the
    // gateway recovered, the seed would refresh to the actual config but the
    // draft would not re-seed, and an Apply (diffed against the correct seed)
    // would send a full-default patch and wipe the real configuration. Gate
    // both the seed and the seeded flag on the config having resolved.
    if (!this.draftSeeded && config !== undefined) {
      this.store.update((s) => { s.draft = this.seed })
      this.draftSeeded = true
    }
    // Invalidation refresh (qc1 W-1 / qc3 S-1): a pushed invalidation — the
    // connection/reset and the granular remote events (plan 003 / status R3:
    // settings/document-updated + llm/adapters-updated, see
    // src/client/index.ts — event → refreshIfLoaded → load()) — must
    // re-resolve model options from the fresh directory — the per-provider
    // model caches and the host-scoped catalog are store-lifetime otherwise,
    // and `ensureModels` early-returns once a provider has resolved. The
    // catalog-level in-flight guard + success-only failure caching stay; the
    // end-of-load `ensureModels(selected)` below then re-resolves the stored
    // provider's options on every invalidation without clobbering in-progress
    // draft edits (the draft is seeded once).
    this.catalogGeneration += 1
    this.catalog = undefined
    this.catalogPromise = undefined
    this.inflightModels.clear()
    this.reasoningGeneration += 1
    this.inflightReasoning.clear()
    this.store.update((s) => {
      s.status = 'ready'
      s.error = null
      s.writable = writable
      s.providers = options
      s.namespaces = namespaces
      s.advisorPresent = config !== undefined
      // qc1 S-2: the degraded latch mirrors advisorPresent on every SETTLED
      // ready update — during a subsequent refresh (status 'loading') the
      // card derives its degraded notice from this latch, so the config-
      // channel notice never disappears for the refresh window.
      s.degraded = config === undefined
      s.modelsByProvider = {}
      s.modelsEmptyReason = {}
      s.modelReasoning = {}
      s.modelReasoningState = {}
      // KD-U2 dirty recompute point: the seed just settled (line above — the
      // same synchronous tick, no await in between). Only a REAL resolved
      // config recomputes — on a get failure the draft keeps its previous
      // dirty state against the last-known-good seed (the unseeded first-load
      // failure path stays clean). A refresh whose host values now match the
      // draft (another session saved) correctly flips dirty back to false.
      if (config !== undefined) s.dirty = this.recomputeDirty(s.draft)
    })
    // Model options for the provider already selected by the stored config,
    // so a freshly opened form shows the options without interaction; the
    // stored pair's thinking-effort capability resolves the same way (T3).
    const selected = this.seed.provider
    if (selected !== undefined && options.some(option => option.provider === selected)) {
      void this.ensureModels(selected)
      const seedModel = this.seed.model
      if (seedModel !== undefined) void this.ensureModelReasoning(selected, seedModel)
    }
    // task-3 review R1: a pushed invalidation can reload while an edit is in
    // flight — the preserved draft may hold a DIFFERENT complete pair than
    // the seed (Discard still rewinds to the seed, so both pairs stay
    // resolvable). The invalidation above cleared every capability entry, so
    // re-resolve the draft's pair as well; the keyed cache/in-flight dedupe
    // makes the call free when both pairs match, and the draft itself is
    // never touched here.
    const draft = this.store.getSnapshot().draft
    if (draft.provider !== undefined
      && draft.model !== undefined
      && options.some(option => option.provider === draft.provider)) {
      void this.ensureModelReasoning(draft.provider, draft.model)
    }
  }

  /**
   * Resolve the model options for one provider (KD-S2): profile-declared
   * `models` win; otherwise the `models.catalog` group for that
   * provider; neither → empty options + a reason. The host-scoped catalog is
   * fetched at most once (concurrent first resolutions share one in-flight
   * fetch) and cached only on success. No-op for unconfigured providers.
   * @param provider - provider route id.
   * @returns nothing; the snapshot carries the outcome.
   */
  async ensureModels(provider: string): Promise<void> {
    if (this.inflightModels.has(provider)) return
    const state = this.store.getSnapshot()
    if (Object.hasOwn(state.modelsByProvider, provider) || Object.hasOwn(state.modelsEmptyReason, provider)) return
    const option = state.providers.find(candidate => candidate.provider === provider)
    if (option === undefined) return // not a configured provider — nothing to offer
    const namespace = state.namespaces[option.settingsNs]
    const profile = namespace !== undefined ? this.schema.getPath(namespace.value, option.settingsPath) : undefined
    const declared = this.profileModels(profile)
    if (declared !== undefined) {
      this.store.update((s) => {
        if (declared.length > 0) {
          s.modelsByProvider = { ...s.modelsByProvider, [provider]: declared }
        } else {
          s.modelsEmptyReason = { ...s.modelsEmptyReason, [provider]: 'profile-empty' }
        }
      })
      return
    }
    this.inflightModels.add(provider)
    try {
      // Resolve from the catalog, re-looping when a load() invalidated the
      // catalog mid-flight (qc1 W-1 / qc3 S-1): a fetch started before the
      // invalidation is stale and must not cache stale/empty data — the
      // generation check below detects it and starts a fresh fetch.
      let group: ModelCatalog['groups'][number] | undefined
      for (;;) {
        if (this.catalog === undefined) {
          // One shared in-flight fetch: concurrent first resolutions for
          // different providers must not double-call models.catalog.
          if (this.catalogPromise === undefined) {
            const fetch = this.fetchCatalog()
            const tracked = fetch.finally(() => {
              // Only the owner clears the slot: a load() may have replaced
              // the promise (invalidation during a fetch), and the stale
              // finally must not clobber the newer one.
              if (this.catalogPromise === tracked) this.catalogPromise = undefined
            })
            this.catalogPromise = tracked
          }
          const generation = this.catalogGeneration
          await this.catalogPromise
          if (generation !== this.catalogGeneration) continue // stale mid-flight → refetch fresh
        }
        group = this.catalog?.find(candidate => candidate.id === provider)
        break
      }
      const options = group?.models ?? []
      this.store.update((s) => {
        if (options.length > 0) {
          s.modelsByProvider = { ...s.modelsByProvider, [provider]: options }
        } else {
          const reason: ModelsEmptyReason = group === undefined ? 'unavailable' : 'catalog-empty'
          s.modelsEmptyReason = { ...s.modelsEmptyReason, [provider]: reason }
        }
      })
    } finally {
      this.inflightModels.delete(provider)
    }
  }

  /**
   * Fetch the host-scoped model catalog. A failure (wire rejection or throw)
   * leaves the cache empty so the next resolution refetches — a transient
   * failure is never sticky for the store lifetime. A fetch started before a
   * load() bumped `catalogGeneration` is stale (the invalidation that caused
   * the reload happened mid-fetch) and caches nothing.
   */
  private async fetchCatalog(): Promise<void> {
    const generation = this.catalogGeneration
    try {
      const response = await this.remote.models.catalog()
      if (generation !== this.catalogGeneration) return
      this.catalog = response.ok ? response.value.groups : undefined
    } catch {
      if (generation === this.catalogGeneration) this.catalog = undefined
    }
  }

  /**
   * Resolve the thinking-effort options for one model through the T2
   * capability endpoint (`advisor/modelReasoning`, plan
   * dsh-advisor-reasoning-effort), keyed by `${provider}\u0000${model}`. At
   * most one fetch per key (concurrent first resolutions share the in-flight
   * work) and cached on success only; the endpoint's definitive no-efforts
   * verdict latches 'unavailable' (the select degrades to the auto option)
   * without polluting the options record. A lookup FAILURE latches nothing,
   * so a later call re-probes. A fetch started before a load() bump is stale
   * and caches nothing (the same generation-fence shape as the catalog fetch,
   * qc1 W-1 / qc3 S-1). No-op without a complete pair.
   * @param provider - provider route id.
   * @param model - model id.
   * @returns nothing; the snapshot carries the outcome.
   */
  async ensureModelReasoning(provider: string, model: string): Promise<void> {
    const key = `${provider}\u0000${model}`
    if (this.inflightReasoning.has(key)) return
    const state = this.store.getSnapshot()
    if (Object.hasOwn(state.modelReasoning, key) || Object.hasOwn(state.modelReasoningState, key)) return
    this.store.update((s) => {
      s.modelReasoningState = { ...s.modelReasoningState, [key]: 'loading' }
    })
    const tracked = this.fetchModelReasoning(key, provider, model)
    this.inflightReasoning.set(key, tracked)
    try {
      await tracked
    } finally {
      // Identity guard (qc3 S-1): load() clears the map mid-flight and a
      // successor may claim the same key before this fetch settles — a stale
      // settle must leave that successor's marker alone. Only a fetch that is
      // still the current owner clears its own entry.
      if (this.inflightReasoning.get(key) === tracked) this.inflightReasoning.delete(key)
    }
  }

  /**
   * One capability fetch for `key` — the promise the in-flight dedupe tracks.
   * Never rejects: only the DEFINITIVE no-efforts verdict latches
   * 'unavailable'; a lookup failure (tagged `-failed`, `ok:false` transport
   * failure, or a throw) drops the key's marker so the next
   * `ensureModelReasoning` re-probes.
   */
  private async fetchModelReasoning(key: string, provider: string, model: string): Promise<void> {
    const generation = this.reasoningGeneration
    try {
      const result = await this.rpc.call('/api', 'advisor/modelReasoning', { args: { provider, model } })
      if (generation !== this.reasoningGeneration) return
      const payload = result.ok ? result.value as AdvisorModelReasoningPayload : undefined
      if (payload !== undefined && 'efforts' in payload) {
        this.store.update((s) => {
          s.modelReasoning = { ...s.modelReasoning, [key]: payload.efforts }
          s.modelReasoningState = { ...s.modelReasoningState, [key]: 'ready' }
        })
      } else if (payload?.error.tag === 'advisor/model-reasoning-unavailable') {
        // Definitive verdict: the model declares nothing selectable — the
        // select degrades to the auto option for this key.
        this.store.update((s) => {
          s.modelReasoningState = { ...s.modelReasoningState, [key]: 'unavailable' }
        })
      } else {
        // `advisor/model-reasoning-failed` (adapter throw / deadline) or a
        // transport failure (ok:false): NOT a verdict — a transient failure
        // must not read as a permanent "declares nothing" (the runtime side
        // of the same plan never caches a resolution failure either).
        this.dropReasoningState(key)
      }
    } catch {
      if (generation === this.reasoningGeneration) this.dropReasoningState(key)
    }
  }

  /**
   * Drop one capability marker so the key re-probes on the next
   * `ensureModelReasoning` (its `hasOwn` early-exit keys off this record).
   */
  private dropReasoningState(key: string): void {
    this.store.update((s) => {
      const next = { ...s.modelReasoningState }
      delete next[key]
      s.modelReasoningState = next
    })
  }

  /** Set or clear the provider ('' clears); switches invalidate the chosen model. */
  setProvider(provider: string): void {
    const trimmed = provider.trim()
    this.store.update((s) => {
      const draft = s.draft as unknown as Record<string, unknown>
      const withoutProvider = trimmed.length === 0
        ? this.schema.deletePath(draft, ['provider'])
        : this.schema.setPath(draft, ['provider'], trimmed)
      // A provider switch invalidates the previously chosen model.
      s.draft = this.schema.deletePath(withoutProvider, ['model']) as unknown as AdvisorDraft
      s.applyState = { kind: 'idle' }
      s.dirty = this.recomputeDirty(s.draft)
    })
    if (trimmed.length > 0) void this.ensureModels(trimmed)
  }

  /** Switch between the official auxiliary model and the explicit custom pair. */
  setModelMode(mode: 'auxiliary' | 'custom'): void {
    this.setField('modelMode', mode)
  }

  /** Set or clear the model ('' clears); a chosen model resolves its thinking-effort capability. */
  setModel(model: string): void {
    const trimmed = model.trim()
    if (trimmed.length === 0) this.clearField('model')
    else this.setField('model', trimmed)
    const { provider } = this.store.getSnapshot().draft
    if (provider !== undefined && trimmed.length > 0) void this.ensureModelReasoning(provider, trimmed)
  }

  /**
   * Set or clear the thinking-effort override ('' = automatic — the runtime
   * sends the smallest effort the selected model declares).
   */
  setReasoningEffort(value: string): void {
    const trimmed = value.trim()
    if (trimmed.length === 0) this.clearField('reasoningEffort')
    else this.setField('reasoningEffort', trimmed)
  }

  /** Set the system prompt override. */
  setSystemPrompt(prompt: string): void {
    this.setField('systemPrompt', prompt)
  }

  /** Set the immune-turns cooldown (int ≥ 0; non-numeric input keeps the current value; undefined clears → omitted from patch). */
  setImmuneTurns(value: number | undefined): void {
    if (value === undefined) {
      this.clearField('immuneTurns')
      return
    }
    this.setField('immuneTurns', this.clampInt(value, this.store.getSnapshot().draft.immuneTurns ?? 0))
  }

  /** Set the delta-message window (int ≥ 0; non-numeric input keeps the current value; undefined clears → omitted from patch). */
  setMaxDeltaMessages(value: number | undefined): void {
    if (value === undefined) {
      this.clearField('maxDeltaMessages')
      return
    }
    this.setField('maxDeltaMessages', this.clampInt(value, this.store.getSnapshot().draft.maxDeltaMessages ?? 0))
  }

  /** Set the opt-in prose fallback (KD-I2, issue #102). */
  setProseFallback(value: boolean): void {
    this.setField('proseFallback', value)
  }

  /** Set the next-prompt suggestion switch (plan dsh-advisor-next-prompt-n12, T3). */
  setNextPrompt(value: boolean): void {
    this.setField('nextPrompt', value)
  }

  /** Set the session default switch (GitHub issue #124). */
  setDefaultEnabled(value: boolean): void {
    this.setField('defaultEnabled', value)
  }

  /**
   * Set the next-prompt suggestion bound (GitHub issue #155). Only floors the
   * value: the input is controlled and fires per keystroke, so clamping to the
   * range here would rewrite the operator's partial entry (typing "2" would
   * snap to 50). `apply()` clamps to [50, 2000] once and writes it back. A
   * cleared input omits the key from the patch (the stored value stands).
   */
  setNextPromptMaxChars(value: number | undefined): void {
    if (value === undefined) {
      this.clearField('nextPromptMaxChars')
      return
    }
    this.setField('nextPromptMaxChars', this.clampInt(
      value,
      this.store.getSnapshot().draft.nextPromptMaxChars ?? DEFAULT_NEXT_PROMPT_MAX_CHARS,
      0,
    ))
  }

  /** Set the delivered advice-note bound (GitHub issue #155); floored only — `apply()` clamps to [128, 4096]. */
  setNoteMaxChars(value: number | undefined): void {
    if (value === undefined) {
      this.clearField('noteMaxChars')
      return
    }
    this.setField('noteMaxChars', this.clampInt(
      value,
      this.store.getSnapshot().draft.noteMaxChars ?? DEFAULT_ADVISOR_NOTE_MAX_CHARS,
      0,
    ))
  }

  /**
   * Refuse in a read-only environment (store-side defense-in-depth for the
   * W-1 invariant — a write must never be issued when the UI declares the
   * settings service read-only), then validate the draft (KD-S4 gate) and
   * write the changed keys as a config patch through the gateway channel
   * (`/api/advisor/set`). Any failure (business rejection or transport)
   * surfaces the message failure and keeps the form for retry — the gateway
   * merge has no revision guard, so the old settings-conflict branch is
   * replaced by plain error handling (KD-G3). Nothing to write → the apply
   * reports saved without a call.
   * @returns nothing; the apply state carries the outcome.
   */
  async apply(): Promise<void> {
    const state = this.store.getSnapshot()
    // W-1 (qc2 fix wave): the writable guard comes FIRST — before the client
    // gate check AND the empty-patch shortcut. In read-only the patch cannot
    // land, so the failure reports that instead of claiming a no-op save;
    // the card's disabled terms cover the UI, this guard closes the
    // store-side gap a mid-session writable flip (invalidation refresh
    // returns writable=false while staged edits survive) would otherwise
    // leave open.
    if (!state.writable) {
      this.store.update((s) => {
        s.applyState = {
          kind: 'error',
          failure: { kind: 'message', message: 'advisor: settings service is read-only — configuration cannot be written' },
        }
      })
      return
    }
    const gate = gateFailure(state.draft)
    if (gate !== undefined) {
      this.store.update((s) => {
        s.applyState = { kind: 'error', failure: { kind: 'gate', reason: gate } }
      })
      return
    }
    // GitHub issue #155: the two bound inputs floor per keystroke but allow an
    // out-of-range entry while it is being typed. Clamp once here — after both
    // refusing guards (read-only, gate), so a refused save never rewrites the
    // staged draft — and write the result back so the card shows the value
    // that is actually sent.
    const pending = this.store.getSnapshot()
    const nextBound = pending.draft.nextPromptMaxChars === undefined
      ? undefined
      : this.clampInt(pending.draft.nextPromptMaxChars, DEFAULT_NEXT_PROMPT_MAX_CHARS, MIN_NEXT_PROMPT_MAX_CHARS, MAX_NEXT_PROMPT_MAX_CHARS)
    const noteBound = pending.draft.noteMaxChars === undefined
      ? undefined
      : this.clampInt(pending.draft.noteMaxChars, DEFAULT_ADVISOR_NOTE_MAX_CHARS, MIN_ADVISOR_NOTE_MAX_CHARS, MAX_ADVISOR_NOTE_MAX_CHARS)
    if (nextBound !== pending.draft.nextPromptMaxChars || noteBound !== pending.draft.noteMaxChars) {
      this.store.update((s) => {
        // Replace the draft reference like every other write in this store.
        s.draft = {
          ...s.draft,
          ...(nextBound === undefined ? {} : { nextPromptMaxChars: nextBound }),
          ...(noteBound === undefined ? {} : { noteMaxChars: noteBound }),
        }
        s.dirty = this.recomputeDirty(s.draft)
      })
    }
    const settled = this.store.getSnapshot()
    const patch = this.patchFor(settled.draft)
    if (Object.keys(patch).length === 0) {
      this.store.update((s) => {
        s.applyState = { kind: 'saved' }
        // qc3 S-2 (belt-and-braces): recompute dirty in the empty-patch
        // branch too, like every other apply outcome. In every UI-reachable
        // flow dirty is already false here (same derivation, same seed), but
        // the M-7 degraded window — a get-failure refresh clobbers
        // `this.seed` to defaults while skipping the dirty recompute (config
        // undefined) — can leave the snapshot dirty against a stale seed; a
        // programmatic apply then diff-cleans EMPTY against the defaulted
        // seed and would report saved while the pill stayed lit.
        s.dirty = this.recomputeDirty(s.draft)
      })
      return
    }
    this.store.update((s) => { s.applyState = { kind: 'saving' } })
    try {
      const result = await this.rpc.call('/api', 'advisor/set', { args: { patch } })
      if (!result.ok) {
        this.store.update((s) => {
          s.applyState = { kind: 'error', failure: { kind: 'message', message: result.error.message } }
        })
        return
      }
      // The write landed: adopt the returned composed config as the new seed
      // so a follow-up apply diff-cleans against the fresh value even if the
      // reload below fails.
      this.seed = draftOfConfig((result.value as { config: AdvisorConfigView }).config)
      // qc3 N-1: the saved feedback is set BEFORE the reload — a reload
      // failure (status 'error') must not mask the landed write; the card
      // renders the saved line alongside the error+retry view.
      this.store.update((s) => {
        s.applyState = { kind: 'saved' }
        // KD-U2 recompute point: the draft now matches the host (every
        // differing key was written and the returned config was adopted as the
        // seed), so dirty re-derives false here — even if the post-apply
        // reload below fails and leaves the dirty term un-recomputed.
        s.dirty = this.recomputeDirty(s.draft)
      })
      await this.load()
    } catch (error) {
      this.store.update((s) => {
        s.applyState = {
          kind: 'error',
          failure: { kind: 'message', message: error instanceof Error ? error.message : String(error) },
        }
      })
    }
  }

  /**
   * Drop the current draft edits and rewind the form to the last-known host
   * config (the seed from the last get/apply). The card chrome mirrors the
   * upstream plugin cards' Save/Discard pair (KD-4): unlike the upstream
   * staged CardForm, this store's edits mutate the draft in place, so discard
   * rewinds the draft instead of dropping a staging layer. Pure client-side
   * revert — no gateway write (the host stays the single fact source; a
   * follow-up apply diffs against the restored seed and sends nothing).
   *
   * Invariant (qc3 N-2): a mid-apply discard is UNGUARDED at the store level
   * BY DESIGN — the UI disables Discard while a save is in flight
   * (`disabled={busy}` on the card, `busy = !writable || saving`), so the
   * interleaving cannot occur from the UI and no behavior guard is added
   * here. A programmatic mid-apply discard would only rewind the draft before
   * the in-flight apply adopts the returned config as the new seed — the
   * host write is unaffected.
   */
  discard(): void {
    this.store.update((s) => {
      s.draft = this.seed
      s.applyState = { kind: 'idle' }
      // The draft is exactly the seed again → the diff is empty → clean.
      s.dirty = this.recomputeDirty(s.draft)
    })
  }

  /**
   * The minimal config patch making the effective config match the draft —
   * only keys whose value differs from the last-read seed are sent, so a
   * stale read never clobbers concurrent changes to untouched keys and base
   * (plugin-row) values stay in place. A cleared provider/model the seed pins
   * becomes an explicit `''` override (the gateway merge cannot express an
   * unset, and the resolver treats '' as absent); a cleared reasoningEffort
   * the seed pins writes the same `''` clear (the host resolver normalizes ''
   * back to automatic, RD-1); a cleared number field is omitted (the stored
   * value stays unchanged).
   */
  private patchFor(draft: AdvisorDraft): Record<string, unknown> {
    const patch: Record<string, unknown> = {}
    const always = ['systemPrompt', 'immuneTurns', 'maxDeltaMessages', 'proseFallback', 'nextPrompt', 'defaultEnabled', 'nextPromptMaxChars', 'noteMaxChars'] as const
    for (const key of always) {
      const next = draft[key]
      // A cleared number input (undefined) means "leave the stored value
      // unchanged": omit the key from the patch instead of writing 0.
      if (next === undefined) continue
      if (JSON.stringify(this.seed[key]) !== JSON.stringify(next)) {
        patch[key] = next
      }
    }
    for (const key of ['modelMode', 'provider', 'model', 'reasoningEffort'] as const) {
      const next = draft[key]
      if (next !== undefined) {
        if (JSON.stringify(this.seed[key]) !== JSON.stringify(next)) {
          patch[key] = next
        }
      } else if (this.seed[key] !== undefined) {
        // The resolved seed pins the value (composition base and/or user
        // layer): the gateway merge has no unset, so the explicit empty-string
        // override is the reliable clear — the host resolver treats '' as
        // absent and the client reads it as missing (the wire may still carry
        // the stored ''), keeping the clear stable across later applies.
        patch[key] = ''
      }
      // else: nothing resolves the key → nothing stored, no op.
    }
    return patch
  }

  /**
   * The dirty derivation (KD-U2, plan dsh-advisor-plugin-config-card-ux task
   * 2): the draft holds edits a save would write iff the minimal patch
   * against the current seed is non-empty. Takes the DRAFT being mutated and
   * reads `this.seed` — it must be called INSIDE the same `store.update`
   * callback that mutates the draft/seed, never via a snapshot read + second
   * write (the frozen-snapshot write would be dropped by the snapshot store).
   */
  private recomputeDirty(draft: AdvisorDraft): boolean {
    return Object.keys(this.patchFor(draft)).length > 0
  }

  /** Edit one always-present draft field via the settings schema path writer. */
  private setField(key: string, value: unknown): void {
    this.store.update((s) => {
      s.draft = this.schema.setPath(s.draft as unknown as Record<string, unknown>, [key], value) as unknown as AdvisorDraft
      s.applyState = { kind: 'idle' }
      s.dirty = this.recomputeDirty(s.draft)
    })
  }

  /** Remove one optional draft field via the settings schema path writer. */
  private clearField(key: string): void {
    this.store.update((s) => {
      s.draft = this.schema.deletePath(s.draft as unknown as Record<string, unknown>, [key]) as unknown as AdvisorDraft
      s.applyState = { kind: 'idle' }
      s.dirty = this.recomputeDirty(s.draft)
    })
  }

  /** A bounded integer clamp (int ≥ min, ≤ max); a non-finite input keeps the fallback. */
  private clampInt(value: number, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
    return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback
  }
}

/**
 * Refetch the card snapshot only after its first load: an unopened Advisor
 * card must not fetch on background invalidations.
 * @param controller - the card store.
 */
export function refreshIfLoaded(controller: AdvisorSettingsStore): void {
  if (controller.store.getSnapshot().status === 'idle') return
  void controller.load()
}

// ---------------------------------------------------------------------------
// Session model surface (B2 — issue #88 web session control)
// ---------------------------------------------------------------------------

/**
 * The wire `snapshot` value of `/api/advisor/getSession` and of a successful
 * `/api/advisor/setSessionModel` — client mirror of the node-side
 * `AdvisorSessionSnapshotWire` (src/gateway.ts). Kept as a local structural
 * type because the client bundle may not value-import the node-side module;
 * the wire normalization omits absent keys (modelOverride / modelSource /
 * effectiveModel / reasoningEffortOverride / reasoningEffort /
 * disabledReason are simply missing from the JSON).
 */
export interface AdvisorSessionSnapshotView {
  /** The session the snapshot describes (echoes the request's binding). */
  sessionId: string
  /** Effective switch for this session (session override ?? global). */
  enabled: boolean
  /** Live-session lifetime marker — the snapshot is never durable. */
  lifetime: 'live-session'
  /** The session's pinned atomic pair; absent while it inherits. */
  modelOverride?: { provider: string; model: string }
  /** The session override mode (official auxiliary model or custom pair). */
  modelOverrideMode?: 'auxiliary' | 'custom'
  /** The effective model mode for this session. */
  modelMode?: 'auxiliary' | 'custom'
  /** Where the effective route comes from; present iff a pair exists. */
  modelSource?: 'session' | 'global'
  /** The effective route; absent when neither level has a complete pair. */
  effectiveModel?: { provider: string; model: string }
  /** The session-pinned effort (GitHub issue #142); absent = inherit. */
  reasoningEffortOverride?: string
  /**
   * The effort outcome the live runtime recorded (sent id + source, and
   * where a configured effort came from); absent when the session has no
   * runtime — the client never invents a value.
   */
  reasoningEffort?: {
    readonly source: string
    readonly effective?: string
    readonly configured?: string
    readonly origin?: 'global' | 'session'
  }
  /** Present iff the S4 explicit gate blocks model calls. */
  disabledReason?: string
}

/**
 * One `setSessionModel` selection on the wire: an atomic pair with an
 * optional effort (absent = inherit the global value), or null (= reset).
 * An absent effort is OMITTED from the object — never sent
 * present-as-undefined (the gateway result validation rejects undefined).
 */
export type AdvisorSessionSelection = {
  readonly mode: 'auxiliary'
} | {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
} | null

/**
 * The RPC result union of the session endpoints: a snapshot, or a
 * plugin-domain tagged error carried in the returned data (never a thrown
 * coded failure — the dsh failure vocabulary stays frozen).
 */
export interface AdvisorSessionRpcPayload {
  snapshot?: AdvisorSessionSnapshotView
  error?: { tag: string; message: string }
}

/** The session header action's menu snapshot. */
export interface AdvisorSessionMenuState {
  /** idle → loading (first fetch) → ready; refreshes keep `snapshot` visible. */
  phase: 'idle' | 'loading' | 'ready'
  /** The authoritative snapshot; null until the first successful load. */
  snapshot: AdvisorSessionSnapshotView | null
  /** Last failure text for display (null when healthy). */
  error: string | null
  /**
   * Latch: the session control surface is unavailable (no elected owner on
   * the host, the target session is unknown/disposed, or the channel failed).
   * An unavailable menu offers NO writes — it never falls back to the global
   * `advisor/set` channel. Recovered by a later successful refresh.
   */
  unavailable: boolean
  /** A set/reset write is in flight. */
  pending: boolean
  /**
   * The declared reasoning efforts of the CURRENTLY selected staged pair
   * (empty until a lookup succeeds). The list is bound to its pair: starting
   * a lookup for a different pair clears it immediately, so a failure can
   * never resurface another model's ids under the newly selected one.
   */
  reasoningEfforts: readonly { readonly id: string; readonly name: string }[]
  /** Capability lookup state for the currently selected staged pair. */
  reasoningStatus: 'idle' | 'loading' | 'ready' | 'unavailable'
}

/**
 * Per-session controller for the session header's Advisor action (one
 * instance per session — the slot renderer memoizes the inject face per
 * entry × session scope binding, so the instance lives and dies with the
 * binding). Every call sends ITS OWN `sessionId` and commits only into its
 * own store: a late response for an old binding can never mutate another
 * session's state (the structural binding fence). Ordering within one session
 * is fenced by a monotonic `requestSeq` — a newer open/refresh/write
 * supersedes an unresolved older op, whose settle is discarded wholesale
 * (the same generation-fence shape the host controller uses).
 */
export class AdvisorSessionModelController {
  readonly sessionId: string

  /** The snapshot the menu renders from (uSES-safe store). */
  readonly store: SnapshotStore<AdvisorSessionMenuState> = createSnapshotStore<AdvisorSessionMenuState>({
    phase: 'idle',
    snapshot: null,
    error: null,
    unavailable: false,
    pending: false,
    reasoningEfforts: [],
    reasoningStatus: 'idle',
  })

  /** Fence token: a newer op makes every older settle stale. */
  private requestSeq = 0

  /**
   * Fence token for capability lookups, INDEPENDENT of {@link requestSeq}:
   * a newer `loadReasoning` supersedes an older unresolved one, but a
   * lookup never invalidates an in-flight refresh/write settle (and is not
   * invalidated by one) — a mid-refresh model pick cannot strand the panel
   * at `Loading…`.
   */
  private reasoningSeq = 0

  /**
   * The pair the current `reasoningEfforts` belong to
   * (`${provider}\u0000${model}`); undefined while no pair has resolved.
   * The option list is bound to this pair: a lookup for a DIFFERENT pair
   * clears the list up front, so a failed lookup can never resurface
   * another model's declared ids under the newly selected one.
   */
  private reasoningKey: string | undefined

  /** Last consumed refresh-signal epoch (reconnect / focus bumps). */
  private lastSignal: number | undefined

  constructor(sessionId: string, private readonly rpc: ClientConnectionRpc) {
    this.sessionId = sessionId
  }

  /**
   * Record the refresh-signal epoch and report whether it is NEW. The open
   * handler always refetches and merely marks the signal current; the render
   * watcher calls this while open and refetches only on a true return (a
   * reconnect/focus bump). Idempotent per epoch, so a re-render never
   * double-fetches.
   */
  takeSignal(epoch: number): boolean {
    if (this.lastSignal === epoch) return false
    this.lastSignal = epoch
    return true
  }

  /**
   * Fetch the authoritative snapshot (`/api/advisor/getSession`). Called on
   * menu open and on every refresh signal while open. A stale settle (a newer
   * op superseded this fetch) touches nothing. An `advisor/unavailable` /
   * `advisor/session-unknown` tag or a transport failure latches
   * `unavailable` (writes stay off until a later successful refresh); other
   * tagged outcomes leave the surface usable with the error shown.
   */
  async refresh(): Promise<void> {
    const seq = ++this.requestSeq
    this.store.update((s) => {
      s.phase = 'loading'
      // A refresh supersedes in-flight write feedback; the write may still
      // land host-side — the refresh result is the authoritative state.
      s.pending = false
      s.error = null
    })
    let payload: AdvisorSessionRpcPayload | undefined
    let transport: string | undefined
    try {
      const result = await this.rpc.call('/api', 'advisor/getSession', { args: { sessionId: this.sessionId } })
      if (seq !== this.requestSeq) return
      if (result.ok) payload = result.value as AdvisorSessionRpcPayload
      else transport = result.error.message
    } catch (error) {
      if (seq !== this.requestSeq) return
      transport = error instanceof Error ? error.message : String(error)
    }
    this.applyOutcome(payload, transport, seq)
  }

  /**
   * Pin the atomic `{provider, model}` pair — with an optional reasoning
   * effort, absent = inherit the global value (GitHub issue #142) — for THIS
   * session (`/api/advisor/setSessionModel`). The effort rides INSIDE the
   * selection object and is omitted entirely when undefined (the gateway
   * result validation rejects present-as-undefined). Refuses outright while
   * `unavailable` (store-side defense-in-depth — an unavailable menu must
   * never issue a write, and must never fall back to the global `advisor/set`
   * channel). The host validates the pair and effort through the same rules
   * as the `/advisor model set` command face.
   */
  async setSessionModel(provider: string, model: string, reasoningEffort?: string): Promise<void> {
    await this.write(reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort })
  }

  /**
   * Resolve the declared reasoning efforts for one staged pair through the
   * EXISTING capability endpoint (`/api/advisor/modelReasoning` — the same
   * metadata channel the settings card uses; no second path). Rides its OWN
   * monotonic fence (`reasoningSeq`): a lookup whose settle is superseded by
   * a newer lookup touches nothing, while a lookup never invalidates an
   * in-flight refresh/write settle (and is not invalidated by one). The
   * option list is bound to its pair: starting a lookup for a different
   * pair clears the previous options immediately, so a failed lookup latches
   * `unavailable` for the pair without ever resurfacing another model's ids
   * under the newly selected one. A same-pair re-probe failure keeps the
   * options (they still describe this pair — nothing invented).
   * @param provider - staged provider route id.
   * @param model - staged model id.
   */
  async loadReasoning(provider: string, model: string): Promise<void> {
    const key = `${provider}\u0000${model}`
    const seq = ++this.reasoningSeq
    if (key !== this.reasoningKey) {
      // Different pair (or none resolved yet): the current options, if any,
      // belong to another model — drop them BEFORE the fetch so no failure
      // path can leave them selectable under the new pair (AC6).
      this.reasoningKey = undefined
      this.store.update((s) => {
        s.reasoningEfforts = []
        s.reasoningStatus = 'loading'
      })
    } else {
      this.store.update((s) => {
        s.reasoningStatus = 'loading'
      })
    }
    let payload: AdvisorModelReasoningPayload | undefined
    try {
      const result = await this.rpc.call('/api', 'advisor/modelReasoning', { args: { provider, model } })
      if (seq !== this.reasoningSeq) return
      if (result.ok) payload = result.value as AdvisorModelReasoningPayload
    } catch {
      if (seq !== this.reasoningSeq) return
    }
    if (payload !== undefined && 'efforts' in payload) {
      this.reasoningKey = key
      this.store.update((s) => {
        s.reasoningEfforts = payload.efforts
        s.reasoningStatus = 'ready'
      })
    } else {
      this.store.update((s) => {
        s.reasoningStatus = 'unavailable'
      })
    }
  }

  /**
   * Drop the session pin and re-inherit the CURRENT global defaults
   * (`selection: null`). Never touches the enable override; reset to a
   * missing global pair still succeeds — the returned snapshot reports the
   * gate-blocked/no-call state, which the menu renders truthfully.
   */
  async resetSessionModel(): Promise<void> {
    await this.write(null)
  }

  /** Use the official auxiliary model for THIS session only. */
  async setSessionAuxiliary(): Promise<void> {
    await this.write({ mode: 'auxiliary' })
  }

  /** Shared write path (both arms ride the same endpoint + fence + outcome mapping). */
  private async write(selection: AdvisorSessionSelection): Promise<void> {
    if (this.store.getSnapshot().unavailable) {
      this.store.update((s) => {
        s.error = 'advisor: the session control surface is unavailable — writes are not offered'
      })
      return
    }
    const seq = ++this.requestSeq
    this.store.update((s) => {
      s.pending = true
      s.error = null
    })
    let payload: AdvisorSessionRpcPayload | undefined
    let transport: string | undefined
    try {
      const result = await this.rpc.call('/api', 'advisor/setSessionModel', {
        args: { sessionId: this.sessionId, selection },
      })
      if (seq !== this.requestSeq) return
      if (result.ok) payload = result.value as AdvisorSessionRpcPayload
      else transport = result.error.message
    } catch (error) {
      if (seq !== this.requestSeq) return
      transport = error instanceof Error ? error.message : String(error)
    }
    this.applyOutcome(payload, transport, seq)
  }

  /**
   * Commit one settled outcome. Guards (seq checked by the callers before
   * reaching here): tagged `advisor/unavailable` / `advisor/session-unknown`
   * and transport failures latch `unavailable` (no writes offered, last good
   * snapshot kept for context); other tagged outcomes keep the surface usable
   * and surface the message (the host left the previous selection untouched);
   * a snapshot commits as the new authoritative state.
   */
  private applyOutcome(payload: AdvisorSessionRpcPayload | undefined, transport: string | undefined, seq: number): void {
    if (seq !== this.requestSeq) return
    const tagged = payload?.error
    if (transport !== undefined || tagged?.tag === 'advisor/unavailable' || tagged?.tag === 'advisor/session-unknown') {
      this.store.update((s) => {
        s.phase = 'ready'
        s.unavailable = true
        s.pending = false
        s.error = transport ?? tagged?.message ?? 'advisor: the session control surface is unavailable'
      })
      return
    }
    if (tagged !== undefined) {
      this.store.update((s) => {
        s.phase = 'ready'
        s.pending = false
        s.error = tagged.message
      })
      return
    }
    const snapshot = payload?.snapshot
    if (snapshot === undefined) {
      // Malformed payload — treat like an unavailable channel rather than
      // rendering an invented state.
      this.store.update((s) => {
        s.phase = 'ready'
        s.unavailable = true
        s.pending = false
        s.error = 'advisor: the session endpoint returned no snapshot'
      })
      return
    }
    this.store.update((s) => {
      s.phase = 'ready'
      s.snapshot = snapshot
      s.unavailable = false
      s.pending = false
      s.error = null
    })
  }
}
