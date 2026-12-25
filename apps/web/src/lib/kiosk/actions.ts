import type {
  KioskAction,
  KioskAttendanceState,
  KioskCaptureAction,
  KioskCaptureResponse,
  KioskPresenceChoice,
} from '@iok/contracts';

/** One pending capture: the exact bytes are kept so a retry is the identical request. */
export interface Pending {
  readonly action: KioskCaptureAction;
  readonly label: string;
  readonly body: Uint8Array;
}

/**
 * What the kiosk offers after identification (FRONTEND-AND-UX §4.2–§4.3; KIOSK-SECURITY §4.6).
 * Pure functions of the server's answer: the server decides, and refuses anything else anyway.
 *
 * - Starting something (clock in, start a break, start a new session after a stale one, record a
 *   clock-out without a clock-in, confirm a responsibility) needs the action category the server
 *   listed for this Person on this device.
 * - Closing what is open (clock out, end break) is always offered while it is open, so an open
 *   session can always be closed even when the Person is no longer eligible (§4.6); the server
 *   still decides.
 */
export interface OfferedAction {
  readonly action: KioskCaptureAction;
  readonly label: string;
  readonly tone: 'primary' | 'secondary';
  /** Shown under the button when the result will be reviewed by a supervisor. */
  readonly note?: string;
}

export function offeredActions(
  state: KioskAttendanceState,
  categories: readonly KioskAction[],
): OfferedAction[] {
  const clock = categories.includes('CLOCK');
  const breaks = categories.includes('BREAK');
  const out: OfferedAction[] = [];
  if (state.session === 'NONE') {
    if (clock) {
      out.push({ action: 'CLOCK_IN', label: 'Clock in', tone: 'primary' });
      out.push({
        action: 'RECORD_ORPHAN_CLOCK_OUT',
        label: 'Record a clock-out',
        tone: 'secondary',
        note: "Only if you didn't clock in. A supervisor will review it.",
      });
    }
    return out;
  }
  if (state.stale) {
    // Clocking out closes an open break too (the server closes it with the session).
    if (state.clockOutAllowed) {
      out.push({ action: 'CLOCK_OUT', label: 'Clock out now', tone: 'primary' });
    }
    if (clock) {
      out.push({
        action: 'START_NEW_AFTER_STALE',
        label: 'Start a new session',
        tone: state.clockOutAllowed ? 'secondary' : 'primary',
        note: 'Your earlier session will be reviewed by a supervisor.',
      });
    }
    return out;
  }
  if (!state.clockOutAllowed) return out;
  if (state.break === 'OPEN') {
    out.push({ action: 'BREAK_END', label: 'End break', tone: 'primary' });
    out.push({ action: 'CLOCK_OUT', label: 'Clock out', tone: 'secondary' });
    return out;
  }
  out.push({ action: 'CLOCK_OUT', label: 'Clock out', tone: 'primary' });
  if (breaks) out.push({ action: 'BREAK_START', label: 'Start break', tone: 'secondary' });
  return out;
}

/** Whether presence confirmation is offered at all (the server lists the category and choices). */
export function presenceOffered(categories: readonly KioskAction[]): boolean {
  return categories.includes('PRESENCE');
}

/**
 * A responsibility's card label (4.4-Q7). `label` is the duty's own label; otherwise the slot's
 * series key (configuration text, shown as is) and congregation number.
 */
export function presenceLabel(choice: KioskPresenceChoice): string {
  const base = choice.label ?? choice.slotLabel ?? 'Scheduled responsibility';
  return choice.congregation ? `${base} (congregation ${choice.congregation})` : base;
}

/** Plain-language messages for definite refusals (never the server's internal detail). */
export function refusalMessage(code: string): string {
  switch (code) {
    case 'KIOSK_IDENTIFICATION_FAILED':
    case 'VALIDATION_FAILED':
      return 'Employee ID or PIN not recognised.';
    case 'KIOSK_THROTTLED':
      return 'Please wait a moment and try again.';
    case 'INTERACTION_EXPIRED':
      return 'Your time ran out. Please enter your employee ID and PIN again.';
    case 'ALREADY_CLOCKED_IN':
      return 'You are already clocked in.';
    case 'NOT_CLOCKED_IN':
      return 'You are not clocked in.';
    case 'BREAK_ALREADY_OPEN':
      return 'Your break has already started.';
    case 'NO_OPEN_BREAK':
      return 'You are not on a break.';
    case 'NO_STALE_SESSION':
      return 'There is no earlier session to replace.';
    case 'SESSION_MAX_EXCEEDED':
      return 'This session is longer than allowed. Please speak to your supervisor.';
    case 'SESSION_RULES_UNAVAILABLE':
      return 'Clocking in is not set up for you yet. Please speak to your supervisor.';
    case 'ACTION_NOT_PERMITTED':
      return 'This action is not available for you on this device.';
    case 'ALREADY_CONFIRMED':
      return 'This responsibility is already confirmed.';
    case 'OCCURRENCE_NOT_ELIGIBLE':
      return 'This responsibility can no longer be confirmed here.';
    case 'CONFLICT':
      return 'Something changed just now. Please try again.';
    default:
      return 'This could not be recorded. Please speak to your supervisor.';
  }
}

/** Device-level refusals: the whole kiosk shows "not registered" (no PIN pad). */
export function isDeviceRefusal(code: string): boolean {
  return code === 'DEVICE_NOT_REGISTERED' || code === 'DEVICE_SUSPENDED';
}

/**
 * Refusals that can only come from the capture itself, AFTER the server looked for a committed
 * result under the same idempotency key (attendance-capture.service: signature and nonce, then
 * replay, then token and state). On a retry only these prove the first attempt was NOT recorded;
 * any other refusal (throttling, a rate limit, a device or routing refusal) is decided before
 * the replay lookup and says nothing about the first attempt, so it stays "Not confirmed".
 */
export function isFinalAfterReplay(code: string): boolean {
  return (
    isStateConflict(code) ||
    [
      'INTERACTION_EXPIRED',
      'ACTION_NOT_PERMITTED',
      'ALREADY_CONFIRMED',
      'OCCURRENCE_NOT_ELIGIBLE',
      'SESSION_RULES_UNAVAILABLE',
      'VALIDATION_FAILED',
    ].includes(code)
  );
}

/** State conflicts: the server sent the current state; show it and offer valid actions. */
export function isStateConflict(code: string): boolean {
  return [
    'ALREADY_CLOCKED_IN',
    'NOT_CLOCKED_IN',
    'BREAK_ALREADY_OPEN',
    'NO_OPEN_BREAK',
    'NO_STALE_SESSION',
    'SESSION_MAX_EXCEEDED',
  ].includes(code);
}

/** "08:31", or "Tue 08:31" when not today, in the tablet's own time zone. */
export function formatTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString('en-CA', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  if (at.toDateString() === now.toDateString()) return time;
  const day = at.toLocaleDateString('en-CA', { weekday: 'short' });
  return `${day} ${time}`;
}

/** The status line for the identified Person's current state. */
export function stateSummary(state: KioskAttendanceState, now: Date = new Date()): string {
  if (state.session === 'NONE') return 'Not clocked in.';
  const since = state.sessionStartedAt ? formatTime(state.sessionStartedAt, now) : '';
  if (state.break === 'OPEN' && state.breakStartedAt) {
    return `On break since ${formatTime(state.breakStartedAt, now)}.`;
  }
  if (state.stale) return `Still clocked in since ${since}.`;
  return `You're clocked in since ${since}.`;
}

/** The confirmation screen's text, built only from the server's committed answer. */
export function confirmationOf(
  pending: Pending,
  response: KioskCaptureResponse,
  replayed: boolean,
): { title: string; lines: string[] } {
  const at = formatTime(response.recordedAt);
  const lines: string[] = [];
  if (replayed) {
    return { title: `Already recorded at ${at}.`, lines };
  }
  if (response.action === 'PRESENCE_CONFIRM') {
    const presence = response.presence;
    if (presence && presence.status === 'FLAGGED') {
      lines.push(
        presence.occurrenceId === null
          ? 'Recorded for review: no scheduled responsibility was selected.'
          : 'Recorded for review: this is outside the usual time.',
      );
    }
    if (response.state.session === 'OPEN') lines.push('Your clocked-in session is still open.');
    return { title: `${pending.label} confirmed at ${at}`, lines };
  }
  const message = response.message.replace(/\.$/, '');
  return { title: `${message} at ${at}`, lines };
}
