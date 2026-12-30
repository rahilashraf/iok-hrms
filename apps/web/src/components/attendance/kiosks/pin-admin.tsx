'use client';

import {
  attendanceIdentitySchema,
  type IssuePinRequest,
  issuePinRequestSchema,
  issuePinResultSchema,
  KIOSK_PIN_MAX_DIGITS,
  KIOSK_ROUTES,
  personDetailSchema,
  personListResponseSchema,
  trivialPinReason,
} from '@iok/contracts';
import { KeyRound, Lock, LockOpen, Pause, Play, Search } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { PIN_INPUT } from '@/components/attendance/pin-form';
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
        description="Kiosk PINs. Find a person, then manage the PIN they use with their employee ID. PINs are never shown after they are issued."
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
                hint="Search by name or exact employee ID. Only people within your access are listed."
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
                {p.employeeId ? (
                  <span className="ml-2 font-mono text-sm font-normal text-ink-muted">
                    {p.employeeId}
                  </span>
                ) : null}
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

type Op = 'pin' | 'unlock' | 'suspend' | 'restore';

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
 * One Person's kiosk PIN, used with their employee ID (API-CONTRACTS §4; P4-D4, P4-O1; ID-1). The PIN itself is
 * never read back: only whether one is set, how and when. A new PIN is shown once.
 *
 * The API decides every change (4.2-Q3): `attendance.manage_pins` covering every current
 * assignment of the Person, or organization-wide; age-protected Persons also need
 * `workforce.read_minors`; never for oneself (`SELF_ENTRY`); MFA. A Person the caller may not see
 * is answered like a missing one. The employee ID is shown read-only: it is assigned on the
 * workforce profile and never changed by a PIN operation.
 */
export function PinPerson({ personId }: { personId: string }) {
  const person = useApiQuery(`/people/${personId}`, personDetailSchema);
  const identity = useApiQuery(
    `${KIOSK_ROUTES.identities}${queryString({ personId })}`,
    attendanceIdentitySchema,
  );
  const [op, setOp] = useState<Op | null>(null);
  const pinRequest = usePendingSecretRequest<IssuePinRequest>();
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
        description="The employee ID and PIN this person uses at kiosks."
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
              <dt className="text-ink-muted">Employee ID</dt>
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
          an employee ID. Someone who manages workforce profiles assigns it on the{' '}
          <Link href={`/workforce/people/${personId}`} className="underline">
            person’s profile
          </Link>
          .
        </p>
      ) : null}
      <p className="text-sm text-ink-muted">
        A kiosk PIN works for all of the person’s programs, so changing it needs PIN authority over
        every current assignment, or organization-wide. You cannot manage your own PIN here.
      </p>

      {op === 'pin' ? (
        <IssuePinDialog
          personId={personId}
          name={name}
          employeeId={id.attendanceNumber}
          reset={ops.pin === 'RESET'}
          request={pinRequest}
          onClose={() => setOp(null)}
          onDone={(custom) =>
            done(
              custom
                ? 'The custom PIN is set. It is not shown again or stored in readable form.'
                : 'The new PIN was shown once.',
            )
          }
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

const digitsOnly = (value: string) => value.replace(/\D/g, '').slice(0, KIOSK_PIN_MAX_DIGITS);

/**
 * Issue or reset a PIN (P4-D4): the server generates a random six-digit PIN and returns it once.
 * An **Owner** may instead enter a 4- to 6-digit PIN of their choice, typed twice (Owner decision
 * 2026-12-30); the API refuses it from anyone else. A custom PIN is never echoed back.
 *
 * Sent with an idempotency key: after an unknown outcome the same request is sent again
 * unchanged; a completed one is refused as a replay (`409 REPLAY_NOT_ALLOWED`), because the PIN
 * is never stored in readable form. Issuing another PIN after that is a new, explicit request.
 * The typed PIN is held in memory only, never in storage, the URL or logs. The dialog clears its
 * fields when it closes. The one exception (review F5): while an earlier request's outcome is
 * unknown, the sent request (custom PIN included) stays in this page's memory so the identical
 * request can be retried with the same key; it is dropped on success, on any definite answer
 * (refusal, replay, validation) and when the page is left.
 */
function IssuePinDialog({
  personId,
  name,
  employeeId,
  reset,
  request,
  onClose,
  onDone,
  onReload,
}: {
  personId: string;
  name: string;
  employeeId: string | null;
  reset: boolean;
  request: PendingSecretRequest<IssuePinRequest>;
  onClose: () => void;
  onDone: (custom: boolean) => void;
  onReload: () => void;
}) {
  const { csrfToken, isOwner } = useSession();
  const action = useAction();
  const { operation, pending, setPending } = request;
  const [reason, setReason] = useState(pending?.reason ?? '');
  const [mode, setMode] = useState<'generated' | 'custom'>(
    pending?.customPin !== undefined ? 'custom' : 'generated',
  );
  const [customPin, setCustomPin] = useState(pending?.customPin ?? '');
  const [confirmPin, setConfirmPin] = useState(pending?.customPinConfirmation ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [pinProblem, setPinProblem] = useState<string | null>(null);
  const [confirmProblem, setConfirmProblem] = useState<string | null>(null);
  const [pin, setPin] = useState<string | null>(null);
  const [sent, setSent] = useState<IssuePinRequest | null>(null);
  useSettleOnError(action.error, sent, request);
  // Until the earlier outcome is known, only the identical request can be sent (same key).
  const unknown = outcomeUnknown(action.error) || (pending !== null && action.error === null);
  const custom = isOwner && mode === 'custom';

  if (pin !== null) {
    return (
      <OneTimeSecretDialog
        kind="PIN"
        value={pin}
        subject={name}
        onDone={() => {
          setPin(null);
          onDone(false);
        }}
      />
    );
  }

  const check = (): IssuePinRequest | null => {
    if (pending) return pending;
    const body: IssuePinRequest = custom
      ? { reason: reason.trim(), customPin, customPinConfirmation: confirmPin }
      : { reason: reason.trim() };
    let p = policyReasonProblem(body.reason);
    let pinError: string | null = null;
    let confirmError: string | null = null;
    if (custom) {
      const rule = trivialPinReason(customPin, employeeId);
      if (rule) pinError = `The PIN ${rule}.`;
      else if (confirmPin !== customPin) confirmError = 'The two PINs do not match.';
      if (!p && !pinError && !confirmError) {
        const parsed = issuePinRequestSchema.safeParse(body);
        const reasonIssue = parsed.error?.issues.find((i) => i.path[0] === 'reason');
        if (reasonIssue) p = reasonIssue.message;
      }
    }
    setProblem(p);
    setPinProblem(pinError);
    setConfirmProblem(confirmError);
    return p || pinError || confirmError ? null : body;
  };

  const submit = async () => {
    const body = check();
    if (!body) return;
    setSent(body);
    const res = await action.run(() =>
      apiRequest(KIOSK_ROUTES.identityPin(personId), {
        method: 'POST',
        csrfToken,
        body,
        idempotencyKey: operation.keyFor(body),
        schema: issuePinResultSchema,
      }),
    );
    if (!res) return;
    operation.reset();
    setPending(null);
    setCustomPin('');
    setConfirmPin('');
    if (res.data.pin === null) onDone(true);
    else setPin(res.data.pin);
  };

  const close = () => {
    if (action.busy) return;
    setCustomPin('');
    setConfirmPin('');
    onClose();
  };

  return (
    <FormDialog
      open
      title={reset ? 'Reset the PIN' : 'Issue a PIN'}
      description={
        custom
          ? `${name}. ${reset ? 'The current PIN stops working at once. ' : ''}The PIN you enter is never shown again or stored in readable form.${reset ? ' Lockouts are cleared; a suspension is not lifted.' : ''}`
          : reset
            ? `${name}. The current PIN stops working at once. A new random PIN is shown once. Lockouts are cleared; a suspension is not lifted.`
            : `${name}. A random PIN is shown once, to hand over privately.`
      }
      submitLabel={
        unknown
          ? 'Send the same request again'
          : custom
            ? 'Set this PIN'
            : reset
              ? 'Reset the PIN'
              : 'Issue the PIN'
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
      onClose={close}
      onSubmit={() => void submit()}
    >
      {pending !== null && action.error === null ? <PendingSecretNotice what="PIN" /> : null}
      {action.error?.code === 'REPLAY_NOT_ALLOWED' ? (
        <Alert tone="info" title="What to do next">
          The PIN was changed, but nobody has seen the new one. Reload, then reset the PIN again to
          get a PIN you can hand over.
        </Alert>
      ) : null}
      {isOwner ? (
        <fieldset className="space-y-2" disabled={action.busy || unknown}>
          <legend className="text-sm font-medium text-ink">How the PIN is chosen</legend>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="pin-mode"
              className="mt-1"
              checked={mode === 'generated'}
              onChange={() => {
                setMode('generated');
                setCustomPin('');
                setConfirmPin('');
                setPinProblem(null);
                setConfirmProblem(null);
              }}
            />
            <span>
              <span className="font-medium">Generate a random 6-digit PIN (recommended)</span>
              <span className="block text-ink-muted">Shown once, to hand over privately.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="radio"
              name="pin-mode"
              className="mt-1"
              checked={mode === 'custom'}
              onChange={() => setMode('custom')}
            />
            <span>
              <span className="font-medium">Enter a PIN I choose (4 to 6 digits)</span>
              <span className="block text-ink-muted">
                Owner only. Six digits are safer than four. Do not reuse a door, alarm, phone or
                bank code.
              </span>
            </span>
          </label>
        </fieldset>
      ) : null}
      {custom ? (
        <>
          <Field
            label="New PIN"
            {...PIN_INPUT}
            maxLength={KIOSK_PIN_MAX_DIGITS}
            spellCheck={false}
            value={customPin}
            onChange={(e) => setCustomPin(digitsOnly(e.target.value))}
            hint="4 to 6 digits. Not one digit repeated, not a run like 1234, not part of the employee ID."
            error={pinProblem}
            disabled={action.busy || unknown}
            required
          />
          <Field
            label="Confirm new PIN"
            {...PIN_INPUT}
            maxLength={KIOSK_PIN_MAX_DIGITS}
            spellCheck={false}
            value={confirmPin}
            onChange={(e) => setConfirmPin(digitsOnly(e.target.value))}
            error={confirmProblem}
            disabled={action.busy || unknown}
            required
          />
        </>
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
