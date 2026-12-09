/**
 * Test-run isolation for the delivery journal (`src/journal.ts`).
 *
 * The journal writes under `$DSH_HOME/advisor/journal/<session>.jsonl` by
 * default, and several suites boot the REAL wiring (`installAdvisor`) with fake
 * agents, so a delivered note reaches `AdvisorJournal.append` with the default
 * resolver. Without this setup the suite would write into the developer's own
 * `~/.dsh` — observed once as stray `A.jsonl` / `B.jsonl` files.
 *
 * Pointing `DSH_HOME` at a throwaway directory before any module reads it keeps
 * the production resolver untouched (no test-only branch in the plugin) and
 * makes the suite hermetic. The directory is removed when the worker exits.
 *
 * @module tests/support/journal-home
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

const home = mkdtempSync(join(tmpdir(), 'dsh-advisor-test-home-'))
process.env['DSH_HOME'] = home

afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})
