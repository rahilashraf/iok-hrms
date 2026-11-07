'use client';

import { myAssignmentsResponseSchema, personDetailSchema } from '@iok/contracts';
import { EyeOff, IdCard, Lock } from 'lucide-react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { formatCalendarDate } from '@/lib/format';
import { ASSIGNMENT_KIND, EMPLOYMENT_CATEGORY, ENGAGEMENT_KIND } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { formatPeriod } from '@/lib/workforce';
import { Detail, ErrorWithReload, PersonStatusBadge, PhaseBadge } from './ui';
import { useProtectedReveal } from './use-protected-reveal';

/**
 * My record: the signed-in person's own record, read-only (decision P10 is still open; Phase 2
 * self-service is read-only). Only the SELF routes are used (`/me/person`,
 * `/me/person/protected-details`, `/me/assignments`); the account's link decides the Person,
 * never an email or name. Supervisors arrive with Batch 2.7.
 */
export function MyRecord() {
  const { perms } = useSession();
  const me = useApiQuery('/me/person', personDetailSchema);
  const assignments = useApiQuery(me.data ? '/me/assignments' : null, myAssignmentsResponseSchema);

  if (me.error) {
    if (me.error.status === 404) {
      return (
        <div className="space-y-6">
          <PageHeading title="My record" />
          <Card>
            <EmptyState
              icon={<IdCard aria-hidden className="size-8" />}
              title="No personnel record"
            >
              No personnel record is currently linked to your account. If you work or volunteer with
              IOK, ask an administrator to link your account to your record.
            </EmptyState>
          </Card>
        </div>
      );
    }
    return (
      <div className="space-y-4">
        <PageHeading title="My record" />
        <ApiErrorAlert
          error={me.error}
          title={
            me.error.status === 403
              ? 'Your access does not include your record'
              : 'Your record could not be loaded'
          }
        />
        {me.error.status !== 403 ? (
          <Button variant="secondary" onClick={me.reload}>
            Try again
          </Button>
        ) : null}
      </div>
    );
  }
  if (!me.data) return <Spinner label="Loading your record" />;
  const p = me.data;

  return (
    <div className="space-y-6">
      <PageHeading
        title="My record"
        description="Your personnel record at IOK. To correct something, ask an administrator."
      />
      <Card aria-labelledby="my-identity">
        <CardHeader title={<span id="my-identity">Identity</span>} />
        <CardBody>
          <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
            <Detail term="Name">{p.displayName}</Detail>
            <Detail term="Status">
              <PersonStatusBadge status={p.status} />
            </Detail>
            <Detail term="Legal given name(s)">{p.legalGivenNames}</Detail>
            <Detail term="Legal family name">{p.legalFamilyName ?? 'None'}</Detail>
            <Detail term="Work contacts" wide>
              {p.workContacts.length === 0 ? (
                'None recorded'
              ) : (
                <ul className="space-y-0.5">
                  {p.workContacts.map((c) => (
                    <li key={c.id} className="break-all">
                      {c.value}
                      {c.isPrimary ? ' (primary)' : ''}
                    </li>
                  ))}
                </ul>
              )}
            </Detail>
          </dl>
        </CardBody>
      </Card>

      <Card aria-labelledby="my-assignments">
        <CardHeader
          title={<span id="my-assignments">My assignments</span>}
          description="Current and upcoming. Supervisors are shown in a later release."
        />
        {assignments.error ? (
          <CardBody className="space-y-3">
            <ApiErrorAlert error={assignments.error} title="Your assignments could not be loaded" />
            <Button variant="secondary" onClick={assignments.reload}>
              Try again
            </Button>
          </CardBody>
        ) : !assignments.data ? (
          <CardBody>
            <Spinner label="Loading your assignments" />
          </CardBody>
        ) : assignments.data.items.length === 0 ? (
          <EmptyState title="No current assignments">
            You have no current or upcoming assignments.
          </EmptyState>
        ) : (
          <CardBody>
            <ul className="divide-y divide-line rounded-control border border-line">
              {assignments.data.items.map((a) => (
                <li key={a.id} className="space-y-1 px-4 py-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">
                      {a.program.name} · {a.position.title}
                    </span>
                    <StatusBadge tone="neutral">{ASSIGNMENT_KIND[a.kind]?.label}</StatusBadge>
                    <PhaseBadge phase={a.phase} status={a.status} />
                  </div>
                  <p className="text-ink-muted">
                    {formatPeriod(a.startDate, a.endDate)}
                    {a.workLocation ? ` · ${a.workLocation.name}` : ''}
                  </p>
                  <p className="text-ink-muted">
                    {ENGAGEMENT_KIND[a.engagement.kind]?.label} engagement,{' '}
                    {formatPeriod(a.engagement.startDate, a.engagement.endDate).toLowerCase()}
                  </p>
                  {/* Batch 2.9: the current supervisors the API names for one's own work
                      (assignment and general; age-protected supervisors are not named). */}
                  {a.supervisors.length > 0 ? (
                    <p className="text-ink-muted">
                      Supervised by{' '}
                      {a.supervisors
                        .map(
                          (s) =>
                            `${s.displayName} (${s.kind === 'PRIMARY' ? 'primary' : 'secondary'}${
                              s.scope === 'general' ? ', general' : ''
                            })`,
                        )
                        .join(', ')}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </CardBody>
        )}
      </Card>

      <Card aria-labelledby="my-engagements">
        <CardHeader title={<span id="my-engagements">My engagements</span>} />
        {p.engagements.length === 0 ? (
          <EmptyState title="No engagements">No engagements are recorded.</EmptyState>
        ) : (
          <CardBody>
            <ul className="divide-y divide-line rounded-control border border-line">
              {p.engagements.map((e) => (
                <li key={e.id} className="space-y-1 px-4 py-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-ink">{ENGAGEMENT_KIND[e.kind]?.label}</span>
                    <PhaseBadge phase={e.phase} status={e.status} />
                    {e.employmentCategory ? (
                      <StatusBadge tone="neutral">
                        {EMPLOYMENT_CATEGORY[e.employmentCategory]}
                      </StatusBadge>
                    ) : null}
                  </div>
                  <p className="text-ink-muted">
                    {formatPeriod(e.startDate, e.endDate)}
                    {e.legalEmployer ? ` · ${e.legalEmployer.legalName}` : ''}
                  </p>
                </li>
              ))}
            </ul>
          </CardBody>
        )}
      </Card>

      {perms.has('workforce.read_protected') ? <MyProtectedDetails /> : null}
    </div>
  );
}

/** Own protected details, shown on request and cleared when hidden. Not audited (own data). */
function MyProtectedDetails() {
  const reveal = useProtectedReveal('/me/person/protected-details');
  const { details, busy, error } = reveal;
  return (
    <Card aria-labelledby="my-protected">
      <CardHeader
        title={
          <span id="my-protected" className="inline-flex items-center gap-2">
            <Lock aria-hidden className="size-4" />
            My personal details
          </span>
        }
        description="Date of birth, personal and emergency contacts."
        action={
          reveal.open ? (
            // Offered while a request is in flight too: hiding cancels it.
            <Button
              variant="secondary"
              onClick={reveal.hide}
              icon={<EyeOff aria-hidden className="size-4" />}
            >
              Hide personal details
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => void reveal.show()}>
              Show personal details
            </Button>
          )
        }
      />
      <CardBody className="space-y-4">
        {error ? <ErrorWithReload error={error} /> : null}
        {!details ? (
          <p className="text-sm text-ink-muted">{busy ? 'Loading your details…' : 'Hidden.'}</p>
        ) : (
          <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
            <Detail term="Date of birth">
              {details.dateOfBirth ? formatCalendarDate(details.dateOfBirth) : 'Not recorded'}
            </Detail>
            <Detail term="Personal contacts">
              {details.personalContacts.length === 0
                ? 'None'
                : details.personalContacts.map((c) => c.value).join(', ')}
            </Detail>
            <Detail term="Emergency contacts" wide>
              {details.emergencyContacts.length === 0 ? (
                'None'
              ) : (
                <ul className="space-y-0.5">
                  {details.emergencyContacts.map((c) => (
                    <li key={c.id}>
                      {c.name}
                      {c.relationship ? ` (${c.relationship})` : ''}: {c.phone}
                    </li>
                  ))}
                </ul>
              )}
            </Detail>
          </dl>
        )}
      </CardBody>
    </Card>
  );
}
