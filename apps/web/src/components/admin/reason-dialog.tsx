'use client';

import { type ReactNode, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { TextArea } from '@/components/ui/textarea';
import type { ApiError } from '@/lib/api-client';
import { toApiError } from '@/lib/use-api';

/**
 * Confirmation for a consequential action that the API records with a reason. Nothing is
 * reported as done until the API confirms it (`onConfirm` resolves); its error is shown in
 * place.
 */
export function ReasonDialog({
  open,
  onClose,
  title,
  description,
  children,
  confirmLabel,
  tone = 'danger',
  reasonLabel = 'Reason',
  reasonHint = 'Recorded in the audit log.',
  reasonRequired = true,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: ReactNode;
  /** Warnings and explanations shown above the reason. */
  children?: ReactNode;
  confirmLabel: string;
  tone?: 'danger' | 'primary';
  reasonLabel?: string;
  reasonHint?: string;
  reasonRequired?: boolean;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  function close() {
    if (busy) return;
    setReason('');
    setFieldError(null);
    setError(null);
    onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = reason.trim();
    if (reasonRequired && !trimmed) {
      setFieldError('Enter a reason.');
      return;
    }
    if (trimmed.length > 500) {
      setFieldError('Use 500 characters or fewer.');
      return;
    }
    setFieldError(null);
    setError(null);
    setBusy(true);
    try {
      await onConfirm(trimmed);
      setReason('');
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  }

  const formId = `reason-${title.replace(/\W+/g, '-').toLowerCase()}`;
  return (
    <Dialog
      open={open}
      onClose={close}
      title={title}
      description={description}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant={tone} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      {error ? <ApiErrorAlert error={error} /> : null}
      <form id={formId} noValidate onSubmit={(e) => void submit(e)}>
        <TextArea
          label={reasonRequired ? reasonLabel : `${reasonLabel} (optional)`}
          hint={reasonHint}
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
          error={fieldError}
          required={reasonRequired}
        />
      </form>
    </Dialog>
  );
}
