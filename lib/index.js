/**
 * dsh advisor plugin — a per-session reviewer model (port of the omp
 * "advisor" subsystem). Observes the primary transcript, reviews each stepped
 * turn with an explicitly configured model, and injects severity-ranked
 * advice (nit/concern/blocker) without polluting or recursively reviewing
 * itself.
 *
 * T1 scaffold: declares the Cordis plugin entry (`name`/`inject`/`apply`).
 * T2: config contract — the Loader schema (`Config`) plus the explicit
 * provider/model gate via `resolveAdvisorConfig` (spec §5 / S4).
 * T3: session observation — subscribe `session/event`, detect stepped
 * `turn/end` (reason.kind ∈ {completed, 'max-tokens', error}, spec §4), drive
 * a per-session bounded delta renderer, and dispose per-session state on
 * `session/disposed` / `agent/disposed` (KD-5).
 * T4: the per-session advisor runtime — queue each rendered delta, drain
 * asynchronously via `ctx.llm.stream` (system prompt + delta, `purpose` left
 * unset, KD-5), extract `{note, severity}` (KD-2), and apply the failure
 * policy (retry-light → drop, 3-drop backlog flush, quota pause, permanent
 * halt — never park the primary). The emission guard (T5) gates extracted
 * notes before delivery; the delivery router (T6) routes accepted notes into
 * the primary agent (nit → inject, concern/blocker → steer, immuneTurns
 * cooldown, KD-4 agent map). T7: `/advisor` toggle/on/off/status commands
 * (registered through the conditional `ctx.inject(['commands'], ...)` child)
 * drive a per-session override consulted by the runtime gate — the commands
 * start/stop per-session runtimes without touching the persisted config.
 * T2-tui (plan dsh-advisor-tui-client-n8): `/advisor config` — a session-less
 * readback of the composed `advisor` namespace (same resolved config the web
 * card reads), never the per-session override.
 * T2 (plan dsh-advisor-tui-settings-n9): the readback's edit hint is truthful
 * — `getConfig()` reports `tuiSettingsAvailable` LIVE at render time
 * (`ctx.get('tuiSettingsSections') !== undefined`), so the hint names the TUI
 * `/settings` Advisor section as a write path exactly while the seam is
 * mounted; the readback itself stays session-less and read-only.
 * Settings (plan dsh-advisor-settings-n2): the plugin-row entry config's nine
 * live fields are schema-volatile (`src/config.ts`), read live through the
 * bridge source (`src/settings.ts`); committed volatile edits (Loader
 * `loader/volatile-update`) re-apply derived state (immuneTurns /
 * maxDeltaMessages / per-session runtimes) without a restart. There is no
 * config-level `enabled` key (2026-09-26): the plugin-row enable/disable
 * toggle IS the master switch. The per-session `/advisor` override wins,
 * otherwise the persisted `defaultEnabled` decides (schema default true;
 * GitHub issue #124 — `override ?? config.defaultEnabled`).
 * Config gateway (plan dsh-advisor-settings-gateway-n5): `apply` also
 * registers the host-side `AdvisorConfigGateway` (`src/gateway.ts`) — the
 * `/api/advisor/get` + `/api/advisor/set` endpoints (explicit
 * `ctx.typert.register` contribution — the host typertGateway claims
 * `ctx.typert.local` first, so link-plugin module identity never matters)
 * that make the Settings card truly readable/writable from the web client.
 *
 * @module dsh-advisor
 */
var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import { Context } from '@deepseek-ai/cordis';
import { resolveAdvisorConfig } from './config.js';
import { installAdvisorSettings } from './settings.js';
import { AdvisorConfigGateway, advisorSessionError, advisorTypertContribution } from './gateway.js';
import { SessionTranscriptObserver } from './transcript.js';
import { AdvisorRuntime } from './advisor-runtime.js';
import { AdvisorDelivery, advisorAdviceFace } from './delivery.js';
import { AdvisorJournal } from './journal.js';
import { DEFAULT_ADVISOR_SYSTEM_PROMPT } from './prompts.js';
import { advisorSuggestionFace, NextPromptManager } from './next-prompt.js';
import { coerceTextBound, DEFAULT_ADVISOR_NOTE_MAX_CHARS, DEFAULT_NEXT_PROMPT_MAX_CHARS, MAX_ADVISOR_NOTE_MAX_CHARS, MAX_NEXT_PROMPT_MAX_CHARS, MIN_ADVISOR_NOTE_MAX_CHARS, MIN_NEXT_PROMPT_MAX_CHARS, } from './text-limit.js';
import { deadline, timeoutOf } from '@deepseek-ai/dsh-timeout';
import { AdvisorSessionOverrides, registerAdvisorCommands, summarizeSystemPrompt, ADVISOR_MODEL_VALIDATION_TIMEOUT_MS } from './commands.js';
import { installTuiClient } from './tui.js';
import { TUI_SETTINGS_SECTIONS, installTuiSettingsSection } from './tui-settings.js';
export const name = 'dsh-advisor';
/** Services the advisor consumes; the row loads once all are available. */
export const inject = ['sessions', 'agents', 'llm'];
/** Loader schema (schemastery, strict) — validated by the cordis Loader. */
export { Config } from './config.js';
/** n4 QC F-6: single-reviewer guard. The host composes multiple dsh-advisor
 * fibers (observed: 3 active); with the global session/event subscription every
 * instance would observe every session and N×-review/N×-call per round. The
 * FIRST apply to claim the reviewer role wires the observer/runtime/delivery
 * and the /advisor commands; later instances keep only their settings bridge
 * (each fiber's bridge listens on its own fiber's `loader/volatile-update` —
 * the owning-filter keeps them independent) and stay inert otherwise. The
 * claim is taken only AFTER the construction-time config gate (qc1 W-4: a
 * rejected first row never leaves the flag claimed) and is released when the
 * claiming fiber is disposed, so a later re-apply/re-mount can take over. The
 * flag rides globalThis so it survives even module-copy divergence. */
const REVIEWER_KEY = '__dshAdvisorReviewer__';
function claimReviewer() {
    const g = globalThis;
    if (g[REVIEWER_KEY] === true)
        return false;
    g[REVIEWER_KEY] = true;
    return true;
}
/** Capability-owned code stamped onto the model-validation deadline's TimeoutReason. */
const ADVISOR_MODEL_VALIDATION_TIMEOUT = 'ADVISOR_MODEL_VALIDATION_TIMEOUT';
/**
 * Fuse several upstream signals into one (spec §5.3 validation): the fused
 * signal aborts when ANY upstream aborts. Used to combine the invoking
 * command's cancellation signal with the owner-teardown signal — a hung
 * `resolveModelInfo` lookup that honors cancellation aborts with whichever
 * lands first, and the `dsh-timeout` deadline adds the 60 s bound on top.
 * `cleanup` removes the listeners (the teardown signal outlives every
 * short-lived validation).
 */
function fuseSignals(...upstreams) {
    const controller = new AbortController();
    const onAbort = (event) => {
        controller.abort(event.target.reason);
    };
    for (const upstream of upstreams) {
        if (upstream === undefined)
            continue;
        if (upstream.aborted)
            controller.abort(upstream.reason);
        else
            upstream.addEventListener('abort', onAbort);
    }
    return {
        signal: controller.signal,
        cleanup: () => {
            for (const upstream of upstreams)
                upstream?.removeEventListener('abort', onAbort);
        },
    };
}
/**
 * Race one promise against a signal (same shape as the runtime's per-chunk
 * `raceIteratorNext`): settle with the promise's result, or `'aborted'` when
 * the signal aborts first. Needed because `LlmRuntime.resolveModelInfo` only
 * THREADS the signal into the adapter — an adapter whose lookup ignores
 * cancellation would otherwise wedge the validation past the deadline; the
 * race makes the 60 s bound (and the owner-teardown/command aborts) real for
 * the caller regardless of adapter behavior.
 */
function raceSignal(promise, signal) {
    if (signal.aborted)
        return Promise.resolve('aborted');
    return new Promise((resolve, reject) => {
        const onAbort = () => resolve('aborted');
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}
export function apply(ctx, config) {
    // T2: the explicit provider/model gate — no model call without both
    // (spec §5.2). Unknown keys / malformed config throw here, rejecting the
    // plugin row at load; the gate resolves to disabled-with-reason instead.
    //
    // T1-settings (plan dsh-advisor-settings-n2): the plugin-row entry config's
    // nine live fields are schema-volatile (0.1.7-rc.1). The runtime reads the
    // LIVE values through the bridge source (per-field volatile reference
    // unwrap); the Loader commits edits into those references without a remount
    // and announces them via `loader/volatile-update`. The hard gate is applied
    // to every read: `resolveAdvisorConfig` stays the SSOT for the
    // disabled-with-reason resolution.
    const bridge = installAdvisorSettings(ctx, config);
    // n5 (plan dsh-advisor-settings-gateway-n5): the host-side `advisor` config
    // gateway — the `/api/advisor/get` + `/api/advisor/set` endpoints. The
    // endpoints are registered EXPLICITLY through `ctx.typert.register(...)`
    // (NOT the @Remote SRC markers): the host typertGateway checks
    // `ctx.typert.local` FIRST for claim + dispatch, while SRC discovery reads
    // a module-private marker table that a locally-linked plugin can never
    // share with the host installation (link plugins resolve their peers from
    // their real directory, physically separate from the dlx host tree — the
    // observed failure was zero claimed endpoints → `/api/advisor/*` 404).
    // It reads the SAME bridge the runtime reads, so get/set always operate on
    // the live composed config. Multi-fiber dedupe mirrors the settings
    // registration (qc1 W-5): the cordis Service registration fails loud on a
    // duplicate key, so the catch lets the FIRST fiber own the `advisor` service
    // key while later fibers fall back (no gateway) — a later fiber's typert
    // re-registration fails the same way (`already registered`). The
    // registrations are fiber effects (unregistered when this fiber disposes),
    // so a re-apply/re-mount can take over. The instance needs no handle here:
    // the typertGateway dispatches through `ctx.get('advisor')`.
    //
    // B2 (issue #88 web session control): the session endpoints route through
    // the SAME controller the `/advisor model` commands drive — the face below
    // is assigned by the elected (reviewer-claiming) fiber AFTER its controller
    // exists; the gateway resolves it lazily per request, so a gateway on a
    // fiber that lost the service-key race (or that never claimed the reviewer
    // role) answers `advisor/unavailable` in data and stays inert.
    //
    // T2 (plan dsh-advisor-reasoning-effort): the read-only capability endpoint
    // (`advisor/modelReasoning`) is handed the app-root `resolveModelInfo` below
    // — the SAME lookup the model validation uses. The arrow keeps the method's
    // receiver and defers every lookup to request time; a fiber without an
    // app-root llm simply answers `advisor/model-reasoning-unavailable`.
    //
    // n4 root-cause (host-observed NO_ADAPTER): this plugin's ctx may live in an
    // isolated scope whose local llm service lacks the provider adapters (adapter
    // registrations live on the application root's LlmRuntime). The APPLICATION
    // ROOT's llm serves the advisor model calls (ensureRuntime), the
    // `/advisor model set` validation lookups (spec §5.3), and the capability
    // query.
    const appRootLlm = () => ctx[Context.root].get('llm') ?? ctx.llm;
    let sessionControl;
    let suggestionControl;
    let adviceControl;
    try {
        new AdvisorConfigGateway(ctx, bridge, () => sessionControl, (provider, model, signal) => appRootLlm().resolveModelInfo(provider, model, signal), ctx.logger('advisor'), () => suggestionControl, () => adviceControl);
    }
    catch (error) {
        if (!(error instanceof Error) || !error.message.includes('has been registered'))
            throw error;
        ctx.logger('advisor').debug('advisor gateway already registered — no gateway on this fiber (multi-fiber dedupe)');
    }
    // The typert endpoint registration is OPTIONAL, like the settings service:
    // it activates through a conditional inject child, so compositions without
    // a typert registry (headless/standalone/integration harnesses) keep the
    // advisor runtime working and simply omit the /api endpoints. The child
    // disposer is the registration's own effect disposer, so the endpoints
    // withdraw when this fiber (or the typert service) goes away.
    ctx.inject(['typert'], (tctx) => {
        try {
            return tctx.typert.register(advisorTypertContribution());
        }
        catch (error) {
            if (!(error instanceof Error) || !error.message.includes('already registered'))
                throw error;
            tctx.logger('advisor').debug('advisor typert endpoints already registered — no endpoints on this fiber (multi-fiber dedupe)');
            return () => { };
        }
    });
    const sourceConfig = () => bridge.source();
    const resolved = () => resolveAdvisorConfig(sourceConfig());
    // qc2 W-1 containment: an entry config the resolver rejects (e.g. an
    // unknown key that survived the non-strict schemastery object merge) must
    // never wedge the live hot path — every read that can run inside an event
    // handler goes through the safe wrappers, which catch resolver throws and
    // return disabled-with-reason carrying the message, so gate semantics hold
    // (no model call can start) and handlers stay functional. The LOAD-TIME
    // plugin-row throw contract is unchanged: construction-time reads below
    // (delivery/observer latches) still use the throwing `resolved()`, so a bad
    // entry rejects the plugin row at load (config.test.ts ⑤).
    const safeFallback = (reason) => {
        // S1 (gateway readConfig parity): when the raw source is still readable,
        // seed the scalar latches from it — an invalid config only drops the
        // offending keys, so /advisor config (and /advisor status) never
        // misreport immuneTurns / maxDeltaMessages / systemPrompt vs the web
        // card's /api/advisor/get readback.
        let raw;
        try {
            raw = sourceConfig();
        }
        catch {
            // unreadable source — fall back to the schema defaults below
        }
        return {
            enabled: false,
            systemPrompt: raw?.systemPrompt ?? '',
            immuneTurns: raw?.immuneTurns ?? 3,
            maxDeltaMessages: raw?.maxDeltaMessages ?? 60,
            // GitHub issue #155: both bounds are plain numbers on the resolved
            // contract — an unreadable/invalid entry keeps the schema defaults, and
            // an out-of-range stored value is coerced into the schema range so the
            // readback never reports a bound nothing honors.
            nextPromptMaxChars: coerceTextBound(raw?.nextPromptMaxChars, DEFAULT_NEXT_PROMPT_MAX_CHARS, MIN_NEXT_PROMPT_MAX_CHARS, MAX_NEXT_PROMPT_MAX_CHARS),
            noteMaxChars: coerceTextBound(raw?.noteMaxChars, DEFAULT_ADVISOR_NOTE_MAX_CHARS, MIN_ADVISOR_NOTE_MAX_CHARS, MAX_ADVISOR_NOTE_MAX_CHARS),
            // T1 (plan dsh-advisor-next-prompt-n12): the resolved contract types
            // nextPrompt as a plain boolean — an absent raw key means the schema
            // default (true; enabled:false already blocks every prediction call).
            nextPrompt: raw?.nextPrompt ?? true,
            // GitHub issue #124: the resolved contract types defaultEnabled as a
            // plain boolean too — an unreadable/invalid entry keeps the schema
            // default (true), so the fallback never invents the opt-in behavior.
            defaultEnabled: raw?.defaultEnabled ?? true,
            disabledReason: reason,
        };
    };
    const safeResolved = () => {
        try {
            return resolveAdvisorConfig(sourceConfig());
        }
        catch (error) {
            return safeFallback(error instanceof Error ? error.message : String(error));
        }
    };
    /**
     * One session-scoped resolution: the composed source with the session's
     * COMPLETE model pair substituted (spec §5.3 — never a half-pair merge).
     * Throws on an invalid shape; the safe wrappers contain it.
     */
    const resolveSessionConfig = (sessionId) => {
        const source = sourceConfig();
        const pair = overrides.model(sessionId);
        return resolveAdvisorConfig({
            ...source,
            ...(pair === undefined ? {} : { provider: pair.provider, model: pair.model }),
        });
    };
    /**
     * The effective on/off switch, as ONE AND: the post-gate enable AND the
     * session resolution of `defaultEnabled` (GitHub issue #124): an explicit
     * per-session override wins, otherwise the persisted default decides — the
     * schema default `true` keeps every pre-#124 session byte-identical.
     */
    const effectiveSwitch = (sessionId, resolved) => resolved.enabled && (overrides.enableOverride(sessionId) ?? resolved.defaultEnabled);
    // Spec §5.3 — the ONE effective resolver: (1) the global shape is validated
    // first (a malformed entry still throws → safeFallback: fail closed for
    // every session); (2) enable = session enable override ?? the persisted
    // `defaultEnabled` (issue #124; schema default true), ANDed with the
    // POST-gate resolution; (3) route = the session's COMPLETE modelOverride
    // pair ?? the composed global pair — the pair is atomic, so the levels are
    // never merged; (4) the explicit pair gate (§5.2) applies on the effective
    // values: a complete session pair satisfies a pairless global default, while
    // an invalid global schema can never be bypassed.
    const safeEffective = (sessionId) => {
        try {
            const resolved = resolveSessionConfig(sessionId);
            if (effectiveSwitch(sessionId, resolved))
                return resolved;
            // Not effectively on. Strip the gate reason, then re-add exactly the
            // reason this arm owns:
            // - an explicit `/advisor off` override → no reason (current behavior:
            //   once the user turned the session off, a later global pair removal
            //   must not start explaining a gate the session is not asking about —
            //   `/advisor status` shows "disabled" plainly, while the global
            //   readback — safeResolved — keeps the reason);
            // - no own-off override + the gate failed → keep explaining the missing
            //   model (current behavior: a missing model still explains itself);
            // - `defaultEnabled: false` with no override (issue #124) → explain how
            //   to opt in for this session.
            const { disabledReason: gateReason, ...rest } = resolved;
            if (overrides.enableOverride(sessionId) === false)
                return { ...rest, enabled: false };
            if (!resolved.enabled) {
                return {
                    ...rest,
                    enabled: false,
                    ...(gateReason === undefined ? {} : { disabledReason: gateReason }),
                };
            }
            return {
                ...rest,
                enabled: false,
                disabledReason: 'disabled by default — enable it for this session with /advisor on',
            };
        }
        catch (error) {
            return safeFallback(error instanceof Error ? error.message : String(error));
        }
    };
    ctx.logger('advisor').debug('dsh-advisor loaded', {
        enabled: safeResolved().enabled,
        disabledReason: safeResolved().disabledReason,
    });
    // T7: the per-session override mechanism — `/advisor on|off|toggle` write
    // here and the runtime gate consults `override ?? config.defaultEnabled`
    // (GitHub issue #124; the schema default true means a running row is on, so
    // the default behavior is unchanged), so the commands start/stop
    // per-session runtimes WITHOUT touching the persisted config (spec §4
    // mapping — omp `/advisor` semantics). Ephemeral: entries are cleared on
    // `agent/disposed` / `session/disposed` below. A session enabled without a
    // usable pair re-derives the disabled-with-reason through the resolver, so
    // `/advisor status` shows the reason (spec §5.2; qc3 I-1) — the gate itself
    // still blocks every runtime (the resolver is the SSOT for the gate).
    const overrides = new AdvisorSessionOverrides();
    /**
     * The effective on/off switch for one session. Applies the SAME AND as
     * `safeEffective` on one session-scoped resolution — the session's complete
     * pin can satisfy the pair gate when the global default is pairless (spec
     * §5.3), so this deliberately does NOT read the global `safeResolved()`.
     * Contained like every other live read: an invalid entry fails closed.
     */
    const effectiveEnabled = (sessionId) => {
        try {
            return effectiveSwitch(sessionId, resolveSessionConfig(sessionId));
        }
        catch {
            return false;
        }
    };
    // Live-path alias: every consumer reads the effective config through the
    // safe wrapper (qc2 W-1 — a throwing resolver must not break the
    // session/event handler or `/advisor status`).
    const effectiveConfig = (sessionId) => safeEffective(sessionId);
    /**
     * The effort the session's runtime is constructed with (GitHub issue #142):
     * the session pin's `reasoningEffort` when one is set, else the GLOBAL
     * `reasoningEffort` (already normalized by the resolver — empty = automatic).
     * Both the runtime signature and the runtime construction read THIS, so an
     * effort-only pin changes the signature and rebuilds the runtime exactly
     * once.
     */
    const effectiveReasoningEffort = (sessionId) => overrides.model(sessionId)?.reasoningEffort ?? safeResolved().reasoningEffort;
    // Spec §5.3 — model-validation teardown signal: fused into every in-flight
    // `/advisor model set` lookup, so owner teardown aborts them promptly; the
    // generation wipe (disposeAll, below) makes any completion that still
    // settles unable to commit.
    const validationTeardown = new AbortController();
    // T3+T4: per-session transcript observation wired into one advisor runtime
    // per session. On each stepped reviewable turn/end a bounded markdown delta
    // is rendered and queued on the session's runtime; the runtime drains it
    // asynchronously through `ctx.llm.stream`, gates the extracted `AdviceNote`
    // through the T5 emission guard (inside the runtime, between extraction and
    // delivery), and hands accepted notes to `onNote` (T6 routes them).
    // T6: the delivery router. Owns the KD-4 per-session agent map (keyed by
    // agent.id === session.id, maintained on agent/created / agent/disposed
    // below), the severity → channel mapping (nit → inject; concern/blocker →
    // steer), and the immuneTurns cooldown (spec §6). Accepted notes from the
    // runtime's onNote are routed here; missing agent → drop + log (KD-4).
    const delivery = new AdvisorDelivery({
        immuneTurns: resolved().immuneTurns,
        // Registry fallback (KD-4): covers agents published before this plugin
        // loaded, whose `agent/created` was never observed. The delivery module is
        // session-id-string-typed; the registry key is the branded SessionId.
        lookupAgent: (sessionId) => ctx.agents.get(sessionId),
        logger: ctx.logger('advisor'),
    });
    // Delivery journal: one metadata-only JSONL line per delivered note, so
    // advice volume and token cost outlive the process. No note text, no note
    // hash — the delivery id is the correlation key into the session transcript
    // (see `src/journal.ts`). Best-effort by construction.
    const journal = new AdvisorJournal({ logger: ctx.logger('advisor') });
    const runtimes = new Map();
    // Next-prompt predictor (plan dsh-advisor-next-prompt-n12, T1): one per
    // fiber, next to the runtimes map. The gate re-reads the resolver SSOT on
    // every arm/fire through the SESSION-SCOPED effective config (I-000024 —
    // `safeEffective` folds in the `/advisor on|off` override and the session
    // model pin; a global read would let an off session keep predicting and
    // ignore its pin). The throwing-resolver containment lives in the manager
    // (qc2 W-1 — a failed read fails closed), the llm seam is the same
    // app-root service the review calls use, and the prediction chain is fully
    // decoupled from the review runtimes (no shared state; a failing
    // prediction drops silently).
    const suggestions = new NextPromptManager({
        resolve: (sessionId) => effectiveConfig(sessionId),
        llm: () => appRootLlm(),
        logger: ctx.logger('advisor'),
    });
    /**
     * Runtime-affecting signature per session — the values that pin one
     * {@link AdvisorRuntime}: the effective switch, the post-gate enable (S4),
     * the {provider, model, systemPrompt} triple, and the global
     * proseFallback / EFFECTIVE reasoningEffort construction constants (KD-I4,
     * issue #102 + plan dsh-advisor-reasoning-effort + GitHub issue #142: the
     * effort entry is the session pin when present, else the global value, so an
     * effort-only pin changes the signature and rebuilds the runtime once).
     * Recorded at runtime creation and compared on every settings change (qc3
     * W-1 / qc1 W-2): only a signature change tears the runtime down — an
     * immuneTurns/maxDeltaMessages-only edit updates the latches in place and
     * keeps every in-flight call and backlog. The triple reads the EFFECTIVE
     * config (spec §5.3), so a session-pinned pair freezes the signature against
     * later global pair edits — global edits reach inheritors, never pinned
     * sessions.
     */
    const runtimeSignatures = new Map();
    const runtimeSignature = (sessionId) => {
        const effective = safeEffective(sessionId);
        // KD-I4 (issue #102): the global runtime-construction constants join the
        // signature — the same global resolved read as systemPrompt (never the
        // per-session route). Optional in the resolved contract (T1 review F-2):
        // normalized here with the runtime's own defaults (false / automatic =
        // '') so an absent-vs-explicit-default edit is not a teardown. The former
        // maxTokens entry is gone with the key itself (2026-10-18 ruling).
        const globalResolved = safeResolved();
        return [
            effectiveEnabled(sessionId) ? 1 : 0,
            effective.enabled ? 1 : 0,
            effective.provider ?? '',
            effective.model ?? '',
            effective.systemPrompt,
            globalResolved.proseFallback ?? false,
            // GitHub issue #155: the advice-note bound is a review-call CONSTRUCTION
            // constant (the runtime reads it at extraction), so an edit rebuilds the
            // session runtime once — the same rule as proseFallback. Normalized with
            // the runtime's own default so an absent-vs-explicit-default edit is not
            // a teardown. `nextPromptMaxChars` is deliberately ABSENT: the predictor
            // reads it live per attempt, exactly like `nextPrompt`.
            globalResolved.noteMaxChars ?? DEFAULT_ADVISOR_NOTE_MAX_CHARS,
            // GitHub issue #142: the session pin wins over the global value.
            effectiveReasoningEffort(sessionId) ?? '',
            // `nextPrompt` is deliberately ABSENT (plan dsh-advisor-next-prompt-n12,
            // T1 — config-key checklist seam 6): a `nextPrompt`-only edit must not
            // rebuild review runtimes. The prediction gate reads it live on every
            // arm/fire, and it touches no review-call construction constant. It is
            // likewise NOT in LEGACY_KEYS (a new key, no stored-profile history).
            // `defaultEnabled` is ABSENT for the same reason (GitHub issue #124):
            // it is not a runtime construction constant — the bridge's onChange
            // reconciles the effective switch (dispose when it turns off).
        ].join('\u0000');
    };
    /**
     * Create (or return) the runtime for one session, gated on the effective
     * switch: `undefined` when the session is disabled or the S4 explicit gate
     * blocks model calls (effective enabled without provider/model — spec
     * §5.2). T7's `/advisor on` turns a session on without a config change by
     * flipping the override, which this gate reads.
     */
    const ensureRuntime = (sessionId) => {
        if (!effectiveEnabled(sessionId))
            return undefined;
        let runtime = runtimes.get(sessionId);
        if (runtime !== undefined)
            return runtime;
        const effective = effectiveConfig(sessionId);
        // The re-resolved config guarantees provider + model when enabled — the
        // runtime is only constructed behind the gate.
        if (!effective.enabled)
            return undefined;
        // The global runtime-construction constants — the same global resolved
        // read as systemPrompt (KD-I4/KD-I6, issue #102). Optional in the resolved
        // contract (T1 review F-2): when absent, the runtime applies its own
        // defaults (false / automatic), which runtimeSignature normalizes with to
        // stay in sync. No maxTokens is threaded anymore (2026-10-18 ruling — no
        // model-side budget). The effort is the EXCEPTION (GitHub issue #142): the
        // session pin wins, else the global value — the same source the signature
        // reads, so an effort-only pin rebuilds exactly here.
        const globalResolved = safeResolved();
        runtime = new AdvisorRuntime({
            provider: effective.provider,
            model: effective.model,
            // The owning conversation's id (runtime keys are plain strings; the
            // request option is the host's branded SessionId). Providers that route
            // per conversation on a header need it on every advisor call.
            sessionId: sessionId,
            systemPrompt: globalResolved.systemPrompt || DEFAULT_ADVISOR_SYSTEM_PROMPT,
            proseFallback: globalResolved.proseFallback,
            // GitHub issue #155: the delivered-note bound (schema floor 128), a
            // runtime construction constant — see runtimeSignature above.
            noteMaxChars: globalResolved.noteMaxChars,
            // Plan dsh-advisor-reasoning-effort (RD-1/RD-2): absent/empty = the
            // smallest effort the resolved model declares.
            reasoningEffort: effectiveReasoningEffort(sessionId),
            llm: appRootLlm(),
            onNote: (note, usage) => {
                // Accepted notes only — the runtime's emission guard (T5) already
                // filtered suppressed ones. T6 routes the accepted note to the primary
                // agent (inject/steer); delivery throws stay contained in the runtime
                // path (T4 F1), so a failing agent can only drop its own advice.
                const channel = delivery.route(sessionId, note);
                ctx.logger('advisor').debug('advice note delivered', {
                    sessionId,
                    severity: note.severity,
                    channel,
                });
                // Journal the delivery (metadata only) when it actually reached the
                // agent. `channel` undefined = dropped by the router (no agent), which
                // is not a delivery and must not inflate the record.
                const deliveredId = channel === undefined ? undefined : delivery.getLastNote(sessionId)?.deliveryId;
                if (channel !== undefined && deliveredId !== undefined) {
                    journal.append({
                        sessionId,
                        severity: note.severity,
                        deliveryId: deliveredId,
                        channel,
                        provider: effective.provider,
                        model: effective.model,
                        ...(usage === undefined
                            ? {}
                            : {
                                usage: {
                                    inputTokens: usage.inputTokens,
                                    outputTokens: usage.outputTokens,
                                    cacheReadTokens: usage.cacheReadTokens ?? 0,
                                    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
                                    // Reported only — an absent total is not reconstructed.
                                    ...(usage.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
                                },
                            }),
                    });
                }
            },
        });
        runtimes.set(sessionId, runtime);
        runtimeSignatures.set(sessionId, runtimeSignature(sessionId));
        return runtime;
    };
    const disposeRuntime = (sessionId) => {
        const runtime = runtimes.get(sessionId);
        if (runtime === undefined)
            return;
        runtimes.delete(sessionId);
        runtimeSignatures.delete(sessionId);
        runtime.dispose();
    };
    /**
     * Apply a committed effective-route change (spec §5.3): abort the session's
     * old advisor call + drop its backlog (disposeRuntime), re-seed the observer
     * cursor to the current transcript length, and recreate the runtime — the
     * change takes effect at the next new reviewable delta (no replay of the
     * current window). A disabled session keeps its (new) pin for a later
     * `/advisor on`; an unchanged effective route restarts nothing. The
     * effective EFFORT joins the comparison (GitHub issue #142): an
     * effort-only pin changes the runtime, so it must rebuild exactly once.
     * @param before - the effective config captured BEFORE the override state
     *   changed (the caller mutates `overrides` between the capture and here).
     * @param beforeEffort - the effective effort captured with `before`.
     */
    const applyRouteChange = (sessionId, before, beforeEffort, sessionLength) => {
        // A route change can CLOSE the pair gate (e.g. `/advisor model reset` on a
        // session pinned to a valid pair while the global pair is missing): the
        // old runtime must still be aborted and its backlog dropped — returning
        // early here would leave it reviewing a route the switch already reports
        // as off (GitHub issue #124 review, must-fix).
        if (!effectiveEnabled(sessionId)) {
            disposeRuntime(sessionId);
            return;
        }
        const after = effectiveConfig(sessionId);
        if (after.provider === before.provider
            && after.model === before.model
            && effectiveReasoningEffort(sessionId) === beforeEffort)
            return;
        if (sessionLength !== undefined)
            observer.seedTo(sessionId, sessionLength);
        disposeRuntime(sessionId);
        ensureRuntime(sessionId);
    };
    // n4 QC F-6: claim the single-reviewer role HERE — after every
    // construction-time throwing read (the delivery latch above resolves the
    // config and can throw on a rejected row), so a first fiber whose config
    // fails the gate never leaves the flag claimed (qc1 W-4). Non-reviewer
    // instances stop here — observer/runtime/delivery and the /advisor commands
    // are wired only by the single claimed reviewer. Their own settings bridge
    // (installAdvisorSettings above) stays live: it is per-fiber by
    // construction, nothing to dedupe (qc1 W-5's registration is gone with the
    // 0.1.7-rc.1 namespace model).
    const reviewer = claimReviewer();
    if (!reviewer) {
        ctx.logger('advisor').debug('non-reviewer instance — observer/runtime/commands skipped (single-reviewer guard)');
        return;
    }
    // qc1 W-4: release the claim when THIS (reviewer) fiber is disposed, so a
    // later re-apply/re-mount (plugin-row removal, composition reload, host hot
    // reload) can take over instead of leaving the advisor silently inert for
    // the process lifetime. Registered only on the claiming fiber. The teardown
    // also owns the override state (spec §5.3): abort in-flight model
    // validations and wipe every per-session override entry/generation — a
    // delayed validation completion can never commit after the owner is gone.
    ctx.effect(() => () => {
        delete globalThis[REVIEWER_KEY];
        validationTeardown.abort('advisor owner disposed');
        overrides.disposeAll();
        suggestions.disposeAll();
    }, 'advisor: release reviewer claim');
    const observer = new SessionTranscriptObserver({
        maxDeltaMessages: resolved().maxDeltaMessages,
        onSteppedTurnEnd: (sessionId) => {
            // One completed stepped primary turn — decrement the immuneTurns
            // cooldown (T6, spec §6). Fires before the delta render, so the note
            // this very turn produces is routed with the decremented cooldown.
            delivery.onSteppedTurnEnd(sessionId);
        },
        onRewrite: (sessionId) => {
            // KD-5: a compaction / surface rewrite resets the immuneTurns latch
            // (delivery) AND the emission-guard dedupe history (runtime) — session
            // state is being rewritten, so both latches' basis no longer applies.
            // T8: guard reset wired through the runtime (T5 ⚠️ follow-through).
            delivery.reset(sessionId);
            runtimes.get(sessionId)?.resetGuard();
        },
        onCompletedTurnEnd: (sessionId) => {
            // One completed primary turn — arm the next-prompt slot (plan
            // dsh-advisor-next-prompt-n12, T1). Gated inside the manager (resolver
            // SSOT); a closed gate arms nothing.
            suggestions.onCompletedTurnEnd(sessionId);
        },
        onUserTurnStart: (sessionId) => {
            // The user started typing — the fence supersedes any in-flight
            // prediction and clears the stored suggestion immediately (plan
            // dsh-advisor-next-prompt-n12, T1). The delivered-advice tip is the
            // same kind of idle notification: it belongs to the turn that just
            // ended, so a new human turn clears it too.
            suggestions.onUserTurnStart(sessionId);
            delivery.clearLastNote(sessionId);
        },
        onDelta: (sessionId, delta) => {
            // Lazy creation fallback covers agents that existed before this plugin
            // loaded (their `agent/created` was never observed); `agent/created`
            // below creates eagerly for the common path. The runtime gate drops the
            // delta for sessions that are disabled or S4-gate-blocked (T7).
            ensureRuntime(sessionId)?.enqueue(delta);
            // The same delta is the next-prompt prediction context (T1). Ordering
            // vs the review enqueue is free; the review enqueue stays first.
            suggestions.onDelta(sessionId, delta);
        },
    });
    // `session/event` is scope-filtered: the dsh scope carrier sets a
    // `[Context.filter]` on emitted events — untagged listeners pass, but a
    // tagged listener only receives events whose carrier key is on its own
    // key's ancestor chain (see `packages/core/scope/src/index.ts` scopeTarget).
    // Cordis dispatch skips the filter for global hooks
    // (`hook.global || !filter || filter.call(...)` — `cordis/src/events.ts`
    // dispatch), and the plugin's instances may be composed in isolated scopes
    // (dsh-advisor appears as multiple active fibers, e.g. 3), so `{ global:
    // true }` is required for the observer to receive every session's events
    // regardless of scope placement. Q2=grill-me-locked fix; verified by host
    // test (PM operator step, evidence in iteration guides).
    //
    // The three lifecycle listeners below dispatch through the SAME
    // scope-filtered carrier as `session/event` (dsh-session/dsh-agent
    // `announce`/`emitDisposed`), so they must be `{ global: true }` too (qc3
    // F4): a scoped fiber that observes out-of-scope sessions via the global
    // session/event listener would otherwise create per-session state —
    // renderers, runtimes, cooldowns, overrides — whose dispose events are
    // filtered out, a per-session leak for the host's lifetime. Create/dispose
    // symmetry restored; both dispose listeners are documented idempotent
    // (a runtime is disposed at most once, whichever signal lands first).
    ctx.on('session/event', (session, event) => {
        observer.handleEvent(session.id, session.snapshotEvents(), event);
    }, { global: true });
    // Per-session runtime lifecycle. Spec KD-5(c) pins `agent/disposed`;
    // `session/disposed` is the store-level pair (both are idempotent — a
    // runtime is disposed at most once, whichever signal lands first). `agent/created`
    // creates the runtime eagerly (plan T4) when the session is enabled and
    // registers the agent in the KD-4 delivery map (T6); the observer fallback
    // covers pre-existing agents (KD-4-style robustness).
    //
    // 0.1.6-alpha.2 seam: `agent/created` became a SERIAL event — its listeners
    // run in order and are AWAITED before creation resolves, and a throw or
    // rejection FAILS creation and skips later listeners (0.1.5-rc.2 dispatched
    // it fire-and-forget). Two obligations follow for this handler:
    //   - return `undefined`: the listener contract is
    //     `undefined | Promise<undefined>`, so a bare `void` body no longer
    //     typechecks against the host Events table;
    //   - never throw: an advisory-only plugin must not be able to fail the
    //     primary agent's creation, so setup failures are contained and logged
    //     here rather than crossing the event boundary.
    ctx.on('agent/created', ({ agent }) => {
        try {
            ensureRuntime(agent.id);
            delivery.registerAgent(agent);
        }
        catch (error) {
            ctx.logger('advisor').warn('advisor: agent/created setup failed — contained', { error, sessionId: agent.id });
        }
        return undefined;
    }, { global: true });
    ctx.on('agent/disposed', ({ agent }) => {
        observer.disposeSession(agent.id);
        disposeRuntime(agent.id);
        delivery.unregisterAgent(agent.id);
        overrides.clear(agent.id);
        suggestions.disposeSession(agent.id);
    }, { global: true });
    ctx.on('session/disposed', (session) => {
        observer.disposeSession(session.id);
        disposeRuntime(session.id);
        delivery.unregisterAgent(session.id);
        overrides.clear(session.id);
        suggestions.disposeSession(session.id);
    }, { global: true });
    // T1-settings live re-apply: construction-time latches (immuneTurns on the
    // delivery, maxDeltaMessages on the observer, systemPrompt + provider/model
    // + the global proseFallback constant (KD-I4, issue #102) on
    // each per-session runtime) are re-derived from the NEW source on every
    // committed volatile edit — the Loader's `loader/volatile-update` event,
    // dispatched to this fiber only after the committed values are readable —
    // and re-applied: delivery/observer update in place, per-session runtimes
    // rebuild only when their runtime-affecting signature actually changed
    // (qc3 W-1 / qc1 W-2: an immuneTurns/maxDeltaMessages-only edit must not
    // abort in-flight advisor calls or drop backlogs). The S4 gate is
    // re-applied by the resolver on every read, so a config edit can never
    // start a gated model call (SSOT unchanged). An entry config the resolver
    // rejects (qc2 W-1 — unknown key) stops the advisor without wedging the
    // re-apply path, and the last-good latches stay until the config is
    // repaired. `defaultEnabled` (GitHub issue #124) is not a construction
    // constant: the candidate loop below disposes runtimes that became
    // effectively off and leaves the signature compare to rebuild the rest.
    bridge.onChange(() => {
        let next;
        try {
            next = resolveAdvisorConfig(sourceConfig());
        }
        catch (error) {
            for (const sessionId of [...runtimes.keys()])
                disposeRuntime(sessionId);
            ctx.logger('advisor').warn('settings change: invalid advisor config — advisor stopped', {
                disabledReason: error instanceof Error ? error.message : String(error),
            });
            return;
        }
        delivery.setImmuneTurns(next.immuneTurns);
        observer.setMaxDeltaMessages(next.maxDeltaMessages);
        // Candidates = live runtimes ∪ sessions holding an override. The second
        // set covers an `/advisor on`-enabled session whose runtime is ABSENT
        // because it was gate-blocked: when the defaults become usable (a global
        // pair is committed) it must gain its runtime here, not wait for its next
        // delta (plan: include enabled-gate-blocked sessions with no runtime when
        // defaults become usable). The signature compare still gates actual
        // rebuilds; ensureRuntime re-applies the post-gate gate on every call.
        const candidates = new Set([...runtimes.keys(), ...overrides.overrideSessionIds()]);
        let rebuilt = 0;
        for (const sessionId of candidates) {
            // GitHub issue #124: a live flip to `defaultEnabled: false` (or a
            // closed gate / an explicit off override) stops already-running
            // sessions here — the runtime is disposed before the signature compare,
            // so a running advisor cannot keep reviewing while effectively off.
            // A later flip back to true reaches sessions that still hold an
            // override/runtime through this loop; a session with NO runtime and NO
            // override is not a candidate and starts on its next event
            // (`ensureRuntime` on `agent/created` / the next delta).
            if (!effectiveEnabled(sessionId)) {
                disposeRuntime(sessionId);
                continue;
            }
            if (runtimeSignatures.get(sessionId) === runtimeSignature(sessionId))
                continue;
            disposeRuntime(sessionId);
            ensureRuntime(sessionId);
            rebuilt += 1;
        }
        if (rebuilt > 0) {
            ctx.logger('advisor').debug('settings change rebuilt session runtimes', {
                rebuilt,
                provider: next.provider,
                model: next.model,
            });
        }
    });
    // T7: the `/advisor` command controller — the commands' session-scoped
    // operations against the observer/runtimes above. `/advisor on` seeds the
    // observer cursor to the current transcript length (KD-5 seed-on-enable —
    // no full-history replay) and creates/resumes/recoveries the session runtime;
    // `/advisor off` disposes it (abort in-flight, drop backlog). The S4 gate
    // reason is re-derived through the config resolver, the SSOT for the
    // disabled-with-reason text (spec §5.2). `/advisor model set|reset` mutate
    // the runtime-only session pair (spec §5.3) through the generation-fenced
    // validation + applyRouteChange seams below.
    const sessionStatus = (sessionId) => {
        const runtime = runtimes.get(sessionId);
        const effective = effectiveConfig(sessionId);
        const pair = overrides.model(sessionId);
        // Spec §5.3: the status reports the EFFECTIVE route, labeled by source.
        // The label is `session` only when the effective pair IS the session's
        // pin (a malformed global fails closed through safeFallback — provider/
        // model undefined — and a pinned session under it reports no pair, with
        // the reason carried by disabledReason).
        const source = effective.provider === undefined || effective.model === undefined
            ? undefined
            : pair !== undefined && pair.provider === effective.provider && pair.model === effective.model
                ? 'session'
                : 'global';
        // GitHub issue #142: the live runtime's recorded effort outcome — absent
        // when there is no runtime (the surface never invents a value), `pending`
        // when it has not resolved yet.
        //
        // QC2 W-001: the ORIGIN is derived HERE, from the live override, never
        // snapshotted at runtime construction — an equal-value pin/un-pin changes
        // no rebuild input (the runtime is correctly reused), so only this label
        // may move.
        const recordedEffort = runtime?.reasoningEffortResolution;
        const reasoningEffort = runtime === undefined
            ? undefined
            : recordedEffort === undefined
                ? { source: 'pending' }
                : recordedEffort.configured === undefined
                    ? recordedEffort
                    : {
                        ...recordedEffort,
                        origin: pair?.reasoningEffort === undefined ? 'global' : 'session',
                    };
        return {
            enabled: effective.enabled,
            ...(effective.disabledReason === undefined ? {} : { disabledReason: effective.disabledReason }),
            provider: effective.provider,
            model: effective.model,
            ...(source === undefined ? {} : { modelSource: source }),
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            runtimeStatus: runtime?.status() ?? 'disabled',
            pendingCount: runtime?.pendingCount ?? 0,
            // Token accounting: the live runtime's counters, absent without one.
            ...(runtime === undefined ? {} : { usage: runtime.usageTotals() }),
            lastActivityAt: runtime?.lastActivity,
            // KD-I3 (issue #102): drop visibility — the live runtime's per-class
            // drop counters + last-drop timestamps (0 / undefined for a runtime-less
            // session), rendered by advisorStatusText only when non-zero.
            emptyReplies: runtime?.emptyReplies ?? 0,
            unparsedReplies: runtime?.unparsedReplies ?? 0,
            lastEmptyReplyAt: runtime?.lastEmptyReplyAt,
            lastUnparsedReplyAt: runtime?.lastUnparsedReplyAt,
        };
    };
    const controller = {
        setEnabled(sessionId, enabled, sessionLength) {
            // Recovery, not just a switch flip: `/advisor on` (and toggle-to-on)
            // must restart a session advisor that is `quota_exhausted` (KD-5 —
            // manual resume, no auto-resume timer) or `halted` (permanent model
            // error — terminal in place, rebuilt fresh here) (qc1/qc2/qc3 W-1/I-4).
            // An explicit `/advisor on|off` ALWAYS records the session's choice —
            // even when the effective switch already matches — so a later
            // `defaultEnabled` flip cannot silently override an explicit decision
            // (GitHub issue #124 review, should-fix). The runtime decision below is
            // separate: stop on off, start/recover on on.
            const wasOn = effectiveEnabled(sessionId);
            overrides.set(sessionId, enabled);
            if (!enabled) {
                disposeRuntime(sessionId);
                return;
            }
            // KD-5 seed — skip the pre-enable history, so an off→on transition (or a
            // halted/quota recovery) does not replay prior deltas. An IDEMPOTENT
            // `/advisor on` must NOT re-seed: `seedTo` resets the session renderer
            // (cursor + fold state), which would drop the context the next delta is
            // built from. `!wasOn` is the actual off→on transition; `recovering`
            // keeps the KD-5 seed for the halted/quota restart path.
            const current = runtimes.get(sessionId);
            const recovering = current !== undefined
                && (current.status() === 'halted' || current.status() === 'quota_exhausted');
            if ((!wasOn || recovering) && sessionLength !== undefined)
                observer.seedTo(sessionId, sessionLength);
            const runtime = ensureRuntime(sessionId);
            if (runtime === undefined)
                return; // S4 explicit gate blocks model calls
            if (runtime.status() === 'halted') {
                // KD-5 halting is terminal in place; `/advisor on` is the manual
                // recovery path — rebuild a fresh runtime (the S4 gate is re-applied
                // by ensureRuntime, so this can never start a gated model call).
                disposeRuntime(sessionId);
                ensureRuntime(sessionId);
            }
            else {
                runtime.resume(); // no-op on 'running'; resumes 'quota_exhausted' (KD-5)
            }
        },
        getStatus(sessionId) {
            return sessionStatus(sessionId);
        },
        // Spec §5.3: the effective route for `/advisor model` — the resolver SSOT
        // (effectiveConfig) supplies the pair, the session pin supplies the label.
        getModelRoute(sessionId) {
            const effective = effectiveConfig(sessionId);
            const pair = overrides.model(sessionId);
            const source = pair !== undefined && pair.provider === effective.provider && pair.model === effective.model
                ? 'session'
                : 'global';
            // GitHub issue #142: the pin's effort is a session fact — present only
            // while this session is the one carrying the pin.
            const reasoningEffort = source === 'session' ? pair?.reasoningEffort : undefined;
            return {
                provider: effective.provider,
                model: effective.model,
                source,
                ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            };
        },
        // Spec §5.3 — validate, then commit, an atomic session pair (+ the
        // optional session reasoning effort, GitHub issue #142). Fence FIRST
        // (bump the generation), so a newer set/reset — or any state wipe — makes
        // this attempt stale. The lookup rides the app-root LLM service, bound to
        // the 60 s deadline fused with the invoking command's signal and the owner
        // teardown signal, with NO automatic retry; failure leaves the previous
        // selection untouched. Catalog membership is advisory — a successful
        // resolution is the acceptance gate. Selection never starts a generation
        // call and never touches the enable override.
        async setModel(sessionId, provider, model, reasoningEffort, agent, signal) {
            const generation = overrides.beginModelGeneration(sessionId);
            const fused = fuseSignals(signal, validationTeardown.signal);
            // The resolved model's declared effort ids, captured inside the lookup
            // scope for the post-fence validation below.
            let declaredEfforts = [];
            try {
                const env_1 = { stack: [], error: void 0, hasError: false };
                try {
                    const deadlineHandle = __addDisposableResource(env_1, deadline(fused.signal, ADVISOR_MODEL_VALIDATION_TIMEOUT_MS, ADVISOR_MODEL_VALIDATION_TIMEOUT)
                    // Race the lookup against the fused signal: a hung adapter lookup that
                    // ignores cancellation settles here as 'aborted' at the deadline, so
                    // the 60 s bound holds regardless of adapter behavior. There is NO
                    // automatic retry — one lookup, one outcome.
                    , false);
                    // Race the lookup against the fused signal: a hung adapter lookup that
                    // ignores cancellation settles here as 'aborted' at the deadline, so
                    // the 60 s bound holds regardless of adapter behavior. There is NO
                    // automatic retry — one lookup, one outcome.
                    const resolvedInfo = await raceSignal(appRootLlm().resolveModelInfo(provider, model, deadlineHandle.signal), deadlineHandle.signal);
                    if (resolvedInfo === 'aborted') {
                        // Deadline fired → the timed-out failure; otherwise the invoking
                        // command was cancelled or the owner/session went away.
                        if (timeoutOf(deadlineHandle.signal, ADVISOR_MODEL_VALIDATION_TIMEOUT) !== undefined) {
                            return {
                                kind: 'failed',
                                reason: `model validation timed out after ${ADVISOR_MODEL_VALIDATION_TIMEOUT_MS}ms`,
                            };
                        }
                        if (signal?.aborted === true)
                            return { kind: 'cancelled' };
                        return { kind: 'gone' };
                    }
                    declaredEfforts = (resolvedInfo.reasoning?.efforts ?? []).map((entry) => String(entry.id));
                }
                catch (e_1) {
                    env_1.error = e_1;
                    env_1.hasError = true;
                }
                finally {
                    __disposeResources(env_1);
                }
            }
            catch (error) {
                // A rejecting lookup (unknown route, adapter throw) — classify the
                // same abort vocabulary, else report the failure verbatim.
                if (signal?.aborted === true)
                    return { kind: 'cancelled' };
                if (validationTeardown.signal.aborted)
                    return { kind: 'gone' };
                return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
            }
            finally {
                fused.cleanup();
            }
            // Fence checks AFTER the lookup settled — session/owner liveness first
            // (a dispose/reload cannot be undone by a delayed validation completion),
            // then the generation: a newer set/reset supersedes unresolved older
            // work while the session is still live.
            if (validationTeardown.signal.aborted || ctx.agents.get(sessionId) === undefined) {
                return { kind: 'gone' };
            }
            if (overrides.modelGeneration(sessionId) !== generation)
                return { kind: 'superseded' };
            // GitHub issue #142 (AC4): an explicit effort must be DECLARED by the
            // resolved model — the adapter rejects an undeclared id with
            // UNSUPPORTED_REASONING_EFFORT and would kill the advisor for that model.
            // Reject BEFORE commit; the previous selection stays untouched.
            if (reasoningEffort !== undefined) {
                if (declaredEfforts.length === 0) {
                    return {
                        kind: 'rejected',
                        reason: `${provider}/${model} declares no reasoning efforts — omit the effort to inherit the global value`,
                    };
                }
                if (!declaredEfforts.includes(reasoningEffort)) {
                    // The parser cannot tell a model id ending in ":" from an effort
                    // suffix, so this branch names the remedy — without inventing an
                    // example: the listed ids belong to the TRUNCATED model, which says
                    // nothing about the full id the operator may have meant (QC2 F-001).
                    return {
                        kind: 'rejected',
                        reason: `"${reasoningEffort}" is not declared by ${provider}/${model} (declared: ${declaredEfforts.join(', ')}) — if the ":" belongs to the model id, pin the full id with an explicit effort suffix; these are ${provider}/${model}'s ids, not the full id's`,
                    };
                }
            }
            // Commit: the route-change effect fires only when the effective route
            // (pair OR effort) actually changed — an equal-default pin is recorded,
            // not restarted.
            const before = effectiveConfig(sessionId);
            const beforeEffort = effectiveReasoningEffort(sessionId);
            overrides.setModel(sessionId, {
                provider,
                model,
                ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            });
            applyRouteChange(sessionId, before, beforeEffort, agent.session.seq);
            const status = sessionStatus(sessionId);
            const unchanged = before.provider === status.provider
                && before.model === status.model
                && beforeEffort === effectiveReasoningEffort(sessionId);
            return {
                kind: unchanged ? 'unchanged' : 'committed',
                status,
                ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            };
        },
        // Spec §5.3 — drop the pair AND its pinned effort, re-inheriting the
        // CURRENT global defaults (AC5). Synchronous (no lookup needed). The
        // generation bumps FIRST — a reset is a newer model command even when
        // there is no pin to remove (noop), so it supersedes any in-flight
        // validation. Reset never touches the enable override, and reset to a
        // missing global pair "succeeds" while the post-reset status reports the
        // gate-blocked/no-call state.
        resetModel(sessionId, sessionLength) {
            overrides.beginModelGeneration(sessionId);
            const before = effectiveConfig(sessionId);
            const beforeEffort = effectiveReasoningEffort(sessionId);
            if (!overrides.clearModel(sessionId))
                return { kind: 'noop' };
            applyRouteChange(sessionId, before, beforeEffort, sessionLength);
            return { kind: 'reset', status: sessionStatus(sessionId) };
        },
        // T2 (plan dsh-advisor-tui-client-n8): the composed-config readback.
        // Session-less BY DESIGN — reads `safeResolved()` (the live entry config
        // with the hard gate applied), the SAME bridge source the web card reads
        // through `resolveAdvisorConfig` (`/api/advisor/get` has no session
        // either). NEVER `effectiveConfig`/`safeEffective` here: those bake the
        // per-session `/advisor` override into `enabled`, and a `/advisor off`
        // session toggle must never make the config readback misreport the
        // persisted config. Runtime state stays owned by `status`; this read
        // reports config only. Every field comes from that one resolved value;
        // the systemPrompt summary is the first line (≤ 80 chars) of
        // `resolved.systemPrompt`, '' → unset.
        getConfig() {
            const resolved = safeResolved();
            return {
                enabled: resolved.enabled,
                ...(resolved.disabledReason === undefined ? {} : { disabledReason: resolved.disabledReason }),
                provider: resolved.provider,
                model: resolved.model,
                immuneTurns: resolved.immuneTurns,
                maxDeltaMessages: resolved.maxDeltaMessages,
                // GitHub issue #155: both text bounds ride the same resolved source and
                // are plain numbers on every resolver arm (schema defaults), so the
                // readback always renders them (schema-floored positive integers).
                nextPromptMaxChars: resolved.nextPromptMaxChars,
                noteMaxChars: resolved.noteMaxChars,
                // qc1 S-1 / FW-1b R-1: the issue-#102 keys ride the same resolved
                // source the renderer reads. Present on the normal path (the schema
                // default fills false on the Loader resolution), absent on the S1
                // containment fallback (safeFallback seeds only the scalar latches) —
                // conditional spread keeps absent-never-undefined, so the readback
                // renders the lines only when the read carries them (same pattern as
                // disabledReason; the renderer never invents a defaulted value for an
                // absent key). No maxTokens line anymore (2026-10-18 ruling — the key
                // is dropped by the resolver, never reaches the resolved contract).
                ...(resolved.proseFallback === undefined ? {} : { proseFallback: resolved.proseFallback }),
                // GitHub issue #124: the session default switch rides the same
                // resolved source and is ALWAYS present (the resolved contract types
                // it as a plain boolean; safeFallback seeds the schema default).
                defaultEnabled: resolved.defaultEnabled,
                // T2 (plan dsh-advisor-reasoning-effort): the reasoningEffort key rides
                // the same resolved source. An absent/empty value means AUTOMATIC (the runtime
                // sends the smallest declared effort) — conditional spread keeps
                // absent-never-undefined, so the renderer prints no line for it.
                ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
                systemPromptSet: resolved.systemPrompt !== '',
                systemPromptSummary: summarizeSystemPrompt(resolved.systemPrompt),
                // T2 (plan dsh-advisor-tui-settings-n9): the truthful edit-hint input.
                // Computed LIVE at render time — `ctx.get(TUI_SETTINGS_SECTIONS) !==
                // undefined` (architect ruling): the upstream seam supports mid-session
                // mount/unmount via `subscribe()`, so a captured boolean set by the
                // inject child would go stale without extra bookkeeping; `ctx.get` is
                // the minimal truthful observable. An environment signal, NEVER derived
                // from the per-session override — the readback stays session-less and
                // read-only (this read only ever probes service presence).
                //
                // Servability assumption (QC2): a mounted `tuiSettingsSections` seam
                // implies a composed settings service in real dsh-tui profiles (the
                // `/settings` screen requires it), so the hint's "TUI /settings screen
                // (Advisor section)" claim is truthful; in the unreachable
                // seam-without-settings corner the section would render unavailable in
                // the host screen. The probe key is the SHARED
                // `TUI_SETTINGS_SECTIONS` constant (S-001) — the same key the section
                // registration condition uses, so the two cannot drift apart.
                tuiSettingsAvailable: ctx.get(TUI_SETTINGS_SECTIONS) !== undefined,
            };
        },
    };
    // B2 (issue #88 web session control): the elected owner's session face —
    // the web surface of the SAME `controller` above (`/api/advisor/getSession`
    // + `/api/advisor/setSessionModel`; selection null = reset). Snapshot reads
    // ride `sessionStatus` (the resolver SSOT); writes delegate to
    // `controller.setModel` / `controller.resetModel`, so pre-commit
    // `resolveModelInfo` validation, per-session generation fencing, and the
    // route-change semantics are inherited from the B1 command face, never
    // reimplemented. Liveness is checked BEFORE any controller call (a dead
    // target must not allocate a generation — `setModel` bumps one on entry),
    // using the SAME seam the controller's own post-lookup fence uses
    // (`ctx.agents.get`), so a disposed/unknown session is rejected without
    // allocating state. SessionId is NOT authorization: the request still
    // crossed the Connection Host/Origin + browser-auth boundary upstream;
    // this face adds no ACL layer. Business outcomes ride the returned data
    // (plugin-domain error tags) — the dsh failure vocabulary stays frozen.
    const sessionLiveError = (sessionId) => ctx.agents.get(sessionId) === undefined
        ? advisorSessionError('advisor/session-unknown', `advisor: session ${sessionId} is not live`)
        : undefined;
    const snapshotOfStatus = (sessionId, status) => {
        const effective = status.provider !== undefined && status.model !== undefined
            ? { provider: status.provider, model: status.model }
            : undefined;
        // The pin, when present, always IS the effective route (atomic override),
        // so `modelSource === 'session'` marks a pinned `modelOverride`. A pin
        // equal to the global default still reports `session` — the explicit pin
        // is protected from later default edits.
        const pinned = status.modelSource === 'session' ? effective : undefined;
        // GitHub issue #142: the pinned effort is a session fact read from the
        // override record (the status carries the RESOLVED state, not the pin).
        const pinnedEffort = pinned === undefined ? undefined : overrides.model(sessionId)?.reasoningEffort;
        return {
            snapshot: {
                sessionId,
                enabled: status.enabled,
                lifetime: 'live-session',
                ...(pinned === undefined ? {} : { modelOverride: pinned }),
                ...(status.modelSource === undefined ? {} : { modelSource: status.modelSource }),
                ...(effective === undefined ? {} : { effectiveModel: effective }),
                ...(pinnedEffort === undefined ? {} : { reasoningEffortOverride: pinnedEffort }),
                // The recorded resolution (absent when there is no runtime). Absent
                // keys are omitted — the typert result validation rejects undefined.
                ...(status.reasoningEffort === undefined ? {} : { reasoningEffort: status.reasoningEffort }),
                ...(status.disabledReason === undefined ? {} : { disabledReason: status.disabledReason }),
            },
        };
    };
    const mapSetOutcome = (sessionId, outcome) => {
        switch (outcome.kind) {
            case 'committed':
            case 'unchanged':
                return snapshotOfStatus(sessionId, outcome.status);
            case 'rejected':
                return advisorSessionError('advisor/rejected', `advisor: ${outcome.reason}`);
            case 'failed':
                return advisorSessionError('advisor/failed', `advisor: model validation failed — previous selection untouched: ${outcome.reason}`);
            case 'cancelled':
                return advisorSessionError('advisor/cancelled', 'advisor: the model set was cancelled — previous selection untouched');
            case 'superseded':
                return advisorSessionError('advisor/superseded', 'advisor: superseded by a newer model command — previous selection untouched');
            case 'gone':
                return advisorSessionError('advisor/session-unknown', 'advisor: this session is no longer live — selection untouched');
        }
    };
    const mapResetOutcome = (sessionId, outcome) => outcome.kind === 'reset' ? snapshotOfStatus(sessionId, outcome.status) : snapshotOfStatus(sessionId, sessionStatus(sessionId));
    const sessionControlFace = {
        getSession(sessionId) {
            const unknown = sessionLiveError(sessionId);
            if (unknown !== undefined)
                return unknown;
            return snapshotOfStatus(sessionId, sessionStatus(sessionId));
        },
        async setSessionModel(sessionId, provider, model, reasoningEffort) {
            const unknown = sessionLiveError(sessionId);
            if (unknown !== undefined)
                return unknown;
            const agent = ctx.agents.get(sessionId);
            if (agent === undefined)
                return sessionLiveError(sessionId);
            // No per-request signal: the web RPC has no cancellation wire — the
            // 60 s deadline and the owner-teardown signal (fused inside setModel)
            // bound every lookup exactly like the command face's no-signal path.
            return mapSetOutcome(sessionId, await controller.setModel(sessionId, provider, model, reasoningEffort, agent));
        },
        resetSessionModel(sessionId) {
            const unknown = sessionLiveError(sessionId);
            if (unknown !== undefined)
                return unknown;
            const agent = ctx.agents.get(sessionId);
            if (agent === undefined)
                return sessionLiveError(sessionId);
            // Reset with no pin is a SUCCESS (`noop`) — the post-reset status
            // reports the inheriting (possibly gate-blocked) state, matching the
            // command face's truthfulness.
            return mapResetOutcome(sessionId, controller.resetModel(sessionId, agent.session.seq));
        },
    };
    sessionControl = sessionControlFace;
    // T2 (plan dsh-advisor-next-prompt-n12): the elected owner's suggestion
    // face — the web read of the SAME `suggestions` manager the observer feeds
    // (one state store, no divergence). The switch is re-read through the
    // resolver SSOT on every request through the SESSION-SCOPED effective
    // config (I-000024): a `/advisor off` override, an S4-blocked gate, or a
    // `nextPrompt: false` read answers the empty suggestion WITHOUT consulting
    // the manager — no stale stored value can leak past a config flip — while
    // an open gate (a pinned-pair session included) serves the stored text
    // (the same gate the manager applies on arm/fire). The shared factory is
    // unit-tested in tests/gateway-suggestion.test.ts; read-only: the face
    // never mutates manager state.
    suggestionControl = advisorSuggestionFace(effectiveConfig, suggestions);
    adviceControl = advisorAdviceFace(effectiveConfig, delivery);
    // T7: the command child activates ONLY when a command registry is composed
    // (conditional child activation — `commands` must NOT join the top-level
    // `inject` list, T1 fix). `/advisor` toggle/on/off/status (spec §2 S5).
    ctx.inject(['commands'], (commandCtx) => {
        registerAdvisorCommands(commandCtx.commands, controller);
    });
    // T1 (plan dsh-advisor-tui-client-n8): the dsh-tui client seam — the
    // `tuiCommandTrees` /advisor provider (zh/en `/`-menu description +
    // `on|off|status|config` completion). Runs AFTER the single-reviewer
    // claim, so the tree registers at most once per process (duplicate-root
    // registration would throw in the host registry). The inject is
    // conditional like `commands`/`settings`/`typert`: profiles without the
    // `dsh-tui-command-trees` row keep working (clean no-op).
    installTuiClient(ctx);
    // T1 (plan dsh-advisor-tui-settings-n9): the dsh-tui settings-section seam —
    // the `tuiSettingsSections` "Advisor" section (editable `/settings` screen
    // fields: provider/model/immuneTurns/maxDeltaMessages). Runs AFTER
    // the single-reviewer claim like `installTuiClient`, so the section
    // registers at most once per process (duplicate-ns registration is
    // contained inside the module). The inject is conditional: profiles without
    // the `dsh-tui-settings-sections` row (dsh-tui < v0.8.0, non-TUI hosts)
    // keep working (clean no-op). Order vs `installTuiClient` is irrelevant —
    // independent services; kept adjacent for cohesion.
    installTuiSettingsSection(ctx);
}
//# sourceMappingURL=index.js.map