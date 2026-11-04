/**
 * Dates and times are shown in IOK's time zone (America/Toronto, the API's
 * DEFAULT_TIMEZONE) with one consistent style, whether rendered on the server or in the
 * browser, so the same instant never appears with two different times.
 */
const TIME_ZONE = 'America/Toronto';

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-CA', {
    timeZone: TIME_ZONE,
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('en-CA', {
    timeZone: TIME_ZONE,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/** Today's calendar date (`YYYY-MM-DD`) in IOK's time zone, for effective-date defaults. */
export function todayInToronto(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * A calendar date (`YYYY-MM-DD`, an effective date in IOK's time zone) for display. It has
 * no time of day, so it is formatted as-is and never shifted by the browser's time zone.
 */
export function formatCalendarDate(value: string): string {
  const [year, month, day] = value.split('-').map(Number);
  if (!year || !month || !day) return value;
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-CA', {
    timeZone: 'UTC',
    dateStyle: 'medium',
  });
}
