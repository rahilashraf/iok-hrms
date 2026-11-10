import type { PublicationItemView, PublicationWarning } from '@iok/contracts';
import { fromDbDate } from '../common/local-date.js';
import { timeFromDb } from './scheduling.service.js';

/**
 * Batch 3.2: the pure part of publication planning (units, change kinds, warnings), kept free
 * of I/O so it is unit-tested directly (`publication-plan.spec.ts`). See `PublicationService`.
 */

/** One pending subject (a duty or a responsibility slot) in a program and range. */
export interface PendingRow {
  subject_type: 'OCCURRENCE' | 'SLOT';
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
    r.slot_id !== null ? `slot:${r.slot_id}` : `occurrence:${r.id}`;
  const byId = new Map(rows.filter((r) => r.subject_type === 'OCCURRENCE').map((r) => [r.id, r]));
  for (const r of rows) {
    const k = keyOf(r);
    if (!parent.has(k)) parent.set(k, k);
  }
  for (const r of rows) {
    const predecessor = r.succeeds_id ? byId.get(r.succeeds_id) : undefined;
    if (predecessor) union(keyOf(r), keyOf(predecessor));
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
    members.sort((a, b) =>
      a.subject_type !== b.subject_type
        ? a.subject_type === 'SLOT'
          ? -1
          : 1
        : a.start_at.getTime() - b.start_at.getTime() || (a.id < b.id ? -1 : 1),
    );
    units.push({ key, members });
    if (callerPersonId !== null && members.some((m) => m.person_id === callerPersonId)) {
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
    slotId: r.subject_type === 'OCCURRENCE' ? r.slot_id : r.id,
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
