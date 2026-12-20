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
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { dshPath } from '@deepseek-ai/dsh-home-paths';
/** Session ids are opaque; base64url is path-safe and collision-free. */
function safeFileName(sessionId) {
    return Buffer.from(sessionId, 'utf8').toString('base64url');
}
/**
 * Default per-session journal path under the resolved dsh home.
 */
export function defaultAdvisorJournalPath(sessionId) {
    return dshPath('state', 'advisor', 'journal', `${safeFileName(sessionId)}.jsonl`);
}
/** Append-only per-session journal; every failure is contained. */
export class AdvisorJournal {
    resolvePath;
    logger;
    now;
    /** Session ids whose journal directory already exists (mkdir once). */
    prepared = new Set();
    /** Warn-once latch: a broken filesystem must not log on every note. */
    warned = false;
    constructor(options = {}) {
        this.resolvePath = options.path ?? defaultAdvisorJournalPath;
        this.logger = options.logger ?? console;
        this.now = options.now ?? Date.now;
    }
    /**
     * Append one record. Total: a throwing filesystem (read-only home, missing
     * permissions, full disk) is logged once and then silently skipped — advice
     * delivery is never acked on observability.
     * @param record - the delivered-note metadata (no note text by contract).
     */
    append(record) {
        const line = `${JSON.stringify({ time: new Date(this.now()).toISOString(), ...record })}\n`;
        try {
            const path = this.resolvePath(record.sessionId);
            if (!this.prepared.has(record.sessionId)) {
                mkdirSync(dirname(path), { recursive: true });
                this.prepared.add(record.sessionId);
            }
            appendFileSync(path, line, 'utf8');
        }
        catch (error) {
            if (this.warned)
                return;
            this.warned = true;
            this.logger.warn('advisor: delivery journal write failed — journaling disabled for this runtime', {
                error,
            });
        }
    }
}
//# sourceMappingURL=journal.js.map