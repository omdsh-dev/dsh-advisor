/**
 * Per-session advisor runtime (spec §2 S2, §4 mapping rows, §6, §8.2 KD-2,
 * §8.5 KD-5) — the "advisor model call + note extraction + drain/backlog"
 * core.
 *
 * One {@link AdvisorRuntime} exists per session (created on `agent/created` or
 * lazily on the first stepped `turn/end`, disposed on `agent/disposed` /
 * `session/disposed` — wired in `index.ts`). It owns:
 *
 * - a FIFO queue of pending transcript deltas (bounded — spec §6 "bounded
 *   backlog"; drop-newest when full);
 * - a serialized async drain loop: one `llm.stream` call per delta with
 *   `{ provider, model, sessionId, system, messages: [user delta] }` and
 *   `purpose` left UNSET (KD-5 — an advisor call is an ordinary conversation
 *   request, so it carries the owning conversation's id). NO
 *   `maxTokens` is sent (2026-10-18 user ruling, superseding the KD-I1
 *   budget: on OpenAI-compatible APIs `max_tokens` caps reasoning + content
 *   together, so with thinking models the budget intermittently starved the
 *   final content — the adapter/model default applies instead, and the only
 *   output bound is the extraction-side cap {@link ADVISOR_NOTE_MAX_CHARS});
 * - a call-level deadline on every `llm.stream` call (dsh-timeout `deadline`,
 *   fused with the dispose signal and raced per chunk): a hung provider stream
 *   times out instead of wedging the drain, and a timeout is a transient
 *   failure (KD-5 retry → drop);
 * - KD-2 JSON-frame extraction: the first balanced `{…}` in the reply is
 *   parsed (tolerant of prose/fences), `note` must be non-empty (else
 *   drop+log), `severity` missing/invalid defaults to `nit`, no parse retry;
 *   the KD-I2 prose fallback (issue #102, opt-in — see
 *   {@link extractProseFallbackNote}) lets a reply that yields no valid
 *   frame note through as a nit note when the `proseFallback` option is on —
 *   no parseable frame at all, or frames whose note is empty/invalid; the
 *   JSON frame keeps priority (a usable frame note blocks the fallback), and
 *   the default (off) preserves the KD-2 drop semantics;
 * - KD-I3 drop visibility (issue #102): a completed call whose reply yields
 *   no note is classified — EMPTY (body empty after trim — the completed-but-
 *   no-content class, including an `EMPTY_RESPONSE` failure: the model
 *   returned a completed response with no content) vs UNPARSED (text present,
 *   no parseable frame, fallback off/rescued nothing) — counted with
 *   timestamps and warn-once hints, readable via the `emptyReplies` /
 *   `unparsedReplies` / `lastEmptyReplyAt` / `lastUnparsedReplyAt` getters
 *   (the T7 `/advisor status` surface);
 * - the KD-5 failure policy: transient → 1 retry with a short backoff → drop;
 *   3 consecutive dropped deltas → flush the pending backlog (never stall);
 *   permanent errors (`invalid_request_error`, model-not-found, "is not
 *   supported when", a listed model this build cannot serve —
 *   `MODEL_UNSUPPORTED` / `CLIENT_UPGRADE_REQUIRED` — or a provider refusal —
 *   `CONTENT_REFUSED`) → halt the session's
 *   advisor; quota/rate-limit → pause
 *   (`quota_exhausted`), batch retained, no auto-resume timer; the in-flight
 *   call is aborted on dispose via the `signal`. `halted` is terminal in
 *   place — the command layer rebuilds the runtime (dispose + recreate); a
 *   `quota_exhausted` runtime resumes via {@link AdvisorRuntime.resume}.
 *
 * The runtime never parks the primary loop: everything is fire-and-forget
 * async and a failing advisor can only drop its own backlog.
 *
 * @module dsh-advisor/advisor-runtime
 */
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { EmissionGuard } from './emission-guard.js';
import type { AdvisorReasoningEffortState } from './commands.js';
import type { Delta } from './transcript.js';
/** Severity vocabulary (spec §6) carried by every delivered advice note. */
export type AdviceSeverity = 'nit' | 'concern' | 'blocker';
/** One extracted advice note, fed to the T5 emission guard for delivery. */
export interface AdviceNote {
    readonly note: string;
    readonly severity: AdviceSeverity;
}
/**
 * Accumulated token usage of one advisor runtime — the read-only status
 * outlet (`/advisor status`). Counts every COMPLETED call attempt (retries
 * included, matching what the provider bills), and the subset whose provider
 * reported no `usage` chunk, so a zero is never mistaken for a measured zero.
 */
export interface AdvisorUsageTotals {
    readonly calls: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    /**
     * Sum of the totals the PROVIDER reported — never derived from the other
     * fields. Cache tokens are disjoint from input in the deepseek adapter but
     * may be folded into input by an OpenAI-semantic provider, so adding them
     * here would turn an unknown into a plausible-looking wrong number.
     */
    readonly totalTokens: number;
    /** Completed calls whose provider reported a total (the denominator). */
    readonly totalReported: number;
    readonly callsWithoutUsage: number;
}
/**
 * Per-session runtime status surface for T7 `/advisor status`.
 *
 * T4 sets `running` | `quota_exhausted` | `halted`; `paused` is reserved for
 * explicit pause semantics and `disabled` for the config gate — the runtime is
 * never constructed in either state (`index.ts` returns early when the resolved
 * config is disabled).
 */
export type AdvisorRuntimeStatus = 'running' | 'paused' | 'quota_exhausted' | 'halted' | 'disabled';
/** Minimal `ctx.llm` surface the runtime drives (satisfied by `LlmRuntime`). */
export interface AdvisorLlm {
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>;
    /**
     * Optional capability query (LlmRuntime exposes it; injected fakes may not).
     * Used to capability-gate `reasoningEffort` (qc2 W-1 / qc1 W-1 / qc3 F-3;
     * plan dsh-advisor-reasoning-effort RD-1/RD-2): the dsh LlmRuntime rejects
     * an explicit effort for any model whose adapter does not declare it, so the
     * runtime resolves the model's declared efforts (`reasoning.efforts`, least
     * → greatest) and sends the configured id only when the model declares it —
     * otherwise the smallest declared effort, or no option at all when the model
     * declares none. Absent method → the option is omitted and `resolveCallFor`
     * materializes the adapter default.
     */
    resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
}
/** Logger seam (cordis `ctx.logger('advisor')` satisfies it; console works too). */
export interface AdvisorRuntimeLogger {
    debug(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
}
/** Options for one per-session {@link AdvisorRuntime}. */
export interface AdvisorRuntimeOptions {
    /** Resolved provider route (the explicit gate guarantees it when enabled). */
    readonly provider: string;
    /** Resolved model id (the explicit gate guarantees it when enabled). */
    readonly model: string;
    /**
     * Owning conversation's session id. Every advisor request carries it so
     * provider-level routing headers keyed on the conversation are emitted
     * (OpenCode / OpenCode Go reject requests without `x-opencode-session`).
     * Required: a runtime always reviews one conversation, and the only
     * construction site is the per-session `ensureRuntime` in `index.ts`.
     */
    readonly sessionId: SessionId;
    /** System prompt sent with every advisor call (config override or KD-2 default). */
    readonly systemPrompt: string;
    /** Backoff for the single transient retry (KD-5); default 1000ms. */
    readonly retryBackoffMs?: number;
    /**
     * Call-level deadline for one `llm.stream` call (qc2 W-4 / qc3 W-1): a hung
     * provider stream (no chunk, no end, no error) times out instead of wedging
     * this session's drain. A timeout is classified as a transient failure —
     * KD-5 retry(1) → drop. Default 60000ms.
     */
    readonly callTimeoutMs?: number;
    /** Bounded backlog (spec §6); default 32 — drop-newest with a log when full. */
    readonly maxQueued?: number;
    /**
     * Opt-in prose fallback (KD-I2, issue #102): when true, a completed call
     * whose reply has text but yields NO valid note from its JSON frames — no
     * parseable frame at all, or frames whose note is empty/invalid — delivers
     * the cleaned prose body ({@link extractProseFallbackNote}: trim → strip a
     * surrounding fence → cap) as a `nit` note through the normal
     * guard/delivery pipeline. Default false — the KD-2 drop semantics stay
     * byte-identical.
     */
    readonly proseFallback?: boolean;
    /**
     * Bound on the delivered advice note, in CODE POINTS (GitHub issue #155,
     * config key `noteMaxChars` threaded through by `index.ts`): caps the
     * extracted note with a `…` marker on a word boundary. Default
     * {@link ADVISOR_NOTE_MAX_CHARS} (768); the config schema floors it at 128,
     * so this option is always a positive bound.
     */
    readonly noteMaxChars?: number;
    /**
     * Configured reasoning effort (plan dsh-advisor-reasoning-effort RD-1/RD-2,
     * config key `reasoningEffort` threaded through by `index.ts`): a
     * model-declared effort id. Absent/empty = AUTOMATIC — the runtime sends the
     * smallest effort the resolved model declares. A value the model does not
     * declare falls back to that smallest effort with one `warn` per runtime;
     * an undeclared effort is never sent. No reasoning metadata → the option is
     * omitted entirely.
     */
    readonly reasoningEffort?: string;
    /** The llm service (`ctx.llm`); injectable for tests. */
    readonly llm: AdvisorLlm;
    /**
     * The T5 emission guard gating extracted notes before delivery. Defaults to
     * a fresh {@link createEmissionGuard} (per-runtime lifetime — a new guard
     * per session); injectable for tests.
     */
    readonly guard?: EmissionGuard;
    /**
     * Invoked once per extracted note that passes the T5 emission guard
     * (accepted = delivered to T6; suppressed notes are dropped silently).
     */
    readonly onNote: (note: AdviceNote, usage: TokenUsage | undefined) => void;
    readonly logger?: AdvisorRuntimeLogger;
}
/**
 * One extracted note's length cap (qc3 F-2 / qc2 S-1): a verbose/rogue advisor
 * reply must not inject an unbounded user-role message into the primary
 * session. Truncated with a '…' marker. The KD-I2 prose fallback note is
 * capped by the same bound.
 *
 * Supersession note (2026-10-18 user ruling, retiring the KD-I1/KD-6/KD-2
 * budget chain): the model-side token budget (`maxTokens`, the former
 * `ADVISOR_MAX_TOKENS` = 768) is REMOVED entirely — on OpenAI-compatible
 * APIs `max_tokens` caps reasoning + content together, so with thinking
 * models the budget intermittently starved the final content (empty reply →
 * EMPTY_RESPONSE → misclassified transient → silent delta drops). This cap
 * at extraction is now the ONLY output bound: how much the model thinks or
 * writes is the model's business (thinking blocks are discarded); what gets
 * injected into the primary session is bounded here. Latency stays bounded
 * by the 60 s call deadline (`callTimeoutMs`).
 *
 * By default this cap is {@link ADVISOR_NOTE_MAX_CHARS}; the config key
 * `noteMaxChars` overrides it within [128, 4096] (GitHub issue #155). There is
 * no unbounded value: this is the only output bound left.
 */
export declare const ADVISOR_NOTE_MAX_CHARS = 768;
/**
 * Extract one {@link AdviceNote} from the advisor's reply (KD-2).
 *
 * Locates the first balanced `{…}` object (tolerant of surrounding prose and
 * markdown fences), parses it, and validates: `note` must be a non-empty
 * string after trim (else drop), `severity` missing/invalid defaults to
 * `nit`. A reply with no parseable frame returns `undefined` — the caller
 * drops + logs, and there is NO retry for parse failures (the retry budget is
 * reserved for transport errors, KD-2). The note is capped at
 * {@link ADVISOR_NOTE_MAX_CHARS} with a '…' marker (qc3 F-2 — a rogue reply
 * must not translate into an unbounded injection into the primary session;
 * since the 2026-10-18 ruling this cap is the ONLY output bound). The bound is
 * the `maxChars` parameter (config key `noteMaxChars`, GitHub issue #155,
 * floored at 128 by the schema). Never throws.
 */
export declare function extractAdviceNote(reply: string, maxChars?: number): AdviceNote | undefined;
/**
 * The KD-I2 prose fallback cleanup (issue #102; opt-in — see
 * {@link AdvisorRuntimeOptions.proseFallback}). Frozen-spec supersession
 * note: the strict KD-2 JSON-frame requirement stays the DEFAULT — this
 * function is applied at the extraction call site ONLY when
 * {@link extractAdviceNote} extracted no valid note (no parseable frame, or
 * every frame's note empty/invalid) AND the flag is on, so a reply whose
 * frame yields a usable note still delivers that note.
 *
 * Cleanup: trim → strip ONE surrounding markdown fence (an unterminated or
 * non-surrounding fence is kept as-is) → bound at `maxChars` CODE POINTS with
 * a '…' marker on a word boundary (the same injection bound as
 * {@link extractAdviceNote} — the only output bound). An empty result
 * (whitespace-only reply, fence-only
 * reply) is NOT
 * prose: the caller classifies it as an EMPTY drop (KD-I3), never as an
 * unparsed/prose case. Severity is always `nit` — prose carries no structured
 * severity. Never throws.
 */
export declare function extractProseFallbackNote(reply: string, maxChars?: number): AdviceNote | undefined;
/**
 * Per-session advisor runtime: queue deltas, async drain, `llm.stream` call,
 * JSON-frame note extraction, and the KD-5 failure policy. All async work is
 * fire-and-forget — the primary loop is never parked.
 */
export declare class AdvisorRuntime {
    private readonly provider;
    private readonly model;
    /** Owning conversation's session id; see {@link AdvisorRuntimeOptions.sessionId}. */
    private readonly sessionId;
    private readonly systemPrompt;
    private readonly proseFallback;
    /** Delivered-note bound in code points; see {@link AdvisorRuntimeOptions.noteMaxChars}. */
    private readonly noteMaxChars;
    /** Configured effort id, normalized: `undefined` = automatic (smallest declared). */
    private readonly reasoningEffort;
    private readonly retryBackoffMs;
    private readonly callTimeoutMs;
    private readonly maxQueued;
    private readonly llm;
    private readonly guard;
    private readonly onNote;
    private readonly logger;
    private readonly controller;
    /**
     * Per-(provider, model) declared-efforts cache (qc2 W-1 / qc1 W-1 / qc3 F-3;
     * plan dsh-advisor-reasoning-effort): resolving the model's declared efforts
     * on EVERY advisor call would add an adapter round-trip per delta; one
     * resolution per (provider, model) per runtime suffices — the route is
     * pinned for the runtime's lifetime. The cached value is the declared
     * `reasoning.efforts` list (empty = the model declares no reasoning
     * metadata), and ONLY definitive verdicts are cached: a resolution failure
     * (throw or deadline abort) is never cached, so the next call resolves
     * afresh.
     */
    private readonly reasoningEffortCache;
    /** One-shot latch for the undeclared-configured-effort warn line (log-once per runtime). */
    private reasoningEffortWarned;
    /**
     * The last DEFINITIVE effort resolution this runtime performed (GitHub issue
     * #142) — the read-only status outlet. `undefined` until the first call
     * resolves; a failed lookup is advisory and never overwrites a record.
     */
    private reasoningEffortResolved;
    private readonly queue;
    private state;
    private draining;
    private disposed;
    private consecutiveDrops;
    private drainPromise;
    /** Epoch-ms of the last note accepted by the emission guard (T7 status). */
    private lastActivityAt;
    /**
     * KD-I3 drop counters (issue #102): EMPTY vs UNPARSED no-note drops with
     * their last-occurrence timestamps — the "advisor is running but never
     * speaks" visibility surface (T2 renders them on `/advisor status`). Only
     * COMPLETED model calls are classified here; transport drops stay in the
     * KD-5 consecutive-drop path.
     */
    private emptyReplyCount;
    private unparsedReplyCount;
    private lastEmptyReplyTimestamp;
    private lastUnparsedReplyTimestamp;
    /** Warn-once latches, one per drop class per runtime (KD-I3). */
    private emptyReplyWarned;
    private unparsedReplyWarned;
    /** Mutable counters behind the read-only {@link usageTotals} outlet. */
    private readonly usage;
    constructor(options: AdvisorRuntimeOptions);
    /** Current per-session status (T7 `/advisor status` surface). */
    status(): AdvisorRuntimeStatus;
    /** Accumulated token usage of this runtime (read-only status outlet). */
    usageTotals(): AdvisorUsageTotals;
    /**
     * Fold one completed call's reported usage into the totals. A missing chunk
     * counts as a call without usage, never as a zero-token call: the surface
     * must be able to say "not reported" instead of implying a measurement.
     */
    private recordUsage;
    /** Number of deltas waiting to be drained (bounded by `maxQueued`). */
    get pendingCount(): number;
    /**
     * T7 `/advisor status` surface — epoch-ms of the last note accepted by the
     * emission guard, or `undefined` before the first accepted note.
     */
    get lastActivity(): number | undefined;
    /**
     * GitHub issue #142 — the last DEFINITIVE reasoning-effort resolution this
     * runtime performed (what was sent, and why), or `undefined` before the
     * first review call resolved it. Read-only status outlet, same style as
     * `pendingCount`/`lastActivity`.
     */
    get reasoningEffortResolution(): AdvisorReasoningEffortState | undefined;
    /**
     * KD-I3 (issue #102) — replies dropped because the body was empty after
     * trim, or the call came back `EMPTY_RESPONSE` (the model returned a
     * completed response with no content — counted here since the 2026-10-18
     * ruling). Read-only status outlet, same style as
     * `pendingCount`/`lastActivity`.
     */
    get emptyReplies(): number;
    /**
     * KD-I3 (issue #102) — replies dropped because no valid note was extracted
     * (no parseable JSON frame, or frames whose note is empty/invalid) and the
     * prose fallback delivered nothing (`proseFallback` off, or on with an
     * empty cleanup result). Read-only status outlet.
     */
    get unparsedReplies(): number;
    /** KD-I3 — epoch-ms of the last EMPTY-reply drop, `undefined` before the first. */
    get lastEmptyReplyAt(): number | undefined;
    /** KD-I3 — epoch-ms of the last UNPARSED-reply drop, `undefined` before the first. */
    get lastUnparsedReplyAt(): number | undefined;
    /**
     * Queue one rendered transcript delta (from the T3 observer's `onDelta`).
     * While `quota_exhausted`, deltas queue up (bounded) but the drain is never
     * auto-restarted (KD-5 — no auto-resume timer); while `halted`/disposed they
     * are dropped with a log. Never throws, never parks the caller.
     */
    enqueue(delta: Delta): void;
    /** Abort the in-flight call and stop the drain (wiring: session/agent disposed). */
    dispose(): void;
    /**
     * Manual resume after a quota pause (T7 `/advisor on`); no-op when halted/
     * disposed — a halted runtime is terminal in place and is recovered by the
     * command layer via dispose-and-recreate (qc1/qc2/qc3 W-1/I-4), never
     * resumed here.
     */
    resume(): void;
    /**
     * KD-5 reset trigger: a compaction / surface rewrite clears the emission
     * guard's dedupe history and per-update latch — the session state is being
     * rewritten, so the old note history no longer applies (a note already
     * advised before the rewrite may legitimately be advised again). The wiring
     * (`index.ts` onRewrite) calls this alongside the delivery cooldown reset.
     */
    resetGuard(): void;
    /** Resolve once the current drain run settles (test/integration hook). */
    waitForDrain(): Promise<void>;
    private kickDrain;
    /** Serialized drain loop: process the queue one delta at a time. */
    private drain;
    /** KD-5: clear the pending backlog after consecutive failures (never stall). */
    private flushBacklog;
    /** Process one delta: attempt + single retry (transient), classify terminal failures. */
    private processDelta;
    /** One model call: build options, stream text, extract the note (KD-2). */
    private callModel;
    /**
     * KD-I3: count + timestamp an EMPTY-reply drop and warn ONCE per runtime
     * with the condition hint; repeats fall back to a debug line. Two sources
     * feed the SAME counters (2026-10-18 ruling): a completed stream whose
     * trimmed body is empty (the finish reason rides along — `max-tokens` vs
     * `stop` is the budget-vs-genuinely-empty tell), and an `EMPTY_RESPONSE`
     * failure (the model returned a completed response with no content — never
     * retried; the failure detail rides along instead of a finish reason).
     */
    private recordEmptyReply;
    /**
     * KD-I3: count + timestamp an UNPARSED-reply drop and warn ONCE per runtime
     * with the fix hint (enable the prose fallback); repeats fall back to the
     * original KD-2 debug line.
     */
    private recordUnparsedReply;
    private buildOptions;
    /**
     * Resolve the `reasoningEffort` option for this call (plan
     * dsh-advisor-reasoning-effort RD-1/RD-2; capability-gate from qc2 W-1 /
     * qc1 W-1 / qc3 F-3): the configured id when the resolved model declares it,
     * otherwise the SMALLEST declared effort (`efforts[0]` — dsh-llm orders the
     * list least → greatest), and `undefined` (the option is omitted, so
     * `resolveCallFor` materializes the adapter default) when the model declares
     * no reasoning metadata at all. An id the model does not declare is NEVER
     * sent — the dsh LlmRuntime would reject it with
     * UNSUPPORTED_REASONING_EFFORT and silently kill the advisor for that model.
     *
     * The declared efforts are cached per (provider, model) — one resolution per
     * runtime, never per call — but ONLY definitive verdicts are cached: a
     * resolution failure (unknown route, adapter throw, or a deadline abort —
     * n4 QC N-5) is advisory and returns `undefined` WITHOUT caching, so a
     * transient failure retries the resolution on the next call instead of
     * latching "no reasoning efforts" for the runtime's lifetime. The optional
     * `signal` (the call's deadline signal) is threaded into `resolveModelInfo`,
     * whose contract allows adapter-owned asynchronous lookup with cancellation
     * — a hung lookup that honors the signal aborts with the call deadline
     * instead of wedging the drain.
     *
     * A configured id the model does not declare (a leftover after switching
     * models) falls back to the smallest declared effort and is reported ONCE
     * per runtime (`reasoningEffortWarned`); a model that declares no reasoning
     * metadata at all omits the option and reports the unsent configured value
     * with a distinct message, under the same once-per-runtime latch.
     */
    private resolveReasoningEffort;
}
