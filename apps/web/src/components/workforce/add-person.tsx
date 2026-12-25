'use client';

import {
  AGE_CATEGORIES,
  EMPLOYEE_ID_PATTERN,
  type AgeCategory,
  type DuplicateCandidate,
  personCreatedResponseSchema,
} from '@iok/contracts';
import { ArrowLeft, ExternalLink, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { TextArea } from '@/components/ui/textarea';
import { apiRequest, type DuplicateProblem } from '@/lib/api-client';
import { useIdempotentOperation } from '@/lib/idempotency';
import { AGE_CATEGORY, DUPLICATE_RULE } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { fieldErrorsOf, optionalText } from '@/lib/workforce';
import { PersonStatusBadge, useAction } from './ui';

interface Values {
  legalGivenNames: string;
  legalFamilyName: string;
  preferredName: string;
  ageCategory: AgeCategory | '';
  employeeId: string;
  workEmail: string;
  workPhone: string;
}

const EMPTY: Values = {
  legalGivenNames: '',
  legalFamilyName: '',
  preferredName: '',
  ageCategory: '',
  employeeId: '',
  workEmail: '',
  workPhone: '',
};
const FIELDS = [
  'legalGivenNames',
  'legalFamilyName',
  'preferredName',
  'ageCategory',
  'employeeId',
  'workEmail',
  'workPhone',
  'duplicateConfirmationReason',
];

/**
 * Adding a Person (`POST /people`, organization-wide `workforce.manage`). The age category is
 * an explicit choice with no default (P39). A `409 POSSIBLE_DUPLICATE` shows only the
 * candidates the API returned; confirming needs the API's single-use token and a reason, and
 * the form keeps everything typed. The create carries an Idempotency-Key, reused only to retry
 * the same request, so a lost response never creates a second Person.
 */
export function AddPersonForm() {
  const router = useRouter();
  const { csrfToken } = useSession();
  const formId = useId();
  const operation = useIdempotentOperation();
  const { busy, error, run, setError } = useAction();
  const [values, setValues] = useState<Values>(EMPTY);
  const [local, setLocal] = useState<Record<string, string>>({});
  const [duplicate, setDuplicate] = useState<DuplicateProblem | null>(null);
  const [confirmReason, setConfirmReason] = useState('');
  const [hiddenSuccess, setHiddenSuccess] = useState<string | null>(null);

  const set = (key: keyof Values, value: string) => {
    setValues((v) => ({ ...v, [key]: value }));
    // Any change makes it a different request: the earlier duplicate answer no longer applies.
    setDuplicate(null);
    setConfirmReason('');
  };

  function validate(confirming: boolean): Record<string, string> {
    const found: Record<string, string> = {};
    if (!values.legalGivenNames.trim()) found.legalGivenNames = 'Enter the legal given name(s).';
    if (!values.ageCategory) found.ageCategory = 'Choose an age category.';
    if (!EMPLOYEE_ID_PATTERN.test(values.employeeId.trim())) {
      found.employeeId = 'Enter the employee ID: 5 to 10 digits (0-9), not all zeros.';
    }
    if (confirming && !confirmReason.trim()) {
      found.duplicateConfirmationReason = 'Explain why this is a different person.';
    }
    return found;
  }

  async function submit(confirming: boolean) {
    const found = validate(confirming);
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    const body = {
      legalGivenNames: values.legalGivenNames.trim(),
      legalFamilyName: optionalText(values.legalFamilyName),
      preferredName: optionalText(values.preferredName),
      ageCategory: values.ageCategory,
      employeeId: values.employeeId.trim(),
      workEmail: optionalText(values.workEmail),
      workPhone: optionalText(values.workPhone),
      ...(confirming && duplicate?.duplicateConfirmationToken
        ? {
            duplicateConfirmationToken: duplicate.duplicateConfirmationToken,
            duplicateConfirmationReason: confirmReason.trim(),
          }
        : {}),
    };
    const created = await run(async () => {
      try {
        return await apiRequest('/people', {
          method: 'POST',
          csrfToken,
          schema: personCreatedResponseSchema,
          body,
          idempotencyKey: operation.keyFor(body),
        });
      } catch (err) {
        const dup = (err as { duplicate?: DuplicateProblem | null }).duplicate;
        if (dup) setDuplicate(dup);
        throw err;
      }
    });
    if (!created) return;
    operation.reset();
    if (created.data.person === null) {
      // The new Person is age-protected and outside this caller's view: say so safely.
      setHiddenSuccess(created.data.id);
      setValues(EMPTY);
      setDuplicate(null);
      setError(null);
      return;
    }
    router.push(`/workforce/people/${created.data.id}?created=1`);
  }

  const fieldErrors = { ...fieldErrorsOf(error, FIELDS), ...local };

  if (hiddenSuccess) {
    return (
      <div className="space-y-6">
        <BackLink />
        <PageHeading title="Add person" />
        <Alert tone="success" title="The person was added">
          <p>
            Their record is protected for safeguarding (a minor or a person of unknown age), so it
            is not shown to you. Staff with safeguarding access can see and manage it.
          </p>
        </Alert>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setHiddenSuccess(null)}>Add another person</Button>
          <Link
            href="/workforce"
            className="inline-flex min-h-11 items-center rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted"
          >
            Back to the directory
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <BackLink />
      <PageHeading
        title="Add person"
        description="Create one record per real person. No account is created; an account can be linked later."
      />
      {error && !duplicate ? (
        <ApiErrorAlert error={error} title="The person was not added" />
      ) : null}
      {duplicate ? (
        <DuplicateStep
          duplicate={duplicate}
          reason={confirmReason}
          reasonError={fieldErrors.duplicateConfirmationReason ?? null}
          onReason={setConfirmReason}
          busy={busy}
          onConfirm={() => void submit(true)}
          onCancel={() => {
            setDuplicate(null);
            setConfirmReason('');
            setError(null);
          }}
        />
      ) : null}
      <Card>
        <CardHeader
          title="Identity"
          description="Legal names as on official records. Required fields are marked."
        />
        <CardBody>
          <form
            id={formId}
            noValidate
            className="space-y-5"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              void submit(false);
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Legal given name(s) (required)"
                name="legalGivenNames"
                value={values.legalGivenNames}
                maxLength={200}
                autoComplete="off"
                required
                error={fieldErrors.legalGivenNames ?? null}
                onChange={(e) => set('legalGivenNames', e.target.value)}
              />
              <Field
                label="Legal family name (optional)"
                name="legalFamilyName"
                hint="Leave empty for a single name."
                value={values.legalFamilyName}
                maxLength={200}
                autoComplete="off"
                error={fieldErrors.legalFamilyName ?? null}
                onChange={(e) => set('legalFamilyName', e.target.value)}
              />
              <Field
                label="Preferred name (optional)"
                name="preferredName"
                value={values.preferredName}
                maxLength={200}
                autoComplete="off"
                error={fieldErrors.preferredName ?? null}
                onChange={(e) => set('preferredName', e.target.value)}
              />
              <Field
                label="Employee ID (required)"
                name="employeeId"
                hint="5 to 10 digits, not all zeros, kept exactly as typed (leading zeros too). Permanent: also used with a private PIN at the attendance kiosk, and never reused. Only an Owner can correct it later."
                value={values.employeeId}
                inputMode="numeric"
                maxLength={10}
                autoComplete="off"
                required
                error={fieldErrors.employeeId ?? null}
                onChange={(e) => set('employeeId', e.target.value)}
              />
            </div>

            <fieldset
              className="space-y-2"
              aria-describedby={fieldErrors.ageCategory ? `${formId}-age-error` : undefined}
            >
              <legend className="text-sm font-medium text-ink">Age category (required)</legend>
              <p className="text-sm text-ink-muted">
                Choose explicitly; there is no default. Unknown receives the same safeguarding
                protection as a known minor. A date of birth is not needed.
              </p>
              <div className="grid gap-2 sm:grid-cols-3">
                {AGE_CATEGORIES.map((category) => (
                  <label
                    key={category}
                    className="flex cursor-pointer gap-3 rounded-control border border-line-strong p-3 text-sm has-[:checked]:border-brand-600 has-[:checked]:bg-brand-50"
                  >
                    <input
                      type="radio"
                      name="ageCategory"
                      value={category}
                      checked={values.ageCategory === category}
                      onChange={() => set('ageCategory', category)}
                      className="mt-0.5 size-4 accent-brand-600"
                    />
                    <span>
                      <span className="block font-medium text-ink">
                        {AGE_CATEGORY[category]?.label}
                      </span>
                      <span className="block text-ink-muted">
                        {AGE_CATEGORY[category]?.description}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
              {fieldErrors.ageCategory ? (
                <p id={`${formId}-age-error`} className="text-sm text-danger-700">
                  {fieldErrors.ageCategory}
                </p>
              ) : null}
            </fieldset>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                label="Work email (optional)"
                name="workEmail"
                type="email"
                value={values.workEmail}
                maxLength={320}
                autoComplete="off"
                error={fieldErrors.workEmail ?? null}
                onChange={(e) => set('workEmail', e.target.value)}
              />
              <Field
                label="Work phone (optional)"
                name="workPhone"
                type="tel"
                hint="International (+…) or North American format."
                value={values.workPhone}
                maxLength={32}
                autoComplete="off"
                error={fieldErrors.workPhone ?? null}
                onChange={(e) => set('workPhone', e.target.value)}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={busy && !duplicate} disabled={Boolean(duplicate)}>
                Add person
              </Button>
              <Link
                href="/workforce"
                className="inline-flex min-h-11 items-center rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted"
              >
                Cancel
              </Link>
            </div>
          </form>
        </CardBody>
      </Card>
    </div>
  );
}

function DuplicateStep({
  duplicate,
  reason,
  reasonError,
  onReason,
  busy,
  onConfirm,
  onCancel,
}: {
  duplicate: DuplicateProblem;
  reason: string;
  reasonError: string | null;
  onReason: (value: string) => void;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const candidates = duplicate.candidates as DuplicateCandidate[];
  const canConfirm = duplicate.duplicateConfirmationToken !== null;
  return (
    <Alert tone="warning" title="This may be someone who is already recorded">
      <div className="space-y-3">
        <p>
          A person matching some of these details already exists. Check before adding: one record
          per real person.
        </p>
        {candidates.length > 0 ? (
          <ul className="space-y-2" aria-label="Possible matches">
            {candidates.map((c) => (
              <li
                key={c.id}
                className="flex flex-col gap-1 rounded-control border border-line bg-surface p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{c.displayName}</span>
                    <PersonStatusBadge status={c.status} />
                  </div>
                  <p className="text-sm text-ink-muted">
                    {c.matchedRules.map((r) => DUPLICATE_RULE[r] ?? r).join(' · ')}
                  </p>
                </div>
                <Link
                  href={`/workforce/people/${c.id}`}
                  target="_blank"
                  rel="noopener"
                  className="inline-flex items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
                >
                  Open record
                  <ExternalLink aria-hidden className="size-3.5" />
                  <span className="sr-only">(opens in a new tab)</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : null}
        {duplicate.hiddenCandidates ? (
          <p className="flex gap-2">
            <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>
              A possible match exists that you cannot see. Ask someone with safeguarding access to
              add this person, or check the details you entered.
            </span>
          </p>
        ) : null}
        {canConfirm ? (
          <div className="space-y-3">
            <TextArea
              label="Why is this a different person? (required)"
              hint="Recorded with the new record and in the audit log."
              value={reason}
              maxLength={1000}
              error={reasonError}
              onChange={(e) => onReason(e.target.value)}
            />
            <div className="flex flex-wrap gap-2">
              <Button onClick={onConfirm} loading={busy}>
                Add as a different person
              </Button>
              <Button variant="secondary" onClick={onCancel} disabled={busy}>
                Change the details
              </Button>
            </div>
          </div>
        ) : (
          <Button variant="secondary" onClick={onCancel}>
            Change the details
          </Button>
        )}
      </div>
    </Alert>
  );
}

function BackLink() {
  return (
    <Link
      href="/workforce"
      className="inline-flex items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
    >
      <ArrowLeft aria-hidden className="size-4" />
      Workforce directory
    </Link>
  );
}
