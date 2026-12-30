import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import { bindAdvisorAuxiliarySlot, resolveAdvisorAuxiliary } from '../src/auxiliary'

describe('resolveAdvisorAuxiliary', () => {
  it('applies the official configure through prepareCall and returns the final route', async () => {
    const configure = vi.fn((controls: Record<string, unknown>, _model: unknown) => ({ ...controls, reasoningEffort: 'low' }))
    const primary = vi.fn(async () => ({ provider: 'main-p', model: 'main-m' }))
    const slot = {
      resolve: vi.fn(async (primaryArg: unknown, signal?: AbortSignal) => {
        expect(typeof primaryArg).toBe('function')
        expect(signal).toBeInstanceOf(AbortSignal)
        return { route: { provider: 'auto-p', model: 'auto-m' }, configure }
      }),
    } as unknown as AuxiliarySlot
    const prepareCall = vi.fn(async (
      config: { provider: string; model: string },
      _signal?: AbortSignal,
      configureFn?: typeof configure,
    ) => {
      expect(configureFn).toBe(configure)
      const controls = configureFn!({}, { reasoning: { efforts: [{ id: 'low', name: 'Low' }] } } as never)
      return { config: { ...config, ...controls }, stream: () => (async function* () {})() }
    })
    const signal = new AbortController().signal
    const result = await resolveAdvisorAuxiliary(slot, { prepareCall } as never, primary, signal)
    expect(slot.resolve).toHaveBeenCalledWith(primary, signal)
    expect(prepareCall).toHaveBeenCalledWith({ provider: 'auto-p', model: 'auto-m' }, signal, configure)
    expect(result).toEqual({ provider: 'auto-p', model: 'auto-m', reasoningEffort: 'low' })
  })

  it('falls back to requestedEffort when prepareCall is absent', async () => {
    const slot = {
      resolve: async () => ({
        route: { provider: 'p', model: 'm' },
        requestedEffort: 'high',
        configure: (controls: Record<string, unknown>) => controls,
      }),
    } as unknown as AuxiliarySlot
    const result = await resolveAdvisorAuxiliary(slot, {}, async () => ({ provider: 'main', model: 'main' }))
    expect(result).toEqual({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  })
})

describe('bindAdvisorAuxiliarySlot without a Loader fiber', () => {
  it('falls back to the primary route (official fallback semantics)', async () => {
    const slot = bindAdvisorAuxiliarySlot(new Context())
    const resolved = await slot.resolve({ provider: 'main-p', model: 'main-m' })
    expect(resolved.route).toEqual({ provider: 'main-p', model: 'main-m' })
    const controls = { temperature: 0.2 }
    expect(resolved.configure(controls as never, {} as never)).toEqual(controls)
  })

  it('throws AUXILIARY_MODEL_UNAVAILABLE when neither auxiliary nor primary route is available', async () => {
    const slot = bindAdvisorAuxiliarySlot(new Context())
    await expect(slot.resolve(undefined)).rejects.toMatchObject({ code: 'AUXILIARY_MODEL_UNAVAILABLE' })
  })
})
