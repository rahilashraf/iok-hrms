'use client';

import { RefreshCw } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { ErrorWithReload } from '@/components/workforce/ui';
import type { ApiError } from '@/lib/api-client';
import { outcomeUnknown } from '@/lib/attendance-policies';
import { type IdempotentOperation, useIdempotentOperation } from '@/lib/idempotency';
import {
  formatCountdown,
  groupCode,
  groupPin,
  KIOSK_ERROR_TITLE,
  secondsUntil,
} from '@/lib/kiosk-admin';

function currentTime(): number {
  return Date.now();
}

/**
 * The API's explanation of a refused kiosk or PIN change.
 *
 * - `secret`: a request that returns a one-time PIN or code, sent with an idempotency key. After
 *   an unknown outcome the same request is sent again unchanged (same key): if the first one was
 *   never made, it is made now and its result is shown once; if it was made, the API answers
 *   `409 REPLAY_NOT_ALLOWED`, because a one-time result is never stored or shown twice.
 * - `versioned`: a change without a key (a version or state check). After an unknown outcome the
 *   record is reloaded instead: sending it again could be refused because it already changed.
 */
export function KioskError({
  error,
  kind,
  what,
  onRefresh,
  refreshLabel = 'Reload',
}: {
  error: ApiError;
  kind: 'secret' | 'versioned';
  /** What the one-time result is ("PIN", "enrollment code"). */
  what?: string;
  onRefresh?: () => void;
  refreshLabel?: string;
}) {
  const refresh = onRefresh ? (
    <Button
      variant="secondary"
      className="mt-2"
      icon={<RefreshCw aria-hidden className="size-4" />}
      onClick={onRefresh}
    >
      {refreshLabel}
    </Button>
  ) : null;
  if (outcomeUnknown(error)) {
    return (
      <Alert tone="warning" title="We could not confirm whether this was done">
        <p>
          The connection failed or the server did not answer. The change may or may not have been
          made. Nothing was sent again.
        </p>
        {kind === 'secret' ? (
          <p className="mt-1">
            Send the same request again without changing it. If it was not done, it is done now and
            the {what ?? 'result'} is shown once. If it was already done, the {what ?? 'result'}{' '}
            cannot be shown again.
          </p>
        ) : (
          <p className="mt-1">
            Reload to see whether it was made before trying again: sending it again could be refused
            because the record already changed.
          </p>
        )}
        {kind === 'versioned' ? refresh : null}
      </Alert>
    );
  }
  if (error.code === 'REPLAY_NOT_ALLOWED') {
    return (
      <Alert tone="warning" title={KIOSK_ERROR_TITLE.REPLAY_NOT_ALLOWED}>
        <p>
          The earlier request was completed, but its {what ?? 'result'} is shown only once and
          cannot be shown again. Nothing else was changed.
        </p>
        {refresh}
      </Alert>
    );
  }
  const title = KIOSK_ERROR_TITLE[error.code];
  if (title) {
    return (
      <Alert
        tone="warning"
        title={title}
        footer={error.correlationId ? `Reference: ${error.correlationId}` : undefined}
      >
        <p>{error.detail}</p>
        {error.code === 'SELF_ENTRY' ? (
          <p className="mt-1">
            To set your own kiosk PIN, use My Attendance (your password and authenticator code are
            needed).
          </p>
        ) : null}
        {error.code === 'CONFLICT' ? refresh : null}
      </Alert>
    );
  }
  return <ErrorWithReload error={error} />;
}

/** A refused read: "missing" and "not permitted" look the same. */
export function KioskReadError({
  error,
  what,
  onRetry,
}: {
  error: ApiError;
  what: string;
  onRetry?: () => void;
}) {
  if (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN') {
    return (
      <Alert tone="info" title="This is not available">
        This {what} does not exist, or it is not visible with your access.
      </Alert>
    );
  }
  if (error.status === 0 || error.status >= 500) {
    return (
      <Alert tone="warning" title="This is temporarily unavailable">
        {error.detail}
        {onRetry ? (
          <Button variant="secondary" className="mt-2" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
      </Alert>
    );
  }
  return <ErrorWithReload error={error} />;
}

/**
 * Shows a newly issued PIN or enrollment code once (KIOSK-SECURITY §2, §4.2; FRONTEND-AND-UX
 * §2.8–9). The value lives only in the caller's memory while this dialog is open; it is never put
 * in the URL, the title, browser storage or the clipboard, and is never logged. Closing needs a
 * confirmation, because it cannot be shown again.
 */
export function OneTimeSecretDialog({
  kind,
  value,
  expiresAt,
  subject,
  description,
  onDone,
}: {
  kind: 'PIN' | 'ENROLLMENT_CODE';
  value: string;
  /** Enrollment codes expire (15 minutes). */
  expiresAt?: string;
  /** Whose PIN, or which device. */
  subject: string;
  description?: string;
  onDone: () => void;
}) {
  const checkId = useId();
  const errorId = useId();
  const [confirmed, setConfirmed] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [now, setNow] = useState(currentTime);
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => setNow(currentTime()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  const left = expiresAt ? secondsUntil(expiresAt, now) : null;
  const isPin = kind === 'PIN';
  const confirmText = isPin
    ? 'I have handed this PIN over privately. It will not be shown again.'
    : 'I have entered this code on the tablet, or I will register again. It will not be shown again.';
  const close = () => {
    if (!confirmed) {
      setProblem(
        isPin
          ? 'Confirm that you have handed the PIN over. It cannot be shown again.'
          : 'Confirm that you have used the code. It cannot be shown again.',
      );
      return;
    }
    onDone();
  };
  return (
    <Dialog
      open
      onClose={close}
      title={isPin ? `New PIN for ${subject}` : `Enrollment code for ${subject}`}
      description={
        description ??
        (isPin
          ? 'Shown once. Hand it to the person privately; do not email, message or write it where others can see it.'
          : 'Shown once. Type it on the tablet’s setup screen, on site.')
      }
      footer={<Button onClick={close}>Done</Button>}
    >
      <div className="rounded-card border border-line bg-surface-muted p-4 text-center">
        <p className="text-sm text-ink-muted">{isPin ? 'PIN' : 'Enrollment code'}</p>
        <p
          translate="no"
          data-testid="one-time-secret"
          className="mt-1 font-mono text-3xl font-semibold tracking-widest break-all text-ink sm:text-4xl"
        >
          {isPin ? groupPin(value) : groupCode(value)}
        </p>
        {left !== null ? (
          left > 0 ? (
            <p className="mt-2 text-sm text-ink-muted">
              Valid for {formatCountdown(left)} (until{' '}
              {new Date(expiresAt!).toLocaleTimeString('en-CA', {
                timeZone: 'America/Toronto',
                hour: 'numeric',
                minute: '2-digit',
              })}
              ).
            </p>
          ) : (
            <p className="mt-2 text-sm font-medium text-warning-700">
              This code has expired. Request a new enrollment code from the device page.
            </p>
          )
        ) : null}
      </div>
      <div>
        <label htmlFor={checkId} className="flex min-h-11 items-start gap-2 text-sm">
          <input
            id={checkId}
            type="checkbox"
            className="mt-1 size-4"
            checked={confirmed}
            aria-describedby={problem ? errorId : undefined}
            aria-invalid={problem ? true : undefined}
            onChange={(e) => {
              setConfirmed(e.target.checked);
              setProblem(null);
            }}
          />
          <span>{confirmText}</span>
        </label>
        {problem ? (
          <p id={errorId} role="alert" className="mt-1 text-sm text-danger-700">
            {problem}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

/**
 * A one-time-secret request whose outcome is not yet known, kept by the page rather than the
 * dialog (review F5-L1): closing and reopening the dialog after a network failure or server
 * error must not silently start a new request with a new key (a second PIN or code). Until the
 * outcome is known, the dialog can only send the same body again with the same key. Memory
 * only; never stored.
 */
export interface PendingSecretRequest<B> {
  readonly operation: IdempotentOperation;
  readonly pending: B | null;
  readonly setPending: (body: B | null) => void;
}

export function usePendingSecretRequest<B>(): PendingSecretRequest<B> {
  const operation = useIdempotentOperation();
  const [pending, setPending] = useState<B | null>(null);
  return { operation, pending, setPending };
}

/**
 * Follows a secret request's error: an unknown outcome keeps the sent body pending (same key on
 * the next send); a definite answer (refusal, replay or validation) settles it, and the key is
 * released.
 */
export function useSettleOnError<B>(
  error: ApiError | null,
  sent: B | null,
  request: PendingSecretRequest<B>,
): void {
  const { operation, setPending } = request;
  useEffect(() => {
    if (!error) return;
    if (outcomeUnknown(error)) {
      if (sent !== null) setPending(sent);
      return;
    }
    operation.reset();
    setPending(null);
  }, [error, sent, operation, setPending]);
}

/** Shown when a dialog reopens with an unconfirmed earlier request. */
export function PendingSecretNotice({ what }: { what: string }) {
  return (
    <Alert tone="warning" title="The last request was not confirmed">
      It may already have been done. Send the same request again, unchanged, to find out. If it was
      already done, the {what} cannot be shown again.
    </Alert>
  );
}
