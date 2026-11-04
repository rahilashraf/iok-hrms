'use client';

import {
  type LegalEmployer,
  legalEmployerListResponseSchema,
  legalEmployerSchema,
} from '@iok/contracts';
import { Pencil, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { apiRequest } from '@/lib/api-client';
import { RECORD_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { LegalIdentityDialog } from './legal-identity-dialog';
import { type FieldSpec, type FormValues, nullable, RecordFormDialog } from './record-form-dialog';

const OPERATING_NAME_FIELDS: readonly FieldSpec[] = [
  {
    name: 'operatingName',
    label: 'Operating name',
    maxLength: 200,
    hint: 'The name the employer trades under, if different from the legal name.',
  },
  {
    name: 'reason',
    label: 'Reason',
    kind: 'textarea',
    required: true,
    maxLength: 500,
    hint: 'Recorded in the audit log.',
  },
];

/**
 * The legal employer (one, created by migration). Its operating name is ordinary; its legal
 * name is protected (Owner only). No add, delete or status controls: those are not part of
 * this phase.
 */
export function LegalEmployerView() {
  const list = useApiQuery('/organization/legal-employers', legalEmployerListResponseSchema);
  return (
    <div className="space-y-6">
      <PageHeading
        title="Legal employer"
        description="The registered entity that employs paid staff."
      />
      {list.error ? (
        <div className="space-y-3">
          <ApiErrorAlert error={list.error} title="The legal employer could not be loaded" />
          <Button variant="secondary" onClick={list.reload}>
            Try again
          </Button>
        </div>
      ) : !list.data ? (
        <Spinner label="Loading legal employer" />
      ) : list.data.legalEmployers.length === 0 ? (
        <Card>
          <EmptyState title="No legal employer recorded" />
        </Card>
      ) : (
        list.data.legalEmployers.map((employer) => (
          <EmployerCard key={employer.id} employer={employer} onChanged={list.reload} />
        ))
      )}
    </div>
  );
}

function EmployerCard({
  employer: e,
  onChanged,
}: {
  employer: LegalEmployer;
  onChanged: () => void;
}) {
  const { perms, csrfToken } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const canChangeIdentity = perms.hasOrg('organization.manage_identity');
  const [editing, setEditing] = useState(false);
  const [changingIdentity, setChangingIdentity] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const status = RECORD_STATUS[e.status];

  async function update(values: FormValues) {
    const operatingName = nullable(values.operatingName);
    if (operatingName !== e.operatingName) {
      await apiRequest(`/organization/legal-employers/${e.id}`, {
        method: 'PATCH',
        csrfToken,
        schema: legalEmployerSchema,
        body: { version: e.version, operatingName, reason: (values.reason ?? '').trim() },
      });
      setNotice('Operating name saved.');
    }
    setEditing(false);
    onChanged();
  }

  async function isStale(): Promise<boolean> {
    const latest = await apiRequest('/organization/legal-employers', {
      schema: legalEmployerListResponseSchema,
    });
    const current = latest.data.legalEmployers.find((x) => x.id === e.id);
    return !current || current.version !== e.version;
  }

  return (
    <Card>
      <CardHeader
        title={e.legalName}
        description={e.operatingName ? `Operating as ${e.operatingName}` : undefined}
        action={
          <div className="flex flex-wrap justify-end gap-2">
            {canManage ? (
              <Button
                variant="secondary"
                onClick={() => setEditing(true)}
                icon={<Pencil aria-hidden className="size-4" />}
              >
                Edit operating name
              </Button>
            ) : null}
            {canChangeIdentity ? (
              <Button
                variant="secondary"
                onClick={() => setChangingIdentity(true)}
                icon={<ShieldAlert aria-hidden className="size-4" />}
              >
                Change legal name
              </Button>
            ) : null}
          </div>
        }
      />
      <CardBody className="space-y-4">
        {notice ? <Alert tone="success">{notice}</Alert> : null}
        <dl className="grid gap-4 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-ink-muted">Legal name</dt>
            <dd className="mt-0.5 break-words text-ink">{e.legalName}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Operating name</dt>
            <dd className="mt-0.5 break-words text-ink">{e.operatingName ?? 'None'}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Status</dt>
            <dd className="mt-0.5">
              <StatusBadge tone={status?.tone}>{status?.label ?? e.status}</StatusBadge>
            </dd>
          </div>
        </dl>
        <p className="text-xs text-ink-subtle">
          The legal name is protected and can be changed only by an Owner. The status is changed
          only by a reviewed system update.
        </p>
      </CardBody>

      {canManage && editing ? (
        <RecordFormDialog
          key={`${e.id}-${e.version}`}
          open
          onClose={() => setEditing(false)}
          title="Edit operating name"
          description="The legal name is not edited here."
          fields={OPERATING_NAME_FIELDS}
          initial={{ operatingName: e.operatingName ?? '', reason: '' }}
          submitLabel="Save changes"
          onSubmit={update}
          isStale={isStale}
          onReload={() => {
            setEditing(false);
            onChanged();
          }}
        />
      ) : null}
      {canChangeIdentity ? (
        <LegalIdentityDialog
          key={`identity-${e.id}-${e.version}`}
          open={changingIdentity}
          onClose={() => setChangingIdentity(false)}
          subject="legal employer"
          path={`/organization/legal-employers/${e.id}/identity`}
          currentName={e.legalName}
          version={e.version}
          onChanged={() => {
            setChangingIdentity(false);
            setNotice('Legal name changed.');
            onChanged();
          }}
          onReload={() => {
            setChangingIdentity(false);
            onChanged();
          }}
        />
      ) : null}
    </Card>
  );
}
