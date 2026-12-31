import { Inject, Injectable } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import {
  type AttendanceIdentity,
  type AttendanceIdentityActionRequest,
  type IssueCustomPinResponse,
  type IssuePinRequest,
  type IssuePinResponse,
  type SetOwnPinRequest,
  type SetOwnPinResponse,
  trivialPinReason,
} from '@iok/contracts';
import { AccessMutations, AccessRefusal } from '../access/access-mutation.js';
import type { EffectiveGrant } from '../access/authorization.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import { MfaService } from '../auth/mfa/mfa.service.js';
import { AuditService } from '../audit/audit.service.js';
import { Clock } from '../common/clock.js';
import { AppException } from '../common/errors/app-exception.js';
import { IdempotencyService } from '../common/idempotency/idempotency.service.js';
import { localDate } from '../common/local-date.js';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  type SelfBasis,
  selfBasis,
  selfLinks,
  unattributedPersons,
} from '../attendance-review/self-links.js';
import { linkedPersonId } from '../notifications/self-link.js';
import {
  assertReaches,
  assignmentCoveredSql,
  coverageFor,
  minorOkSql,
  nonSelf,
  openSql,
} from '../workforce/scope-coverage.js';
import { generatePin, type Pepper, PinHasher } from './kiosk-crypto.js';
import { kioskEligibility } from './kiosk-eligibility.js';

type Tx = Prisma.TransactionClient;

const NOT_FOUND = 'No attendance identity is available for this Person.';
const SELF_PIN =
  'You cannot manage your own kiosk PIN. Set your own PIN in My Attendance; another administrator handles anything else.';
const SELF_PIN_UNVERIFIED =
  'Your account link history cannot be verified, so you cannot manage kiosk PINs. An administrator must check the account link.';

/**
 * PR #56 final closure, review F2 (PERMISSIONS-AND-SCOPES §4: "PIN issuance to oneself —
 * refused"): administrative number, PIN, unlock, suspend and restore operations are never
 * performed on a Person the caller's account is, or was, linked to, nor by an account whose link
 * history cannot be verified (`self-links.ts`, D3 with history). Audited, no override.
 */
/**
 * Custom kiosk PINs (Owner decision 2026-12-30): only an Owner, organization-wide, may choose a
 * PIN for someone else (4 to 6 digits). Everyone else with PIN authority issues generated
 * six-digit PINs only. Audited; no override.
 */
function customPinRefusal(personId: string): AccessRefusal {
  return new AccessRefusal('FORBIDDEN', 'Only an Owner can set a custom kiosk PIN.', {
    action: 'access.denied',
    details: { required: ['OWNER'], where: 'custom_kiosk_pin' },
    subject: { type: 'workforce.person', id: personId },
  });
}

function isOwner(grants: readonly EffectiveGrant[]): boolean {
  return grants.some((g) => g.roleKey === 'OWNER' && g.scopeType === 'ORGANIZATION');
}

/**
 * What the idempotency record keeps for a custom PIN request: never the PIN, and never a plain
 * hash of it (a 4-digit PIN would be recovered from an unkeyed hash in 10,000 tries). A keyed
 * HMAC under the PIN pepper identifies "the same request" without revealing the PIN to anyone
 * who can read the database but not the server secrets.
 */
function idempotencyBody(pepper: Pepper, personId: string, body: IssuePinRequest): unknown {
  if (body.customPin === undefined) return { reason: body.reason };
  const digest = createHmac('sha256', pepper.key)
    .update(`custom-pin-request:${personId}:${body.customPin}`)
    .digest('hex');
  return { reason: body.reason, customPinDigest: digest };
}

function selfRefusal(personId: string, basis: SelfBasis): AccessRefusal {
  return new AccessRefusal('SELF_ENTRY', basis === 'unverified' ? SELF_PIN_UNVERIFIED : SELF_PIN, {
    action: 'access.denied',
    details: { required: ['attendance.manage_pins'], where: 'self_pin_administration', basis },
    subject: { type: 'workforce.person', id: personId },
  });
}

interface IdentityRow {
  person_id: string;
  attendance_number: string;
  pin_hash: string | null;
  pin_set_at: Date | null;
  pin_set_method: 'ADMIN_ISSUED' | 'SELF_SET' | null;
  suspended_at: Date | null;
  locked_until: Date | null;
  version: number;
}

/**
 * Attendance identities and PINs (P4-D3, P4-D4, P4-O1 option a; Owner decisions 4.2-Q3, 4.2-Q4;
 * API-CONTRACTS §4).
 *
 * **One boundary for every administrative operation** (4.2-Q3): `attendance.manage_pins`
 * covering EVERY open (current or upcoming) assignment of the Person, or ORGANIZATION scope; a
 * Person with no open assignment needs ORGANIZATION scope (an empty set never satisfies "every").
 * Age-protected Persons also need `workforce.read_minors` covering them. MFA follows the existing
 * rules of the mutation runner. Reads need coverage of one open assignment (or ORGANIZATION).
 * Anything the caller may not see is `404`, so the endpoint never confirms who has an identity.
 *
 * **Distinct operations** (P4-O1): reset (a new PIN; clears lockouts; never lifts a suspension),
 * temporary lockout (automatic), manual unlock (clears lockouts only), administrative suspension
 * and restoration (independent of lockouts and eligibility), and eligibility (derived at kiosk use
 * from assignments and policies, never stored).
 *
 * **Employee IDs** (4.2-Q4; Owner decisions ID-1 to ID-5): the attendance number is the
 * permanent employee ID, 5-10 digits, chosen when the workforce profile is created and never
 * generated. It is assigned and corrected through the people routes (`PeopleService`,
 * `employee-id.ts`), not here: PIN issue, reset, unlock, suspension and restoration never change
 * it. Reserved forever (never reassigned, even to the same Person, nor as a zero-equivalent).
 *
 * Lock order: access-control lock (shared) → the Person row `FOR UPDATE` → the identity row.
 */
@Injectable()
export class AttendanceIdentitiesService {
  private readonly hasher = new PinHasher();

  constructor(
    private readonly mutations: AccessMutations,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly mfa: MfaService,
    private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get(auth: AuthContext, personId: string): Promise<AttendanceIdentity> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        await this.authorize(tx, auth, grants, personId, 'read');
        return this.view(tx, personId);
      },
      { lock: 'shared' },
    );
  }

  /**
   * P4-D4: a random six-digit PIN, shown once; a replay is `409 REPLAY_NOT_ALLOWED` (never
   * stored). With `customPin` (Owner only; Owner decision 2026-12-30) the Owner's chosen 4- to
   * 6-digit PIN is stored instead and never echoed. Either way the previous PIN stops working at
   * once, lockouts are cleared and a suspension is kept; the employee ID never changes.
   */
  issuePin(
    auth: AuthContext,
    personId: string,
    body: IssuePinRequest,
    key: string | null,
  ): Promise<{ status: number; body: IssuePinResponse | IssueCustomPinResponse }> {
    const pepper = this.pepper();
    const custom = body.customPin;
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        await this.authorize(tx, auth, grants, personId, 'manage');
        if (custom !== undefined && !isOwner(grants)) throw customPinRefusal(personId);
        return this.idempotency.runSecret<IssuePinResponse | IssueCustomPinResponse>(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /attendance/identities/${personId}/pin`,
            body: idempotencyBody(pepper, personId, body),
          },
          async () => {
            const identity = await lockIdentity(tx, personId);
            if (!identity) throw numberRequired();
            if (custom !== undefined) {
              const rule = trivialPinReason(custom, identity.attendance_number);
              if (rule) {
                throw new AppException('VALIDATION_FAILED', {
                  errors: [{ location: 'body', path: 'customPin', code: 'custom', message: rule }],
                });
              }
            }
            const pin = custom ?? generatePin(identity.attendance_number);
            await this.storePin(tx, personId, pepper, pin, 'ADMIN_ISSUED', auth.user.id);
            await this.audit.record(
              {
                action: 'attendance.pin.issued',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'workforce.person', id: personId },
                reason: body.reason,
                // How the PIN was chosen; never the PIN, its length or any digest of it.
                details: { issuance: custom === undefined ? 'GENERATED' : 'CUSTOM' },
              },
              tx,
            );
            const view = await this.view(tx, personId);
            return custom === undefined
              ? { status: 200, body: { pin, identity: view } }
              : { status: 200, body: { pin: null, custom: true as const, identity: view } };
          },
        );
      },
      { lock: 'shared' },
    );
  }

  /** Manual unlock: clears the temporary lockouts only (never a suspension). */
  unlock(auth: AuthContext, personId: string, body: AttendanceIdentityActionRequest) {
    return this.change(auth, personId, body, 'unlock');
  }

  /** Administrative suspension: independent of lockouts, resets and eligibility. */
  suspend(auth: AuthContext, personId: string, body: AttendanceIdentityActionRequest) {
    return this.change(auth, personId, body, 'suspend');
  }

  /** Restoration lifts only the suspension; eligibility is still required at the kiosk. */
  restore(auth: AuthContext, personId: string, body: AttendanceIdentityActionRequest) {
    return this.change(auth, personId, body, 'restore');
  }

  private change(
    auth: AuthContext,
    personId: string,
    body: AttendanceIdentityActionRequest,
    op: 'unlock' | 'suspend' | 'restore',
  ): Promise<AttendanceIdentity> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        await this.authorize(tx, auth, grants, personId, 'manage');
        const identity = await lockIdentity(tx, personId);
        if (!identity) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
        const now = this.clock.now();
        if (op === 'unlock') {
          await tx.$executeRaw`
            UPDATE attendance_identities SET locked_until = NULL, lock_level = 0,
              failure_epoch_at = ${now}::timestamptz, updated_at = ${now}::timestamptz,
              version = version + 1
            WHERE person_id = ${personId}::uuid`;
          await tx.$executeRaw`
            UPDATE kiosk_person_device_locks SET consecutive_failures = 0, locked_until = NULL,
              updated_at = ${now}::timestamptz
            WHERE person_id = ${personId}::uuid`;
        } else if (op === 'suspend') {
          if (identity.suspended_at) {
            throw new AccessRefusal('CONFLICT', 'This PIN is already suspended.');
          }
          await tx.$executeRaw`
            UPDATE attendance_identities SET suspended_at = ${now}::timestamptz,
              suspended_by_id = ${auth.user.id}::uuid, updated_at = ${now}::timestamptz,
              version = version + 1
            WHERE person_id = ${personId}::uuid`;
          await tx.$executeRaw`DELETE FROM kiosk_interaction_tokens WHERE person_id = ${personId}::uuid`;
        } else {
          if (!identity.suspended_at)
            throw new AccessRefusal('CONFLICT', 'This PIN is not suspended.');
          await tx.$executeRaw`
            UPDATE attendance_identities SET suspended_at = NULL, suspended_by_id = NULL,
              updated_at = ${now}::timestamptz, version = version + 1
            WHERE person_id = ${personId}::uuid`;
        }
        await this.audit.record(
          {
            action: `attendance.pin.${op === 'unlock' ? 'unlocked' : op === 'suspend' ? 'suspended' : 'restored'}`,
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'workforce.person', id: personId },
            reason: body.reason,
          },
          tx,
        );
        return this.view(tx, personId);
      },
      { lock: 'shared' },
    );
  }

  /**
   * P4-D4 self-service (review F15): the caller's linked Person sets their own PIN with the
   * current password and a fresh TOTP code verified in this request. Clears lockouts like any
   * reset; never lifts an administrative suspension.
   */
  async setOwnPin(auth: AuthContext, body: SetOwnPinRequest): Promise<SetOwnPinResponse> {
    const pepper = this.pepper();
    // Patterns that need no lookup are refused before step-up (no password or code is spent).
    const generic = trivialPinReason(body.newPin, null);
    if (generic) {
      throw new AppException('VALIDATION_FAILED', {
        errors: [{ location: 'body', path: 'newPin', code: 'custom', message: generic }],
      });
    }
    return this.mfa.withStepUp(
      auth,
      { currentPassword: body.currentPassword, code: body.totpCode },
      'kiosk_pin_self_set',
      async (tx) => {
        const personId = await linkedPersonId(tx, auth.user.id);
        if (personId === null) {
          throw new AppException('NOT_FOUND', {
            detail: 'Your account is not linked to a Person.',
          });
        }
        // FOR NO KEY UPDATE (Batch 4.3A re-review): serializes with capture, Phase 2 and other
        // identity administration, but not with the key-share lock that an identification's
        // inserts referencing this Person take after locking the identity (no deadlock).
        await tx.$executeRaw`SELECT 1 FROM persons WHERE id = ${personId}::uuid FOR NO KEY UPDATE`;
        const identity = await lockIdentity(tx, personId);
        if (!identity) throw numberRequired();
        const reason = trivialPinReason(body.newPin, identity.attendance_number);
        if (reason) {
          throw new AppException('VALIDATION_FAILED', {
            errors: [{ location: 'body', path: 'newPin', code: 'custom', message: reason }],
          });
        }
        const at = await this.storePin(tx, personId, pepper, body.newPin, 'SELF_SET', auth.user.id);
        await this.audit.record(
          {
            action: 'attendance.pin.self_set',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'workforce.person', id: personId },
          },
          tx,
        );
        return { attendanceNumber: identity.attendance_number, pinSetAt: at.toISOString() };
      },
    );
  }

  private pepper(): Pepper {
    const pepper = this.config.kiosk.pepper;
    if (!pepper) {
      throw new AppException('SERVICE_UNAVAILABLE', {
        detail: 'Kiosk PINs are not configured on this server.',
      });
    }
    return pepper;
  }

  /** A new PIN: version + 1, lockouts cleared, open interactions ended, suspension kept. */
  private async storePin(
    tx: Tx,
    personId: string,
    pepper: Pepper,
    pin: string,
    method: 'ADMIN_ISSUED' | 'SELF_SET',
    userId: string,
  ): Promise<Date> {
    const hash = await this.hasher.hash(pepper, personId, pin);
    const now = this.clock.now();
    await tx.$executeRaw`
      UPDATE attendance_identities SET pin_hash = ${hash}, pin_pepper_version = ${pepper.version},
        pin_version = pin_version + 1, pin_set_at = ${now}::timestamptz,
        pin_set_by_id = ${userId}::uuid, pin_set_method = ${method}::attendance_pin_method,
        locked_until = NULL, lock_level = 0, failure_epoch_at = ${now}::timestamptz,
        updated_at = ${now}::timestamptz, version = version + 1
      WHERE person_id = ${personId}::uuid`;
    await tx.$executeRaw`
      UPDATE kiosk_person_device_locks SET consecutive_failures = 0, locked_until = NULL,
        updated_at = ${now}::timestamptz
      WHERE person_id = ${personId}::uuid`;
    await tx.$executeRaw`DELETE FROM kiosk_interaction_tokens WHERE person_id = ${personId}::uuid`;
    return now;
  }

  /**
   * 4.2-Q3 boundary. Also locks the Person row (CONCURRENCY §3 (4)) so the assignment set the
   * check saw cannot change under it once Phase 2 assignment writes take the Person lock (P4-D30,
   * Batch 4.3).
   */
  private async authorize(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    personId: string,
    mode: 'read' | 'manage',
  ): Promise<void> {
    // The current link is refused first (it concerns the caller's own Person: nothing to hide).
    if (
      mode === 'manage' &&
      typeof auth.user.personId === 'string' &&
      auth.user.personId.toLowerCase() === personId.toLowerCase()
    ) {
      throw selfRefusal(personId, 'current');
    }
    await this.authorizeCoverage(tx, auth, grants, personId, mode);
    if (mode === 'read') return;
    // After the Person is shown reachable and fully covered (a refusal never reveals a Person the
    // caller cannot see), under the shared access lock that link changes take exclusively.
    const basis = selfBasis(
      await selfLinks(tx, auth.user.id),
      personId,
      await unattributedPersons(tx, [personId]),
    );
    if (basis !== null) throw selfRefusal(personId, basis);
  }

  private async authorizeCoverage(
    tx: Tx,
    auth: AuthContext,
    grants: readonly EffectiveGrant[],
    personId: string,
    mode: 'read' | 'manage',
  ): Promise<void> {
    const today = await this.today(tx);
    const cov = await coverageFor(tx, auth.user.id, nonSelf(grants), [
      'attendance.manage_pins',
      'workforce.read_minors',
    ] as const);
    const pins = cov['attendance.manage_pins'];
    assertReaches(pins, 'attendance.manage_pins', 'attendance_identity');
    const people = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT ${minorOkSql(cov['workforce.read_minors'], Prisma.raw('p.id'), today)} AS ok
      FROM persons p WHERE p.id = ${personId}::uuid AND p.status <> 'MERGED'
      FOR NO KEY UPDATE OF p`; // not FOR UPDATE: see the self-set path (no deadlock with identify)
    if (!people[0] || people[0].ok !== true) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    if (pins.org) return;
    const open = await tx.$queryRaw<{ covered: boolean }[]>`
      SELECT ${assignmentCoveredSql(pins, 'a', today)} AS covered
      FROM assignments a WHERE a.person_id = ${personId}::uuid AND ${openSql('a', today)}`;
    const covered = open.filter((a) => a.covered).length;
    if (covered === 0) throw new AccessRefusal('NOT_FOUND', NOT_FOUND);
    if (mode === 'manage' && covered < open.length) {
      throw new AccessRefusal(
        'FORBIDDEN',
        'This Person has assignments outside your authority. A kiosk PIN works for all of them, so it needs PIN authority over every current assignment, or organization-wide.',
        {
          action: 'access.denied',
          details: {
            required: ['attendance.manage_pins'],
            where: 'attendance_identity_all_assignments',
          },
          subject: { type: 'workforce.person', id: personId },
        },
      );
    }
  }

  private async today(tx: Tx): Promise<string> {
    const org = await tx.$queryRaw<{ tz: string }[]>`
      SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
    return localDate(this.clock.now(), org[0]?.tz ?? 'America/Toronto');
  }

  private async view(tx: Tx, personId: string): Promise<AttendanceIdentity> {
    const now = this.clock.now();
    const rows = await tx.$queryRaw<(IdentityRow & { device_locks: bigint })[]>`
      SELECT i.person_id, i.attendance_number, i.pin_hash, i.pin_set_at,
             i.pin_set_method::text AS pin_set_method, i.suspended_at, i.locked_until, i.version,
             (SELECT count(*) FROM kiosk_person_device_locks l
              WHERE l.person_id = i.person_id AND l.locked_until > ${now}::timestamptz) AS device_locks
      FROM attendance_identities i WHERE i.person_id = ${personId}::uuid`;
    const eligibility = await kioskEligibility(tx, personId, now);
    const r = rows[0];
    return {
      personId,
      attendanceNumber: r?.attendance_number ?? null,
      pinSet: r?.pin_hash !== undefined && r.pin_hash !== null,
      pinSetAt: r?.pin_set_at?.toISOString() ?? null,
      pinSetMethod: r?.pin_set_method ?? null,
      suspended: r?.suspended_at !== undefined && r.suspended_at !== null,
      suspendedAt: r?.suspended_at?.toISOString() ?? null,
      lockedUntil: r?.locked_until && r.locked_until > now ? r.locked_until.toISOString() : null,
      deviceLocks: Number(r?.device_locks ?? 0),
      eligibility: eligibility.eligible ? 'ELIGIBLE' : 'NOT_ELIGIBLE',
      version: r?.version ?? null,
    };
  }
}

function numberRequired(): AppException {
  return new AppException('ATTENDANCE_NUMBER_REQUIRED', {
    detail:
      'This person has no employee ID yet. Someone who manages workforce profiles must assign one before a PIN can be set.',
  });
}

async function lockIdentity(tx: Tx, personId: string): Promise<IdentityRow | null> {
  const rows = await tx.$queryRaw<IdentityRow[]>`
    SELECT person_id, attendance_number, pin_hash, pin_set_at, pin_set_method::text AS pin_set_method,
           suspended_at, locked_until, version
    FROM attendance_identities WHERE person_id = ${personId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}
