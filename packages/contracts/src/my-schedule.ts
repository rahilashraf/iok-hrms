import { z } from 'zod';
import { calendarDateSchema } from './organization.js';
import { wallTimeSchema } from './schedules.js';

/**
 * `GET /me/schedule` (Phase 3, Batch 3.5; API-CONTRACTS §6; S20; PERMISSIONS-AND-SCOPES §3–§4).
 *
 * The caller's own **published** duties and the duties they cover, for their currently linked
 * Person (SELF `schedules.read`). Never drafts, pending changes, `EXPLORING` requests or
 * `PROPOSED`/`DRAFT` coverage; never reasons, notes or pay arrangements; never anyone else's
 * schedule. Coverage shows display names only ("Covered by X", "Covering for Y", S20); an
 * age-protected colleague's name is withheld unless the caller may see them (P35-7).
 */

const isoDateTime = z.iso.datetime({ offset: true });

export const MY_SCHEDULE_ROUTES = { schedule: '/me/schedule' } as const;

export const myScheduleQuerySchema = z
  .strictObject({ from: calendarDateSchema, to: calendarDateSchema })
  .refine((v) => v.to >= v.from, { path: ['to'], message: 'must not be before from' });
export type MyScheduleQuery = z.infer<typeof myScheduleQuerySchema>;

export const myIntervalSchema = z
  .object({
    startAt: isoDateTime,
    endAt: isoDateTime,
    localStartTime: wallTimeSchema,
    localEndTime: wallTimeSchema,
  })
  .strict();
export type MyInterval = z.infer<typeof myIntervalSchema>;

/** Another person named on one's own schedule: display name only, or withheld (P35-7). */
export const myColleagueSchema = z
  .object({ displayName: z.string().nullable(), withheld: z.boolean() })
  .strict();

export const myScheduleItemSchema = z
  .object({
    /** `ORIGINAL`: one's own duty; `COVERAGE`: a duty one covers (published `CONFIRMED`). */
    role: z.enum(['ORIGINAL', 'COVERAGE']),
    occurrenceId: z.uuid(),
    /** The published revision shown. */
    revision: z.number().int().min(1),
    /** `COVERAGE` only. */
    coverageId: z.uuid().nullable(),
    assignmentId: z.uuid(),
    programId: z.uuid(),
    programName: z.string(),
    positionId: z.uuid(),
    positionName: z.string(),
    workLocationId: z.uuid().nullable(),
    workLocationName: z.string().nullable(),
    slotId: z.uuid().nullable(),
    label: z.string().nullable(),
    /** The duty's attribution date. */
    localDate: calendarDateSchema,
    /** The whole duty (`ORIGINAL`) or the covered interval (`COVERAGE`). */
    interval: myIntervalSchema,
    /** `ORIGINAL`: the parts the caller is expected to work (R12.3). */
    expected: z.array(myIntervalSchema),
    /** `ORIGINAL`: the parts covered by a confirmed substitute ("Covered by …"). */
    coveredBy: z.array(z.object({ interval: myIntervalSchema, by: myColleagueSchema }).strict()),
    /** `ORIGINAL`: released parts nobody covers yet (no reason given, S20). */
    released: z.array(myIntervalSchema),
    /** `COVERAGE`: the original holder ("Covering for …"). */
    coveringFor: myColleagueSchema.nullable(),
  })
  .strict();
export type MyScheduleItem = z.infer<typeof myScheduleItemSchema>;

export const myScheduleResponseSchema = z
  .object({
    from: calendarDateSchema,
    to: calendarDateSchema,
    timeZone: z.string(),
    items: z.array(myScheduleItemSchema),
  })
  .strict();
export type MyScheduleResponse = z.infer<typeof myScheduleResponseSchema>;
