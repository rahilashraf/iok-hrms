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
