'use client';

import { programListResponseSchema, programSchema, type Program } from '@iok/contracts';
import { ChevronRight, Plus } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PageHeading, StatusBadge } from '@/components/ui/feedback';
import { apiRequest } from '@/lib/api-client';
import { formatCalendarDate } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { RECORD_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { ManagementList } from './management-list';
import { PROGRAM_FIELDS, validateProgramDates } from './program-fields';
import { optional, RecordFormDialog } from './record-form-dialog';

export function operatingPeriod(program: Program): string | null {
  const { operationalStartDate: start, operationalEndDate: end } = program;
  if (start && end) return `${formatCalendarDate(start)} – ${formatCalendarDate(end)}`;
  if (start) return `Since ${formatCalendarDate(start)}`;
  if (end) return `Until ${formatCalendarDate(end)}`;
  return null;
}

function StatusCell({ status }: { status: string }) {
  const s = RECORD_STATUS[status];
  return <StatusBadge tone={s?.tone}>{s?.label ?? status}</StatusBadge>;
}

/** Programs: IOK's primary operational units (none are built in). */
export function ProgramsView() {
  const { perms, csrfToken } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const operation = useIdempotentOperation();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<Program | null>(null);
  const [refresh, setRefresh] = useState(0);

  async function create(values: Record<string, string>) {
    const body = {
      name: values.name?.trim() ?? '',
      code: optional(values.code),
      description: optional(values.description),
      operationalStartDate: optional(values.operationalStartDate),
      operationalEndDate: optional(values.operationalEndDate),
    };
    const res = await apiRequest('/organization/programs', {
      method: 'POST',
      csrfToken,
      schema: programSchema,
      body,
      idempotencyKey: operation.keyFor(body),
    });
    operation.reset();
    setCreating(false);
    setCreated(res.data);
    setRefresh((n) => n + 1);
  }

  const createButton = canManage ? (
    <Button onClick={() => setCreating(true)} icon={<Plus aria-hidden className="size-4" />}>
      New program
    </Button>
  ) : null;

  return (
    <div className="space-y-6">
      <PageHeading
        title="Programs"
        description="IOK's operational units, such as a school, a masjid or a weekend program."
        actions={createButton}
      />
      {created ? (
        <Alert tone="success" title="Program created">
          <Link
            href={`/organization/programs/${created.id}`}
            className="font-medium underline underline-offset-2"
          >
            Open {created.name}
          </Link>
        </Alert>
      ) : null}

      <ManagementList<Program>
        label="programs"
        apiPath="/organization/programs"
        schema={programListResponseSchema}
        searchPlaceholder="Name or code"
        refreshKey={refresh}
        emptyTitle="No programs yet"
        emptyText={
          canManage
            ? 'Create the programs IOK runs. Nothing is added automatically.'
            : 'No programs have been set up yet.'
        }
        emptyAction={createButton}
        columns={[
          {
            header: 'Program',
            cell: (p) => (
              <Link
                href={`/organization/programs/${p.id}`}
                className="font-medium text-brand-700 hover:underline"
              >
                {p.name}
              </Link>
            ),
          },
          { header: 'Code', cell: (p) => p.code ?? <span className="text-ink-subtle">—</span> },
          { header: 'Status', cell: (p) => <StatusCell status={p.status} /> },
          {
            header: 'Operating',
            cell: (p) => operatingPeriod(p) ?? <span className="text-ink-subtle">—</span>,
          },
        ]}
        card={(p) => (
          <Link href={`/organization/programs/${p.id}`} className="flex items-start gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium break-words text-brand-700">{p.name}</span>
                <StatusCell status={p.status} />
              </div>
              {p.code ? <p className="text-sm text-ink-muted">Code {p.code}</p> : null}
              {operatingPeriod(p) ? (
                <p className="text-xs text-ink-subtle">{operatingPeriod(p)}</p>
              ) : null}
            </div>
            <ChevronRight aria-hidden className="mt-1 size-4 shrink-0 text-ink-subtle" />
          </Link>
        )}
      />

      {canManage ? (
        <RecordFormDialog
          open={creating}
          onClose={() => setCreating(false)}
          title="New program"
          description="Programs are configurable; none are built in."
          fields={PROGRAM_FIELDS}
          initial={{}}
          validate={validateProgramDates}
          submitLabel="Create program"
          onSubmit={create}
        />
      ) : null}
    </div>
  );
}
