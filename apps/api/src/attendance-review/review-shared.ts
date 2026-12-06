import type { Prisma } from '../generated/prisma/client.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/** D3: nobody reviews their own attendance (no override). */
export const SELF_REVIEW =
  'You cannot review your own attendance. Another authorized person must review it.';

/** PERMISSIONS-AND-SCOPES §4: a correction request is never decided by its requester. */
export const SELF_DECISION =
  'You cannot decide on your own correction request. Another authorized person must decide it.';

/** The organization time zone (the singleton row; the documented default otherwise). */
export async function organizationTimeZone(reader: Reader): Promise<string> {
  const rows = await reader.$queryRaw<{ tz: string }[]>`
    SELECT coalesce((SELECT timezone FROM organizations LIMIT 1), 'America/Toronto') AS tz`;
  return rows[0]?.tz ?? 'America/Toronto';
}

/** A read refused for lack of reach; audited after its read-only transaction ends. */
export class DeniedRead extends Error {
  constructor(
    readonly permission: string,
    readonly where: string,
  ) {
    super('denied');
    this.name = 'DeniedRead';
  }
}
