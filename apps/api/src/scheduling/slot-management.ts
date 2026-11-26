import { Prisma } from '../generated/prisma/client.js';

/**
 * Batch 4.5B-1 (PB8, PB9): which responsibility-slot management a check reads.
 *
 * A slot carries a WORKING management (`responsibility_slots.management`, changed by a timetable
 * save or a safeguarding reclassification, and unpublished until its slot is published) and a
 * PUBLISHED one (the management of `responsibility_slot_revisions` at `published_revision`).
 * Authorization that is in force follows the published state only; an unpublished draft never
 * changes it.
 *
 * - `WORKING`: the working management (draft views and the WORKING overlap list only).
 * - `PUBLISHED`: the published revision's management. A slot without a valid published revision
 *   (none, or a CANCELLED one) has no known management: `NULL` (PB9, fail closed).
 * - `POST_PUBLICATION`: what a publication of `slots` would leave: the working management of the
 *   slots it publishes, the published management (as above) of every other slot.
 *
 * The SQL is a scalar `'PROGRAM' | 'ORGANIZATION' | NULL` for the slot id `slot` (NULL also when
 * `slot` is NULL; callers test the slot id first).
 */
export type SlotManagementView =
  | { readonly kind: 'WORKING' }
  | { readonly kind: 'PUBLISHED' }
  | { readonly kind: 'POST_PUBLICATION'; readonly slots: readonly string[] };

export function slotManagementSql(slot: Prisma.Sql, view: SlotManagementView): Prisma.Sql {
  if (view.kind === 'WORKING') {
    return Prisma.sql`(SELECT ws.management::text FROM responsibility_slots ws WHERE ws.id = ${slot})`;
  }
  const published = Prisma.sql`(CASE WHEN wr.status <> 'CANCELLED' THEN wr.management::text END)`;
  const value =
    view.kind === 'PUBLISHED'
      ? published
      : Prisma.sql`(CASE WHEN ws.id = ANY(${[...view.slots]}::uuid[]) THEN ws.management::text
                         ELSE ${published} END)`;
  return Prisma.sql`(SELECT ${value} FROM responsibility_slots ws
    LEFT JOIN responsibility_slot_revisions wr
      ON wr.slot_id = ws.id AND wr.revision = ws.published_revision
    WHERE ws.id = ${slot})`;
}

/**
 * Batch 4.5B-1 (PB11): the slot `ws` (joined to its published revision `wr`) has no valid
 * published management although it should: its published revision is missing or CANCELLED, and
 * it is not a never-published DRAFT slot without any published duty (the one state in which only
 * a working management exists, consistently). Fail closed.
 */
const INCONSISTENT_PUBLISHED = Prisma.sql`((wr.management IS NULL OR wr.status = 'CANCELLED')
  AND NOT (ws.status = 'DRAFT' AND ws.published_revision IS NULL
           AND NOT EXISTS (SELECT 1 FROM shift_occurrences wo
                           WHERE wo.slot_id = ws.id AND wo.published_revision IS NOT NULL)))`;

/**
 * The management that governs a check made outside a publication (approving an overlap,
 * staging a substitute, confirming coverage, publishing a successor duty, managing coverage or
 * resolving a workforce impact) for the slot `slot`: ORGANIZATION when EITHER the working or the
 * published management is ORGANIZATION, so neither an unpublished promotion (a safeguarding
 * reclassification) nor an unpublished demotion loosens an organization-level restriction before
 * the slot is published.
 *
 * - `requirePublished` (PB9): any slot without a valid published revision is ORGANIZATION too
 *   (the duties concerned are published, so their slot must be).
 * - `failClosed` (PB11): an inconsistent slot ({@link INCONSISTENT_PUBLISHED}) is ORGANIZATION.
 *
 * SQL boolean: the slot `slot` (not NULL) needs organization-level authority.
 */
export function slotNeedsOrganizationSql(
  slot: Prisma.Sql,
  options: { readonly requirePublished?: boolean; readonly failClosed?: boolean } = {},
): Prisma.Sql {
  const unknownPublished = options.requirePublished
    ? Prisma.sql`OR wr.management IS NULL OR wr.status = 'CANCELLED'`
    : options.failClosed
      ? Prisma.sql`OR ${INCONSISTENT_PUBLISHED}`
      : Prisma.sql``;
  return Prisma.sql`EXISTS (SELECT 1 FROM responsibility_slots ws
    LEFT JOIN responsibility_slot_revisions wr
      ON wr.slot_id = ws.id AND wr.revision = ws.published_revision
    WHERE ws.id = ${slot}
      AND (ws.management = 'ORGANIZATION' OR wr.management = 'ORGANIZATION' ${unknownPublished}))`;
}

/**
 * Batch 4.5B-1 (PB11, R-M3): an age-protected Person may be a substitute only on a duty of a slot
 * that is organization-managed in EVERY applicable state: the working management AND the valid
 * published one (a never-published DRAFT slot without published duties has only the working
 * one). Stricter than, and independent of, the management permission
 * ({@link slotNeedsOrganizationSql}): neither an unpublished promotion nor an unpublished demotion
 * admits a protected substitute, and an inconsistent slot admits none.
 *
 * SQL boolean: the slot `slot` (not NULL) admits a protected substitute.
 */
export function slotAdmitsProtectedSql(slot: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`EXISTS (SELECT 1 FROM responsibility_slots ws
    LEFT JOIN responsibility_slot_revisions wr
      ON wr.slot_id = ws.id AND wr.revision = ws.published_revision
    WHERE ws.id = ${slot} AND ws.management = 'ORGANIZATION'
      AND ((wr.management = 'ORGANIZATION' AND wr.status <> 'CANCELLED')
           OR (ws.status = 'DRAFT' AND ws.published_revision IS NULL
               AND NOT EXISTS (SELECT 1 FROM shift_occurrences wo
                               WHERE wo.slot_id = ws.id AND wo.published_revision IS NOT NULL))))`;
}
