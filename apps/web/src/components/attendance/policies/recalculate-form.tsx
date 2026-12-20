'use client';

import {
  ATTENDANCE_RECALCULATION_MAX_DAYS_BACK,
  ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS,
  ATTENDANCE_RECALCULATION_ROUTES,
  type AttendancePolicy,
  type AttendanceRecalculationPreview,
  attendanceRecalculationPreviewSchema,
  attendanceRecalculationSchema,
} from '@iok/contracts';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { DateNote, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import {
  buildRules,
  countLines,
  formatCountdown,
  latestRevision,
  MODE_LABEL,
  needsNewPreview,
  outcomeUnknown,
  previewSecondsLeft,
  recalculationDateProblem,
  recalculationWindow,
  type RulesForm,
  rulesFormFrom,
  rulesFormProblems,
} from '@/lib/attendance-policies';
import { formatCalendarDate, formatTime, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { PolicyError, PolicyReason, policyReasonProblem, RulesEditor } from './policy-ui';

/** The browser clock, for the preview countdown only (the API decides expiry). */
function currentTime(): number {
  return Date.now();
}

/** A preview and the exact proposal it was made for. */
interface Reviewed {
  readonly proposal: Record<string, unknown>;
  readonly preview: AttendanceRecalculationPreview;
}

/**
 * Historical recalculation (ATTENDANCE-POLICY-ENGINE §6; API-CONTRACTS §10; OPEN-DECISIONS §0z D-1,
 * §0ab). Creates the **next** revision of the policy, effective today or up to 62 days back, and
 * asks the API to re-derive the Person-days it affects (at most 500). The attendance mode and the
 * session rules cannot change; recorded evidence is never changed; bindings stay prospective.
 *
 * Preview first: a dry run that returns counts only (estimates; the re-derivation decides) and a
 * token valid for 15 minutes. The commit sends the exact proposal that was previewed, the token and
 * the counts shown, with an `Idempotency-Key`, after an explicit confirmation. Any edit after the
 * preview discards it. A stale or expired preview needs a new one. An unknown outcome (network
 * failure or server error) keeps the form, the token and the key: sending again replays the
 * result if the commit was made, and nothing is ever re-sent automatically.
 */
export function RecalculateForm({
  policy,
  onReload,
}: {
  policy: AttendancePolicy;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const router = useRouter();
  const confirmId = useId();
  const today = todayInToronto();
  const latest = latestRevision(policy.revisions);
  const dateWindow = latest ? recalculationWindow(today, latest.effectiveFrom) : null;
  const previewAction = useAction();
  const commitAction = useAction();
  const operation = useIdempotentOperation();
  const [form, setForm] = useState<RulesForm | null>(
    latest?.rules ? rulesFormFrom(latest.rules) : null,
  );
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<{
    date?: string | null;
    reason?: string | null;
    rules: Partial<Record<keyof RulesForm, string>>;
  }>({ rules: {} });
  const [reviewed, setReviewed] = useState<Reviewed | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [confirmProblem, setConfirmProblem] = useState<string | null>(null);
  const [now, setNow] = useState(currentTime);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!reviewed) return;
    const t = setInterval(() => setNow(currentTime()), 1000);
    return () => clearInterval(t);
  }, [reviewed]);

  if (!latest || !latest.rules || !form) {
    return (
      <Alert tone="warning" title="This policy cannot be recalculated">
        Its latest revision has no valid rules. Create a new revision instead.
      </Alert>
    );
  }
  if (policy.status !== 'ACTIVE') {
    return (
      <Alert tone="info" title="Archived">
        An archived policy cannot be recalculated.
      </Alert>
    );
  }

  const unknown = outcomeUnknown(commitAction.error);
  const locked = previewAction.busy || commitAction.busy || unknown;
  const secondsLeft = reviewed ? previewSecondsLeft(reviewed.preview, now) : 0;
  const expired = reviewed !== null && secondsLeft === 0;

  const proposal = () => {
    const built = buildRules(latest.mode, form) as Record<string, unknown>;
    // C-1: the session rules are those of the current revision, unchanged.
    const rules =
      latest.rules?.session !== undefined ? { ...built, session: latest.rules.session } : built;
    return {
      policyId: policy.id,
      version: policy.version,
      mode: latest.mode,
      rules,
      effectiveFrom,
      reason: reason.trim(),
    };
  };

  /** Any edit after a preview discards it: the commit must send exactly what was previewed. */
  const edit = (apply: () => void) => {
    apply();
    if (reviewed) {
      setReviewed(null);
      setConfirmed(false);
      setNotice('The preview was discarded because the proposal changed. Preview again.');
    }
  };

  const preview = async (e: FormEvent) => {
    e.preventDefault();
    const body = proposal();
    const next = {
      date: recalculationDateProblem(effectiveFrom, dateWindow),
      reason: policyReasonProblem(reason),
      rules: rulesFormProblems(latest.mode, body.rules),
    };
    setProblems(next);
    if (next.date || next.reason || Object.keys(next.rules).length > 0) return;
    setNotice(null);
    commitAction.reset();
    const res = await previewAction.run(() =>
      apiRequest(ATTENDANCE_RECALCULATION_ROUTES.preview, {
        method: 'POST',
        csrfToken,
        body,
        schema: attendanceRecalculationPreviewSchema,
      }),
    );
    if (!res) return;
    operation.reset();
    setConfirmed(false);
    setConfirmProblem(null);
    setNow(currentTime());
    setReviewed({ proposal: body, preview: res.data });
  };

  const commit = async () => {
    if (!reviewed) return;
    if (!confirmed) {
      setConfirmProblem('Confirm that you reviewed the estimates to continue.');
      return;
    }
    setConfirmProblem(null);
    // A resend after an unknown outcome is allowed even past the expiry: the API replays a commit
    // it already made, or refuses an expired token without changing anything.
    if (expired && !unknown) {
      setReviewed(null);
      setConfirmed(false);
      setNotice('The preview has expired. Nothing was changed; preview the recalculation again.');
      return;
    }
    const body = {
      ...reviewed.proposal,
      previewToken: reviewed.preview.previewToken,
      counts: reviewed.preview.counts,
    };
    const res = await commitAction.run(() =>
      apiRequest(ATTENDANCE_RECALCULATION_ROUTES.commit, {
        method: 'POST',
        csrfToken,
        body,
        idempotencyKey: operation.keyFor(body),
        schema: attendanceRecalculationSchema,
      }),
    );
    if (!res) return;
    operation.reset();
    router.push(
      `/attendance/recalculations/${res.data.id}?committed=${res.replayed ? 'replayed' : 'new'}`,
    );
  };

  const discardAfterRefusal = () => {
    commitAction.reset();
    operation.reset();
    setReviewed(null);
    setConfirmed(false);
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title={`Recalculate: ${policy.name}`}
        description="Change this policy for past days. A new revision takes effect on the date you choose, and the attendance it affects is recalculated from the recorded evidence. Recorded evidence is never changed."
      />
      <Alert tone="info" title="Limits">
        <ul className="list-disc space-y-1 pl-5">
          <li>
            The effective date is today at the latest and at most{' '}
            {ATTENDANCE_RECALCULATION_MAX_DAYS_BACK} days back
            {dateWindow
              ? ` (${formatCalendarDate(dateWindow.earliest)} to ${formatCalendarDate(dateWindow.latest)})`
              : ''}
            , after the latest revision starts ({formatCalendarDate(latest.effectiveFrom)}).
          </li>
          <li>
            At most {ATTENDANCE_RECALCULATION_MAX_PERSON_DAYS} Person-days can be recalculated at
            once. Choose a later date if the preview is refused.
          </li>
          <li>
            Only the next revision can be recalculated. The attendance mode (
            {MODE_LABEL[latest.mode].label}) and the session rules stay as they are.
          </li>
          <li>Bindings are not changed: they stay prospective.</li>
        </ul>
      </Alert>
      {dateWindow === null ? (
        <Alert tone="warning" title="No date is available">
          The latest revision starts today or later, so there is no past date to recalculate. Change
          the policy with a new revision instead.
        </Alert>
      ) : null}
      {notice ? (
        <Alert tone="warning" title="Preview again">
          {notice}
        </Alert>
      ) : null}
      {previewAction.error ? (
        <PolicyError
          error={previewAction.error}
          refreshLabel="Load the latest policy"
          onRefresh={
            previewAction.error.code === 'CONFLICT'
              ? () => {
                  previewAction.reset();
                  onReload();
                }
              : undefined
          }
        />
      ) : null}

      <form onSubmit={(e) => void preview(e)} noValidate className="space-y-5">
        <Card>
          <CardHeader
            title="Proposed revision"
            description={`Revision ${latest.revision + 1}, replacing revision ${latest.revision} from its date.`}
          />
          <CardBody className="space-y-4">
            <p className="text-sm">
              <span className="text-ink-muted">Attendance mode: </span>
              {MODE_LABEL[latest.mode].label} (cannot change in a recalculation)
            </p>
            <div>
              <Field
                label="Takes effect on"
                type="date"
                min={dateWindow?.earliest}
                max={dateWindow?.latest}
                value={effectiveFrom}
                disabled={locked || dateWindow === null}
                error={problems.date}
                onChange={(e) => edit(() => setEffectiveFrom(e.target.value))}
              />
              <DateNote />
            </div>
            <RulesEditor
              mode={latest.mode}
              form={form}
              onChange={(f) => edit(() => setForm(f))}
              problems={problems.rules}
              sessionLocked
              disabled={locked}
            />
            <PolicyReason
              value={reason}
              onChange={(v) => edit(() => setReason(v))}
              error={problems.reason}
              disabled={locked}
            />
            <Button
              type="submit"
              variant={reviewed ? 'secondary' : 'primary'}
              loading={previewAction.busy}
              disabled={locked || dateWindow === null}
            >
              {reviewed ? 'Preview again' : 'Preview'}
            </Button>
          </CardBody>
        </Card>
      </form>

      {reviewed ? (
        <Card>
          <CardHeader
            title="Preview: estimates"
            description="These are estimates from a dry run. Each day’s recalculation decides the actual result; for example, decisions reopened by a newly raised blocking exception are not counted."
          />
          <CardBody className="space-y-4">
            <dl className="grid gap-3 text-sm sm:grid-cols-2" aria-label="Estimated effects">
              {countLines(reviewed.preview.counts).map((line) => (
                <div key={line.term}>
                  <dt className="text-ink-muted">{line.term}</dt>
                  <dd className="mt-0.5 text-lg font-semibold">{line.value}</dd>
                </div>
              ))}
            </dl>
            <p className="text-sm text-ink-muted">
              Effective from {formatCalendarDate(reviewed.preview.effectiveFrom)}. Previewed on{' '}
              {formatCalendarDate(reviewed.preview.today)}; the commit must happen on the same
              organization date.
            </p>
            {reviewed.preview.counts.approvalsInvalidated.approved +
              reviewed.preview.counts.approvalsInvalidated.rejected >
            0 ? (
              <Alert tone="warning" title="Decisions will need to be made again">
                Recalculated days whose results change return to awaiting decision. Until each day
                is recalculated it is shown as recalculating and is not settled.
              </Alert>
            ) : null}
            <p className="text-sm" aria-live="polite">
              {expired ? (
                <strong>The preview has expired. Preview again before committing.</strong>
              ) : (
                <>
                  The preview is valid until {formatTime(reviewed.preview.expiresAt)} (
                  <span aria-hidden>{formatCountdown(secondsLeft)}</span>
                  <span className="sr-only">
                    {secondsLeft >= 60
                      ? `about ${Math.ceil(secondsLeft / 60)} minutes`
                      : 'less than a minute'}
                  </span>{' '}
                  left).
                </>
              )}
            </p>
            {commitAction.error ? (
              needsNewPreview(commitAction.error) ? (
                <PolicyError
                  error={commitAction.error}
                  refreshLabel="Discard this preview"
                  onRefresh={() => {
                    discardAfterRefusal();
                    if (commitAction.error?.code === 'CONFLICT') onReload();
                  }}
                />
              ) : (
                <PolicyError error={commitAction.error} />
              )
            ) : null}
            <div>
              <label htmlFor={confirmId} className="inline-flex min-h-11 items-start gap-2 text-sm">
                <input
                  id={confirmId}
                  type="checkbox"
                  className="mt-0.5 size-5 shrink-0"
                  checked={confirmed}
                  disabled={commitAction.busy || unknown}
                  aria-invalid={confirmProblem ? true : undefined}
                  aria-describedby={confirmProblem ? `${confirmId}-error` : undefined}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                I reviewed these estimates. I understand that recalculated days may return to
                awaiting decision, and that nothing here is ready for payroll.
              </label>
              {confirmProblem ? (
                <p id={`${confirmId}-error`} className="text-sm text-danger-700" role="alert">
                  {confirmProblem}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="danger"
                loading={commitAction.busy}
                disabled={(expired && !unknown) || needsNewPreview(commitAction.error)}
                onClick={() => void commit()}
              >
                {unknown ? 'Send the same commit again' : 'Commit the recalculation'}
              </Button>
              <Link
                href={`/attendance/policies/${policy.id}`}
                className="inline-flex min-h-11 items-center rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
              >
                Cancel
              </Link>
            </div>
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
}
