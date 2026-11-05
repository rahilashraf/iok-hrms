import type { ApiError } from '@/lib/api-client';
import { formatCalendarDate } from '@/lib/format';

/**
 * Calendar-date helpers for effective dates (decision D5: `YYYY-MM-DD` in America/Toronto,
 * inclusive end dates). Dates are handled as plain strings and arithmetic is done on UTC
 * midnight of the same calendar day, so the browser's time zone never shifts a date.
 */
export const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isCalendarDate(value: string): boolean {
  if (!CALENDAR_DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 0));
  return date.toISOString().slice(0, 10) === value;
}

export function addCalendarDays(value: string, days: number): string {
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 0));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** "12 Jan 2026 – 3 Mar 2026", or "From 12 Jan 2026" when open-ended (inclusive end). */
export function formatPeriod(start: string, end: string | null): string {
  return end
    ? `${formatCalendarDate(start)} – ${formatCalendarDate(end)}`
    : `From ${formatCalendarDate(start)}`;
}

/** API field errors keyed by field (only the listed fields; others stay in the alert). */
export function fieldErrorsOf(
  error: ApiError | null,
  fields: readonly string[],
): Record<string, string> {
  if (!error) return {};
  return Object.fromEntries(
    error.fieldErrors.filter((e) => fields.includes(e.path)).map((e) => [e.path, e.message]),
  );
}

/** A trimmed value, or `undefined` when empty (create bodies omit empty optional fields). */
export function optionalText(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** A query string from defined, non-empty values (never sends deferred or empty filters). */
export function queryString(values: Record<string, string | number | undefined | null>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const text = query.toString();
  return text ? `?${text}` : '';
}
