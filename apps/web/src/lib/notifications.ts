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
  KIOSK_SECURITY_NOTICE: 'Kiosk security notice',
  KIOSK_PIN_LOCKOUT_NOTICE: 'Kiosk PIN lockout',
};

/** Batch 4.2 (4.2-Q2): neutral wording for kiosk security notices; never a secret or a reason. */
const KIOSK_EVENT_TEXT: Record<string, string> = {
  ENROLLMENT_IP_LIMIT: 'Repeated failed kiosk enrollment attempts from one network address.',
  ENROLLMENT_GLOBAL_LIMIT: 'Many failed kiosk enrollment attempts in the last hour.',
  DEVICE_THROTTLED: 'A kiosk is throttled after many failed PIN attempts.',
  DEVICE_REFUSAL_SPIKE:
    'Many requests naming a kiosk were refused (not signed by its key). The kiosk itself may be unaffected.',
  PERSON_DEVICE_LOCKED: 'A Person was locked on one kiosk after failed PIN attempts.',
  PERSON_REPEATED_DEVICE_LOCKS:
    'A Person had repeated failed kiosk PIN attempts (locked on kiosks more than once today, or many wrong PINs this month).',
  PERSON_LOCKED: 'A Person’s kiosk PIN is locked on every kiosk.',
  ORGANIZATION_FAILURE_THRESHOLD: 'More than 100 failed kiosk PIN attempts in the last hour.',
  NETWORK_UNEXPECTED: 'A kiosk was used from outside its location’s allowed networks.',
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
  if (n.kind === 'KIOSK_SECURITY_NOTICE' || n.kind === 'KIOSK_PIN_LOCKOUT_NOTICE') {
    const sec = n.security;
    if (n.detailsWithheld || !sec) return 'There is a kiosk security notice.';
    const who = [sec.personName, sec.deviceName].filter((x): x is string => x !== null);
    return `${KIOSK_EVENT_TEXT[sec.eventType] ?? 'Kiosk security notice.'}${who.length > 0 ? ` (${who.join(' · ')})` : ''}`;
  }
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
  // Kiosk notices have no destination page yet (the kiosk management view is Batch 4.8).
  if (n.kind === 'KIOSK_SECURITY_NOTICE' || n.kind === 'KIOSK_PIN_LOCKOUT_NOTICE')
    return '/notifications';
  return n.link ? `/my-schedule?from=${n.link.from}&to=${n.link.to}` : '/my-schedule';
}
