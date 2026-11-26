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
 * The management that governs a check made outside a publication (approving an overlap,
 * staging a substitute, confirming coverage, publishing a successor duty) for the slot `slot`:
 * ORGANIZATION when EITHER the working or the published management is ORGANIZATION, so neither
 * an unpublished promotion (a safeguarding reclassification) nor an unpublished demotion
 * loosens an organization-level restriction before the slot is published. With
 * `requirePublished`, a slot with no valid published revision is ORGANIZATION too (PB9: the
 * duties concerned are published, so their slot must be).
 *
 * SQL boolean: the slot `slot` (not NULL) needs organization-level authority.
 */
export function slotNeedsOrganizationSql(
  slot: Prisma.Sql,
  options: { readonly requirePublished?: boolean } = {},
): Prisma.Sql {
  const unknownPublished = options.requirePublished
    ? Prisma.sql`OR wr.management IS NULL OR wr.status = 'CANCELLED'`
    : Prisma.sql``;
  return Prisma.sql`EXISTS (SELECT 1 FROM responsibility_slots ws
    LEFT JOIN responsibility_slot_revisions wr
      ON wr.slot_id = ws.id AND wr.revision = ws.published_revision
    WHERE ws.id = ${slot}
      AND (ws.management = 'ORGANIZATION' OR wr.management = 'ORGANIZATION' ${unknownPublished}))`;
}
