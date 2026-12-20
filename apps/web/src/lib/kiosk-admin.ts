import type {
  AttendanceIdentity,
  KioskAction,
  KioskDevice,
  KioskDeviceStatus,
} from '@iok/contracts';
import { KIOSK_MAX_NETWORKS } from '@iok/contracts';

/**
 * Pure helpers for kiosk device and PIN administration (Phase 4.8 F5). Labels and which actions a
 * screen offers for a state the API returned. The API decides every change; nothing here is an
 * authorization rule. No PIN, code or key is ever held here.
 */

export const DEVICE_STATUS: Record<
  KioskDeviceStatus,
  { label: string; tone: 'neutral' | 'success' | 'warning' | 'danger' }
> = {
  PENDING_ENROLLMENT: { label: 'Waiting for setup', tone: 'warning' },
  ACTIVE: { label: 'Active', tone: 'success' },
  SUSPENDED: { label: 'Suspended', tone: 'warning' },
  REVOKED: { label: 'Revoked', tone: 'danger' },
};

export const DEVICE_HEALTH: Record<
  KioskDevice['health'],
  { label: string; tone: 'neutral' | 'success' | 'warning' }
> = {
  NEVER_SEEN: { label: 'Never seen', tone: 'neutral' },
  ONLINE: { label: 'Online', tone: 'success' },
  STALE: { label: 'Offline', tone: 'warning' },
};

export const ACTION_LABEL: Record<KioskAction, string> = {
  CLOCK: 'Clock in and out',
  BREAK: 'Breaks',
  PRESENCE: 'Presence confirmations',
};
export const ALL_ACTIONS: readonly KioskAction[] = ['CLOCK', 'BREAK', 'PRESENCE'];

/**
 * Lifecycle operations offered for a device in this status (KIOSK-SECURITY §2; the API refuses
 * anything else). A new enrollment code is offered only while the device waits for setup: for an
 * active device the API would issue a rotation code, and the kiosk app has no rotation step, so
 * such a code could not be used (a lost key is handled by revoking and registering again).
 */
export interface DeviceOperations {
  readonly edit: boolean;
  readonly suspend: boolean;
  readonly resume: boolean;
  readonly revoke: boolean;
  readonly newEnrollmentCode: boolean;
}

export function deviceOperations(status: KioskDeviceStatus): DeviceOperations {
  return {
    edit: status !== 'REVOKED',
    suspend: status === 'ACTIVE',
    resume: status === 'SUSPENDED',
    revoke: status !== 'REVOKED',
    newEnrollmentCode: status === 'PENDING_ENROLLMENT',
  };
}

/** An enrollment code in two groups of five for reading aloud or typing ("ABCDE-FGHJK"). */
export function groupCode(code: string): string {
  return code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
}

/** A six-digit PIN as "123 456" for reading; the value itself is unchanged. */
export function groupPin(pin: string): string {
  return pin.length === 6 ? `${pin.slice(0, 3)} ${pin.slice(3)}` : pin;
}

/** Whole seconds until `expiresAt` (never negative). */
export function secondsUntil(expiresAt: string, nowMs: number): number {
  return Math.max(0, Math.floor((Date.parse(expiresAt) - nowMs) / 1000));
}

export function formatCountdown(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * The CIDR list typed into the networks form: one per line (commas also separate), blanks
 * dropped, duplicates removed. The API validates and normalizes each entry.
 */
export function parseCidrs(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\n,]/)) {
    const v = part.trim();
    if (v) seen.add(v);
  }
  return [...seen];
}

export function cidrsProblem(cidrs: readonly string[]): string | null {
  if (cidrs.length > KIOSK_MAX_NETWORKS) {
    return `Enter at most ${KIOSK_MAX_NETWORKS} networks.`;
  }
  const bad = cidrs.find(
    (c) => c.length < 3 || c.length > 49 || !/^[0-9A-Fa-f:.]+(\/\d{1,3})?$/.test(c),
  );
  return bad ? `"${bad}" is not an IP address or network (for example 192.0.2.0/24).` : null;
}

/** What the PIN screen says about a Person's attendance identity. Never the PIN. */
export function identitySummary(identity: AttendanceIdentity): {
  number: string;
  pin: string;
  state: string;
} {
  const number = identity.attendanceNumber ?? 'Not assigned';
  const pin = !identity.pinSet
    ? 'No PIN'
    : identity.pinSetMethod === 'SELF_SET'
      ? 'Set by the person'
      : 'Issued by an administrator';
  const parts: string[] = [];
  if (identity.suspended) parts.push('Suspended');
  if (identity.lockedUntil !== null) parts.push('Temporarily locked');
  if (identity.deviceLocks > 0) {
    parts.push(
      `Locked on ${identity.deviceLocks} ${identity.deviceLocks === 1 ? 'device' : 'devices'}`,
    );
  }
  if (parts.length === 0) parts.push(identity.pinSet ? 'Usable at a kiosk' : 'Not usable yet');
  return { number, pin, state: parts.join(' · ') };
}

/** PIN operations offered for this identity (P4-O1: distinct operations; the API decides). */
export interface IdentityOperations {
  /** Assign a number, or change it (`version` required when one exists). */
  readonly number: 'ASSIGN' | 'CHANGE';
  /** Issue a first PIN or reset it; needs a number first. */
  readonly pin: 'ISSUE' | 'RESET' | null;
  readonly unlock: boolean;
  readonly suspend: boolean;
  readonly restore: boolean;
}

export function identityOperations(identity: AttendanceIdentity): IdentityOperations {
  const exists = identity.attendanceNumber !== null;
  return {
    number: exists ? 'CHANGE' : 'ASSIGN',
    pin: !exists ? null : identity.pinSet ? 'RESET' : 'ISSUE',
    unlock: identity.lockedUntil !== null || identity.deviceLocks > 0,
    suspend: exists && !identity.suspended,
    restore: identity.suspended,
  };
}

/** Titles for the API's refusals on these screens (the API's detail is shown beneath). */
export const KIOSK_ERROR_TITLE: Readonly<Record<string, string>> = {
  REPLAY_NOT_ALLOWED: 'This was already done',
  SELF_ENTRY: 'You cannot manage your own kiosk PIN here',
  ATTENDANCE_NUMBER_UNAVAILABLE: 'That attendance number is not available',
  ATTENDANCE_NUMBER_EXHAUSTED: 'No attendance numbers are left',
  ATTENDANCE_NUMBER_REQUIRED: 'Assign an attendance number first',
  NETWORK_MODE_NOT_AUTHORIZED: 'This network mode is not authorized',
  CONFLICT: 'This changed since you opened it',
  VALIDATION_FAILED: 'Check the form',
  NOT_FOUND: 'Not available',
};
