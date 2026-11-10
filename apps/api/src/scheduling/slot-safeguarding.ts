import type { SlotResolution } from '@iok/contracts';
import { AccessRefusal } from '../access/access-mutation.js';
import type { AuthContext } from '../auth/auth-context.js';
import type { AuditService } from '../audit/audit.service.js';
import { getRequestContext } from '../common/context/request-context.js';
import { AppException } from '../common/errors/app-exception.js';
import { redactFreeText } from '../common/redaction.js';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/**
 * Batch 3.1B, owner decision RM3-A (SM4): a Phase 2 age correction that makes a Person
 * age-protected must not leave them holding future program-managed responsibility slots
 * (where program managers could not see them, reopening the R-M3 signal).
 *
 * The two Phase 2 paths that can make a Person protected (age reclassification, and a
 * date-of-birth change in the protected details) call {@link resolveSlotsForProtection} in
 * their own transaction, with the Person row already locked `FOR UPDATE`. Without an explicit
 * resolution the correction is refused (`409 SLOT_CLASSIFICATION_REQUIRED`) and nothing
 * changes; with `CLASSIFY_ORGANIZATION` the affected slots are classified organization-managed
 * in the same transaction (slot revisions and audit events naming the correction), never
 * silently and never because of their holders alone. The database refuses the end state at
 * commit whatever the path (`person_slot_protection_check`, migration
 * `20261119120000_slot_protection_corrections`).
 *
 * Lock order: the Person row (Phase 2 path) → these slots `FOR UPDATE`, ascending; the
 * timetable takes Persons before slots too, so no cycle.
 */
export const SLOT_CLASSIFICATION_REQUIRED_DETAIL =
  'This person holds future program-managed Salah slots, which an age-protected person may not hold. ' +
  'Resend with slotResolution CLASSIFY_ORGANIZATION to classify those slots as organization-managed in the same change, ' +
  'or ask an organization-wide schedule manager to classify them first. Nothing was changed.';

/** Future, live, program-managed slots in which the Person holds a live duty (by DB time). */
export async function affectedProgramSlots(tx: Tx, personId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT s.id FROM responsibility_slots s
    JOIN shift_occurrences o ON o.slot_id = s.id
    WHERE o.person_id = ${personId}::uuid AND o.status <> 'CANCELLED'
      AND s.status <> 'CANCELLED' AND s.management = 'PROGRAM' AND s.start_at > now()
    ORDER BY s.id`;
  return rows.map((r) => r.id);
}

/**
 * Call when a correction will make `personId` age-protected (it was not). Returns the slots it
 * classified (empty if none were affected); refuses if slots are affected and no resolution
 * was given.
 */
export async function resolveSlotsForProtection(
  tx: Tx,
  audit: AuditService,
  auth: AuthContext,
  personId: string,
  resolution: SlotResolution | undefined,
  reason: string,
): Promise<string[]> {
  const affected = await affectedProgramSlots(tx, personId);
  if (affected.length === 0) return [];
  if (resolution !== 'CLASSIFY_ORGANIZATION') {
    throw new AccessRefusal('SLOT_CLASSIFICATION_REQUIRED', SLOT_CLASSIFICATION_REQUIRED_DETAIL);
  }
  // Lock, then re-select under the lock (a concurrent timetable save may have changed them).
  await tx.$queryRaw`
    SELECT id FROM responsibility_slots WHERE id = ANY(${affected}::uuid[]) ORDER BY id FOR UPDATE`;
  const slots = await affectedProgramSlots(tx, personId);
  if (slots.length === 0) return [];
  const note = redactFreeText(reason).slice(0, 500);
  const correlationId = getRequestContext()?.correlationId ?? null;
  await tx.$executeRaw`
    UPDATE responsibility_slots SET management = 'ORGANIZATION', revision = revision + 1,
      version = version + 1, updated_by_id = ${auth.user.id}::uuid, updated_at = CURRENT_TIMESTAMP
    WHERE id = ANY(${slots}::uuid[])`;
  await tx.$executeRaw`
    INSERT INTO responsibility_slot_revisions (slot_id, revision, program_id, series_key,
      congregation_key, local_date, local_start_time, local_end_time, end_day_offset, start_at,
      end_at, dst_flags, work_location_id, holder_mode, management, status, change_reason,
      reason_note, actor_user_id, correlation_id)
    SELECT s.id, s.revision, s.program_id, s.series_key, s.congregation_key, s.local_date,
           s.local_start_time, s.local_end_time, s.end_day_offset, s.start_at, s.end_at,
           s.dst_flags, s.work_location_id, s.holder_mode, s.management, s.status, 'EDITED',
           ${note}, ${auth.user.id}::uuid, ${correlationId}
    FROM responsibility_slots s WHERE s.id = ANY(${slots}::uuid[])`;
  const rows = await tx.$queryRaw<
    {
      id: string;
      program_id: string;
      series_key: string;
      congregation_key: string;
      local_date: Date;
    }[]
  >`
    SELECT id, program_id, series_key, congregation_key, local_date FROM responsibility_slots
    WHERE id = ANY(${slots}::uuid[]) ORDER BY id`;
  for (const s of rows) {
    await audit.record(
      {
        action: 'schedule.slot.changed',
        outcome: 'SUCCESS',
        actor: { type: 'USER', userId: auth.user.id },
        subject: { type: 'responsibility_slot', id: s.id },
        reason,
        details: {
          programId: s.program_id,
          seriesKey: s.series_key,
          congregationKey: s.congregation_key,
          localDate: s.local_date.toISOString().slice(0, 10),
          slotChanged: true,
          management: 'ORGANIZATION',
          managementBefore: 'PROGRAM',
          cause: 'age_correction',
          added: [],
          removed: [],
          reassigned: [],
          retimed: [],
        },
      },
      tx,
    );
  }
  return slots;
}

/** Maps the commit-time refusal of `person_slot_protection_check` (a concurrent change). */
export function mapSlotProtectionError(error: unknown): never {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('slot_management')) {
    throw new AppException('SLOT_CLASSIFICATION_REQUIRED', {
      detail: SLOT_CLASSIFICATION_REQUIRED_DETAIL,
    });
  }
  throw error;
}
