'use client';

import {
  ENGAGEMENT_KINDS,
  PEOPLE_PAGE_SIZE_MAX,
  PERSON_STATUSES,
  type PersonSummary,
  personListResponseSchema,
} from '@iok/contracts';
import { Link2, RefreshCw, Search, UserPlus, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Pagination } from '@/components/ui/pagination';
import { Select } from '@/components/ui/select';
import { ENGAGEMENT_KIND, PERSON_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { optionsOf, useOrganizationReference } from './reference';
import { PersonStatusBadge, PhaseBadge } from './ui';

const PAGE_SIZE = Math.min(25, PEOPLE_PAGE_SIZE_MAX);
const SORTS = [
  { value: 'name:asc', label: 'Name (A–Z)' },
  { value: 'name:desc', label: 'Name (Z–A)' },
  { value: 'createdAt:desc', label: 'Newest first' },
  { value: 'createdAt:asc', label: 'Oldest first' },
] as const;
/** Filters held in the URL (the exact `GET /people` query fields; nothing deferred). */
const FILTERS = [
  'q',
  'status',
  'programId',
  'positionId',
  'workLocationId',
  'engagementKind',
  'hasAccount',
  'hasEmployeeId',
] as const;

/**
 * The workforce directory: server-side search, filters, sorting and paging (`GET /people`).
 * Only Persons the caller may see are ever returned or counted by the API; nothing is fetched
 * to be hidden afterwards. Filters live in the URL (bookmarkable, Back works).
 */
export function WorkforceDirectory() {
  const { perms } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const reference = useOrganizationReference();
  const values = Object.fromEntries(FILTERS.map((f) => [f, params.get(f) ?? ''])) as Record<
    (typeof FILTERS)[number],
    string
  >;
  const sort = params.get('sort') ?? 'name:asc';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const [search, setSearch] = useState(values.q);

  // Recomputed from the URL each render; an unchanged string does not refetch.
  const path = (() => {
    const [field, order] = sort.split(':');
    return `/people${queryString({
      ...values,
      status: values.status || undefined,
      sort: field === 'createdAt' ? 'createdAt' : 'name',
      order: order === 'desc' ? 'desc' : 'asc',
      page,
      pageSize: PAGE_SIZE,
    })}`;
  })();
  const list = useApiQuery(path, personListResponseSchema);

  function update(changes: Record<string, string>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (!('page' in changes)) next.delete('page');
    router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
  }

  useEffect(() => {
    const value = search.trim();
    if (value === values.q) return;
    const timer = setTimeout(() => update({ q: value }), 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const filtered = FILTERS.some((f) => values[f]);
  const canCreate = perms.hasOrg('workforce.manage');

  return (
    <div className="space-y-6">
      <PageHeading
        title="Workforce directory"
        description="Everyone IOK works with: staff, temporary workers and volunteers, with or without an account."
        actions={
          canCreate ? (
            <Link
              href="/workforce/new"
              className="inline-flex min-h-11 items-center gap-2 rounded-control bg-brand-600 px-4 text-sm font-medium text-white hover:bg-brand-700"
            >
              <UserPlus aria-hidden className="size-4" />
              Add person
            </Link>
          ) : null
        }
      />
      <Card>
        <form
          role="search"
          aria-label="Filter the directory"
          onSubmit={(e) => {
            e.preventDefault();
            update({ q: search.trim() });
          }}
          className="grid gap-3 border-b border-line p-4 sm:grid-cols-2 lg:grid-cols-4"
        >
          <Field
            label="Search"
            type="search"
            placeholder="Name, work email or employee ID"
            value={search}
            maxLength={100}
            onChange={(e) => setSearch(e.target.value)}
            trailing={<Search aria-hidden className="mr-2 size-4 text-ink-subtle" />}
          />
          <Select
            label="Status"
            value={values.status}
            onChange={(e) => update({ status: e.target.value })}
            options={[
              { value: '', label: 'Active (default)' },
              ...PERSON_STATUSES.map((s) => ({ value: s, label: PERSON_STATUS[s]?.label ?? s })),
            ]}
          />
          <Select
            label="Engagement"
            value={values.engagementKind}
            onChange={(e) => update({ engagementKind: e.target.value })}
            options={[
              { value: '', label: 'Any engagement' },
              ...ENGAGEMENT_KINDS.map((k) => ({ value: k, label: ENGAGEMENT_KIND[k]?.label ?? k })),
            ]}
          />
          <Select
            label="Account"
            value={values.hasAccount}
            onChange={(e) => update({ hasAccount: e.target.value })}
            options={[
              { value: '', label: 'With or without' },
              { value: 'true', label: 'Linked account' },
              { value: 'false', label: 'No linked account' },
            ]}
          />
          <Select
            label="Employee ID"
            value={values.hasEmployeeId}
            onChange={(e) => update({ hasEmployeeId: e.target.value })}
            options={[
              { value: '', label: 'With or without' },
              { value: 'true', label: 'Has an employee ID' },
              { value: 'false', label: 'No employee ID (needs one)' },
            ]}
          />
          {reference.available ? (
            <>
              <Select
                label="Program"
                value={values.programId}
                onChange={(e) => update({ programId: e.target.value })}
                options={optionsOf(reference.data?.programs, 'Any program')}
              />
              <Select
                label="Position"
                value={values.positionId}
                onChange={(e) => update({ positionId: e.target.value })}
                options={optionsOf(reference.data?.positions, 'Any position')}
              />
              <Select
                label="Work location"
                value={values.workLocationId}
                onChange={(e) => update({ workLocationId: e.target.value })}
                options={optionsOf(reference.data?.workLocations, 'Any location')}
              />
            </>
          ) : null}
          <Select
            label="Sort by"
            value={sort}
            onChange={(e) => update({ sort: e.target.value === 'name:asc' ? '' : e.target.value })}
            options={SORTS.map((s) => ({ value: s.value, label: s.label }))}
          />
          <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-4">
            <Button
              variant="secondary"
              onClick={list.reload}
              icon={<RefreshCw aria-hidden className="size-4" />}
            >
              Refresh
            </Button>
            {filtered ? (
              <Button
                variant="ghost"
                onClick={() => {
                  setSearch('');
                  router.replace(pathname);
                }}
              >
                Clear filters
              </Button>
            ) : null}
          </div>
        </form>

        {list.error ? (
          <div className="space-y-3 p-4">
            <ApiErrorAlert error={list.error} title="The directory could not be loaded" />
            <Button variant="secondary" onClick={list.reload}>
              Try again
            </Button>
          </div>
        ) : list.data === null ? (
          <div className="p-6">
            <Spinner label="Loading the directory" />
          </div>
        ) : list.data.items.length === 0 ? (
          <EmptyState
            icon={<Users aria-hidden className="size-6" />}
            title={filtered ? 'No one matches these filters' : 'No people yet'}
          >
            {filtered
              ? 'Try a different search or clear the filters.'
              : canCreate
                ? 'Add the first person with “Add person”.'
                : 'No one is in the directory yet.'}
          </EmptyState>
        ) : (
          <div
            aria-busy={list.loading || undefined}
            className={list.loading ? 'opacity-60 transition-opacity' : undefined}
          >
            <table className="hidden w-full text-left text-sm md:table">
              <caption className="sr-only">
                People, page {list.data.page} ({list.data.total} in total)
              </caption>
              <thead className="border-b border-line bg-surface-muted text-xs font-medium tracking-wide text-ink-muted uppercase">
                <tr>
                  <th scope="col" className="px-4 py-3">
                    Name
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Employee ID
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Status
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Work email
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Current and upcoming assignments
                  </th>
                  <th scope="col" className="px-4 py-3">
                    Account
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {list.data.items.map((person) => (
                  <tr key={person.id} className="hover:bg-surface-muted">
                    <td className="px-4 py-3 align-top">
                      <PersonLink person={person} />
                    </td>
                    <td className="px-4 py-3 align-top">
                      <EmployeeIdCell employeeId={person.employeeId} />
                    </td>
                    <td className="px-4 py-3 align-top">
                      <PersonStatusBadge status={person.status} />
                    </td>
                    <td className="px-4 py-3 align-top break-all text-ink-muted">
                      {person.primaryWorkEmail ?? '—'}
                    </td>
                    <td className="px-4 py-3 align-top">
                      <AssignmentSummary person={person} />
                    </td>
                    <td className="px-4 py-3 align-top">
                      <AccountBadge linked={person.hasAccount} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="divide-y divide-line md:hidden" aria-label="People">
              {list.data.items.map((person) => (
                <li key={person.id} className="space-y-2 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <PersonLink person={person} />
                    <PersonStatusBadge status={person.status} />
                    <AccountBadge linked={person.hasAccount} />
                  </div>
                  <p className="text-sm">
                    <span className="text-ink-muted">Employee ID: </span>
                    <EmployeeIdCell employeeId={person.employeeId} />
                  </p>
                  {person.primaryWorkEmail ? (
                    <p className="text-sm break-all text-ink-muted">{person.primaryWorkEmail}</p>
                  ) : null}
                  <AssignmentSummary person={person} />
                </li>
              ))}
            </ul>
          </div>
        )}

        {list.data && list.data.total > 0 ? (
          <div className="border-t border-line p-4">
            <Pagination
              page={list.data.page}
              pageSize={list.data.pageSize}
              total={list.data.total}
              onPage={(p) => update({ page: p > 1 ? String(p) : '' })}
            />
          </div>
        ) : null}
      </Card>
      {!reference.available ? (
        <p className="text-xs text-ink-subtle">
          Program, position and location filters need access to the organization structure.
        </p>
      ) : null}
    </div>
  );
}

function PersonLink({ person }: { person: PersonSummary }) {
  return (
    <Link
      href={`/workforce/people/${person.id}`}
      className="font-medium break-words text-brand-700 hover:underline"
    >
      {person.displayName}
    </Link>
  );
}

/** The exact ID as entered (leading zeros kept); a legacy profile without one is called out. */
function EmployeeIdCell({ employeeId }: { employeeId: string | null }) {
  return employeeId ? (
    <span className="font-mono tabular-nums">{employeeId}</span>
  ) : (
    <StatusBadge tone="warning">No employee ID</StatusBadge>
  );
}

function AccountBadge({ linked }: { linked: boolean }) {
  return linked ? (
    <StatusBadge tone="info">
      <Link2 aria-hidden className="mr-1 size-3" />
      Linked
    </StatusBadge>
  ) : (
    <span className="text-sm text-ink-subtle">Not linked</span>
  );
}

/** Every current or upcoming assignment, each once (a Person row is never repeated). */
function AssignmentSummary({ person }: { person: PersonSummary }) {
  if (person.assignments.length === 0) {
    return <span className="text-sm text-ink-subtle">No current assignment</span>;
  }
  return (
    <ul className="space-y-1 text-sm">
      {person.assignments.map((a) => (
        <li key={a.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-ink">
            {a.program.name} · {a.position.title}
          </span>
          {a.phase !== 'CURRENT' ? <PhaseBadge phase={a.phase} /> : null}
        </li>
      ))}
    </ul>
  );
}
