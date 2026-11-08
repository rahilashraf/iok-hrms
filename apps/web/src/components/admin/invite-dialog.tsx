'use client';

import {
  ACTIVE_SCOPE_TYPES,
  type InvitationIssuedResponse,
  invitationIssuedResponseSchema,
  type Role,
  roleListResponseSchema,
  type ScopeType,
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
import {
  IdentityVerificationField,
  type IdentityVerificationMethod,
} from './identity-verification-field';
import { OneTimeLinkResult } from './one-time-link';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Roles the signed-in user may offer (the API re-checks delegation when inviting). */
export function offerableRoles(roles: readonly Role[], isOwner: boolean): Role[] {
  return roles.filter(
    (role) =>
      role.isActive &&
      (role.key !== 'OWNER' || isOwner) &&
      role.grantableScopes.some((s) => (ACTIVE_SCOPE_TYPES as readonly string[]).includes(s)),
  );
}

export function activeScopes(role: Role): ScopeType[] {
  return role.grantableScopes.filter((s) => (ACTIVE_SCOPE_TYPES as readonly string[]).includes(s));
}

/**
 * Invite a person: email, name and intended roles. The API checks that the inviter may grant
 * every role (and re-checks at acceptance). The result shows how the link was delivered.
 */
export function InviteDialog({
  open,
  onClose,
  onIssued,
}: {
  open: boolean;
  onClose: () => void;
  onIssued: () => void;
}) {
  const { csrfToken, isOwner } = useSession();
  const roles = useApiQuery(open ? '/access/roles' : null, roleListResponseSchema);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [reason, setReason] = useState('');
  const [selected, setSelected] = useState<Record<string, ScopeType>>({});
  const [errors, setErrors] = useState<{ email?: string; displayName?: string; roles?: string }>(
    {},
  );
  const [error, setError] = useState<ApiError | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<InvitationIssuedResponse | null>(null);
  // B13-7: shown only when the API says the email's pending account belongs to a person on
  // record (re-inviting it is a recovery, and needs a recorded identity check).
  const [needsVerification, setNeedsVerification] = useState(false);
  const [method, setMethod] = useState<IdentityVerificationMethod | ''>('');
  const [methodError, setMethodError] = useState<string | null>(null);

  function reset() {
    setEmail('');
    setDisplayName('');
    setReason('');
    setSelected({});
    setErrors({});
    setError(null);
    setResult(null);
    setNeedsVerification(false);
    setMethod('');
    setMethodError(null);
  }

  function close() {
    if (busy) return;
    reset();
    onClose();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const next: typeof errors = {};
    if (!EMAIL.test(email.trim())) next.email = 'Enter a valid email address.';
    if (!displayName.trim()) next.displayName = 'Enter the person’s name.';
    if (Object.keys(selected).length === 0) next.roles = 'Choose at least one role.';
    setErrors(next);
    const missingMethod = needsVerification && !method;
    setMethodError(missingMethod ? 'Choose how you verified the account holder’s identity.' : null);
    if (Object.keys(next).length > 0 || missingMethod) return;
    setBusy(true);
    setError(null);
    try {
      const res = await apiRequest('/invitations', {
        method: 'POST',
        csrfToken,
        schema: invitationIssuedResponseSchema,
        body: {
          email: email.trim(),
          displayName: displayName.trim(),
          roles: Object.entries(selected).map(([roleId, scopeType]) => ({ roleId, scopeType })),
          ...(reason.trim() ? { reason: reason.trim() } : {}),
          ...(needsVerification && method ? { identityVerification: { method } } : {}),
        },
      });
      setResult(res.data);
      onIssued();
    } catch (err) {
      const apiError = toApiError(err);
      const fields: typeof errors = {};
      for (const f of apiError.fieldErrors) {
        if (f.path === 'email') fields.email = 'Enter a valid email address.';
        if (f.path === 'displayName') fields.displayName = 'Enter a name of up to 200 characters.';
        if (f.path.startsWith('roles')) fields.roles = 'Check the chosen roles.';
        if (f.path === 'identityVerification') setNeedsVerification(true);
      }
      setErrors(fields);
      setError(apiError);
    } finally {
      setBusy(false);
    }
  }

  const available = roles.data ? offerableRoles(roles.data.roles, isOwner) : [];

  if (result) {
    return (
      <Dialog
        open={open}
        onClose={close}
        title="Invitation created"
        description={`${result.invitation.displayName} · ${result.invitation.email}`}
        footer={<Button onClick={close}>Done</Button>}
      >
        <OneTimeLinkResult
          kind="invitation"
          delivery={result.delivery}
          url={result.activationUrl}
          expiresAt={result.invitation.expiresAt}
          recipient={result.invitation.displayName}
        />
        <p className="text-sm text-ink-muted">
          The person chooses a password with the link, then signs in. Roles that require two-step
          verification ask them to set up Google Authenticator at their first sign-in.
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      size="lg"
      title="Invite a user"
      description="Creates an account that the person activates with a one-time link."
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" form="invite-form" loading={busy}>
            Create invitation
          </Button>
        </>
      }
    >
      {error ? <ApiErrorAlert error={error} /> : null}
      <form id="invite-form" noValidate onSubmit={(e) => void submit(e)} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Email address"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            error={errors.email}
            maxLength={254}
          />
          <Field
            label="Name"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            error={errors.displayName}
            maxLength={200}
          />
        </div>
        <fieldset
          className="space-y-2"
          aria-describedby={errors.roles ? 'invite-roles-error' : undefined}
        >
          <legend className="text-sm font-medium text-ink">Roles</legend>
          <p className="text-sm text-ink-muted">
            Granted when the person activates the account. You can offer only roles you are allowed
            to grant.
          </p>
          {roles.loading ? <Spinner label="Loading roles" /> : null}
          {roles.error ? (
            <ApiErrorAlert error={roles.error} title="Roles could not be loaded" />
          ) : null}
          <ul className="divide-y divide-line rounded-control border border-line">
            {available.map((role) => {
              const scopes = activeScopes(role);
              const checked = role.id in selected;
              const id = `invite-role-${role.id}`;
              return (
                <li
                  key={role.id}
                  className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <input
                      id={id}
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSelected((current) => {
                          const next = { ...current };
                          if (e.target.checked && scopes[0]) next[role.id] = scopes[0];
                          else delete next[role.id];
                          return next;
                        })
                      }
                      className="mt-0.5 size-5 shrink-0 accent-brand-600"
                    />
                    <label htmlFor={id} className="min-w-0 text-sm">
                      <span className="font-medium text-ink">{role.name}</span>
                      {role.description ? (
                        <span className="block text-ink-muted">{role.description}</span>
                      ) : null}
                    </label>
                  </div>
                  {checked && scopes.length > 1 ? (
                    <Select
                      label={`Scope for ${role.name}`}
                      hideLabel
                      className="sm:w-52"
                      value={selected[role.id]}
                      onChange={(e) =>
                        setSelected((current) => ({
                          ...current,
                          [role.id]: e.target.value as ScopeType,
                        }))
                      }
                      options={scopes.map((s) => ({ value: s, label: SCOPE_LABEL[s] }))}
                    />
                  ) : checked ? (
                    <span className="pl-8 text-xs text-ink-muted sm:pl-0">
                      {SCOPE_LABEL[scopes[0] ?? 'ORGANIZATION']}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {errors.roles ? (
            <p id="invite-roles-error" className="text-sm text-danger-700">
              {errors.roles}
            </p>
          ) : null}
        </fieldset>
        {needsVerification ? (
          <IdentityVerificationField value={method} onChange={setMethod} error={methodError} />
        ) : null}
        <TextArea
          label="Note (optional)"
          hint="Recorded in the audit log."
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
        />
        <Alert tone="info">
          IOK HRMS does not send email yet. After you create the invitation, you will see how the
          one-time link was delivered, normally as a link to share privately with the person.
        </Alert>
      </form>
    </Dialog>
  );
}
