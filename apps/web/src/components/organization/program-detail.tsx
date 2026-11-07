'use client';

import {
  organizationReferenceResponseSchema,
  type ProgramDetail,
  programDetailSchema,
  programSchema,
  type ProgramWorkLocation,
  programWorkLocationListResponseSchema,
  programWorkLocationSchema,
} from '@iok/contracts';
import { ArrowLeft, CalendarX, MapPin, Pencil, Plus, Power } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import { ReasonDialog } from '@/components/admin/reason-dialog';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { type ApiError, apiRequest, authRedirectFor } from '@/lib/api-client';
import { formatCalendarDate, todayInToronto } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { EFFECTIVE_PHASE, RECORD_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { toApiError, useApiQuery } from '@/lib/use-api';
import { OversightSection } from './oversight-section';
import { PROGRAM_FIELDS, validateProgramDates } from './program-fields';
import { operatingPeriod } from './programs-view';
import { changedFields, type FormValues, nullable, RecordFormDialog } from './record-form-dialog';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function Status({ status }: { status: string }) {
  const s = RECORD_STATUS[status];
  return <StatusBadge tone={s?.tone}>{s?.label ?? status}</StatusBadge>;
}

function Phase({ phase }: { phase: ProgramWorkLocation['phase'] }) {
  const p = EFFECTIVE_PHASE[phase];
  return <StatusBadge tone={p?.tone}>{p?.label ?? phase}</StatusBadge>;
}

/** One program: details, usage, lifecycle and its work-location links. */
export function ProgramDetailView({ id }: { id: string }) {
  const { perms, csrfToken } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const program = useApiQuery(`/organization/programs/${id}`, programDetailSchema);
  const [editing, setEditing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Ended sessions and missing MFA are redirected by useApiQuery.
  if (program.error) {
    return (
      <div className="space-y-4">
        <BackLink />
        <ApiErrorAlert
          error={program.error}
          title={
            program.error.status === 404 ? 'Program not found' : 'The program could not be loaded'
          }
        />
        {program.error.status !== 404 ? (
          <Button variant="secondary" onClick={program.reload}>
            Try again
          </Button>
        ) : null}
      </div>
    );
  }
  if (!program.data) return <Spinner label="Loading program" />;
  const p = program.data;

  async function update(values: FormValues) {
    const changes = changedFields(
      {
        name: p.name,
        code: p.code,
        description: p.description,
        operationalStartDate: p.operationalStartDate,
        operationalEndDate: p.operationalEndDate,
      },
      {
        name: values.name?.trim() ?? '',
        code: nullable(values.code),
        description: nullable(values.description),
        operationalStartDate: nullable(values.operationalStartDate),
        operationalEndDate: nullable(values.operationalEndDate),
      },
    );
    if (Object.keys(changes).length > 0) {
      await apiRequest(`/organization/programs/${p.id}`, {
        method: 'PATCH',
        csrfToken,
        schema: programSchema,
        body: { version: p.version, ...changes },
      });
      setNotice('Program saved.');
    }
    setEditing(false);
    program.reload();
  }

  async function isStale(): Promise<boolean> {
    const latest = await apiRequest(`/organization/programs/${p.id}`, {
      schema: programDetailSchema,
    });
    return latest.data.version !== p.version;
  }

  async function toggle(reason: string) {
    const action = p.status === 'ACTIVE' ? 'deactivate' : 'reactivate';
    await apiRequest(`/organization/programs/${p.id}/${action}`, {
      method: 'POST',
      csrfToken,
      schema: programSchema,
      body: { version: p.version, reason },
    });
    setToggling(false);
    setNotice(action === 'deactivate' ? 'Program deactivated.' : 'Program reactivated.');
    program.reload();
  }

  const active = p.status === 'ACTIVE';
  return (
    <div className="space-y-6">
      <BackLink />
      <PageHeading
        title={
          <span className="flex flex-wrap items-center gap-3">
            <span className="break-words">{p.name}</span>
            <Status status={p.status} />
          </span>
        }
        description={p.code ? `Code ${p.code}` : undefined}
        actions={
          canManage ? (
            <>
              <Button
                variant="secondary"
                onClick={() => setEditing(true)}
                icon={<Pencil aria-hidden className="size-4" />}
              >
                Edit
              </Button>
              <Button
                variant={active ? 'ghost' : 'secondary'}
                onClick={() => setToggling(true)}
                icon={<Power aria-hidden className="size-4" />}
              >
                {active ? 'Deactivate' : 'Reactivate'}
              </Button>
            </>
          ) : null
        }
      />
      {notice ? <Alert tone="success">{notice}</Alert> : null}

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="min-w-0 lg:col-span-2">
          <CardHeader title="Details" />
          <CardBody>
            <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
              <Detail term="Name">{p.name}</Detail>
              <Detail term="Code">{p.code ?? 'None'}</Detail>
              <Detail term="Status">
                <Status status={p.status} />
              </Detail>
              <Detail term="Operating period">{operatingPeriod(p) ?? 'Not recorded'}</Detail>
              <Detail term="Description" wide>
                {p.description ? (
                  <span className="whitespace-pre-line">{p.description}</span>
                ) : (
                  'None'
                )}
              </Detail>
            </dl>
            <p className="mt-4 text-xs text-ink-subtle">
              Operating dates are informational; they never grant or remove access.
            </p>
          </CardBody>
        </Card>
        <Card className="min-w-0">
          <CardHeader title="Usage" description="What refers to this program today." />
          <CardBody>
            <dl className="space-y-3 text-sm">
              <Detail term="Current or upcoming locations">{p.usage.openWorkLocationLinks}</Detail>
              <Detail term="Program-scoped role grants">{p.usage.unrevokedProgramGrants}</Detail>
            </dl>
          </CardBody>
        </Card>
      </div>

      <ProgramLocations program={p} canManage={canManage} onChanged={program.reload} />
      <OversightSection key={p.id} programId={p.id} programName={p.name} programActive={active} />

      {canManage ? (
        <>
          {editing ? (
            <RecordFormDialog
              key={`${p.id}-${p.version}`}
              open
              onClose={() => setEditing(false)}
              title="Edit program"
              fields={PROGRAM_FIELDS}
              initial={{
                name: p.name,
                code: p.code ?? '',
                description: p.description ?? '',
                operationalStartDate: p.operationalStartDate ?? '',
                operationalEndDate: p.operationalEndDate ?? '',
              }}
              validate={validateProgramDates}
              submitLabel="Save changes"
              onSubmit={update}
              isStale={isStale}
              onReload={() => {
                setEditing(false);
                program.reload();
              }}
            />
          ) : null}
          {toggling ? (
            <ReasonDialog
              open
              onClose={() => setToggling(false)}
              title={active ? `Deactivate ${p.name}?` : `Reactivate ${p.name}?`}
              description={
                active
                  ? 'Deactivation is not deletion: the program and its history are kept, and you can reactivate it later. A program still in use cannot be deactivated; nothing is removed automatically.'
                  : 'The program becomes available for use again. Ended location links stay ended.'
              }
              confirmLabel={active ? 'Deactivate' : 'Reactivate'}
              tone={active ? 'danger' : 'primary'}
              onConfirm={toggle}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function BackLink() {
  return (
    <Link
      href="/organization/programs"
      className="inline-flex items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
    >
      <ArrowLeft aria-hidden className="size-4" />
      All programs
    </Link>
  );
}

function Detail({
  term,
  wide,
  children,
}: {
  term: string;
  wide?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className={wide ? 'sm:col-span-2' : undefined}>
      <dt className="text-ink-muted">{term}</dt>
      <dd className="mt-0.5 break-words text-ink">{children}</dd>
    </div>
  );
}

function linkPeriod(link: ProgramWorkLocation): string {
  const start = formatCalendarDate(link.startDate);
  return link.endDate ? `${start} – ${formatCalendarDate(link.endDate)}` : `From ${start}`;
}

/**
 * The program's work-location links: current and upcoming first, ended ones kept as history.
 * Links are ended with a date and reason, never deleted or reopened.
 */
function ProgramLocations({
  program,
  canManage,
  onChanged,
}: {
  program: ProgramDetail;
  canManage: boolean;
  onChanged: () => void;
}) {
  const links = useApiQuery(
    `/organization/programs/${program.id}/work-locations?pageSize=100`,
    programWorkLocationListResponseSchema,
  );
  const [adding, setAdding] = useState(false);
  const [ending, setEnding] = useState<ProgramWorkLocation | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = (message: string) => {
    setNotice(message);
    links.reload();
    onChanged();
  };

  const items = links.data?.items ?? [];
  const open = items.filter((l) => l.phase !== 'ENDED');
  const ended = items.filter((l) => l.phase === 'ENDED');

  return (
    <Card aria-labelledby="program-locations">
      <CardHeader
        title={<span id="program-locations">Work locations</span>}
        description="Sites where this program operates, with the dates each applies."
        action={
          canManage && program.status === 'ACTIVE' ? (
            <Button
              variant="secondary"
              onClick={() => setAdding(true)}
              icon={<Plus aria-hidden className="size-4" />}
            >
              Add location
            </Button>
          ) : null
        }
      />
      {notice ? (
        <div className="px-5 pt-4">
          <Alert tone="success">{notice}</Alert>
        </div>
      ) : null}
      {links.error ? (
        <CardBody className="space-y-3">
          <ApiErrorAlert error={links.error} title="The locations could not be loaded" />
          <Button variant="secondary" onClick={links.reload}>
            Try again
          </Button>
        </CardBody>
      ) : !links.data ? (
        <CardBody>
          <Spinner label="Loading locations" />
        </CardBody>
      ) : items.length === 0 ? (
        <EmptyState icon={<MapPin aria-hidden className="size-6" />} title="No locations yet">
          {canManage && program.status === 'ACTIVE'
            ? 'Add the sites where this program operates.'
            : 'This program has no work locations.'}
        </EmptyState>
      ) : (
        <CardBody className="space-y-6">
          <LinkList
            title="Current and upcoming"
            links={open}
            empty="No current or upcoming locations."
            onEnd={canManage ? setEnding : undefined}
          />
          {ended.length > 0 ? <LinkList title="History" links={ended} empty="" /> : null}
        </CardBody>
      )}

      {canManage ? (
        <>
          <AddLocationDialog
            open={adding}
            programId={program.id}
            programName={program.name}
            linkedIds={
              new Set(open.filter((l) => l.endDate === null).map((l) => l.workLocation.id))
            }
            onClose={() => setAdding(false)}
            onAdded={(link) => {
              setAdding(false);
              refresh(
                `${link.workLocation.name} added from ${formatCalendarDate(link.startDate)}.`,
              );
            }}
          />
          {ending ? (
            <EndLinkDialog
              key={`${ending.id}-${ending.version}`}
              link={ending}
              onClose={() => setEnding(null)}
              onEnded={(link) => {
                setEnding(null);
                refresh(
                  `${link.workLocation.name} ends on ${formatCalendarDate(link.endDate ?? link.startDate)}.`,
                );
              }}
            />
          ) : null}
        </>
      ) : null}
    </Card>
  );
}

function LinkList({
  title,
  links,
  empty,
  onEnd,
}: {
  title: string;
  links: readonly ProgramWorkLocation[];
  empty: string;
  onEnd?: (link: ProgramWorkLocation) => void;
}) {
  return (
    <section aria-label={title}>
      <h3 className="mb-2 text-sm font-semibold text-ink">{title}</h3>
      {links.length === 0 ? (
        <p className="text-sm text-ink-muted">{empty}</p>
      ) : (
        <ul className="divide-y divide-line rounded-control border border-line">
          {links.map((link) => (
            <li
              key={link.id}
              className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium break-words text-ink">{link.workLocation.name}</span>
                  <Phase phase={link.phase} />
                  {link.workLocation.status === 'INACTIVE' ? <Status status="INACTIVE" /> : null}
                </div>
                <p className="text-sm text-ink-muted">{linkPeriod(link)}</p>
              </div>
              {onEnd && link.endDate === null ? (
                <Button
                  variant="ghost"
                  onClick={() => onEnd(link)}
                  icon={<CalendarX aria-hidden className="size-4" />}
                  aria-label={`End ${link.workLocation.name}`}
                >
                  End
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AddLocationDialog({
  open,
  programId,
  programName,
  linkedIds,
  onClose,
  onAdded,
}: {
  open: boolean;
  programId: string;
  programName: string;
  linkedIds: ReadonlySet<string>;
  onClose: () => void;
  onAdded: (link: ProgramWorkLocation) => void;
}) {
  const router = useRouter();
  const { csrfToken } = useSession();
  const formId = useId();
  const operation = useIdempotentOperation();
  const reference = useApiQuery(
    open ? '/organization/reference?kinds=workLocations' : null,
    organizationReferenceResponseSchema,
  );
  const [workLocationId, setWorkLocationId] = useState('');
  const [startDate, setStartDate] = useState(() => todayInToronto());
  const [errors, setErrors] = useState<{ workLocationId?: string; startDate?: string }>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const choices = (reference.data?.workLocations ?? []).filter((l) => !linkedIds.has(l.id));

  function close() {
    if (busy) return;
    setWorkLocationId('');
    setStartDate(todayInToronto());
    setErrors({});
    setError(null);
    onClose();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const found: typeof errors = {};
    if (!workLocationId) found.workLocationId = 'Choose a work location.';
    if (!DATE.test(startDate)) found.startDate = 'Enter the start date.';
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setError(null);
    setBusy(true);
    try {
      const body = { workLocationId, startDate };
      const res = await apiRequest(`/organization/programs/${programId}/work-locations`, {
        method: 'POST',
        csrfToken,
        schema: programWorkLocationSchema,
        body,
        idempotencyKey: operation.keyFor(body),
      });
      operation.reset();
      setWorkLocationId('');
      setStartDate(todayInToronto());
      onAdded(res.data);
    } catch (err) {
      const apiError = toApiError(err);
      const to = authRedirectFor(apiError);
      if (to) return router.replace(to);
      setError(apiError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Add a work location"
      description={`Where ${programName} operates from the start date onwards.`}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} loading={busy}>
            Add location
          </Button>
        </>
      }
    >
      {error ? <ApiErrorAlert error={error} /> : null}
      {reference.error ? (
        <ApiErrorAlert error={reference.error} title="Work locations could not be loaded" />
      ) : !reference.data ? (
        <Spinner label="Loading work locations" />
      ) : choices.length === 0 ? (
        <Alert tone="info">
          Every active work location is already linked to this program, or none exist yet.{' '}
          <Link href="/organization/work-locations" className="font-medium underline">
            Manage work locations
          </Link>
        </Alert>
      ) : null}
      <form id={formId} noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        <Select
          label="Work location"
          value={workLocationId}
          required
          error={errors.workLocationId ?? null}
          onChange={(e) => setWorkLocationId(e.target.value)}
          options={[
            { value: '', label: 'Choose a work location' },
            ...choices.map((l) => ({
              value: l.id,
              label: l.code ? `${l.name} (${l.code})` : l.name,
            })),
          ]}
        />
        <Field
          label="Start date"
          type="date"
          hint="The first day the program operates there (America/Toronto)."
          value={startDate}
          required
          error={errors.startDate ?? null}
          onChange={(e) => setStartDate(e.target.value)}
        />
      </form>
    </Dialog>
  );
}

function EndLinkDialog({
  link,
  onClose,
  onEnded,
}: {
  link: ProgramWorkLocation;
  onClose: () => void;
  onEnded: (link: ProgramWorkLocation) => void;
}) {
  const router = useRouter();
  const { csrfToken } = useSession();
  const formId = useId();
  const today = todayInToronto();
  const [endDate, setEndDate] = useState(link.startDate > today ? link.startDate : today);
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ endDate?: string; reason?: string }>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  function close() {
    if (busy) return;
    onClose();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const found: typeof errors = {};
    if (!DATE.test(endDate)) found.endDate = 'Enter the end date.';
    else if (endDate < link.startDate) found.endDate = 'Must not be before the start date.';
    const trimmed = reason.trim();
    if (!trimmed) found.reason = 'Enter a reason.';
    else if (trimmed.length > 500) found.reason = 'Use 500 characters or fewer.';
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest(`/organization/program-work-locations/${link.id}/end`, {
        method: 'POST',
        csrfToken,
        schema: programWorkLocationSchema,
        body: { version: link.version, endDate, reason: trimmed },
      });
      onEnded(res.data);
    } catch (err) {
      const apiError = toApiError(err);
      const to = authRedirectFor(apiError);
      if (to) return router.replace(to);
      setError(apiError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onClose={close}
      title={`End ${link.workLocation.name}?`}
      description="The link is kept as history. Ending cannot be undone; add the location again later if needed."
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="danger" loading={busy}>
            End link
          </Button>
        </>
      }
    >
      {error ? <ApiErrorAlert error={error} /> : null}
      <p className="text-sm text-ink-muted">Started {formatCalendarDate(link.startDate)}.</p>
      <form id={formId} noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        <Field
          label="Last day"
          type="date"
          hint="The final day the program operates there (inclusive)."
          value={endDate}
          min={link.startDate}
          required
          error={errors.endDate ?? null}
          onChange={(e) => setEndDate(e.target.value)}
        />
        <TextArea
          label="Reason"
          hint="Recorded in the audit log."
          value={reason}
          maxLength={500}
          required
          error={errors.reason ?? null}
          onChange={(e) => setReason(e.target.value)}
        />
      </form>
    </Dialog>
  );
}
