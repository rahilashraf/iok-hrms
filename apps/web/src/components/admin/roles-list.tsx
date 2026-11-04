'use client';

import { type Role, roleListResponseSchema } from '@iok/contracts';
import { ChevronRight, Plus, ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { SCOPE_SHORT } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';

/** Built-in and custom roles (`GET /access/roles`, `roles.read`). */
export function RolesList() {
  const { perms } = useSession();
  const canManage = perms.hasOrg('roles.manage');
  const roles = useApiQuery('/access/roles', roleListResponseSchema);
  const all = roles.data?.roles ?? [];
  const system = all.filter((r) => r.kind === 'SYSTEM');
  const custom = all.filter((r) => r.kind === 'CUSTOM');

  return (
    <div className="space-y-6">
      <PageHeading
        title="Roles & Permissions"
        description="What each role allows. Built-in roles are fixed; Owners can define custom roles."
        actions={
          canManage ? (
            <Link
              href="/roles/new"
              className="inline-flex min-h-11 items-center gap-2 rounded-control bg-brand-600 px-4 text-sm font-medium text-white hover:bg-brand-700"
            >
              <Plus aria-hidden className="size-4" />
              New custom role
            </Link>
          ) : null
        }
      />
      {roles.error ? (
        <Card className="space-y-3 p-4">
          <ApiErrorAlert error={roles.error} title="Roles could not be loaded" />
          <Button variant="secondary" onClick={roles.reload}>
            Try again
          </Button>
        </Card>
      ) : !roles.data ? (
        <Spinner label="Loading roles" />
      ) : (
        <>
          <RoleGroup
            title="Built-in roles"
            description="Defined by IOK HRMS. They cannot be edited."
            roles={system}
          />
          <RoleGroup
            title="Custom roles"
            description="Defined by Owners for IOK’s own needs."
            roles={custom}
            empty={
              <EmptyState
                icon={<ShieldCheck aria-hidden className="size-8" />}
                title="No custom roles yet"
              >
                {canManage
                  ? 'Create one when the built-in roles do not fit a job.'
                  : 'Only Owners can create custom roles.'}
              </EmptyState>
            }
          />
        </>
      )}
    </div>
  );
}

function RoleGroup({
  title,
  description,
  roles,
  empty,
}: {
  title: string;
  description: string;
  roles: readonly Role[];
  empty?: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader title={title} description={description} />
      {roles.length === 0 ? (
        empty
      ) : (
        <ul className="divide-y divide-line">
          {roles.map((role) => (
            <li key={role.id}>
              <Link
                href={`/roles/${role.id}`}
                className="flex items-start gap-4 px-5 py-4 hover:bg-surface-muted"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-brand-700">{role.name}</span>
                    {role.kind === 'SYSTEM' ? (
                      <StatusBadge>Built-in</StatusBadge>
                    ) : (
                      <StatusBadge tone="info">Custom</StatusBadge>
                    )}
                    {!role.isActive ? <StatusBadge tone="warning">Inactive</StatusBadge> : null}
                  </div>
                  {role.description ? (
                    <p className="text-sm text-ink-muted">{role.description}</p>
                  ) : null}
                  <p className="text-xs text-ink-subtle">
                    {role.permissions.length} permission{role.permissions.length === 1 ? '' : 's'} ·
                    granted at {role.grantableScopes.map((s) => SCOPE_SHORT[s]).join(' or ')} scope
                  </p>
                </div>
                <ChevronRight aria-hidden className="mt-1 size-4 shrink-0 text-ink-subtle" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
