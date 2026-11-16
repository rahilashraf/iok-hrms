import type { PublicationItemView, PublicationWarning } from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import { timeFromDb } from './scheduling.service.js';

/**
 * Batch 3.2: the pure part of publication planning (units, change kinds, warnings), kept free
 * of I/O so it is unit-tested directly (`publication-plan.spec.ts`). See `PublicationService`.
 */

/**
 * One pending subject in a program and range: a duty, a responsibility slot or (Batch 3.4B) a
 * coverage request or coverage assignment. Coverage items publish in their duty's unit.
 */
export interface PendingRow {
  subject_type: 'OCCURRENCE' | 'SLOT' | 'COVERAGE_REQUIREMENT' | 'COVERAGE';
  id: string;
  program_id: string;
  assignment_id: string | null;
  person_id: string | null;
  slot_id: string | null;
  succeeds_id: string | null;
  series_key: string | null;
  local_date: Date;
  local_start_time: Date;
  local_end_time: Date;
  label: string | null;
  status: string;
  revision: number;
  published_revision: number | null;
  start_at: Date;
  published_start_at: Date | null;
  self_prepared: boolean;
  updated_at: Date;
  publishable: boolean;
  changed_fields: string[];
  /** Batch 3.4B: the covered duty of a coverage item (its unit). */
  parent_occurrence_id?: string | null;
  /** Batch 3.4B: a coverage's holder (involved too, R6.1); `person_id` is the substitute. */
  other_person_id?: string | null;
}

/** Whether the Person is involved in the item (R6.1: holder, substitute). */
export function involves(r: PendingRow, personId: string | null): boolean {
  return personId !== null && (r.person_id === personId || r.other_person_id === personId);
}

export interface Unit {
  key: string;
  members: PendingRow[];
}

/** The computed publication set and its checks (preview and publish share this). */
export interface Plan {
  /** Authorized pending units (every member publishable), in a stable order. */
  units: Unit[];
  /** Units involving the caller's own Person (R6). */
  selfUnits: Set<string>;
  callerPersonId: string | null;
}

/** Groups pending rows into units and keeps only the units the caller may publish. */
export function planUnits(rows: PendingRow[], callerPersonId: string | null): Plan {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r) ?? r;
    parent.set(k, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  };
  const keyOf = (r: PendingRow) =>
    r.slot_id !== null ? `slot:${r.slot_id}` : `occurrence:${r.parent_occurrence_id ?? r.id}`;
  const byId = new Map(rows.filter((r) => r.subject_type === 'OCCURRENCE').map((r) => [r.id, r]));
  for (const r of rows) {
    const k = keyOf(r);
    if (!parent.has(k)) parent.set(k, k);
  }
  for (const r of rows) {
    const predecessor = r.succeeds_id ? byId.get(r.succeeds_id) : undefined;
    if (predecessor) union(keyOf(r), keyOf(predecessor));
    const parent = r.parent_occurrence_id ? byId.get(r.parent_occurrence_id) : undefined;
    if (parent) union(keyOf(r), keyOf(parent));
  }
  const groups = new Map<string, PendingRow[]>();
  for (const r of rows) {
    const k = find(keyOf(r));
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const units: Unit[] = [];
  const selfUnits = new Set<string>();
  for (const [key, members] of [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!members.every((m) => m.publishable)) continue; // withheld silently (F3)
    const order = { SLOT: 0, OCCURRENCE: 1, COVERAGE_REQUIREMENT: 2, COVERAGE: 3 } as const;
    members.sort(
      (a, b) =>
        order[a.subject_type] - order[b.subject_type] ||
        a.start_at.getTime() - b.start_at.getTime() ||
        (a.id < b.id ? -1 : 1),
    );
    units.push({ key, members });
    if (members.some((m) => involves(m, callerPersonId))) {
      selfUnits.add(key);
    }
  }
  return { units, selfUnits, callerPersonId };
}

export function itemView(r: PendingRow, unit: string, now: Date): PublicationItemView {
  return {
    subjectType: r.subject_type,
    subjectId: r.id,
    change: changeOf(r),
    revision: r.revision,
    publishedRevision: r.published_revision,
    unit,
    assignmentId: r.assignment_id,
    slotId: r.subject_type === 'SLOT' ? r.id : r.slot_id,
    seriesKey: r.series_key,
    localDate: fromDbDate(r.local_date),
    localStartTime: timeFromDb(r.local_start_time),
    localEndTime: timeFromDb(r.local_end_time),
    label: r.label,
    changedFields: r.published_revision === null ? [] : r.changed_fields,
    started: startedChange(r, now),
    selfPrepared: r.self_prepared,
  };
}

export function changeOf(r: PendingRow): 'ADDED' | 'CHANGED' | 'CANCELLED' {
  if (r.published_revision === null) return 'ADDED';
  return r.status === 'CANCELLED' ? 'CANCELLED' : 'CHANGED';
}

/** A change to something that has started (working or published start ≤ now). */
export function startedChange(r: PendingRow, now: Date): boolean {
  return r.start_at <= now || (r.published_start_at !== null && r.published_start_at <= now);
}

export function publicationWarnings(members: PendingRow[], now: Date): PublicationWarning[] {
  const out: PublicationWarning[] = [];
  const selfPrepared = members.filter((m) => m.self_prepared).map((m) => m.id);
  if (selfPrepared.length > 0) out.push({ code: 'SELF_PREPARED', subjectIds: selfPrepared });
  const started = members.filter((m) => startedChange(m, now)).map((m) => m.id);
  if (started.length > 0) out.push({ code: 'STARTED_DUTY_CHANGE', subjectIds: started });
  return out;
}

/**
 * Batch 3.6, G7 re-review L1: whether a warning names a subject that the reviewed preview did
 * not list under the same code. An acknowledgement covers only what the publisher was shown.
 */
export function hasUnseenWarningSubject(
  current: readonly PublicationWarning[],
  reviewed: readonly PublicationWarning[],
): boolean {
  const shown = new Set(reviewed.flatMap((w) => w.subjectIds.map((id) => `${w.code}:${id}`)));
  return current.some((w) => w.subjectIds.some((id) => !shown.has(`${w.code}:${id}`)));
}
