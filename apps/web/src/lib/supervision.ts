import type { ProgramOversight, SupervisionRelationship } from '@iok/contracts';
import type { PermissionSet } from '@/lib/navigation';

/**
 * Display logic for supervision and program oversight (Phase 2, Batch 2.9). The lists come
 * from the API already filtered for the caller (age protection, R1/L2 transfer history and R7
 * supervisor visibility): the UI never adds, guesses or re-derives a relationship, and the
 * controls below are conveniences only; the API authorizes every change.
 */

const PHASE_ORDER: Record<string, number> = { CURRENT: 0, UPCOMING: 1, ENDED: 2 };
const KIND_ORDER: Record<string, number> = { PRIMARY: 0, SECONDARY: 1 };

/** Current first, then upcoming, ended and cancelled; PRIMARY before SECONDARY; by start. */
export function sortRelationships<
  T extends {
    phase: string | null;
    status: string;
    startDate: string;
    kind?: string;
    role?: string;
  },
>(items: readonly T[]): T[] {
  const rank = (r: T) =>
    r.status === 'CANCELLED' || r.phase === null ? 3 : (PHASE_ORDER[r.phase] ?? 3);
  return [...items].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (KIND_ORDER[a.kind ?? ''] ?? 0) - (KIND_ORDER[b.kind ?? ''] ?? 0) ||
      (a.role ?? '').localeCompare(b.role ?? '') ||
      b.startDate.localeCompare(a.startDate),
  );
}

export interface AssignmentGroup {
  readonly assignmentId: string;
  readonly label: string;
  readonly relationships: SupervisionRelationship[];
}

/** Assignment supervision grouped by assignment ("Program · Position"), in a stable order. */
export function groupByAssignment(
  relationships: readonly SupervisionRelationship[],
): AssignmentGroup[] {
  const groups = new Map<string, AssignmentGroup>();
  for (const r of relationships) {
    if (!r.assignment) continue;
    const existing = groups.get(r.assignment.id);
    if (existing) existing.relationships.push(r);
    else
      groups.set(r.assignment.id, {
        assignmentId: r.assignment.id,
        label: `${r.assignment.program.name} · ${r.assignment.position.title}`,
        relationships: [r],
      });
  }
  return [...groups.values()]
    .map((g) => ({ ...g, relationships: sortRelationships(g.relationships) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Which change controls to offer for one relationship. General (person-level) supervision is
 * organisation-wide only; assignment supervision may be changed with `assignments.manage` at a
 * program scope too (Batch 2.8). Ended and cancelled relationships cannot be ended again; a
 * cancelled one is final.
 */
export function relationshipActions(
  r: Pick<SupervisionRelationship, 'type' | 'status' | 'phase'>,
  perms: PermissionSet,
): { end: boolean; cancel: boolean } {
  if (r.status !== 'ACTIVE') return { end: false, cancel: false };
  const may =
    r.type === 'person' ? perms.hasOrg('assignments.manage') : perms.hasUnit('assignments.manage');
  return { end: may && r.phase !== 'ENDED', cancel: may };
}

/** Oversight designations are managed organisation-wide only (P45). */
export function oversightActions(
  o: Pick<ProgramOversight, 'status' | 'phase'>,
  perms: PermissionSet,
): { end: boolean; cancel: boolean } {
  if (o.status !== 'ACTIVE' || !perms.hasOrg('assignments.manage'))
    return { end: false, cancel: false };
  return { end: o.phase !== 'ENDED', cancel: true };
}

/** Whether to offer "Show cancelled" (cancelled records are organisation-wide only). */
export function canSeeCancelled(perms: PermissionSet): boolean {
  return perms.hasOrg('workforce.read');
}
