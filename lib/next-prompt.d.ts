/**
 * Next-prompt prediction (plan dsh-advisor-next-prompt-n12, T1) — the server
 * half: per-session arm/consume state, a generation fence, and the best-effort
 * prediction call. After each completed primary turn (armed via the observer's
 * `onCompletedTurnEnd` callback) the NEXT rendered delta for that session is
 * the prediction context: one lightweight `llm.stream` call asks the model for
 * the user's likely next prompt, the reply is shaped into a single-line
 * suggestion, and the result is stored for the web surface (T2 serves it via
 * `getSuggestion`; T3 renders it).
 *
 * The prediction is strictly best-effort and fully decoupled from the review
 * chain: it never touches `AdvisorRuntime` or delivery state, every failure
 * (throw, deadline, empty/`NONE` reply) is a silent drop with a debug log, the
 * SESSION-SCOPED effective config gates the arm, the fire read AND EVERY
 * ATTEMPT (a `/advisor off` override, a `nextPrompt: false` flip or a
 * provider/model pair change mid-chain aborts the prediction instead of
 * funding another model call — I-000024/I-000030), and
 * the fence is bound to the per-session STATE IDENTITY — a manager-level
 * token never reused after a `disposeSession`/rebuild (I-000026) — so any
 * result computed for a superseded turn is discarded wholesale.
 *
 * @module dsh-advisor/next-prompt
 */
import type { AdvisorLlm, AdvisorRuntimeLogger } from './advisor-runtime.js';
import type { AdvisorSuggestionFace } from './gateway.js';
import type { ResolvedAdvisorConfig } from './config.js';
import type { Delta } from './transcript.js';
/**
 * Default bound for one stored/served next-prompt suggestion (contract 5):
 * the text is always single-line and, while the bound is active, never longer
 * than it — counted in CODE POINTS, not UTF-16 code units (an astral emoji is
 * one character, two units; qc2 F-003). The bound is CONFIGURABLE since
 * GitHub issue #155 (`nextPromptMaxChars`, floored at 50 by the schema): a
 * verbose/rogue predictor reply must not grow the web surface (T3), while an
 * operator can shorten or modestly grow the bound.
 */
export declare const NEXT_PROMPT_MAX_CHARS = 120;
/**
 * Whole-call deadline for one prediction `llm.stream` — deliberately tighter
 * than the review call's 60 s norm: the output is one short line, and the
 * feature is best-effort (a slow provider must not hold prediction state for
 * long).
 */
export declare const NEXT_PROMPT_CALL_TIMEOUT_MS = 20000;
/** Options for one {@link NextPromptManager} (per-fiber, next to the runtimes map). */
export interface NextPromptManagerOptions {
    /**
     * Live SESSION-SCOPED effective-config read (the resolver SSOT), keyed by
     * the session the prediction chain acts for: consulted at arm time
     * (`onCompletedTurnEnd`), at fire time (`onDelta`) AND before EVERY
     * attempt inside the prediction chain, so a config edit anywhere in the
     * window can never start — or continue — a gated prediction call. The
     * wiring passes the session-aware `safeEffective` (the `/advisor on|off`
     * override and the session model pin are folded in — I-000024); a global
     * read here would let an off session keep predicting and ignore its pin.
     */
    readonly resolve: (sessionId: string) => ResolvedAdvisorConfig;
    /** The llm service (`ctx.llm`), re-read per call; injectable for tests. */
    readonly llm: () => AdvisorLlm;
    /** Logger seam (`ctx.logger('advisor')` satisfies it). */
    readonly logger: AdvisorRuntimeLogger;
    /** Test seam: prediction call deadline. Default {@link NEXT_PROMPT_CALL_TIMEOUT_MS}. */
    readonly callTimeoutMs?: number;
}
/**
 * Per-fiber next-prompt predictor (plan dsh-advisor-next-prompt-n12, T1).
 * Wired in `index.ts` next to the runtimes map: the observer's two callbacks
 * (`onCompletedTurnEnd` / `onUserTurnStart`) and the delta forwarding feed
 * it; disposal mirrors the per-session runtime lifecycle.
 *
 * All async work is fire-and-forget — the session/event hot path is never
 * parked, and a failing prediction can only drop its own suggestion.
 */
export declare class NextPromptManager {
    private readonly options;
    private readonly sessions;
    /**
     * Manager-level state-id allocator (I-000026): monotonically increasing,
     * NEVER reset by `disposeSession`/`disposeAll` — a rebuilt same-id session
     * always gets a fresh token, invalidating every prediction armed before.
     */
    private nextStateId;
    private readonly callTimeoutMs;
    constructor(options: NextPromptManagerOptions);
    /**
     * One completed primary turn: bump the fence (any in-flight prediction for
     * the previous turn becomes stale) and arm the single pending slot — gated
     * on the resolver SSOT (`enabled` AND `nextPrompt`); a closed gate arms
     * nothing, so no prediction call can ever start (contract 1).
     */
    onCompletedTurnEnd(sessionId: string): void;
    /**
     * One rendered delta (forwarded AFTER the review enqueue in `index.ts`):
     * the armed slot is consumed exactly once and the delta markdown becomes
     * the prediction context. The gate is re-checked at fire time — the live
     * config may have flipped between the arm and this delta — and AGAIN
     * before every attempt inside `predict` (I-000030), so no snapshot
     * carried here can outlive the gate.
     */
    onDelta(sessionId: string, delta: Delta): void;
    /**
     * The user started typing a new turn: bump the fence (an in-flight
     * prediction is superseded — its result is dropped when it settles) and
     * clear the stored suggestion immediately (contract 3).
     */
    onUserTurnStart(sessionId: string): void;
    /** Read the stored suggestion (T2 serves this to the web client). */
    getSuggestion(sessionId: string): {
        suggestion: string | null;
    };
    /** Drop one session's state (wiring: `session/disposed` / `agent/disposed`). */
    disposeSession(sessionId: string): void;
    /** Drop every session's state (wiring: the reviewer-claim teardown effect). */
    disposeAll(): void;
    private stateFor;
    /**
     * The per-session resolver read with qc2 W-1 containment: a throwing
     * resolver must never break the session/event hot path, so a failed read
     * fails CLOSED (no arm, no prediction call).
     */
    private resolveConfig;
    /**
     * Whether the addressed session state is still the one a prediction was
     * armed under: the fence compares BOTH the state-identity token (I-000026
     * — a same-id dispose/rebuild always allocates a new token, so an older
     * in-flight result can never pass) AND the numeric generation (a newer
     * completed turn or user turn start on the SAME state supersedes).
     */
    private isCurrent;
    /**
     * Fire-and-forget prediction for one armed state (contract 4): at most one
     * immediate lightweight retry, every failure a silent debug drop, and a
     * fence re-check before every attempt AND before the commit — a result
     * computed for a superseded state (identity OR generation, `isCurrent`)
     * is discarded wholesale (contract 3). The SESSION-SCOPED gate is ALSO
     * re-read before every attempt (I-000030/I-000024 residual): a config flip
     * mid-chain (`/advisor off`, `nextPrompt: false`) aborts the chain
     * immediately — no further model call goes out — and a CHANGED
     * provider/model pair aborts too (this prediction is never re-routed; the
     * next turn predicts fresh under the new pair). The text bound rides the
     * same per-attempt read (GitHub issue #155): one `nextPromptMaxChars`
     * snapshot per attempt feeds BOTH the prompt budget and the shaping, so a
     * mid-flight settings edit can never split an attempt across two bounds.
     */
    private predict;
    /**
     * One `llm.stream` attempt: the prediction system prompt + the delta as the
     * single user message, bounded by its own dsh-timeout deadline (raced per
     * chunk like the review call, so a hung stream cannot wedge the attempt).
     * Transport failures (throw, deadline) resolve `undefined` — the caller's
     * retry budget covers them; there is no finish-reason contract here (the
     * collected text is the whole best-effort result).
     */
    private callOnce;
    private buildOptions;
}
/**
 * Build the elected owner's read-only suggestion face (plan
 * dsh-advisor-next-prompt-n12, T2 — I-000024): the SAME manager the observer
 * feeds, gated by the SESSION-SCOPED resolver on every read. A closed gate
 * (`!enabled` — a `/advisor off` session, or an S4-blocked one — or
 * `!nextPrompt`) answers the empty suggestion WITHOUT consulting the
 * manager, so no stale stored value can leak past a session-scoped flip;
 * an open gate serves the stored text (a pinned-pair session included — the
 * pinned pair rides `enabled`, so the suggestion reaches the web surface).
 * The wiring passes its `safeEffective` wrapper, so a throwing resolver
 * stays contained there; this factory adds no second error layer.
 */
export declare function advisorSuggestionFace(resolve: (sessionId: string) => ResolvedAdvisorConfig, manager: NextPromptManager): AdvisorSuggestionFace;
