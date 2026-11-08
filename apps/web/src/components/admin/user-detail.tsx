'use client';

import {
  adminMfaResetResponseSchema,
  adminSessionListResponseSchema,
  adminSessionSchema,
  deactivateUserResponseSchema,
  type Grant,
  grantSchema,
  passwordResetIssuedResponseSchema,
  type PasswordResetIssuedResponse,
  reactivateUserResponseSchema,
  revokeUserSessionsResponseSchema,
  type UserDetail,
  userDetailSchema,
} from '@iok/contracts';
import {
  KeyRound,
  Lock,
  MonitorSmartphone,
  Pencil,
  RotateCcw,
  ShieldCheck,
  ShieldPlus,
  UserCheck,
  UserX,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { apiRequest } from '@/lib/api-client';
import { formatDateTime } from '@/lib/format';
import {
  CREDENTIAL_STATE,
  grantState,
  groupOf,
  isReserved,
  permissionDescription,
  permissionModule,
  RESOURCE_GROUPS,
  SCOPE_LABEL,
  SCOPE_SHORT,
  USER_STATUS,
} from '@/lib/labels';
import { grantScopeText } from '@/lib/access-logic';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { OneTimeLinkResult } from './one-time-link';
import { ReasonDialog } from './reason-dialog';
import { EditNameDialog, GrantRoleDialog } from './user-dialogs';

type Notice = { tone: 'success' | 'info' | 'warning'; title: string; body?: ReactNode };
type Open =
  | null
  | 'edit'
  | 'deactivate'
  | 'reactivate'
  | 'grant'
  | 'reset-password'
  | 'reset-mfa'
  | 'revoke-all'
  | { revokeGrant: Grant }
  | { revokeSession: string };

/**
 * One account (`GET /users/:id`) and the administrative actions on it. Controls appear only
 * when the signed-in user holds the permission the endpoint needs, and never for one's own
 * account (the API refuses self-administration). Whether the user controls *this* account
 * (e.g. an Admin and an Owner's account) is decided by the API; its refusal is shown in place.
 */
export function UserDetailView({ id }: { id: string }) {
  const router = useRouter();
  const session = useSession();
  const { perms, csrfToken } = session;
  const detail = useApiQuery(`/users/${id}`, userDetailSchema);
  const [open, setOpen] = useState<Open>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [link, setLink] = useState<{
    title: string;
    issued: PasswordResetIssuedResponse;
    recipient: string;
  } | null>(null);
  const [sessionsNonce, setSessionsNonce] = useState(0);

  const isSelf = id === session.userId;
  const canManage = perms.hasOrg('users.manage') && !isSelf;
  const canAssign = perms.hasOrg('roles.assign') && !isSelf;

  if (detail.error && !detail.data) {
    const hidden =
      detail.error.status === 403 ||
      detail.error.status === 404 ||
      detail.error.code === 'VALIDATION_FAILED';
    return (
      <Card>
        {hidden ? (
          <EmptyState
            icon={<Lock aria-hidden className="size-8" />}
            title="This account is not available"
            action={
              <Link
                href={perms.hasOrg('users.read') ? '/users' : '/'}
                className="text-sm font-medium text-brand-700 hover:underline"
              >
                {perms.hasOrg('users.read') ? 'Back to users' : 'Back to dashboard'}
              </Link>
            }
          >
            It does not exist, or your roles do not include access to it.
          </EmptyState>
        ) : (
          <div className="space-y-3 p-5">
            <ApiErrorAlert error={detail.error} title="The account could not be loaded" />
            <Button variant="secondary" onClick={detail.reload}>
              Try again
            </Button>
          </div>
        )}
      </Card>
    );
  }
  if (!detail.data) return <Spinner label="Loading account" />;
  const user = detail.data;
  const status = USER_STATUS[user.status];
  // Decision B13-6 (2026-11-08): recovering an account linked to a Person (password reset, MFA
  // reset, reactivation) also needs organization-wide workforce.read_protected. A link hidden from
  // this reader (user.person null) is still enforced by the API.
  const linked = user.person !== null;
  const linkedRecoveryBlocked = linked && !perms.hasOrg('workforce.read_protected');
  const canRecover = canManage && !linkedRecoveryBlocked;

  /** After any change: reload this account and the server-rendered shell. */
  function changed(next?: Notice) {
    detail.reload();
    setSessionsNonce((n) => n + 1);
    router.refresh();
    if (next) setNotice(next);
    setOpen(null);
  }

  async function post<T>(
    path: string,
    body: unknown,
    schema: import('zod').ZodType<T>,
  ): Promise<T> {
    return (await apiRequest(path, { method: 'POST', body, csrfToken, schema })).data;
  }

  const actions = (
    <>
      {canManage && user.status !== 'DEACTIVATED' ? (
        <Button
          variant="secondary"
          onClick={() => setOpen('edit')}
          icon={<Pencil aria-hidden className="size-4" />}
        >
          Edit
        </Button>
      ) : null}
      {canManage && canAssign && user.status !== 'DEACTIVATED' ? (
        <Button
          variant="secondary"
          onClick={() => setOpen('deactivate')}
          icon={<UserX aria-hidden className="size-4" />}
        >
          Deactivate
        </Button>
      ) : null}
      {canRecover && user.status === 'DEACTIVATED' ? (
        <Button
          onClick={() => setOpen('reactivate')}
          icon={<UserCheck aria-hidden className="size-4" />}
        >
          Reactivate
        </Button>
      ) : null}
    </>
  );

  return (
    <div className="space-y-6">
      <PageHeading
        title={
          <span className="flex flex-wrap items-center gap-3">
            <span className="break-all">{user.displayName}</span>
            <StatusBadge tone={status?.tone}>{status?.label ?? user.status}</StatusBadge>
          </span>
        }
        description={<span className="break-all">{user.email}</span>}
        actions={canManage ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      />

      {isSelf ? (
        <Alert tone="info" title="This is your own account">
          Administrative changes to your own account, including your roles, must be made by another
          administrator.
        </Alert>
      ) : null}
      {notice ? (
        <Alert tone={notice.tone} title={notice.title}>
          {notice.body}
        </Alert>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2">
        <AccountCard user={user} />
        <SecurityCard
          user={user}
          canManage={canRecover}
          recoveryNote={
            canManage && linkedRecoveryBlocked
              ? 'This account belongs to a person on record. Resetting its password or two-step verification, or reactivating it, also needs permission to read protected personal details. Ask an HR officer or an Owner.'
              : null
          }
          onResetPassword={() => setOpen('reset-password')}
          onResetMfa={() => setOpen('reset-mfa')}
        />
      </div>

      <RolesCard
        user={user}
        now={detail.loadedAt}
        canAssign={canAssign}
        onGrant={() => setOpen('grant')}
        onRevoke={(grant) => setOpen({ revokeGrant: grant })}
      />

      {user.grants ? (
        <GrantHistoryCard grants={user.grants} selfId={session.userId} now={detail.loadedAt} />
      ) : null}

      {canManage ? (
        <SessionsCard
          key={sessionsNonce}
          userId={user.id}
          onRevoke={(sessionId) => setOpen({ revokeSession: sessionId })}
          onRevokeAll={() => setOpen('revoke-all')}
        />
      ) : null}

      {/* ---- Dialogs ---- */}
      {canManage ? (
        <EditNameDialog
          key={user.version}
          user={user}
          open={open === 'edit'}
          onClose={() => setOpen(null)}
          onReload={detail.reload}
          onSaved={() => changed({ tone: 'success', title: 'Changes saved' })}
        />
      ) : null}

      <ReasonDialog
        open={open === 'deactivate'}
        onClose={() => setOpen(null)}
        title={`Deactivate ${user.displayName}?`}
        confirmLabel="Deactivate account"
        onConfirm={async (reason) => {
          const res = await post(
            `/users/${user.id}/deactivate`,
            { reason },
            deactivateUserResponseSchema,
          );
          changed({
            tone: 'success',
            title: 'Account deactivated',
            body: `Ended ${res.ended.signedOut} active session(s), revoked ${res.ended.grants} role grant(s), ${res.ended.invitations} pending invitation(s) and ${res.ended.passwordResets} reset link(s).`,
          });
        }}
      >
        <Alert tone="warning" title="What happens">
          <ul className="list-disc space-y-1 pl-4">
            <li>The person is signed out everywhere and can no longer sign in.</li>
            <li>All of their role grants are revoked. History is kept.</li>
            <li>Pending invitation and password-reset links stop working.</li>
            <li>Reactivating later does not restore any role.</li>
          </ul>
        </Alert>
      </ReasonDialog>

      <ReasonDialog
        open={open === 'reactivate'}
        onClose={() => setOpen(null)}
        title={`Reactivate ${user.displayName}?`}
        confirmLabel="Reactivate account"
        tone="primary"
        identityVerification={linked}
        onConfirm={async (reason, verification) => {
          const res = await post(
            `/users/${user.id}/reactivate`,
            { reason, ...(verification ? { identityVerification: verification } : {}) },
            reactivateUserResponseSchema,
          );
          changed({
            tone: 'success',
            title: 'Account reactivated',
            body: 'The account has no roles. Assign roles once the person has set a new password.',
          });
          setLink({
            title: 'Account reactivated',
            issued: { reset: res.reset, delivery: res.delivery, resetUrl: res.resetUrl },
            recipient: user.displayName,
          });
        }}
      >
        <Alert tone="info" title="What happens">
          <ul className="list-disc space-y-1 pl-4">
            <li>The account becomes active, but the old password never works again.</li>
            <li>You get a one-time link for the person to set a new password.</li>
            <li>No roles are restored. Assign roles again afterwards if appropriate.</li>
          </ul>
        </Alert>
      </ReasonDialog>

      <ReasonDialog
        open={open === 'reset-password'}
        onClose={() => setOpen(null)}
        title={`Reset the password of ${user.displayName}?`}
        confirmLabel="Create reset link"
        tone="primary"
        identityVerification={linked}
        onConfirm={async (reason, verification) => {
          const res = await post(
            '/password-resets',
            {
              userId: user.id,
              reason,
              ...(verification ? { identityVerification: verification } : {}),
            },
            passwordResetIssuedResponseSchema,
          );
          changed();
          setLink({
            title: 'Password reset link created',
            issued: res,
            recipient: user.displayName,
          });
        }}
      >
        <Alert tone="warning" title="What happens immediately">
          <ul className="list-disc space-y-1 pl-4">
            <li>Their current password stops working straight away.</li>
            <li>They are signed out of every session.</li>
            <li>
              You get a one-time link for them to choose a new password. Until they use it, they
              cannot sign in.
            </li>
            <li>
              {user.mfa.enrolled
                ? 'Two-step verification stays set up: after choosing a new password they still sign in with Google Authenticator.'
                : 'Two-step verification is not changed.'}
            </li>
          </ul>
        </Alert>
      </ReasonDialog>

      <ReasonDialog
        open={open === 'reset-mfa'}
        onClose={() => setOpen(null)}
        title={`Reset two-step verification for ${user.displayName}?`}
        confirmLabel="Reset two-step verification"
        identityVerification={linked}
        onConfirm={async (reason, verification) => {
          const res = await post(
            `/users/${user.id}/mfa/reset`,
            { reason, ...(verification ? { identityVerification: verification } : {}) },
            adminMfaResetResponseSchema,
          );
          changed({
            tone: 'success',
            title: 'Two-step verification reset',
            body: res.enrollmentRequired
              ? 'They must set up Google Authenticator again at their next sign-in.'
              : 'Two-step verification is now off for this account.',
          });
        }}
      >
        <Alert tone="warning" title="Use only when the person has lost access">
          <ul className="list-disc space-y-1 pl-4">
            <li>
              Removes their Google Authenticator setup and recovery codes, and signs them out
              everywhere.
            </li>
            <li>Their password does not change.</li>
            <li>
              Confirm the person’s identity first. The same administrator cannot reset both their
              password and their two-step verification within 24 hours.
            </li>
          </ul>
        </Alert>
      </ReasonDialog>

      <GrantRoleDialog
        user={user}
        open={open === 'grant'}
        onClose={() => setOpen(null)}
        onGranted={(grant) => changed({ tone: 'success', title: `${grant.roleName} assigned` })}
      />

      {open && typeof open === 'object' && 'revokeGrant' in open ? (
        <ReasonDialog
          open
          onClose={() => setOpen(null)}
          title={`Revoke ${open.revokeGrant.roleName}?`}
          description={`${user.displayName} · ${grantScopeText(open.revokeGrant, (s) => SCOPE_LABEL[s])}`}
          confirmLabel="Revoke role"
          onConfirm={async (reason) => {
            const grant = await post(
              `/access/grants/${open.revokeGrant.id}/revoke`,
              { reason },
              grantSchema,
            );
            changed({ tone: 'success', title: `${grant.roleName} revoked` });
          }}
        >
          <Alert tone="warning">
            The person loses this role’s permissions on their next request. The grant stays in the
            history.
            {open.revokeGrant.roleKey === 'OWNER'
              ? ' IOK HRMS always keeps at least one active Owner.'
              : ''}
          </Alert>
        </ReasonDialog>
      ) : null}

      {open && typeof open === 'object' && 'revokeSession' in open ? (
        <ReasonDialog
          open
          onClose={() => setOpen(null)}
          title="Sign out this session?"
          confirmLabel="Sign out session"
          onConfirm={async (reason) => {
            await post(
              `/users/${user.id}/sessions/${open.revokeSession}/revoke`,
              { reason },
              adminSessionSchema,
            );
            changed({ tone: 'success', title: 'Session signed out' });
          }}
        >
          <p className="text-sm text-ink-muted">The device is signed out on its next request.</p>
        </ReasonDialog>
      ) : null}

      <ReasonDialog
        open={open === 'revoke-all'}
        onClose={() => setOpen(null)}
        title="Sign out all sessions?"
        confirmLabel="Sign out everywhere"
        onConfirm={async (reason) => {
          const res = await post(
            `/users/${user.id}/sessions/revoke-all`,
            { reason },
            revokeUserSessionsResponseSchema,
          );
          changed({ tone: 'success', title: `Signed out ${res.revokedCount} session(s)` });
        }}
      >
        <p className="text-sm text-ink-muted">
          Every device signed in to this account is signed out on its next request.
        </p>
      </ReasonDialog>

      {link ? (
        <Dialog
          open
          onClose={() => setLink(null)}
          title={link.title}
          description={`${user.displayName} · ${user.email}`}
          footer={<Button onClick={() => setLink(null)}>Done</Button>}
        >
          <OneTimeLinkResult
            kind="reset"
            delivery={link.issued.delivery}
            url={link.issued.resetUrl}
            expiresAt={link.issued.reset.expiresAt}
            recipient={link.recipient}
          />
        </Dialog>
      ) : null}
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 py-2.5 first:pt-0 last:pb-0 sm:grid-cols-[11rem_1fr]">
      <dt className="text-ink-muted">{label}</dt>
      <dd className="min-w-0 break-words text-ink">{children}</dd>
    </div>
  );
}

function AccountCard({ user }: { user: UserDetail }) {
  return (
    <Card>
      <CardHeader title="Account" />
      <CardBody>
        <dl className="divide-y divide-line text-sm">
          <Row label="Display name">{user.displayName}</Row>
          <Row label="Email">
            <span className="break-all">{user.email}</span>
          </Row>
          <Row label="Status">{USER_STATUS[user.status]?.label ?? user.status}</Row>
          <Row label="Password">
            {CREDENTIAL_STATE[user.credentialState] ?? user.credentialState}
          </Row>
          <Row label="Created">{formatDateTime(user.createdAt)}</Row>
          <Row label="Activated">
            {user.activatedAt ? formatDateTime(user.activatedAt) : 'Not by invitation'}
          </Row>
          <Row label="Last sign-in">
            {user.lastLoginAt ? formatDateTime(user.lastLoginAt) : 'Never'}
          </Row>
          {user.lockedUntil ? (
            <Row label="Sign-in locked until">{formatDateTime(user.lockedUntil)}</Row>
          ) : null}
          {user.pendingInvitation ? (
            <Row label="Invitation">
              {user.pendingInvitation.expired
                ? `Expired ${formatDateTime(user.pendingInvitation.expiresAt)}. Reissue it from Invitations.`
                : `Pending, expires ${formatDateTime(user.pendingInvitation.expiresAt)}`}
            </Row>
          ) : null}
        </dl>
      </CardBody>
    </Card>
  );
}

function SecurityCard({
  user,
  canManage,
  recoveryNote,
  onResetPassword,
  onResetMfa,
}: {
  user: UserDetail;
  canManage: boolean;
  recoveryNote: string | null;
  onResetPassword: () => void;
  onResetMfa: () => void;
}) {
  const { mfa } = user;
  return (
    <Card>
      <CardHeader
        title="Sign-in security"
        description="Google Authenticator is IOK HRMS’s two-step verification app."
        action={<ShieldCheck aria-hidden className="size-5 text-brand-600" />}
      />
      <CardBody className="space-y-4">
        <dl className="divide-y divide-line text-sm">
          <Row label="Two-step verification">
            <span className="flex flex-wrap items-center gap-2">
              <StatusBadge tone={mfa.enrolled ? 'success' : mfa.required ? 'warning' : 'neutral'}>
                {mfa.enrolled ? 'On' : mfa.required ? 'Required, not set up' : 'Off (optional)'}
              </StatusBadge>
              {mfa.required ? <span className="text-ink-muted">Required by roles</span> : null}
            </span>
          </Row>
          {mfa.enrolled && mfa.enrolledAt ? (
            <Row label="Set up">{formatDateTime(mfa.enrolledAt)}</Row>
          ) : null}
          {mfa.enrolled ? (
            <Row label="Recovery codes left">{`${mfa.recoveryCodesRemaining} of 10`}</Row>
          ) : null}
        </dl>
        {recoveryNote ? (
          <p className="border-t border-line pt-4 text-sm text-ink-muted">{recoveryNote}</p>
        ) : null}
        {canManage && user.status === 'ACTIVE' ? (
          <div className="flex flex-wrap gap-2 border-t border-line pt-4">
            <Button
              variant="secondary"
              onClick={onResetPassword}
              icon={<KeyRound aria-hidden className="size-4" />}
            >
              Reset password
            </Button>
            {mfa.enrolled ? (
              <Button
                variant="secondary"
                onClick={onResetMfa}
                icon={<RotateCcw aria-hidden className="size-4" />}
              >
                Reset two-step verification
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}

function RolesCard({
  user,
  now,
  canAssign,
  onGrant,
  onRevoke,
}: {
  user: UserDetail;
  /** When the account was loaded: grant states are as of then. */
  now: number;
  canAssign: boolean;
  onGrant: () => void;
  onRevoke: (grant: Grant) => void;
}) {
  const current = user.grants ? user.grants.filter((g) => grantState(g, now).current) : null;
  const active = user.effectivePermissions.filter((p) => !isReserved(p.key));
  // Reserved permissions in module order (Workforce, Scheduling, Attendance, …).
  const groupIndex = (key: string) => RESOURCE_GROUPS.findIndex((g) => g.label === groupOf(key));
  const reserved = user.effectivePermissions
    .filter((p) => isReserved(p.key))
    .sort((a, b) => groupIndex(a.key) - groupIndex(b.key) || a.key.localeCompare(b.key));
  const groups = RESOURCE_GROUPS.map((group) => ({
    label: group.label,
    items: active.filter((p) => groupOf(p.key) === group.label),
  })).filter((g) => g.items.length > 0);

  return (
    <Card>
      <CardHeader
        title="Roles and access"
        description="Roles currently granted, and what they allow."
        action={
          canAssign && user.status === 'ACTIVE' ? (
            <Button
              variant="secondary"
              onClick={onGrant}
              icon={<ShieldPlus aria-hidden className="size-4" />}
            >
              Assign role
            </Button>
          ) : null
        }
      />
      <CardBody className="space-y-5">
        {current ? (
          current.length === 0 ? (
            <p className="text-sm text-ink-muted">No current roles.</p>
          ) : (
            <ul className="divide-y divide-line rounded-control border border-line">
              {current.map((grant) => (
                <li
                  key={grant.id}
                  className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-ink">{grant.roleName}</p>
                    <p className="text-sm text-ink-muted">
                      {grantScopeText(grant, (s) => SCOPE_LABEL[s])} · since{' '}
                      {formatDateTime(grant.validFrom)}
                      {grant.validUntil ? ` · ends ${formatDateTime(grant.validUntil)}` : ''}
                    </p>
                  </div>
                  {canAssign ? (
                    <Button
                      variant="ghost"
                      className="self-start sm:self-auto"
                      onClick={() => onRevoke(grant)}
                    >
                      Revoke
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )
        ) : user.roles.length === 0 ? (
          <p className="text-sm text-ink-muted">No current roles.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {user.roles.map((r) => (
              <li key={r.grantId} className="max-w-full">
                <StatusBadge tone="info" wrap>
                  {r.roleName} · {SCOPE_SHORT[r.scopeType]}
                </StatusBadge>
              </li>
            ))}
          </ul>
        )}

        <div>
          <h3 className="text-sm font-semibold text-ink">Active now</h3>
          <p className="mb-2 text-sm text-ink-muted">What this account can do in IOK HRMS today.</p>
          {groups.length === 0 ? (
            <p className="text-sm text-ink-muted">
              {user.status !== 'ACTIVE'
                ? 'Nothing while the account is not active.'
                : 'Nothing yet: none of its permissions are used by a built module.'}
            </p>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              {groups.map((group) => (
                <div key={group.label}>
                  <p className="mb-1 text-xs font-medium tracking-wide text-ink-subtle uppercase">
                    {group.label}
                  </p>
                  <ul className="space-y-1 text-sm">
                    {group.items.map((p) => (
                      <li key={p.key} className="flex flex-wrap items-baseline gap-x-2">
                        <span className="text-ink">{permissionDescription(p.key, true)}</span>
                        <span className="text-xs text-ink-subtle">
                          {p.scopes.map((s) => SCOPE_SHORT[s]).join(', ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>

        {reserved.length > 0 ? (
          <div className="rounded-control border border-dashed border-line-strong bg-surface-muted px-4 py-3">
            <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
              Reserved for later modules
              <StatusBadge tone="info">No access yet</StatusBadge>
            </h3>
            <p className="mt-1 mb-2 text-sm text-ink-muted">
              Included in this account’s roles, but they give no access until the module that uses
              them is built.
            </p>
            <ul className="space-y-1 text-sm">
              {reserved.map((p) => (
                <li key={p.key} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-ink-muted">{permissionDescription(p.key, true)}</span>
                  <span className="text-xs text-ink-subtle">{permissionModule(p.key)}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}

function GrantHistoryCard({
  grants,
  selfId,
  now,
}: {
  grants: readonly Grant[];
  selfId: string;
  now: number;
}) {
  return (
    <Card>
      <CardHeader
        title="Role history"
        description="Every grant, newest first, including revoked ones."
      />
      {grants.length === 0 ? (
        <CardBody>
          <p className="text-sm text-ink-muted">No role has been granted to this account.</p>
        </CardBody>
      ) : (
        <ul className="divide-y divide-line">
          {grants.map((grant) => {
            const state = grantState(grant, now);
            return (
              <li
                key={grant.id}
                className="flex flex-col gap-1 px-5 py-3 text-sm sm:flex-row sm:items-center sm:gap-4"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-ink">
                    {grant.roleName}{' '}
                    <span className="font-normal text-ink-muted">
                      ·{' '}
                      {grant.scopeLabel
                        ? grantScopeText(grant, (s) => SCOPE_SHORT[s])
                        : SCOPE_SHORT[grant.scopeType]}
                    </span>
                  </p>
                  <p className="text-ink-muted">
                    Granted {formatDateTime(grant.grantedAt)}
                    {grant.grantedById === selfId ? ' by you' : ''}
                    {grant.validUntil ? ` · until ${formatDateTime(grant.validUntil)}` : ''}
                    {grant.revokedAt ? ` · ended ${formatDateTime(grant.revokedAt)}` : ''}
                  </p>
                </div>
                <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function SessionsCard({
  userId,
  onRevoke,
  onRevokeAll,
}: {
  userId: string;
  onRevoke: (sessionId: string) => void;
  onRevokeAll: () => void;
}) {
  const sessions = useApiQuery(`/users/${userId}/sessions`, adminSessionListResponseSchema);
  const active = sessions.data?.sessions.filter((s) => s.state === 'ACTIVE') ?? [];
  return (
    <Card>
      <CardHeader
        title="Sessions"
        description="Recent sign-ins. Session secrets are never shown."
        action={
          active.length > 0 ? (
            <Button variant="secondary" className="shrink-0" onClick={onRevokeAll}>
              Sign out all
            </Button>
          ) : null
        }
      />
      {sessions.error ? (
        <CardBody>
          {sessions.error.status === 403 ? (
            <Alert tone="info">Your roles do not let you manage this account’s sessions.</Alert>
          ) : (
            <ApiErrorAlert error={sessions.error} title="Sessions could not be loaded" />
          )}
        </CardBody>
      ) : !sessions.data ? (
        <CardBody>
          <Spinner label="Loading sessions" />
        </CardBody>
      ) : sessions.data.sessions.length === 0 ? (
        <EmptyState
          icon={<MonitorSmartphone aria-hidden className="size-8" />}
          title="No sessions yet"
        />
      ) : (
        <ul className="divide-y divide-line">
          {sessions.data.sessions.slice(0, 10).map((s) => (
            <li
              key={s.id}
              className="flex flex-col gap-2 px-5 py-3 text-sm sm:flex-row sm:items-center sm:gap-4"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-ink" title={s.userAgent ?? undefined}>
                  {describeAgent(s.userAgent)}
                  {s.approximateIp ? (
                    <span className="text-ink-muted"> · {s.approximateIp}</span>
                  ) : null}
                </p>
                <p className="text-ink-muted">
                  Signed in {formatDateTime(s.createdAt)} · last active{' '}
                  {formatDateTime(s.lastSeenAt)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge tone={s.state === 'ACTIVE' ? 'success' : 'neutral'}>
                  {s.state === 'ACTIVE'
                    ? 'Active'
                    : s.state === 'REVOKED'
                      ? 'Signed out'
                      : 'Expired'}
                </StatusBadge>
                {s.state === 'ACTIVE' ? (
                  <Button variant="ghost" onClick={() => onRevoke(s.id)}>
                    Sign out
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** A readable device description from the user agent (display only). */
function describeAgent(agent: string | null): string {
  if (!agent) return 'Unknown device';
  const browser = /Edg\//.test(agent)
    ? 'Edge'
    : /Chrome\//.test(agent)
      ? 'Chrome'
      : /Firefox\//.test(agent)
        ? 'Firefox'
        : /Safari\//.test(agent)
          ? 'Safari'
          : null;
  const os = /iPhone|iPad/.test(agent)
    ? 'iOS'
    : /Android/.test(agent)
      ? 'Android'
      : /Mac OS X/.test(agent)
        ? 'macOS'
        : /Windows/.test(agent)
          ? 'Windows'
          : /Linux/.test(agent)
            ? 'Linux'
            : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? agent.slice(0, 60);
}
