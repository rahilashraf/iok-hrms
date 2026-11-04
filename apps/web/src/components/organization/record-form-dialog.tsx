'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { TextArea } from '@/components/ui/textarea';
import { type ApiError, authRedirectFor } from '@/lib/api-client';
import { toApiError } from '@/lib/use-api';

export interface FieldSpec {
  readonly name: string;
  readonly label: string;
  readonly kind?: 'text' | 'textarea' | 'date';
  readonly required?: boolean;
  readonly minLength?: number;
  readonly maxLength: number;
  readonly hint?: string;
  /** Extra format rule (e.g. codes). */
  readonly pattern?: { readonly regex: RegExp; readonly message: string };
}

export type FormValues = Record<string, string>;

/** Client-side checks mirroring the API contract; the API validates again. */
export function validateFields(
  fields: readonly FieldSpec[],
  values: FormValues,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = (values[field.name] ?? '').trim();
    if (!value) {
      if (field.required) errors[field.name] = `Enter ${field.label.toLowerCase()}.`;
      continue;
    }
    if (field.minLength && value.length < field.minLength) {
      errors[field.name] = `Use at least ${field.minLength} characters.`;
    } else if (value.length > field.maxLength) {
      errors[field.name] = `Use ${field.maxLength} characters or fewer.`;
    } else if (field.pattern && !field.pattern.regex.test(value)) {
      errors[field.name] = field.pattern.message;
    }
  }
  return errors;
}

/**
 * Create or edit form in a dialog, shared by programs, positions, work locations and the
 * ordinary organization details. Nothing is reported as saved until the API confirms it.
 * On any error the dialog stays open with the values as typed. Field errors from the API
 * are shown on their fields. On `409` in edit mode, `isStale()` decides whether the record
 * changed underneath (a reload notice) or the API refused for another reason (its message).
 */
export function RecordFormDialog({
  open,
  onClose,
  title,
  description,
  fields,
  initial,
  submitLabel,
  validate,
  onSubmit,
  isStale,
  onReload,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  fields: readonly FieldSpec[];
  initial: FormValues;
  submitLabel: string;
  /** Cross-field checks (e.g. date order), after the per-field checks. */
  validate?: (values: FormValues) => Record<string, string>;
  onSubmit: (values: FormValues) => Promise<void>;
  /** Edit mode: whether the record's version moved on (someone else saved first). */
  isStale?: () => Promise<boolean>;
  onReload?: () => void;
}) {
  const router = useRouter();
  const formId = useId();
  const [values, setValues] = useState<FormValues>(initial);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);

  function close() {
    if (busy) return;
    setValues(initial);
    setFieldErrors({});
    setError(null);
    setStale(false);
    onClose();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const errors = { ...validateFields(fields, values), ...(validate?.(values) ?? {}) };
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setError(null);
    setStale(false);
    setBusy(true);
    try {
      await onSubmit(values);
      setValues(initial);
    } catch (err) {
      const apiError = toApiError(err);
      const to = authRedirectFor(apiError);
      if (to) {
        router.replace(to);
        return;
      }
      if (apiError.status === 409 && isStale && (await isStale().catch(() => false))) {
        setStale(true);
      } else {
        setError(apiError);
        const fromApi = Object.fromEntries(
          apiError.fieldErrors
            .filter((e) => fields.some((f) => f.name === e.path))
            .map((e) => [e.path, e.message]),
        );
        if (Object.keys(fromApi).length > 0) setFieldErrors(fromApi);
      }
    } finally {
      setBusy(false);
    }
  }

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
          <Button type="submit" form={formId} loading={busy}>
            {submitLabel}
          </Button>
        </>
      }
    >
      {stale ? (
        <Alert tone="warning" title="Someone else changed this record">
          <p>Your changes were not saved. Load the latest details, then make your change again.</p>
          {onReload ? (
            <Button variant="secondary" className="mt-2" onClick={onReload}>
              Load latest details
            </Button>
          ) : null}
        </Alert>
      ) : error ? (
        <ApiErrorAlert error={error} />
      ) : null}
      <form id={formId} noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        {fields.map((field) => {
          const common = {
            label: field.required ? field.label : `${field.label} (optional)`,
            hint: field.hint,
            value: values[field.name] ?? '',
            maxLength: field.maxLength,
            required: field.required,
            error: fieldErrors[field.name] ?? null,
            name: field.name,
          };
          return field.kind === 'textarea' ? (
            <TextArea
              key={field.name}
              {...common}
              onChange={(e) => setValues((v) => ({ ...v, [field.name]: e.target.value }))}
            />
          ) : (
            <Field
              key={field.name}
              {...common}
              type={field.kind === 'date' ? 'date' : 'text'}
              autoComplete="off"
              onChange={(e) => setValues((v) => ({ ...v, [field.name]: e.target.value }))}
            />
          );
        })}
      </form>
    </Dialog>
  );
}

/** A trimmed value, or `undefined` when empty (create bodies omit empty optional fields). */
export function optional(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  return trimmed ? trimmed : undefined;
}

/** A trimmed value, or `null` when empty (update bodies clear emptied optional fields). */
export function nullable(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed ? trimmed : null;
}

/** Fields of `next` that differ from `current` (an update sends only what changed). */
export function changedFields<T extends Record<string, string | null>>(
  current: T,
  next: T,
): Partial<T> {
  return Object.fromEntries(
    Object.entries(next).filter(([key, value]) => current[key] !== value),
  ) as Partial<T>;
}
