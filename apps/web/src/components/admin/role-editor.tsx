'use client';

import {
  ACTIVE_SCOPE_TYPES,
  type Permission,
  type Role,
  roleSchema,
  type ScopeType,
} from '@iok/contracts';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { TextArea } from '@/components/ui/textarea';
import { type ApiError, apiRequest } from '@/lib/api-client';
import { groupOf, RESOURCE_GROUPS, SCOPE_LABEL } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { toApiError } from '@/lib/use-api';

/** Why a permission cannot be chosen for this role, or null. */
export function unavailableReason(
  permission: Permission,
  scopes: readonly ScopeType[],
  holdsOrg: (key: string) => boolean,
): string | null {
  if (!permission.delegable) return 'Owner only: cannot be part of a custom role.';
  if (!permission.allowedScopes.some((s) => scopes.includes(s))) {
    return `Not usable at the chosen scope (${
      permission.allowedScopes
        .filter((s) => (ACTIVE_SCOPE_TYPES as readonly string[]).includes(s))
        .map((s) => SCOPE_LABEL[s].toLowerCase())
        .join(' or ') || 'later phases'
    }).`;
  }
  if (!holdsOrg(permission.key)) return 'You do not hold this permission organisation-wide.';
  return null;
}

/**
 * Create or edit a custom role (`roles.manage`, Owners). Shows the whole catalogue grouped
 * by area, marks reserved (not yet enforced), sensitive and Owner-only permissions, and only
 * offers the scopes the API supports today (organisation and own records).
 */
export function RoleEditor({
  role,
  catalogue,
  onSaved,
  onCancel,
}: {
  role?: Role;
  catalogue: readonly Permission[];
  onSaved: (role: Role) => void;
  onCancel: () => void;
}) {
  const router = useRouter();
  const { csrfToken, perms } = useSession();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [scopes, setScopes] = useState<ScopeType[]>(
    role
      ? role.grantableScopes.filter((s) => (ACTIVE_SCOPE_TYPES as readonly string[]).includes(s))
      : ['ORGANIZATION'],
  );
  const [selected, setSelected] = useState<Set<string>>(new Set(role?.permissions ?? []));
  const [errors, setErrors] = useState<{ name?: string; scopes?: string; permissions?: string }>(
    {},
  );
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const byKey = useMemo(() => new Map(catalogue.map((p) => [p.key, p])), [catalogue]);
  const groups = RESOURCE_GROUPS.map((group) => ({
    label: group.label,
    items: catalogue.filter((p) => groupOf(p.key) === group.label),
  })).filter((g) => g.items.length > 0);
  const chosen = [...selected].map((k) => byKey.get(k)).filter((p): p is Permission => Boolean(p));
  const reservedCount = chosen.filter((p) => p.status === 'RESERVED').length;
  const invalid = chosen.filter((p) => unavailableReason(p, scopes, (k) => perms.hasOrg(k)));

  function toggle(key: string, on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const next: typeof errors = {};
    const trimmed = name.trim();
    if (trimmed.length < 2 || trimmed.length > 80) next.name = 'Use 2 to 80 characters.';
    if (scopes.length === 0) next.scopes = 'Choose at least one scope.';
    if (selected.size === 0) next.permissions = 'Choose at least one permission.';
    else if (invalid.length > 0) next.permissions = 'Remove the permissions marked as unavailable.';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    setError(null);
    const body = {
      name: trimmed,
      ...(role
        ? { version: role.version, description: description.trim() || null }
        : description.trim()
          ? { description: description.trim() }
          : {}),
      permissionKeys: [...selected].sort(),
      grantableScopes: scopes,
    };
    try {
      const res = await apiRequest(role ? `/access/roles/${role.id}` : '/access/roles', {
        method: role ? 'PATCH' : 'POST',
        csrfToken,
        schema: roleSchema,
        body,
      });
      router.refresh();
      onSaved(res.data);
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form noValidate onSubmit={(e) => void save(e)} className="space-y-6">
      {error ? (
        error.code === 'CONFLICT' && role ? (
          <Alert tone="warning" title="Someone else changed this role">
            Your changes were not saved. Cancel and open the role again to see the latest version.
          </Alert>
        ) : (
          <ApiErrorAlert error={error} />
        )
      ) : null}

      <Card>
        <CardHeader title="Role details" />
        <CardBody className="space-y-4">
          <Field
            label="Name"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            error={errors.name}
          />
          <TextArea
            label="Description (optional)"
            value={description}
            maxLength={500}
            onChange={(e) => setDescription(e.target.value)}
            hint="Explain who this role is for."
          />
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-ink">Can be granted for</legend>
            <p className="text-sm text-ink-muted">
              Department, program and assigned-people scopes arrive with the workforce model in
              Phase 2.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row sm:gap-6">
              {ACTIVE_SCOPE_TYPES.map((scope) => (
                <label key={scope} className="flex min-h-11 items-center gap-3 text-sm text-ink">
                  <input
                    type="checkbox"
                    className="size-5 accent-brand-600"
                    checked={scopes.includes(scope)}
                    onChange={(e) =>
                      setScopes((current) =>
                        e.target.checked ? [...current, scope] : current.filter((s) => s !== scope),
                      )
                    }
                  />
                  {SCOPE_LABEL[scope]}
                </label>
              ))}
            </div>
            {errors.scopes ? <p className="text-sm text-danger-700">{errors.scopes}</p> : null}
          </fieldset>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Permissions"
          description="Changes apply to everyone who holds this role as soon as you save."
        />
        <CardBody className="space-y-6">
          <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-ink-muted">
            <span className="flex items-center gap-1.5">
              <StatusBadge tone="info">Reserved</StatusBadge> defined now, no effect until its
              module is built
            </span>
            <span className="flex items-center gap-1.5">
              <StatusBadge tone="warning">Sensitive</StatusBadge>
              <StatusBadge tone="danger">Restricted</StatusBadge> personal or high-impact data and
              actions
            </span>
          </div>
          {groups.map((group) => (
            <fieldset key={group.label} className="space-y-1">
              <legend className="mb-1 text-xs font-medium tracking-wide text-ink-subtle uppercase">
                {group.label}
              </legend>
              <ul className="divide-y divide-line rounded-control border border-line">
                {group.items.map((p) => {
                  const reason = unavailableReason(p, scopes, (k) => perms.hasOrg(k));
                  const checked = selected.has(p.key);
                  const id = `perm-${p.key}`;
                  return (
                    <li key={p.key} className="flex items-start gap-3 px-3 py-2.5">
                      <input
                        id={id}
                        type="checkbox"
                        className="mt-0.5 size-5 shrink-0 accent-brand-600 disabled:opacity-50"
                        checked={checked}
                        // An unavailable permission can still be unticked if it is selected.
                        disabled={Boolean(reason) && !checked}
                        aria-describedby={reason ? `${id}-why` : undefined}
                        onChange={(e) => toggle(p.key, e.target.checked)}
                      />
                      <div className="min-w-0 flex-1">
                        <label
                          htmlFor={id}
                          className={
                            reason && !checked ? 'text-sm text-ink-subtle' : 'text-sm text-ink'
                          }
                        >
                          {p.description}
                        </label>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <code className="text-xs text-ink-subtle">{p.key}</code>
                          {p.status === 'RESERVED' ? (
                            <StatusBadge tone="info">Reserved</StatusBadge>
                          ) : null}
                          {p.sensitivity === 'SENSITIVE' ? (
                            <StatusBadge tone="warning">Sensitive</StatusBadge>
                          ) : null}
                          {p.sensitivity === 'RESTRICTED' ? (
                            <StatusBadge tone="danger">Restricted</StatusBadge>
                          ) : null}
                          {!p.delegable ? <StatusBadge>Owner only</StatusBadge> : null}
                        </div>
                        {reason ? (
                          <p
                            id={`${id}-why`}
                            className={
                              checked
                                ? 'mt-1 text-xs text-danger-700'
                                : 'mt-1 text-xs text-ink-subtle'
                            }
                          >
                            {reason}
                          </p>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </fieldset>
          ))}
          {errors.permissions ? (
            <p className="text-sm text-danger-700">{errors.permissions}</p>
          ) : null}
        </CardBody>
      </Card>

      <div className="flex flex-col gap-3 rounded-card border border-line bg-surface px-5 py-4 shadow-card sm:flex-row sm:items-center">
        <p className="flex-1 text-sm text-ink-muted" aria-live="polite">
          {selected.size} permission{selected.size === 1 ? '' : 's'} selected
          {reservedCount > 0 ? `, ${reservedCount} reserved (no effect yet)` : ''}.
        </p>
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            {role ? 'Save changes' : 'Create role'}
          </Button>
        </div>
      </div>
    </form>
  );
}
