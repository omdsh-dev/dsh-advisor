/**
 * Delivery routing (spec §2 S3, §4 mapping row, §6 delivery semantics,
 * §8.4 KD-4) — the advice delivery channel into the primary agent.
 *
 * One {@link AdvisorDelivery} exists per plugin load and owns:
 *
 * - **The KD-4 per-session agent map**: keyed by `agent.id` (=== `session.id`),
 *   maintained by `index.ts` on `agent/created` / `agent/disposed`, with a
 *   registry fallback (`ctx.agents.get(session.id)`, injected as
 *   `lookupAgent`) that covers agents published before this plugin loaded.
 *   A missing agent at delivery time drops the note with a log — advisory
 *   only, never throw, never stall.
 * - **Severity routing (spec §6)**: nit → `agent.inject` (non-waking, consumed
 *   at the next pre-step boundary); concern/blocker → `agent.steer` (waking —
 *   an idle driver starts a turn, a running driver consumes at its next step
 *   boundary).
 * - **The immuneTurns cooldown (spec §6)**: after a concern/blocker is actually
 *   steered, the next `immuneTurns` stepped primary turns must complete before
 *   another interrupting note may steer; interrupting notes inside the window
 *   downgrade to inject. The fence arms only on a real steer delivery; the
 *   observer's `onSteppedTurnEnd` / `onRewrite` hooks (T3 wiring) drive the
 *   countdown and the KD-5 reset.
 *
 * Message shape (spec §6): a user-role message via `createUserMessage` whose
 * source is this plugin's own producer kind (`kind: 'advisor'`, pinned to the
 * `notice` form; src/kinds.ts) and whose content is self-describing
 * `[advisor:{severity}] {note}` — the only cue the primary model gets about
 * how to treat it ("weigh, don't blindly obey" spirit). The kind is claimed by
 * declaration-merging `MessageSourceMap` in dsh-llm, and the V3→V4 format edge
 * preserves direct source kinds, so this identity is cross-generation-safe —
 * the property the retired `plugin` arm used to be borrowed for.
 *
 * Delivery is synchronous and fire-and-forget; the runtime path (T4 F1) is
 * what contains a throwing `inject`/`steer` — this module lets agent-method
 * throws propagate to that containment seam.
 *
 * @module dsh-advisor/delivery
 */
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import type { AdviceNote, AdviceSeverity } from './advisor-runtime.js';
import type { ResolvedAdvisorConfig } from './config.js';
import type { AdvisorAdviceFace } from './gateway.js';
/** The channel one accepted note is delivered on (spec §6). */
export type DeliveryChannel = 'inject' | 'steer';
/** Minimal `Agent` surface the delivery router drives (spec §4, KD-4). */
export interface AdvisorDeliveryAgent {
    /** `Agent.id` — equals the session id by construction (KD-4). */
    readonly id: string;
    /** Non-waking: queue model-facing context for the next pre-step (spec §6). */
    inject(message: UserMessage): void;
    /** Waking: submit steering for the nearest step (spec §6). */
    steer(message: UserMessage): void;
}
/** Logger seam (cordis `ctx.logger('advisor')` satisfies it; console works too). */
export interface AdvisorDeliveryLogger {
    debug(message: string, ...args: unknown[]): void;
    warn(message: string, ...args: unknown[]): void;
}
/** Options for one {@link AdvisorDelivery}. */
export interface AdvisorDeliveryOptions {
    /** immuneTurns cooldown length (config, default 3, ≥ 0). */
    readonly immuneTurns: number;
    /**
     * KD-4 registry fallback (`ctx.agents.get(sessionId)`) — resolves agents
     * published before this plugin loaded, whose `agent/created` was never
     * observed. Absent → the map alone is authoritative.
     */
    readonly lookupAgent?: (sessionId: string) => AdvisorDeliveryAgent | undefined;
    readonly logger?: AdvisorDeliveryLogger;
}
/**
 * Build the advisor message for one note (spec §6): a user-role message whose
 * source carries this plugin's own producer kind and whose content is
 * self-describing `[advisor:{severity}] {note}`.
 *
 * Bounds (qc3 F-2 / qc2 S-1): the note itself is already capped at
 * `ADVISOR_NOTE_MAX_CHARS` by extraction; the collapsed-row summary is
 * additionally bounded via `boundContextSummary` (120 chars — the platform
 * `CONTEXT_SUMMARY_MAX_CHARS` convention), so the durable log and the
 * collapsed context row never carry an unbounded account.
 */
export declare function buildAdvisorMessage(note: AdviceNote): UserMessage;
/** One delivered advice note, retained for the web advice tip. */
export interface DeliveredAdvice {
    readonly severity: AdviceSeverity;
    readonly note: string;
    /**
     * Monotonic per-delivery identity. The web tip keys its local dismissal on
     * this, NOT on severity+text: a re-delivered identical note (same review
     * outcome on a later turn) must render again even when the client poll never
     * observed the inter-turn `null` window.
     */
    readonly deliveryId: number;
}
/**
 * Per-plugin delivery router: severity → channel, the KD-4 agent map, and the
 * immuneTurns cooldown. Cordis-free, so the routing logic is unit-testable.
 */
export declare class AdvisorDelivery {
    private immuneTurns;
    private readonly lookupAgent;
    private readonly logger;
    /** KD-4 per-session agent map, keyed by `agent.id` (=== session.id). */
    private readonly agents;
    /**
     * The last delivered note per session, so the web client can surface ONE
     * visible advice tip (the durable injected message stays context-only in
     * the chat). Cleared on the next human turn and on agent disposal.
     */
    private readonly lastNotes;
    /**
     * immuneTurns latch: remaining stepped primary turns before an interrupting
     * note may steer again (spec §6). A present entry > 0 means armed; the entry
     * is removed when the countdown exhausts.
     */
    private readonly cooldown;
    constructor(options: AdvisorDeliveryOptions);
    /** KD-4: register an agent on `agent/created` (keyed by `agent.id`). */
    registerAgent(agent: AdvisorDeliveryAgent): void;
    /** KD-4: drop an agent — and its cooldown with the session — on `agent/disposed`. */
    unregisterAgent(sessionId: string): void;
    /** The last note delivered for one session, or `undefined`. */
    getLastNote(sessionId: string): DeliveredAdvice | undefined;
    /**
     * Drop the retained note (the observer's `onUserTurnStart`): the tip is an
     * idle notification for the turn that just ended, not a permanent badge.
     */
    clearLastNote(sessionId: string): void;
    /**
     * Update the immuneTurns cooldown length (live config — settings onChange,
     * plan dsh-advisor-settings-n2 T1). The fence is re-armed with the new
     * length on the next real steer; the per-session cooldown countdown itself
     * is untouched, so the delivery semantics (spec §6) never change mid-window.
     */
    setImmuneTurns(value: number): void;
    /**
     * One completed stepped primary turn (observer `onSteppedTurnEnd`): decrement
     * the immuneTurns countdown. The latch is removed at zero, so the next
     * interrupting note steers again. Total — never throws.
     */
    onSteppedTurnEnd(sessionId: string): void;
    /**
     * KD-5 reset trigger: a compaction / surface rewrite clears the immuneTurns
     * latch — the session state is being rewritten, so the cooldown's turn-count
     * basis no longer applies. Total — never throws.
     */
    reset(sessionId: string): void;
    /**
     * Route one accepted advice note (spec §6, KD-4).
     *
     * Resolves the primary agent via the map, falling back to the registry; a
     * missing agent drops the note with a log (advisory only — never throw,
     * never stall). nit → inject; concern/blocker → steer, unless the
     * immuneTurns fence is armed, in which case they downgrade to inject.
     *
     * @returns the channel delivered on, or `undefined` when dropped (no agent).
     */
    route(sessionId: string, note: AdviceNote): DeliveryChannel | undefined;
}
/**
 * The elected owner's read-only advice face for the web tip (`/api/advisor/
 * advice`). Mirrors {@link advisorSuggestionFace}: the SESSION-SCOPED
 * effective config is re-read per request, and a disabled session answers
 * `{ advice: null }` so a stored note can never leak past a `/advisor off`.
 * The durable injected message is unchanged; this is a presentation-only
 * read of the same delivery event.
 */
export declare function advisorAdviceFace(resolve: (sessionId: string) => ResolvedAdvisorConfig, delivery: AdvisorDelivery): AdvisorAdviceFace;
