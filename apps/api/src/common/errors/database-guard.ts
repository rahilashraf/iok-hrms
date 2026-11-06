/**
 * Recognizes a refusal raised by one of our own database guard triggers (SQLSTATE 23514 with
 * the trigger's exact message), so a service can answer `409 CONFLICT` instead of `500`.
 *
 * Used where the API's own check and the trigger can legitimately disagree for an instant: the
 * API computes "today" from its clock inside the transaction, while `organization_today()` uses
 * the transaction start time (`now()`). Across Toronto midnight the API may already see an
 * assignment as ended while the database still sees it as open; the trigger then refuses and
 * nothing is committed. Any other database error is left alone (it stays a `500`).
 */
export function isDatabaseGuardRefusal(err: unknown, messages: readonly string[]): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const meta = (err as { meta?: unknown }).meta;
  if (typeof meta !== 'object' || meta === null) return false;
  const adapter = (meta as { driverAdapterError?: unknown }).driverAdapterError;
  if (typeof adapter !== 'object' || adapter === null) return false;
  const cause = (adapter as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) return false;
  const { code, message } = cause as { code?: unknown; message?: unknown };
  return code === '23514' && typeof message === 'string' && messages.includes(message);
}

/**
 * Runs a status change and turns the named guard refusals into `refusal()` (a `409`). The
 * transaction is aborted either way; nothing is committed.
 */
export async function withDatabaseGuard<T>(
  work: Promise<T>,
  messages: readonly string[],
  refusal: () => Error,
): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (isDatabaseGuardRefusal(err, messages)) throw refusal();
    throw err;
  }
}

/**
 * Guard messages that depend on "today" (migrations 20261107120000_engagements_assignments and
 * 20261109120000_supervision_oversight).
 */
export const OPEN_WORK_GUARDS = {
  program: [
    'program has current or upcoming assignments',
    'program has current or upcoming oversight',
  ],
  position: ['position has current or upcoming assignments'],
  workLocation: ['work location has current or upcoming assignments'],
  person: [
    'person has current or upcoming engagements',
    'person has current or upcoming supervision or oversight',
  ],
} as const;

/**
 * Batch 2.8 review (Q3; migration 20261111120000_anchor_deactivation_guard): a Person anchoring
 * unrevoked ASSIGNED_PEOPLE grants cannot leave ACTIVE status. Not day-dependent.
 */
export const ANCHOR_GRANT_GUARD = ['person anchors unrevoked ASSIGNED_PEOPLE grants'] as const;

/** The day changed between the API's check and the database's (Toronto midnight). */
export const DAY_BOUNDARY_RETRY =
  'still has current or upcoming work as of the start of this request (the day changed while it was processed). Try again.';
