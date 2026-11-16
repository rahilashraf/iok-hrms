import type { Notification, NotificationKind } from '@iok/contracts';

/**
 * Batch 3.7 (brief §10, P37-8): notification wording, from what the API returns only. With
 * `detailsWithheld` (or no details) the sentence is neutral and names nothing; reasons, pay and
 * other people's schedules are never part of a notification.
 */
export const NOTIFICATION_TITLE: Record<NotificationKind, string> = {
  DUTY_PUBLISHED: 'New duty',
  DUTY_CHANGED: 'Duty changed',
  DUTY_CANCELLED: 'Duty cancelled',
  COVERAGE_ASSIGNED: 'You are covering a duty',
  COVERAGE_RELEASED: 'Cover no longer needed',
  DUTY_COVERED: 'Your duty is covered',
  OVERLAP_REVOKED: 'Schedule update',
};

function dayText(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  if (!y || !m || !d) return date;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-CA', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

/** One plain sentence for a notification. */
export function notificationText(n: Notification): string {
  const d = n.details;
  if (n.detailsWithheld || !d) {
    return 'There is an update to your schedule. Open My Schedule to see it.';
  }
  const when = `${dayText(d.localDate)}, ${d.localStartTime}–${d.localEndTime}`;
  const what = `${d.programName}${d.label ? ` · ${d.label}` : ''}`;
  const named = d.people.filter((p): p is string => p !== null);
  switch (n.kind) {
    case 'COVERAGE_ASSIGNED':
      return `${when} · ${what}${named.length > 0 ? ` · covering for ${named.join(', ')}` : ''}`;
    case 'DUTY_COVERED':
      return `${when} · ${what}${named.length > 0 ? ` · covered by ${named.join(', ')}` : ''}`;
    default:
      return `${when} · ${what}`;
  }
}

/** Where a notification leads: the caller's own schedule for that day (never a manager page). */
export function notificationHref(n: Notification): string {
  return n.link ? `/my-schedule?from=${n.link.from}&to=${n.link.to}` : '/my-schedule';
}
