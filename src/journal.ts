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
 * Storage location follows dsh's own home resolution — an explicit
 * `$DSH_HOME`, else `~/.dsh` — under `advisor/journal/<session>.jsonl`.
 * Appends are best-effort: a failing filesystem must never stall or crash the
 * advisor drain, so the first failure warns once and later ones are dropped.
 *
 * @module dsh-advisor/journal
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AdviceSeverity } from './advisor-runtime.js'
import type { DeliveryChannel } from './delivery.js'

/** Token counts of the note-producing call (absent when unreported). */
export interface AdvisorJournalUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  /** Provider-reported total; omitted when the provider sent none. */
  readonly totalTokens?: number
}

/** One journal line. Deliberately carries NO note text — see the module docs. */
export interface AdvisorJournalRecord {
  /** ISO-8601 timestamp of the delivery. */
  readonly time: string
  /** Owning conversation id. */
  readonly sessionId: string
  readonly severity: AdviceSeverity
  /** `AdvisorDelivery` id of the injected message (transcript correlation). */
  readonly deliveryId: number
  readonly channel: DeliveryChannel
  readonly provider: string
  readonly model: string
  /** Usage of the call that produced this note; omitted when unreported. */
  readonly usage?: AdvisorJournalUsage
}

/** Warn-once logger surface (structurally satisfied by a Cordis logger). */
export interface AdvisorJournalLogger {
  warn(message: string, detail?: unknown): void
}

/** Options for an {@link AdvisorJournal}. */
export interface AdvisorJournalOptions {
  /**
   * Per-session journal file path. Defaults to
   * {@link defaultAdvisorJournalPath}. Injected by tests; production never
   * overrides it (no config key — the location is infrastructure, not a knob).
   */
  readonly path?: (sessionId: string) => string
  /** Warn-once sink for filesystem failures. Defaults to `console`. */
  readonly logger?: AdvisorJournalLogger
  /** Clock, injected for deterministic timestamps in tests. */
  readonly now?: () => number
}

/** Session ids are opaque; keep only path-safe characters in the file name. */
function safeFileName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/gu, '_')
}

/**
 * Default per-session journal path: `$DSH_HOME/advisor/journal/<session>.jsonl`,
 * falling back to `~/.dsh` exactly as dsh's own home resolution does.
 */
export function defaultAdvisorJournalPath(sessionId: string): string {
  const home = process.env['DSH_HOME'] || join(homedir(), '.dsh')
  return join(home, 'advisor', 'journal', `${safeFileName(sessionId)}.jsonl`)
}

/** Append-only per-session journal; every failure is contained. */
export class AdvisorJournal {
  private readonly resolvePath: (sessionId: string) => string
  private readonly logger: AdvisorJournalLogger
  private readonly now: () => number
  /** Session ids whose journal directory already exists (mkdir once). */
  private readonly prepared = new Set<string>()
  /** Warn-once latch: a broken filesystem must not log on every note. */
  private warned = false

  constructor(options: AdvisorJournalOptions = {}) {
    this.resolvePath = options.path ?? defaultAdvisorJournalPath
    this.logger = options.logger ?? console
    this.now = options.now ?? Date.now
  }

  /**
   * Append one record. Total: a throwing filesystem (read-only home, missing
   * permissions, full disk) is logged once and then silently skipped — advice
   * delivery is never acked on observability.
   * @param record - the delivered-note metadata (no note text by contract).
   */
  append(record: Omit<AdvisorJournalRecord, 'time'>): void {
    const line = `${JSON.stringify({ time: new Date(this.now()).toISOString(), ...record })}\n`
    try {
      const path = this.resolvePath(record.sessionId)
      if (!this.prepared.has(record.sessionId)) {
        mkdirSync(dirname(path), { recursive: true })
        this.prepared.add(record.sessionId)
      }
      appendFileSync(path, line, 'utf8')
    } catch (error) {
      if (this.warned) return
      this.warned = true
      this.logger.warn('advisor: delivery journal write failed — journaling disabled for this runtime', {
        error,
      })
    }
  }
}
