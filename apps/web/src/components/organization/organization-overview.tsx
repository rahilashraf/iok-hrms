'use client';

import {
  legalEmployerListResponseSchema,
  type Organization,
  organizationSchema,
  positionListResponseSchema,
  programListResponseSchema,
  workLocationListResponseSchema,
} from '@iok/contracts';
import { Briefcase, Layers, MapPin, Pencil, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { apiRequest } from '@/lib/api-client';
import { RECORD_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { LegalIdentityDialog } from './legal-identity-dialog';
import {
  changedFields,
  type FieldSpec,
  type FormValues,
  nullable,
  RecordFormDialog,
} from './record-form-dialog';

const ORGANIZATION_FIELDS: readonly FieldSpec[] = [
  {
    name: 'displayName',
    label: 'Display name',
    required: true,
    minLength: 2,
    maxLength: 200,
    hint: 'The everyday name shown across the system.',
  },
  {
    name: 'shortName',
    label: 'Short name',
    maxLength: 50,
    hint: 'An abbreviation for tight spaces, such as IOK.',
  },
];

/** `GET /organization`: the organization's names, identity and structure counts. */
export function OrganizationOverview() {
  const { perms, csrfToken } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const canChangeIdentity = perms.hasOrg('organization.manage_identity');
  const org = useApiQuery('/organization', organizationSchema);
  const employers = useApiQuery('/organization/legal-employers', legalEmployerListResponseSchema);
  const [editing, setEditing] = useState(false);
  const [changingIdentity, setChangingIdentity] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (org.error) {
    return (
      <div className="space-y-4">
        <PageHeading title="Organization" />
        <ApiErrorAlert error={org.error} title="The organization could not be loaded" />
        <Button variant="secondary" onClick={org.reload}>
          Try again
        </Button>
      </div>
    );
  }
  if (!org.data) return <Spinner label="Loading organization" />;
  const o = org.data;

  async function update(values: FormValues) {
    const changes = changedFields(
      { displayName: o.displayName, shortName: o.shortName },
      { displayName: values.displayName?.trim() ?? '', shortName: nullable(values.shortName) },
    );
    if (Object.keys(changes).length > 0) {
      await apiRequest('/organization', {
        method: 'PATCH',
        csrfToken,
        schema: organizationSchema,
        body: { version: o.version, ...changes },
      });
      setNotice('Organization details saved.');
    }
    setEditing(false);
    org.reload();
  }

  async function isStale(current: Organization): Promise<boolean> {
    const latest = await apiRequest('/organization', { schema: organizationSchema });
    return latest.data.version !== current.version;
  }

  return (
    <div className="space-y-6">
      <PageHeading
        title="Organization"
        description="IOK's names and legal identity, and the structure its programs are built from."
        actions={
          canManage ? (
            <Button
              variant="secondary"
              onClick={() => setEditing(true)}
              icon={<Pencil aria-hidden className="size-4" />}
            >
              Edit details
            </Button>
          ) : null
        }
      />
      {notice ? <Alert tone="success">{notice}</Alert> : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader title="Everyday names" />
          <CardBody>
            <dl className="grid gap-4 text-sm sm:grid-cols-2">
              <Item term="Display name">{o.displayName}</Item>
              <Item term="Short name">{o.shortName ?? 'None'}</Item>
              <Item term="Time zone" wide>
                {o.timezone}
                <span className="mt-0.5 block text-xs text-ink-subtle">
                  Used for every calendar date. Changed only by a reviewed system update.
                </span>
              </Item>
            </dl>
          </CardBody>
        </Card>

        <Card className="min-w-0">
          <CardHeader
            title="Legal identity"
            description="The registered name. Protected: only an Owner can change it."
            action={
              canChangeIdentity ? (
                <Button
                  variant="secondary"
                  onClick={() => setChangingIdentity(true)}
                  icon={<ShieldAlert aria-hidden className="size-4" />}
                >
                  Change legal name
                </Button>
              ) : null
            }
          />
          <CardBody>
            <dl className="space-y-4 text-sm">
              <Item term="Legal name">{o.legalName}</Item>
              <Item term="Legal employer">
                {employers.error ? (
                  <span className="text-ink-muted">Could not be loaded.</span>
                ) : !employers.data ? (
                  <Spinner label="Loading" />
                ) : employers.data.legalEmployers.length === 0 ? (
                  'None recorded'
                ) : (
                  <ul className="space-y-1">
                    {employers.data.legalEmployers.map((e) => (
                      <li key={e.id} className="flex flex-wrap items-center gap-2">
                        <span>{e.legalName}</span>
                        {e.operatingName ? (
                          <span className="text-ink-muted">operating as {e.operatingName}</span>
                        ) : null}
                        <StatusBadge tone={RECORD_STATUS[e.status]?.tone}>
                          {RECORD_STATUS[e.status]?.label ?? e.status}
                        </StatusBadge>
                      </li>
                    ))}
                  </ul>
                )}
                <Link
                  href="/organization/legal-employer"
                  className="mt-1 inline-block text-sm font-medium text-brand-700 hover:underline"
                >
                  View legal employer
                </Link>
              </Item>
            </dl>
          </CardBody>
        </Card>
      </div>

      <section aria-labelledby="structure-heading" className="space-y-3">
        <h2 id="structure-heading" className="text-base font-semibold text-ink">
          Structure
        </h2>
        <div className="grid gap-4 sm:grid-cols-3">
          <CountCard
            label="Programs"
            href="/organization/programs"
            path="/organization/programs?pageSize=1"
            schema={programListResponseSchema}
            icon={<Layers aria-hidden className="size-5" />}
          />
          <CountCard
            label="Positions"
            href="/organization/positions"
            path="/organization/positions?pageSize=1"
            schema={positionListResponseSchema}
            icon={<Briefcase aria-hidden className="size-5" />}
          />
          <CountCard
            label="Work locations"
            href="/organization/work-locations"
            path="/organization/work-locations?pageSize=1"
            schema={workLocationListResponseSchema}
            icon={<MapPin aria-hidden className="size-5" />}
          />
        </div>
      </section>

      {canManage && editing ? (
        <RecordFormDialog
          key={`org-${o.version}`}
          open
          onClose={() => setEditing(false)}
          title="Edit organization details"
          description="The legal name and time zone are not edited here."
          fields={ORGANIZATION_FIELDS}
          initial={{ displayName: o.displayName, shortName: o.shortName ?? '' }}
          submitLabel="Save changes"
          onSubmit={update}
          isStale={() => isStale(o)}
          onReload={() => {
            setEditing(false);
            org.reload();
          }}
        />
      ) : null}
      {canChangeIdentity ? (
        <LegalIdentityDialog
          key={`identity-${o.version}`}
          open={changingIdentity}
          onClose={() => setChangingIdentity(false)}
          subject="organization"
          path="/organization/identity"
          currentName={o.legalName}
          version={o.version}
          onChanged={() => {
            setChangingIdentity(false);
            setNotice('Legal name changed.');
            org.reload();
          }}
          onReload={() => {
            setChangingIdentity(false);
            org.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function Item({ term, wide, children }: { term: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? 'sm:col-span-2' : undefined}>
      <dt className="text-ink-muted">{term}</dt>
      <dd className="mt-0.5 break-words text-ink">{children}</dd>
    </div>
  );
}

function CountCard({
  label,
  href,
  path,
  schema,
  icon,
}: {
  label: string;
  href: string;
  path: string;
  schema:
    | typeof programListResponseSchema
    | typeof positionListResponseSchema
    | typeof workLocationListResponseSchema;
  icon: ReactNode;
}) {
  const count = useApiQuery(path, schema);
  return (
    <Link
      href={href}
      className="flex items-center gap-4 rounded-card border border-line bg-surface p-4 shadow-card hover:border-brand-600 focus-visible:outline-2 focus-visible:outline-focus"
    >
      <span className="rounded-control bg-brand-50 p-2 text-brand-700">{icon}</span>
      <span className="min-w-0">
        <span className="block text-sm text-ink-muted">{label}</span>
        <span className="block text-2xl font-semibold text-ink" aria-live="polite">
          {count.error ? '—' : count.data ? count.data.total : '…'}
        </span>
      </span>
    </Link>
  );
}
