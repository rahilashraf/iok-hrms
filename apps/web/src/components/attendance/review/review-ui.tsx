'use client';

import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { TextArea } from '@/components/ui/textarea';
import { ErrorWithReload, FormDialog, useAction } from '@/components/workforce/ui';
import type { ApiError } from '@/lib/api-client';
import { REASON_MAX } from '@/lib/attendance';
import { isStale, reasonProblem } from '@/lib/attendance-review';

/**
 * The API's explanation of a refused review action. When the refusal means the screen is out of
 * date (a version, chain head or derivation changed, or a recalculation is pending), the reviewer
 * is asked to refresh; nothing is ever sent again automatically.
 */
export function ReviewError({
  error,
  onRefresh,
  read = false,
}: {
  error: ApiError;
  onRefresh?: () => void;
  /**
   * A refused read: "missing" and "not permitted" look the same, so a hidden or protected record
   * is indistinguishable from one that does not exist.
   */
  read?: boolean;
}) {
  if (read && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')) {
    return (
      <Alert tone="info" title="This is not available">
        It does not exist, or it is not visible with your access.
      </Alert>
    );
  }
  if (isStale(error)) {
    return (
      <Alert
        tone="warning"
        title="This changed since you loaded it"
        footer={error.correlationId ? `Reference: ${error.correlationId}` : undefined}
      >
        <p>{error.detail}</p>
        <p className="mt-1">
          Nothing was changed. Refresh, check the latest records, then decide again.
        </p>
        {onRefresh ? (
          <Button
            variant="secondary"
            className="mt-2"
            icon={<RefreshCw aria-hidden className="size-4" />}
            onClick={onRefresh}
          >
            Refresh
          </Button>
        ) : null}
      </Alert>
    );
  }
  if (error.code === 'SELF_ENTRY' || error.code === 'SELF_APPROVAL') {
    return (
      <Alert tone="danger" title="You cannot review your own attendance">
        {error.detail}
      </Alert>
    );
  }
  if (error.code === 'SERVICE_UNAVAILABLE') {
    return (
      <Alert tone="warning" title="Attendance is temporarily unavailable">
        {error.detail} Nothing was changed. Try again in a few minutes.
      </Alert>
    );
  }
  return <ErrorWithReload error={error} />;
}

/**
 * A dialog that asks for a reason and runs one review action. The action runs once per submit;
 * a refusal is shown with the API's explanation and the dialog stays open with the reason as
 * typed. `children` adds fields above the reason.
 */
export function ReasonDialog({
  open,
  title,
  description,
  submitLabel,
  tone = 'primary',
  reasonLabel = 'Reason',
  reasonHint,
  reasonOptional = false,
  children,
  extraProblem,
  onClose,
  onSubmit,
  onRefresh,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  submitLabel: string;
  tone?: 'primary' | 'danger';
  reasonLabel?: string;
  reasonHint?: string;
  /** The API accepts no reason here: a blank reason is sent as none (an entered one is checked). */
  reasonOptional?: boolean;
  children?: ReactNode;
  /** Client-side checks of the extra fields (keyed messages are shown by the caller). */
  extraProblem?: () => boolean;
  /** `outcomeUnknown`: the last attempt failed without a definite answer (network or 5xx). */
  onClose: (outcomeUnknown: boolean) => void;
  /** Runs the request; resolves with true when it succeeded (the dialog then closes). */
  onSubmit: (reason: string, run: ReturnType<typeof useAction>['run']) => Promise<boolean>;
  onRefresh?: () => void;
}) {
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const action = useAction();
  const close = () => {
    // A network failure or server error leaves the outcome unknown: the caller keeps its
    // Idempotency-Key so that sending the same change again replays instead of duplicating.
    const outcomeUnknown =
      action.error !== null && (action.error.status === 0 || action.error.status >= 500);
    setReason('');
    setProblem(null);
    action.reset();
    onClose(outcomeUnknown);
  };
  const submit = async () => {
    const p = reasonOptional && reason.trim() === '' ? null : reasonProblem(reason);
    const extra = extraProblem ? extraProblem() : false;
    setProblem(p);
    if (p || extra) return;
    const ok = await onSubmit(reason.trim(), action.run);
    if (ok) close();
  };
  return (
    <FormDialog
      open={open}
      title={title}
      description={description}
      submitLabel={submitLabel}
      tone={tone}
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <ReviewError
            error={action.error}
            onRefresh={
              onRefresh
                ? () => {
                    close();
                    onRefresh();
                  }
                : undefined
            }
          />
        ) : null
      }
      onClose={close}
      onSubmit={() => void submit()}
    >
      {children}
      <TextArea
        label={reasonLabel}
        hint={
          reasonHint ??
          `At least 5 characters, at most ${REASON_MAX}. Recorded in the audit trail. Do not include unnecessary personal information.`
        }
        rows={3}
        maxLength={REASON_MAX}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        error={problem ?? undefined}
      />
    </FormDialog>
  );
}

/** Previous / next over an opaque keyset cursor (the API issues cursors; no totals exist). */
export function CursorPager({
  hasPrevious,
  nextCursor,
  onPrevious,
  onNext,
  shown,
}: {
  hasPrevious: boolean;
  nextCursor: string | null;
  onPrevious: () => void;
  onNext: (cursor: string) => void;
  shown: number;
}) {
  return (
    <nav
      aria-label="Pages"
      className="flex flex-col items-center justify-between gap-3 sm:flex-row"
    >
      <p className="text-sm text-ink-muted" aria-live="polite">
        {shown === 0 ? 'Nothing on this page' : `${shown} on this page`}
      </p>
      <div className="flex items-center gap-2">
        <Button
          variant="secondary"
          onClick={onPrevious}
          disabled={!hasPrevious}
          icon={<ChevronLeft aria-hidden className="size-4" />}
        >
          Previous
        </Button>
        <Button
          variant="secondary"
          onClick={() => nextCursor && onNext(nextCursor)}
          disabled={nextCursor === null}
          className="flex-row-reverse"
          icon={<ChevronRight aria-hidden className="size-4" />}
        >
          Next
        </Button>
      </div>
    </nav>
  );
}

/** Keyset paging state: a stack of cursors (the first page has none). */
export function useCursorStack() {
  const [stack, setStack] = useState<string[]>([]);
  return {
    cursor: stack.at(-1),
    hasPrevious: stack.length > 0,
    next: (c: string) => setStack((s) => [...s, c]),
    previous: () => setStack((s) => s.slice(0, -1)),
    reset: () => setStack([]),
  };
}
