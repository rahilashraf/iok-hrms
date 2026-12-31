/**
 * Kiosk keypad entry rules (pure; the value lives only in the parent's memory). Digits are kept
 * exactly as typed, leading zeros included; the entry never advances by itself.
 */

/** The value with one more digit, or unchanged when full or when `digit` is not one digit. */
export function appendDigit(value: string, digit: string, max: number): string {
  if (!/^[0-9]$/.test(digit) || value.length >= max) return value;
  return value + digit;
}

/** The value without its last digit (Backspace). */
export function deleteLastDigit(value: string): string {
  return value.slice(0, -1);
}

/** Whether the entry may be submitted: from `min` to `max` digits. */
export function isEntryComplete(value: string, min: number, max: number): boolean {
  return value.length >= min && value.length <= max;
}

/**
 * The accessible name of the entry display. A masked entry (a PIN) announces only how many
 * digits were entered, never the digits. An unmasked entry (the employee ID, not secret) is read
 * digit by digit so leading zeros are heard.
 */
export function entryAccessibleName(
  value: string,
  opts: { masked: boolean; min: number; max: number },
): string {
  const { masked, min, max } = opts;
  if (masked) {
    if (min < max) {
      return `${value.length} ${value.length === 1 ? 'digit' : 'digits'} entered (${min} to ${max} digits)`;
    }
    return `${value.length} of ${max} digits entered`;
  }
  return value.length > 0 ? `Entered ${value.split('').join(' ')}` : 'Nothing entered';
}

/**
 * Hotfix regression guard (invisible submit label): `cx` only joins class names, so two
 * unprefixed utilities for the same property on one element are resolved by stylesheet order,
 * not by the order written. Returns the properties set more than once without a variant prefix
 * (background, text colour, border colour) so a key's class string can be checked in tests.
 */
export function conflictingColourUtilities(classes: string): string[] {
  const seen = new Map<string, number>();
  for (const cls of classes.split(/\s+/).filter(Boolean)) {
    if (cls.includes(':')) continue; // variant (active:, disabled:, focus-visible:, ...)
    let property: string | null = null;
    if (/^bg-(?!clip|origin|fixed|local|scroll|repeat|no-repeat|cover|contain)/.test(cls)) {
      property = 'background';
    } else if (
      /^text-(?!\[\d|xs|sm|base|lg|xl|\dxl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)/.test(
        cls,
      )
    ) {
      property = 'text colour';
    } else if (
      cls.startsWith('border-') &&
      !/^border-(\d|\[\d|[xytrblse](-|$)|solid|dashed|dotted|double|none|hidden|collapse|separate|spacing)/.test(
        cls,
      )
    ) {
      property = 'border colour';
    }
    if (property) seen.set(property, (seen.get(property) ?? 0) + 1);
  }
  return [...seen].filter(([, n]) => n > 1).map(([p]) => p);
}
