'use client';

import {
  ATTENDANCE_MODES,
  ATTENDANCE_ROUTES,
  type AttendanceMode,
  type AttendancePolicy,
  attendancePolicySchema,
} from '@iok/contracts';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { DateNote, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import {
  buildRules,
  EMPTY_RULES_FORM,
  earliestProspective,
  latestRevision,
  MODE_LABEL,
  outcomeUnknown,
  prospectiveProblem,
  type RulesForm,
  rulesFormFrom,
  rulesFormProblems,
} from '@/lib/attendance-policies';
import { formatCalendarDate, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { PolicyError, PolicyReason, policyReasonProblem, RulesEditor } from './policy-ui';

const NAME_MAX = 120;

/**
 * Create a policy, or a new prospective revision of one (API-CONTRACTS §10). Every rule value is
 * explicit; the effective date must be after today (changes for today or earlier go through a
 * recalculation) and, for a revision, after the latest revision starts. The API re-checks all of
 * it, with organization-wide `attendance.policies.manage` and MFA. The request carries an
 * `Idempotency-Key` that is kept while the outcome is unknown, so sending the same form again
 * replays instead of creating a second policy or revision; nothing is re-sent automatically.
 */
export function PolicyForm({
  policy,
  onReload,
}: {
  policy?: AttendancePolicy;
  /** Load the latest policy after a refusal that says it changed. */
  onReload?: () => void;
}) {
  const { csrfToken } = useSession();
  const router = useRouter();
  const today = todayInToronto();
  const latest = policy ? latestRevision(policy.revisions) : undefined;
  const operation = useIdempotentOperation();
  const action = useAction();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<AttendanceMode | ''>(latest?.mode ?? '');
  const [form, setForm] = useState<RulesForm>(
    latest?.rules ? rulesFormFrom(latest.rules) : EMPTY_RULES_FORM,
  );
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<{
    name?: string | null;
    mode?: string | null;
    date?: string | null;
    reason?: string | null;
    rules: Partial<Record<keyof RulesForm, string>>;
  }>({ rules: {} });
  const earliest = earliestProspective(today, latest?.effectiveFrom);
  // While an attempt's outcome is unknown the form is kept exactly as sent (same key on resend).
  const locked = action.busy || outcomeUnknown(action.error);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const rules = mode ? buildRules(mode, form) : null;
    const next = {
      name: policy ? null : name.trim() === '' ? 'Enter a name.' : null,
      mode: mode ? null : 'Choose a mode.',
      date: prospectiveProblem(effectiveFrom, today, latest?.effectiveFrom),
      reason: policyReasonProblem(reason),
      rules: mode ? rulesFormProblems(mode, rules) : {},
    };
    setProblems(next);
    if (
      next.name ||
      next.mode ||
      next.date ||
      next.reason ||
      Object.keys(next.rules).length > 0 ||
      !mode
    ) {
      return;
    }
    const revision = { mode, rules, effectiveFrom };
    const body = policy
      ? { version: policy.version, ...revision, reason: reason.trim() }
      : { name: name.trim(), reason: reason.trim(), revision };
    const path = policy ? ATTENDANCE_ROUTES.policyRevisions(policy.id) : ATTENDANCE_ROUTES.policies;
    const res = await action.run(() =>
      apiRequest(path, {
        method: 'POST',
        csrfToken,
        body,
        idempotencyKey: operation.keyFor({ path, body }),
        schema: attendancePolicySchema,
      }),
    );
    if (!res) return;
    operation.reset();
    router.push(`/attendance/policies/${res.data.id}?saved=${policy ? 'revision' : 'policy'}`);
  };

  const title = policy ? `New revision: ${policy.name}` : 'New attendance policy';
  return (
    <div className="space-y-5">
      <PageHeading
        title={title}
        description={
          policy
            ? 'A new revision takes effect on a future date. The current revision stays in force until the day before.'
            : 'A new policy applies only where it is bound. Bind it after saving.'
        }
      />
      {latest ? (
        <Alert tone="info" title="Starting from the latest revision">
          Revision {latest.revision}, from {formatCalendarDate(latest.effectiveFrom)}. Change what
          you need; every value is saved as shown. For today or earlier, use{' '}
          <Link
            href={`/attendance/policies/${policy?.id}/recalculate`}
            className="font-medium underline"
          >
            a recalculation
          </Link>{' '}
          instead.
        </Alert>
      ) : null}
      {action.error ? (
        <PolicyError
          error={action.error}
          refreshLabel="Load the latest policy"
          onRefresh={
            onReload
              ? () => {
                  action.reset();
                  operation.reset();
                  onReload();
                }
              : undefined
          }
        />
      ) : null}
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-5">
        <Card>
          <CardHeader title="Policy" />
          <CardBody className="space-y-4">
            {policy ? null : (
              <Field
                label="Name"
                hint={`Unique. At most ${NAME_MAX} characters.`}
                maxLength={NAME_MAX}
                value={name}
                disabled={locked}
                error={problems.name}
                onChange={(e) => setName(e.target.value)}
              />
            )}
            <Select
              label="Attendance mode"
              value={mode}
              disabled={locked}
              error={problems.mode}
              onChange={(e) => {
                const m = e.target.value as AttendanceMode | '';
                setMode(m);
                if (m === 'NONE') setForm({ ...form, kiosk: false, kioskBreaks: false });
                setProblems({ ...problems, rules: {} });
              }}
              options={[
                { value: '', label: 'Choose…' },
                ...ATTENDANCE_MODES.map((m) => ({
                  value: m,
                  label: `${MODE_LABEL[m].label}: ${MODE_LABEL[m].detail}`,
                })),
              ]}
            />
            <div>
              <Field
                label="Takes effect on"
                type="date"
                min={earliest}
                value={effectiveFrom}
                disabled={locked}
                hint={`${formatCalendarDate(earliest)} or later.`}
                error={problems.date}
                onChange={(e) => setEffectiveFrom(e.target.value)}
              />
              <DateNote />
            </div>
          </CardBody>
        </Card>
        {mode ? (
          <Card>
            <CardHeader title="Rules" />
            <CardBody>
              <RulesEditor
                mode={mode}
                form={form}
                onChange={setForm}
                problems={problems.rules}
                disabled={locked}
              />
            </CardBody>
          </Card>
        ) : null}
        <Card>
          <CardBody className="space-y-4">
            <PolicyReason
              value={reason}
              disabled={locked}
              onChange={setReason}
              error={problems.reason}
            />
            {Object.keys(problems.rules).length > 0 ? (
              <p className="text-sm text-danger-700" role="alert">
                Some rules need attention. Check the highlighted fields.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={action.busy}>
                {outcomeUnknown(action.error)
                  ? 'Send the same form again'
                  : policy
                    ? 'Save revision'
                    : 'Create policy'}
              </Button>
              <Link
                href={policy ? `/attendance/policies/${policy.id}` : '/attendance/policies'}
                className="inline-flex min-h-11 items-center rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
              >
                Cancel
              </Link>
            </div>
          </CardBody>
        </Card>
      </form>
    </div>
  );
}
