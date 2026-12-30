/**
 * Official auxiliary-model bridge for the advisor reviewer.
 *
 * The advisor declares one official auxiliary task (`advisor`) and resolves
 * its route through the shared auxiliary-model service. The service picks
 * the configured shared model (or `automatic` candidates, falling back to
 * the conversation's primary model); without the service the official
 * bindSlot contract falls back to the primary model as well.
 *
 * @module dsh-advisor/auxiliary
 */
import type { Context } from '@deepseek-ai/cordis'
import { AuxiliaryModel, AuxiliaryModelError } from '@deepseek-ai/dsh-auxiliary-model'
import type { AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import type { ConfigureCall, GenerateOptions, LlmCallConfig, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Stable task id registered with the official auxiliary-model service. */
export const ADVISOR_AUXILIARY_TASK_ID = 'advisor'

/** One fully resolved auxiliary route (the final effort comes from configure/prepareCall). */
export interface AdvisorResolvedRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Minimal llm surface the auxiliary resolver drives (LlmRuntime satisfies it). */
export interface AdvisorAuxiliaryLlm {
  prepareCall?(
    config: LlmCallConfig,
    signal?: AbortSignal,
    configure?: ConfigureCall,
  ): Promise<{ readonly config: LlmCallConfig; stream(options: GenerateOptions): AsyncIterable<StreamChunk> }>
}

/**
 * Declare the advisor's official auxiliary-model task. The row preference
 * `auxiliary-model-advisor` in cordis.patch.yml carries the task's model and
 * effort overrides; without one the declared default (`auxiliary`, inherit)
 * applies.
 */
export function bindAdvisorAuxiliarySlot(ctx: Context): AuxiliarySlot {
  // Non-Loader contexts (unit-test fakes) have no fiber entry, which the
  // official bindSlot reads. Fall back to the primary route — the same
  // behavior bindSlot itself documents for compositions without the service.
  if ((ctx as unknown as { fiber?: unknown }).fiber === undefined) {
    return {
      async resolve(primary, signal) {
        signal?.throwIfAborted()
        const route = typeof primary === 'function' ? await primary() : primary
        if (route === undefined) {
          throw new AuxiliaryModelError('Select a primary model or set an auxiliary model.', 'AUXILIARY_MODEL_UNAVAILABLE')
        }
        return { route, configure: (controls) => controls }
      },
    }
  }
  return AuxiliaryModel.bindSlot(ctx, {
    id: ADVISOR_AUXILIARY_TASK_ID,
    defaultModel: 'auxiliary',
    defaultEffort: 'inherit',
    label: { en: 'Advisor review', zh: '顾问审阅' },
  })
}

/**
 * Resolve one reviewer call route through the official auxiliary model and
 * apply its `configure` through prepareCall (which validates the effort against
 * the bound adapter). The returned provider/model/effort are final.
 */
export async function resolveAdvisorAuxiliary(
  slot: AuxiliarySlot,
  llm: AdvisorAuxiliaryLlm,
  primary: () => Promise<{ provider: string; model: string } | undefined>,
  signal?: AbortSignal,
): Promise<AdvisorResolvedRoute> {
  const selection = await slot.resolve(primary, signal)
  const route = selection.route
  if (llm.prepareCall === undefined) {
    return {
      provider: route.provider,
      model: route.model,
      ...(selection.requestedEffort === undefined ? {} : { reasoningEffort: selection.requestedEffort }),
    }
  }
  const prepared = await llm.prepareCall(route, signal, selection.configure)
  return {
    provider: prepared.config.provider,
    model: prepared.config.model,
    ...(prepared.config.reasoningEffort === undefined ? {} : { reasoningEffort: prepared.config.reasoningEffort }),
  }
}
