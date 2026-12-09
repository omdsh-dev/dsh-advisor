/**
 * Session-surface fold resolver (src/fold-surface.ts): the fold moved from
 * `@deepseek-ai/dsh-session` (0.2.2-rc) to `@deepseek-ai/dsh-session-store`
 * (0.2.3-alpha.4), so the plugin resolves it at load time instead of binding
 * to one package. These tests pin the observable contract: an ordered surface
 * replay, and a real source rather than a silent no-op.
 */

import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { foldSurfaceNodes, foldSurfaceSource } from '../src/fold-surface'

/** A surface-eligible user message event (append op), numbered contiguously. */
function userMessageEvent(value: string, seq: number): SessionEvent {
  return {
    type: 'user/message',
    seq,
    time: 1_000 + seq,
    data: {
      id: `user-${value}`,
      role: 'user',
      content: [{ type: 'text', text: value }],
      source: { kind: 'user' },
    },
    surfaceOp: 'append',
  } as unknown as SessionEvent
}

describe('fold-surface resolver', () => {
  it('resolves the fold from a dsh package that exports it', () => {
    // dev installs the 0.2.2-rc line, so the fallback source is in play here;
    // the store is preferred whenever the runtime provides it.
    expect(['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']).toContain(foldSurfaceSource())
  })

  it('returns the surface order of a session log', () => {
    const events = [userMessageEvent('first', 0), userMessageEvent('second', 1)]
    expect(foldSurfaceNodes(events)).toEqual([0, 1])
  })

  it('returns no nodes for an empty log', () => {
    expect(foldSurfaceNodes([])).toEqual([])
  })

  it('omits non-surface events from the order', () => {
    const events = [
      userMessageEvent('kept', 0),
      // An attempt/boundary record: no surface op, so the fold never appends it.
      { type: 'turn/start', seq: 1, time: 1_001, data: { turn: 1 } } as unknown as SessionEvent,
      userMessageEvent('also kept', 2),
    ]
    expect(foldSurfaceNodes(events)).toEqual([0, 2])
  })
})
