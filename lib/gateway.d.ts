/**
 * T1 (plan dsh-advisor-settings-gateway-n5) — host-side `advisor` config
 * gateway: the `/api/advisor/get` + `/api/advisor/set` Remote endpoints, the
 * B2 per-session model endpoints, and the T2 read-only
 * `/api/advisor/modelReasoning` capability query (plan
 * dsh-advisor-reasoning-effort).
 *
 * Transport: the typertGateway `/api` interceptor is the single host-wide RPC
 * slot (a plugin must NOT `connection.rpc.intercept('/api')` again — it would
 * throw). Instead this service declares a typertGateway binding (via the
 * `TypertRemoteService` base) plus `@Remote` method markers; the gateway's SRC
 * discovery (`claimsEndpoint` — `ctx.reflect.props` + `remoteMethods`) claims
 * `/api/advisor/get` and `/api/advisor/set`, and the payload contract is
 * exactly one plain-object `args` field whose keys are the method parameter
 * names (`get()` → `{ args: {} }`; `set(patch)` → `{ args: { patch } }`).
 *
 * Data: `get` reads the `AdvisorSettingsBridge` source — the same live entry
 * config the runtime reads (volatile references unwrapped), resolved through
 * the `resolveAdvisorConfig` hard gate (the SSOT for enabled-without-pair
 * disabled-with-reason). `set` validates the patch against the `Config`
 * schema first (unknown-key rejection unchanged — the settings service itself
 * is non-strict and would accept the unknown key), then writes the advisor
 * ENTRY config in-process via `settings.update(ADVISOR_SETTINGS_NAMESPACE, ...)`
 * (dsh 0.1.7-rc.1: the namespace key IS the profile entry id — the bundle row
 * id `advisor` — and the write lands through the config editor into the
 * Loader, which commits the volatile fields and emits `loader/volatile-update`,
 * re-applying the runtime through the bridge with no restart), and returns
 * the new composed value.
 *
 * The settings service is OPTIONAL (no settings service → the bridge source
 * stays the entry, `get` still works; `set` fails with a clear error — KD-G5
 * fallback). The gateway captures the service through a conditional
 * `ctx.inject(['settings'], ...)` child, because `ctx.settings` is only
 * resolvable from a fiber that declares it.
 *
 * The returned config is normalized to the typertGateway JSON wire boundary:
 * absent keys (provider/model/disabledReason, and proseFallback when the raw
 * entry omits it on the S1 containment path) are OMITTED,
 * never present-as-undefined (the gateway's result validation rejects
 * undefined values). No `maxTokens` key is carried anymore (2026-10-18
 * ruling: the model-side budget is removed; a stored `maxTokens` line is
 * tolerated and dropped by the resolver).
 *
 * @module dsh-advisor/gateway
 */
import type { Context } from '@deepseek-ai/cordis';
import type { TypertContribution } from '@deepseek-ai/dsh-typert-registry';
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import type { AdvisorSettingsBridge } from './settings.js';
import type { AdvisorModelSource, AdvisorReasoningEffortState } from './commands.js';
import type { AdvisorConfig, ResolvedAdvisorConfig } from './config.js';
/** Patch shape accepted by `advisor.set` — any subset of the config keys. */
export type AdvisorConfigPatch = Partial<AdvisorConfig>;
/** An atomic reviewer-route pair on the wire (JSON-safe; never undefined-valued). */
export interface AdvisorPairWire {
    readonly provider: string;
    readonly model: string;
}
/**
 * The authoritative per-session advisor snapshot (spec §5.3) — the wire value
 * of `advisor/getSession` and of a successful `advisor/setSessionModel`.
 * Absent optional keys are OMITTED (the typertGateway result validation
 * rejects undefined values), never present-as-undefined:
 *
 * - `modelOverride` — the session's pinned atomic pair; omitted while the
 *   session inherits the global defaults;
 * - `modelSource` — where the effective route comes from (`session` = the
 *   pin, `global` = the composed global pair); present iff an effective pair
 *   exists at all;
 * - `effectiveModel` — the effective route; omitted when neither level has a
 *   complete pair;
 * - `reasoningEffortOverride` — the session-pinned effort (GitHub issue #142);
 *   omitted while the session inherits the global value;
 * - `reasoningEffort` — the effort outcome the live runtime recorded (sent id,
 *   source, and — for a configured id — its `origin`: the persisted global
 *   value vs the session pin); omitted when the session has no runtime;
 * - `disabledReason` — the S4 explicit-gate reason when it blocks.
 */
export interface AdvisorSessionSnapshotWire {
    readonly sessionId: string;
    readonly enabled: boolean;
    /** Live-session lifetime marker (spec §5.3 — the snapshot is never durable). */
    readonly lifetime: 'live-session';
    readonly modelOverride?: AdvisorPairWire;
    readonly modelSource?: AdvisorModelSource;
    readonly effectiveModel?: AdvisorPairWire;
    readonly reasoningEffortOverride?: string;
    readonly reasoningEffort?: AdvisorReasoningEffortState;
    readonly disabledReason?: string;
}
/**
 * Plugin-domain error tags carried in RETURNED DATA (`{ error: { tag,
 * message } }`) — never new RemoteError codes (dsh's failure vocabulary stays
 * frozen) and never a thrown coded failure for these business outcomes:
 *
 * - `advisor/session-unknown` — the target session is not (or no longer)
 *   live; rejected without allocating any state;
 * - `advisor/unavailable` — this gateway fiber holds no elected owner (no
 *   controller face); the endpoints stay inert rather than guessing;
 * - `advisor/rejected` — the selection failed pair validation (nothing was
 *   written);
 * - `advisor/failed` — the pre-commit `resolveModelInfo` validation failed
 *   (previous selection untouched);
 * - `advisor/superseded` — a newer set/reset superseded the attempt;
 * - `advisor/cancelled` — the attempt was cancelled before commit.
 */
export type AdvisorSessionErrorTag = 'advisor/session-unknown' | 'advisor/unavailable' | 'advisor/rejected' | 'advisor/failed' | 'advisor/superseded' | 'advisor/cancelled';
/** One `advisor/getSession` / `advisor/setSessionModel` result: snapshot or tagged data error. */
export type AdvisorSessionRpcResult = {
    readonly snapshot: AdvisorSessionSnapshotWire;
} | {
    readonly error: {
        readonly tag: AdvisorSessionErrorTag;
        readonly message: string;
    };
};
/** Build one tagged data error (keeps every call site's shape identical). */
export declare function advisorSessionError(tag: AdvisorSessionErrorTag, message: string): AdvisorSessionRpcResult;
/** One adapter-declared reasoning effort on the wire (JSON-safe projection). */
export interface AdvisorModelReasoningEffortWire {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
}
/**
 * The `LlmResolvedModelInfo.reasoning` slice the capability endpoint serves.
 * Structural (no dsh import): the gateway reads exactly `efforts` — the
 * adapter's `defaultEffort` is deliberately NOT projected, since the runtime's
 * "automatic" is `efforts[0]` and nothing consumes the adapter default — and
 * the wiring that passes `LlmRuntime.resolveModelInfo` over is typechecked
 * against this shape at the assignment site.
 */
export interface AdvisorModelReasoningInfo {
    /** Declared efforts, least → greatest — the adapter's order, preserved. */
    readonly efforts: readonly AdvisorModelReasoningEffortWire[];
}
/**
 * Minimal model-metadata lookup the gateway drives (satisfied by
 * `LlmRuntime.resolveModelInfo`). OPTIONAL: a gateway constructed without one
 * (no app-root llm on this fiber) stays inert — the endpoint answers
 * `advisor/model-reasoning-unavailable` instead of guessing.
 */
export type AdvisorModelInfoResolver = (provider: string, model: string, signal?: AbortSignal) => Promise<{
    readonly reasoning?: AdvisorModelReasoningInfo;
}>;
/**
 * Plugin-domain error tags for the READ-ONLY capability query
 * (`advisor/modelReasoning`), carried in RETURNED DATA like the session tags —
 * never new RemoteError codes and never a thrown coded failure:
 *
 * - `advisor/model-reasoning-unavailable` — there is nothing to answer with:
 *   the provider/model pair is malformed, this gateway holds no resolver, or
 *   the model declares no selectable reasoning effort;
 * - `advisor/model-reasoning-failed` — the lookup itself failed (adapter
 *   throw, unknown route).
 */
export type AdvisorModelReasoningErrorTag = 'advisor/model-reasoning-unavailable' | 'advisor/model-reasoning-failed';
/** One `advisor/modelReasoning` result: the declared efforts, or a tagged data error. */
export type AdvisorModelReasoningResult = AdvisorModelReasoningInfo | {
    readonly error: {
        readonly tag: AdvisorModelReasoningErrorTag;
        readonly message: string;
    };
};
/**
 * Logger seam for the capability endpoint's failure diagnostics (cordis
 * `ctx.logger('advisor')` satisfies it). OPTIONAL: a gateway constructed
 * without one answers the same generic wire message and simply logs nothing.
 */
export interface AdvisorGatewayLogger {
    warn(message: string, ...args: unknown[]): void;
}
/**
 * The elected owner's session face — implemented by the wiring (`index.ts`)
 * against the SAME `AdvisorCommandController` the `/advisor model` commands
 * drive (spec §5.3: one controller, no second state store, no divergence
 * between the command face and the web face). The gateway consults it lazily
 * per request: only the reviewer-claiming fiber assigns it, so a gateway on a
 * non-owner fiber stays inert (`advisor/unavailable`) instead of guessing.
 */
export interface AdvisorSessionGatewayFace {
    /** Authoritative snapshot for one live session (unknown → tagged error). */
    getSession(sessionId: string): AdvisorSessionRpcResult;
    /**
     * Validate + commit a pair (and an optional session reasoning effort)
     * through the command controller (same fencing; GitHub issue #142).
     */
    setSessionModel(sessionId: string, provider: string, model: string, reasoningEffort?: string): Promise<AdvisorSessionRpcResult>;
    /** Drop the pin and re-inherit (selection: null); never touches the enable override. */
    resetSessionModel(sessionId: string): AdvisorSessionRpcResult;
}
/**
 * Plugin-domain error tags for the READ-ONLY suggestion query
 * (`advisor/suggestion`), carried in RETURNED DATA like the session tags —
 * never new RemoteError codes and never a thrown coded failure:
 *
 * - `advisor/rejected` — the request is malformed (empty/non-string
 *   sessionId); nothing was consulted;
 * - `advisor/unavailable` — this gateway fiber holds no elected owner (no
 *   suggestion face); the endpoint stays inert rather than guessing.
 */
export type AdvisorSuggestionErrorTag = 'advisor/rejected' | 'advisor/unavailable';
/**
 * One `advisor/suggestion` result: the stored single-line suggestion
 * (`suggestion: null` = nothing stored or the feature is off), or a tagged
 * data error. Read-only: later tasks rely on the endpoint being idempotent
 * and side-effect-free.
 */
export type AdvisorSuggestionRpcResult = {
    readonly suggestion: string | null;
} | {
    readonly error: {
        readonly tag: AdvisorSuggestionErrorTag;
        readonly message: string;
    };
};
/**
 * The elected owner's suggestion face — implemented by the wiring
 * (`index.ts`) against the SAME `NextPromptManager` the transcript observer
 * feeds (one state store, no divergence). The gateway consults it lazily per
 * request, mirroring the `sessionControl` pattern; a gateway on a non-owner
 * fiber answers `advisor/unavailable` in data and stays inert.
 */
export interface AdvisorSuggestionFace {
    /** The stored suggestion for one session (`{ suggestion: null }` when none). */
    getSuggestion(sessionId: string): AdvisorSuggestionRpcResult;
}
/** One delivered advice note rendered by the web tip. */
export interface AdvisorAdviceView {
    readonly severity: 'nit' | 'concern' | 'blocker';
    readonly note: string;
    /**
     * Per-delivery identity (monotonic). The tip keys its dismissal on this so
     * the same note re-delivered later renders again even if the client never
     * observed the turn-boundary `null`.
     */
    readonly deliveryId: number;
}
/**
 * One `advisor/advice` result: the LAST note delivered for the session
 * (`advice: null` = none, or the session is off), or a tagged data error.
 * Read-only and side-effect-free — the durable injected message remains the
 * source of truth; this face only lets the web client surface the same event.
 */
export type AdvisorAdviceRpcResult = {
    readonly advice: AdvisorAdviceView | null;
} | {
    readonly error: {
        readonly tag: AdvisorSuggestionErrorTag;
        readonly message: string;
    };
};
/**
 * The elected owner's advice face — implemented by the wiring against the
 * SAME `AdvisorDelivery` the runtime routes notes through. Consulted lazily
 * per request, like the suggestion face; a non-owner fiber answers
 * `advisor/unavailable` in data.
 */
export interface AdvisorAdviceFace {
    /** The last delivered note for one session (`{ advice: null }` when none). */
    getAdvice(sessionId: string): AdvisorAdviceRpcResult;
}
/**
 * The host-side `advisor` config gateway (`/api/advisor/get` +
 * `/api/advisor/set`). Registered as the cordis service key `'advisor'`
 * (namespace defaults to the service key). The `TypertRemoteService` base is
 * kept ONLY for its `typertRemote` binding — the typertGateway's dispatch
 * `validateBinding` requires the visible binding on the live service (a pure
 * instance property, no module-private state). Endpoints are registered
 * EXPLICITLY through `ctx.typert.register(advisorTypertContribution())`
 * (see `apply` in `src/index.ts`) instead of the `@Remote` SRC markers:
 * SRC discovery reads `remoteMethods()` — a module-private WeakMap in
 * `@deepseek-ai/dsh-typert-protocol` — so a locally-linked plugin whose
 * peers resolve outside the host installation never shares that table with
 * the host typertGateway (zero claimed endpoints, `/api/advisor/*` 404).
 * The explicit `TypertRegistry.register` path writes the invocation
 * descriptors into `ctx.typert.local`, which `claimsEndpoint` checks FIRST,
 * so claim + dispatch work regardless of module identity.
 */
export declare class AdvisorConfigGateway extends TypertRemoteService {
    private readonly bridge;
    /** The live settings service once the optional inject child activates. */
    private settings;
    /**
     * The elected owner's session face, resolved LAZILY per request. The
     * reviewer-claiming fiber assigns it after its controller exists (the
     * gateway is constructed before the single-reviewer claim); a `undefined`
     * answer means this fiber owns the service key but not the reviewer role —
     * the session endpoints answer `advisor/unavailable` in data and stay
     * inert (no second controller, no surviving-fiber promotion).
     */
    private readonly sessionControl;
    /**
     * The read-only model capability lookup (T2). Absent → the
     * `/api/advisor/modelReasoning` endpoint answers
     * `advisor/model-reasoning-unavailable` in data and stays inert.
     */
    private readonly resolveModelInfo;
    /**
     * The failure-diagnostic logger (T2 hardening). Absent → the endpoint still
     * answers the same generic wire message, unlogged.
     */
    private readonly logger;
    /**
     * The elected owner's suggestion face (plan dsh-advisor-next-prompt-n12,
     * T2), resolved LAZILY per request like `sessionControl`. Absent → the
     * `/api/advisor/suggestion` endpoint answers `advisor/unavailable` in data
     * and stays inert.
     */
    private readonly suggestionFace;
    /** The elected owner's advice face for the visible advice tip; lazy like the rest. */
    private readonly adviceFace;
    /**
     * @param ctx - owning context (the plugin fiber's ctx inside `apply`).
     * @param bridge - the same `AdvisorSettingsBridge` the runtime reads, so
     *   get/set always operate on the live composed config.
     * @param sessionControl - lazy access to the elected owner's session face
     *   (B2); defaults to "absent" so a direct construction without the wiring
     *   keeps the session endpoints cleanly unavailable.
     * @param resolveModelInfo - the app-root `LlmRuntime.resolveModelInfo`
     *   lookup the capability endpoint drives (T2); defaults to "absent" for the
     *   same reason — the endpoint then reports unavailable, never throws.
     * @param logger - diagnostic sink for the capability lookup's failure detail
     *   (never put on the wire); optional so existing constructions keep working.
     * @param suggestionFace - lazy access to the elected owner's suggestion
     *   face (plan dsh-advisor-next-prompt-n12, T2); defaults to "absent" so a
     *   direct construction without the wiring keeps the suggestion endpoint
     *   cleanly unavailable.
     */
    constructor(ctx: Context, bridge: AdvisorSettingsBridge, sessionControl?: () => AdvisorSessionGatewayFace | undefined, resolveModelInfo?: AdvisorModelInfoResolver, logger?: AdvisorGatewayLogger, suggestionFace?: () => AdvisorSuggestionFace | undefined, adviceFace?: () => AdvisorAdviceFace | undefined);
    /**
     * Read the current composed config (schema defaults → entry base → settings
     * user layer) through the hard gate.
     * @returns the resolved config (incl. disabledReason when the gate blocks).
     */
    get(): {
        config: ResolvedAdvisorConfig;
    };
    /**
     * B2 — the authoritative snapshot for one live session
     * (`/api/advisor/getSession`, args `{ sessionId }`). Read-only: never
     * allocates override state (the snapshot rides the wiring's `sessionStatus`
     * readback). Unknown/disposed targets answer `advisor/session-unknown`
     * without touching the controller; a gateway without an elected owner
     * answers `advisor/unavailable`. Business outcomes live in the returned
     * data (plugin-domain tags) — nothing here throws coded failures and the
     * dsh failure vocabulary stays frozen.
     */
    getSession(sessionId: string): AdvisorSessionRpcResult;
    /**
     * B2 — set (or reset) the per-session reviewer route for one live session
     * (`/api/advisor/setSessionModel`, args `{ sessionId, selection }`).
     * `selection: null` = reset (re-inherit the CURRENT global defaults; never
     * touches the enable override). A non-null selection must be the atomic
     * `{ provider, model, reasoningEffort? }` record (GitHub issue #142: an
     * absent effort inherits the global value) and passes the SAME validation as
     * the command face (`parseModelPair` — spec §5.3); the write itself routes
     * through the elected owner's `AdvisorCommandController`
     * (`setModel`/`resetModel`), so pre-commit `resolveModelInfo` validation
     * (60 s, cancellable, no retry), the declared-effort check, per-session
     * generation fencing, and the route-change semantics are INHERITED, not
     * reimplemented. Unknown/disposed targets are rejected BEFORE the controller
     * runs — no generation is allocated for a dead session. Returns the
     * post-commit snapshot on success.
     */
    setSessionModel(sessionId: string, selection: unknown): Promise<AdvisorSessionRpcResult>;
    /**
     * Shared guard for the session-scoped READ endpoints: reject a malformed
     * sessionId, resolve the elected owner's face lazily, and answer a tagged
     * `advisor/unavailable` when this fiber is not the owner. The method and
     * surface nouns keep the wire messages per endpoint distinct; the guard
     * itself lives here once (the second read endpoint is what triggered the
     * extraction — the third should reuse it, not fork it).
     */
    private readSessionSurface;
    /**
     * T2 (plan dsh-advisor-next-prompt-n12) — the READ-ONLY next-prompt
     * suggestion query (`/api/advisor/suggestion`, args `{ sessionId }`): the
     * single-line suggestion the manager stored for the session's next turn.
     * Read-only and side-effect-free (later tasks rely on idempotence) — the
     * wire method name `suggestion` aliases this implementation member
     * (`advisorTypertContribution`). Malformed requests answer
     * `advisor/rejected`; a gateway without an elected owner answers
     * `advisor/unavailable`. Business outcomes live in the returned data
     * (plugin-domain tags) — nothing here throws coded failures.
     */
    getSuggestion(sessionId: string): AdvisorSuggestionRpcResult;
    /**
     * READ-ONLY delivered-advice query (`/api/advisor/advice`, args
     * `{ sessionId }`): the last note the delivery router accepted, so the web
     * composer can show ONE visible advice tip (the injected message itself is
     * context-only in the transcript). Malformed requests answer
     * `advisor/rejected`; a gateway without an elected owner answers
     * `advisor/unavailable`; tagged outcomes ride in returned data.
     */
    getAdvice(sessionId: string): AdvisorAdviceRpcResult;
    /**
     * T2 (plan dsh-advisor-reasoning-effort) — the READ-ONLY capability query
     * (`/api/advisor/modelReasoning`, args `{ provider, model }`): the efforts
     * the resolved model DECLARES, in the adapter's least → greatest order. The
     * settings card's effort selector reads THIS instead of a client-side
     * catalog: a profile-declared model has no catalog entry, so a second source
     * would drift from what the runtime can send.
     *
     * Never throws — every unanswerable arm is a tagged data error, so a
     * capability query can never fail the settings card. The success value
     * omits an absent `description` (the typertGateway result validation
     * rejects undefined values). The lookup is bounded by a 60 s deadline
     * (W-1): a hung resolver settles as `advisor/model-reasoning-failed`
     * naming the timeout, never an unbounded wait.
     */
    modelReasoning(provider: string, model: string): Promise<AdvisorModelReasoningResult>;
    /**
     * Validate a config patch and write it to the advisor ENTRY config (live —
     * the Loader commits the volatile fields and the runtime re-applies through
     * the bridge `onChange`; no restart needed).
     * @param patch - any subset of the config keys; unknown keys are rejected
     *   by the `Config` schema before anything is written. The legacy `enabled`
     *   and `maxTokens` keys are the tolerated exceptions (config.ts
     *   LEGACY_KEYS): they pass validation but are STRIPPED from the write
     *   payload — accepted, never persisted.
     * @returns the NEW composed config after the write.
     * @throws when the patch fails `Config` validation, or when no settings
     *   service is composed (KD-G5: the write channel is unavailable).
     */
    set(patch: AdvisorConfigPatch): Promise<{
        config: ResolvedAdvisorConfig;
    }>;
    /**
     * Resolve the live entry config through the hard gate. Containment
     * (qc2 W-1): an entry config the resolver rejects (e.g. an unknown key
     * that survived the non-strict schemastery object merge) resolves to
     * disabled-with-reason carrying the message — the gateway never fails the
     * RPC on a bad config, and gate semantics hold (no model call can start).
     * S1: when the raw source is still readable, the fallback seeds its scalar
     * latches (systemPrompt / immuneTurns / maxDeltaMessages /
     * proseFallback / reasoningEffort / nextPrompt / defaultEnabled) instead of
     * hardcoded defaults, so an invalid config only drops the offending keys.
     */
    private readConfig;
}
/**
 * The explicit typert contribution for the `advisor` gateway endpoints —
 * registered via `ctx.typert.register(...)` (see `apply` in `src/index.ts`).
 * The descriptors mirror exactly what the former SRC discovery derived from
 * the `@Remote` markers (`src:advisor#<endpoint>` identity shape, direct
 * receiver, JSON wire params with `src-json` codec), so the host
 * typertGateway claim + dispatch behavior is byte-for-byte the same — the
 * only difference is the registration does not depend on the module-private
 * `remoteMethods` marker table, which a locally-linked plugin can never
 * share with the host installation.
 */
export declare function advisorTypertContribution(): TypertContribution;
