/**
 * Next-prompt suggestion controller (plan dsh-advisor-next-prompt-n12,
 * task 3). One instance per session scope binding: it polls/fetches the
 * single-line next-prompt suggestion the reviewer stored for the session's
 * next turn (`/api/advisor/suggestion`, T2) and exposes it through a
 * uSES-safe snapshot store the ghost overlay renders from.
 *
 * Wire contract (src/gateway.ts, T2): `{ suggestion: string | null }` on
 * success; plugin-domain tagged errors ride in RETURNED data —
 * `advisor/rejected` (empty/invalid sessionId) and `advisor/unavailable`
 * (no elected owner on the serving fiber) — never a thrown coded failure.
 * Every failure shape (tagged error, `ok:false` transport fold, malformed
 * payload, or a throw) settles `status: 'unavailable'` with
 * `suggestion: null`: the ghost renders nothing and the NEXT fetch point
 * (consumed refresh signal or scheduled idle poll) is the next attempt —
 * the controller never retries on its own.
 *
 * Ordering is fenced by a monotonic `requestSeq` (the same generation-fence
 * shape as `AdvisorSessionModelController`): a newer fetch supersedes an
 * unresolved older one, whose settle is discarded wholesale — a late
 * response can never overwrite a newer answer.
 */
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client';
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store';
/**
 * The idle-poll cadence: while the surface is idle (no suggestion, empty
 * draft, plain phase) the overlay refetches at this interval; any other
 * state clears the timer (the component owns the schedule).
 */
export declare const NEXT_PROMPT_IDLE_POLL_MS = 30000;
/** The ghost overlay's snapshot. */
export interface AdvisorSuggestionState {
    /** idle → pending (fetch in flight) → ready; every failure latches unavailable. */
    status: 'idle' | 'pending' | 'ready' | 'unavailable';
    /** The stored suggestion for this session; null = nothing to show. */
    suggestion: string | null;
}
/**
 * Per-session suggestion controller (one per session scope binding — the
 * slot renderer memoizes the inject face, so the instance lives and dies
 * with the binding and every fetch carries its own sessionId).
 */
export declare class AdvisorSuggestionController {
    private readonly rpc;
    readonly sessionId: string;
    /** The snapshot the ghost overlay renders from (uSES-safe store). */
    readonly store: SnapshotStore<AdvisorSuggestionState>;
    /** Fence token: a newer fetch makes every older settle stale. */
    private requestSeq;
    /** Last consumed refresh-signal epoch (reconnect / focus bumps). */
    private lastSignal;
    constructor(sessionId: string, rpc: ClientConnectionRpc);
    /**
     * Record the refresh-signal epoch and report whether it is NEW. Idempotent
     * per epoch, so a re-render never double-fetches (the same plane the
     * session header action consumes).
     */
    takeSignal(epoch: number): boolean;
    /**
     * Fetch the stored suggestion (`/api/advisor/suggestion`). A stale settle
     * (a newer fetch superseded this one) is discarded wholesale. Success →
     * `ready` + the suggestion (an empty/absent string normalizes to null —
     * nothing to show); every failure shape (tagged `advisor/rejected` /
     * `advisor/unavailable`, `ok:false`, malformed payload, or a throw) →
     * `unavailable` + suggestion null. Never throws.
     */
    fetch(): Promise<void>;
    /**
     * Clear the suggestion after the ghost filled the draft (the optimistic
     * side of the fill): the ghost disappears the moment the draft fills, and
     * the next converging fetch is harmless (the host still owns the stored
     * suggestion until the session's next turn consumes it).
     */
    consume(): void;
}
