import { z } from 'zod';

/**
 * Registered kiosks and PIN authentication (Phase 4, Batch 4.2; KIOSK-SECURITY.md,
 * API-CONTRACTS §2–§4, OPEN-DECISIONS §0d).
 *
 * Two client classes (API-CONTRACTS §1): web routes under `/attendance/**` and `/me/**` use the
 * session cookie; device routes under `/kiosk/**` use only the device signature headers and, where
 * noted, the interaction token. No web route accepts kiosk credentials and no kiosk route accepts
 * a session cookie.
 *
 * Nothing secret is ever echoed: an enrollment or rotation code and an administrator-issued PIN
 * are returned once, in the response that creates them, and their idempotent replays are refused
 * (`409 REPLAY_NOT_ALLOWED`) rather than stored.
 */

const isoDateTime = z.iso.datetime({ offset: true });
const reason = z.string().trim().min(1).max(500);

export const KIOSK_ROUTES = {
  // Web (session).
  devices: '/attendance/kiosks',
  device: (id: string) => `/attendance/kiosks/${id}`,
  suspend: (id: string) => `/attendance/kiosks/${id}/suspend`,
  resume: (id: string) => `/attendance/kiosks/${id}/resume`,
  revoke: (id: string) => `/attendance/kiosks/${id}/revoke`,
  reEnroll: (id: string) => `/attendance/kiosks/${id}/re-enroll`,
  networks: (workLocationId: string) => `/attendance/kiosk-networks/${workLocationId}`,
  identities: '/attendance/identities',
  identityPin: (personId: string) => `/attendance/identities/${personId}/pin`,
  identityUnlock: (personId: string) => `/attendance/identities/${personId}/unlock`,
  identitySuspend: (personId: string) => `/attendance/identities/${personId}/suspend`,
  identityRestore: (personId: string) => `/attendance/identities/${personId}/restore`,
  myPin: '/me/attendance/pin',
  // Device (signature).
  enroll: '/kiosk/enroll',
  rotate: '/kiosk/rotate',
  nonce: '/kiosk/nonce',
  heartbeat: '/kiosk/heartbeat',
  identify: '/kiosk/identify',
  endInteraction: '/kiosk/end-interaction',
  // Batch 4.3A: attendance capture (signed, with the interaction token).
  actions: '/kiosk/actions',
} as const;

/** Device request headers (lower case, as HTTP/2 and the forwarder use them). */
export const KIOSK_HEADERS = {
  device: 'x-kiosk-device',
  credentialVersion: 'x-kiosk-credential-version',
  nonce: 'x-kiosk-nonce',
  signature: 'x-kiosk-signature',
  interaction: 'x-kiosk-interaction',
} as const;

export const KIOSK_ACTIONS = ['CLOCK', 'BREAK', 'PRESENCE'] as const;
export const kioskActionSchema = z.enum(KIOSK_ACTIONS);
export type KioskAction = z.infer<typeof kioskActionSchema>;

export const KIOSK_DEVICE_STATUSES = [
  'PENDING_ENROLLMENT',
  'ACTIVE',
  'SUSPENDED',
  'REVOKED',
] as const;
export const kioskDeviceStatusSchema = z.enum(KIOSK_DEVICE_STATUSES);
export type KioskDeviceStatus = z.infer<typeof kioskDeviceStatusSchema>;

/** P4-D7: REFUSE is defined but refused with `400 NETWORK_MODE_NOT_AUTHORIZED`. */
export const kioskNetworkModeSchema = z.enum(['FLAG', 'REFUSE']);

/** Enrollment and rotation codes: 10 characters from 32 unambiguous symbols (50 bits). */
export const KIOSK_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const KIOSK_CODE_LENGTH = 10;
export const KIOSK_CODE_TTL_MS = 15 * 60_000;
/** Interaction tokens: at most this long and this many committed actions (review F14). */
export const KIOSK_INTERACTION_TTL_MS = 60_000;
export const KIOSK_INTERACTION_MAX_ACTIONS = 3;
/** Nonces: single use, valid for this long (P4-D24: purged after 5 minutes). */
export const KIOSK_NONCE_TTL_MS = 5 * 60_000;
/** Heartbeat cadence the kiosk app uses, and the default offline threshold (KIOSK-SECURITY §2.3). */
export const KIOSK_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
export const KIOSK_OFFLINE_AFTER_MINUTES_DEFAULT = 30;

const actionList = z
  .array(kioskActionSchema)
  .min(1)
  .max(3)
  .refine((a) => new Set(a).size === a.length, 'must not repeat an action');

const kioskCodeSchema = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase().replace(/[\s-]/g, ''))
  .pipe(z.string().regex(new RegExp(`^[${KIOSK_CODE_ALPHABET}]{${KIOSK_CODE_LENGTH}}$`)));

/** SPKI DER, base64 (standard or URL alphabet). Strictly validated as P-256 by the API. */
const publicKeySchema = z
  .string()
  .min(100)
  .max(200)
  .regex(/^[A-Za-z0-9+/_-]+={0,2}$/);

const base64urlSignature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);

// ------------------------------------------------------------------------------------------------
// Signed requests (P4-D6 option A). The exact text the device signs with ECDSA P-256 / SHA-256.
// ------------------------------------------------------------------------------------------------

/**
 * Version tag of the canonical representation; bumping it changes every signature. V2 (Batch 4.2
 * closeout) added the interaction-token digest line, so a V1 signature can never be read as V2.
 */
export const KIOSK_SIGNATURE_VERSION = 'IOK-KIOSK-V2';

/** Rotation-proof tag (4.2-Q1). Independent of the request signature version. */
export const KIOSK_ROTATION_PROOF_VERSION = 'IOK-KIOSK-V1-ROTATE';

/** Interaction tokens: 32 random bytes, base64url without padding (43 characters). */
export const KIOSK_INTERACTION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The canonical signing input (BATCH-4.2-NOTES §3.3; KIOSK-SECURITY §8). Each field is on its own line and none may
 * contain a line break:
 * 1. `IOK-KIOSK-V2`;
 * 2. `method`, upper case;
 * 3. `path`, the full API path (`/api/v1/kiosk/...`) without a query string (kiosk routes refuse
 *    any query string);
 * 4. `bodySha256Hex`, the lowercase hex SHA-256 of the exact request body bytes (of the empty
 *    string when there is no body);
 * 5. `nonce`, the server nonce, or the empty string for `GET /kiosk/nonce` only;
 * 6. `interactionSha256Hex`, the lowercase hex SHA-256 of the exact `X-Kiosk-Interaction` header
 *    value (ASCII), or the empty string when the request carries no interaction token. A route
 *    that takes a token requires it; every other route refuses the header;
 * 7. `deviceId`, the lowercase UUID;
 * 8. `credentialVersion`, the decimal integer the device believes current.
 *
 * Every security-relevant request parameter must be one of these lines or inside the signed body
 * (Batch 4.3: interaction tokens through line 6; idempotency keys and capture parameters in the
 * signed body or a further versioned line).
 */
export function kioskSigningInput(parts: {
  method: string;
  path: string;
  bodySha256Hex: string;
  nonce: string;
  interactionSha256Hex: string;
  deviceId: string;
  credentialVersion: number;
}): string {
  const fields = [
    KIOSK_SIGNATURE_VERSION,
    parts.method,
    parts.path,
    parts.bodySha256Hex,
    parts.nonce,
    parts.interactionSha256Hex,
    parts.deviceId,
    String(parts.credentialVersion),
  ];
  for (const f of fields) {
    if (/[\r\n]/.test(f)) throw new Error('kiosk signing fields cannot contain line breaks');
  }
  if (parts.interactionSha256Hex !== '' && !/^[0-9a-f]{64}$/.test(parts.interactionSha256Hex)) {
    throw new Error('the interaction digest is lowercase hex SHA-256 or empty');
  }
  return fields.join('\n');
}

/** Rotation: the NEW key signs this, proving it holds the new private key (4.2-Q1). */
export function kioskRotationProofInput(parts: {
  deviceId: string;
  newCredentialVersion: number;
  newPublicKeySha256Hex: string;
}): string {
  return [
    KIOSK_ROTATION_PROOF_VERSION,
    parts.deviceId,
    String(parts.newCredentialVersion),
    parts.newPublicKeySha256Hex,
  ].join('\n');
}

// ------------------------------------------------------------------------------------------------
// Web: devices (API-CONTRACTS §2).
// ------------------------------------------------------------------------------------------------

export const createKioskDeviceRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  workLocationId: z.uuid(),
  permittedActions: actionList,
  networkMode: kioskNetworkModeSchema.default('FLAG'),
});
export type CreateKioskDeviceRequest = z.infer<typeof createKioskDeviceRequestSchema>;

export const updateKioskDeviceRequestSchema = z
  .strictObject({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(100).optional(),
    workLocationId: z.uuid().optional(),
    permittedActions: actionList.optional(),
    networkMode: kioskNetworkModeSchema.optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.workLocationId !== undefined ||
      v.permittedActions !== undefined ||
      v.networkMode !== undefined,
    'nothing to change',
  );
export type UpdateKioskDeviceRequest = z.infer<typeof updateKioskDeviceRequestSchema>;

export const kioskLifecycleRequestSchema = z.strictObject({
  version: z.number().int().min(1),
  reason,
});
export type KioskLifecycleRequest = z.infer<typeof kioskLifecycleRequestSchema>;

export const kioskHealthSchema = z.enum(['NEVER_SEEN', 'ONLINE', 'STALE']);

export const kioskDeviceSchema = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  workLocationId: z.uuid(),
  status: kioskDeviceStatusSchema,
  permittedActions: z.array(kioskActionSchema),
  networkMode: kioskNetworkModeSchema,
  networkConfigured: z.boolean(),
  credentialVersion: z.number().int().min(0),
  /** A pending enrollment or rotation code exists and has not expired. Never the code. */
  enrollmentPending: z.boolean(),
  rotationPending: z.boolean(),
  codeExpiresAt: isoDateTime.nullable(),
  enrolledAt: isoDateTime.nullable(),
  credentialRotatedAt: isoDateTime.nullable(),
  suspendedAt: isoDateTime.nullable(),
  revokedAt: isoDateTime.nullable(),
  lastSeenAt: isoDateTime.nullable(),
  lastHeartbeatAt: isoDateTime.nullable(),
  appVersion: z.string().nullable(),
  clockSkewMs: z.number().int().nullable(),
  health: kioskHealthSchema,
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  version: z.number().int().min(1),
});
export type KioskDevice = z.infer<typeof kioskDeviceSchema>;

export const kioskDeviceListQuerySchema = z.strictObject({
  status: kioskDeviceStatusSchema.optional(),
  workLocationId: z.uuid().optional(),
});
export type KioskDeviceListQuery = z.infer<typeof kioskDeviceListQuerySchema>;

export const kioskDeviceListResponseSchema = z.strictObject({
  items: z.array(kioskDeviceSchema),
  offlineAfterMinutes: z.number().int().min(1),
});
export type KioskDeviceListResponse = z.infer<typeof kioskDeviceListResponseSchema>;

/** Returned once, when created; replays are refused, never stored. */
export const createKioskDeviceResponseSchema = z.strictObject({
  device: kioskDeviceSchema,
  enrollmentCode: z.string(),
  enrollmentExpiresAt: isoDateTime,
});
export type CreateKioskDeviceResponse = z.infer<typeof createKioskDeviceResponseSchema>;

/**
 * `re-enroll` (4.2-Q1): for a PENDING device, a new enrollment code; for an ACTIVE device, a
 * rotation code, usable only in a request signed with the device's current key.
 */
export const reEnrollKioskResponseSchema = z.strictObject({
  enrollmentCode: z.string(),
  expiresAt: isoDateTime,
  purpose: z.enum(['ENROLLMENT', 'ROTATION']),
  device: kioskDeviceSchema,
});
export type ReEnrollKioskResponse = z.infer<typeof reEnrollKioskResponseSchema>;

export const KIOSK_MAX_NETWORKS = 20;
export const kioskNetworksRequestSchema = z.strictObject({
  cidrs: z.array(z.string().trim().min(3).max(49)).max(KIOSK_MAX_NETWORKS),
});
export type KioskNetworksRequest = z.infer<typeof kioskNetworksRequestSchema>;

export const kioskNetworksResponseSchema = z.strictObject({
  workLocationId: z.uuid(),
  cidrs: z.array(z.string()),
});
export type KioskNetworksResponse = z.infer<typeof kioskNetworksResponseSchema>;

// ------------------------------------------------------------------------------------------------
// Device routes (API-CONTRACTS §3).
// ------------------------------------------------------------------------------------------------

export const kioskEnrollRequestSchema = z.strictObject({
  code: kioskCodeSchema,
  publicKey: publicKeySchema,
  deviceInfo: z.strictObject({ appVersion: z.string().trim().max(64).optional() }).optional(),
});
export type KioskEnrollRequest = z.infer<typeof kioskEnrollRequestSchema>;

export const kioskEnrollResponseSchema = z.strictObject({
  deviceId: z.uuid(),
  credentialVersion: z.number().int().min(1),
  serverTime: isoDateTime,
});
export type KioskEnrollResponse = z.infer<typeof kioskEnrollResponseSchema>;

/** Signed with the CURRENT key (nonce included); `proof` is signed with the NEW key. */
export const kioskRotateRequestSchema = z.strictObject({
  code: kioskCodeSchema,
  publicKey: publicKeySchema,
  proof: base64urlSignature,
});
export type KioskRotateRequest = z.infer<typeof kioskRotateRequestSchema>;

export const kioskNonceResponseSchema = z.strictObject({
  nonce: z.string(),
  expiresAt: isoDateTime,
});
export type KioskNonceResponse = z.infer<typeof kioskNonceResponseSchema>;

export const kioskHeartbeatRequestSchema = z.strictObject({
  appVersion: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._+-]+$/),
  clientTime: isoDateTime,
});
export type KioskHeartbeatRequest = z.infer<typeof kioskHeartbeatRequestSchema>;

export const kioskHeartbeatResponseSchema = z.strictObject({
  serverTime: isoDateTime,
  status: z.enum(['ACTIVE', 'SUSPENDED']),
});
export type KioskHeartbeatResponse = z.infer<typeof kioskHeartbeatResponseSchema>;

/**
 * The employee ID (Owner decisions ID-1 to ID-5, 2026-12-25): the attendance number of 4.2-Q4 is
 * the one permanent employee ID, 5-10 digits and not all zeros, kept as text so leading zeros are preserved. The
 * kiosk sends it as `attendanceNumber` (the wire name is unchanged).
 */
export const EMPLOYEE_ID_MIN_DIGITS = 5;
export const EMPLOYEE_ID_MAX_DIGITS = 10;
/** 5-10 digits with at least one non-zero digit (Owner decision 2026-12-25: no all-zero ID). */
export const EMPLOYEE_ID_PATTERN = /^(?=[0-9]*[1-9])[0-9]{5,10}$/;
/** The same identifier as {@link EMPLOYEE_ID_PATTERN} (kept for the kiosk wire name). */
export const ATTENDANCE_NUMBER_PATTERN = EMPLOYEE_ID_PATTERN;
/**
 * Kiosk PINs (P4-D4; Owner decision 2026-12-30, custom kiosk PINs): 4, 5 or 6 digits, kept as
 * text so leading zeros are preserved. A generated PIN is always six digits; a 4- or 5-digit PIN
 * can only be chosen by an Owner (custom issuance). A self-set PIN stays six digits.
 */
export const KIOSK_PIN_MIN_DIGITS = 4;
export const KIOSK_PIN_MAX_DIGITS = 6;
/** Generated PINs and self-set PINs. */
export const KIOSK_PIN_GENERATED_DIGITS = 6;
/** Any PIN a kiosk accepts: 4 to 6 digits (0-9). */
export const KIOSK_PIN_PATTERN = /^[0-9]{4,6}$/;
/** A self-set PIN (My Attendance): exactly six digits, as before. */
export const KIOSK_SELF_SET_PIN_PATTERN = /^[0-9]{6}$/;
export const employeeIdSchema = z
  .string()
  .regex(EMPLOYEE_ID_PATTERN, 'An employee ID is 5 to 10 digits (0-9), not all zeros.');
export const attendanceNumberSchema = employeeIdSchema;
/**
 * ID-4: two IDs that differ only by leading zeros (`012345`, `12345`) are the same ID for
 * uniqueness; the database enforces this on the same zero-stripped value (never for display).
 */
export function employeeIdKey(id: string): string {
  return id.replace(/^0+/, '');
}
const pinSchema = z.string().regex(KIOSK_PIN_PATTERN, 'A PIN is 4 to 6 digits (0-9).');
const sixDigitPinSchema = z.string().regex(KIOSK_SELF_SET_PIN_PATTERN);

export const kioskIdentifyRequestSchema = z.strictObject({
  attendanceNumber: attendanceNumberSchema,
  pin: pinSchema,
});
export type KioskIdentifyRequest = z.infer<typeof kioskIdentifyRequestSchema>;

/**
 * Batch 4.2: `state` is always NONE/NONE (sessions arrive in Batch 4.3) and `actions` lists only
 * the permitted action categories (presence choices arrive in Batch 4.4). No other personal data.
 */
/**
 * The authenticated Person's own attendance state, the only attendance data a kiosk sees
 * (KIOSK-SECURITY §5; Batch 4.3A). `session` is the Person's single OPEN physical session, if
 * any; `stale` is true when it started on an earlier organization-local date or has passed its
 * maximum length (P4-D12), and `clockOutAllowed` is false once the maximum has passed (the
 * kiosk then offers only START_NEW_AFTER_STALE). No assignment, program or other Person.
 */
export const kioskAttendanceStateSchema = z.strictObject({
  session: z.enum(['NONE', 'OPEN']),
  sessionStartedAt: isoDateTime.nullable(),
  stale: z.boolean(),
  clockOutAllowed: z.boolean(),
  break: z.enum(['NONE', 'OPEN']),
  breakStartedAt: isoDateTime.nullable(),
});
export type KioskAttendanceState = z.infer<typeof kioskAttendanceStateSchema>;

/** Batch 4.4 (4.4-Q3): at most this many presence choices are listed after identification. */
export const KIOSK_PRESENCE_CHOICES_MAX = 20;

/**
 * Batch 4.4 (4.4-Q7): one published responsibility the identified Person may confirm. Only the
 * Person's own eligible, unconfirmed PRESENCE occurrences from today or yesterday whose window
 * has opened. `label` is the duty's label; `slotLabel` and `congregation` are the Phase 3 slot's
 * series and congregation keys (configuration, not display names: the Batch 4.7 kiosk formats
 * them) or null for a duty without a slot. `startAt`/`endAt` are the Person's own segment (for a
 * substitute, the covered part; for a holder released at the start, the remaining part).
 * `withinWindow` says whether confirming now falls inside the confirmation window (P4-D11).
 */
export const kioskPresenceChoiceSchema = z.strictObject({
  occurrenceId: z.uuid(),
  label: z.string().nullable(),
  slotLabel: z.string().nullable(),
  congregation: z.string().nullable(),
  startAt: isoDateTime,
  endAt: isoDateTime,
  withinWindow: z.boolean(),
  /**
   * Imam PRESENCE exception (D4 option A, 2027-01-01): the duty is already satisfied by the
   * Person's own open clock-in at this duty's location (in progress at its scheduled start, not
   * on a break). Confirming is still allowed and counted once.
   */
  alreadyCovered: z.boolean(),
});
export type KioskPresenceChoice = z.infer<typeof kioskPresenceChoiceSchema>;

export const kioskIdentifyResponseSchema = z.strictObject({
  interactionToken: z.string(),
  expiresAt: isoDateTime,
  displayName: z.string(),
  state: kioskAttendanceStateSchema,
  actions: z.array(kioskActionSchema),
  /** Batch 4.4: the Person's own presence choices (empty unless PRESENCE is offered). */
  presenceChoices: z.array(kioskPresenceChoiceSchema).max(KIOSK_PRESENCE_CHOICES_MAX),
});
export type KioskIdentifyResponse = z.infer<typeof kioskIdentifyResponseSchema>;

// ------------------------------------------------------------------------------------------------
// PIN and identity administration (API-CONTRACTS §4; 4.2-Q3, 4.2-Q4).
// ------------------------------------------------------------------------------------------------

export const attendanceIdentityQuerySchema = z.strictObject({ personId: z.uuid() });
export type AttendanceIdentityQuery = z.infer<typeof attendanceIdentityQuerySchema>;

export const attendanceIdentitySchema = z.strictObject({
  personId: z.uuid(),
  attendanceNumber: z.string().nullable(),
  pinSet: z.boolean(),
  pinSetAt: isoDateTime.nullable(),
  pinSetMethod: z.enum(['ADMIN_ISSUED', 'SELF_SET']).nullable(),
  suspended: z.boolean(),
  suspendedAt: isoDateTime.nullable(),
  /** Person-wide lockout end (null when not locked). */
  lockedUntil: isoDateTime.nullable(),
  /** Devices on which this Person is locked right now. */
  deviceLocks: z.number().int().min(0),
  eligibility: z.enum(['ELIGIBLE', 'NOT_ELIGIBLE']),
  version: z.number().int().min(1).nullable(),
});
export type AttendanceIdentity = z.infer<typeof attendanceIdentitySchema>;

export const attendanceIdentityActionRequestSchema = z.strictObject({ reason });
export type AttendanceIdentityActionRequest = z.infer<typeof attendanceIdentityActionRequestSchema>;

/**
 * Issue or reset a PIN (`POST /attendance/identities/{personId}/pin`). Without `customPin` the
 * server generates a random six-digit PIN (unchanged behaviour). With `customPin` an **Owner**
 * sets a 4- to 6-digit PIN of their choice (Owner decision 2026-12-30), typed twice: the server
 * refuses a mismatch, a trivial PIN and any caller who is not an Owner (organization-wide).
 * The PIN is never stored, logged, audited or returned in readable form.
 */
/**
 * Every decimal digit of `text` (Unicode category Nd, any script) as ASCII, in order. Unicode
 * keeps each script's digits 0-9 contiguous and aligned, so a digit's value is its offset from the
 * start of its run of digits, modulo 10 (review A5).
 */
export function decimalDigits(text: string): string {
  let out = '';
  for (const ch of text.normalize('NFKC')) {
    if (!/\p{Nd}/u.test(ch)) continue;
    let cp = ch.codePointAt(0) as number;
    let offset = 0;
    while (/\p{Nd}/u.test(String.fromCodePoint(cp - 1))) {
      cp -= 1;
      offset += 1;
    }
    out += String(offset % 10);
  }
  return out;
}

export const issuePinRequestSchema = z
  .strictObject({
    reason,
    customPin: z.string().optional(),
    customPinConfirmation: z.string().optional(),
  })
  .superRefine((body, ctx) => {
    const { customPin: pin, customPinConfirmation: confirmation } = body;
    if (pin === undefined && confirmation === undefined) return;
    if (pin === undefined || !KIOSK_PIN_PATTERN.test(pin)) {
      ctx.addIssue({
        code: 'custom',
        path: ['customPin'],
        message: 'A PIN is 4 to 6 digits (0-9).',
      });
      return;
    }
    if (confirmation !== pin) {
      ctx.addIssue({
        code: 'custom',
        path: ['customPinConfirmation'],
        message: 'The two PINs do not match.',
      });
    }
    // The reason is kept in the audit log: it must never carry the PIN, however it is written
    // ("04 82", "0-4/8_2", full-width, Arabic-Indic or other decimal digits): compare digits only.
    if (decimalDigits(body.reason).includes(pin)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'Do not write the PIN in the reason.',
      });
    }
  });
export type IssuePinRequest = z.infer<typeof issuePinRequestSchema>;

/**
 * A generated PIN: returned once; never stored, emailed or logged; a replay is
 * `409 REPLAY_NOT_ALLOWED`. Always six digits.
 */
export const issuePinResponseSchema = z.strictObject({
  pin: sixDigitPinSchema,
  identity: attendanceIdentitySchema,
});
export type IssuePinResponse = z.infer<typeof issuePinResponseSchema>;

/** A custom PIN: the Owner already knows it, so it is never echoed back. */
export const issueCustomPinResponseSchema = z.strictObject({
  pin: z.null(),
  custom: z.literal(true),
  identity: attendanceIdentitySchema,
});
export type IssueCustomPinResponse = z.infer<typeof issueCustomPinResponseSchema>;
/** Either answer of `POST /attendance/identities/{personId}/pin`. */
export const issuePinResultSchema = z.union([issuePinResponseSchema, issueCustomPinResponseSchema]);
export type IssuePinResult = z.infer<typeof issuePinResultSchema>;

export const setOwnPinRequestSchema = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  totpCode: z.string().regex(/^[0-9]{6}$/),
  newPin: sixDigitPinSchema,
});
export type SetOwnPinRequest = z.infer<typeof setOwnPinRequestSchema>;

export const setOwnPinResponseSchema = z.strictObject({
  attendanceNumber: z.string(),
  pinSetAt: isoDateTime,
});
export type SetOwnPinResponse = z.infer<typeof setOwnPinResponseSchema>;

/**
 * Trivial PINs (KIOSK-SECURITY §4.2, P4-D4), as approved: one digit repeated (0000, 000000), an
 * ascending or descending run (1234, 123456, 987654), and the attendance number (employee ID)
 * itself. An ID is 5-10 digits and a PIN 4-6, so "equal to the employee ID" is applied as
 * "contains, or is contained in, the employee ID" (BATCH-4.2-NOTES; ID-1). The same rules apply
 * to every length. Returns the reason, or null when allowed.
 */
export function trivialPinReason(pin: string, attendanceNumber: string | null): string | null {
  if (!KIOSK_PIN_PATTERN.test(pin)) return 'must be 4 to 6 digits';
  const d = [...pin].map(Number);
  if (d.every((x) => x === d[0])) return 'must not repeat one digit';
  const steps = d.slice(1).map((x, i) => x - (d[i] as number));
  if (steps.every((s) => s === 1) || steps.every((s) => s === -1)) {
    return 'must not be a run of consecutive digits';
  }
  if (attendanceNumber && (pin.includes(attendanceNumber) || attendanceNumber.includes(pin))) {
    return 'must not repeat the employee ID';
  }
  return null;
}

// ------------------------------------------------------------------------------------------------
// Attendance capture (API-CONTRACTS §3; Batch 4.3A; OPEN-DECISIONS §0f).
// ------------------------------------------------------------------------------------------------

/** The timed-attendance actions of Batch 4.3A and the presence confirmation of Batch 4.4. */
export const KIOSK_CAPTURE_ACTIONS = [
  'CLOCK_IN',
  'CLOCK_OUT',
  'BREAK_START',
  'BREAK_END',
  'RECORD_ORPHAN_CLOCK_OUT',
  'START_NEW_AFTER_STALE',
  'PRESENCE_CONFIRM',
] as const;
export const kioskCaptureActionSchema = z.enum(KIOSK_CAPTURE_ACTIONS);
export type KioskCaptureAction = z.infer<typeof kioskCaptureActionSchema>;

/**
 * `POST /kiosk/actions` body. Signed as raw JSON bytes (IOK-KIOSK-V2) together with the
 * `X-Kiosk-Interaction` token digest (line 6), so the idempotency key is covered by the device
 * signature (4.3-Q2); an `Idempotency-Key` header is refused on kiosk routes. `clientTime` is the
 * device clock, untrusted and diagnostic only: the server receipt time is recorded. The optional
 * `declaredAssignmentId` is the employee's declaration (P4-D15), stored but never applied.
 */
export const kioskCaptureRequestSchema = z
  .strictObject({
    idempotencyKey: z.uuid(),
    action: kioskCaptureActionSchema,
    clientTime: isoDateTime.nullable().optional(),
    declaredAssignmentId: z.uuid().nullable().optional(),
    /**
     * Batch 4.4 (4.4-Q6, Q7): required for PRESENCE_CONFIRM and refused otherwise. A published
     * occurrence id confirms that responsibility; an explicit `null` records unscheduled presence,
     * which is never matched to any occurrence. Part of the signed body and the request fingerprint.
     */
    occurrenceId: z.uuid().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.action === 'PRESENCE_CONFIRM') {
      if (v.occurrenceId === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['occurrenceId'],
          message: 'is required for PRESENCE_CONFIRM (null for unscheduled presence)',
        });
      }
      // The published occurrence decides attribution (4.4-Q7): no employee declaration.
      if (v.declaredAssignmentId !== undefined && v.declaredAssignmentId !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['declaredAssignmentId'],
          message: 'is not accepted for PRESENCE_CONFIRM',
        });
      }
    } else if (v.occurrenceId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['occurrenceId'],
        message: 'is only for PRESENCE_CONFIRM',
      });
    }
  });
export type KioskCaptureRequest = z.infer<typeof kioskCaptureRequestSchema>;

/** Returned only after the capture committed; a replay returns it again (`Idempotency-Replayed`). */
/**
 * Batch 4.4 (4.4-Q7): the recorded presence confirmation. `occurrenceId` is null for unscheduled
 * presence; `withinWindow` is null when there is no window (unscheduled). FLAGGED evidence is
 * recorded for review (P4-D11), never refused for its timing.
 */
export const kioskPresenceResultSchema = z.strictObject({
  occurrenceId: z.uuid().nullable(),
  status: z.enum(['CONFIRMED', 'FLAGGED']),
  withinWindow: z.boolean().nullable(),
});
export type KioskPresenceResult = z.infer<typeof kioskPresenceResultSchema>;

export const kioskCaptureResponseSchema = z.strictObject({
  result: z.literal('RECORDED'),
  action: kioskCaptureActionSchema,
  eventId: z.uuid(),
  recordedAt: isoDateTime,
  state: kioskAttendanceStateSchema,
  message: z.string(),
  /** Batch 4.4: present for PRESENCE_CONFIRM only. */
  presence: kioskPresenceResultSchema.optional(),
});
export type KioskCaptureResponse = z.infer<typeof kioskCaptureResponseSchema>;
