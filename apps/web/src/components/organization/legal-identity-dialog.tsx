'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { TextArea } from '@/components/ui/textarea';
import { type ApiError, apiRequest, authRedirectFor } from '@/lib/api-client';
import { useSession } from '@/lib/session-context';
import { toApiError } from '@/lib/use-api';

/** Rules of `legalIdentityChangeRequestSchema` (API-CONTRACTS.md, protected identity). */
const NAME_MIN = 2;
const NAME_MAX = 200;
const REASON_MIN = 10;
const REASON_MAX = 500;

export interface IdentityFormErrors {
  legalName?: string;
  confirmLegalName?: string;
  reason?: string;
}

/** Client-side checks mirroring the API's; the API validates and authorises again. */
export function validateIdentityChange(
  current: string,
  input: { legalName: string; confirmLegalName: string; reason: string },
): IdentityFormErrors {
  const errors: IdentityFormErrors = {};
  const name = input.legalName.trim();
  if (name.length < NAME_MIN) errors.legalName = 'Enter the new legal name.';
  else if (name.length > NAME_MAX) errors.legalName = `Use ${NAME_MAX} characters or fewer.`;
  else if (name === current) errors.legalName = 'This is already the legal name.';
  if (!errors.legalName && input.confirmLegalName.trim() !== name) {
    errors.confirmLegalName = 'Type the new legal name exactly as above.';
  }
  const reason = input.reason.trim();
  if (reason.length < REASON_MIN) {
    errors.reason = `Explain the change in at least ${REASON_MIN} characters.`;
  } else if (reason.length > REASON_MAX) {
    errors.reason = `Use ${REASON_MAX} characters or fewer.`;
  }
  return errors;
}

/**
 * Owner-only change of a protected legal name (the organization's or the legal employer's).
 * Two steps: enter the new name twice and a reason, then review a summary and confirm. The
 * request is versioned; the API decides (only the non-delegable `organization.manage_identity`
 * may do this) and nothing is shown as changed until it confirms.
 */
export function LegalIdentityDialog({
  open,
  onClose,
  subject,
  path,
  currentName,
  version,
  onChanged,
  onReload,
}: {
  open: boolean;
  onClose: () => void;
  /** "organization" or "legal employer", for the wording. */
  subject: string;
  /** The identity route, e.g. `/organization/identity`. */
  path: string;
  currentName: string;
  version: number;
  onChanged: () => void;
  onReload: () => void;
}) {
  const router = useRouter();
  const { csrfToken } = useSession();
  const formId = useId();
  const [step, setStep] = useState<'edit' | 'review'>('edit');
  const [legalName, setLegalName] = useState('');
  const [confirmLegalName, setConfirmLegalName] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<IdentityFormErrors>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  function close() {
    if (busy) return;
    setStep('edit');
    setLegalName('');
    setConfirmLegalName('');
    setReason('');
    setErrors({});
    setError(null);
    onClose();
  }

  function review(event: FormEvent) {
    event.preventDefault();
    const found = validateIdentityChange(currentName, { legalName, confirmLegalName, reason });
    setErrors(found);
    if (Object.keys(found).length === 0) {
      setError(null);
      setStep('review');
    }
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await apiRequest(path, {
        method: 'PUT',
        csrfToken,
        body: {
          version,
          legalName: legalName.trim(),
          confirmLegalName: confirmLegalName.trim(),
          reason: reason.trim(),
        },
      });
      setBusy(false);
      setStep('edit');
      setLegalName('');
      setConfirmLegalName('');
      setReason('');
      onChanged();
    } catch (err) {
      const apiError = toApiError(err);
      const to = authRedirectFor(apiError);
      if (to) return router.replace(to);
      setError(apiError);
      setStep('edit');
      setBusy(false);
    }
  }

  const conflict = error?.status === 409;
  return (
    <Dialog
      open={open}
      onClose={close}
      title={`Change the ${subject}'s legal name`}
      description="The registered legal identity. This is not the display name."
      footer={
        step === 'edit' ? (
          <>
            <Button variant="secondary" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" form={formId}>
              Review change
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={() => setStep('edit')} disabled={busy}>
              Back
            </Button>
            <Button variant="danger" onClick={() => void confirm()} loading={busy}>
              Change legal name
            </Button>
          </>
        )
      }
    >
      {conflict ? (
        <Alert tone="warning" title="The change was not made">
          <p>{error.detail}</p>
          <Button variant="secondary" className="mt-2" onClick={onReload}>
            Load latest details
          </Button>
        </Alert>
      ) : error ? (
        <ApiErrorAlert error={error} />
      ) : null}

      {step === 'edit' ? (
        <>
          <Alert tone="warning" title="Protected legal identity">
            Only change this when the registered legal name itself has changed. Everyday names are
            edited separately. The change is recorded in the audit log with your reason.
          </Alert>
          <div>
            <p className="text-sm font-medium text-ink">Current legal name</p>
            <p className="mt-1 text-sm break-words text-ink">{currentName}</p>
          </div>
          <form id={formId} noValidate onSubmit={review} className="space-y-4">
            <Field
              label="New legal name"
              value={legalName}
              maxLength={NAME_MAX}
              required
              autoComplete="off"
              error={errors.legalName ?? null}
              onChange={(e) => setLegalName(e.target.value)}
            />
            <Field
              label="Type the new legal name again"
              hint="Must match exactly. This guards against accidental changes."
              value={confirmLegalName}
              maxLength={NAME_MAX}
              required
              autoComplete="off"
              error={errors.confirmLegalName ?? null}
              onChange={(e) => setConfirmLegalName(e.target.value)}
            />
            <TextArea
              label="Reason"
              hint="At least 10 characters. Recorded in the audit log."
              value={reason}
              maxLength={REASON_MAX}
              required
              error={errors.reason ?? null}
              onChange={(e) => setReason(e.target.value)}
            />
          </form>
        </>
      ) : (
        <div className="space-y-3 text-sm" role="group" aria-label="Review the change">
          <p className="font-medium text-ink">Please confirm this change:</p>
          <dl className="grid gap-2 sm:grid-cols-[10rem_1fr]">
            <dt className="text-ink-muted">From</dt>
            <dd className="break-words text-ink">{currentName}</dd>
            <dt className="text-ink-muted">To</dt>
            <dd className="font-semibold break-words text-ink">{legalName.trim()}</dd>
            <dt className="text-ink-muted">Reason</dt>
            <dd className="break-words text-ink">{reason.trim()}</dd>
          </dl>
          <p className="text-ink-muted">
            The {subject}&apos;s legal name changes everywhere it is used as the legal identity.
          </p>
        </div>
      )}
    </Dialog>
  );
}
