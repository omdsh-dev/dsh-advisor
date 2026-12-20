/**
 * Shared text-bound helper for the two user-visible advisor surfaces
 * (GitHub issue #155): the stored next-prompt suggestion
 * ({@link DEFAULT_NEXT_PROMPT_MAX_CHARS}) and the delivered advice note
 * ({@link DEFAULT_ADVISOR_NOTE_MAX_CHARS}).
 *
 * Before this module both bounds were hardcoded at their call sites and cut
 * the text with a raw `slice` — the suggestion silently, mid-word, with no
 * marker at all. The bounds are now configurable
 * (`nextPromptMaxChars` / `noteMaxChars`, `src/config.ts`), always POSITIVE
 * (each key has a schema floor), and every bounded cut ends on a WORD boundary
 * with a `…` marker so a shortened text can never read as a complete one.
 *
 * There is deliberately no "0 = unbounded" opt-out: the note bound is the only
 * output bound left after the 2026-10-18 `maxTokens` removal (it limits how
 * much secondary-model text enters the primary session as a user-role
 * message), so the setting may shrink or modestly grow the bound but never
 * remove it.
 *
 * The bound is counted in CODE POINTS, never UTF-16 code units: a unit-level
 * cut could split a surrogate pair and store a lone surrogate that renders as
 * U+FFFD.
 *
 * @module dsh-advisor/text-limit
 */
/** Schema default for {@link limitText} on the next-prompt suggestion. */
export declare const DEFAULT_NEXT_PROMPT_MAX_CHARS = 120;
/** Schema default for {@link limitText} on the delivered advice note. */
export declare const DEFAULT_ADVISOR_NOTE_MAX_CHARS = 768;
/** Schema floor for `nextPromptMaxChars` — a shorter dock tip is not a prompt. */
export declare const MIN_NEXT_PROMPT_MAX_CHARS = 50;
/** Schema floor for `noteMaxChars` — a T5-steerable note needs this much text. */
export declare const MIN_ADVISOR_NOTE_MAX_CHARS = 128;
/** Upper bound the schema accepts for `nextPromptMaxChars`. */
export declare const MAX_NEXT_PROMPT_MAX_CHARS = 2000;
/** Upper bound the schema accepts for `noteMaxChars` (≈ 5× the default). */
export declare const MAX_ADVISOR_NOTE_MAX_CHARS = 4096;
/**
 * Coerce an UNVALIDATED stored value into a bound's schema range. The
 * containment arms (`src/index.ts` `safeFallback`, `src/gateway.ts` readConfig)
 * report a config the resolver rejected without running the schema, so a
 * stored `0` or an over-ceiling value would otherwise reach the readback and
 * the web card as a bound nothing honors.
 */
export declare function coerceTextBound(value: unknown, fallback: number, min: number, max: number): number;
/**
 * Bound `text` to `maxChars` CODE POINTS, cutting on a word boundary and
 * appending `…` (the marker counts toward the bound, so the result is always
 * `<= maxChars`).
 *
 * - A text within the bound is returned unchanged — no marker, byte-identical.
 * - A single word longer than the bound falls back to a hard cut: there is no
 *   word boundary to land on, and dropping the word would return nothing.
 *
 * `maxChars` is a positive integer at every call site (the schema floors are
 * {@link MIN_NEXT_PROMPT_MAX_CHARS} / {@link MIN_ADVISOR_NOTE_MAX_CHARS}); a
 * smaller value still cannot return more than the bound. Never throws.
 */
export declare function limitText(text: string, maxChars: number): string;
