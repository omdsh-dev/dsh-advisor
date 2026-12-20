/**
 * Delivery journal: one append-only JSONL line per DELIVERED advice note, so
 * advice volume and token cost are observable without re-reading a session
 * transcript (`/advisor status` is live-only; this survives the process).
 *
 * Privacy contract (deliberate, after review):
 * - the note TEXT is never written. The reviewed delta may quote command
 *   output or file content, so a journal that copied the note would become a
 *   second, unredacted copy of whatever the transcript happened to contain;
 * - the delivery id (`AdvisorDelivery`'s monotonic id, the same value the web
 *   advice face exposes) is the correlation key: the note itself is already in
 *   the session transcript, and its id finds it there;
 * - no hashes of the note either: a plain digest of guessable text is a
 *   confirmation oracle, not a privacy measure.
 *
 * Storage follows dsh's shared home resolver under
 * `$DSH_HOME/state/advisor/journal/<base64url-session>.jsonl` (default
 * `~/.dsh/state/advisor/journal`).
 * Appends are best-effort: a failing filesystem must never stall or crash the
 * advisor drain, so the first failure warns once and later ones are dropped.
 *
 * @module dsh-advisor/journal
 */
import type { AdviceSeverity } from './advisor-runtime.js';
import type { DeliveryChannel } from './delivery.js';
/** Token counts of the note-producing call (absent when unreported). */
export interface AdvisorJournalUsage {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    /** Provider-reported total; omitted when the provider sent none. */
    readonly totalTokens?: number;
}
/** One journal line. Deliberately carries NO note text — see the module docs. */
export interface AdvisorJournalRecord {
    /** ISO-8601 timestamp of the delivery. */
    readonly time: string;
    /** Owning conversation id. */
    readonly sessionId: string;
    readonly severity: AdviceSeverity;
    /** `AdvisorDelivery` id of the injected message (transcript correlation). */
    readonly deliveryId: number;
    readonly channel: DeliveryChannel;
    readonly provider: string;
    readonly model: string;
    /** Usage of the call that produced this note; omitted when unreported. */
    readonly usage?: AdvisorJournalUsage;
}
/** Warn-once logger surface (structurally satisfied by a Cordis logger). */
export interface AdvisorJournalLogger {
    warn(message: string, detail?: unknown): void;
}
/** Options for an {@link AdvisorJournal}. */
export interface AdvisorJournalOptions {
    /**
     * Per-session journal file path. Defaults to
     * {@link defaultAdvisorJournalPath}. Injected by tests; production never
     * overrides it (no config key — the location is infrastructure, not a knob).
     */
    readonly path?: (sessionId: string) => string;
    /** Warn-once sink for filesystem failures. Defaults to `console`. */
    readonly logger?: AdvisorJournalLogger;
    /** Clock, injected for deterministic timestamps in tests. */
    readonly now?: () => number;
}
/**
 * Default per-session journal path under the resolved dsh home.
 */
export declare function defaultAdvisorJournalPath(sessionId: string): string;
/** Append-only per-session journal; every failure is contained. */
export declare class AdvisorJournal {
    private readonly resolvePath;
    private readonly logger;
    private readonly now;
    /** Session ids whose journal directory already exists (mkdir once). */
    private readonly prepared;
    /** Warn-once latch: a broken filesystem must not log on every note. */
    private warned;
    constructor(options?: AdvisorJournalOptions);
    /**
     * Append one record. Total: a throwing filesystem (read-only home, missing
     * permissions, full disk) is logged once and then silently skipped — advice
     * delivery is never acked on observability.
     * @param record - the delivered-note metadata (no note text by contract).
     */
    append(record: Omit<AdvisorJournalRecord, 'time'>): void;
}
