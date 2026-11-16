'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, type ReactNode, useCallback, useId, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { StatusBadge } from '@/components/ui/feedback';
import { type ApiError, authRedirectFor } from '@/lib/api-client';
import { CANCELLED, EFFECTIVE_PHASE, PERSON_STATUS } from '@/lib/labels';
import { toApiError } from '@/lib/use-api';

/** Derived phase (from the API), or Cancelled for a cancelled record (no phase). */
export function PhaseBadge({
  phase,
  status,
}: {
  phase: string | null;
  status?: 'ACTIVE' | 'CANCELLED';
}) {
  if (status === 'CANCELLED' || phase === null) {
    return <StatusBadge tone={CANCELLED.tone}>{CANCELLED.label}</StatusBadge>;
  }
  const p = EFFECTIVE_PHASE[phase];
  return <StatusBadge tone={p?.tone}>{p?.label ?? phase}</StatusBadge>;
}

export function PersonStatusBadge({ status }: { status: string }) {
  const s = PERSON_STATUS[status];
  return <StatusBadge tone={s?.tone}>{s?.label ?? status}</StatusBadge>;
}

/** The D5 note shown next to effective-date inputs. */
export function DateNote() {
  return (
    <p className="text-xs text-ink-subtle">
      Dates use the America/Toronto calendar. End dates are inclusive.
    </p>
  );
}

export function Detail({
  term,
  wide,
  children,
}: {
  term: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={wide ? 'sm:col-span-2' : undefined}>
      <dt className="text-ink-muted">{term}</dt>
      <dd className="mt-0.5 break-words text-ink">{children}</dd>
    </div>
  );
}

/**
 * Runs one mutation at a time: a double click never sends twice, ended sessions and missing
 * MFA go to sign-in, and any other error is kept for display (nothing is reported as done
 * before the API confirms it).
 */
export function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const run = useCallback(
    async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
      if (busy) return undefined;
      setBusy(true);
      setError(null);
      try {
        return await work();
      } catch (err) {
        const apiError = toApiError(err);
        const to = authRedirectFor(apiError);
        if (to) {
          router.replace(to);
          return undefined;
        }
        setError(apiError);
        return undefined;
      } finally {
        setBusy(false);
      }
    },
    [busy, router],
  );
  const reset = useCallback(() => setError(null), []);
  return { busy, error, run, reset, setError };
}

/**
 * A dialog holding one form (one task per dialog). Shows the API's explanation for any error;
 * on `409 CONFLICT` (a stale version or a business conflict, explained by the API) it also
 * offers to load the latest record. Values stay as typed on any error.
 */
export function FormDialog({
  open,
  title,
  description,
  submitLabel,
  tone = 'primary',
  busy,
  error,
  onClose,
  onSubmit,
  onReload,
  size,
  children,
  notice,
  cancelLabel = 'Cancel',
  submitDisabled = false,
}: {
  open: boolean;
  title: string;
  description?: ReactNode;
  submitLabel: string;
  tone?: 'primary' | 'danger';
  busy: boolean;
  error: ApiError | null;
  onClose: () => void;
  onSubmit: () => void;
  /** Reload the record after a conflict (the dialog closes). */
  onReload?: () => void;
  size?: 'md' | 'lg';
  children: ReactNode;
  /** Shown above the form (e.g. a duplicate confirmation step). */
  notice?: ReactNode;
  /**
   * The dismiss button's text (Batch 3.6): e.g. "Keep duty" beside a "Cancel duty" action, so
   * two "Cancel" buttons never sit side by side.
   */
  cancelLabel?: string;
  /** Disables the submit button when there is nothing to submit (e.g. no target). */
  submitDisabled?: boolean;
}) {
  const formId = useId();
  return (
    <Dialog
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title={title}
      description={description}
      size={size}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={busy}
            disabled={submitDisabled}
            variant={tone === 'danger' ? 'danger' : 'primary'}
          >
            {submitLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {notice}
        {error && error.code !== 'POSSIBLE_DUPLICATE' ? (
          <ErrorWithReload error={error} onReload={onReload} />
        ) : null}
        <form
          id={formId}
          noValidate
          className="space-y-4"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          {children}
        </form>
      </div>
    </Dialog>
  );
}

/** An API error; a `409 CONFLICT` also offers to load the latest record. */
export function ErrorWithReload({ error, onReload }: { error: ApiError; onReload?: () => void }) {
  if (error.code === 'CONFLICT' && onReload) {
    return (
      <Alert
        tone="warning"
        title="This change was not saved"
        footer={error.correlationId ? `Reference: ${error.correlationId}` : undefined}
      >
        <p>{error.detail}</p>
        <Button variant="secondary" className="mt-2" onClick={onReload}>
          Load the latest record
        </Button>
      </Alert>
    );
  }
  if (error.code === 'FORBIDDEN') {
    return (
      <Alert tone="danger" title="You don't have permission for this change">
        {error.detail}
      </Alert>
    );
  }
  if (error.code === 'NOT_FOUND') {
    return (
      <Alert tone="danger" title="This record is not available">
        It may have been removed from your view. Reload the page and try again.
      </Alert>
    );
  }
  return <ApiErrorAlert error={error} />;
}
