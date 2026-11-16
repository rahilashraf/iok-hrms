'use client';

import {
  OVERLAP_AUTHORIZATION_KINDS,
  type Overlap,
  type OverlapAuthorization,
  overlapAuthorizationListResponseSchema,
  overlapAuthorizationSchema,
  overlapListResponseSchema,
  type OverlapSide,
  revokeOverlapAuthorizationResponseSchema,
  type RevokeOverlapAuthorizationResponse,
  SCHEDULE_MAX_RANGE_DAYS,
  SCHEDULE_ROUTES,
} from '@iok/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useMemo, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { PersonPicker } from '@/components/workforce/person-picker';
import { ErrorWithReload, FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { formatDateTime, formatTime, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { addDays, daysBetween, formatLongDate, isDate } from '@/lib/scheduling';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, queryString } from '@/lib/workforce';
import { useProgramOptions } from './schedule-ui';
import { type NameLookup, useAssignmentNames } from './use-assignment-names';

const KIND_LABEL: Record<
  (typeof OVERLAP_AUTHORIZATION_KINDS)[number],
  { label: string; help: string }
> = {
  STANDING: { label: 'Standing', help: 'Every overlap of these two assignments, until revoked.' },
  TEMPORARY: { label: 'Temporary', help: 'Overlaps between two dates.' },
  ONE_TIME: { label: 'One time', help: 'Only the named duties.' },
};

const STATE_LABEL: Record<
  OverlapAuthorization['state'],
  { label: string; tone: 'success' | 'neutral' }
> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  EXPIRED: { label: 'Expired', tone: 'neutral' },
  REVOKED: { label: 'Revoked', tone: 'neutral' },
};

/** Placeholder for a person opened from a link, until the API's data names them. */
const LINKED = '\u0000linked';

/** One side: full details when the API gives them, otherwise only "busy elsewhere" (S29, O3). */
function SideText({ side, names }: { side: OverlapSide; names: NameLookup }) {
  if (side.visibility === 'BUSY') {
    return <span className="text-ink-muted">Busy in another program during this time</span>;
  }
  const n = names(side.assignmentId);
  return (
    <span>
      <span className="font-medium text-ink">
        {n ? `${n.positionTitle} · ${n.programName}` : 'Duty'}
      </span>
      {side.label ? <span className="text-ink-muted"> · {side.label}</span> : null}
      <span className="text-ink-muted">
        {' '}
        · {formatTime(side.startAt)}–{formatTime(side.endAt)}
      </span>
    </span>
  );
}

function personOf(o: Overlap, names: NameLookup): string {
  for (const side of [o.a, o.b]) {
    if (side.visibility === 'FULL') {
      const n = names(side.assignmentId);
      if (n) return n.personName;
    }
  }
  return 'A person';
}

/** `POST /schedules/overlap-authorizations` (both sides must be visible to propose it here). */
function AuthorizeDialog({
  overlap,
  names,
  onClose,
  onDone,
}: {
  overlap: Overlap & {
    a: Extract<OverlapSide, { visibility: 'FULL' }>;
    b: Extract<OverlapSide, { visibility: 'FULL' }>;
  };
  names: NameLookup;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const operation = useIdempotentOperation();
  const [kind, setKind] = useState<(typeof OVERLAP_AUTHORIZATION_KINDS)[number]>('ONE_TIME');
  const [validFrom, setValidFrom] = useState(overlap.a.localDate);
  const [validTo, setValidTo] = useState(overlap.a.localDate);
  const [statement, setStatement] = useState('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (!statement.trim()) found.compatibilityStatement = 'Explain why both duties are compatible.';
    if (!reason.trim()) found.reason = 'Give a reason.';
    if (kind === 'TEMPORARY' && (!isDate(validFrom) || !isDate(validTo) || validTo < validFrom))
      found.validTo = 'Enter a valid period.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    const body = {
      personId: overlap.personId,
      assignmentAId: overlap.a.assignmentId,
      assignmentBId: overlap.b.assignmentId,
      kind,
      ...(kind === 'TEMPORARY' ? { validFrom, validTo } : {}),
      ...(kind === 'ONE_TIME'
        ? { occurrenceIds: [overlap.a.occurrenceId, overlap.b.occurrenceId] }
        : {}),
      compatibilityStatement: statement.trim(),
      reason: reason.trim(),
    };
    void run(async () => {
      await apiRequest(SCHEDULE_ROUTES.overlapAuthorizations, {
        method: 'POST',
        body,
        csrfToken,
        schema: overlapAuthorizationSchema,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      onDone('Overlap approved. Publishing these duties is no longer blocked by it.');
    });
  }

  const errors = {
    ...fieldErrorsOf(error, ['compatibilityStatement', 'reason', 'validFrom', 'validTo']),
    ...local,
  };
  return (
    <FormDialog
      open
      size="lg"
      title="Approve the overlap"
      description={`${personOf(overlap, names)}: both duties at the same time on ${formatLongDate(overlap.a.localDate)}. You need overlap approval for both programs, and you can never approve your own.`}
      submitLabel="Approve overlap"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      <ul className="space-y-1 rounded-control border border-line p-3 text-sm">
        <li>
          <SideText side={overlap.a} names={names} />
        </li>
        <li>
          <SideText side={overlap.b} names={names} />
        </li>
      </ul>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">How long it applies</legend>
        {OVERLAP_AUTHORIZATION_KINDS.map((k) => (
          <label key={k} className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="kind"
              className="mt-1"
              checked={kind === k}
              onChange={() => setKind(k)}
            />
            <span>
              <span className="font-medium">{KIND_LABEL[k].label}</span>
              <span className="block text-ink-muted">{KIND_LABEL[k].help}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {kind === 'TEMPORARY' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="From"
            type="date"
            value={validFrom}
            onChange={(e) => setValidFrom(e.target.value)}
          />
          <Field
            label="To"
            type="date"
            value={validTo}
            error={errors.validTo ?? null}
            onChange={(e) => setValidTo(e.target.value)}
          />
        </div>
      ) : null}
      <TextArea
        label="Why both duties are compatible (required)"
        hint="For example: the same room, and one duty is supervision only."
        value={statement}
        maxLength={500}
        error={errors.compatibilityStatement ?? null}
        onChange={(e) => setStatement(e.target.value)}
      />
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={500}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

/** Revoke, with the published overlaps it currently covers listed first (G10). */
function RevokeDialog({
  authorization,
  names,
  onClose,
  onDone,
  onReload,
}: {
  authorization: OverlapAuthorization;
  names: NameLookup;
  onClose: () => void;
  onDone: (result: RevokeOverlapAuthorizationResponse) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<string | null>(null);
  const today = todayInToronto();
  const affected = useApiQuery(
    `${SCHEDULE_ROUTES.overlaps}${queryString({
      personId: authorization.personId,
      from: today,
      to: addDays(today, SCHEDULE_MAX_RANGE_DAYS - 1),
      view: 'PUBLISHED',
      status: 'AUTHORIZED',
      limit: 500,
    })}`,
    overlapListResponseSchema,
  );
  const covered = (affected.data?.items ?? []).filter(
    (o) => o.authorizationId === authorization.id,
  );

  return (
    <FormDialog
      open
      size="lg"
      title="Revoke the overlap approval"
      description="Published duties it covers stay published but become unauthorized overlaps that need attention. Future publications are blocked until a new approval."
      submitLabel="Revoke"
      cancelLabel="Keep approval"
      tone="danger"
      busy={busy}
      error={error}
      onClose={onClose}
      onReload={onReload}
      onSubmit={() => {
        if (!reason.trim()) {
          setLocal('Give a reason.');
          return;
        }
        setLocal(null);
        void run(async () => {
          const res = await apiRequest(
            SCHEDULE_ROUTES.revokeOverlapAuthorization(authorization.id),
            {
              method: 'POST',
              body: { version: authorization.version, reason: reason.trim() },
              csrfToken,
              schema: revokeOverlapAuthorizationResponseSchema,
            },
          );
          onDone(res.data);
        });
      }}
    >
      <section aria-labelledby="revoke-affected">
        <h3 id="revoke-affected" className="text-sm font-semibold text-ink">
          Published overlaps it covers now (next {SCHEDULE_MAX_RANGE_DAYS} days)
        </h3>
        {affected.error ? (
          <ErrorWithReload error={affected.error} onReload={affected.reload} />
        ) : !affected.data ? (
          <Spinner label="Checking affected duties" />
        ) : covered.length === 0 ? (
          <p className="text-sm text-ink-muted">None that you can see.</p>
        ) : (
          <ul className="mt-1 space-y-1 text-sm">
            {covered.map((o) => (
              <li key={`${o.overlapStartAt}-${JSON.stringify(o.a)}`}>
                {formatDateTime(o.overlapStartAt)}–{formatTime(o.overlapEndAt)}:{' '}
                <SideText side={o.a} names={names} /> and <SideText side={o.b} names={names} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={500}
        error={local ?? fieldErrorsOf(error, ['reason']).reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

function isFull(o: Overlap): o is Overlap & {
  a: Extract<OverlapSide, { visibility: 'FULL' }>;
  b: Extract<OverlapSide, { visibility: 'FULL' }>;
} {
  return o.a.visibility === 'FULL' && o.b.visibility === 'FULL';
}

/**
 * Overlap Management (brief §6; Batch 3.3 API). Another program's side is shown only as "busy"
 * unless the API returns it in full (S29); approval and revocation need
 * `schedules.approve_overlap` covering both programs, never for one's own duties (S10). The
 * buttons are usability only: the API decides.
 */
export function OverlapsPage() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms } = useSession();
  const { programs } = useProgramOptions();
  const today = todayInToronto();
  const canManage = perms.hasUnit('schedules.manage');
  const canApprove = perms.hasUnit('schedules.approve_overlap');
  const from = isDate(params.get('from') ?? '') ? (params.get('from') as string) : today;
  const to = isDate(params.get('to') ?? '') ? (params.get('to') as string) : addDays(from, 27);
  const personId = params.get('person') ?? '';
  const programId = params.get('program') ?? '';
  const status = params.get('status') ?? '';
  const view = params.get('view') === 'PUBLISHED' || !canManage ? 'PUBLISHED' : 'WORKING';
  const [form, setForm] = useState({ from, to, programId, status, view });
  const [person, setPerson] = useState<{ id: string; displayName: string } | null>(
    personId ? { id: personId, displayName: LINKED } : null,
  );
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [approve, setApprove] = useState<Overlap | null>(null);
  const [revoke, setRevoke] = useState<OverlapAuthorization | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [revoked, setRevoked] = useState<RevokeOverlapAuthorizationResponse | null>(null);
  const messageRef = useRef<HTMLDivElement>(null);

  const overlaps = useApiQuery(
    `${SCHEDULE_ROUTES.overlaps}${queryString({
      from,
      to,
      view,
      limit: 200,
      ...(personId ? { personId } : {}),
      ...(programId ? { programId } : {}),
      ...(status ? { status } : {}),
    })}`,
    overlapListResponseSchema,
  );
  const authorizations = useApiQuery(
    `${SCHEDULE_ROUTES.overlapAuthorizations}${queryString({
      limit: 100,
      ...(personId ? { personId } : {}),
    })}`,
    overlapAuthorizationListResponseSchema,
  );
  const ids = useMemo(() => {
    const out: string[] = [];
    for (const o of overlaps.data?.items ?? []) {
      for (const side of [o.a, o.b]) if (side.visibility === 'FULL') out.push(side.assignmentId);
    }
    for (const a of authorizations.data?.items ?? []) out.push(a.assignmentAId, a.assignmentBId);
    return [...new Set(out)];
  }, [overlaps.data, authorizations.data]);
  const names = useAssignmentNames(ids, programId || null);
  // UX review #8: a person opened from a link is named from the API's own (scoped) data.
  const personName = (() => {
    if (!personId) return null;
    for (const o of overlaps.data?.items ?? []) {
      if (o.personId !== personId) continue;
      const n = personOf(o, names);
      if (n !== 'A person') return n;
    }
    for (const a of authorizations.data?.items ?? []) {
      if (a.personId !== personId) continue;
      const n = names(a.assignmentAId) ?? names(a.assignmentBId);
      if (n) return n.personName;
    }
    return null;
  })();
  const shownPerson =
    person && person.id === personId && person.displayName === LINKED
      ? {
          id: person.id,
          displayName:
            personName ?? (overlaps.data ? 'This person (name not available)' : 'Loading person…'),
        }
      : person;

  function apply() {
    if (!isDate(form.from) || !isDate(form.to) || form.to < form.from) {
      setRangeError('Enter a valid date range.');
      return;
    }
    if (daysBetween(form.from, form.to) + 1 > SCHEDULE_MAX_RANGE_DAYS) {
      setRangeError(`The range is at most ${SCHEDULE_MAX_RANGE_DAYS} days.`);
      return;
    }
    setRangeError(null);
    const next = new URLSearchParams({ from: form.from, to: form.to });
    if (form.programId) next.set('program', form.programId);
    if (form.status) next.set('status', form.status);
    if (form.view === 'PUBLISHED') next.set('view', 'PUBLISHED');
    if (person) next.set('person', person.id);
    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
  }

  const done = (text: string) => {
    setApprove(null);
    setMessage(text);
    overlaps.reload();
    authorizations.reload();
    requestAnimationFrame(() => messageRef.current?.focus());
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title="Overlaps"
        description="When one person has two duties at the same time. Unapproved overlaps block publishing; approved ones are allowed."
      />
      <Card>
        <CardBody className="space-y-3">
          <form
            noValidate
            className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 lg:items-end"
            onSubmit={(e) => {
              e.preventDefault();
              apply();
            }}
          >
            <Field
              label="From"
              type="date"
              value={form.from}
              onChange={(e) => setForm({ ...form, from: e.target.value })}
            />
            <Field
              label="To"
              type="date"
              value={form.to}
              onChange={(e) => setForm({ ...form, to: e.target.value })}
            />
            <Select
              label="Program"
              value={form.programId}
              onChange={(e) => setForm({ ...form, programId: e.target.value })}
              options={[
                { value: '', label: 'All my programs' },
                ...programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <Select
              label="Status"
              value={form.status}
              onChange={(e) => setForm({ ...form, status: e.target.value })}
              options={[
                { value: '', label: 'All' },
                { value: 'UNAUTHORIZED', label: 'Needs approval' },
                { value: 'AUTHORIZED', label: 'Approved' },
              ]}
            />
            {canManage ? (
              <Select
                label="Schedule"
                value={form.view}
                onChange={(e) => setForm({ ...form, view: e.target.value })}
                options={[
                  { value: 'WORKING', label: 'Being prepared (with drafts)' },
                  { value: 'PUBLISHED', label: 'Published' },
                ]}
              />
            ) : null}
            {perms.has('workforce.read') ? (
              <PersonPicker label="Person" value={shownPerson} onChange={setPerson} />
            ) : null}
            <Button type="submit" loading={overlaps.loading}>
              Show overlaps
            </Button>
          </form>
          {rangeError ? <Alert tone="danger">{rangeError}</Alert> : null}
        </CardBody>
      </Card>

      <div ref={messageRef} tabIndex={-1} className="focus:outline-none">
        {message ? <Alert tone="success">{message}</Alert> : null}
        {revoked ? (
          <Alert tone="warning" title="Approval revoked">
            {revoked.affected.count === 0
              ? 'No published overlap is affected.'
              : `${revoked.affected.count} published overlap${revoked.affected.count === 1 ? ' is' : 's are'} now unauthorized. Change one of the duties or approve again.`}
            {revoked.affected.overlaps.length > 0 ? (
              <ul className="mt-1 list-disc pl-5">
                {revoked.affected.overlaps.map((o) => (
                  <li key={`${o.overlapStartAt}-${JSON.stringify(o.a)}`}>
                    {formatDateTime(o.overlapStartAt)}–{formatTime(o.overlapEndAt)}
                  </li>
                ))}
              </ul>
            ) : null}
          </Alert>
        ) : null}
      </div>

      <Card>
        <CardHeader
          title="Overlapping duties"
          description={`${formatLongDate(from)} to ${formatLongDate(to)} · ${view === 'WORKING' ? 'including duties being prepared' : 'published duties'}`}
        />
        {overlaps.error ? (
          <CardBody>
            <ErrorWithReload error={overlaps.error} onReload={overlaps.reload} />
          </CardBody>
        ) : !overlaps.data ? (
          <CardBody>
            <Spinner label="Loading overlaps" />
          </CardBody>
        ) : overlaps.data.items.length === 0 ? (
          <EmptyState title="No overlaps">
            Nobody has two duties at the same time in this view.
          </EmptyState>
        ) : (
          <ul className="divide-y divide-line">
            {overlaps.data.items.map((o) => (
              <li
                key={`${o.personId}-${o.overlapStartAt}-${o.a.visibility === 'FULL' ? o.a.occurrenceId : 'busy'}-${o.b.visibility === 'FULL' ? o.b.occurrenceId : 'busy'}`}
                className="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 space-y-1 text-sm">
                  <p className="font-medium text-ink">
                    {personOf(o, names)} · {formatDateTime(o.overlapStartAt)}–
                    {formatTime(o.overlapEndAt)}
                  </p>
                  <ul className="space-y-0.5">
                    <li>
                      <SideText side={o.a} names={names} />
                    </li>
                    <li>
                      <SideText side={o.b} names={names} />
                    </li>
                  </ul>
                  <div className="flex flex-wrap gap-1">
                    <StatusBadge tone={o.status === 'AUTHORIZED' ? 'neutral' : 'danger'} wrap>
                      {o.status === 'AUTHORIZED' ? 'Approved' : 'Not approved — blocks publishing'}
                    </StatusBadge>
                    {o.differentLocations ? (
                      <StatusBadge tone="warning">Different locations</StatusBadge>
                    ) : null}
                  </div>
                </div>
                {canApprove && o.status === 'UNAUTHORIZED' && isFull(o) ? (
                  <Button
                    variant="secondary"
                    className="min-h-9 px-3"
                    onClick={() => {
                      setMessage(null);
                      setRevoked(null);
                      setApprove(o);
                    }}
                  >
                    Approve overlap
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {overlaps.data?.nextCursor ? (
          <CardBody>
            <p className="text-sm text-ink-muted">
              Showing the first 200. Narrow the dates or choose a person.
            </p>
          </CardBody>
        ) : null}
      </Card>

      <Card>
        <CardHeader
          title="Overlap approvals"
          description="Standing, temporary and one-time approvals you can see."
        />
        {authorizations.error ? (
          <CardBody>
            <ErrorWithReload error={authorizations.error} onReload={authorizations.reload} />
          </CardBody>
        ) : !authorizations.data ? (
          <CardBody>
            <Spinner label="Loading approvals" />
          </CardBody>
        ) : authorizations.data.items.length === 0 ? (
          <EmptyState title="No approvals">Nothing has been approved yet.</EmptyState>
        ) : (
          <ul className="divide-y divide-line">
            {authorizations.data.items.map((a) => {
              const n = names(a.assignmentAId);
              const m = names(a.assignmentBId);
              return (
                <li
                  key={a.id}
                  className="flex flex-col gap-2 px-5 py-3 text-sm sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium text-ink">
                      {n?.personName ?? m?.personName ?? 'A person'} ·{' '}
                      {n ? n.programName : 'another program'} and{' '}
                      {m ? m.programName : 'another program'}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      <StatusBadge tone="info">{KIND_LABEL[a.kind].label}</StatusBadge>
                      <StatusBadge tone={STATE_LABEL[a.state].tone}>
                        {STATE_LABEL[a.state].label}
                      </StatusBadge>
                    </div>
                    <p className="text-ink-muted">
                      {a.kind === 'TEMPORARY' && a.validFrom && a.validTo
                        ? `${formatLongDate(a.validFrom)} to ${formatLongDate(a.validTo)}`
                        : a.kind === 'ONE_TIME'
                          ? `${a.occurrences.length + a.coverage.length} named duties or cover`
                          : `Since ${formatDateTime(a.approvedAt)}`}
                    </p>
                    {a.approvalDetails === 'FULL' && a.compatibilityStatement ? (
                      <p className="text-ink-muted">Why compatible: {a.compatibilityStatement}</p>
                    ) : null}
                    {a.approvalDetails === 'WITHHELD' ? (
                      <p className="text-ink-muted">
                        Approval details are visible to overlap approvers only.
                      </p>
                    ) : null}
                  </div>
                  {canApprove && a.state === 'ACTIVE' && a.approvalDetails === 'FULL' ? (
                    <Button
                      variant="ghost"
                      className="min-h-9 px-3"
                      onClick={() => {
                        setMessage(null);
                        setRevoked(null);
                        setRevoke(a);
                      }}
                    >
                      Revoke
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {approve && isFull(approve) ? (
        <AuthorizeDialog
          overlap={approve}
          names={names}
          onClose={() => setApprove(null)}
          onDone={done}
        />
      ) : null}
      {revoke ? (
        <RevokeDialog
          authorization={revoke}
          names={names}
          onClose={() => setRevoke(null)}
          onReload={() => {
            setRevoke(null);
            authorizations.reload();
            overlaps.reload();
          }}
          onDone={(result) => {
            setRevoke(null);
            setRevoked(result);
            overlaps.reload();
            authorizations.reload();
            requestAnimationFrame(() => messageRef.current?.focus());
          }}
        />
      ) : null}
    </div>
  );
}
