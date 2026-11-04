/**
 * Calendar dates for effective periods (Phase 2, deviation D5). Effective dates are `DATE`
 * values interpreted in the organization's time zone (America/Toronto); they have no time of
 * day, so they are unaffected by daylight-saving transitions. "Today" is always computed by
 * the API from the injected clock, never from the database session's `current_date`.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The local calendar date (`YYYY-MM-DD`) of `instant` in `timeZone`. */
export function localDate(instant: Date, timeZone: string): string {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter.format(instant);
}

/** `YYYY-MM-DD` → the `Date` Prisma stores for a `@db.Date` column (UTC midnight). */
export function toDbDate(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** A `@db.Date` value → `YYYY-MM-DD`. */
export function fromDbDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export type EffectivePhase = 'UPCOMING' | 'CURRENT' | 'ENDED';

/** Phase of an effective period with an inclusive end, relative to `today`. */
export function effectivePhase(
  startDate: string,
  endDate: string | null,
  today: string,
): EffectivePhase {
  if (startDate > today) return 'UPCOMING';
  if (endDate !== null && endDate < today) return 'ENDED';
  return 'CURRENT';
}
