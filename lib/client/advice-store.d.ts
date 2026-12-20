/**
 * Delivered-advice tip controller (this change). One instance per session
 * scope binding: it fetches the LAST advice note the delivery router accepted
 * (`/api/advisor/advice`) so the composer dock can surface one visible tip —
 * the durable injected message itself stays context-only in the transcript.
 *
 * Wire contract (src/gateway.ts, `getAdvice`): `{ advice: { severity, note,
 * deliveryId } | null }` on success; plugin-domain tagged errors ride in
 * RETURNED data — `advisor/rejected` (empty/invalid sessionId) and
 * `advisor/unavailable` (no elected owner on the serving fiber) — never a
 * thrown coded failure.
 *
 * Polling mirrors the next-prompt controller: fetch on mount, on every
 * consumed refresh-signal epoch, and through an unconditional idle poll (a
 * note being shown does not stop it: the server clears at the turn boundary
 * and later delivers new ids, both of which only a refetch can observe). A
 * newer fetch fences an older settle (`requestSeq`).
 */
import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client';
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store';
/** The tip's idle-poll cadence (same plane as the suggestion tip). */
export declare const ADVICE_IDLE_POLL_MS = 30000;
/** Severity of one delivered advice note. */
export type AdviceSeverity = 'nit' | 'concern' | 'blocker';
/** One visible advice note. */
export interface AdvisorAdvice {
    readonly severity: AdviceSeverity;
    readonly note: string;
    /** Per-delivery identity; the tip keys its dismissal on this. */
    readonly deliveryId: number;
}
/** The advice tip's snapshot. */
export interface AdvisorAdviceState {
    /** idle → pending (fetch in flight) → ready; every failure latches unavailable. */
    status: 'idle' | 'pending' | 'ready' | 'unavailable';
    /** The last delivered note for this session; null = nothing to show. */
    advice: AdvisorAdvice | null;
}
/** Per-session advice controller (one per slot binding). */
export declare class AdvisorAdviceController {
    private readonly rpc;
    readonly sessionId: string;
    readonly store: SnapshotStore<AdvisorAdviceState>;
    private requestSeq;
    private lastSignal;
    constructor(sessionId: string, rpc: ClientConnectionRpc);
    /** Record the refresh-signal epoch and report whether it is NEW. */
    takeSignal(epoch: number): boolean;
    /** Fetch the stored advice; every failure renders nothing until the next poll. */
    fetch(): Promise<void>;
}
