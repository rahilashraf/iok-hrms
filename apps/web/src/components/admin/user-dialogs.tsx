'use client';

import {
  type Grant,
  grantSchema,
  roleListResponseSchema,
  type ScopeType,
  type UserDetail,
  userDetailSchema,
} from '@iok/contracts';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { type ApiError, apiRequest } from '@/lib/api-client';
import { SCOPE_LABEL } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { toApiError, useApiQuery } from '@/lib/use-api';
import { activeScopes, offerableRoles } from './invite-dialog';

/**
 * Change the display name (`PATCH /users/:id`, the only editable field in Phase 1). The
 * account's `version` guards against overwriting someone else's change: on `409` the dialog
 * explains and offers to load the current values. The parent keys this dialog by version,
 * so loading the latest details starts a fresh form.
 */
export function EditNameDialog({
  user,
  open,
  onClose,
  onSaved,
  onReload,
}: {
  user: UserDetail;
  open: boolean;
  onClose: () => void;
  onSaved: (user: UserDetail) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const [name, setName] = useState(user.displayName);
  const [reason, setReason] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  function close() {
    if (busy) return;
    setName(user.displayName);
    setReason('');
    setFieldError(null);
    setError(null);
    onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return setFieldError('Enter a name.');
    if (trimmed.length > 200) return setFieldError('Use 200 characters or fewer.');
    if (trimmed === user.displayName) return setFieldError('The name has not changed.');
    setFieldError(null);
    setError(null);
    setBusy(true);
    try {
      const res = await apiRequest(`/users/${user.id}`, {
        method: 'PATCH',
        csrfToken,
        schema: userDetailSchema,
        body: {
          version: user.version,
          displayName: trimmed,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      });
      setReason('');
      onSaved(res.data);
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  }

  const conflict = error?.code === 'CONFLICT';
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Edit user"
      description="Only the display name can be changed. Email addresses cannot be changed in this version."
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form="edit-user-form" loading={busy}>
            Save changes
          </Button>
        </>
      }
    >
      {conflict ? (
        <Alert tone="warning" title="Someone else changed this account">
          <p>Your change was not saved. Load the latest details, then make your change again.</p>
          <Button variant="secondary" className="mt-2" onClick={onReload}>
            Load latest details
          </Button>
        </Alert>
      ) : error ? (
        <ApiErrorAlert error={error} />
      ) : null}
      <form id="edit-user-form" noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        <Field
          label="Display name"
          value={name}
          maxLength={200}
          onChange={(e) => setName(e.target.value)}
          error={fieldError}
          autoComplete="off"
        />
        <Field
          label="Email address"
          value={user.email}
          disabled
          readOnly
          hint="Sign-in identity. Not editable."
        />
        <TextArea
          label="Reason (optional)"
          hint="Recorded in the audit log."
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
        />
      </form>
    </Dialog>
  );
}

/** `YYYY-MM-DD` → the end of that local day as ISO, if it is still in the future. */
function endOfDayIfFuture(date: string): string | undefined {
  const end = new Date(`${date}T23:59:59`);
  return Number.isNaN(end.getTime()) || end.getTime() <= Date.now() ? undefined : end.toISOString();
}

/**
 * Grant a role (`POST /access/grants`). Only roles the signed-in user could plausibly grant
 * are offered; the API applies the delegation rules (Owner only by an Owner, never to
 * oneself, never beyond one's own permissions) and is the final word.
 */
export function GrantRoleDialog({
  user,
  open,
  onClose,
  onGranted,
}: {
  user: UserDetail;
  open: boolean;
  onClose: () => void;
  onGranted: (grant: Grant) => void;
}) {
  const { csrfToken, isOwner } = useSession();
  const roles = useApiQuery(open ? '/access/roles' : null, roleListResponseSchema);
  const [roleId, setRoleId] = useState('');
  const [scope, setScope] = useState<ScopeType | ''>('');
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<{ role?: string; until?: string }>({});
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);

  const available = roles.data ? offerableRoles(roles.data.roles, isOwner) : [];
  const role = available.find((r) => r.id === roleId);
  const scopes = role ? activeScopes(role) : [];
  const chosenScope = scope && scopes.includes(scope) ? scope : scopes[0];
  const isOwnerRole = role?.key === 'OWNER';

  function close() {
    if (busy) return;
    setRoleId('');
    setScope('');
    setUntil('');
    setReason('');
    setErrors({});
    setError(null);
    onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const next: typeof errors = {};
    if (!role || !chosenScope) next.role = 'Choose a role.';
    let validUntil: string | undefined;
    if (until && !isOwnerRole) {
      validUntil = endOfDayIfFuture(until);
      if (!validUntil) next.until = 'Choose a date in the future.';
    }
    setErrors(next);
    if (Object.keys(next).length > 0 || !role || !chosenScope) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest('/access/grants', {
        method: 'POST',
        csrfToken,
        schema: grantSchema,
        body: {
          userId: user.id,
          roleId: role.id,
          scopeType: chosenScope,
          ...(validUntil ? { validUntil } : {}),
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      });
      setRoleId('');
      setUntil('');
      setReason('');
      onGranted(res.data);
    } catch (err) {
      setError(toApiError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Assign a role"
      description={`${user.displayName} · ${user.email}`}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form="grant-form" loading={busy}>
            Assign role
          </Button>
        </>
      }
    >
      {error ? <ApiErrorAlert error={error} /> : null}
      {roles.loading ? <Spinner label="Loading roles" /> : null}
      {roles.error ? <ApiErrorAlert error={roles.error} title="Roles could not be loaded" /> : null}
      <form id="grant-form" noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        <Select
          label="Role"
          value={roleId}
          onChange={(e) => {
            setRoleId(e.target.value);
            setScope('');
          }}
          error={errors.role}
          options={[
            { value: '', label: 'Choose a role' },
            ...available.map((r) => ({ value: r.id, label: r.name })),
          ]}
        />
        {role?.description ? (
          <p className="-mt-2 text-sm text-ink-muted">{role.description}</p>
        ) : null}
        {role ? (
          scopes.length > 1 ? (
            <Select
              label="Scope"
              value={chosenScope}
              onChange={(e) => setScope(e.target.value as ScopeType)}
              options={scopes.map((s) => ({ value: s, label: SCOPE_LABEL[s] }))}
            />
          ) : (
            <p className="text-sm">
              <span className="font-medium text-ink">Scope: </span>
              <span className="text-ink-muted">{chosenScope ? SCOPE_LABEL[chosenScope] : ''}</span>
            </p>
          )
        ) : null}
        {isOwnerRole ? (
          <Alert tone="warning" title="Owner is the most powerful role">
            Owners control every part of IOK HRMS, including roles and other Owners. Owner grants
            are permanent until revoked by another Owner.
          </Alert>
        ) : role ? (
          <Field
            label="Ends on (optional)"
            type="date"
            value={until}
            onChange={(e) => setUntil(e.target.value)}
            error={errors.until}
            hint="Leave empty for a grant with no end date. Starts immediately."
          />
        ) : null}
        <TextArea
          label="Reason (optional)"
          hint="Recorded in the audit log."
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
        />
      </form>
    </Dialog>
  );
}
