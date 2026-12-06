import { randomInt } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AssignAttendanceNumberRequest,
  type AttendanceIdentity,
  type AttendanceIdentityActionRequest,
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
import { generatePin, type Pepper, PinHasher, randomAttendanceNumber } from './kiosk-crypto.js';
import { kioskEligibility } from './kiosk-eligibility.js';

type Tx = Prisma.TransactionClient;

const NOT_FOUND = 'No attendance identity is available for this Person.';
const STALE = 'The record was changed by someone else. Reload it and try again.';
const NUMBER_SPACE = 100_000;
const SELF_PIN =
  'You cannot manage your own attendance number or PIN. Set your own PIN in My Attendance; another administrator handles anything else.';
const SELF_PIN_UNVERIFIED =
  'Your account link history cannot be verified, so you cannot manage attendance numbers or PINs. An administrator must check the account link.';

/**
 * PR #56 final closure, review F2 (PERMISSIONS-AND-SCOPES §4: "PIN issuance to oneself —
 * refused"): administrative number, PIN, unlock, suspend and restore operations are never
 * performed on a Person the caller's account is, or was, linked to, nor by an account whose link
 * history cannot be verified (`self-links.ts`, D3 with history). Audited, no override.
 */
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
 * **Numbers** (4.2-Q4): five digits, random by default; reserved forever (a retired number is never
 * reassigned, even to the same Person). A change ends outstanding interactions and leaves
 * suspension and lockouts (keyed by Person) as they were.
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

  assignNumber(
    auth: AuthContext,
    personId: string,
    body: AssignAttendanceNumberRequest,
  ): Promise<AttendanceIdentity> {
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        await this.authorize(tx, auth, grants, personId, 'manage');
        const current = await lockIdentity(tx, personId);
        if (current && body.version !== current.version) {
          throw new AccessRefusal('CONFLICT', STALE);
        }
        const now = this.clock.now();
        if (current) {
          // Retire first (one live number per Person); a failed reservation rolls this back.
          await tx.$executeRaw`
            UPDATE attendance_number_reservations SET retired_at = ${now}::timestamptz
            WHERE attendance_number = ${current.attendance_number} AND retired_at IS NULL`;
        }
        const number = await reserveNumber(tx, personId, body.attendanceNumber ?? null, now);
        if (current) {
          await tx.$executeRaw`
            UPDATE attendance_identities SET attendance_number = ${number},
              updated_at = ${now}::timestamptz, version = version + 1
            WHERE person_id = ${personId}::uuid`;
          // A new number ends open interactions; suspension and lockouts are kept (keyed by Person).
          await tx.$executeRaw`DELETE FROM kiosk_interaction_tokens WHERE person_id = ${personId}::uuid`;
        } else {
          await tx.$executeRaw`
            INSERT INTO attendance_identities (person_id, attendance_number, failure_epoch_at,
                                               created_at, updated_at)
            VALUES (${personId}::uuid, ${number}, ${now}::timestamptz, ${now}::timestamptz,
                    ${now}::timestamptz)`;
        }
        await this.audit.record(
          {
            action: current
              ? 'attendance.identity.number_changed'
              : 'attendance.identity.number_assigned',
            actor: { type: 'USER', userId: auth.user.id },
            subject: { type: 'workforce.person', id: personId },
            reason: body.reason,
            details: { chosen: body.attendanceNumber !== undefined ? 'MANUAL' : 'RANDOM' },
          },
          tx,
        );
        return this.view(tx, personId);
      },
      { lock: 'shared' },
    );
  }

  /** P4-D4: a random PIN, shown once; a replay is `409 REPLAY_NOT_ALLOWED` (never stored). */
  issuePin(
    auth: AuthContext,
    personId: string,
    body: AttendanceIdentityActionRequest,
    key: string | null,
  ): Promise<{ status: number; body: IssuePinResponse }> {
    const pepper = this.pepper();
    return this.mutations.run(
      auth,
      [],
      async (tx, grants) => {
        await this.authorize(tx, auth, grants, personId, 'manage');
        return this.idempotency.runSecret(
          tx,
          {
            actorUserId: auth.user.id,
            key,
            scope: `POST /attendance/identities/${personId}/pin`,
            body,
          },
          async () => {
            const identity = await lockIdentity(tx, personId);
            if (!identity) throw numberRequired();
            const pin = generatePin(identity.attendance_number);
            await this.storePin(tx, personId, pepper, pin, 'ADMIN_ISSUED', auth.user.id);
            await this.audit.record(
              {
                action: 'attendance.pin.issued',
                actor: { type: 'USER', userId: auth.user.id },
                subject: { type: 'workforce.person', id: personId },
                reason: body.reason,
              },
              tx,
            );
            return { status: 200, body: { pin, identity: await this.view(tx, personId) } };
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
    detail: 'Assign an attendance number before setting a PIN.',
  });
}

async function lockIdentity(tx: Tx, personId: string): Promise<IdentityRow | null> {
  const rows = await tx.$queryRaw<IdentityRow[]>`
    SELECT person_id, attendance_number, pin_hash, pin_set_at, pin_set_method::text AS pin_set_method,
           suspended_at, locked_until, version
    FROM attendance_identities WHERE person_id = ${personId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

/**
 * 4.2-Q4: reserve a number for the Person. A requested number must never have been reserved;
 * otherwise a cryptographically random unused one. Concurrent reservations of one number: the
 * primary key admits one (`ON CONFLICT DO NOTHING`, no aborted transaction).
 */
async function reserveNumber(
  tx: Tx,
  personId: string,
  requested: string | null,
  now: Date,
): Promise<string> {
  const tryReserve = async (n: string) =>
    (
      await tx.$queryRaw<{ n: string }[]>`
        INSERT INTO attendance_number_reservations (attendance_number, person_id, reserved_at)
        VALUES (${n}, ${personId}::uuid, ${now}::timestamptz)
        ON CONFLICT DO NOTHING RETURNING attendance_number AS n`
    ).length === 1;
  if (requested !== null) {
    if (await tryReserve(requested)) return requested;
    throw new AppException('ATTENDANCE_NUMBER_UNAVAILABLE', {
      detail:
        'That attendance number is in use or was used before. Choose another, or let the system pick one.',
    });
  }
  for (let i = 0; i < 20; i += 1) {
    const n = randomAttendanceNumber();
    if (await tryReserve(n)) return n;
  }
  // Dense space: pick uniformly among the free numbers (still `crypto.randomInt`).
  for (let i = 0; i < 5; i += 1) {
    const used = Number(
      (
        await tx.$queryRaw<
          { n: bigint }[]
        >`SELECT count(*) AS n FROM attendance_number_reservations`
      )[0]?.n ?? 0,
    );
    if (used >= NUMBER_SPACE) break;
    const offset = randomInt(NUMBER_SPACE - used);
    const free = await tx.$queryRaw<{ n: string }[]>`
      SELECT lpad(g::text, 5, '0') AS n FROM generate_series(0, ${NUMBER_SPACE - 1}) g
      WHERE NOT EXISTS (SELECT 1 FROM attendance_number_reservations r
                        WHERE r.attendance_number = lpad(g::text, 5, '0'))
      ORDER BY g OFFSET ${offset} LIMIT 1`;
    if (free[0] && (await tryReserve(free[0].n))) return free[0].n;
  }
  throw new AppException('ATTENDANCE_NUMBER_EXHAUSTED', {
    detail: 'Every five-digit attendance number has been used. Contact the Owner.',
  });
}
