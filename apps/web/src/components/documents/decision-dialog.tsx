'use client';

import {
  VERIFICATION_METHODS,
  type VerificationDecision,
  type VerificationMethod,
} from '@iok/contracts';
import { type ReactNode, useState } from 'react';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import type { ApiError } from '@/lib/api-client';
import { DECISION_ACTION, METHOD_LABEL, verificationBadge } from '@/lib/documents';
import { StatusBadge } from '@/components/ui/feedback';
import { FormDialog } from '@/components/workforce/ui';

export interface DecisionInput {
  readonly decision: VerificationDecision;
  readonly method: VerificationMethod;
  readonly note?: string;
}

/** A refusal explained for a verification decision (the API's text, with context). */
export function decisionErrorHint(error: ApiError | null): string | null {
  if (!error) return null;
  if (error.status === 403 && /verify your own|recorded yourself/i.test(error.detail)) {
    return 'Separation of duties: you cannot decide on a record you uploaded or recorded, or on your own records.';
  }
  return null;
}

/**
 * Verify, reject or revoke one exact version (Batch 2.11). Shows what is decided and its
 * current state; a note is required unless verifying (the API enforces the same, and the
 * decision order: a verified version can only be revoked). Decisions are appended: nothing
 * earlier is changed or removed.
 */
export function DecisionDialog({
  open,
  decision,
  subject,
  current,
  busy,
  error,
  onClose,
  onSubmit,
  onReload,
  children,
}: {
  open: boolean;
  decision: VerificationDecision;
  /** What exactly is being decided (title, version). */
  subject: ReactNode;
  current: VerificationDecision | null;
  busy: boolean;
  error: ApiError | null;
  onClose: () => void;
  onSubmit: (input: DecisionInput) => void;
  onReload?: () => void;
  /** Extra fields (evidence for qualifications). */
  children?: ReactNode;
}) {
  const [method, setMethod] = useState<VerificationMethod | ''>('');
  const [note, setNote] = useState('');
  const [touched, setTouched] = useState(false);
  const noteRequired = decision !== 'VERIFIED';
  const errors = {
    method: method ? null : 'Choose how it was checked.',
    note: noteRequired && !note.trim() ? 'A note is required for this decision.' : null,
  };
  const badge = verificationBadge(current);
  const hint = decisionErrorHint(error);
  return (
    <FormDialog
      open={open}
      title={DECISION_ACTION[decision]}
      submitLabel={DECISION_ACTION[decision]}
      tone={decision === 'VERIFIED' ? 'primary' : 'danger'}
      busy={busy}
      error={error}
      onReload={onReload}
      onClose={() => {
        setTouched(false);
        onClose();
      }}
      onSubmit={() => {
        setTouched(true);
        if (errors.method || errors.note || !method) return;
        onSubmit({ decision, method, ...(note.trim() ? { note: note.trim() } : {}) });
      }}
      notice={
        <div className="space-y-2 rounded-control border border-line bg-canvas px-3 py-2 text-sm">
          <div className="text-ink">{subject}</div>
          <p className="flex flex-wrap items-center gap-2 text-ink-muted">
            Current state: <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
          </p>
          <p className="text-xs text-ink-muted">
            The decision is added to the history; earlier decisions are never changed.
          </p>
          {hint ? <p className="text-sm text-danger-700">{hint}</p> : null}
        </div>
      }
    >
      <Select
        label="Method (required)"
        value={method}
        onChange={(e) => setMethod(e.target.value as VerificationMethod | '')}
        error={touched ? errors.method : null}
        options={[
          { value: '', label: 'Choose a method' },
          ...VERIFICATION_METHODS.map((m) => ({ value: m, label: METHOD_LABEL[m] })),
        ]}
      />
      {children}
      <TextArea
        label={noteRequired ? 'Note (required)' : 'Note (optional)'}
        value={note}
        maxLength={1000}
        onChange={(e) => setNote(e.target.value)}
        error={touched ? errors.note : null}
        hint={
          noteRequired
            ? 'Explain the reason. Do not include unnecessary personal details.'
            : undefined
        }
      />
    </FormDialog>
  );
}
