'use client';

import {
  ATTENDANCE_APPROVAL_ROUTES,
  attendanceApprovalResultSchema,
  attendanceApprovalSchema,
  type AttendanceApprovalListItem,
  type AttendanceApprovalResultItem,
} from '@iok/contracts';
import Link from 'next/link';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/feedback';
import { ApiError, apiRequest } from '@/lib/api-client';
import {
  APPROVAL_OUTCOME,
  decisionItem,
  itemKey,
  overrideOffered,
  summarizeResults,
} from '@/lib/attendance-approvals';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { ReasonDialog } from './review-ui';

export type ApprovalPending =
  | { readonly kind: 'APPROVE' | 'REJECT'; readonly items: readonly AttendanceApprovalListItem[] }
  | { readonly kind: 'OVERRIDE'; readonly item: AttendanceApprovalListItem }
  | { readonly kind: 'REOPEN'; readonly item: AttendanceApprovalListItem };

/**
 * The approval decision dialogs (API-CONTRACTS §9). Approve and reject send each assignment-day
 * with the derivation hash the reviewer saw and an `Idempotency-Key`; the API decides every item
 * and reports one outcome each, which is handed back unchanged. The key is kept only while the
 * outcome is unknown (network failure or server error), so sending the same decision again
 * replays it; nothing is ever re-sent automatically. Reopen is ORGANIZATION-only and needs a
 * reason. The separation override is offered only to an ORGANIZATION approver after a
 * separation-of-duties refusal, needs a reason and an explicit confirmation, and never permits
 * self-approval (the API refuses it regardless).
 */
export function ApprovalDialogs({
  pending,
  onClose,
  onResults,
  onReopened,
  onRefresh,
}: {
  pending: ApprovalPending | null;
  onClose: () => void;
  /**
   * `sentHashes`: each item's derivation hash as sent (keyed by `itemKey`), so a later action on
   * a stored result is offered only while the day still has the same figures.
   */
  onResults: (
    results: readonly AttendanceApprovalResultItem[],
    replayed: boolean,
    sentHashes: ReadonlyMap<string, string>,
  ) => void;
  onReopened: () => void;
  onRefresh: () => void;
}) {
  const { csrfToken } = useSession();
  const operation = useIdempotentOperation();
  const [confirmed, setConfirmed] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const close = (outcomeUnknown: boolean) => {
    if (!outcomeUnknown) operation.reset();
    setConfirmed(false);
    setConfirmError(null);
    onClose();
  };

  if (pending === null) return null;

  if (pending.kind === 'REOPEN') {
    const approval = pending.item.approval;
    return (
      <ReasonDialog
        open
        title="Reopen this decision"
        description="The day returns to awaiting decision and must be decided again against its current figures. Your reason is kept in the audit trail."
        submitLabel="Reopen"
        tone="danger"
        onClose={close}
        onRefresh={onRefresh}
        onSubmit={async (reason, run) => {
          if (!approval) return false;
          const res = await run(() =>
            apiRequest(ATTENDANCE_APPROVAL_ROUTES.reopen(approval.id), {
              method: 'POST',
              csrfToken,
              body: { version: approval.version, reason },
              schema: attendanceApprovalSchema,
            }),
          );
          if (!res) return false;
          onReopened();
          return true;
        }}
      />
    );
  }

  const override = pending.kind === 'OVERRIDE';
  const items = pending.kind === 'OVERRIDE' ? [pending.item] : pending.items;
  const n = items.length;
  const days = `${n} ${n === 1 ? 'day' : 'days'}`;
  const reject = pending.kind === 'REJECT';

  return (
    <ReasonDialog
      open
      title={
        override
          ? 'Approve with a separation override'
          : reject
            ? `Reject ${days}`
            : `Approve ${days}`
      }
      description={
        override
          ? 'You recorded attendance evidence in this day’s calculation. As an organization approver you may still approve it with a reason. The override is recorded in the audit trail. It never allows approving your own attendance.'
          : reject
            ? 'The same reason is recorded for each day. Each day is checked on its own against the figures you saw; the result for each is shown afterwards.'
            : 'Each day is approved only if its figures are unchanged since you loaded them and nothing blocks it. The result for each is shown afterwards. Approval alone does not make a day settled.'
      }
      submitLabel={override ? 'Approve with override' : reject ? 'Reject' : 'Approve'}
      tone={reject || override ? 'danger' : 'primary'}
      reasonLabel={override ? 'Override reason' : reject ? 'Reason' : 'Note (optional)'}
      reasonOptional={!reject && !override}
      reasonHint={
        !reject && !override
          ? 'Optional. If given: at least 5 characters, recorded in the audit trail. Do not include unnecessary personal information.'
          : undefined
      }
      extraProblem={
        override
          ? () => {
              const problem = confirmed ? null : 'Confirm the override to continue.';
              setConfirmError(problem);
              return problem !== null;
            }
          : undefined
      }
      onClose={close}
      onRefresh={onRefresh}
      onSubmit={async (reason, run) => {
        const built = items.map(decisionItem);
        if (built.some((b) => b === null)) {
          // The day changed since the dialog opened (decided, reopened or recalculating): say so
          // and offer a refresh; nothing is sent.
          await run(() =>
            Promise.reject(
              new ApiError(
                409,
                'ATTENDANCE_CHANGED',
                'This day changed since you opened this dialog. Nothing was sent.',
                [],
                null,
                null,
              ),
            ),
          );
          return false;
        }
        const base = built as NonNullable<(typeof built)[number]>[];
        const body = override
          ? { items: base.map((b) => ({ ...b, separationOverride: { reason } })) }
          : reject
            ? { items: base, reason }
            : reason
              ? { items: base, reason }
              : { items: base };
        const res = await run(() =>
          apiRequest(
            reject ? ATTENDANCE_APPROVAL_ROUTES.reject : ATTENDANCE_APPROVAL_ROUTES.approve,
            {
              method: 'POST',
              csrfToken,
              body,
              idempotencyKey: operation.keyFor({ reject, body }),
              schema: attendanceApprovalResultSchema,
            },
          ),
        );
        if (!res) return false;
        operation.reset();
        onResults(
          res.data.results,
          res.replayed,
          new Map(base.map((b) => [itemKey(b), b.derivationHash])),
        );
        return true;
      }}
    >
      {override ? (
        <div className="space-y-1">
          <label className="flex min-h-11 items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-5 shrink-0"
              checked={confirmed}
              aria-invalid={confirmError !== null}
              aria-describedby={confirmError ? 'override-confirm-error' : undefined}
              onChange={(e) => {
                setConfirmed(e.target.checked);
                if (e.target.checked) setConfirmError(null);
              }}
            />
            <span>
              I confirm that I am approving a day whose evidence I recorded, as an organization
              approver, and that this is not my own attendance.
            </span>
          </label>
          {confirmError ? (
            <p id="override-confirm-error" role="alert" className="text-sm text-danger-700">
              {confirmError}
            </p>
          ) : null}
        </div>
      ) : null}
    </ReasonDialog>
  );
}

/**
 * One item's outcome, as the API reported it. Blocking exceptions are linked only when the API
 * returned their ids (those the reviewer may view on their own); otherwise nothing about them is
 * shown beyond the outcome itself.
 */
export function OutcomeNote({
  result,
  orgApprover,
  onOverride,
}: {
  result: AttendanceApprovalResultItem;
  orgApprover: boolean;
  onOverride?: () => void;
}) {
  const text = APPROVAL_OUTCOME[result.outcome];
  const ids = result.exceptionIds ?? [];
  return (
    <div
      className="mt-2 rounded-md border border-line bg-surface-muted p-3 text-sm"
      data-outcome={result.outcome}
    >
      <p className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={text.tone} wrap>
          {text.label}
        </StatusBadge>
        {result.separationOverride ? (
          <StatusBadge tone="info">Separation override recorded</StatusBadge>
        ) : null}
      </p>
      <p className="mt-1 [overflow-wrap:anywhere]">{text.detail}</p>
      {result.outcome === 'BLOCKING_EXCEPTIONS' ? (
        ids.length > 0 ? (
          <ul className="mt-1 list-disc pl-5" aria-label="Exceptions to resolve">
            {ids.map((id, n) => (
              <li key={id}>
                <Link
                  href={`/attendance/exceptions/${id}`}
                  className="text-brand-700 hover:underline"
                >
                  Exception {n + 1}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-ink-muted">
            The exceptions involved are not visible with your access. Ask a reviewer who can see
            them.
          </p>
        )
      ) : null}
      {onOverride && overrideOffered(result.outcome, orgApprover) ? (
        <Button variant="secondary" className="mt-2" onClick={onOverride}>
          Approve with a separation override…
        </Button>
      ) : null}
    </div>
  );
}

/** A short summary of a batch. */
export function ResultsSummary({
  results,
  replayed,
}: {
  results: readonly AttendanceApprovalResultItem[];
  replayed: boolean;
}) {
  const { done, others: rest } = summarizeResults(results);
  const others = rest.reduce((n, o) => n + o.count, 0);
  return (
    <Alert
      tone={others === 0 ? 'success' : 'warning'}
      title={
        replayed
          ? 'This decision had already been sent; the recorded results are shown.'
          : `${done} of ${results.length} decided`
      }
    >
      {others > 0
        ? `${others} ${others === 1 ? 'day was' : 'days were'} not changed. Each result is shown with its day below. The list has been refreshed.`
        : 'The list has been refreshed.'}
    </Alert>
  );
}
