'use client';

import {
  ATTENDANCE_ROUTES,
  assignmentListResponseSchema,
  attendancePolicyResolutionSchema,
  attendancePolicySchema,
} from '@iok/contracts';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { useProgramOptions } from '@/components/scheduling/schedule-ui';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { DateNote, ErrorWithReload } from '@/components/workforce/ui';
import type { ApiError } from '@/lib/api-client';
import { isCalendarDateParam } from '@/lib/attendance';
import { LEVEL_LABEL, MODE_LABEL } from '@/lib/attendance-policies';
import { formatCalendarDate, todayInToronto } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { RulesView, useTargetNames } from './policy-ui';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RESOLUTION_PROBLEM: Record<string, { title: string; text: string }> = {
  POLICY_UNRESOLVED: {
    title: 'No policy applies',
    text: 'No binding in force on this date resolves to a usable policy revision. Attendance for this assignment on this date cannot be calculated until one does.',
  },
  POLICY_CONTEXT_UNRELIABLE: {
    title: 'The assignment’s history is not reliable for this date',
    text: 'The assignment’s program or position on this date is not recorded reliably, so its policy cannot be decided.',
  },
  POLICY_RESOLUTION_CONFLICT: {
    title: 'Conflicting bindings',
    text: 'More than one binding of the same level is in force on this date. An administrator must resolve the conflict.',
  },
};

function ResolutionError({ error }: { error: ApiError }) {
  if (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN') {
    return (
      <Alert tone="info" title="Not available">
        This assignment does not exist on this date, or it is not visible with your access.
      </Alert>
    );
  }
  const problem = RESOLUTION_PROBLEM[error.code];
  if (problem) {
    return (
      <Alert tone="warning" title={problem.title}>
        <p>{problem.text}</p>
        <p className="mt-1">{error.detail}</p>
      </Alert>
    );
  }
  return <ErrorWithReload error={error} />;
}

/**
 * "Effective policy" (FRONTEND-AND-UX §2.7): pick an assignment and a date, and see which binding
 * decides its policy (`GET /attendance/policy-resolution`). The API authorizes the assignment on
 * that date with the caller's current grants (historical program scope, age protection); a hidden
 * assignment looks exactly like a missing one. The policy's content is shown only to
 * organization-wide readers, who may read policies.
 */
export function EffectivePolicy() {
  const { perms } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const today = todayInToronto();
  const canReadPolicies =
    perms.hasOrg('attendance.read') || perms.hasOrg('attendance.policies.manage');
  const { programs, loading: programsLoading } = useProgramOptions();
  const assignmentParam = params.get('assignmentId');
  const dateParam = params.get('date');
  const applied =
    assignmentParam && UUID.test(assignmentParam) && dateParam && isCalendarDateParam(dateParam)
      ? { assignmentId: assignmentParam.toLowerCase(), date: dateParam }
      : null;

  const [program, setProgram] = useState('');
  const [assignment, setAssignment] = useState(applied?.assignmentId ?? '');
  const [date, setDate] = useState(applied?.date ?? today);
  const [problems, setProblems] = useState<{ assignment?: string; date?: string }>({});

  const canList = perms.has('workforce.read');
  const list = useApiQuery(
    canList && program
      ? `/assignments${queryString({ programId: program, phase: 'current', sort: 'person', pageSize: 100 })}`
      : null,
    assignmentListResponseSchema,
  );
  const ended = useApiQuery(
    canList && program
      ? `/assignments${queryString({ programId: program, phase: 'ended', sort: 'person', pageSize: 100 })}`
      : null,
    assignmentListResponseSchema,
  );
  const options = [...(list.data?.items ?? []), ...(ended.data?.items ?? [])];

  const resolution = useApiQuery(
    applied ? `${ATTENDANCE_ROUTES.policyResolution}${queryString(applied)}` : null,
    attendancePolicyResolutionSchema,
  );
  const r = resolution.loading ? null : resolution.data;
  const policy = useApiQuery(
    r && canReadPolicies ? ATTENDANCE_ROUTES.policy(r.policyId) : null,
    attendancePolicySchema,
  );
  const revision = policy.data?.revisions.find((v) => v.id === r?.revisionId);
  const targetName = useTargetNames(r ? [{ level: r.level, targetId: r.targetId }] : []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const p = {
      assignment: UUID.test(assignment) ? undefined : 'Choose an assignment.',
      date: isCalendarDateParam(date) ? undefined : 'Enter a date.',
    };
    setProblems(p);
    if (p.assignment || p.date) return;
    router.replace(`${pathname}${queryString({ assignmentId: assignment, date })}`);
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title="Effective policy"
        description="See which attendance policy applies to an assignment on a date, and which binding decides it. The most specific binding in force wins: assignment, then position, then program, then the organization default."
      />
      <Card>
        <CardHeader title="Assignment and date" />
        <CardBody>
          <form onSubmit={submit} noValidate className="grid gap-3 sm:grid-cols-2">
            {canList ? (
              <>
                <Select
                  label="Program"
                  value={program}
                  disabled={programsLoading}
                  onChange={(e) => {
                    setProgram(e.target.value);
                    setAssignment('');
                  }}
                  options={[
                    { value: '', label: 'Choose…' },
                    ...programs.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                />
                <Select
                  label="Assignment"
                  value={assignment}
                  disabled={!program || list.loading || ended.loading}
                  error={problems.assignment}
                  hint="Assignments you can see, current and ended."
                  onChange={(e) => setAssignment(e.target.value)}
                  options={[
                    {
                      value:
                        applied && assignment === applied.assignmentId && !program
                          ? assignment
                          : '',
                      label:
                        applied && assignment === applied.assignmentId && !program
                          ? 'The assignment from the link'
                          : 'Choose…',
                    },
                    ...options.map((a) => ({
                      value: a.id,
                      label: `${a.person.displayName} · ${a.position.title}${a.phase === 'ENDED' ? ' (ended)' : ''}`,
                    })),
                  ]}
                />
              </>
            ) : (
              <p className="text-sm text-ink-muted sm:col-span-2">
                Choosing an assignment needs permission to read the workforce. You can still open
                this page from a link that names an assignment.
              </p>
            )}
            <div>
              <Field
                label="Date"
                type="date"
                value={date}
                error={problems.date}
                onChange={(e) => setDate(e.target.value)}
              />
              <DateNote />
            </div>
            <div className="sm:col-span-2">
              <Button type="submit">Show the effective policy</Button>
            </div>
          </form>
        </CardBody>
      </Card>

      {applied ? (
        resolution.error && !resolution.loading ? (
          <ResolutionError error={resolution.error} />
        ) : !r ? (
          <Spinner label="Resolving the policy" />
        ) : (
          <Card>
            <CardHeader
              title={`Effective on ${formatCalendarDate(r.date)}`}
              description="Decided by the binding below."
            />
            <CardBody className="space-y-4">
              <dl className="grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-ink-muted">Decided at level</dt>
                  <dd className="mt-0.5">
                    <StatusBadge tone="info">{LEVEL_LABEL[r.level]}</StatusBadge>
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-muted">Bound to</dt>
                  <dd className="mt-0.5 break-words">{targetName(r.level, r.targetId)}</dd>
                </div>
                <div>
                  <dt className="text-ink-muted">Policy</dt>
                  <dd className="mt-0.5 break-words">
                    {canReadPolicies ? (
                      policy.data ? (
                        <Link
                          href={`/attendance/policies/${r.policyId}`}
                          className="font-medium text-brand-700 underline-offset-2 hover:underline"
                        >
                          {policy.data.name}
                        </Link>
                      ) : policy.error ? (
                        'Not available'
                      ) : (
                        'Loading…'
                      )
                    ) : (
                      'Policy details are visible to organization-wide attendance readers only.'
                    )}
                  </dd>
                </div>
                {revision ? (
                  <div>
                    <dt className="text-ink-muted">Revision</dt>
                    <dd className="mt-0.5">
                      Revision {revision.revision} ({MODE_LABEL[revision.mode].label}), from{' '}
                      {formatCalendarDate(revision.effectiveFrom)}
                    </dd>
                  </div>
                ) : null}
              </dl>
              {revision?.rules ? (
                <details className="text-sm">
                  <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium text-brand-700 focus-visible:outline-2 focus-visible:outline-focus">
                    Rules of this revision
                  </summary>
                  <div className="mt-2">
                    <RulesView mode={revision.mode} rules={revision.rules} />
                  </div>
                </details>
              ) : null}
            </CardBody>
          </Card>
        )
      ) : null}
    </div>
  );
}
