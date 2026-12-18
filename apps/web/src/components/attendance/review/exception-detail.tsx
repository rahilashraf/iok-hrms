'use client';

import {
  ATTENDANCE_EXCEPTION_ROUTES,
  attendanceExceptionItemSchema,
  type AttendanceExceptionItem,
} from '@iok/contracts';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Detail } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { EXCEPTION_LABELS, EXCEPTION_SEVERITY } from '@/lib/attendance';
import { actorLabel, EXCEPTION_REVIEW_STATUS, EXCEPTION_VISIBILITY } from '@/lib/attendance-review';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { ReasonDialog, ReviewError } from './review-ui';
import { usePersonNames } from './use-person-names';

type Action = 'RESOLVED' | 'DISMISSED' | 'REOPEN';

/**
 * One exception (API-CONTRACTS §7). The API decides whether the caller may see it (a hidden
 * exception is indistinguishable from a missing one) and how much: MINIMAL items have no times,
 * details, program or resolution. Resolving and dismissing need `attendance.manage`; reopening
 * needs organization-wide `attendance.reopen`. The API checks both again, refuses the caller's
 * own attendance, and refuses a stale version; nothing is retried automatically.
 */
export function ExceptionDetail({ exceptionId }: { exceptionId: string }) {
  const { perms, csrfToken, userId } = useSession();
  const query = useApiQuery(
    ATTENDANCE_EXCEPTION_ROUTES.detail(exceptionId),
    attendanceExceptionItemSchema,
  );
  const item = query.data && query.data.id === exceptionId && !query.loading ? query.data : null;
  const names = usePersonNames(item ? [item.personId] : []);
  const [action, setAction] = useState<Action | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const canManage = perms.hasUnit('attendance.manage');
  const canReopen = perms.hasOrg('attendance.reopen');

  const back = (
    <Link
      href="/attendance/exceptions"
      className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
    >
      <ArrowLeft aria-hidden className="size-4" /> All exceptions
    </Link>
  );

  if (query.error && !query.loading) {
    return (
      <div className="space-y-4">
        {back}
        <ReviewError read error={query.error} onRefresh={query.reload} />
      </div>
    );
  }
  if (!item) {
    return (
      <div className="space-y-4">
        {back}
        <Spinner label="Loading exception" />
      </div>
    );
  }

  const personName = names(item.personId);
  const status = EXCEPTION_REVIEW_STATUS[item.status];
  const decidedBy = actorLabel(item.resolvedByUserId, userId);
  const open = item.status === 'OPEN';
  const reopenable = item.status === 'RESOLVED' || item.status === 'DISMISSED';
  const label = EXCEPTION_LABELS[item.type];

  const submit = async (
    reason: string,
    run: Parameters<Parameters<typeof ReasonDialog>[0]['onSubmit']>[1],
  ) => {
    if (!action) return false;
    const res = await run(() =>
      action === 'REOPEN'
        ? apiRequest(ATTENDANCE_EXCEPTION_ROUTES.reopen(item.id), {
            method: 'POST',
            csrfToken,
            body: { version: item.version, reason },
            schema: attendanceExceptionItemSchema,
          })
        : apiRequest(ATTENDANCE_EXCEPTION_ROUTES.resolve(item.id), {
            method: 'POST',
            csrfToken,
            body: { version: item.version, resolution: action, reason },
            schema: attendanceExceptionItemSchema,
          }),
    );
    if (!res) return false;
    setDone(
      action === 'REOPEN'
        ? 'Exception reopened.'
        : action === 'RESOLVED'
          ? 'Exception resolved.'
          : 'Exception dismissed.',
    );
    query.reload();
    return true;
  };

  return (
    <div className="space-y-5">
      {back}
      <PageHeading
        title={label}
        description={`${personName ?? 'Person'} · ${formatCalendarDate(item.localDate)}`}
      />
      {done ? (
        <Alert tone="success" title={done}>
          The decision and its reason are recorded in the audit trail.
        </Alert>
      ) : null}
      {EXCEPTION_VISIBILITY[item.visibility] ? (
        <Alert tone="info">{EXCEPTION_VISIBILITY[item.visibility]}</Alert>
      ) : null}
      <Card>
        <CardHeader
          title="Details"
          action={
            <div className="flex flex-wrap gap-2">
              {canManage && open ? (
                <>
                  <Button onClick={() => (setDone(null), setAction('RESOLVED'))}>Resolve</Button>
                  <Button
                    variant="secondary"
                    onClick={() => (setDone(null), setAction('DISMISSED'))}
                  >
                    Dismiss
                  </Button>
                </>
              ) : null}
              {canReopen && reopenable ? (
                <Button variant="secondary" onClick={() => (setDone(null), setAction('REOPEN'))}>
                  Reopen
                </Button>
              ) : null}
            </div>
          }
        />
        <CardBody>
          <dl className="grid gap-4 text-sm sm:grid-cols-2">
            <Detail term="Status">
              <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
            </Detail>
            <Detail term="Severity">
              <StatusBadge tone={EXCEPTION_SEVERITY[item.severity].tone} wrap>
                {EXCEPTION_SEVERITY[item.severity].label}
              </StatusBadge>
            </Detail>
            <Detail term="Date">{formatCalendarDate(item.localDate)}</Detail>
            {item.createdAt ? (
              <Detail term="Raised">{formatDateTime(item.createdAt)}</Detail>
            ) : null}
            {item.resolvedAt ? (
              <Detail term={item.status === 'DISMISSED' ? 'Dismissed' : 'Decided'}>
                {formatDateTime(item.resolvedAt)}
                {decidedBy ? ` · ${decidedBy}` : ''}
              </Detail>
            ) : null}
            {item.resolutionReason ? (
              <Detail term="Reason" wide>
                {item.resolutionReason}
              </Detail>
            ) : null}
            {item.details ? <Facts details={item.details} /> : null}
          </dl>
          <p className="mt-4 text-sm">
            <Link
              href={`/attendance/people/${item.personId}${queryString({ date: item.localDate })}`}
              className="font-medium text-brand-700 hover:underline"
            >
              Open this person’s attendance for the day
            </Link>
          </p>
        </CardBody>
      </Card>

      <ReasonDialog
        open={action !== null}
        title={
          action === 'REOPEN'
            ? `Reopen: ${label}`
            : action === 'RESOLVED'
              ? `Resolve: ${label}`
              : `Dismiss: ${label}`
        }
        description={
          action === 'REOPEN'
            ? 'The exception becomes open again for review.'
            : action === 'RESOLVED'
              ? 'Record how this was dealt with. Resolving does not change any attendance record; use manual entry or corrections for that.'
              : 'Dismiss when no action is needed. Dismissing does not change any attendance record.'
        }
        submitLabel={action === 'REOPEN' ? 'Reopen' : action === 'RESOLVED' ? 'Resolve' : 'Dismiss'}
        onClose={() => setAction(null)}
        onRefresh={query.reload}
        onSubmit={submit}
      />
    </div>
  );
}

/** The stored, non-secret facts of a FULL item (keys shown as returned, never interpreted). */
function Facts({ details }: { details: NonNullable<AttendanceExceptionItem['details']> }) {
  const entries = Object.entries(details);
  if (entries.length === 0) return null;
  return (
    <div className="sm:col-span-2">
      <dt className="text-ink-muted">Recorded facts</dt>
      <dd className="mt-1">
        <ul className="space-y-0.5 break-words">
          {entries.map(([k, v]) => (
            <li key={k}>
              <span className="text-ink-muted">{humanKey(k)}:</span> {String(v)}
            </li>
          ))}
        </ul>
      </dd>
    </div>
  );
}

function humanKey(key: string): string {
  const spaced = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}
