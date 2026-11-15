import type { Prisma } from '../generated/prisma/client.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * The Person currently linked to the account, read in the caller's transaction (never the value
 * cached at authentication): the Phase 2 `/me` pattern (`SelfService`), so unlinking or
 * relinking takes effect on the next request (S38). Callers run it inside `AccessMutations.run`
 * with the shared access lock, which serializes with link changes.
 */
export async function linkedPersonId(reader: Reader, userId: string): Promise<string | null> {
  const rows = await reader.$queryRaw<{ person_id: string | null }[]>`
    SELECT person_id FROM users WHERE id = ${userId}::uuid`;
  return rows[0]?.person_id ?? null;
}

export const NOT_LINKED = 'No person is linked to your account.';
