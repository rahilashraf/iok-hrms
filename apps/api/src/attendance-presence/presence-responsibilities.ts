import { createHash } from 'node:crypto';
import type { KioskPresenceChoice } from '@iok/contracts';
import { KIOSK_PRESENCE_CHOICES_MAX } from '@iok/contracts';
import { contextAt } from '../attendance/assignment-context.js';
import {
  loadPolicyFacts,
  type PolicyFacts,
  previousDate,
  resolveFromFacts,
} from '../attendance/policy-resolution.js';
import type { Prisma } from '../generated/prisma/client.js';
import { type DerivedSegment, forOccurrence, forPerson } from '../scheduling/expected-work.js';

type Reader = Prisma.TransactionClient;

/** The segment fingerprint algorithm recorded with every scheduled confirmation (4.4-Q2). */
export const PRESENCE_FINGERPRINT_VERSION = 1;
const FINGERPRINT_DOMAIN = 'IOK-PRESENCE-SEGMENT-FP-1';

/** One segment of the expectation, as recorded (canonical, instants in ISO form). */
export interface PresenceSegmentPart {
  readonly startAt: string;
  readonly endAt: string;
  readonly coverageAssignmentId: string | null;
  readonly coverageRevision: number | null;
}

/**
 * The exact published responsibility context of one Person's presence expectation for one
 * occurrence (4.4-Q2): what a confirmation records and what reconciliation compares.
 */
export interface PresenceContext {
  readonly version: typeof PRESENCE_FINGERPRINT_VERSION;
  readonly role: 'ORIGINAL' | 'COVERAGE';
  readonly assignmentId: string;
  readonly occurrenceRevision: number;
  /** Where the responsibility is held (the duty's published work location; review F2). */
  readonly workLocationId: string | null;
  readonly segments: readonly PresenceSegmentPart[];
  readonly releaseRequests: readonly { readonly id: string; readonly revision: number }[];
}

/**
 * One published PRESENCE responsibility of one Person: one occurrence, possibly several of the
 * Person's own segments (a holder released in the middle, or a substitute covering two parts).
 * The **anchor** is the earliest eligible segment (4.4-Q4): the window is measured from its start.
 */
export interface PresenceResponsibility {
  readonly personId: string;
  readonly occurrenceId: string;
  readonly occurrenceRevision: number;
  /** The occurrence's attribution date (S6). */
  readonly localDate: string;
  readonly role: 'ORIGINAL' | 'COVERAGE';
  readonly assignmentId: string;
  readonly coverageAssignmentId: string | null;
  readonly coverageRevision: number | null;
  readonly anchorStart: Date;
  readonly anchorEnd: Date;
  readonly windowOpensAt: Date;
  readonly windowClosesAt: Date;
  readonly policyRevisionId: string;
  readonly notConfirmedException: boolean;
  /** The assignment's program at the anchor instant (who reviews it), or null if unknown. */
  readonly ownerProgramId: string | null;
  readonly label: string | null;
  readonly slotId: string | null;
  readonly context: PresenceContext;
  readonly fingerprint: Buffer;
}

const ROLE_ORDER = { ORIGINAL: 0, COVERAGE: 1 } as const;

/**
 * The canonical fingerprint of a presence context (SHA-256, version 1): the SUBSTANCE of the
 * expectation — Person, occurrence, role, assignment, work location, every segment interval with
 * its coverage assignment, and the published release requests. Revision numbers are stored in the context for
 * reproducibility but are not part of the fingerprint, so a republication that changes nothing
 * the Person must do (a discarded draft, a label edit) never reads as a schedule change, while a
 * re-timing, cancellation, release, coverage or reassignment always does.
 */
export function presenceFingerprint(
  personId: string,
  occurrenceId: string,
  context: PresenceContext,
): Buffer {
  return createHash('sha256')
    .update(
      JSON.stringify([
        FINGERPRINT_DOMAIN,
        personId,
        occurrenceId,
        context.role,
        context.assignmentId,
        context.workLocationId,
        context.segments.map((s) => [s.startAt, s.endAt, s.coverageAssignmentId]),
        context.releaseRequests.map((r) => r.id),
      ]),
    )
    .digest();
}

const isoOf = (v: string) => new Date(v).toISOString();

/**
 * The Person's published PRESENCE responsibilities whose occurrences are attributed to
 * `[from, to]` (organization-local dates), from PUBLISHED state only (`ExpectedWorkService`'s
 * internal `forPerson`: ORIGINAL minus published releases, published CONFIRMED coverage for the
 * substitute, never UNCOVERED, EXPLORING never releases, drafts and cancelled duties absent).
 *
 * Generic: no position, program or occurrence label is consulted. A segment is a presence
 * responsibility only when its own assignment's policy — resolved for the segment's date with
 * the assignment's historical context at the segment's start instant (Batch 4.1A) — is PRESENCE,
 * allows KIOSK recording and the PRESENCE kiosk action, and has presence rules. Anything whose
 * policy or context cannot be established is left out (fails closed). JOINT holders, several
 * congregations and the substitute and holder of one duty are separate occurrences or separate
 * Persons, so they are never merged.
 */
export async function presenceResponsibilities(
  reader: Reader,
  personId: string,
  from: string,
  to: string,
  /**
   * Batch 4.5A (internal): segments and policy facts the caller already loaded in the same
   * transaction (the derivation window), covering `[from, to]`; they are filtered to the range
   * here. Omitted: loaded, as before. The result is identical either way.
   */
  preloaded?: {
    readonly segments: readonly DerivedSegment[];
    /** Omitted: loaded here for the segments' assignments (kiosk capture, O2). */
    readonly facts?: PolicyFacts;
    /**
     * Kiosk capture performance remediation (O1): the organization row (`id`, `timezone`) the
     * caller already read in the same transaction, passed to `loadPolicyFacts` (used only when
     * the facts are loaded here).
     */
    readonly organization?: { readonly id: string | null; readonly tz: string | null };
  },
): Promise<PresenceResponsibility[]> {
  const all = preloaded
    ? preloaded.segments.filter((s) => s.localDate >= from && s.localDate <= to)
    : await forPerson(reader, personId, from, to, { overlaps: false });
  const segments = all.filter(
    (s): s is DerivedSegment & { assignmentId: string; role: 'ORIGINAL' | 'COVERAGE' } =>
      s.role !== 'UNCOVERED' && s.personId === personId && s.assignmentId !== null,
  );
  if (segments.length === 0) return [];
  const facts =
    preloaded?.facts ??
    (await loadPolicyFacts(reader, {
      assignmentIds: [...new Set(segments.map((s) => s.assignmentId))],
      from,
      to,
      ...(preloaded?.organization ? { organization: preloaded.organization } : {}),
    }));
  type Eligible = {
    seg: (typeof segments)[number];
    revisionId: string;
    before: number;
    after: number;
    notConfirmedException: boolean;
  };
  const byOccurrence = new Map<string, Eligible[]>();
  for (const seg of segments) {
    const outcome = resolveFromFacts(facts, seg.assignmentId, seg.localDate, new Date(seg.startAt));
    if (!outcome.ok) continue;
    const { mode, rules, revisionId } = outcome.resolution;
    if (
      mode !== 'PRESENCE' ||
      !rules.presence ||
      !rules.recordingMethods.includes('KIOSK') ||
      !rules.kioskActions.includes('PRESENCE')
    ) {
      continue;
    }
    const list = byOccurrence.get(seg.occurrenceId) ?? [];
    list.push({
      seg,
      revisionId,
      before: rules.presence.windowBeforeMinutes,
      after: rules.presence.windowAfterMinutes,
      notConfirmedException: rules.presence.notConfirmedException,
    });
    byOccurrence.set(seg.occurrenceId, list);
  }
  const out: PresenceResponsibility[] = [];
  for (const [occurrenceId, all] of byOccurrence) {
    // Deterministic anchor (4.4-Q4): earliest start, then role, then coverage id.
    all.sort(
      (a, b) =>
        Date.parse(a.seg.startAt) - Date.parse(b.seg.startAt) ||
        ROLE_ORDER[a.seg.role] - ROLE_ORDER[b.seg.role] ||
        (a.seg.coverageAssignmentId ?? '').localeCompare(b.seg.coverageAssignmentId ?? ''),
    );
    const anchor = all[0]!;
    // One responsibility per (Person, occurrence, role, assignment): a Person is never both the
    // holder and a substitute of one duty (Phase 3 CHECK), so the anchor's role and assignment
    // decide; any other shape is left to the anchor's own parts.
    const parts = all.filter(
      (x) => x.seg.role === anchor.seg.role && x.seg.assignmentId === anchor.seg.assignmentId,
    );
    const start = new Date(anchor.seg.startAt);
    const context: PresenceContext = {
      version: PRESENCE_FINGERPRINT_VERSION,
      role: anchor.seg.role,
      assignmentId: anchor.seg.assignmentId,
      occurrenceRevision: anchor.seg.occurrenceRevision,
      workLocationId: anchor.seg.workLocationId,
      segments: parts.map((x) => ({
        startAt: isoOf(x.seg.startAt),
        endAt: isoOf(x.seg.endAt),
        coverageAssignmentId: x.seg.coverageAssignmentId,
        coverageRevision: x.seg.coverageRevision,
      })),
      releaseRequests:
        anchor.seg.role === 'ORIGINAL'
          ? [...anchor.seg.releaseRequests]
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((r) => ({ id: r.id, revision: r.revision }))
          : [],
    };
    const assignment = facts.assignments.get(anchor.seg.assignmentId);
    const at = assignment ? contextAt(assignment.intervals, start) : { kind: 'UNKNOWN' as const };
    out.push({
      personId,
      occurrenceId,
      occurrenceRevision: anchor.seg.occurrenceRevision,
      localDate: anchor.seg.localDate,
      role: anchor.seg.role,
      assignmentId: anchor.seg.assignmentId,
      coverageAssignmentId: anchor.seg.coverageAssignmentId,
      coverageRevision: anchor.seg.coverageRevision,
      anchorStart: start,
      anchorEnd: new Date(anchor.seg.endAt),
      windowOpensAt: new Date(start.getTime() - anchor.before * 60_000),
      windowClosesAt: new Date(start.getTime() + anchor.after * 60_000),
      policyRevisionId: anchor.revisionId,
      notConfirmedException: anchor.notConfirmedException,
      ownerProgramId: at.kind === 'KNOWN' ? at.programId : null,
      label: anchor.seg.label,
      slotId: anchor.seg.slotId,
      context,
      fingerprint: presenceFingerprint(personId, occurrenceId, context),
    });
  }
  return out.sort(
    (a, b) =>
      a.anchorStart.getTime() - b.anchorStart.getTime() ||
      a.occurrenceId.localeCompare(b.occurrenceId),
  );
}

/** P4-D11: both ends of the window are inclusive. */
export function withinWindow(r: PresenceResponsibility, at: Date): boolean {
  const t = at.getTime();
  return t >= r.windowOpensAt.getTime() && t <= r.windowClosesAt.getTime();
}

/**
 * The one responsibility the request names, found through the occurrence's own published
 * attribution date (4.4-Q3: older occurrences are validated, not refused for their age). Null
 * when the occurrence is not this Person's eligible published PRESENCE responsibility for any
 * reason (cancelled, draft-only, another Person's, released, uncovered, not PRESENCE, or not
 * establishable): the caller refuses without saying which.
 *
 * Kiosk capture performance remediation (O2): the occurrence's published state is read in ONE
 * statement (`forOccurrence`) instead of the date lookup plus the whole date's `forPerson`
 * (seven statements), and the policy facts are loaded for this occurrence's own assignments.
 * The result is identical: a responsibility depends only on its own occurrence's segments and
 * its own assignments' facts (`presenceResponsibilities` groups by occurrence, and a resolution
 * reads only the assignment's own, its context's and the organization's bindings).
 * O1: `organization` is the row the capture read before the Person lock (the singleton's id
 * and time zone change only through a reviewed migration; its guard triggers refuse any other
 * change, and the capture uses this one row throughout).
 */
export async function presenceResponsibility(
  reader: Reader,
  personId: string,
  occurrenceId: string,
  organization?: { readonly id: string | null; readonly tz: string | null },
): Promise<PresenceResponsibility | null> {
  const found = await forOccurrence(reader, personId, occurrenceId);
  if (!found) return null;
  const list = await presenceResponsibilities(reader, personId, found.localDate, found.localDate, {
    segments: found.segments,
    ...(organization ? { organization } : {}),
  });
  return list.find((r) => r.occurrenceId === occurrenceId) ?? null;
}

/** The live (CONFIRMED or FLAGGED) scheduled confirmations among `occurrenceIds`. */
export async function liveConfirmations(
  reader: Reader,
  personId: string,
  occurrenceIds: readonly string[],
): Promise<Map<string, { id: string; confirmedAt: Date }>> {
  if (occurrenceIds.length === 0) return new Map();
  const rows = await reader.$queryRaw<{ id: string; occurrence_id: string; confirmed_at: Date }[]>`
    SELECT id, occurrence_id, confirmed_at FROM presence_confirmations
    WHERE person_id = ${personId}::uuid AND occurrence_id = ANY(${[...occurrenceIds]}::uuid[])
      AND status IN ('CONFIRMED', 'FLAGGED')`;
  return new Map(rows.map((r) => [r.occurrence_id, { id: r.id, confirmedAt: r.confirmed_at }]));
}

/**
 * The kiosk choice list (4.4-Q3): the Person's own eligible, unconfirmed PRESENCE occurrences
 * attributed to today or yesterday whose window has opened, earliest first, at most
 * {@link KIOSK_PRESENCE_CHOICES_MAX}. Two dates, published state only: never an unbounded scan.
 */
export async function presenceChoices(
  reader: Reader,
  personId: string,
  now: Date,
  /** The organization-local date of `now`. */
  today: string,
): Promise<KioskPresenceChoice[]> {
  const open = (
    await presenceResponsibilities(reader, personId, previousDate(today), today)
  ).filter((r) => r.windowOpensAt.getTime() <= now.getTime());
  if (open.length === 0) return [];
  const confirmed = await liveConfirmations(
    reader,
    personId,
    open.map((r) => r.occurrenceId),
  );
  const shown = open
    .filter((r) => !confirmed.has(r.occurrenceId))
    .slice(0, KIOSK_PRESENCE_CHOICES_MAX);
  const slotIds = [...new Set(shown.map((r) => r.slotId).filter((s): s is string => s !== null))];
  const slots = new Map<string, { series: string; congregation: string }>();
  if (slotIds.length > 0) {
    const rows = await reader.$queryRaw<{ id: string; series: string; congregation: string }[]>`
      SELECT s.id, coalesce(r.series_key, s.series_key) AS series,
             coalesce(r.congregation_key, s.congregation_key) AS congregation
      FROM responsibility_slots s
      LEFT JOIN responsibility_slot_revisions r ON r.slot_id = s.id AND r.revision = s.published_revision
      WHERE s.id = ANY(${slotIds}::uuid[])`;
    for (const r of rows) slots.set(r.id, { series: r.series, congregation: r.congregation });
  }
  return shown.map((r) => {
    const slot = r.slotId ? slots.get(r.slotId) : undefined;
    return {
      occurrenceId: r.occurrenceId,
      label: r.label,
      slotLabel: slot?.series ?? null,
      congregation: slot?.congregation ?? null,
      startAt: r.anchorStart.toISOString(),
      endAt: r.anchorEnd.toISOString(),
      withinWindow: withinWindow(r, now),
    };
  });
}
