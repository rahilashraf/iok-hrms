'use client';

import { permissionListResponseSchema, type Role, roleSchema } from '@iok/contracts';
import { Lock, Pencil, Power } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { apiRequest } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import { groupOf, permissionDescription, RESOURCE_GROUPS, SCOPE_LABEL } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { ReasonDialog } from './reason-dialog';
import { RoleEditor } from './role-editor';

/** One role and its permissions; custom roles can be edited and (de)activated by Owners. */
export function RoleView({ id }: { id: string }) {
  const router = useRouter();
  const { perms, csrfToken } = useSession();
  const canManage = perms.hasOrg('roles.manage');
  const role = useApiQuery(`/access/roles/${id}`, roleSchema);
  const catalogue = useApiQuery('/access/permissions', permissionListResponseSchema);
  const [editing, setEditing] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  if (role.error) {
    return role.error.status === 404 || role.error.code === 'VALIDATION_FAILED' ? (
      <Card>
        <EmptyState icon={<Lock aria-hidden className="size-8" />} title="This role does not exist">
          <Link href="/roles" className="font-medium text-brand-700 hover:underline">
            Back to roles
          </Link>
        </EmptyState>
      </Card>
    ) : (
      <Card className="space-y-3 p-4">
        <ApiErrorAlert error={role.error} title="The role could not be loaded" />
        <Button variant="secondary" onClick={role.reload}>
          Try again
        </Button>
      </Card>
    );
  }
  if (!role.data || !catalogue.data) {
    return catalogue.error ? (
      <ApiErrorAlert error={catalogue.error} />
    ) : (
      <Spinner label="Loading role" />
    );
  }
  const r: Role = role.data;
  const editable = canManage && r.kind === 'CUSTOM';

  if (editing && editable) {
    return (
      <div className="space-y-6">
        <PageHeading title={`Edit ${r.name}`} description="Custom role" />
        <RoleEditor
          role={r}
          catalogue={catalogue.data.permissions}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            setNotice('Role saved');
            role.reload();
          }}
        />
      </div>
    );
  }

  const byKey = new Map(catalogue.data.permissions.map((p) => [p.key, p]));
  const groups = RESOURCE_GROUPS.map((g) => ({
    label: g.label,
    items: r.permissions.filter((k) => groupOf(k) === g.label),
  })).filter((g) => g.items.length > 0);

  return (
    <div className="space-y-6">
      <PageHeading
        title={
          <span className="flex flex-wrap items-center gap-3">
            {r.name}
            {r.kind === 'SYSTEM' ? (
              <StatusBadge>Built-in</StatusBadge>
            ) : (
              <StatusBadge tone="info">Custom</StatusBadge>
            )}
            {!r.isActive ? <StatusBadge tone="warning">Inactive</StatusBadge> : null}
          </span>
        }
        description={r.description ?? undefined}
        actions={
          editable ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => setToggling(true)}
                icon={<Power aria-hidden className="size-4" />}
              >
                {r.isActive ? 'Deactivate' : 'Activate'}
              </Button>
              <Button
                onClick={() => setEditing(true)}
                icon={<Pencil aria-hidden className="size-4" />}
              >
                Edit role
              </Button>
            </div>
          ) : null
        }
      />
      {notice ? <Alert tone="success" title={notice} /> : null}
      {r.kind === 'SYSTEM' ? (
        <Alert tone="info" title="Built-in role">
          Built-in roles are defined by IOK HRMS and cannot be changed here. To give someone a
          different set of permissions, an Owner can create a custom role.
        </Alert>
      ) : !canManage ? (
        <Alert tone="info">Only Owners can change custom roles.</Alert>
      ) : null}
      {!r.isActive ? (
        <Alert tone="warning" title="Inactive role">
          People who hold this role keep the grant, but it gives them no permissions until the role
          is activated again.
        </Alert>
      ) : null}

      <Card>
        <CardHeader
          title="Permissions"
          description={`Granted for: ${r.grantableScopes.map((s) => SCOPE_LABEL[s].toLowerCase()).join(' or ')}`}
        />
        <CardBody className="space-y-5">
          {groups.map((group) => (
            <div key={group.label}>
              <h3 className="mb-1.5 text-xs font-medium tracking-wide text-ink-subtle uppercase">
                {group.label}
              </h3>
              <ul className="divide-y divide-line rounded-control border border-line">
                {group.items.map((key) => {
                  const p = byKey.get(key);
                  return (
                    <li
                      key={key}
                      className="flex flex-col gap-1 px-3 py-2.5 sm:flex-row sm:items-center sm:gap-3"
                    >
                      <span className="flex-1 text-sm text-ink">
                        {permissionDescription(key, !r.grantableScopes.includes('SELF'))}
                      </span>
                      <span className="flex flex-wrap items-center gap-1.5">
                        <code className="text-xs break-all text-ink-subtle">{key}</code>
                        {p?.status === 'RESERVED' ? (
                          <StatusBadge tone="info">Reserved</StatusBadge>
                        ) : null}
                        {p?.sensitivity === 'SENSITIVE' ? (
                          <StatusBadge tone="warning">Sensitive</StatusBadge>
                        ) : null}
                        {p?.sensitivity === 'RESTRICTED' ? (
                          <StatusBadge tone="danger">Restricted</StatusBadge>
                        ) : null}
                        {p && !p.delegable ? <StatusBadge>Owner only</StatusBadge> : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {r.permissions.some((k) => byKey.get(k)?.status === 'RESERVED') ? (
            <p className="text-xs text-ink-subtle">
              Reserved permissions are defined now but give no access until their module is built.
            </p>
          ) : null}
          <p className="text-xs text-ink-subtle">Last changed {formatDateTime(r.updatedAt)}</p>
        </CardBody>
      </Card>

      <ReasonDialog
        open={toggling}
        onClose={() => setToggling(false)}
        title={r.isActive ? `Deactivate ${r.name}?` : `Activate ${r.name}?`}
        confirmLabel={r.isActive ? 'Deactivate role' : 'Activate role'}
        tone={r.isActive ? 'danger' : 'primary'}
        onConfirm={async (reason) => {
          await apiRequest(`/access/roles/${r.id}/${r.isActive ? 'deactivate' : 'activate'}`, {
            method: 'POST',
            csrfToken,
            body: { reason },
            schema: roleSchema,
          });
          setToggling(false);
          setNotice(r.isActive ? 'Role deactivated' : 'Role activated');
          role.reload();
          router.refresh();
        }}
      >
        <Alert tone={r.isActive ? 'warning' : 'info'}>
          {r.isActive
            ? 'Everyone who holds this role loses its permissions immediately. Their grants are kept, and activating the role restores them.'
            : 'Everyone who still holds this role gets its permissions again immediately.'}
        </Alert>
      </ReasonDialog>
    </div>
  );
}

export function NewRole() {
  const router = useRouter();
  const catalogue = useApiQuery('/access/permissions', permissionListResponseSchema);
  if (catalogue.error) return <ApiErrorAlert error={catalogue.error} />;
  if (!catalogue.data) return <Spinner label="Loading permissions" />;
  return (
    <div className="space-y-6">
      <PageHeading
        title="New custom role"
        description="Choose what people with this role can do. You can change it later."
      />
      <RoleEditor
        catalogue={catalogue.data.permissions}
        onCancel={() => router.push('/roles')}
        onSaved={(role) => router.push(`/roles/${role.id}`)}
      />
    </div>
  );
}
