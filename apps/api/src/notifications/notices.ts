import type { NotificationKind, Undeliverable } from '@iok/contracts';
import type { AuthorizationService } from '../access/authorization.service.js';
import { type EffectiveGrant, ORGANIZATION_TARGET } from '../access/authorization.types.js';
import type { AuthContext } from '../auth/auth-context.js';
import { fromDbDate } from '../common/local-date.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  type Coverage,
  coverageFor,
  nonSelf,
  personVisibleSql,
} from '../workforce/scope-coverage.js';

type Reader = Pick<Prisma.TransactionClient, '$queryRaw'>;

/**
 * Batch 3.5: who is notified of a publication, and whether they can see it (S21, S38, R5;
 * BATCH-3.5-NOTES §2). Notices are derived ONLY from published changes (the items a
 * publication writes, or, for the preview and the pre-write check, the planned items with the
 * writer's own change rule), never from drafts, `EXPLORING` requests or unpublished coverage.
 */

export type PublishedSubjectType = 'OCCURRENCE' | 'SLOT' | 'COVERAGE_REQUIREMENT' | 'COVERAGE';
export type PublishedChangeKind = 'ADDED' | 'CHANGED' | 'CANCELLED';

export interface PublishedChange {
  readonly subjectType: PublishedSubjectType;
  readonly subjectId: string;
  readonly change: PublishedChangeKind;
}

export interface PlannedNotice {
  readonly recipientPersonId: string;
  readonly kind: NotificationKind;
  readonly subjectType: 'OCCURRENCE' | 'COVERAGE';
  readonly subjectId: string;
  readonly occurrenceId: string;
  /** The duty's attribution date, `YYYY-MM-DD`. */
  readonly localDate: string;
}

/**
 * P35-3: for a holder's duty one notice per publication; the duty's own change wins over a
 * confirmation of coverage on it, which wins over a release or reinstatement.
 */
const RANK = { DUTY: 3, COVERED: 2, RELEASE: 1, COVERAGE: 3 } as const;

/** P35-2: the recipients and kinds of a set of published changes (deduplicated, P35-3). */
export async function planNotices(
  reader: Reader,
  changes: readonly PublishedChange[],
): Promise<PlannedNotice[]> {
  const ids = (t: PublishedSubjectType, only?: (c: PublishedChange) => boolean) => [
    ...new Set(
      changes.filter((c) => c.subjectType === t && (!only || only(c))).map((c) => c.subjectId),
    ),
  ];
  const duties = ids('OCCURRENCE');
  const requests = ids('COVERAGE_REQUIREMENT', (c) => c.change !== 'CHANGED');
  const coverage = ids('COVERAGE', (c) => c.change !== 'CHANGED');
  const changeOf = new Map(changes.map((c) => [`${c.subjectType}:${c.subjectId}`, c.change]));

  const out = new Map<string, { notice: PlannedNotice; rank: number }>();
  const add = (notice: PlannedNotice, rank: number) => {
    const key = `${notice.recipientPersonId}|${notice.subjectType}|${notice.subjectId}`;
    const prev = out.get(key);
    if (!prev || prev.rank < rank) out.set(key, { notice, rank });
  };

  if (duties.length > 0) {
    const rows = await reader.$queryRaw<{ id: string; person_id: string; local_date: Date }[]>`
      SELECT id, person_id, local_date FROM shift_occurrences
      WHERE id = ANY(${duties}::uuid[]) ORDER BY id`;
    for (const r of rows) {
      const change = changeOf.get(`OCCURRENCE:${r.id}`);
      const kind: NotificationKind =
        change === 'ADDED'
          ? 'DUTY_PUBLISHED'
          : change === 'CANCELLED'
            ? 'DUTY_CANCELLED'
            : 'DUTY_CHANGED';
      add(
        {
          recipientPersonId: r.person_id,
          kind,
          subjectType: 'OCCURRENCE',
          subjectId: r.id,
          occurrenceId: r.id,
          localDate: fromDbDate(r.local_date),
        },
        RANK.DUTY,
      );
    }
  }
  if (requests.length > 0) {
    // A request newly published RELEASED (the holder is released), or one whose published
    // release ended (reinstated, or cancelled with the duty): the holder's duty changed.
    const rows = await reader.$queryRaw<
      { occurrence_id: string; holder_person_id: string; local_date: Date }[]
    >`
      SELECT q.occurrence_id, q.holder_person_id, o.local_date
      FROM coverage_requirements q JOIN shift_occurrences o ON o.id = q.occurrence_id
      WHERE q.id = ANY(${requests}::uuid[]) ORDER BY q.id`;
    for (const r of rows) {
      add(
        {
          recipientPersonId: r.holder_person_id,
          kind: 'DUTY_CHANGED',
          subjectType: 'OCCURRENCE',
          subjectId: r.occurrence_id,
          occurrenceId: r.occurrence_id,
          localDate: fromDbDate(r.local_date),
        },
        RANK.RELEASE,
      );
    }
  }
  if (coverage.length > 0) {
    const rows = await reader.$queryRaw<
      {
        id: string;
        occurrence_id: string;
        holder_person_id: string;
        substitute_person_id: string;
        local_date: Date;
      }[]
    >`
      SELECT c.id, c.occurrence_id, c.holder_person_id, c.substitute_person_id, o.local_date
      FROM coverage_assignments c JOIN shift_occurrences o ON o.id = c.occurrence_id
      WHERE c.id = ANY(${coverage}::uuid[]) ORDER BY c.id`;
    for (const r of rows) {
      const confirmed = changeOf.get(`COVERAGE:${r.id}`) === 'ADDED';
      const localDate = fromDbDate(r.local_date);
      add(
        {
          recipientPersonId: r.substitute_person_id,
          kind: confirmed ? 'COVERAGE_ASSIGNED' : 'COVERAGE_RELEASED',
          subjectType: 'COVERAGE',
          subjectId: r.id,
          occurrenceId: r.occurrence_id,
          localDate,
        },
        RANK.COVERAGE,
      );
      if (confirmed) {
        add(
          {
            recipientPersonId: r.holder_person_id,
            kind: 'DUTY_COVERED',
            subjectType: 'OCCURRENCE',
            subjectId: r.occurrence_id,
            occurrenceId: r.occurrence_id,
            localDate,
          },
          RANK.COVERED,
        );
      }
    }
  }
  return [...out.values()]
    .map((v) => v.notice)
    .sort((a, b) =>
      a.recipientPersonId === b.recipientPersonId
        ? a.subjectId.localeCompare(b.subjectId)
        : a.recipientPersonId.localeCompare(b.recipientPersonId),
    );
}

export type UndeliverableReason = 'NO_ACCOUNT' | 'ACCOUNT_UNAVAILABLE';

/**
 * P35-8: a Person can see an in-app notice when the account linked to them is `ACTIVE` and has a
 * usable password (the sign-in conditions). Returns the undeliverable Persons and why.
 */
export async function undeliverableOf(
  reader: Reader,
  personIds: readonly string[],
): Promise<Map<string, UndeliverableReason>> {
  const ids = [...new Set(personIds)];
  const out = new Map<string, UndeliverableReason>();
  if (ids.length === 0) return out;
  const rows = await reader.$queryRaw<{ id: string; reason: UndeliverableReason | null }[]>`
    SELECT p.id,
           (CASE WHEN u.id IS NULL THEN 'NO_ACCOUNT'
                 WHEN u.status = 'ACTIVE' AND u.credential_state = 'PASSWORD_SET' THEN NULL
                 ELSE 'ACCOUNT_UNAVAILABLE' END) AS reason
    FROM persons p LEFT JOIN users u ON u.person_id = p.id
    WHERE p.id = ANY(${ids}::uuid[])`;
  for (const r of rows) if (r.reason !== null) out.set(r.id, r.reason);
  return out;
}

/** P35-9: of these Persons, the ones the coverages reach (age protection applied), by name. */
export async function visiblePeople(
  reader: Reader,
  cov: { read: Coverage; minors: Coverage },
  today: string,
  personIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(personIds)];
  if (ids.length === 0) return new Map();
  const rows = await reader.$queryRaw<{ id: string; name: string }[]>`
    SELECT p.id, person_display_name(p.legal_given_names, p.legal_family_name, p.preferred_name) AS name
    FROM persons p
    WHERE p.id = ANY(${ids}::uuid[])
      AND ${personVisibleSql(cov.read, cov.minors, Prisma.raw('p.id'), today)}`;
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** The response shape for the given undeliverable Persons, keeping only visible ones. */
export function undeliverableList(
  ids: Iterable<string>,
  reasons: ReadonlyMap<string, UndeliverableReason>,
  visible: ReadonlyMap<string, string>,
  withReason: boolean,
): Undeliverable {
  const people = [...new Set(ids)]
    .filter((id) => reasons.has(id) && visible.has(id))
    .map((id) => ({
      personId: id,
      displayName: visible.get(id) as string,
      ...(withReason ? { reason: reasons.get(id) } : {}),
    }))
    .sort((a, b) =>
      a.displayName === b.displayName
        ? a.personId.localeCompare(b.personId)
        : a.displayName.localeCompare(b.displayName),
    );
  return { count: people.length, people };
}

/**
 * P35-9: the undeliverable recipients a caller may know about: only Persons their
 * `workforce.read` covers, with age protection (hidden ones are neither listed nor counted);
 * the reason only with organization-wide `users.read` (decided by the caller).
 */
export async function undeliverableFor(
  reader: Parameters<typeof coverageFor>[0],
  viewer: { userId: string; grants: readonly EffectiveGrant[]; today: string; withReason: boolean },
  reasons: ReadonlyMap<string, UndeliverableReason>,
): Promise<Undeliverable> {
  if (reasons.size === 0) return { count: 0, people: [] };
  const c = await coverageFor(reader, viewer.userId, nonSelf(viewer.grants), [
    'workforce.read',
    'workforce.read_minors',
  ] as const);
  const visible = await visiblePeople(
    reader,
    { read: c['workforce.read'], minors: c['workforce.read_minors'] },
    viewer.today,
    [...reasons.keys()],
  );
  return undeliverableList(reasons.keys(), reasons, visible, viewer.withReason);
}

/**
 * The undeliverable view for a request's caller (publication, coverage, impact): `users.read`
 * organization-wide decides whether reasons are shown. Shared so every surface applies P35-9
 * identically.
 */
export async function undeliverableView(
  authz: AuthorizationService,
  reader: Parameters<typeof coverageFor>[0],
  auth: AuthContext,
  grants: readonly EffectiveGrant[],
  today: string,
  reasons: ReadonlyMap<string, UndeliverableReason>,
): Promise<Undeliverable> {
  if (reasons.size === 0) return { count: 0, people: [] };
  const withReason = await authz.grantsCover(grants, auth, 'users.read', ORGANIZATION_TARGET);
  return undeliverableFor(reader, { userId: auth.user.id, grants, today, withReason }, reasons);
}

/**
 * Security review L2: a stored undeliverable list (an idempotent replay) re-filtered for the
 * CURRENT caller: only Persons their `workforce.read` still covers (age protection included),
 * with current display names, and the stored reason only while they hold organization-wide
 * `users.read`. Never adds a Person or a reason that was not stored.
 */
export async function refilterUndeliverable(
  reader: Parameters<typeof coverageFor>[0],
  viewer: { userId: string; grants: readonly EffectiveGrant[]; today: string; withReason: boolean },
  stored: Undeliverable,
): Promise<Undeliverable> {
  if (stored.people.length === 0) return { count: 0, people: [] };
  const { userId, grants, today, withReason } = viewer;
  const c = await coverageFor(reader, userId, nonSelf(grants), [
    'workforce.read',
    'workforce.read_minors',
  ] as const);
  const visible = await visiblePeople(
    reader,
    { read: c['workforce.read'], minors: c['workforce.read_minors'] },
    today,
    stored.people.map((p) => p.personId),
  );
  const people = stored.people
    .filter((p) => visible.has(p.personId))
    .map((p) => ({
      personId: p.personId,
      displayName: visible.get(p.personId) as string,
      ...(withReason && p.reason ? { reason: p.reason } : {}),
    }))
    .sort((a, b) =>
      a.displayName === b.displayName
        ? a.personId.localeCompare(b.personId)
        : a.displayName.localeCompare(b.displayName),
    );
  return { count: people.length, people };
}
