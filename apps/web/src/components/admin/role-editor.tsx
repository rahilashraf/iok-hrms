'use client';

import {
  GRANTABLE_SCOPE_TYPES,
  type Permission,
  type Role,
  roleSchema,
  type ScopeType,
  unmetPermissionDependencies,
} from '@iok/contracts';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { TextArea } from '@/components/ui/textarea';
import { type ApiError, apiRequest } from '@/lib/api-client';
import {
  grantableScopesOf,
  ineffectiveScopes,
  isConsequential,
  permissionUnavailable,
  type RoleChanges,
  roleChanges,
} from '@/lib/access-logic';
import {
  groupOf,
  permissionDescription,
  RESOURCE_GROUPS,
  SCOPE_HELP,
  SCOPE_LABEL,
} from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { toApiError } from '@/lib/use-api';

/** Why a permission cannot be chosen for this role, or null. */
export function unavailableReason(
  permission: Permission,
  scopes: readonly ScopeType[],
  holdsOrg: (key: string) => boolean,
): string | null {
  return permissionUnavailable(permission, scopes, holdsOrg, (s) => SCOPE_LABEL[s]);
}

/**
 * Create or edit a custom role (`roles.manage`, Owners). Shows the whole catalogue grouped
 * by area and marks reserved (not yet enforced), sensitive and Owner-only permissions.
 *
 * Batch 2.9: offers every grantable scope (organisation, own records, a program, people they
 * supervise), shows and preserves the scopes the role already has, and saves only the fields
 * that changed, so a save can no longer drop the role's program or supervisor scopes (the
 * Batch 2.8 limitation). A change to permissions or scopes is confirmed first, because it
 * applies at once to everyone holding the role.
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
    role ? grantableScopesOf(role) : ['ORGANIZATION'],
  );
  const [confirming, setConfirming] = useState<RoleChanges | null>(null);
  const [nothing, setNothing] = useState(false);
  const unsupported = role
    ? role.grantableScopes.filter((s) => !(GRANTABLE_SCOPE_TYPES as readonly string[]).includes(s))
    : [];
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

  function save(event: React.FormEvent) {
    event.preventDefault();
    const next: typeof errors = {};
    const trimmed = name.trim();
    if (trimmed.length < 2 || trimmed.length > 80) next.name = 'Use 2 to 80 characters.';
    if (scopes.length === 0) next.scopes = 'Choose at least one scope.';
    if (selected.size === 0) next.permissions = 'Choose at least one permission.';
    else if (invalid.length > 0) next.permissions = 'Remove the permissions marked as unavailable.';
    else {
      // Decision B13-4: some permissions need a companion in the same role (the API enforces it).
      const unmet = unmetPermissionDependencies(selected);
      if (unmet.length > 0) {
        next.permissions = unmet
          .map((u) => `${u.permission} also needs ${u.requires.join(', ')} in this role.`)
          .join(' ');
      }
    }
    setErrors(next);
    setNothing(false);
    if (Object.keys(next).length > 0) return;
    if (!role) {
      void send({
        name: trimmed,
        ...(description.trim() ? { description: description.trim() } : {}),
        permissionKeys: [...selected].sort(),
        grantableScopes: scopes,
      });
      return;
    }
    const changes = roleChanges(role, {
      name: trimmed,
      description,
      permissionKeys: [...selected],
      scopes,
    });
    const fields = {
      ...(changes.name !== undefined ? { name: changes.name } : {}),
      ...(changes.description !== undefined ? { description: changes.description } : {}),
      ...(changes.permissionKeys ? { permissionKeys: changes.permissionKeys } : {}),
      ...(changes.grantableScopes ? { grantableScopes: changes.grantableScopes } : {}),
    };
    if (Object.keys(fields).length === 0) {
      setNothing(true);
      return;
    }
    if (isConsequential(changes)) {
      setConfirming(changes);
      return;
    }
    void send({ version: role.version, ...fields });
  }

  function confirmSave() {
    if (!role || !confirming) return;
    const c = confirming;
    void send({
      version: role.version,
      ...(c.name !== undefined ? { name: c.name } : {}),
      ...(c.description !== undefined ? { description: c.description } : {}),
      ...(c.permissionKeys ? { permissionKeys: c.permissionKeys } : {}),
      ...(c.grantableScopes ? { grantableScopes: c.grantableScopes } : {}),
    }).finally(() => setConfirming(null));
  }

  async function send(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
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
              Choose where this role may apply. The program, or the supervisor’s people, are set
              when the role is granted to someone.
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              {GRANTABLE_SCOPE_TYPES.map((scope) => (
                <label
                  key={scope}
                  className="flex min-h-11 items-start gap-3 rounded-control border border-line px-3 py-2.5 text-sm text-ink transition-colors hover:bg-canvas"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 size-5 shrink-0 accent-brand-600"
                    checked={scopes.includes(scope)}
                    aria-describedby={`scope-${scope}-help`}
                    onChange={(e) =>
                      setScopes((current) =>
                        e.target.checked ? [...current, scope] : current.filter((s) => s !== scope),
                      )
                    }
                  />
                  <span>
                    <span className="font-medium">{SCOPE_LABEL[scope]}</span>
                    <span id={`scope-${scope}-help`} className="block text-ink-muted">
                      {SCOPE_HELP[scope]}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {unsupported.length > 0 ? (
              <p className="text-sm text-ink-muted">
                This role also lists{' '}
                {unsupported.map((s) => SCOPE_LABEL[s].toLowerCase()).join(', ')}, which has no
                effect and cannot be granted. It is kept unless you change the scopes above.
              </p>
            ) : null}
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
                          <code className="text-xs break-all text-ink-subtle">{p.key}</code>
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
                        {!reason &&
                        checked &&
                        scopes.length > 1 &&
                        ineffectiveScopes(p, scopes).length > 0 ? (
                          <p className="mt-1 text-xs text-ink-subtle">
                            No effect at:{' '}
                            {ineffectiveScopes(p, scopes)
                              .map((s) => SCOPE_LABEL[s].toLowerCase())
                              .join(', ')}
                            .
                          </p>
                        ) : null}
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

      {nothing ? (
        <Alert tone="info">Nothing has changed, so there is nothing to save.</Alert>
      ) : null}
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
      {confirming && role ? (
        <ConfirmRoleChanges
          role={role}
          changes={confirming}
          busy={busy}
          onCancel={() => setConfirming(null)}
          onConfirm={confirmSave}
        />
      ) : null}
    </form>
  );
}

/**
 * Confirmation of a change to a role's permissions or scopes: it applies immediately to
 * everyone who holds the role, so the exact additions and removals are shown first.
 */
function ConfirmRoleChanges({
  role,
  changes,
  busy,
  onCancel,
  onConfirm,
}: {
  role: Role;
  changes: RoleChanges;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const rows = (
    [
      { label: 'Scopes added', items: changes.addedScopes.map((s) => SCOPE_LABEL[s]), tone: 'add' },
      {
        label: 'Scopes removed',
        items: [
          ...changes.removedScopes.map((s) => SCOPE_LABEL[s]),
          ...changes.droppedUnsupported.map((s) => `${SCOPE_LABEL[s]} (no effect, cannot be kept)`),
        ],
        tone: 'remove',
      },
      {
        label: 'Permissions added',
        items: changes.addedPermissions.map((k) => permissionDescription(k)),
        tone: 'add',
      },
      {
        label: 'Permissions removed',
        items: changes.removedPermissions.map((k) => permissionDescription(k)),
        tone: 'remove',
      },
    ] as { label: string; items: string[]; tone: 'add' | 'remove' }[]
  ).filter((r) => r.items.length > 0);
  return (
    <Dialog
      open
      onClose={() => {
        if (!busy) onCancel();
      }}
      title={`Change access for “${role.name}”?`}
      description="This applies immediately to everyone who holds this role."
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Go back
          </Button>
          <Button onClick={onConfirm} loading={busy}>
            Save changes
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {rows.map((r) => (
          <section key={r.label} aria-label={r.label}>
            <h3
              className={`text-sm font-semibold ${r.tone === 'add' ? 'text-success-700' : 'text-danger-700'}`}
            >
              {r.label}
            </h3>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-ink">
              {r.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </section>
        ))}
        {changes.removedScopes.length > 0 ? (
          <Alert tone="warning">
            Grants already made at a removed scope stop giving this role’s permissions.
          </Alert>
        ) : null}
      </div>
    </Dialog>
  );
}
