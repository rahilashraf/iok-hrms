'use client';

import type { AttendanceApprovalListItem, AttendanceApprovalResultItem } from '@iok/contracts';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { StatusBadge } from '@/components/ui/feedback';
import {
  APPROVAL_CAUSE,
  APPROVAL_LAST_ACTION,
  APPROVAL_STATUS,
  decisionBlocker,
  DERIVATION_STATE,
  settlement,
} from '@/lib/attendance-approvals';
import { actorLabel } from '@/lib/attendance-review';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { queryString } from '@/lib/workforce';
import { OutcomeNote } from './approval-actions';

export const approvalDayHref = (personId: string, date: string) =>
  `/attendance/people/${personId}/approvals${queryString({ date })}`;

/**
 * One assignment-day and its decision, exactly as the API listed it. The stored decision, the
 * settlement and the calculation state are shown separately: an approval is not settled while a
 * recalculation is pending or its figures changed, and nothing here calls a day payroll-ready.
 * The decider is shown only as "You" or "Another reviewer".
 */
export function ApprovalItem({
  item,
  me,
  title,
  subtitle,
  result,
  resultHash,
  select,
  canDecide,
  canReopen,
  orgApprover,
  showDayLink,
  onDecide,
  onReopen,
  onOverride,
}: {
  item: AttendanceApprovalListItem;
  me: string;
  title: string;
  subtitle?: string;
  result?: AttendanceApprovalResultItem;
  /** The derivation hash the stored result was decided against. */
  resultHash?: string;
  select?: ReactNode;
  canDecide: boolean;
  canReopen: boolean;
  orgApprover: boolean;
  showDayLink: boolean;
  onDecide: (kind: 'APPROVE' | 'REJECT') => void;
  onReopen: () => void;
  onOverride: () => void;
}) {
  const status = APPROVAL_STATUS[item.approvalStatus];
  const settle = settlement(item);
  const state = DERIVATION_STATE[item.derivationState];
  const approval = item.approval;
  const blocker = decisionBlocker(item);
  const context = `${title}, ${formatCalendarDate(item.date)}`;
  const by = approval ? actorLabel(approval.decidedByUserId, me) : null;
  const reopenable =
    canReopen &&
    approval !== null &&
    (item.approvalStatus === 'APPROVED' || item.approvalStatus === 'REJECTED');

  return (
    <li className="flex items-start gap-3 py-3">
      {select}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium [overflow-wrap:anywhere]">{title}</span>
          <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
          <StatusBadge tone={settle.tone}>{settle.label}</StatusBadge>
          <StatusBadge tone={state.tone} wrap>
            {state.label}
          </StatusBadge>
          {item.recomputePending ? <StatusBadge tone="warning">Recalculating</StatusBadge> : null}
        </div>
        <p className="text-sm text-ink-muted [overflow-wrap:anywhere]">
          {subtitle ? `${subtitle} · ` : ''}
          {formatCalendarDate(item.date)}
        </p>
        {settle.detail ? <p className="text-sm">{settle.detail}</p> : null}
        {approval && approval.lastAction !== 'REOPENED' && approval.lastAction !== 'INVALIDATED' ? (
          <p className="text-sm text-ink-muted [overflow-wrap:anywhere]">
            {APPROVAL_LAST_ACTION[approval.lastAction]}
            {by ? ` by ${by.toLowerCase()}` : ''}
            {approval.decidedAt ? `, ${formatDateTime(approval.decidedAt)}` : ''}
            {approval.separationOverride ? ' · with a separation override' : ''}
            {approval.decisionReason ? ` · “${approval.decisionReason}”` : ''}
          </p>
        ) : null}
        {approval && approval.lastAction === 'INVALIDATED' ? (
          <p className="text-sm text-ink-muted">
            {APPROVAL_LAST_ACTION.INVALIDATED}
            {approval.lastCause ? ` because ${APPROVAL_CAUSE[approval.lastCause]}` : ''},{' '}
            {formatDateTime(approval.lastChangedAt)}.
          </p>
        ) : null}
        {approval && approval.lastAction === 'REOPENED' ? (
          <p className="text-sm text-ink-muted">
            Reopened {formatDateTime(approval.lastChangedAt)}; awaiting a new decision.
          </p>
        ) : null}
        {canDecide && blocker && item.approvalStatus === 'PENDING' ? (
          <p className="text-sm text-ink-muted">{blocker}</p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {canDecide && blocker === null ? (
            <>
              <Button
                variant="secondary"
                aria-label={`Approve… ${context}`}
                onClick={() => onDecide('APPROVE')}
              >
                Approve…
              </Button>
              <Button
                variant="secondary"
                aria-label={`Reject… ${context}`}
                onClick={() => onDecide('REJECT')}
              >
                Reject…
              </Button>
            </>
          ) : null}
          {reopenable ? (
            <Button variant="secondary" aria-label={`Reopen… ${context}`} onClick={onReopen}>
              Reopen…
            </Button>
          ) : null}
          {showDayLink ? (
            <Link
              href={approvalDayHref(item.personId, item.date)}
              aria-label={`Review the day: ${context}`}
              className="inline-flex min-h-11 items-center px-1 text-sm font-medium text-brand-700 hover:underline"
            >
              Review the day
            </Link>
          ) : null}
        </div>
        {result ? (
          <OutcomeNote
            result={result}
            orgApprover={orgApprover}
            // An override is offered only for the figures the refusal was about, and only while
            // the day can still be decided; otherwise the reviewer must look again first.
            onOverride={
              blocker === null && resultHash !== undefined && resultHash === item.derivationHash
                ? onOverride
                : undefined
            }
          />
        ) : null}
      </div>
    </li>
  );
}
