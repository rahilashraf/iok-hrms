/**
 * Kiosk keypad class strings. Each element sets its background, text colour and border colour
 * exactly once without a variant prefix: `cx` only joins class names, so a second, conflicting
 * utility would be resolved by stylesheet order, not by the order written. That is how the
 * submit key once rendered white text on a white background (bg-surface outranked
 * bg-brand-700). Checked by `conflictingColourUtilities` in pin-pad-entry.spec.ts.
 */

const KEY_BASE =
  'flex h-20 landscape:h-16 items-center justify-center rounded-card shadow-card outline-none select-none focus-visible:ring-4 focus-visible:ring-focus';

/** Digit, Clear and Backspace keys (80 px high; 64 px in landscape so the PIN step fits without scrolling). */
export const PAD_KEY_CLASS = `${KEY_BASE} border border-line-strong bg-surface text-[32px] font-semibold text-ink active:bg-brand-50 disabled:opacity-50`;

/** Clear: a word, so a smaller size than the digits. */
export const PAD_CLEAR_KEY_CLASS = `${KEY_BASE} border border-line-strong bg-surface text-[22px] font-semibold text-ink active:bg-brand-50 disabled:opacity-50`;

/**
 * Next / Confirm: the brand colour when it can be pressed; when it cannot (too few digits, or
 * checking), a muted surface whose label stays legible (#556170 on #f9fafb, about 6:1).
 */
export const PAD_SUBMIT_KEY_CLASS = `${KEY_BASE} w-full border-2 border-brand-700 bg-brand-700 text-[26px] font-semibold text-white active:bg-brand-800 disabled:border-line-strong disabled:bg-surface-muted disabled:text-ink-muted disabled:shadow-none`;

/**
 * The employee ID display: one fixed-size field, like a text input, whose size never depends
 * on how many digits are entered. Not an <input>, so the tablet's own keyboard never opens.
 */
export const PAD_ID_FIELD_CLASS =
  'flex h-20 w-full items-center justify-center overflow-hidden rounded-control border-2 border-line-strong bg-surface px-4 text-[40px] font-semibold tabular-nums tracking-[0.12em] whitespace-nowrap text-ink';
