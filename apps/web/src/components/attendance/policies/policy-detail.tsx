'use client';

import {
  ATTENDANCE_ROUTES,
  type AttendancePolicyBinding,
  attendancePolicySchema,
} from '@iok/contracts';
import { History, Link2, PencilLine, RotateCcw } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import {
  bindingsByLevel,
  DATED_STATE,
  datedState,
  LEVEL_LABEL,
  MODE_LABEL,
  POLICY_STATUS,
} from '@/lib/attendance-policies';
import { formatCalendarDate, formatDateTime, todayInToronto } from '@/lib/format';
import { useApiQuery } from '@/lib/use-api';
import { AddBindingDialog, ReplaceBindingDialog } from './binding-dialogs';
import { PolicyReadError, RulesView, useTargetNames } from './policy-ui';

const LINK =
  'inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus';

function range(from: string, to: string | null): string {
  return to === null
    ? `From ${formatCalendarDate(from)}, no end date`
    : `${formatCalendarDate(from)} to ${formatCalendarDate(to)}`;
}

const SAVED: Record<string, string> = {
  policy: 'Policy created. It applies only where it is bound.',
  revision:
    'Revision saved. It takes effect on its date; attendance from then on is recalculated in the background.',
};

/**
 * One attendance policy: the revision in force today, the revision history and every binding the
 * caller may see (API-CONTRACTS §10; the API leaves out bindings to assignments of age-protected
 * Persons without permission to see them). Changes are offered only to organization-wide policy
 * managers; the API re-checks every change with MFA.
 */
export function PolicyDetail({ id, canManage }: { id: string; canManage: boolean }) {
  const today = todayInToronto();
  const params = useSearchParams();
  const policy = useApiQuery(ATTENDANCE_ROUTES.policy(id), attendancePolicySchema);
  const [adding, setAdding] = useState(false);
  const [replacing, setReplacing] = useState<AttendancePolicyBinding | null>(null);
  const [notice, setNotice] = useState<string | null>(SAVED[params.get('saved') ?? ''] ?? null);
  const p = policy.data;
  const targetName = useTargetNames(p?.bindings ?? []);

  if (policy.error && !policy.loading) {
    return (
      <div className="space-y-5">
        <PageHeading title="Attendance policy" />
        <PolicyReadError error={policy.error} onRetry={policy.reload} />
      </div>
    );
  }
  if (!p) return <Spinner label="Loading the policy" />;

  const inForce = p.revisions.find((r) => datedState(r, today) === 'CURRENT');
  const active = p.status === 'ACTIVE';
  const newest = [...p.revisions].sort((a, b) => b.revision - a.revision);

  return (
    <div className="space-y-5">
      <PageHeading
        title={p.name}
        description={`Version ${p.version}. Last changed ${formatDateTime(p.updatedAt)}.`}
        actions={
          <div className="flex flex-wrap gap-2">
            <StatusBadge tone={POLICY_STATUS[p.status].tone}>
              {POLICY_STATUS[p.status].label}
            </StatusBadge>
          </div>
        }
      />
      {notice ? (
        <Alert tone="success" title={notice}>
          <Button variant="secondary" className="mt-2" onClick={() => setNotice(null)}>
            Close
          </Button>
        </Alert>
      ) : null}
      {canManage && active ? (
        <div className="flex flex-wrap gap-2">
          <Link href={`/attendance/policies/${p.id}/revise`} className={LINK}>
            <PencilLine aria-hidden className="size-4" />
            New revision
          </Link>
          <Link href={`/attendance/policies/${p.id}/recalculate`} className={LINK}>
            <RotateCcw aria-hidden className="size-4" />
            Recalculate past attendance
          </Link>
          <Button
            variant="secondary"
            icon={<Link2 aria-hidden className="size-4" />}
            onClick={() => setAdding(true)}
          >
            Bind this policy…
          </Button>
        </div>
      ) : null}
      {!active ? (
        <Alert tone="info" title="Archived">
          An archived policy cannot be revised, bound or recalculated.
        </Alert>
      ) : null}

      <Card>
        <CardHeader
          title="In force today"
          description={
            inForce
              ? `Revision ${inForce.revision}: ${range(inForce.effectiveFrom, inForce.effectiveTo)}.`
              : 'No revision of this policy is in force today.'
          }
        />
        {inForce ? (
          <CardBody>
            {inForce.rules ? (
              <RulesView mode={inForce.mode} rules={inForce.rules} />
            ) : (
              <Alert tone="danger" title="Stored rules are invalid">
                This revision’s stored rules fail validation, so it is never used. Create a new
                revision.
              </Alert>
            )}
          </CardBody>
        ) : null}
      </Card>

      <Card>
        <CardHeader
          title="Revisions"
          description="Newest first. Past revisions are kept unchanged."
        />
        <CardBody>
          <ol className="divide-y divide-line" aria-label="Revisions">
            {newest.map((r) => {
              const state = datedState(r, today);
              return (
                <li key={r.id} className="space-y-2 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">Revision {r.revision}</span>
                    <StatusBadge tone={DATED_STATE[state].tone}>
                      {DATED_STATE[state].label}
                    </StatusBadge>
                    <StatusBadge>{MODE_LABEL[r.mode].label}</StatusBadge>
                    {r.rulesValid ? null : <StatusBadge tone="danger">Invalid rules</StatusBadge>}
                  </div>
                  <p className="text-sm text-ink-muted">
                    {range(r.effectiveFrom, r.effectiveTo)} · saved {formatDateTime(r.createdAt)}
                  </p>
                  <p className="text-sm break-words">
                    <span className="text-ink-muted">Reason: </span>
                    {r.reason}
                  </p>
                  {r.rules ? (
                    <details className="text-sm">
                      <summary className="inline-flex min-h-11 cursor-pointer items-center font-medium text-brand-700 focus-visible:outline-2 focus-visible:outline-focus">
                        Rules of revision {r.revision}
                      </summary>
                      <div className="mt-2">
                        <RulesView mode={r.mode} rules={r.rules} />
                      </div>
                    </details>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Bindings"
          description="Where this policy applies, by level. Bindings start on a future date and are never edited: a replacement ends the current one the day before."
        />
        <CardBody className="space-y-4">
          {p.bindings.length === 0 ? (
            <p className="text-sm text-ink-muted">This policy has no bindings you can see.</p>
          ) : (
            bindingsByLevel(p.bindings).map((group) => (
              <section key={group.level} aria-label={`${LEVEL_LABEL[group.level]} bindings`}>
                <h3 className="text-sm font-semibold">{LEVEL_LABEL[group.level]}</h3>
                <ul className="mt-1 divide-y divide-line">
                  {group.items.map((b) => {
                    const state = datedState(b, today);
                    const name = targetName(b.level, b.targetId);
                    return (
                      <li
                        key={b.id}
                        className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium break-words">{name}</span>
                            <StatusBadge tone={DATED_STATE[state].tone}>
                              {b.effectiveTo !== null && state === 'CURRENT'
                                ? `In force until ${formatCalendarDate(b.effectiveTo)}`
                                : DATED_STATE[state].label}
                            </StatusBadge>
                          </div>
                          <p className="text-sm text-ink-muted">
                            {range(b.effectiveFrom, b.effectiveTo)}
                          </p>
                          <p className="text-sm break-words">
                            <span className="text-ink-muted">Reason: </span>
                            {b.reason}
                          </p>
                        </div>
                        {canManage && active && b.effectiveTo === null ? (
                          <Button
                            variant="secondary"
                            aria-label={`Replace the binding: ${name}`}
                            onClick={() => setReplacing(b)}
                          >
                            Replace…
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
          <p className="text-xs text-ink-subtle">
            Bindings to assignments of age-protected people are shown only to people allowed to see
            them.
          </p>
        </CardBody>
      </Card>

      <div className="flex flex-wrap gap-2">
        <Link href={`/attendance/recalculations?policyId=${p.id}`} className={LINK}>
          <History aria-hidden className="size-4" />
          Recalculations of this policy
        </Link>
        <Link href="/attendance/policies/effective" className={LINK}>
          Effective policy
        </Link>
      </div>

      {canManage ? (
        <>
          <AddBindingDialog
            policy={p}
            open={adding}
            onClose={() => setAdding(false)}
            onSaved={(_b, replayed) => {
              setNotice(
                replayed
                  ? 'This binding was already saved. Nothing new was created.'
                  : 'Binding saved. Attendance from its first day is recalculated in the background.',
              );
              policy.reload();
            }}
          />
          <ReplaceBindingDialog
            binding={replacing}
            targetName={replacing ? targetName(replacing.level, replacing.targetId) : ''}
            onClose={() => setReplacing(null)}
            onReload={policy.reload}
            onSaved={() => {
              setNotice(
                'Binding replaced. Attendance from the new binding’s first day is recalculated in the background.',
              );
              policy.reload();
            }}
          />
        </>
      ) : null}
    </div>
  );
}
