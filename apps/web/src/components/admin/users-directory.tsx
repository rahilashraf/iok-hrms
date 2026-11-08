'use client';

import {
  roleListResponseSchema,
  USER_PAGE_SIZE_MAX,
  type UserListResponse,
  userListResponseSchema,
  USER_STATUSES,
} from '@iok/contracts';
import { ChevronRight, Search, UserPlus, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Pagination } from '@/components/ui/pagination';
import { Select } from '@/components/ui/select';
import { formatDateTime } from '@/lib/format';
import { SCOPE_SHORT, USER_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { InviteDialog } from './invite-dialog';

const PAGE_SIZE = 25;
const SORTS = [
  { value: 'displayName:asc', label: 'Name (A–Z)' },
  { value: 'displayName:desc', label: 'Name (Z–A)' },
  { value: 'email:asc', label: 'Email (A–Z)' },
  { value: 'lastLoginAt:desc', label: 'Most recent sign-in' },
  { value: 'createdAt:desc', label: 'Newest accounts' },
  { value: 'createdAt:asc', label: 'Oldest accounts' },
] as const;

/**
 * Organisation-wide user directory (`GET /users`). Search, filters, sort and page live in
 * the URL, so a view can be bookmarked and the Back button works.
 */
export function UsersDirectory() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const { perms } = useSession();
  const canInvite = perms.hasOrg('users.manage') && perms.hasOrg('roles.assign');
  const canFilterRoles = perms.hasOrg('roles.read');

  const q = params.get('q') ?? '';
  const status = params.get('status') ?? '';
  const roleId = params.get('roleId') ?? '';
  const sort = params.get('sort') ?? 'displayName:asc';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const [search, setSearch] = useState(q);
  const [inviting, setInviting] = useState(false);

  const apiPath = useMemo(() => {
    const [field, order] = sort.split(':');
    const query = new URLSearchParams({
      sort: field ?? 'displayName',
      order: order ?? 'asc',
      page: String(page),
      pageSize: String(Math.min(PAGE_SIZE, USER_PAGE_SIZE_MAX)),
    });
    if (q) query.set('q', q);
    if (status) query.set('status', status);
    if (roleId) query.set('roleId', roleId);
    return `/users?${query.toString()}`;
  }, [q, status, roleId, sort, page]);

  const users = useApiQuery(apiPath, userListResponseSchema);
  const roles = useApiQuery(canFilterRoles ? '/access/roles' : null, roleListResponseSchema);

  function update(changes: Record<string, string>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (!('page' in changes)) next.delete('page');
    router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
  }

  // Search as you type (debounced); the URL is the source of truth.
  useEffect(() => {
    const value = search.trim();
    if (value === q) return;
    const timer = setTimeout(() => update({ q: value }), 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const filtered = Boolean(q || status || roleId);

  return (
    <div className="space-y-6">
      <PageHeading
        title="Users"
        description="Accounts that can sign in to IOK HRMS. Workforce records arrive in Phase 2."
        actions={
          canInvite ? (
            <Button
              onClick={() => setInviting(true)}
              icon={<UserPlus aria-hidden className="size-4" />}
            >
              Invite user
            </Button>
          ) : null
        }
      />

      <Card>
        <form
          role="search"
          aria-label="Filter users"
          onSubmit={(e) => {
            e.preventDefault();
            update({ q: search.trim() });
          }}
          className="grid gap-3 border-b border-line p-4 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_1fr]"
        >
          <Field
            label="Search"
            type="search"
            placeholder="Name or email"
            value={search}
            maxLength={100}
            onChange={(e) => setSearch(e.target.value)}
            trailing={<Search aria-hidden className="mr-2 size-4 text-ink-subtle" />}
          />
          <Select
            label="Status"
            value={status}
            onChange={(e) => update({ status: e.target.value })}
            options={[
              { value: '', label: 'All statuses' },
              ...USER_STATUSES.map((s) => ({ value: s, label: USER_STATUS[s]?.label ?? s })),
            ]}
          />
          {canFilterRoles ? (
            <Select
              label="Role"
              value={roleId}
              onChange={(e) => update({ roleId: e.target.value })}
              options={[
                { value: '', label: 'All roles' },
                ...(roles.data?.roles ?? []).map((r) => ({ value: r.id, label: r.name })),
              ]}
            />
          ) : null}
          <Select
            label="Sort by"
            value={sort}
            onChange={(e) =>
              update({ sort: e.target.value === 'displayName:asc' ? '' : e.target.value })
            }
            options={SORTS.map((s) => ({ value: s.value, label: s.label }))}
          />
        </form>

        {users.error ? (
          <div className="space-y-3 p-4">
            <ApiErrorAlert error={users.error} title="Users could not be loaded" />
            <Button variant="secondary" onClick={users.reload}>
              Try again
            </Button>
          </div>
        ) : users.data === null ? (
          <div className="p-6">
            <Spinner label="Loading users" />
          </div>
        ) : users.data.users.length === 0 ? (
          <EmptyState
            icon={<Users aria-hidden className="size-8" />}
            title={filtered ? 'No users match these filters' : 'No users yet'}
            action={
              filtered ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setSearch('');
                    router.replace(pathname);
                  }}
                >
                  Clear filters
                </Button>
              ) : null
            }
          >
            {filtered ? 'Try a different search or filter.' : 'Invite people to give them access.'}
          </EmptyState>
        ) : (
          <UserRows data={users.data} busy={users.loading} />
        )}

        {users.data && users.data.total > 0 ? (
          <div className="border-t border-line p-4">
            <Pagination
              page={users.data.page}
              pageSize={users.data.pageSize}
              total={users.data.total}
              onPage={(p) => update({ page: p > 1 ? String(p) : '' })}
            />
          </div>
        ) : null}
      </Card>

      {canInvite ? (
        <InviteDialog open={inviting} onClose={() => setInviting(false)} onIssued={users.reload} />
      ) : null}
    </div>
  );
}

function RoleBadges({ roles }: { roles: UserListResponse['users'][number]['roles'] }) {
  if (roles.length === 0) return <span className="text-ink-subtle">No roles</span>;
  return (
    <span className="flex max-w-full flex-wrap gap-1">
      {roles.map((r) => (
        // Role names are free text and may be long: they wrap rather than overflow (WCAG 1.4.10).
        <StatusBadge key={r.grantId} tone="info" wrap>
          {r.roleName}
          {r.scopeType !== 'ORGANIZATION' ? ` · ${SCOPE_SHORT[r.scopeType]}` : ''}
        </StatusBadge>
      ))}
    </span>
  );
}

function UserRows({ data, busy }: { data: UserListResponse; busy: boolean }) {
  return (
    <div
      aria-busy={busy || undefined}
      className={busy ? 'opacity-60 transition-opacity' : undefined}
    >
      {/* Table from md up */}
      <table className="hidden w-full text-left text-sm md:table">
        <caption className="sr-only">Users</caption>
        <thead className="border-b border-line bg-surface-muted text-xs font-medium tracking-wide text-ink-muted uppercase">
          <tr>
            <th scope="col" className="px-4 py-3">
              Name
            </th>
            <th scope="col" className="px-4 py-3">
              Status
            </th>
            <th scope="col" className="px-4 py-3">
              Roles
            </th>
            <th scope="col" className="px-4 py-3">
              Last sign-in
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {data.users.map((user) => {
            const status = USER_STATUS[user.status];
            return (
              <tr key={user.id} className="hover:bg-surface-muted">
                <td className="px-4 py-3">
                  <Link
                    href={`/users/${user.id}`}
                    className="font-medium text-brand-700 hover:underline"
                  >
                    {user.displayName}
                  </Link>
                  <span className="block break-all text-ink-muted">{user.email}</span>
                </td>
                <td className="px-4 py-3">
                  <StatusBadge tone={status?.tone}>{status?.label ?? user.status}</StatusBadge>
                </td>
                <td className="px-4 py-3">
                  <RoleBadges roles={user.roles} />
                </td>
                <td className="px-4 py-3 whitespace-nowrap text-ink-muted">
                  {user.lastLoginAt ? formatDateTime(user.lastLoginAt) : 'Never'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {/* Stacked cards on small screens */}
      <ul className="divide-y divide-line md:hidden">
        {data.users.map((user) => {
          const status = USER_STATUS[user.status];
          return (
            <li key={user.id}>
              <Link
                href={`/users/${user.id}`}
                className="flex items-start gap-3 px-4 py-3 hover:bg-surface-muted"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-brand-700">{user.displayName}</span>
                    <StatusBadge tone={status?.tone}>{status?.label ?? user.status}</StatusBadge>
                  </div>
                  <p className="text-sm break-all text-ink-muted">{user.email}</p>
                  <div className="text-sm">
                    <RoleBadges roles={user.roles} />
                  </div>
                  <p className="text-xs text-ink-subtle">
                    Last sign-in: {user.lastLoginAt ? formatDateTime(user.lastLoginAt) : 'Never'}
                  </p>
                </div>
                <ChevronRight aria-hidden className="mt-1 size-4 shrink-0 text-ink-subtle" />
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
