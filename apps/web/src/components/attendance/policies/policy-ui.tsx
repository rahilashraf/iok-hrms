'use client';

import type { AttendanceBindingLevel, AttendanceMode, AttendancePolicyRules } from '@iok/contracts';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { useAssignmentNames } from '@/components/scheduling/use-assignment-names';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { useOrganizationReference } from '@/components/workforce/reference';
import { ErrorWithReload } from '@/components/workforce/ui';
import type { ApiError } from '@/lib/api-client';
import {
  BLOCKABLE_EXCEPTION_TYPES,
  describeRules,
  DOCUMENTED_DEFAULTS,
  EXCEPTION_TYPE_LABEL,
  LEVEL_LABEL,
  outcomeUnknown,
  POLICY_ERROR_TITLE,
  type RulesForm,
} from '@/lib/attendance-policies';

export const POLICY_REASON_MAX = 500;

/**
 * The API's explanation of a refused policy or recalculation request. A network failure or server
 * error is reported as an unknown outcome: nothing is sent again automatically, and sending the
 * same form again reuses its key, so the API replays a change it already made.
 */
export function PolicyError({
  error,
  onRefresh,
  refreshLabel = 'Reload',
  resendable = true,
}: {
  error: ApiError;
  onRefresh?: () => void;
  refreshLabel?: string;
  /** False for a change without an idempotency key (a versioned replacement): reload, not resend. */
  resendable?: boolean;
}) {
  if (outcomeUnknown(error) && !resendable) {
    return (
      <Alert tone="warning" title="We could not confirm whether this was saved">
        <p>
          The connection failed or the server did not answer. The change may or may not have been
          made. Nothing was sent again.
        </p>
        <p className="mt-1">
          Reload to see whether it was made before trying again: sending it again could be refused
          because the record already changed.
        </p>
        {onRefresh ? (
          <Button
            variant="secondary"
            className="mt-2"
            icon={<RefreshCw aria-hidden className="size-4" />}
            onClick={onRefresh}
          >
            {refreshLabel}
          </Button>
        ) : null}
      </Alert>
    );
  }
  if (outcomeUnknown(error)) {
    return (
      <Alert tone="warning" title="We could not confirm whether this was saved">
        <p>
          The connection failed or the server did not answer. The change may or may not have been
          made. Nothing was sent again.
        </p>
        <p className="mt-1">
          Send the same form again without changing it: if the change was already made, the existing
          result is returned instead of a second change.
        </p>
      </Alert>
    );
  }
  const title = POLICY_ERROR_TITLE[error.code];
  if (title && error.code !== 'FORBIDDEN') {
    return (
      <Alert
        tone="warning"
        title={title}
        footer={error.correlationId ? `Reference: ${error.correlationId}` : undefined}
      >
        <p>{error.detail}</p>
        {onRefresh ? (
          <Button
            variant="secondary"
            className="mt-2"
            icon={<RefreshCw aria-hidden className="size-4" />}
            onClick={onRefresh}
          >
            {refreshLabel}
          </Button>
        ) : null}
      </Alert>
    );
  }
  return <ErrorWithReload error={error} />;
}

/** A refused read: "missing" and "not permitted" look the same. */
export function PolicyReadError({ error, onRetry }: { error: ApiError; onRetry?: () => void }) {
  if (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN') {
    return (
      <Alert tone="info" title="This is not available">
        It does not exist, or it is not visible with your access. Attendance policies and
        recalculations are visible to organization-wide attendance readers only.
      </Alert>
    );
  }
  if (error.code === 'SERVICE_UNAVAILABLE' || error.status === 0 || error.status >= 500) {
    return (
      <Alert tone="warning" title="Attendance policies are temporarily unavailable">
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

/** The mandatory reason for a policy change (API: 1 to 500 characters, kept in the audit trail). */
export function PolicyReason({
  value,
  onChange,
  error,
  label = 'Reason for this change',
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  error?: string | null;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <TextArea
      label={label}
      hint={`Required, at most ${POLICY_REASON_MAX} characters. Recorded in the audit trail. Do not include unnecessary personal information.`}
      rows={3}
      maxLength={POLICY_REASON_MAX}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      error={error ?? undefined}
    />
  );
}

export function policyReasonProblem(reason: string): string | null {
  const t = reason.trim();
  if (t.length === 0) return 'Give a reason for this change.';
  if (t.length > POLICY_REASON_MAX) return `Use at most ${POLICY_REASON_MAX} characters.`;
  return null;
}

/** A read-only description of a revision's rules. */
export function RulesView({ mode, rules }: { mode: AttendanceMode; rules: AttendancePolicyRules }) {
  return (
    <dl className="grid gap-3 text-sm sm:grid-cols-2">
      {describeRules(mode, rules).map((line) => (
        <div key={line.term}>
          <dt className="text-ink-muted">{line.term}</dt>
          <dd className="mt-0.5 break-words text-ink">{line.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Check({
  label,
  checked,
  onChange,
  disabled,
  hint,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  hint?: string;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="inline-flex min-h-11 items-center gap-2 text-sm">
        <input
          id={id}
          type="checkbox"
          className="size-5"
          checked={checked}
          disabled={disabled}
          aria-describedby={hint ? `${id}-hint` : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
      </label>
      {hint ? (
        <p id={`${id}-hint`} className="text-xs text-ink-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-3 rounded-control border border-line p-3 sm:p-4">
      <legend className="px-1 text-sm font-semibold text-ink">{title}</legend>
      {children}
    </fieldset>
  );
}

const minutesProps = {
  inputMode: 'numeric' as const,
  autoComplete: 'off',
};

/**
 * The rules of one revision for `mode`. Every value is explicit: blank required values are refused
 * (by the API, and shown here first), and documented defaults appear only as hints to choose.
 * Values the API fixes (no rounding, early arrival recorded as unscheduled time, out-of-window,
 * unscheduled presence and unscheduled timed time flagged) are stated, not editable.
 * `sessionLocked`: a recalculation keeps the session rules of the current revision (C-1).
 */
export function RulesEditor({
  mode,
  form,
  onChange,
  problems,
  sessionLocked = false,
  disabled = false,
}: {
  mode: AttendanceMode;
  form: RulesForm;
  onChange: (next: RulesForm) => void;
  problems: Partial<Record<keyof RulesForm, string>>;
  sessionLocked?: boolean;
  disabled?: boolean;
}) {
  const set = <K extends keyof RulesForm>(key: K, value: RulesForm[K]) =>
    onChange({ ...form, [key]: value });
  const lockedSession = sessionLocked || disabled;
  const notEnforcedId = useId();
  return (
    <div className="space-y-4">
      <Section title="Recording">
        <Check
          label="Kiosk"
          checked={form.kiosk}
          disabled={disabled || mode === 'NONE'}
          hint={
            mode === 'NONE'
              ? 'A policy that does not track attendance has no kiosk capture.'
              : undefined
          }
          onChange={(v) =>
            onChange({ ...form, kiosk: v, kioskBreaks: v ? form.kioskBreaks : false })
          }
        />
        <Check
          label="Entered by authorized staff"
          checked={form.manual}
          disabled={disabled}
          onChange={(v) => set('manual', v)}
        />
        {problems.kiosk ? <p className="text-sm text-danger-700">{problems.kiosk}</p> : null}
      </Section>

      {mode === 'TIMED' ? (
        <>
          <Section title="Late starts and early departures">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label="Late-start grace (minutes)"
                hint="Blank for none. 0 to 240."
                value={form.graceLate}
                disabled={disabled}
                error={problems.graceLate}
                onChange={(e) => set('graceLate', e.target.value)}
                {...minutesProps}
              />
              <Field
                label="Early-departure grace (minutes)"
                hint="Blank for none. 0 to 240."
                value={form.graceEarly}
                disabled={disabled}
                error={problems.graceEarly}
                onChange={(e) => set('graceEarly', e.target.value)}
                {...minutesProps}
              />
            </div>
            <p className="text-sm text-ink-muted">
              Early arrival is recorded as unscheduled time and never moved to a duty. Unscheduled
              time is recorded and flagged, never discarded. Times are not rounded.
            </p>
          </Section>
          <Section title="Breaks">
            <Check
              label="Allow breaks at the kiosk"
              checked={form.kioskBreaks}
              disabled={disabled || !form.kiosk}
              hint={form.kiosk ? undefined : 'Available when kiosk recording is chosen.'}
              onChange={(v) => set('kioskBreaks', v)}
            />
            <Select
              label="Breaks are"
              value={form.breakClass}
              disabled={disabled}
              error={problems.breakClass}
              onChange={(e) => set('breakClass', e.target.value as RulesForm['breakClass'])}
              options={[
                { value: '', label: 'Choose…' },
                { value: 'UNPAID', label: 'Unpaid' },
                { value: 'PAID', label: 'Paid' },
              ]}
            />
          </Section>
          <Section title="Session rules">
            {sessionLocked ? (
              <p className="text-sm text-ink-muted">
                A recalculation keeps these session rules: recorded sessions keep the rules they
                started with.
              </p>
            ) : (
              <p className="text-sm text-ink-muted">
                Whole-session rules apply from the organization default policy in force when a
                session starts. Required breaks raise exceptions only; nothing is deducted.
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label="Maximum session (minutes)"
                hint={`60 to 1440. Documented default: ${DOCUMENTED_DEFAULTS.maxSessionMinutes}.`}
                value={form.maxSession}
                disabled={lockedSession}
                error={problems.maxSession}
                onChange={(e) => set('maxSession', e.target.value)}
                {...minutesProps}
              />
              <Field
                label="Long session after (minutes)"
                hint="Blank for none. Shorter than the maximum."
                value={form.longSession}
                disabled={lockedSession}
                error={problems.longSession}
                onChange={(e) => set('longSession', e.target.value)}
                {...minutesProps}
              />
            </div>
            <ul className="space-y-3" aria-label="Required breaks">
              {form.requiredBreaks.map((b, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own
                <li key={i} className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
                  <Field
                    label={`Break ${i + 1}: after (minutes)`}
                    value={b.afterMinutes}
                    disabled={lockedSession}
                    onChange={(e) =>
                      set(
                        'requiredBreaks',
                        form.requiredBreaks.map((x, j) =>
                          j === i ? { ...x, afterMinutes: e.target.value } : x,
                        ),
                      )
                    }
                    {...minutesProps}
                  />
                  <Field
                    label={`Break ${i + 1}: unpaid minutes`}
                    value={b.minUnpaidMinutes}
                    disabled={lockedSession}
                    onChange={(e) =>
                      set(
                        'requiredBreaks',
                        form.requiredBreaks.map((x, j) =>
                          j === i ? { ...x, minUnpaidMinutes: e.target.value } : x,
                        ),
                      )
                    }
                    {...minutesProps}
                  />
                  {lockedSession ? null : (
                    <Button
                      variant="ghost"
                      aria-label={`Remove required break ${i + 1}`}
                      icon={<Trash2 aria-hidden className="size-4" />}
                      onClick={() =>
                        set(
                          'requiredBreaks',
                          form.requiredBreaks.filter((_, j) => j !== i),
                        )
                      }
                    >
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {problems.requiredBreaks ? (
              <p className="text-sm text-danger-700">{problems.requiredBreaks}</p>
            ) : null}
            {lockedSession || form.requiredBreaks.length >= 5 ? null : (
              <Button
                variant="secondary"
                icon={<Plus aria-hidden className="size-4" />}
                onClick={() =>
                  set('requiredBreaks', [
                    ...form.requiredBreaks,
                    { afterMinutes: '', minUnpaidMinutes: '' },
                  ])
                }
              >
                Add a required break
              </Button>
            )}
          </Section>
        </>
      ) : null}

      {mode === 'PRESENCE' ? (
        <Section title="Presence confirmation">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Window before the start (minutes)"
              hint={`0 to 720. Documented default: ${DOCUMENTED_DEFAULTS.presenceWindowBeforeMinutes}.`}
              value={form.windowBefore}
              disabled={disabled}
              error={problems.windowBefore}
              onChange={(e) => set('windowBefore', e.target.value)}
              {...minutesProps}
            />
            <Field
              label="Window after the start (minutes)"
              hint={`0 to 720. Documented default: ${DOCUMENTED_DEFAULTS.presenceWindowAfterMinutes}.`}
              value={form.windowAfter}
              disabled={disabled}
              error={problems.windowAfter}
              onChange={(e) => set('windowAfter', e.target.value)}
              {...minutesProps}
            />
          </div>
          <Check
            label="Raise an exception when presence is not confirmed"
            checked={form.notConfirmedException}
            disabled={disabled}
            onChange={(v) => set('notConfirmedException', v)}
          />
          <p className="text-sm text-ink-muted">
            Confirmations outside the window, and without a scheduled occurrence, are recorded and
            flagged.
          </p>
        </Section>
      ) : null}

      <Section title="Approval and corrections (recorded, not enforced)">
        {/*
          These three settings are stored with each revision, but no API code or database
          function reads them: approval, the exceptions that block it (a fixed system list) and
          employee correction requests do not depend on them. They are read-only so an edit
          cannot suggest a change in behaviour, and a new revision keeps the stored values.
          Enforcing them needs a separate Owner decision.
        */}
        <Alert tone="info" title="Recorded, not enforced">
          These settings are saved with the policy, but nothing in IOK HRMS uses them yet. Whether a
          day can be approved, which exceptions block approval and whether employees can request
          corrections do not depend on them. They cannot be edited until they are enforced; a new
          revision keeps the stored values unchanged.
        </Alert>
        <Check
          label="Approval required"
          checked={form.approvalRequired}
          disabled
          hint="Recorded, not enforced."
          onChange={() => undefined}
        />
        <fieldset aria-describedby={`${notEnforcedId}-blocking`}>
          <legend className="text-sm font-medium text-ink">Exceptions that block approval</legend>
          <p id={`${notEnforcedId}-blocking`} className="text-sm text-ink-muted">
            Recorded, not enforced. The system decides which exceptions block approval.
          </p>
          <div className="mt-1 grid gap-x-4 sm:grid-cols-2">
            {BLOCKABLE_EXCEPTION_TYPES.map((t) => (
              <Check
                key={t}
                label={EXCEPTION_TYPE_LABEL[t]}
                checked={form.blocking.includes(t)}
                disabled
                onChange={() => undefined}
              />
            ))}
          </div>
          {problems.blocking ? (
            <p className="text-sm text-danger-700">{problems.blocking}</p>
          ) : null}
        </fieldset>
        <Check
          label="Employees may request corrections"
          checked={form.employeeRequests}
          disabled
          hint="Recorded, not enforced."
          onChange={() => undefined}
        />
      </Section>
    </div>
  );
}

/**
 * Display names for binding targets. Programs and positions come from the organization reference
 * (organization.read); assignments from `GET /assignments/:id`, which the API filters for the
 * caller's scope and age protection, so nothing hidden is ever named. Without access the target
 * is described by its level only.
 */
export function useTargetNames(
  targets: readonly { level: AttendanceBindingLevel; targetId: string }[],
): (level: AttendanceBindingLevel, targetId: string) => string {
  const reference = useOrganizationReference();
  const assignmentName = useAssignmentNames(
    targets.filter((t) => t.level === 'ASSIGNMENT').map((t) => t.targetId),
    null,
  );
  return (level, targetId) => {
    if (level === 'ORGANIZATION') return 'The organization';
    if (level === 'PROGRAM') {
      return (
        reference.data?.programs?.find((p) => p.id === targetId)?.name ??
        'A program (name not available)'
      );
    }
    if (level === 'POSITION') {
      return (
        reference.data?.positions?.find((p) => p.id === targetId)?.name ??
        'A position (name not available)'
      );
    }
    const n = assignmentName(targetId);
    if (n) return `${n.personName} · ${n.positionTitle} · ${n.programName}`;
    return n === undefined ? 'Loading…' : 'An assignment (name not available with your access)';
  };
}

export { LEVEL_LABEL };
