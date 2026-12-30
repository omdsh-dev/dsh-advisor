/**
 * T7 — slash commands (`/advisor` on/off/status/toggle), spec §2 S5.
 *
 * Contract under test:
 * - `parseAdvisorCommand(rawInput)` — the parse of the exact text following
 *   `/advisor` (the dsh `parseCommand` split yields `rawInput` including the
 *   separator whitespace): '' → toggle, 'on' → on, 'off' → off, 'status' →
 *   status, anything else → usage.
 * - `AdvisorSessionOverrides` — the session-scoped, ephemeral override
 *   mechanism (`override ?? config.enabled`) the runtime gate consults;
 *   toggle/on/off are session-scoped and never touch the persisted config.
 * - `registerAdvisorCommands` — the registration function (one `/advisor`
 *   definition whose handler drives the controller). The conditional
 *   `ctx.inject(['commands'], ...)` activation lives in index.ts and is
 *   exercised here at the registration-function level, per the brief.
 * - Handler semantics: toggle flips the override; on/off flip the runtime
 *   gate; an unknown subcommand returns the usage text; the status text
 *   carries the model + runtime state, and the S4 disabled-with-reason when
 *   the explicit gate blocks model calls.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CommandId } from '@deepseek-ai/dsh-commands'
import type { CommandDefinition, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index'
import type { AdvisorConfig } from '../src/config'
import {
  AdvisorSessionOverrides,
  MODEL_USAGE,
  USAGE,
  advisorConfigText,
  advisorModelText,
  advisorStatusText,
  modelResetText,
  modelSetText,
  parseAdvisorCommand,
  parseAdvisorModelCommand,
  parseModelSetArgs,
  registerAdvisorCommands,
  summarizeSystemPrompt,
} from '../src/commands'
import type {
  AdvisorCommandController,
  AdvisorCommandRegistry,
  AdvisorComposedConfig,
  AdvisorModelRoute,
  AdvisorResetModelOutcome,
  AdvisorSessionStatus,
  AdvisorSetModelOutcome,
} from '../src/commands'

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

/** Minimal fake `Agent` — the handler only reads `agent.session.id`/`seq`. */
function fakeAgent(sessionId = 'session-1'): Agent {
  return { session: { id: sessionId, seq: 0 } } as unknown as Agent
}

/** Invoke one handler with the exact dsh `CommandInvocation` shape. */
function invoke(handler: CommandDefinition['handler'], rawInput: string, sessionId = 'session-1'): CommandResult {
  const invocation: CommandInvocation = {
    commandId: CommandId('cmd-test-1'),
    agent: fakeAgent(sessionId),
    rawInput,
    // Durable image blocks accompanying the invocation (empty here).
    attachments: [],
    signal: new AbortController().signal,
  }
  const result = handler(invocation)
  if (result instanceof Promise) throw new Error('test: handler must be synchronous')
  return result
}

/** Baseline status with the required fields filled in. */
function baseStatus(overrides: Partial<AdvisorSessionStatus> = {}): AdvisorSessionStatus {
  return { enabled: false, runtimeStatus: 'disabled', pendingCount: 0, emptyReplies: 0, unparsedReplies: 0, ...overrides }
}

/** Baseline composed config with the required fields filled in. */
function baseConfig(overrides: Partial<AdvisorComposedConfig> = {}): AdvisorComposedConfig {
  return {
    enabled: false,
    modelMode: 'custom',
    immuneTurns: 3,
    maxDeltaMessages: 60,
    nextPromptMaxChars: 120,
    noteMaxChars: 768,
    defaultEnabled: true,
    systemPromptSet: false,
    systemPromptSummary: '',
    tuiSettingsAvailable: false,
    ...overrides,
  }
}

/**
 * Stateful fake controller — records setEnabled calls and mirrors state.
 * The model methods return canned outcomes set per-test (`nextSetOutcome` /
 * `nextResetOutcome`) and record the calls they received.
 */
class FakeController implements AdvisorCommandController {
  status: AdvisorSessionStatus
  config: AdvisorComposedConfig
  route: AdvisorModelRoute
  nextSetOutcome: AdvisorSetModelOutcome
  nextResetOutcome: AdvisorResetModelOutcome
  readonly setCalls: Array<{ sessionId: string; enabled: boolean; sessionLength?: number }> = []
  readonly setModelCalls: Array<{ sessionId: string; provider: string; model: string; reasoningEffort?: string; sessionIdArg: string; signal?: AbortSignal }> = []
  readonly resetModelCalls: Array<{ sessionId: string; sessionLength?: number }> = []
  readonly setAuxiliaryModelCalls: Array<{ sessionId: string; sessionLength?: number }> = []
  nextAuxiliaryKind: 'committed' | 'unchanged' = 'committed'

  constructor(status: AdvisorSessionStatus, config?: AdvisorComposedConfig) {
    this.status = status
    this.config = config ?? baseConfig()
    this.route = { source: 'global' }
    this.nextSetOutcome = { kind: 'failed', reason: 'fake: no outcome configured' }
    this.nextResetOutcome = { kind: 'noop' }
  }

  getStatus(_sessionId: string): AdvisorSessionStatus {
    return this.status
  }

  getConfig(): AdvisorComposedConfig {
    return this.config
  }

  getModelRoute(_sessionId: string): AdvisorModelRoute {
    return this.route
  }

  setEnabled(sessionId: string, enabled: boolean, sessionLength?: number): void {
    this.setCalls.push({ sessionId, enabled, sessionLength })
    this.status = { ...this.status, enabled }
  }

  setModel(
    sessionId: string,
    provider: string,
    model: string,
    reasoningEffort: string | undefined,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<AdvisorSetModelOutcome> {
    this.setModelCalls.push({ sessionId, provider, model, reasoningEffort, sessionIdArg: agent.session.id, signal })
    return Promise.resolve(this.nextSetOutcome)
  }

  resetModel(sessionId: string, sessionLength?: number): AdvisorResetModelOutcome {
    this.resetModelCalls.push({ sessionId, sessionLength })
    return this.nextResetOutcome
  }

  setAuxiliaryModel(sessionId: string, sessionLength?: number) {
    this.setAuxiliaryModelCalls.push({ sessionId, sessionLength })
    this.status = { ...this.status, modelMode: 'auxiliary' }
    if (this.nextAuxiliaryKind === 'unchanged') return { kind: 'unchanged' as const, status: this.status }
    return { kind: 'committed' as const, status: this.status }
  }
}

/**
 * Fake controller that models the real S4 gate re-derivation: flipping the
 * override on for a config that lacks provider/model keeps the session
 * gate-blocked (enabled: false + disabledReason) in the POST-flip status —
 * the exact qc2 W-2 / qc3 I-2 trigger, where the pre-flip status has no
 * reason yet (the gate only fires when enabled).
 */
class GateTripController extends FakeController {
  constructor() {
    super(baseStatus({ enabled: false }))
  }

  override setEnabled(sessionId: string, enabled: boolean, sessionLength?: number): void {
    this.setCalls.push({ sessionId, enabled, sessionLength })
    this.status = enabled
      ? baseStatus({
        enabled: false,
        disabledReason: 'provider and model are missing — configure both to enable the advisor',
      })
      : baseStatus({ enabled: false })
  }
}

/** Fake command registry — captures registered definitions. */
class FakeRegistry implements AdvisorCommandRegistry {
  readonly definitions: CommandDefinition[] = []

  register(definition: CommandDefinition): () => void {
    this.definitions.push(definition)
    return () => {}
  }
}

/** Register the advisor commands against a fake registry and return the handler. */
function registerAndGetHandler(controller: AdvisorCommandController): CommandDefinition['handler'] {
  const registry = new FakeRegistry()
  registerAdvisorCommands(registry, controller)
  expect(registry.definitions).toHaveLength(1)
  return registry.definitions[0]!.handler
}

// ---------------------------------------------------------------------------
// parseAdvisorCommand
// ---------------------------------------------------------------------------

describe('parseAdvisorCommand (parse of the text after /advisor)', () => {
  it('no argument → toggle', () => {
    expect(parseAdvisorCommand('')).toEqual({ kind: 'toggle' })
    // rawInput includes the separator whitespace; a bare "/advisor" yields ''
    // and "/advisor " yields ' '.
    expect(parseAdvisorCommand(' ')).toEqual({ kind: 'toggle' })
    expect(parseAdvisorCommand('   ')).toEqual({ kind: 'toggle' })
  })

  it('"on" / "off" / "status" / "config", tolerating separator whitespace', () => {
    expect(parseAdvisorCommand(' on')).toEqual({ kind: 'on' })
    expect(parseAdvisorCommand('on')).toEqual({ kind: 'on' })
    expect(parseAdvisorCommand('off ')).toEqual({ kind: 'off' })
    expect(parseAdvisorCommand(' status')).toEqual({ kind: 'status' })
    expect(parseAdvisorCommand('config')).toEqual({ kind: 'config' })
    expect(parseAdvisorCommand(' config')).toEqual({ kind: 'config' })
    expect(parseAdvisorCommand('config ')).toEqual({ kind: 'config' })
  })

  it('anything else → usage (exact match, like dsh command names)', () => {
    expect(parseAdvisorCommand('banana')).toEqual({ kind: 'usage' })
    expect(parseAdvisorCommand('on extra')).toEqual({ kind: 'usage' })
    expect(parseAdvisorCommand('status please')).toEqual({ kind: 'usage' })
    expect(parseAdvisorCommand('STATUS')).toEqual({ kind: 'usage' })
    expect(parseAdvisorCommand('config extra')).toEqual({ kind: 'usage' })
    expect(parseAdvisorCommand('CONFIG')).toEqual({ kind: 'usage' })
  })
})

// ---------------------------------------------------------------------------
// AdvisorSessionOverrides — the override mechanism
// ---------------------------------------------------------------------------

describe('AdvisorSessionOverrides (raw per-session enable override)', () => {
  it('returns undefined when no override is set (the config default applies — defaultEnabled, issue #124)', () => {
    expect(new AdvisorSessionOverrides().enableOverride('s1')).toBeUndefined()
  })

  it('an override is exposed raw for that session only', () => {
    const overrides = new AdvisorSessionOverrides()
    overrides.set('s1', false)
    expect(overrides.enableOverride('s1')).toBe(false)
    expect(overrides.enableOverride('s2')).toBeUndefined() // other sessions keep inheriting the default
    overrides.set('s2', true)
    expect(overrides.enableOverride('s2')).toBe(true) // explicit on is distinguishable from no override
  })

  it('clear removes the override, falling back to undefined (inherit the config default)', () => {
    const overrides = new AdvisorSessionOverrides()
    overrides.set('s1', false)
    expect(overrides.enableOverride('s1')).toBe(false)
    overrides.clear('s1')
    expect(overrides.enableOverride('s1')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// registerAdvisorCommands — registration function contract
// ---------------------------------------------------------------------------

describe('registerAdvisorCommands (registration function, brief: test directly)', () => {
  it('registers one /advisor definition whose handler returns a CommandResult', () => {
    const registry = new FakeRegistry()
    registerAdvisorCommands(registry, new FakeController(baseStatus()))
    expect(registry.definitions).toHaveLength(1)
    const definition = registry.definitions[0]!
    expect(definition.name).toBe('advisor')
    expect(definition.description.length).toBeGreaterThan(0)
    expect(definition.input?.hint.length).toBeGreaterThan(0)
    expect(typeof definition.handler).toBe('function')
    expect(invoke(definition.handler, 'status').kind).toBe('success')
  })

  it('returns the registry disposer (unregister)', () => {
    const registry = new FakeRegistry()
    let disposed = false
    registry.register = () => () => { disposed = true }
    const disposer = registerAdvisorCommands(registry, new FakeController(baseStatus()))
    disposer()
    expect(disposed).toBe(true)
  })

  it('registry input.hint lists config and model (the TUI / row hint)', () => {
    const registry = new FakeRegistry()
    registerAdvisorCommands(registry, new FakeController(baseStatus()))
    const hint = registry.definitions[0]!.input?.hint
    expect(hint).toBe('[on|off|status|config|model]')
    expect(hint).toContain('config')
    expect(hint).toContain('model')
  })
})

// ---------------------------------------------------------------------------
// USAGE — the unknown-subcommand fallback lists config
// ---------------------------------------------------------------------------

describe('USAGE (unknown-subcommand fallback)', () => {
  it('header and subcommand list include config and the model surface', () => {
    expect(USAGE).toContain('Usage: /advisor [on|off|status|config|model]')
    expect(USAGE).toContain('  /advisor config   show the composed advisor config (global defaults readback)')
    expect(USAGE).toContain('/advisor model set <provider>/<model>[:<effort>]')
    expect(USAGE).toContain('/advisor model reset')
  })
})

// ---------------------------------------------------------------------------
// Handler semantics — toggle / on / off
// ---------------------------------------------------------------------------

describe('/advisor handler — toggle / on / off flip the runtime gate', () => {
  it('toggle flips the override (off → on)', () => {
    const controller = new FakeController(baseStatus({ enabled: false }))
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, '')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Advisor on')
    // enabling passes the current transcript length for the KD-5 seed
    expect(controller.setCalls.at(-1)).toEqual({ sessionId: 'session-1', enabled: true, sessionLength: 0 })
    expect(controller.status.enabled).toBe(true)
  })

  it('toggle flips the override (on → off)', () => {
    const controller = new FakeController(baseStatus({ enabled: true }))
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, '')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Advisor off')
    expect(controller.setCalls.at(-1)).toEqual({ sessionId: 'session-1', enabled: false })
    expect(controller.status.enabled).toBe(false)
  })

  it('on / off flip the runtime gate through the controller', () => {
    const controller = new FakeController(baseStatus({ enabled: false }))
    const handler = registerAndGetHandler(controller)
    invoke(handler, ' on')
    expect(controller.setCalls.at(-1)?.enabled).toBe(true)
    invoke(handler, ' off')
    expect(controller.setCalls.at(-1)?.enabled).toBe(false)
  })

  it('toggle/on pass the current transcript length for the KD-5 seed', () => {
    const controller = new FakeController(baseStatus({ enabled: false }))
    const handler = registerAndGetHandler(controller)
    invoke(handler, ' on')
    expect(controller.setCalls.at(-1)?.sessionLength).toBe(0) // fake agent has 0 events
  })

  it('on is idempotent when already on; off when already off — but both record the explicit choice', () => {
    // GitHub issue #124 review: the reply still says "already on/off", but the
    // controller is called either way so the session's explicit choice lands
    // as an override (`override ?? defaultEnabled` makes "effectively on" and
    // "explicitly chosen on" different states).
    const controller = new FakeController(baseStatus({ enabled: true }))
    const handler = registerAndGetHandler(controller)
    const onResult = invoke(handler, ' on')
    expect(onResult.text).toContain('already on')

    const offController = new FakeController(baseStatus({ enabled: false }))
    const offHandler = registerAndGetHandler(offController)
    const offResult = invoke(offHandler, ' off')
    expect(offResult.text).toContain('already off')
  })

  it('on with a config lacking provider/model reports the S4 gate reason', () => {
    const controller = new FakeController(baseStatus({
      enabled: false,
      disabledReason: 'provider and model are missing — configure both to enable the advisor',
    }))
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, ' on')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('no model call can start')
    expect(result.text).toContain('configure both to enable the advisor')
  })

  it('on reply carries the S4 gate caveat when the override flip itself trips the gate (qc2 W-2 / qc3 I-2)', () => {
    // Config off + no provider/model: the pre-flip status has NO reason (the
    // gate only fires when enabled) — the reply must be derived from the
    // POST-flip status, which re-derives the disabled-with-reason.
    const controller = new GateTripController()
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, ' on')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('no model call can start')
    expect(result.text).toContain('configure both to enable the advisor')
    expect(controller.setCalls).toHaveLength(1)
  })

  it('toggle-to-on reply carries the S4 gate caveat when the flip trips the gate', () => {
    const controller = new GateTripController()
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, '')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('no model call can start')
    expect(controller.setCalls).toHaveLength(1)
  })

  it('on reaches setEnabled (recovery) when the runtime is halted or quota-paused (qc1/qc2/qc3 W-1/I-4)', () => {
    // "already on" would be a dead end for these states — the 'on' handler
    // must route them into setEnabled so the controller can resume/rebuild.
    const halted = new FakeController(baseStatus({ enabled: true, runtimeStatus: 'halted' }))
    const haltedHandler = registerAndGetHandler(halted)
    const haltedResult = invoke(haltedHandler, ' on')
    expect(haltedResult.text).not.toContain('already on')
    expect(halted.setCalls.at(-1)).toEqual({ sessionId: 'session-1', enabled: true, sessionLength: 0 })

    const quota = new FakeController(baseStatus({ enabled: true, runtimeStatus: 'quota_exhausted' }))
    const quotaHandler = registerAndGetHandler(quota)
    const quotaResult = invoke(quotaHandler, ' on')
    expect(quotaResult.text).not.toContain('already on')
    expect(quota.setCalls.at(-1)).toEqual({ sessionId: 'session-1', enabled: true, sessionLength: 0 })
  })
})

// ---------------------------------------------------------------------------
// Status surface
// ---------------------------------------------------------------------------

describe('advisorStatusText (the /advisor status surface, spec §6)', () => {
  it('reports state + model + runtime status + pending count + last activity', () => {
    const text = advisorStatusText({
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o',
      runtimeStatus: 'running',
      pendingCount: 2,
      lastActivityAt: new Date('2026-08-10T11:20:00Z').getTime(),
      emptyReplies: 0,
      unparsedReplies: 0,
    })
    expect(text).toContain('enabled')
    expect(text).toContain('openai/gpt-4o')
    expect(text).toContain('running')
    expect(text).toContain('2 pending')
    expect(text).toContain('2026-08-10T11:20:00.000Z')
  })

  it('shows disabled-with-reason when the S4 gate blocks model calls', () => {
    const text = advisorStatusText({
      enabled: true,
      disabledReason: 'provider and model are missing — configure both to enable the advisor',
      runtimeStatus: 'disabled',
      pendingCount: 0,
      emptyReplies: 0,
      unparsedReplies: 0,
    })
    expect(text).toContain('disabled')
    expect(text).toContain('configure both to enable the advisor')
  })

  it('renders "never" before the first accepted note', () => {
    const text = advisorStatusText({
      enabled: false,
      runtimeStatus: 'disabled',
      pendingCount: 0,
      emptyReplies: 0,
      unparsedReplies: 0,
    })
    expect(text).toContain('disabled')
    expect(text).toContain('never')
    // KD-I3 zero-drop shape: nothing dropped → no Dropped line at all.
    expect(text).not.toContain('Dropped')
  })

  it('status subcommand returns the status text with model + state', () => {
    const controller = new FakeController(baseStatus({
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o',
      runtimeStatus: 'running',
      pendingCount: 1,
    }))
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, 'status')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('gpt-4o')
    expect(result.text).toContain('running')
    expect(result.text).toContain('1 pending')
  })

  it('zero-drop status stays byte-identical to the pre-#102 surface (no Dropped line, KD-I3)', () => {
    const text = advisorStatusText(baseStatus({
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o',
      modelSource: 'global',
      runtimeStatus: 'running',
      pendingCount: 2,
      lastActivityAt: new Date('2026-08-10T11:20:00Z').getTime(),
    }))
    expect(text).toBe([
      'Advisor: enabled',
      'Model: openai/gpt-4o (global default)',
      'Runtime: running (2 pending)',
      'Last activity: 2026-08-10T11:20:00.000Z',
    ].join('\n'))
  })

  it('renders ONE Dropped line with counts, ISO timestamps, and both repair hints (KD-I3, issue #102)', () => {
    const text = advisorStatusText(baseStatus({
      enabled: true,
      runtimeStatus: 'running',
      emptyReplies: 3,
      lastEmptyReplyAt: new Date('2026-08-10T11:20:00Z').getTime(),
      unparsedReplies: 1,
      lastUnparsedReplyAt: new Date('2026-08-11T09:00:00Z').getTime(),
    }))
    const dropped = text.split('\n').filter((line) => line.startsWith('Dropped:'))
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toBe(
      'Dropped: 3 empty (last 2026-08-10T11:20:00.000Z) — the model returned a completed response with no content'
      + '; 1 unparsed (last 2026-08-11T09:00:00.000Z) — consider enabling the proseFallback setting',
    )
  })

  it('empty-only drop: the empty-content hint, no unparsed fragment', () => {
    const text = advisorStatusText(baseStatus({
      enabled: true,
      runtimeStatus: 'running',
      emptyReplies: 2,
      lastEmptyReplyAt: new Date('2026-08-10T11:20:00Z').getTime(),
    }))
    expect(text).toContain('Dropped: 2 empty (last 2026-08-10T11:20:00.000Z) — the model returned a completed response with no content')
    expect(text).not.toContain('unparsed')
    expect(text).not.toContain('proseFallback')
  })

  it('unparsed-only drop: the proseFallback hint, no empty fragment', () => {
    const text = advisorStatusText(baseStatus({
      enabled: true,
      runtimeStatus: 'running',
      unparsedReplies: 4,
      lastUnparsedReplyAt: new Date('2026-08-11T09:00:00Z').getTime(),
    }))
    expect(text).toContain('Dropped: 4 unparsed (last 2026-08-11T09:00:00.000Z) — consider enabling the proseFallback setting')
    expect(text).not.toContain('empty')
    expect(text).not.toContain('maxTokens')
  })

  it('omits the timestamp segment when a non-zero class has no recorded timestamp', () => {
    const text = advisorStatusText(baseStatus({
      enabled: true,
      runtimeStatus: 'running',
      emptyReplies: 2,
    }))
    expect(text).toContain('Dropped: 2 empty — the model returned a completed response with no content')
    expect(text).not.toContain('(last ')
  })
})

// ---------------------------------------------------------------------------
// Config surface (plan dsh-advisor-tui-client-n8 T2 — `/advisor config`)
// ---------------------------------------------------------------------------

describe('advisorConfigText (the /advisor config surface, composed session-less readback)', () => {
  it('renders every field of an enabled config with a custom prompt', () => {
    const text = advisorConfigText(baseConfig({
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o',
      immuneTurns: 3,
      maxDeltaMessages: 60,
      systemPromptSet: true,
      systemPromptSummary: 'You are a terse reviewer.',
    }))
    expect(text).toContain('Advisor config: enabled')
    expect(text).toContain('Model: openai/gpt-4o')
    expect(text).toContain('immuneTurns: 3')
    expect(text).toContain('maxDeltaMessages: 60')
    expect(text).toContain('systemPrompt: "You are a terse reviewer."')
    expect(text).toContain('Edit: ~/.dsh/profiles/<profile>/cordis.patch.yml (advisor plugin row)')
  })

  it('renders maxDeltaMessages 0 as unbounded', () => {
    const text = advisorConfigText(baseConfig({ enabled: true, maxDeltaMessages: 0 }))
    expect(text).toContain('maxDeltaMessages: unbounded')
    expect(text).not.toContain('maxDeltaMessages: 0')
  })

  it('renders the issue-#102 keys when the composed config carries them (S-1 key readback)', () => {
    const text = advisorConfigText(baseConfig({
      enabled: true,
      proseFallback: true,
    }))
    expect(text).toContain('proseFallback: on')
    const off = advisorConfigText(baseConfig({ enabled: true, proseFallback: false }))
    expect(off).toContain('proseFallback: off')
    // 2026-10-18 ruling: the model-side budget is gone — the renderer never
    // prints a maxTokens line, even for a composed read that would have
    // carried one before the removal.
    expect(text).not.toContain('maxTokens')
    expect(off).not.toContain('maxTokens')
  })

  it('renders the defaultEnabled switch always, between proseFallback and reasoningEffort (GitHub issue #124)', () => {
    const on = advisorConfigText(baseConfig({ enabled: true, defaultEnabled: true }))
    expect(on).toContain('defaultEnabled: on')
    const off = advisorConfigText(baseConfig({
      enabled: true,
      proseFallback: true,
      defaultEnabled: false,
      reasoningEffort: 'high',
    }))
    expect(off).toContain('defaultEnabled: off')
    // The new key follows proseFallback and precedes the optional
    // reasoningEffort line (the renderer's stable field order).
    expect(off.indexOf('defaultEnabled: off')).toBeGreaterThan(off.indexOf('proseFallback: on'))
    expect(off.indexOf('defaultEnabled: off')).toBeLessThan(off.indexOf('reasoningEffort: high'))
  })

  it('omits the issue-#102 lines when the composed config does not carry them (absent is never rendered as a value)', () => {
    // A fallback-shaped composed read (e.g. an invalid-config fallback
    // literal) omits the optional keys — inventing a default marker there
    // would misreport a store whose real values differ (the same lie class
    // the gateway wire fix qc1 W-1 removes). Absent = no line.
    const text = advisorConfigText(baseConfig({ enabled: true }))
    expect(text).not.toContain('maxTokens:')
    expect(text).not.toContain('proseFallback:')
  })

  it('renders the reasoningEffort line when the composed config carries it', () => {
    const text = advisorConfigText(baseConfig({ enabled: true, reasoningEffort: 'high' }))
    expect(text).toContain('reasoningEffort: high')
  })

  it('omits the reasoningEffort line when the composed config does not carry it (absent = automatic)', () => {
    // An absent/empty value means AUTOMATIC (the smallest effort the model
    // declares) — the renderer never invents an 'auto' value for it (same
    // presence rule as proseFallback).
    const text = advisorConfigText(baseConfig({ enabled: true }))
    expect(text).not.toContain('reasoningEffort')
  })

  it('renders <default> when the system prompt is unset', () => {
    const text = advisorConfigText(baseConfig({ enabled: true }))
    expect(text).toContain('systemPrompt: <default>')
    expect(text).not.toContain('systemPrompt: "')
  })

  it('renders a non-default marker when the prompt is SET but its first line is empty (qc2 F-3)', () => {
    // systemPrompt '\nsecond line' is set (schema allows any string) yet its
    // summary is '' — the marker must follow systemPromptSet, NOT the empty
    // summary, or a custom prompt would be misreported as the default.
    const text = advisorConfigText(baseConfig({ enabled: true, systemPromptSet: true, systemPromptSummary: '' }))
    expect(text).toContain('systemPrompt: "(empty first line)"')
    expect(text).not.toContain('systemPrompt: <default>')
  })

  it('renders disabled-with-reason when the gate blocks, without a Model line', () => {
    const text = advisorConfigText(baseConfig({
      disabledReason: 'provider and model are missing — configure both to enable the advisor',
    }))
    expect(text).toContain('Advisor config: disabled')
    expect(text).toContain('Reason: provider and model are missing — configure both to enable the advisor')
    expect(text).not.toContain('Model:')
    expect(text).toContain('systemPrompt: <default>')
  })

  it('omits the Model line unless BOTH provider and model are present', () => {
    const onlyProvider = advisorConfigText(baseConfig({ enabled: true, provider: 'openai' }))
    expect(onlyProvider).not.toContain('Model:')
    const onlyModel = advisorConfigText(baseConfig({ enabled: true, model: 'gpt-4o' }))
    expect(onlyModel).not.toContain('Model:')
  })

  it('omits the Reason line when there is no gate reason', () => {
    const text = advisorConfigText(baseConfig({ enabled: true }))
    expect(text).not.toContain('Reason:')
  })

  it('always ends with the edit hint (both edit paths)', () => {
    const text = advisorConfigText(baseConfig())
    expect(text).toContain('Edit: ~/.dsh/profiles/<profile>/cordis.patch.yml (advisor plugin row)')
  })

  it('keeps the edit-hint line when the TUI settings seam is unavailable (tuiSettingsAvailable: false)', () => {
    // Profile patch layer only — the 0.1.7-rc.1 settings.yaml section is gone
    // (imported into the profile and renamed .imported).
    const text = advisorConfigText(baseConfig({ tuiSettingsAvailable: false }))
    expect(text).toContain('Edit: ~/.dsh/profiles/<profile>/cordis.patch.yml (advisor plugin row)')
    expect(text).not.toContain('TUI /settings')
  })

  it('lists the TUI /settings screen first when the seam is available (tuiSettingsAvailable: true)', () => {
    const text = advisorConfigText(baseConfig({ tuiSettingsAvailable: true }))
    expect(text).toContain('Edit: TUI /settings screen (Advisor section, dsh-tui ≥ v0.8.0) or ~/.dsh/profiles/<profile>/cordis.patch.yml (advisor plugin row)')
  })

  it('all other render lines are unchanged across both hint branches', () => {
    // The Edit hint is the ONLY line that differs between the branches — every
    // other render line (switch, Model pair, immuneTurns, maxDeltaMessages
    // incl. 0 → unbounded, systemPrompt default/summary, Reason) is identical.
    const full = {
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o',
      immuneTurns: 3,
      maxDeltaMessages: 60,
      systemPromptSet: true,
      systemPromptSummary: 'You are a terse reviewer.',
    }
    const withoutTui = advisorConfigText(baseConfig(full))
    const withTui = advisorConfigText(baseConfig({ ...full, tuiSettingsAvailable: true }))
    const dropHint = (text: string): string =>
      text.split('\n').filter((line) => !line.startsWith('Edit:')).join('\n')
    expect(dropHint(withTui)).toBe(dropHint(withoutTui))
    const nonHint = dropHint(withoutTui)
    expect(nonHint).toContain('Advisor config: enabled')
    expect(nonHint).toContain('Model: openai/gpt-4o')
    expect(nonHint).toContain('immuneTurns: 3')
    expect(nonHint).toContain('maxDeltaMessages: 60')
    expect(nonHint).toContain('systemPrompt: "You are a terse reviewer."')
  })
})

describe('summarizeSystemPrompt (first line, ≤ 80 chars, never a full dump)', () => {
  it('empty prompt → empty summary', () => {
    expect(summarizeSystemPrompt('')).toBe('')
  })

  it('takes only the first line of a multi-line prompt', () => {
    expect(summarizeSystemPrompt('first line\nsecond line\nthird')).toBe('first line')
  })

  it('strips a trailing CR from a CRLF first line (qc2 F-3)', () => {
    expect(summarizeSystemPrompt('first line\r\nsecond line')).toBe('first line')
    // The CR is a line-ending artifact, not content — an 80-char CRLF first
    // line stays under the ellipsis threshold after stripping.
    expect(summarizeSystemPrompt(`${'x'.repeat(80)}\r\nsecond`)).toBe('x'.repeat(80))
  })

  it('keeps a short first line unchanged', () => {
    expect(summarizeSystemPrompt('You are a terse reviewer.')).toBe('You are a terse reviewer.')
    // Exactly 80 chars — no ellipsis.
    expect(summarizeSystemPrompt('x'.repeat(80))).toBe('x'.repeat(80))
  })

  it('truncates a first line longer than 80 chars to 80 chars with an ellipsis', () => {
    const long = 'x'.repeat(100)
    const summary = summarizeSystemPrompt(long)
    expect(summary).toBe(`${'x'.repeat(79)}…`)
    expect(summary.length).toBe(80)
  })
})

describe('/advisor config subcommand (handler dispatch)', () => {
  it('routes config to getConfig and returns the rendered text without touching setEnabled', () => {
    const controller = new FakeController(
      baseStatus({ enabled: true, provider: 'openai', model: 'gpt-4o' }),
      baseConfig({ enabled: true, provider: 'openai', model: 'gpt-4o', systemPromptSet: true, systemPromptSummary: 'Be brief.' }),
    )
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, 'config')
    expect(result.kind).toBe('success')
    if (result.kind === 'success') {
      expect(result.text).toBe(advisorConfigText(controller.getConfig()))
      expect(result.text).toContain('Advisor config: enabled')
      expect(result.text).toContain('Be brief.')
    }
    expect(controller.setCalls).toHaveLength(0)
  })

  it('config render is session-less: a per-session override (status) never leaks into it', () => {
    // The session override is OFF (status disabled) while the composed config
    // is ON — the readback must report the composed value, not the session
    // state (config-vs-status separation; web-card /api/advisor/get parity).
    const controller = new FakeController(
      baseStatus({ enabled: false }),
      baseConfig({ enabled: true, provider: 'openai', model: 'gpt-4o' }),
    )
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, 'config')
    expect(result.kind).toBe('success')
    if (result.kind === 'success') {
      expect(result.text).toContain('Advisor config: enabled')
      expect(result.text).toContain('Model: openai/gpt-4o')
      expect(result.text).not.toContain('Advisor config: disabled')
      expect(result.text).not.toContain('Runtime:')
    }
    expect(controller.setCalls).toHaveLength(0)
  })

  it('config stays read-only in BOTH hint branches — never calls setEnabled (no settings write)', () => {
    // The readback is session-less and read-only: the handler only renders
    // `controller.getConfig()`, and the controller interface exposes no write
    // method — the config path can never touch the persisted settings.
    for (const tuiSettingsAvailable of [false, true]) {
      const controller = new FakeController(
        baseStatus({ enabled: true }),
        baseConfig({ enabled: true, provider: 'openai', model: 'gpt-4o', tuiSettingsAvailable }),
      )
      const handler = registerAndGetHandler(controller)
      const result = invoke(handler, 'config')
      expect(result.kind).toBe('success')
      expect(controller.setCalls).toHaveLength(0)
      if (result.kind === 'success') {
        if (tuiSettingsAvailable) expect(result.text).toContain('TUI /settings')
        else expect(result.text).not.toContain('TUI /settings')
      }
    }
  })

  it('config with an unknown subcommand still renders USAGE', () => {
    const controller = new FakeController(baseStatus())
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, 'config extra')
    expect(result.kind).toBe('success')
    if (result.kind === 'success') expect(result.text).toBe(USAGE)
    expect(controller.setCalls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Unknown subcommand
// ---------------------------------------------------------------------------

describe('/advisor unknown subcommand', () => {
  it('returns the usage text without touching the controller', () => {
    const controller = new FakeController(baseStatus())
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, 'banana')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Usage: /advisor')
    expect(result.text).toBe(USAGE)
    expect(controller.setCalls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// apply wiring — /advisor config hint reflects the live tuiSettingsSections seam
// (plan dsh-advisor-tui-settings-n9 T2, AC-2)
// ---------------------------------------------------------------------------

describe('apply wiring — /advisor config tuiSettingsAvailable reflects the tuiSettingsSections seam', () => {
  // The single-reviewer claim is process-global; reset between cases
  // (production keeps first-claim-wins; integration.test.ts does the same).
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)['__dshAdvisorReviewer__']
  })
  // N-3 (QC fix wave): a future same-file `apply()` test must never inherit a
  // held claim — this describe is the LAST to touch the global, so reset it
  // after every case too (mirrors the beforeEach reset).
  afterEach(() => {
    delete (globalThis as Record<string, unknown>)['__dshAdvisorReviewer__']
  })

  /** Full plugin-row config shape for the apply wiring test. */
  function entryConfig(): AdvisorConfig {
    return { provider: 'openai', model: 'gpt-4o', systemPrompt: '', immuneTurns: 3, maxDeltaMessages: 60 }
  }

  /** Minimal apply()-shaped ctx that ACTIVATES the `commands` inject child
   * against a fake registry (capturing the real /advisor handler wired by
   * `apply`) and answers live `ctx.get('tuiSettingsSections')` probes with
   * the seam presence flag. Other inject children are only recorded (no
   * services), and the remaining surfaces `apply` touches are no-ops. */
  function makeConfigApplyCtx(injectKeys: string[], registry: AdvisorCommandRegistry, seamMounted: boolean): Context {
    return {
      inject: (names: readonly string[], child?: (tctx: never) => unknown) => {
        injectKeys.push(...names)
        if (names.includes('commands') && child !== undefined) child({ commands: registry } as never)
      },
      get: (name: string) =>
        name === 'tuiSettingsSections' && seamMounted ? { register: () => () => {} } : undefined,
      logger: () => ({ debug: () => {}, warn: () => {}, info: () => {}, error: () => {} }),
      reflect: { provide: () => {} },
      effect: () => {},
      on: () => {},
      agents: { get: () => undefined },
    } as unknown as Context
  }

  it('renders the n8 edit hint when the seam is NOT mounted (tuiSettingsAvailable: false)', () => {
    const registry = new FakeRegistry()
    const ctx = makeConfigApplyCtx([], registry, false)
    apply(ctx, entryConfig())
    const result = invoke(registry.definitions[0]!.handler, 'config')
    expect(result.kind).toBe('success')
    if (result.kind === 'success') {
      expect(result.text).toContain('Edit: ~/.dsh/profiles/<profile>/cordis.patch.yml (advisor plugin row)')
      expect(result.text).not.toContain('TUI /settings')
    }
  })

  it('renders the TUI /settings hint when the seam IS mounted (tuiSettingsAvailable: true)', () => {
    const registry = new FakeRegistry()
    const ctx = makeConfigApplyCtx([], registry, true)
    apply(ctx, entryConfig())
    const result = invoke(registry.definitions[0]!.handler, 'config')
    expect(result.kind).toBe('success')
    if (result.kind === 'success') {
      expect(result.text).toContain('Edit: TUI /settings screen (Advisor section, dsh-tui ≥ v0.8.0) or ~/.dsh/profiles/<profile>/cordis.patch.yml (advisor plugin row)')
    }
  })

  it('renders the persisted reasoningEffort through the real apply wiring (getConfig reads the resolved config)', () => {
    // The reasoningEffort key rides the SAME resolved-config read the web card serves:
    // a persisted `reasoningEffort` must reach the `/advisor config` readback
    // without a second state store.
    const registry = new FakeRegistry()
    const ctx = makeConfigApplyCtx([], registry, false)
    apply(ctx, { ...entryConfig(), reasoningEffort: 'high' })
    const result = invoke(registry.definitions[0]!.handler, 'config')
    expect(result.kind).toBe('success')
    if (result.kind === 'success') expect(result.text).toContain('reasoningEffort: high')
  })
})

// ---------------------------------------------------------------------------
// Model surface (spec §5.3) — parse
// ---------------------------------------------------------------------------

describe('parseAdvisorCommand — model forms (spec §5.3)', () => {
  it('bare "model" → model show; "model ..." → model with sub-parse', () => {
    expect(parseAdvisorCommand(' model')).toEqual({ kind: 'model', sub: { kind: 'show' } })
    expect(parseAdvisorCommand('model reset')).toEqual({ kind: 'model', sub: { kind: 'reset' } })
    expect(parseAdvisorCommand('model set p m')).toEqual({ kind: 'model', sub: { kind: 'set', args: 'p m' } })
  })

  it('unknown model subcommand → model usage (not top-level usage)', () => {
    expect(parseAdvisorCommand('model banana')).toEqual({ kind: 'model', sub: { kind: 'usage' } })
  })

  it('parseAdvisorModelCommand: exact forms after trimming', () => {
    expect(parseAdvisorModelCommand('')).toEqual({ kind: 'show' })
    expect(parseAdvisorModelCommand('  ')).toEqual({ kind: 'show' })
    expect(parseAdvisorModelCommand('reset')).toEqual({ kind: 'reset' })
    expect(parseAdvisorModelCommand(' reset ')).toEqual({ kind: 'reset' })
    expect(parseAdvisorModelCommand('set p m')).toEqual({ kind: 'set', args: 'p m' })
    expect(parseAdvisorModelCommand('set')).toEqual({ kind: 'set', args: '' })
    expect(parseAdvisorModelCommand('banana')).toEqual({ kind: 'usage' })
  })
})

describe('parseModelSetArgs (one-token grammar, spec §5.3 / GitHub issue #142)', () => {
  it('the FIRST / splits provider from model, so model ids may contain /', () => {
    expect(parseModelSetArgs('openrouter/meta-llama/llama-3-70b')).toEqual({
      ok: true,
      provider: 'openrouter',
      model: 'meta-llama/llama-3-70b',
    })
    expect(parseModelSetArgs('DeepSeek-Official/deepseek-V4-Flash')).toEqual({
      ok: true,
      provider: 'DeepSeek-Official',
      model: 'deepseek-V4-Flash',
    })
  })

  it('the LAST : after the / splits model from effort, so model ids may contain :', () => {
    expect(parseModelSetArgs('p/m:high')).toEqual({ ok: true, provider: 'p', model: 'm', reasoningEffort: 'high' })
    expect(parseModelSetArgs('p/model:variant:high')).toEqual({
      ok: true,
      provider: 'p',
      model: 'model:variant',
      reasoningEffort: 'high',
    })
  })

  it('a pair without an effort is valid (absent = inherit the global value)', () => {
    const parsed = parseModelSetArgs('  p/m  ')
    expect(parsed).toEqual({ ok: true, provider: 'p', model: 'm' })
    expect('reasoningEffort' in parsed).toBe(false)
  })

  it('an empty effort after the last : is a usage rejection, never a silent inherit', () => {
    expect(parseModelSetArgs('p/m:')).toMatchObject({ ok: false, reason: expect.stringContaining('effort') })
  })

  it('missing provider / model / separator rejected', () => {
    expect(parseModelSetArgs('')).toMatchObject({ ok: false, reason: expect.stringContaining('/advisor model set') })
    expect(parseModelSetArgs('   ')).toMatchObject({ ok: false })
    expect(parseModelSetArgs('no-slash')).toMatchObject({ ok: false, reason: expect.stringContaining('<provider>/<model>') })
    expect(parseModelSetArgs('/m')).toMatchObject({ ok: false, reason: expect.stringContaining('provider') })
    expect(parseModelSetArgs('p/')).toMatchObject({ ok: false, reason: expect.stringContaining('model') })
  })

  it('the plain pair-shape rejections carry no colon-ambiguity hint', () => {
    // The remedy belongs to the controller's undeclared-effort rejection, never
    // to a malformed-pair message (QC2 F-001).
    for (const raw of ['', 'p', '/m', 'p/', 'p/m:']) {
      const parsed = parseModelSetArgs(raw)
      // Pin the shape FIRST: without this, a successful parse would make the
      // negation below pass vacuously.
      expect(parsed.ok).toBe(false)
      if (parsed.ok) continue
      expect(parsed.reason).not.toContain('model id containing')
    }
  })

  it('the retired two-argument form is rejected with a usage message naming the new form', () => {
    const parsed = parseModelSetArgs('p m')
    expect(parsed).toMatchObject({ ok: false })
    expect(parsed.ok ? '' : parsed.reason).toContain('/advisor model set <provider>/<model>[:<effort>]')
    expect(parsed.ok ? '' : parsed.reason).toContain('retired')
    // A second whitespace-separated token is the same retired form, not a third field.
    expect(parseModelSetArgs('p/m high')).toMatchObject({ ok: false })
  })
})

// ---------------------------------------------------------------------------
// AdvisorSessionOverrides — model pair + generation fence
// ---------------------------------------------------------------------------

describe('AdvisorSessionOverrides — model pair API (spec §5.3)', () => {
  it('absence inherits; setModel commits an atomic pair; clearModel deletes', () => {
    const overrides = new AdvisorSessionOverrides()
    expect(overrides.model('s1')).toBeUndefined()
    overrides.setModel('s1', { provider: 'p', model: 'm' })
    expect(overrides.model('s1')).toEqual({ provider: 'p', model: 'm' })
    expect(overrides.model('s2')).toBeUndefined() // per-session isolation
    expect(overrides.clearModel('s1')).toBe(true)
    expect(overrides.clearModel('s1')).toBe(false) // reset noop on an empty entry
    expect(overrides.model('s1')).toBeUndefined()
  })

  it('the pair carries an optional effort; clearing the pair clears the effort with it (AC5)', () => {
    const overrides = new AdvisorSessionOverrides()
    overrides.setModel('s1', { provider: 'p', model: 'm', reasoningEffort: 'high' })
    expect(overrides.model('s1')).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'high' })
    overrides.clearModel('s1')
    expect(overrides.model('s1')).toBeUndefined()
  })

  it('generations fence model work: begin bumps, clear resets to 0', () => {
    const overrides = new AdvisorSessionOverrides()
    expect(overrides.modelGeneration('s1')).toBe(0)
    const g1 = overrides.beginModelGeneration('s1')
    expect(g1).toBe(1)
    expect(overrides.modelGeneration('s1')).toBe(1)
    expect(overrides.beginModelGeneration('s1')).toBe(2) // a newer command supersedes
    overrides.clear('s1')
    expect(overrides.modelGeneration('s1')).toBe(0) // captured 1..2 can never match again
  })

  it('generations are per-session', () => {
    const overrides = new AdvisorSessionOverrides()
    expect(overrides.beginModelGeneration('s1')).toBe(1)
    expect(overrides.beginModelGeneration('s2')).toBe(1)
    expect(overrides.modelGeneration('s1')).toBe(1)
  })

  it('clear wipes enable + pair + generation together (dispose)', () => {
    const overrides = new AdvisorSessionOverrides()
    overrides.set('s1', false)
    overrides.setModel('s1', { provider: 'p', model: 'm' })
    overrides.beginModelGeneration('s1')
    overrides.clear('s1')
    // The enable override is wiped with the rest: the session inherits the
    // config default again (no override).
    expect(overrides.enableOverride('s1')).toBeUndefined()
    expect(overrides.model('s1')).toBeUndefined()
    expect(overrides.modelGeneration('s1')).toBe(0)
  })

  it('disposeAll wipes every session (owner teardown invalidates all fences)', () => {
    const overrides = new AdvisorSessionOverrides()
    overrides.set('s1', false)
    overrides.setModel('s1', { provider: 'p', model: 'm' })
    overrides.beginModelGeneration('s1')
    overrides.beginModelGeneration('s2')
    overrides.disposeAll()
    expect(overrides.enableOverride('s1')).toBeUndefined()
    expect(overrides.model('s1')).toBeUndefined()
    expect(overrides.modelGeneration('s1')).toBe(0)
    expect(overrides.modelGeneration('s2')).toBe(0)
  })

  it('overrideSessionIds enumerates sessions holding enable and/or pair state', () => {
    const overrides = new AdvisorSessionOverrides()
    overrides.set('a', false)
    overrides.setModel('b', { provider: 'p', model: 'm' })
    expect([...overrides.overrideSessionIds()].sort()).toEqual(['a', 'b'])
    overrides.clearModel('b')
    expect([...overrides.overrideSessionIds()]).toEqual(['a'])
  })
})

// ---------------------------------------------------------------------------
// Model surface — renderers
// ---------------------------------------------------------------------------

describe('advisorStatusText modelSource label (spec §5.3)', () => {
  it('labels a session-pinned route and a global default distinctly', () => {
    const session = advisorStatusText(baseStatus({
      provider: 'p1', model: 'm1', modelSource: 'session', enabled: true, runtimeStatus: 'running',
    }))
    expect(session).toContain('Model: p1/m1 (session override)')
    const global = advisorStatusText(baseStatus({
      provider: 'p2', model: 'm2', modelSource: 'global', enabled: true, runtimeStatus: 'running',
    }))
    expect(global).toContain('Model: p2/m2 (global default)')
  })

  it('omits the label when no pair is shown (gate-blocked / malformed global)', () => {
    const text = advisorStatusText(baseStatus({ enabled: true, runtimeStatus: 'disabled' }))
    expect(text).not.toContain('session override')
    expect(text).not.toContain('global default')
  })

  it('names the official auxiliary model and reports pending effort before its first route resolves', () => {
    const pending = advisorStatusText(baseStatus({
      enabled: true,
      modelMode: 'auxiliary',
      modelSource: 'global',
      runtimeStatus: 'running',
      reasoningEffort: { source: 'pending' },
    }))
    expect(pending).toContain('Model: official auxiliary model (global default)')
    expect(pending).toContain('Effort: pending — resolved on the first review call')

    const resolved = advisorStatusText(baseStatus({
      enabled: true,
      modelMode: 'auxiliary',
      modelSource: 'global',
      provider: 'p',
      model: 'm',
      runtimeStatus: 'running',
      reasoningEffort: { source: 'auxiliary', effective: 'low' },
    }))
    expect(resolved).toContain('Model: official auxiliary model (global default) — resolved p/m')
    expect(resolved).toContain('Effort: low (official auxiliary model)')
  })
})

describe('advisorStatusText Effort line (AC1/AC2, GitHub issue #142)', () => {
  const withEffort = (reasoningEffort: AdvisorSessionStatus['reasoningEffort']): string =>
    advisorStatusText(baseStatus({
      enabled: true,
      provider: 'p',
      model: 'm',
      modelSource: 'session',
      runtimeStatus: 'running',
      reasoningEffort,
    }))

  it('omits the line entirely when the session has no live runtime (AC2)', () => {
    const text = advisorStatusText(baseStatus({
      enabled: true, provider: 'p', model: 'm', modelSource: 'global', runtimeStatus: 'disabled',
    }))
    expect(text).not.toContain('Effort:')
  })

  it('pending: a live runtime that has not resolved yet (AC2)', () => {
    expect(withEffort({ source: 'pending' })).toContain('Effort: pending — resolved on the first review call')
  })

  it('configured: the configured id is what the model declares (AC1)', () => {
    expect(withEffort({ source: 'configured', effective: 'medium', configured: 'medium' }))
      .toContain('Effort: medium (configured)')
  })

  it('configured: names the origin — global default vs session override', () => {
    expect(withEffort({ source: 'configured', effective: 'medium', configured: 'medium', origin: 'global' }))
      .toContain('Effort: medium (global default)')
    expect(withEffort({ source: 'configured', effective: 'medium', configured: 'medium', origin: 'session' }))
      .toContain('Effort: medium (session override)')
  })

  it('configured: falls back to the neutral label when the origin is unknown', () => {
    const text = withEffort({ source: 'configured', effective: 'medium', configured: 'medium' })
    // Assert the Effort line itself — the Model line of a pinned fixture
    // legitimately says "session override".
    expect(text.split('\n').find((line) => line.startsWith('Effort:')))
      .toBe('Effort: medium (configured)')
  })

  it('auto: the smallest declared effort (AC1)', () => {
    expect(withEffort({ source: 'auto', effective: 'low' }))
      .toContain('Effort: low (auto — smallest declared by p/m)')
  })

  it('fallback: the configured id is undeclared — names both ids and the model (AC1)', () => {
    expect(withEffort({ source: 'fallback-undeclared', effective: 'low', configured: 'medium' }))
      .toContain('Effort: low (fallback — "medium" is not declared by p/m)')
  })

  it('none: nothing is sent and the reason is the model, not an invented value (AC1)', () => {
    expect(withEffort({ source: 'none', configured: 'medium' }))
      .toContain('Effort: not sent — p/m declares no reasoning efforts')
    expect(withEffort({ source: 'none' }))
      .toContain('Effort: not sent — p/m declares no reasoning efforts')
  })

  it('renders exactly ONE Effort line', () => {
    const text = withEffort({ source: 'fallback-undeclared', effective: 'low', configured: 'medium' })
    expect(text.split('\n').filter((line) => line.startsWith('Effort:'))).toHaveLength(1)
  })
})

describe('advisorModelText / modelSetText / modelResetText (the /advisor model replies)', () => {
  it('show: effective pair + source + the live-session lifetime', () => {
    const session = advisorModelText({ provider: 'p', model: 'm', source: 'session' })
    expect(session).toContain('Model: p/m')
    expect(session).toContain('Source: session override')
    expect(session).toContain('reset')
    expect(session).toContain('never persisted')
    const global = advisorModelText({ provider: 'g', model: 'gm', source: 'global' })
    expect(global).toContain('Source: global default')
    expect(global).toContain('/advisor model set <provider>/<model>[:<effort>]')
  })

  it('show: a pinned effort is named; an inheriting session prints no Effort line', () => {
    const pinned = advisorModelText({ provider: 'p', model: 'm', source: 'session', reasoningEffort: 'high' })
    expect(pinned).toContain('Effort: high (session pin')
    const inheriting = advisorModelText({ provider: 'p', model: 'm', source: 'session' })
    expect(inheriting).not.toContain('Effort:')
  })

  it('show: missing pair names both remediation paths without inventing a route', () => {
    const text = advisorModelText({ source: 'global' })
    expect(text).toContain('Model: none')
    expect(text).toContain('/advisor model set <provider>/<model>[:<effort>]')
    expect(text).toContain('never persisted')
  })

  it('set outcomes: committed / unchanged / rejected / failed / cancelled / superseded / gone', () => {
    const status = baseStatus({ enabled: true, provider: 'p', model: 'm', modelSource: 'session', runtimeStatus: 'running' })
    expect(modelSetText({ kind: 'committed', status })).toContain('Session model pinned: p/m')
    // A pinned effort is named in the commit reply (AC3).
    expect(modelSetText({ kind: 'committed', status, reasoningEffort: 'high' }))
      .toContain('Session model pinned: p/m:high')
    expect(modelSetText({ kind: 'unchanged', status })).toContain('same effective route, runtime untouched')
    expect(modelSetText({ kind: 'rejected', reason: 'too many arguments' })).toContain('Not set: too many arguments')
    expect(modelSetText({ kind: 'failed', reason: 'boom' })).toContain('previous selection untouched')
    expect(modelSetText({ kind: 'cancelled' })).toContain('cancelled')
    expect(modelSetText({ kind: 'superseded' })).toContain('superseded')
    expect(modelSetText({ kind: 'gone' })).toContain('no longer live')
  })

  it('reset outcomes: noop vs reset with the post-reset status', () => {
    expect(modelResetText({ kind: 'noop' })).toContain('already inherits the global defaults')
    const reset = modelResetText({
      kind: 'reset',
      status: baseStatus({
        enabled: true,
        disabledReason: 'provider and model are missing — configure both to enable the advisor',
        runtimeStatus: 'disabled',
      }),
    })
    expect(reset).toContain('pin removed')
    // Reset to a missing global pair succeeds but reports gate-blocked/no-call.
    expect(reset).toContain('configure both to enable the advisor')
  })
})

// ---------------------------------------------------------------------------
// Model surface — handler dispatch
// ---------------------------------------------------------------------------

describe('/advisor model handler dispatch (spec §5.3)', () => {
  it('show renders the controller route for the invoking session', () => {
    const controller = new FakeController(baseStatus())
    controller.route = { provider: 'p', model: 'm', source: 'session' }
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, ' model')
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Model: p/m')
    expect(result.text).toContain('Source: session override')
  })

  it('unknown model subcommand → MODEL_USAGE (still a success result)', () => {
    const controller = new FakeController(baseStatus())
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, ' model banana')
    expect(result.kind).toBe('success')
    expect(result.text).toBe(MODEL_USAGE)
  })

  it('reset reaches resetModel with the invoking session id + seed length', () => {
    const controller = new FakeController(baseStatus())
    controller.nextResetOutcome = { kind: 'noop' }
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, ' model reset')
    expect(result.text).toContain('already inherits')
    expect(controller.resetModelCalls).toEqual([{ sessionId: 'session-1', sessionLength: 0 }])
  })

  it('set with invalid args rejects WITHOUT reaching the controller (no validation started)', () => {
    const controller = new FakeController(baseStatus())
    const handler = registerAndGetHandler(controller)
    const result = invoke(handler, ' model set only-one-arg')
    expect(result.text).toContain('Not set:')
    expect(controller.setModelCalls).toHaveLength(0)
  })

  it('set awaits the controller (async validation) and passes the invoking agent + signal', async () => {
    const controller = new FakeController(baseStatus())
    controller.nextSetOutcome = {
      kind: 'committed',
      status: baseStatus({ enabled: true, provider: 'p', model: 'm', modelSource: 'session', runtimeStatus: 'running' }),
    }
    const handler = registerAndGetHandler(controller)
    const invocation: CommandInvocation = {
      commandId: CommandId('cmd-test-1'),
      agent: fakeAgent('session-1'),
      rawInput: ' model set p/m',
      attachments: [],
      signal: new AbortController().signal,
    }
    const result = await handler(invocation)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('Session model pinned: p/m')
    expect(controller.setModelCalls).toHaveLength(1)
    expect(controller.setModelCalls[0]).toMatchObject({ sessionId: 'session-1', provider: 'p', model: 'm', sessionIdArg: 'session-1' })
    // No effort token = inherit: the controller receives an ABSENT effort.
    expect(controller.setModelCalls[0]!.reasoningEffort).toBeUndefined()
    expect(controller.setModelCalls[0]!.signal).toBeInstanceOf(AbortSignal)
  })

  it('set parses the effort token and passes it to the controller', async () => {
    const controller = new FakeController(baseStatus())
    controller.nextSetOutcome = {
      kind: 'committed',
      status: baseStatus({ enabled: true, provider: 'p', model: 'm', modelSource: 'session', runtimeStatus: 'running' }),
      reasoningEffort: 'high',
    }
    const handler = registerAndGetHandler(controller)
    const result = await handler({
      commandId: CommandId('cmd-test-1'),
      agent: fakeAgent('session-1'),
      rawInput: ' model set p/m:high',
      attachments: [],
      signal: new AbortController().signal,
    } as CommandInvocation)
    expect(result.text).toContain('Session model pinned: p/m:high')
    expect(controller.setModelCalls[0]).toMatchObject({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  })

  it('set surfaces a failed validation honestly (previous selection untouched)', async () => {
    const controller = new FakeController(baseStatus())
    controller.nextSetOutcome = { kind: 'failed', reason: 'model validation timed out after 60000ms' }
    const handler = registerAndGetHandler(controller)
    const invocation: CommandInvocation = {
      commandId: CommandId('cmd-test-1'),
      agent: fakeAgent('session-1'),
      rawInput: ' model set p/m',
      attachments: [],
      signal: new AbortController().signal,
    }
    const result = await handler(invocation)
    expect(result.text).toContain('validation failed, previous selection untouched')
    expect(result.text).toContain('timed out')
  })
})

// ---------------------------------------------------------------------------
// Token accounting on the status surface
// ---------------------------------------------------------------------------

describe('advisorStatusText token accounting', () => {
  const base = {
    enabled: true,
    provider: 'openai',
    model: 'gpt-4o',
    runtimeStatus: 'running' as const,
    pendingCount: 0,
    lastActivityAt: undefined,
    emptyReplies: 0,
    unparsedReplies: 0,
  }

  it('renders ONE Tokens line after the first completed call', () => {
    const text = advisorStatusText({
      ...base,
      usage: {
        calls: 2,
        inputTokens: 150,
        outputTokens: 30,
        cacheReadTokens: 30,
        cacheWriteTokens: 4,
        totalTokens: 214,
        totalReported: 2,
        callsWithoutUsage: 0,
      },
    })
    expect(text).toContain('Tokens: in 150, out 30, cached 30 read / 4 write, total 214 (2 of 2 calls); calls 2')
  })

  it('names unreported calls instead of implying a measured zero', () => {
    const text = advisorStatusText({
      ...base,
      usage: {
        calls: 3,
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 12,
        totalReported: 2,
        callsWithoutUsage: 1,
      },
    })
    expect(text).toContain('total 12 (2 of 3 calls); calls 3 (1 unreported)')
  })

  it('keeps calls and unknown totals visible when usage has no reported total', () => {
    const text = advisorStatusText({
      ...base,
      usage: {
        calls: 2,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        totalReported: 0,
        callsWithoutUsage: 0,
      },
    })
    expect(text).toContain('Tokens: in 100, out 20, cached 0 read / 0 write, total unknown (0 of 2 calls); calls 2')
  })

  it('omits the Tokens line before the first call and without a runtime', () => {
    const beforeFirst = advisorStatusText({
      ...base,
      usage: {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        totalReported: 0,
        callsWithoutUsage: 0,
      },
    })
    expect(beforeFirst).not.toContain('Tokens:')
    expect(advisorStatusText(base)).not.toContain('Tokens:')
  })
})
