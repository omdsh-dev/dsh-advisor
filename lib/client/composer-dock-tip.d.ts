/**
 * Next-prompt suggestion dock tip (plan dsh-advisor-next-prompt-n12 task 3;
 * reworked into the dock-tip form by plan dsh-advisor-next-prompt-e2e-n13):
 * the occupant registered into the shell-declared `conversation.composer.dock`
 * list slot — the host's sanctioned ambient seat BELOW the composer card
 * (`div[data-composer-dock]`, a sibling of `div[data-composer-card]`). The
 * previous in-composer overlay form fought the host composer (placeholder
 * stacking, attachment overlap, edge fusion); the tip form has zero overlap
 * with any composer geometry. Pressing ArrowRight still fills the draft.
 *
 * Render gate: the tip renders ONLY while a suggestion waits
 * (`suggestion !== null`) on an EMPTY draft (`draft === ''`) in the plain
 * phase (`phase === 'plain'`). Any other state renders nothing.
 *
 * Fill contract: two accept gestures share one gated fill path — a
 * document-level CAPTURE-phase keydown intercepts ONLY a bare ArrowRight
 * (alt/ctrl/meta/shift all false) whose target is the
 * no-focus surface (document/body/html — nothing focused) or inside the
 * composer card (the composer's own editor lives inside
 * `div[data-composer-card]`; the tip sits OUTSIDE the card now, so the card
 * is located in the document rather than via the component's own root), and
 * a click ANYWHERE on the tip row fills identically. Any FOCUSED element
 * elsewhere — tree nodes, buttons, menus, editables — keeps native
 * ArrowRight semantics (qc2 F-001). The render gate itself is re-validated
 * INSIDE the shared fill path at event time against the latest render's
 * input snapshot: in the
 * React commit→passive-effect window a non-empty draft (or a moved phase)
 * passes through natively, no preventDefault, no fill — the listener that
 * is still mounted cannot replace user-typed text (qc2 F-002). On
 * intercept: `preventDefault()` (keydown only), then
 * `inputActions.setDraft(suggestion)`,
 * then the optimistic local clear (suggestion → null) so the tip
 * disappears the moment the draft fills.
 *
 * Fetch discipline: fetch on mount, on every consumed refresh-signal epoch
 * bump (connection/reset + window focus ride the plugin's shared debounced
 * plane), and through an idle poll (`NEXT_PROMPT_IDLE_POLL_MS`) that runs
 * ONLY while the surface is idle (no suggestion, empty draft, plain phase)
 * and stops otherwise. Every response settles through the controller's
 * request fence; a failure latches `unavailable` (renders nothing, no
 * retry storm — the next signal or scheduled poll is the next attempt).
 */
import { type ReactNode } from 'react';
import type { InjectFace, PropsLocale, PropsRuntime, SessionStandardProps } from '@deepseek-ai/dsh-client-ui-slots';
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store';
import type { AdvisorSuggestionController, AdvisorSuggestionState } from './next-prompt-store.ts';
import type { AdvisorAdviceController, AdvisorAdviceState } from './advice-store.ts';
/** How long a freshly delivered advisor note occupies the single dock row. */
export declare const ADVICE_TIP_MS = 2000;
/**
 * Injected dependencies of {@link ComposerDockTip} (slot `inject`, built
 * per session binding by the registration's inject factory). The `hooks`
 * compartment carries the bare snapshot sources; the renderer binds each as
 * a `use<Name>` selector hook the component consumes.
 */
export interface ComposerDockTipInjected {
    /** The session this occurrence is bound to (framework-resolved). */
    readonly sessionId: string;
    /** The per-session suggestion controller (one per binding). */
    readonly suggestionController: AdvisorSuggestionController;
    /** The per-session delivered-advice controller (one per binding). */
    readonly adviceController: AdvisorAdviceController;
    /** Bare snapshot sources the renderer binds as selector hooks. */
    readonly hooks: {
        /** The per-session suggestion snapshot. */
        readonly snapshot: SnapshotStore<AdvisorSuggestionState>;
        /** The per-session delivered-advice snapshot. */
        readonly adviceSnapshot: SnapshotStore<AdvisorAdviceState>;
        /** Refresh-signal epoch (bumped on connection reset / window focus). */
        readonly refreshSignal: SnapshotStore<{
            epoch: number;
        }>;
    };
}
/**
 * Props the renderer binds for the dock tip: the session-scoped runtime share
 * (whose SessionStandardProps supply the input machine's draft/phase state
 * and the public `inputActions.setDraft` fill verb), the
 * framework-synthesized `t` seat for the declared `settings.advisor`
 * namespace, and the registrant's per-binding business face.
 */
export type ComposerDockTipProps = PropsRuntime<'conversation.composer.dock'> & PropsLocale<'settings.advisor'> & InjectFace<ComposerDockTipInjected> & SessionStandardProps;
/**
 * Render the composer dock tip. The dock holds exactly ONE row, and the
 * component owns the arbitration: a freshly delivered advisor note takes the
 * row for {@link ADVICE_TIP_MS} and then yields to the per-turn suggestion
 * (the resting state). The two rows can never render together.
 * @param props - slot-delivered injected dependencies and the synthesized seats.
 * @returns the dock-tip occupant, or nothing.
 */
export declare function ComposerDockTip(props: ComposerDockTipProps): ReactNode;
