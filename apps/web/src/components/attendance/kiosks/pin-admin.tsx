'use client';

import {
  ATTENDANCE_NUMBER_PATTERN,
  type AttendanceIdentity,
  attendanceIdentitySchema,
  issuePinResponseSchema,
  KIOSK_ROUTES,
  personDetailSchema,
  personListResponseSchema,
} from '@iok/contracts';
import { KeyRound, Lock, LockOpen, Pause, Play, Search } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { PolicyReason, policyReasonProblem } from '@/components/attendance/policies/policy-ui';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { outcomeUnknown } from '@/lib/attendance-policies';
import { formatDateTime } from '@/lib/format';
import { identityOperations, identitySummary } from '@/lib/kiosk-admin';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import {
  KioskError,
  KioskReadError,
  OneTimeSecretDialog,
  type PendingSecretRequest,
  PendingSecretNotice,
  usePendingSecretRequest,
  useSettleOnError,
} from './kiosk-ui';

/**
 * Find a Person for PIN administration (FRONTEND-AND-UX §2.9). Results come from `GET /people`,
 * which the API filters to the Persons the caller may see (scope and age protection). Whether the
 * caller may change a Person's PIN is decided by the API on the Person's page.
 */
export function PinSearch() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const q = (params.get('q') ?? '').trim().slice(0, 100);
  const [text, setText] = useState(q);
  const results = useApiQuery(
    q ? `/people${queryString({ q, pageSize: 25, status: 'ACTIVE' })}` : null,
    personListResponseSchema,
  );

  return (
    <div className="space-y-5">
      <PageHeading
        title="Kiosk PINs"
        description="Attendance numbers and kiosk PINs. Find a person, then manage their number and PIN. PINs are never shown after they are issued."
      />
      <Card>
        <CardBody>
          <form
            role="search"
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const v = text.trim();
              router.replace(v ? `${pathname}?q=${encodeURIComponent(v)}` : pathname);
            }}
          >
            <div className="min-w-0 flex-1">
              <Field
                label="Find a person"
                hint="Search by name. Only people within your access are listed."
                maxLength={100}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </div>
            <Button type="submit" icon={<Search aria-hidden className="size-4" />}>
              Search
            </Button>
          </form>
        </CardBody>
      </Card>
      {!q ? null : results.error && !results.loading ? (
        <KioskReadError error={results.error} what="list" onRetry={results.reload} />
      ) : !results.data ? (
        <Spinner label="Searching" />
      ) : results.data.items.length === 0 ? (
        <EmptyState title="No one found">No person within your access matches.</EmptyState>
      ) : (
        <ul aria-label="People" className="space-y-2">
          {results.data.items.map((p) => (
            <li key={p.id}>
              <Link
                href={`/attendance/pins/${p.id}`}
                className="flex min-h-11 items-center rounded-card border border-line bg-surface px-4 py-2 font-medium break-words text-brand-700 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
              >
                {p.displayName}
              </Link>
            </li>
          ))}
        </ul>
      )}
      <p className="text-sm text-ink-muted">
        To set your own kiosk PIN, use{' '}
        <Link href="/my-attendance/pin" className="text-brand-700 underline underline-offset-2">
          My Attendance, Kiosk PIN
        </Link>
        .
      </p>
    </div>
  );
}

type Op = 'number' | 'pin' | 'unlock' | 'suspend' | 'restore';

const SIMPLE: Record<
  'unlock' | 'suspend' | 'restore',
  { title: string; submit: string; description: string; done: string }
> = {
  unlock: {
    title: 'Unlock the PIN',
    submit: 'Unlock',
    description:
      'Clears the temporary lockouts after wrong PINs, on every device. A suspension is not lifted.',
    done: 'PIN unlocked.',
  },
  suspend: {
    title: 'Suspend the PIN',
    submit: 'Suspend',
    description:
      'The person cannot use any kiosk until the PIN is restored. Open kiosk sessions on screen end at once.',
    done: 'PIN suspended.',
  },
  restore: {
    title: 'Restore the PIN',
    submit: 'Restore',
    description:
      'Lifts the suspension only. The person must still be eligible at the kiosk (assignment and policy).',
    done: 'PIN restored.',
  },
};

/**
 * One Person's attendance number and PIN (API-CONTRACTS §4; P4-D4, P4-O1). The PIN itself is
 * never read back: only whether one is set, how and when. A new PIN is shown once.
 *
 * The API decides every change (4.2-Q3): `attendance.manage_pins` covering every current
 * assignment of the Person, or organization-wide; age-protected Persons also need
 * `workforce.read_minors`; never for oneself (`SELF_ENTRY`); MFA. A Person the caller may not see
 * is answered like a missing one.
 */
export function PinPerson({ personId }: { personId: string }) {
  const person = useApiQuery(`/people/${personId}`, personDetailSchema);
  const identity = useApiQuery(
    `${KIOSK_ROUTES.identities}${queryString({ personId })}`,
    attendanceIdentitySchema,
  );
  const [op, setOp] = useState<Op | null>(null);
  const pinRequest = usePendingSecretRequest<{ reason: string }>();
  const [notice, setNotice] = useState<string | null>(null);
  const id = identity.data;

  if (identity.error && !identity.loading && !id) {
    return (
      <div className="space-y-5">
        <PageHeading title="Kiosk PIN" />
        <KioskReadError error={identity.error} what="person" onRetry={identity.reload} />
      </div>
    );
  }
  if (!id) return <Spinner label="Loading the attendance identity" />;
  const name = person.data?.id === personId ? person.data.displayName : 'This person';
  const summary = identitySummary(id);
  const ops = identityOperations(id);
  const done = (text: string) => {
    setOp(null);
    setNotice(text);
    identity.reload();
  };
  const reload = () => {
    setOp(null);
    identity.reload();
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title={`Kiosk PIN: ${name}`}
        description="The attendance number and PIN this person uses at kiosks."
      />
      {notice ? (
        <Alert tone="success" title={notice}>
          <Button variant="secondary" className="mt-2" onClick={() => setNotice(null)}>
            Close
          </Button>
        </Alert>
      ) : null}
      <Card>
        <CardHeader title="Attendance identity" />
        <CardBody>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-ink-muted">Attendance number</dt>
              <dd className="mt-0.5 font-mono">{summary.number}</dd>
            </div>
            <div>
              <dt className="text-ink-muted">PIN</dt>
              <dd className="mt-0.5">
                {summary.pin}
                {id.pinSetAt ? `, ${formatDateTime(id.pinSetAt)}` : ''}
              </dd>
            </div>
            <div>
              <dt className="text-ink-muted">State</dt>
              <dd className="mt-0.5 flex flex-wrap gap-1">
                {id.suspended ? <StatusBadge tone="danger">Suspended</StatusBadge> : null}
                {id.lockedUntil || id.deviceLocks > 0 ? (
                  <StatusBadge tone="warning">Locked</StatusBadge>
                ) : null}
                <span>{summary.state}</span>
              </dd>
            </div>
            <div>
              <dt className="text-ink-muted">Kiosk eligibility today</dt>
              <dd className="mt-0.5">
                {id.eligibility === 'ELIGIBLE'
                  ? 'Eligible (decided at the kiosk from assignments and policies)'
                  : 'Not eligible (no current assignment or policy allows kiosk use)'}
              </dd>
            </div>
            {id.lockedUntil ? (
              <div>
                <dt className="text-ink-muted">Locked until</dt>
                <dd className="mt-0.5">{formatDateTime(id.lockedUntil)}</dd>
              </div>
            ) : null}
            {id.suspendedAt ? (
              <div>
                <dt className="text-ink-muted">Suspended on</dt>
                <dd className="mt-0.5">{formatDateTime(id.suspendedAt)}</dd>
              </div>
            ) : null}
          </dl>
        </CardBody>
      </Card>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          icon={<KeyRound aria-hidden className="size-4" />}
          onClick={() => setOp('number')}
        >
          {ops.number === 'ASSIGN' ? 'Assign a number' : 'Change the number'}
        </Button>
        {ops.pin ? (
          <Button icon={<KeyRound aria-hidden className="size-4" />} onClick={() => setOp('pin')}>
            {ops.pin === 'ISSUE' ? 'Issue a PIN' : 'Reset the PIN'}
          </Button>
        ) : null}
        {ops.unlock ? (
          <Button
            variant="secondary"
            icon={<LockOpen aria-hidden className="size-4" />}
            onClick={() => setOp('unlock')}
          >
            Unlock
          </Button>
        ) : null}
        {ops.suspend ? (
          <Button
            variant="secondary"
            icon={<Pause aria-hidden className="size-4" />}
            onClick={() => setOp('suspend')}
          >
            Suspend the PIN
          </Button>
        ) : null}
        {ops.restore ? (
          <Button
            variant="secondary"
            icon={<Play aria-hidden className="size-4" />}
            onClick={() => setOp('restore')}
          >
            Restore the PIN
          </Button>
        ) : null}
      </div>
      {!ops.pin ? (
        <p className="text-sm text-ink-muted">
          <Lock aria-hidden className="mr-1 inline size-4" />A PIN can be issued once the person has
          an attendance number.
        </p>
      ) : null}
      <p className="text-sm text-ink-muted">
        A kiosk PIN works for all of the person’s programs, so changing it needs PIN authority over
        every current assignment, or organization-wide. You cannot manage your own PIN here.
      </p>

      {op === 'number' ? (
        <NumberDialog
          personId={personId}
          name={name}
          identity={id}
          onClose={() => setOp(null)}
          onSaved={() => done(ops.number === 'ASSIGN' ? 'Number assigned.' : 'Number changed.')}
          onReload={reload}
        />
      ) : null}
      {op === 'pin' ? (
        <IssuePinDialog
          personId={personId}
          name={name}
          reset={ops.pin === 'RESET'}
          request={pinRequest}
          onClose={() => setOp(null)}
          onDone={() => done('The new PIN was shown once.')}
          onReload={reload}
        />
      ) : null}
      {op === 'unlock' || op === 'suspend' || op === 'restore' ? (
        <SimpleDialog
          personId={personId}
          name={name}
          op={op}
          onClose={() => setOp(null)}
          onSaved={() => done(SIMPLE[op].done)}
          onReload={reload}
        />
      ) : null}
    </div>
  );
}

function NumberDialog({
  personId,
  name,
  identity,
  onClose,
  onSaved,
  onReload,
}: {
  personId: string;
  name: string;
  identity: AttendanceIdentity;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [number, setNumber] = useState('');
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<Record<string, string | null>>({});
  const change = identity.attendanceNumber !== null;
  const locked = action.busy || outcomeUnknown(action.error);

  const submit = async () => {
    if (outcomeUnknown(action.error)) return;
    const n = number.trim();
    const p = {
      number: n && !ATTENDANCE_NUMBER_PATTERN.test(n) ? 'Enter five digits, or leave blank.' : null,
      reason: policyReasonProblem(reason),
    };
    setProblems(p);
    if (Object.values(p).some(Boolean)) return;
    const res = await action.run(() =>
      apiRequest(KIOSK_ROUTES.identityNumber(personId), {
        method: 'POST',
        csrfToken,
        body: {
          reason: reason.trim(),
          ...(n ? { attendanceNumber: n } : {}),
          ...(change && identity.version !== null ? { version: identity.version } : {}),
        },
        schema: attendanceIdentitySchema,
      }),
    );
    if (res) onSaved();
  };

  return (
    <FormDialog
      open
      title={change ? 'Change the attendance number' : 'Assign an attendance number'}
      description={
        change
          ? `${name}. The current number is retired for good and stops working at once. The PIN, suspension and lockouts stay as they are.`
          : `${name}. The person types this number at the kiosk before their PIN.`
      }
      submitLabel={change ? 'Change' : 'Assign'}
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <KioskError
            error={action.error}
            kind="versioned"
            refreshLabel="Reload"
            onRefresh={onReload}
          />
        ) : null
      }
      onClose={() => {
        if (!action.busy) onClose();
      }}
      onSubmit={() => void submit()}
    >
      <Field
        label="Number (optional)"
        hint="Five digits. Leave blank for a random unused number (recommended)."
        inputMode="numeric"
        autoComplete="off"
        maxLength={5}
        value={number}
        disabled={locked}
        error={problems.number ?? undefined}
        onChange={(e) => setNumber(e.target.value)}
      />
      <PolicyReason value={reason} onChange={setReason} error={problems.reason} disabled={locked} />
    </FormDialog>
  );
}

/**
 * Issue or reset a PIN (P4-D4): the server generates a random PIN and returns it once. Sent with
 * an idempotency key: after an unknown outcome the same request is sent again unchanged; a
 * completed one is refused as a replay (`409 REPLAY_NOT_ALLOWED`), because the PIN is never
 * stored in readable form. Issuing another PIN after that is a new, explicit request.
 */
function IssuePinDialog({
  personId,
  name,
  reset,
  request,
  onClose,
  onDone,
  onReload,
}: {
  personId: string;
  name: string;
  reset: boolean;
  request: PendingSecretRequest<{ reason: string }>;
  onClose: () => void;
  onDone: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const { operation, pending, setPending } = request;
  const [reason, setReason] = useState(pending?.reason ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [pin, setPin] = useState<string | null>(null);
  const [sent, setSent] = useState<{ reason: string } | null>(null);
  useSettleOnError(action.error, sent, request);
  // Until the earlier outcome is known, only the identical request can be sent (same key).
  const unknown = outcomeUnknown(action.error) || (pending !== null && action.error === null);

  if (pin !== null) {
    return (
      <OneTimeSecretDialog
        kind="PIN"
        value={pin}
        subject={name}
        onDone={() => {
          setPin(null);
          onDone();
        }}
      />
    );
  }

  const submit = async () => {
    const body = pending ?? { reason: reason.trim() };
    const p = policyReasonProblem(body.reason);
    setProblem(p);
    if (p) return;
    setSent(body);
    const res = await action.run(() =>
      apiRequest(KIOSK_ROUTES.identityPin(personId), {
        method: 'POST',
        csrfToken,
        body,
        idempotencyKey: operation.keyFor(body),
        schema: issuePinResponseSchema,
      }),
    );
    if (!res) return;
    operation.reset();
    setPending(null);
    setPin(res.data.pin);
  };

  return (
    <FormDialog
      open
      title={reset ? 'Reset the PIN' : 'Issue a PIN'}
      description={
        reset
          ? `${name}. The current PIN stops working at once. A new random PIN is shown once. Lockouts are cleared; a suspension is not lifted.`
          : `${name}. A random PIN is shown once, to hand over privately.`
      }
      submitLabel={
        unknown ? 'Send the same request again' : reset ? 'Reset the PIN' : 'Issue the PIN'
      }
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <KioskError
            error={action.error}
            kind="secret"
            what="PIN"
            refreshLabel="Reload"
            onRefresh={onReload}
          />
        ) : null
      }
      onClose={() => {
        if (!action.busy) onClose();
      }}
      onSubmit={() => void submit()}
    >
      {pending !== null && action.error === null ? <PendingSecretNotice what="PIN" /> : null}
      {action.error?.code === 'REPLAY_NOT_ALLOWED' ? (
        <Alert tone="info" title="What to do next">
          The PIN was changed, but nobody has seen the new one. Reload, then reset the PIN again to
          get a PIN you can hand over.
        </Alert>
      ) : null}
      <PolicyReason
        value={reason}
        onChange={setReason}
        error={problem}
        disabled={action.busy || unknown}
      />
    </FormDialog>
  );
}

function SimpleDialog({
  personId,
  name,
  op,
  onClose,
  onSaved,
  onReload,
}: {
  personId: string;
  name: string;
  op: 'unlock' | 'suspend' | 'restore';
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const text = SIMPLE[op];

  const submit = async () => {
    if (outcomeUnknown(action.error)) return;
    const p = policyReasonProblem(reason);
    setProblem(p);
    if (p) return;
    const path =
      op === 'unlock'
        ? KIOSK_ROUTES.identityUnlock(personId)
        : op === 'suspend'
          ? KIOSK_ROUTES.identitySuspend(personId)
          : KIOSK_ROUTES.identityRestore(personId);
    const res = await action.run(() =>
      apiRequest(path, {
        method: 'POST',
        csrfToken,
        body: { reason: reason.trim() },
        schema: attendanceIdentitySchema,
      }),
    );
    if (res) onSaved();
  };

  return (
    <FormDialog
      open
      title={text.title}
      description={`${name}. ${text.description}`}
      submitLabel={text.submit}
      tone={op === 'suspend' ? 'danger' : 'primary'}
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <KioskError
            error={action.error}
            kind="versioned"
            refreshLabel="Reload"
            onRefresh={onReload}
          />
        ) : null
      }
      onClose={() => {
        if (!action.busy) onClose();
      }}
      onSubmit={() => void submit()}
    >
      <PolicyReason
        value={reason}
        onChange={setReason}
        error={problem}
        disabled={action.busy || outcomeUnknown(action.error)}
      />
    </FormDialog>
  );
}
