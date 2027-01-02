import { randomUUID } from 'node:crypto';
import { db } from './fixtures';
import { addDays, type Signed, today } from './scoped-world';

/**
 * Shared synthetic TIMED attendance policy for the browser suites that need one in force today
 * (kiosk-world, attendance-world).
 *
 * The API only accepts policies that take effect from tomorrow (P4-D34), so the rows are fixture
 * inserts through the database's own append-only guards. The database also refuses (at commit) a
 * policy revision whose first day is on or before any recorded attendance event unless a
 * recalculation created it (D-1). Each suite therefore cannot create its own backdated policy once
 * an earlier suite in the same run has recorded attendance. Instead, the first call in a run
 * creates every variant below (before any suite records attendance) and later calls reuse them,
 * adding only their own bindings, which that check does not cover. The disposable e2e database is
 * recreated for every run (e2e/prepare-db.ts).
 */
/**
 * `CORRECTIONS_ON_GRACE` (Phase 4.8 F2): as CORRECTIONS_ON, with 5-minute late/early grace.
 * `F4_RECALC` (Phase 4.8 F4): the same rules as CORRECTIONS_ON, as a separate policy bound only to
 * the F4 suite's own assignments, so the suite's historical recalculation re-derives no other
 * suite's attendance. Never the organization default.
 */
/**
 * `PRESENCE_30_10` (Imam PRESENCE exception): a PRESENCE policy with the Owner's initial window,
 * 30 minutes before and 10 after the scheduled start. Bound only to the Imam suite's own
 * assignments; never the organization default.
 */
export type TimedPolicyVariant =
  'CORRECTIONS_OFF' | 'CORRECTIONS_ON' | 'CORRECTIONS_ON_GRACE' | 'F4_RECALC' | 'PRESENCE_30_10';

function rules(variant: TimedPolicyVariant) {
  if (variant === 'PRESENCE_30_10') {
    return {
      rounding: 'NONE',
      approval: { required: true, blockingExceptionTypes: [] },
      corrections: { employeeRequestsEnabled: false },
      recordingMethods: ['KIOSK'],
      kioskActions: ['PRESENCE'],
      presence: {
        windowBeforeMinutes: 30,
        windowAfterMinutes: 10,
        outsideWindow: 'FLAG',
        unscheduled: 'FLAG',
        notConfirmedException: true,
      },
    };
  }
  return {
    rounding: 'NONE',
    approval: { required: true, blockingExceptionTypes: [] },
    corrections: { employeeRequestsEnabled: variant !== 'CORRECTIONS_OFF' },
    recordingMethods: ['KIOSK', 'MANUAL'],
    kioskActions: ['CLOCK', 'BREAK'],
    timed: {
      graceLateMinutes: variant === 'CORRECTIONS_ON_GRACE' ? 5 : null,
      graceEarlyDepartureMinutes: variant === 'CORRECTIONS_ON_GRACE' ? 5 : null,
      earlyArrival: 'UNSCHEDULED',
      unscheduledTimed: 'FLAG',
    },
    breaks: { kioskBreaksEnabled: true, classification: 'UNPAID' },
    session: { maxSessionMinutes: 960, longSessionMinutes: null, requiredBreaks: [] },
  };
}

const VARIANTS: readonly TimedPolicyVariant[] = [
  'CORRECTIONS_OFF',
  'CORRECTIONS_ON',
  'CORRECTIONS_ON_GRACE',
  'F4_RECALC',
  'PRESENCE_30_10',
];
export const policyName = (variant: TimedPolicyVariant) =>
  `Synthetic e2e ${variant === 'PRESENCE_30_10' ? 'PRESENCE' : 'TIMED'} policy (${variant})`;
/** Fixed for the run: the policy covers the 30 days before the run started. */
const FROM = addDays(today, -30);
/** Arbitrary constant key that serializes fixture policy creation within the e2e database. */
const LOCK_KEY = 48_01_0001;

/**
 * Binds the shared synthetic policy of `variant` to each assignment (from 30 days ago), and to the
 * organization unless it already has an open default: a new session takes its maximum length from
 * the ORGANIZATION default (4.3-Q3: no default is invented). Binding rows are append-only, so that
 * default stays for the rest of the run.
 */
export async function bindSyntheticTimedPolicy(
  owner: Signed,
  variant: TimedPolicyVariant,
  assignmentIds: readonly string[],
): Promise<void> {
  const client = await db().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    const ids = new Map<TimedPolicyVariant, string>();
    for (const v of VARIANTS) {
      const found = await client.query<{ id: string }>(
        `SELECT id FROM attendance_policies WHERE name = $1`,
        [policyName(v)],
      );
      let id = found.rows[0]?.id;
      if (!id) {
        id = randomUUID();
        await client.query(
          `INSERT INTO attendance_policies (id, name, created_by_id) VALUES ($1, $2, $3)`,
          [id, policyName(v), owner.account.id],
        );
        await client.query(
          `INSERT INTO attendance_policy_revisions
             (id, policy_id, revision, effective_from, mode, rules, reason, created_by_id)
           VALUES ($1, $2, 1, $3::date, $4::attendance_mode, $5::jsonb, 'Synthetic e2e fixture', $6)`,
          [
            randomUUID(),
            id,
            FROM,
            v === 'PRESENCE_30_10' ? 'PRESENCE' : 'TIMED',
            JSON.stringify(rules(v)),
            owner.account.id,
          ],
        );
      }
      ids.set(v, id);
    }
    const policyId = ids.get(variant);
    if (!policyId) throw new Error(`no synthetic policy for ${variant}`);

    for (const assignmentId of assignmentIds) {
      await client.query(
        `INSERT INTO attendance_policy_bindings
           (id, binding_key, policy_id, level, target_id, effective_from, reason, created_by_id)
         VALUES ($1, $2, $3, 'ASSIGNMENT', $4, $5::date, 'Synthetic e2e fixture', $6)`,
        [randomUUID(), randomUUID(), policyId, assignmentId, FROM, owner.account.id],
      );
    }
    const org = await client.query<{ id: string }>('SELECT id FROM organizations LIMIT 1');
    const orgId = org.rows[0]?.id;
    if (!orgId) throw new Error('the e2e database has no organization row');
    const existing = await client.query(
      `SELECT 1 FROM attendance_policy_bindings
       WHERE level = 'ORGANIZATION' AND target_id = $1 AND effective_to IS NULL`,
      [orgId],
    );
    // The grace, F4 and PRESENCE variants are never the organization default (other specs rely on
    // no grace; F4 recalculates its own policy; a new session takes its maximum length from a
    // TIMED default).
    const defaultId =
      variant === 'CORRECTIONS_ON_GRACE' || variant === 'F4_RECALC' || variant === 'PRESENCE_30_10'
        ? ids.get('CORRECTIONS_ON')
        : policyId;
    if (existing.rowCount === 0) {
      await client.query(
        `INSERT INTO attendance_policy_bindings
           (id, binding_key, policy_id, level, target_id, effective_from, reason, created_by_id)
         VALUES ($1, $2, $3, 'ORGANIZATION', $4, $5::date, 'Synthetic e2e fixture', $6)`,
        [randomUUID(), randomUUID(), defaultId, orgId, FROM, owner.account.id],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
