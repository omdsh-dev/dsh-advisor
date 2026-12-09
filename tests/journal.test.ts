/**
 * Delivery journal contract (src/journal.ts): one append-only JSONL line per
 * delivered note, metadata only — no note text, no note digest — under the
 * dsh home directory, best-effort on a failing filesystem.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AdvisorJournal, defaultAdvisorJournalPath } from '../src/journal'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'advisor-journal-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
  vi.unstubAllEnvs()
})

const record = {
  sessionId: 'session-abc',
  severity: 'concern' as const,
  deliveryId: 7,
  channel: 'steer' as const,
  provider: 'openai',
  model: 'gpt-4o',
}

describe('AdvisorJournal', () => {
  it('appends one JSON line per delivery with the metadata and no note text', () => {
    const dir = tempDir()
    const journal = new AdvisorJournal({
      path: (sessionId) => join(dir, `${sessionId}.jsonl`),
      now: () => Date.parse('2026-11-20T06:19:45Z'),
    })

    journal.append(record)
    journal.append({ ...record, deliveryId: 8, severity: 'blocker' })

    const lines = readFileSync(join(dir, 'session-abc.jsonl'), 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    const first = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(first).toEqual({
      time: '2026-11-20T06:19:45.000Z',
      sessionId: 'session-abc',
      severity: 'concern',
      deliveryId: 7,
      channel: 'steer',
      provider: 'openai',
      model: 'gpt-4o',
    })
    // The privacy contract: the reviewed text is never persisted.
    expect(first).not.toHaveProperty('note')
    expect(JSON.parse(lines[1]!)).toMatchObject({ deliveryId: 8, severity: 'blocker' })
  })

  it('records per-note usage when the provider reported it', () => {
    const dir = tempDir()
    const journal = new AdvisorJournal({
      path: (sessionId) => join(dir, `${sessionId}.jsonl`),
      now: () => 0,
    })

    journal.append({
      ...record,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 5, totalTokens: 165 },
    })

    const line = JSON.parse(readFileSync(join(dir, 'session-abc.jsonl'), 'utf8')) as {
      usage: Record<string, number>
    }
    expect(line.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 40,
      cacheWriteTokens: 5,
      totalTokens: 165,
    })
  })

  it('creates the journal directory on first write', () => {
    const dir = tempDir()
    const journal = new AdvisorJournal({
      path: (sessionId) => join(dir, 'nested', 'deep', `${sessionId}.jsonl`),
    })

    journal.append(record)

    expect(readFileSync(join(dir, 'nested', 'deep', 'session-abc.jsonl'), 'utf8')).toContain('"deliveryId":7')
  })

  it('contains a filesystem failure: warns once, then silently drops later lines', () => {
    const warn = vi.fn()
    // A directory where the journal path expects a FILE: mkdir succeeds,
    // appendFileSync fails with EISDIR.
    const dir = tempDir()
    const journal = new AdvisorJournal({
      path: (sessionId) => join(dir, `${sessionId}.jsonl`),
      logger: { warn },
    })
    // Seat the collision by pre-creating a directory at the exact file path.
    mkdirSync(join(dir, 'session-abc.jsonl'))

    expect(() => journal.append(record)).not.toThrow()
    expect(() => journal.append(record)).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('defaultAdvisorJournalPath', () => {
  it('lives under the resolved dsh home state directory', () => {
    vi.stubEnv('DSH_HOME', '/custom/dsh')
    expect(defaultAdvisorJournalPath('session-abc')).toBe(
      join('/custom/dsh', 'state', 'advisor', 'journal', 'c2Vzc2lvbi1hYmM.jsonl'),
    )
  })

  it('expands a tilde DSH_HOME and ignores a blank one', () => {
    vi.stubEnv('DSH_HOME', '~/custom-dsh')
    expect(defaultAdvisorJournalPath('s')).toBe(
      join(homedir(), 'custom-dsh', 'state', 'advisor', 'journal', 'cw.jsonl'),
    )
    vi.stubEnv('DSH_HOME', '   ')
    expect(defaultAdvisorJournalPath('s')).toBe(
      join(homedir(), '.dsh', 'state', 'advisor', 'journal', 'cw.jsonl'),
    )
  })

  it('encodes session ids without path traversal or collisions', () => {
    const path = defaultAdvisorJournalPath('a/b\\c:d*e')
    expect(path.endsWith(join('state', 'advisor', 'journal', 'YS9iXGM6ZCpl.jsonl'))).toBe(true)
    expect(path).not.toContain('..')
    expect(defaultAdvisorJournalPath('a/b')).not.toBe(defaultAdvisorJournalPath('a_b'))
  })
})
