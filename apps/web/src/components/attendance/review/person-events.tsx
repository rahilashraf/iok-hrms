'use client';

import {
  ATTENDANCE_EVENTS_MAX_DAYS,
  type ATTENDANCE_VOID_SCOPES,
  attendanceEventChangeResponseSchema,
  attendanceEventListSchema,
  MANUAL_ATTENDANCE_EVENT_TYPES,
  manualAttendanceEventResponseSchema,
  type ManualAttendanceEventType,
} from '@iok/contracts';
import { ArrowLeft, Plus } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { apiRequest } from '@/lib/api-client';
import { isCalendarDateParam } from '@/lib/attendance';
import {
  ATTENDANCE_EVIDENCE_ROUTES,
  buildEventCorrection,
  buildManualEvent,
  EVENT_SOURCE,
  EVENT_TYPE,
  type EvidenceChain,
  evidenceChains,
  rangeProblem,
  recentRange,
  torontoParts,
} from '@/lib/attendance-review';
import { formatCalendarDate, formatDateTime, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { ReasonDialog, ReviewError } from './review-ui';
import { usePersonNames } from './use-person-names';

type Change =
  | { readonly kind: 'CORRECT'; readonly chain: EvidenceChain }
  | { readonly kind: 'VOID'; readonly chain: EvidenceChain };

/**
 * A Person's recorded attendance evidence (Batch 4.6-min B; `GET /attendance/people/:id/events`):
 * every original record with its corrections and voids, oldest first. The API authorizes the
 * read (organization-wide, or coverage of every assignment on every date in the range) and a
 * hidden or protected Person is indistinguishable from a missing one. Records are never edited:
 * a correction or void appends new evidence naming the current chain head, so a change made by
 * someone else in the meantime is refused (`ALREADY_SUPERSEDED`) and the page asks to refresh.
 */
export function PersonEvents({ personId }: { personId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms, csrfToken, userId } = useSession();
  const today = todayInToronto();
  const fallback = recentRange(today);
  const qFrom = params.get('from');
  const qTo = params.get('to');
  const valid =
    isCalendarDateParam(qFrom) &&
    isCalendarDateParam(qTo) &&
    rangeProblem(qFrom, qTo, ATTENDANCE_EVENTS_MAX_DAYS) === null;
  const from = valid ? qFrom : fallback.from;
  const to = valid ? qTo : fallback.to;
  const [draft, setDraft] = useState({ from, to });
  const [draftProblem, setDraftProblem] = useState<string | null>(null);
  const canManage = perms.hasUnit('attendance.manage');
  const isOrg = perms.hasOrg('attendance.read');

  const query = useApiQuery(
    `${ATTENDANCE_EVIDENCE_ROUTES.personEvents(personId)}${queryString({ from, to })}`,
    attendanceEventListSchema,
  );
  const data =
    query.data && query.data.personId === personId && query.data.from === from && !query.loading
      ? query.data
      : null;
  const chains = data ? evidenceChains(data.items) : [];
  const names = usePersonNames([personId]);
  const name = names(personId);

  const [manualOpen, setManualOpen] = useState(false);
  const [change, setChange] = useState<Change | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const apply = (e: FormEvent) => {
    e.preventDefault();
    const p = rangeProblem(draft.from, draft.to, ATTENDANCE_EVENTS_MAX_DAYS);
    setDraftProblem(p);
    if (p) return;
    router.replace(`${pathname}${queryString({ from: draft.from, to: draft.to })}`);
  };

  return (
    <div className="space-y-5">
      <Link
        href={`/attendance/people/${personId}${queryString({ date: to })}`}
        className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
      >
        <ArrowLeft aria-hidden className="size-4" /> Attendance for the day
      </Link>
      <PageHeading
        title="Attendance records"
        description={`${name ?? 'Person'} · original records, with every correction and void`}
        actions={
          canManage ? (
            <Button
              icon={<Plus aria-hidden className="size-4" />}
              onClick={() => {
                setDone(null);
                setManualOpen(true);
              }}
            >
              Record an event
            </Button>
          ) : undefined
        }
      />
      <Card>
        <CardHeader title="Dates" />
        <CardBody>
          <form onSubmit={apply} className="grid gap-3 sm:grid-cols-3" noValidate>
            <Field
              label="From"
              type="date"
              value={draft.from}
              onChange={(e) => setDraft({ ...draft, from: e.target.value })}
            />
            <Field
              label="To"
              type="date"
              value={draft.to}
              onChange={(e) => setDraft({ ...draft, to: e.target.value })}
              error={draftProblem ?? undefined}
            />
            <div className="flex items-end">
              <Button type="submit">Show records</Button>
            </div>
          </form>
        </CardBody>
      </Card>

      {done ? (
        <Alert tone="success" title={done}>
          Attendance for the affected days is recalculated shortly; figures may change until then.
        </Alert>
      ) : null}

      {query.error && !query.loading ? (
        <ReviewError read error={query.error} onRefresh={query.reload} />
      ) : !data ? (
        <Spinner label="Loading records" />
      ) : chains.length === 0 ? (
        <Card>
          <CardBody>
            <p className="text-sm text-ink-muted">
              No records from {formatCalendarDate(from)} to {formatCalendarDate(to)}.
            </p>
          </CardBody>
        </Card>
      ) : (
        <ol className="space-y-3" aria-label="Records">
          {chains.map((chain) => (
            <ChainCard
              key={chain.root.id}
              chain={chain}
              me={userId}
              canManage={canManage}
              onChange={(kind) => {
                setDone(null);
                setChange({ kind, chain });
              }}
            />
          ))}
        </ol>
      )}

      {isOrg ? (
        <p className="text-sm">
          <Link
            href={`/attendance/people/${personId}/allocations${queryString({ date: to })}`}
            className="font-medium text-brand-700 hover:underline"
          >
            Allocation decisions
          </Link>
        </p>
      ) : null}

      <ManualEventDialog
        open={manualOpen}
        personId={personId}
        defaultDate={to}
        csrfToken={csrfToken}
        onClose={() => setManualOpen(false)}
        onRefresh={query.reload}
        onDone={(msg) => {
          setDone(msg);
          query.reload();
        }}
      />
      <ChangeDialog
        change={change}
        csrfToken={csrfToken}
        onClose={() => setChange(null)}
        onRefresh={query.reload}
        onDone={(msg) => {
          setDone(msg);
          query.reload();
        }}
      />
    </div>
  );
}

function actorText(event: EvidenceChain['root'], me: string): string {
  if (event.actorUserId !== null && event.actorUserId === me) return 'You';
  return EVENT_SOURCE[event.source];
}

function ChainCard({
  chain,
  me,
  canManage,
  onChange,
}: {
  chain: EvidenceChain;
  me: string;
  canManage: boolean;
  onChange: (kind: 'CORRECT' | 'VOID') => void;
}) {
  const { root } = chain;
  const headingId = `chain-${root.id}`;
  const corrected =
    !chain.voided && chain.effectiveAt !== null && chain.effectiveAt !== root.occurredAt;
  return (
    <li>
      <Card aria-labelledby={headingId}>
        <CardBody className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="font-medium text-ink">
              {EVENT_TYPE[root.type]} · {formatDateTime(root.occurredAt)}
            </h2>
            {chain.voided ? <StatusBadge tone="danger">Voided</StatusBadge> : null}
            {corrected ? <StatusBadge tone="info">Corrected</StatusBadge> : null}
          </div>
          <p className="text-sm text-ink-muted">
            {actorText(root, me)} · recorded {formatDateTime(root.receivedAt)}
          </p>
          {root.reason ? (
            <p className="text-sm break-words text-ink-muted">
              <span className="font-medium text-ink">Reason:</span> {root.reason}
            </p>
          ) : null}
          {corrected && chain.effectiveAt ? (
            <p className="text-sm text-ink">Time in force: {formatDateTime(chain.effectiveAt)}</p>
          ) : null}
          {chain.changes.length > 0 ? (
            <ol className="space-y-1 border-l-2 border-line pl-3 text-sm" aria-label="Changes">
              {chain.changes.map((c) => (
                <li key={c.id} className="break-words">
                  <span className="font-medium text-ink">
                    {c.type === 'CORRECTION' && c.correctedOccurredAt
                      ? `Corrected to ${formatDateTime(c.correctedOccurredAt)}`
                      : c.voidScope === 'LAST_CORRECTION'
                        ? 'Last correction undone'
                        : EVENT_TYPE[c.type]}
                  </span>
                  <span className="text-ink-muted">
                    {' '}
                    · {actorText(c, me)} · {formatDateTime(c.receivedAt)}
                    {c.reason ? ` · ${c.reason}` : ''}
                  </span>
                </li>
              ))}
            </ol>
          ) : null}
          {canManage && chain.changeable ? (
            <div className="flex flex-wrap gap-2 pt-1">
              <Button variant="secondary" onClick={() => onChange('CORRECT')}>
                Correct time
              </Button>
              <Button variant="secondary" onClick={() => onChange('VOID')}>
                Void…
              </Button>
            </div>
          ) : null}
        </CardBody>
      </Card>
    </li>
  );
}

function ManualEventDialog({
  open,
  personId,
  defaultDate,
  csrfToken,
  onClose,
  onRefresh,
  onDone,
}: {
  open: boolean;
  personId: string;
  defaultDate: string;
  csrfToken: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onDone: (message: string) => void;
}) {
  const [type, setType] = useState<ManualAttendanceEventType | ''>('');
  const [date, setDate] = useState(defaultDate);
  const [time, setTime] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const operation = useIdempotentOperation();
  // Start from the page's current date each time the dialog opens.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setDate(defaultDate);
  }
  const close = (outcomeUnknown = false) => {
    setType('');
    setDate(defaultDate);
    setTime('');
    setErrors({});
    if (!outcomeUnknown) operation.reset();
    onClose();
  };
  const check = () => {
    const built = buildManualEvent(personId, { type, date, time, reason: 'xxxxx' });
    const errs = built.ok ? {} : { ...built.errors };
    delete errs.reason;
    setErrors(errs);
    return Object.keys(errs).length > 0;
  };
  return (
    <ReasonDialog
      open={open}
      title="Record an attendance event"
      description="For a punch that was not recorded at the kiosk. The record is marked as entered by staff, with your reason. You cannot record your own attendance."
      submitLabel="Record event"
      extraProblem={check}
      onClose={close}
      onRefresh={onRefresh}
      onSubmit={async (reason, run) => {
        const built = buildManualEvent(personId, { type, date, time, reason });
        if (!built.ok) {
          setErrors(built.errors);
          return false;
        }
        const res = await run(() =>
          apiRequest(ATTENDANCE_EVIDENCE_ROUTES.manual, {
            method: 'POST',
            csrfToken,
            body: built.body,
            idempotencyKey: operation.keyFor(built.body),
            schema: manualAttendanceEventResponseSchema,
          }),
        );
        if (!res) return false;
        operation.reset();
        onDone(
          res.replayed
            ? 'This event had already been recorded.'
            : `${EVENT_TYPE[res.data.type]} recorded for ${formatDateTime(res.data.occurredAt)}.`,
        );
        return true;
      }}
    >
      <Select
        label="Event"
        value={type}
        onChange={(e) => setType(e.target.value as ManualAttendanceEventType | '')}
        error={errors.type}
        options={[
          { value: '', label: 'Choose…' },
          ...MANUAL_ATTENDANCE_EVENT_TYPES.map((t) => ({ value: t, label: EVENT_TYPE[t] })),
        ]}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          error={errors.date}
        />
        <Field
          label="Time (Toronto)"
          type="time"
          value={time}
          onChange={(e) => setTime(e.target.value)}
          error={errors.time}
        />
      </div>
    </ReasonDialog>
  );
}

function ChangeDialog({
  change,
  csrfToken,
  onClose,
  onRefresh,
  onDone,
}: {
  change: Change | null;
  csrfToken: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onDone: (message: string) => void;
}) {
  const chain = change?.chain ?? null;
  const prefill = chain?.effectiveAt ? torontoParts(chain.effectiveAt) : { date: '', time: '' };
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [scope, setScope] = useState<(typeof ATTENDANCE_VOID_SCOPES)[number]>('EVENT');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [forRoot, setForRoot] = useState<string | null>(null);
  const operation = useIdempotentOperation();
  // Prefill once per chain opened (state is reset when another chain is opened).
  if (chain && forRoot !== chain.root.id) {
    setForRoot(chain.root.id);
    setDate(prefill.date);
    setTime(prefill.time);
    setScope('EVENT');
    setErrors({});
  }
  const close = (outcomeUnknown = false) => {
    setForRoot(null);
    if (!outcomeUnknown) operation.reset();
    onClose();
  };
  if (!change || !chain) return null;
  const label = EVENT_TYPE[chain.root.type];
  const isCorrect = change.kind === 'CORRECT';
  return (
    <ReasonDialog
      open
      title={isCorrect ? `Correct the time: ${label}` : `Void: ${label}`}
      tone={isCorrect ? 'primary' : 'danger'}
      description={
        isCorrect
          ? `Currently ${chain.effectiveAt ? formatDateTime(chain.effectiveAt) : 'not in force'}. The original record is kept; the correction is added with your reason.`
          : 'Voiding keeps the original record but stops it counting. A clock-in void also voids its session; the session may be rebuilt from the remaining records.'
      }
      submitLabel={isCorrect ? 'Save correction' : 'Void'}
      extraProblem={
        isCorrect
          ? () => {
              const b = buildEventCorrection({ date, time, reason: 'xxxxx' });
              const errs: Record<string, string> = b.ok ? {} : { ...b.errors };
              delete errs.reason;
              if (b.ok && sameMinute(b.body.correctedOccurredAt, chain.effectiveAt)) {
                errs.time = 'Enter a time different from the current one.';
              }
              setErrors(errs);
              return Object.keys(errs).length > 0;
            }
          : undefined
      }
      onClose={close}
      onRefresh={onRefresh}
      onSubmit={async (reason, run) => {
        let body: Record<string, unknown>;
        if (isCorrect) {
          const b = buildEventCorrection({ date, time, reason });
          if (!b.ok) {
            setErrors(b.errors);
            return false;
          }
          if (sameMinute(b.body.correctedOccurredAt, chain.effectiveAt)) return false;
          body = b.body;
        } else {
          body = { voidScope: scope, reason };
        }
        // The current chain head: a change made since loading is refused, never re-aimed.
        const target = chain.headEventId;
        const res = await run(() =>
          apiRequest(
            isCorrect
              ? ATTENDANCE_EVIDENCE_ROUTES.correct(target)
              : ATTENDANCE_EVIDENCE_ROUTES.void(target),
            {
              method: 'POST',
              csrfToken,
              body,
              idempotencyKey: operation.keyFor({ target, kind: change.kind, ...body }),
              schema: attendanceEventChangeResponseSchema,
            },
          ),
        );
        if (!res) return false;
        operation.reset();
        onDone(
          res.data.result === 'CORRECTED'
            ? `${label} corrected to ${res.data.effectiveOccurredAt ? formatDateTime(res.data.effectiveOccurredAt) : 'the new time'}.`
            : res.data.voidScope === 'LAST_CORRECTION'
              ? 'Last correction undone.'
              : `${label} voided.`,
        );
        setForRoot(null);
        return true;
      }}
    >
      {isCorrect ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Corrected date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            error={errors.date}
          />
          <Field
            label="Corrected time (Toronto)"
            type="time"
            value={time}
            onChange={(e) => setTime(e.target.value)}
            error={errors.time}
          />
        </div>
      ) : chain.hasCorrection ? (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-ink">What to void</legend>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="radio"
              name="void-scope"
              className="size-5"
              checked={scope === 'LAST_CORRECTION'}
              onChange={() => setScope('LAST_CORRECTION')}
            />
            Undo the last correction only
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input
              type="radio"
              name="void-scope"
              className="size-5"
              checked={scope === 'EVENT'}
              onChange={() => setScope('EVENT')}
            />
            Void the record entirely
          </label>
        </fieldset>
      ) : null}
    </ReasonDialog>
  );
}

/**
 * The entry is to the minute: a time equal to the current one's minute would only drop its
 * seconds (an unintended correction), so it is refused before sending.
 */
function sameMinute(iso: string, current: string | null): boolean {
  if (current === null) return false;
  return Date.parse(iso) === Math.floor(Date.parse(current) / 60_000) * 60_000;
}
