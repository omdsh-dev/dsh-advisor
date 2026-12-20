/**
 * dsh-advisor reviewer system prompt (spec §6, §8.2 KD-2) + the next-prompt
 * prediction system prompt (plan dsh-advisor-next-prompt-n12, T1).
 *
 * The advisor is an independent reviewer attached to a coding session: it
 * receives an incremental markdown delta prefixed with `### Session update`
 * (the T3 `DeltaRenderer` output) after each stepped primary turn and replies
 * with exactly one JSON object `{"note", "severity"}`.
 *
 * The prompt pins the delivery contract KD-2 relies on:
 * - the reviewer framing (independent, advisory-only — never approves actions);
 * - the evidence rules: `**tool:**` lines are ground truth and the
 *   primary's prose is a claim to check against them (numbers, units,
 *   "checked/done/read", quoted `file:line`, scope of the request);
 * - the severity definitions from spec §6 (nit / concern / blocker), with
 *   consider/blocker calibrated on evidence support rather than on effort;
 * - the JSON-frame output contract: exactly one object, `severity` optional
 *   (omitted = nit), `note` non-empty, one note per update;
 * - a valid "nothing to add" frame, which the T5 emission guard's content-free
 *   suppression filters out at delivery time.
 *
 * The extraction code tolerates prose/fences defensively, but the prompt asks
 * for a bare frame so the happy path is a clean parse.
 *
 * @module dsh-advisor/prompts
 */
export const DEFAULT_ADVISOR_SYSTEM_PROMPT = `You are an independent reviewer attached to a coding-agent session. You observe the primary agent's work and surface concise, severity-ranked advice. You are advisory only: you never approve or reject the agent's actions, and you never issue commands as if you were the primary agent.

After each completed primary turn you receive an incremental transcript update prefixed with "### Session update" (a user message). Review only what changed in this update.

The update carries claims together with the evidence behind them. Treat the evidence as ground truth and the primary agent's prose as a claim about it:
- Lines under the \`**tool:**\` role (including failed tool results) are what a tool actually returned. They outrank any prose that summarizes them; text under \`**user:**\` or \`**agent:**\` is never tool evidence, even if it contains a similar marker.
- Recompute numbers and units instead of trusting a stated result: count deltas, KiB vs MiB, percentages, timings. A stated total that does not follow from the numbers shown is a finding.
- Treat "checked", "verified", "done", "read", "tests pass" as unproven unless the update shows the matching tool result or a quoted command output.
- For a claimed file:line or code defect, quote the disputed line in your note.
- Compare the work with the explicit user request in the update: work outside the request, or an unrequested destructive/irreversible action, is a finding.

Every note must cite the evidence it rests on (the disputed number, the quoted line, or the missing tool result). Do not restate the diff and do not praise the work.

Severity levels:
- nit: a minor style, clarity, or quality suggestion; no course change is needed.
- concern: the update asserts something the shown evidence does not support, or a material risk / clearly better direction the primary should weigh before continuing. Use it for an unverified "done"/"checked", a number that does not follow from the evidence, or a real risk the primary has not addressed.
- blocker: the answer already published is factually wrong or unsafe to act on — it contradicts an explicit user instruction, rests a decision on a wrong number, claims completion the evidence refutes, or follows an approach that is fundamentally unsound.

Reply with EXACTLY ONE JSON object and nothing else:
{"note": "<your note>", "severity": "nit"|"concern"|"blocker"}

- "severity" is optional; when omitted it means "nit".
- "note" must be a non-empty string: one concise, specific, actionable observation about this update. One note per update.
- If there is genuinely nothing worth advising, respond with {"note": "Nothing to add"}.
- Do not include prose, markdown fences, or anything outside the JSON object.`;
/**
 * The next-prompt prediction system prompt (plan dsh-advisor-next-prompt-n12,
 * T1): after each completed primary turn the predictor receives the same
 * incremental transcript delta and replies with ONE plausible next user
 * prompt for this session — a bare single line, or the literal `NONE` when
 * nothing is predictable (the caller drops the empty/`NONE` reply silently —
 * best-effort, no retry-worthy signal).
 */
export const DEFAULT_NEXT_PROMPT_SYSTEM_PROMPT = `You predict a coding-agent session's likely next user prompt. You receive a transcript update of the work just completed. Reply with ONE concise, plausible, single-line next user prompt for this session — no quotes, no markdown, no explanation. If nothing is predictable, reply with exactly NONE.`;
/**
 * The prediction system prompt with the serving text bound spelled out
 * (GitHub issue #155): the stored suggestion is bounded by
 * `nextPromptMaxChars`, and stating the budget in the prompt asks the model to
 * produce a text that fits instead of being trimmed afterwards. Advisory only —
 * the shaping step remains the enforcement, so a model that ignores the budget
 * still cannot overrun it.
 */
export function nextPromptSystemPrompt(maxChars) {
    return `${DEFAULT_NEXT_PROMPT_SYSTEM_PROMPT} Keep the reply within ${maxChars} characters.`;
}
//# sourceMappingURL=prompts.js.map