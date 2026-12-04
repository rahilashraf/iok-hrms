import { expect } from 'vitest';
import {
  type PresenceResponsibility,
  presenceResponsibilities,
  presenceResponsibility,
} from '../../src/attendance-presence/presence-responsibilities.js';
import type { Prisma } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/prisma.service.js';
import { forOccurrence, forPerson } from '../../src/scheduling/expected-work.js';
import { frozenForPerson } from './frozen-main-schedule.js';

type Tx = Prisma.TransactionClient;

const torontoDate = (d: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(d);

/**
 * Kiosk capture performance remediation (O2): the ORIGINAL `presenceResponsibility` as the
 * differential reference: the occurrence's published attribution date, then the whole date's
 * segments from a FROZEN copy of main's `forPerson` (support/frozen-main-schedule.ts), then
 * `presenceResponsibilities`, which loads the policy facts for every assignment of the date,
 * organization row included.
 */
export async function referencePresenceResponsibility(
  reader: Tx,
  personId: string,
  occurrenceId: string,
): Promise<PresenceResponsibility | null> {
  const rows = await reader.$queryRaw<{ local_date: Date }[]>`
    SELECT r.local_date FROM shift_occurrences o
    JOIN shift_occurrence_revisions r ON r.occurrence_id = o.id AND r.revision = o.published_revision
    WHERE o.id = ${occurrenceId}::uuid AND o.published_live`;
  const date = rows[0]?.local_date.toISOString().slice(0, 10);
  if (!date) return null;
  // Main's presenceResponsibilities read `forPerson(reader, personId, from, to, { overlaps:
  // false })` itself; the frozen copy of main's forPerson is passed instead (review Low-1), so
  // the reference does not share the projection and assembly this branch extracted.
  const found = await presenceResponsibilities(reader, personId, date, date, {
    segments: await frozenForPerson(reader, personId, date, date, { overlaps: false }),
  });
  return found.find((r) => r.occurrenceId === occurrenceId) ?? null;
}

export interface DifferentialResult {
  readonly pairs: number;
  readonly eligible: number;
  readonly roles: Record<string, number>;
  readonly withSlot: number;
  readonly multiSegment: number;
  readonly crossMidnight: number;
}

/**
 * Compare the new single-occurrence path with the reference for every occurrence in the
 * database (published, draft-only, cancelled, re-timed) and, per occurrence, every candidate
 * Person: the holder, every substitute of any coverage row (any status), and one unrelated
 * Person. Run in one REPEATABLE READ transaction, so both sides read the same snapshot. Also
 * checks `forOccurrence` against the frozen copy of main's `forPerson` for the same date (coverSought aside: informational,
 * not read by presence) and that passing the organization row (O1) changes nothing.
 */
export async function presenceDifferentialSweep(
  prisma: PrismaService,
): Promise<DifferentialResult> {
  return prisma.$transaction(
    async (tx) => {
      const org = await tx.$queryRaw<{ id: string; tz: string }[]>`
        SELECT id, timezone AS tz FROM organizations LIMIT 1`;
      const organization = { id: org[0]?.id ?? null, tz: org[0]?.tz ?? null };
      const occurrences = await tx.$queryRaw<{ id: string; person_id: string }[]>`
        SELECT id, person_id FROM shift_occurrences ORDER BY id`;
      const substitutes = await tx.$queryRaw<{ occurrence_id: string; person_id: string }[]>`
        SELECT DISTINCT occurrence_id, substitute_person_id AS person_id FROM coverage_assignments`;
      const persons = (
        await tx.$queryRaw<{ id: string }[]>`SELECT id FROM persons ORDER BY id`
      ).map((r) => r.id);
      const result = {
        pairs: 0,
        eligible: 0,
        roles: {} as Record<string, number>,
        withSlot: 0,
        multiSegment: 0,
        crossMidnight: 0,
      };
      for (const [i, o] of occurrences.entries()) {
        const candidates = new Set<string>([o.person_id]);
        for (const s of substitutes) if (s.occurrence_id === o.id) candidates.add(s.person_id);
        const unrelated = persons[i % persons.length];
        if (unrelated) candidates.add(unrelated);
        for (const personId of candidates) {
          const expected = await referencePresenceResponsibility(tx, personId, o.id);
          const actual = await presenceResponsibility(tx, personId, o.id, organization);
          const withoutOrg = await presenceResponsibility(tx, personId, o.id);
          expect(actual, `pair ${personId} / ${o.id}`).toEqual(expected);
          expect(withoutOrg, `pair ${personId} / ${o.id} (organization read here)`).toEqual(
            expected,
          );
          result.pairs++;
          // Segment-level check: forOccurrence equals the date's forPerson for this occurrence.
          const one = await forOccurrence(tx, personId, o.id);
          if (one) {
            const all = await frozenForPerson(tx, personId, one.localDate, one.localDate, {
              overlaps: false,
            });
            // The refactored shared forPerson (projectDuty, assembleSegments) equals main's.
            expect(
              await forPerson(tx, personId, one.localDate, one.localDate, { overlaps: false }),
              `forPerson ${personId} / ${one.localDate}`,
            ).toEqual(all);
            expect(one.segments, `segments ${personId} / ${o.id}`).toEqual(
              all.filter((s) => s.occurrenceId === o.id).map((s) => ({ ...s, coverSought: false })),
            );
          }
          if (expected) {
            result.eligible++;
            result.roles[expected.role] = (result.roles[expected.role] ?? 0) + 1;
            if (expected.slotId) result.withSlot++;
            if (expected.context.segments.length > 1) result.multiSegment++;
            const last = expected.context.segments.at(-1);
            // The last segment ends after the attribution date's local midnight (overnight).
            if (last && torontoDate(new Date(Date.parse(last.endAt) - 1)) > expected.localDate) {
              result.crossMidnight++;
            }
          }
        }
      }
      return result;
    },
    { isolationLevel: 'RepeatableRead', timeout: 600_000, maxWait: 10_000 },
  );
}
