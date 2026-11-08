'use client';

import type { IdentityVerification } from '@iok/contracts';
import { Select } from '@/components/ui/select';

export type IdentityVerificationMethod = IdentityVerification['method'];

export const IDENTITY_VERIFICATION_LABELS: Record<IdentityVerificationMethod, string> = {
  IN_PERSON: 'In person, against the person’s record',
  VIDEO_WITH_PHOTO_ID: 'Video call with photo ID',
};

/**
 * Decision B13-7: before recovering an account that belongs to a person on record, the operator
 * verifies the account holder’s identity and records how. A link the operator generates is not
 * proof of identity. Only the method is recorded; never an ID number.
 */
export function IdentityVerificationField({
  value,
  onChange,
  error,
}: {
  value: IdentityVerificationMethod | '';
  onChange: (value: IdentityVerificationMethod | '') => void;
  error?: string | null;
}) {
  return (
    <Select
      label="How did you verify the account holder’s identity?"
      hint="Required: this account belongs to a person on record. Verify identity before you continue. Do not record ID numbers."
      value={value}
      required
      error={error}
      onChange={(e) => onChange(e.target.value as IdentityVerificationMethod | '')}
      options={[
        { value: '', label: 'Choose a method' },
        ...(Object.keys(IDENTITY_VERIFICATION_LABELS) as IdentityVerificationMethod[]).map(
          (method) => ({ value: method, label: IDENTITY_VERIFICATION_LABELS[method] }),
        ),
      ]}
    />
  );
}
