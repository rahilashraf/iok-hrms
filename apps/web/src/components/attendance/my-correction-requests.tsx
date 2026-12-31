'use client';

import {
  ATTENDANCE_CORRECTION_ROUTES,
  ATTENDANCE_CORRECTION_STATUSES,
  ATTENDANCE_READ_ROUTES,
  attendanceCorrectionRequestSchema,
  type AttendanceCorrectionRequest,
  myAttendanceCorrectionListSchema,
} from '@iok/contracts';
import { CalendarDays } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { ErrorWithReload, FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { CORRECTION_KIND, CORRECTION_STATUS, proposalSummary } from '@/lib/attendance-review';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { CursorPager, useCursorStack } from './review/review-ui';
import { LINK_BUTTON } from './my-attendance';

type StatusFilter = '' | (typeof ATTENDANCE_CORRECTION_STATUSES)[number];

/**
 * My correction requests (Phase 1-4 closure, C2): the caller's own requests, newest first, from
 * `GET /me/attendance/correction-requests` (SELF `attendance.read`; the API returns only requests
 * this account made for its own linked person). A request still waiting for review can be
 * withdrawn (`POST .../:id/withdraw` with the version shown, so a request that changed since it
 * was loaded is refused with a conflict rather than overwritten). Nothing is reported as withdrawn
 * before the API confirms it. Reviewers are never named (the API returns no reviewer here).
 */
export function MyCorrectionRequests() {
  const { csrfToken } = useSession();
  const [status, setStatus] = useState<StatusFilter>('');
  const pages = useCursorStack();
  const [withdrawing, setWithdrawing] = useState<AttendanceCorrectionRequest | null>(null);
  const [withdrawn, setWithdrawn] = useState<AttendanceCorrectionRequest | null>(null);
  const action = useAction();

  const list = useApiQuery(
    `${ATTENDANCE_READ_ROUTES.myCorrectionRequests}${queryString({
      status: status || undefined,
      cursor: pages.cursor,
    })}`,
    myAttendanceCorrectionListSchema,
  );

  const closeDialog = () => {
    action.reset();
    setWithdrawing(null);
  };

  const withdraw = async () => {
    if (!withdrawing) return;
    const result = await action.run(() =>
      apiRequest(ATTENDANCE_CORRECTION_ROUTES.withdraw(withdrawing.id), {
        method: 'POST',
        body: { version: withdrawing.version },
        csrfToken,
        schema: attendanceCorrectionRequestSchema,
      }),
    );
    if (result) {
      setWithdrawn(result.data);
      setWithdrawing(null);
      list.reload();
    }
  };

  const items = list.data && !list.loading ? list.data.items : null;

  return (
    <div className="space-y-5">
      <PageHeading
        title="My correction requests"
        description="Requests you sent about your own attendance, newest first. A reviewer decides each one; a request does not change your attendance by itself."
        actions={
          <Link href="/my-attendance" className={LINK_BUTTON}>
            <CalendarDays aria-hidden className="size-4" />
            My Attendance
          </Link>
        }
      />

      {withdrawn ? (
        <Alert tone="success" title="Request withdrawn">
          Your request for {formatCalendarDate(withdrawn.localDate)} was withdrawn
          {withdrawn.withdrawnAt ? ` ${formatDateTime(withdrawn.withdrawnAt)}` : ''}. It will not be
          reviewed.
        </Alert>
      ) : null}

      <Card>
        <CardBody className="space-y-4">
          <Select
            label="Status"
            className="max-w-xs"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as StatusFilter);
              pages.reset();
            }}
            options={[
              { value: '', label: 'All requests' },
              ...ATTENDANCE_CORRECTION_STATUSES.map((s) => ({
                value: s,
                label: CORRECTION_STATUS[s].label,
              })),
            ]}
          />

          {list.error && !list.loading ? (
            list.error.code === 'NOT_FOUND' ? (
              <Alert tone="info" title="No requests to show">
                Your account is not linked to a person record. Ask an administrator if you expected
                to see your requests here.
              </Alert>
            ) : (
              <ErrorWithReload error={list.error} onReload={list.reload} />
            )
          ) : items === null ? (
            <Spinner label="Loading your correction requests" />
          ) : items.length === 0 ? (
            <EmptyState
              title={status ? 'No requests with this status' : 'No correction requests yet'}
            >
              To report a problem with a day, open it in My Attendance and choose “Something’s
              wrong”.
            </EmptyState>
          ) : (
            <>
              <ul className="divide-y divide-line" aria-label="Your correction requests">
                {items.map((request) => (
                  <RequestItem
                    key={request.id}
                    request={request}
                    onWithdraw={() => {
                      setWithdrawn(null);
                      action.reset();
                      setWithdrawing(request);
                    }}
                  />
                ))}
              </ul>
              <CursorPager
                hasPrevious={pages.hasPrevious}
                nextCursor={list.data?.nextCursor ?? null}
                shown={items.length}
                onPrevious={pages.previous}
                onNext={pages.next}
              />
            </>
          )}
        </CardBody>
      </Card>

      <FormDialog
        open={withdrawing !== null}
        title="Withdraw this request?"
        description={
          withdrawing
            ? `${CORRECTION_KIND[withdrawing.kind]} for ${formatCalendarDate(withdrawing.localDate)}. A withdrawn request is not reviewed and cannot be reopened; you can send a new one.`
            : undefined
        }
        submitLabel="Withdraw request"
        cancelLabel="Keep request"
        tone="danger"
        busy={action.busy}
        error={action.error}
        onClose={closeDialog}
        onSubmit={() => void withdraw()}
        onReload={() => {
          closeDialog();
          list.reload();
        }}
      >
        {action.error?.code === 'CORRECTION_REQUEST_STATE' ? (
          <Button
            variant="secondary"
            onClick={() => {
              closeDialog();
              list.reload();
            }}
          >
            Show the latest status
          </Button>
        ) : null}
      </FormDialog>
    </div>
  );
}

function RequestItem({
  request,
  onWithdraw,
}: {
  request: AttendanceCorrectionRequest;
  onWithdraw: () => void;
}) {
  const status = CORRECTION_STATUS[request.status];
  const headingId = `my-request-${request.id}`;
  const pending = request.status === 'SUBMITTED';
  return (
    <li className="space-y-2 py-4" aria-labelledby={headingId} data-testid="my-correction-request">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id={headingId} className="font-medium text-ink">
          {CORRECTION_KIND[request.kind]} · {formatCalendarDate(request.localDate)}
        </h2>
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
      </div>
      <p className="text-sm text-ink">{proposalSummary(request)}</p>
      <p className="text-sm break-words text-ink-muted">
        <span className="font-medium text-ink">Your details:</span> {request.reason}
      </p>
      <p className="text-xs text-ink-muted">Sent {formatDateTime(request.submittedAt)}</p>
      {request.status === 'WITHDRAWN' && request.withdrawnAt ? (
        <p className="text-sm text-ink-muted">
          You withdrew it {formatDateTime(request.withdrawnAt)}
        </p>
      ) : null}
      {request.decidedAt ? (
        <p className="text-sm break-words text-ink-muted">
          {status.label} {formatDateTime(request.decidedAt)}
          {request.decisionReason ? `: ${request.decisionReason}` : ''}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {pending ? (
          <Button variant="secondary" onClick={onWithdraw} aria-describedby={headingId}>
            Withdraw
          </Button>
        ) : null}
        <Link
          href={`/my-attendance${queryString({ date: request.localDate })}`}
          className="inline-flex min-h-11 items-center text-sm font-medium text-brand-700 hover:underline"
        >
          View the day
        </Link>
      </div>
    </li>
  );
}
