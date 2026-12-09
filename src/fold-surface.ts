/**
 * Session-surface fold, resolved against whichever dsh package exports it.
 *
 * `@deepseek-ai/dsh-session` exposed `foldSurface` through the 0.2.2-rc line,
 * and dsh 0.2.3-alpha.4 moved it to `@deepseek-ai/dsh-session-store` without
 * leaving a re-export behind. A static import therefore breaks the whole
 * plugin row on the newer runtime ("does not provide an export named
 * 'foldSurface'"), and pinning the import to either package breaks the other
 * generation. The fold is one pure function over the session log, so the fix
 * is to resolve it at load time from the first package that actually provides
 * it: store first (newer runtime), then session (older one).
 *
 * The specifiers are held in variables on purpose: a literal specifier would
 * make TypeScript require the package to be installed at build time, and the
 * plugin intentionally declares only the packages it links against (`session`)
 * as a peer — the store package is present on the runtimes that moved the
 * function, absent on the ones that did not.
 *
 * Degradation is deliberate: a runtime that provides the fold in neither place
 * still loads the plugin, and only the post-reset replay path (the single
 * consumer, `SessionTranscriptObserver.rebuild`) reports the condition. The
 * incremental append path never folds and keeps working.
 *
 * @module dsh-advisor/fold-surface
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** The slice of `SurfaceFoldResult` this plugin consumes: surface node order. */
interface FoldResult {
  readonly nodes: readonly number[]
}

/** The synchronous fold signature both dsh packages expose. */
type FoldSurface = (events: readonly SessionEvent[], projections?: readonly unknown[]) => FoldResult

/** Package that exports `foldSurface` on dsh 0.2.3-alpha.x and later. */
const STORE_PACKAGE: string = '@deepseek-ai/dsh-session-store'
/** Package that exported `foldSurface` through the dsh 0.2.2-rc line. */
const SESSION_PACKAGE: string = '@deepseek-ai/dsh-session'

interface ResolvedFold {
  readonly fold: FoldSurface
  readonly source: string
}

/** Resolve the fold from the first package that provides it. */
async function resolveFold(): Promise<ResolvedFold | undefined> {
  for (const specifier of [STORE_PACKAGE, SESSION_PACKAGE]) {
    try {
      const loaded = (await import(specifier)) as { foldSurface?: FoldSurface }
      if (typeof loaded.foldSurface === 'function') {
        return { fold: loaded.foldSurface, source: specifier }
      }
    } catch {
      // Not installed on this runtime, or not readable: try the next source.
    }
  }
  return undefined
}

const resolved = await resolveFold()

/**
 * The package the fold was resolved from, or `undefined` when this runtime
 * provides it in neither place. Diagnostic only.
 */
export function foldSurfaceSource(): string | undefined {
  return resolved?.source
}

/**
 * Replay a session log through the canonical surface fold and return the
 * current model-visible surface order (detached event sequences).
 * @param events - session events in contiguous sequence order.
 * @returns the surface sequences in model-visible order.
 * @throws when this runtime exports no surface fold in either package.
 */
export function foldSurfaceNodes(events: readonly SessionEvent[]): readonly number[] {
  if (resolved === undefined) {
    throw new Error(
      `advisor: this dsh runtime exports no session-surface fold (looked in ${STORE_PACKAGE} and ${SESSION_PACKAGE}); `
        + 'the transcript replay after a compaction/reset cannot be rebuilt. Update dsh-advisor or dsh.',
    )
  }
  return resolved.fold(events).nodes
}
