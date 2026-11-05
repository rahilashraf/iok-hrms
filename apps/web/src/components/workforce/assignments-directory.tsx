'use client';

import {
  ASSIGNMENT_KINDS,
  ASSIGNMENTS_PAGE_SIZE_MAX,
  type Assignment,
  assignmentListResponseSchema,
} from '@iok/contracts';
import { ClipboardList, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Pagination } from '@/components/ui/pagination';
import { Select } from '@/components/ui/select';
import { ASSIGNMENT_KIND } from '@/lib/labels';
import { useApiQuery } from '@/lib/use-api';
import { formatPeriod, queryString } from '@/lib/workforce';
import { optionsOf, useOrganizationReference } from './reference';
import { PhaseBadge } from './ui';

const PAGE_SIZE = Math.min(25, ASSIGNMENTS_PAGE_SIZE_MAX);
const FILTERS = ['programId', 'positionId', 'workLocationId', 'kind', 'phase'] as const;
const SORTS = [
  { value: 'startDate:asc', label: 'Start date (earliest)' },
  { value: 'startDate:desc', label: 'Start date (latest)' },
  { value: 'person:asc', label: 'Person (A–Z)' },
  { value: 'program:asc', label: 'Program (A–Z)' },
] as const;

/**
 * Engagements & assignments: the filterable assignment list (`GET /assignments`), current by
 * default. The API lists only assignments of Persons the caller may see, and filters and
 * counts on the server. Organization-wide readers only until program scopes exist (Batch 2.8).
 */
export function AssignmentsDirectory() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const reference = useOrganizationReference();
  const values = Object.fromEntries(FILTERS.map((f) => [f, params.get(f) ?? ''])) as Record<
    (typeof FILTERS)[number],
    string
  >;
  const sort = params.get('sort') ?? 'startDate:asc';
  const page = Math.max(1, Number(params.get('page')) || 1);

  // Recomputed from the URL each render; an unchanged string does not refetch.
  const path = (() => {
    const [field, order] = sort.split(':');
    return `/assignments${queryString({
      ...values,
      sort: field,
      order,
      page,
      pageSize: PAGE_SIZE,
    })}`;
  })();
  const list = useApiQuery(path, assignmentListResponseSchema);

  function update(changes: Record<string, string>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (!('page' in changes)) next.delete('page');
    router.replace(`${pathname}${next.size ? `?${next.toString()}` : ''}`, { scroll: false });
  }
  const filtered = FILTERS.some((f) => values[f]);

  return (
    <div className="space-y-6">
      <PageHeading
        title="Engagements & assignments"
        description="Who is assigned where. Open a person to manage their engagements and assignments."
      />
      <Card>
        <form
          role="search"
          aria-label="Filter assignments"
          onSubmit={(e) => e.preventDefault()}
          className="grid gap-3 border-b border-line p-4 sm:grid-cols-2 lg:grid-cols-3"
        >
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
            label="Kind"
            value={values.kind}
            onChange={(e) => update({ kind: e.target.value })}
            options={[
              { value: '', label: 'Any kind' },
              ...ASSIGNMENT_KINDS.map((k) => ({ value: k, label: ASSIGNMENT_KIND[k]?.label ?? k })),
            ]}
          />
          <Select
            label="Phase"
            value={values.phase}
            onChange={(e) => update({ phase: e.target.value })}
            options={[
              { value: '', label: 'Current (default)' },
              { value: 'upcoming', label: 'Upcoming' },
              { value: 'ended', label: 'Ended' },
            ]}
          />
          <Select
            label="Sort by"
            value={sort}
            onChange={(e) =>
              update({ sort: e.target.value === 'startDate:asc' ? '' : e.target.value })
            }
            options={SORTS.map((s) => ({ value: s.value, label: s.label }))}
          />
          <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-3">
            <Button
              variant="secondary"
              onClick={list.reload}
              icon={<RefreshCw aria-hidden className="size-4" />}
            >
              Refresh
            </Button>
            {filtered ? (
              <Button variant="ghost" onClick={() => router.replace(pathname)}>
                Clear filters
              </Button>
            ) : null}
          </div>
        </form>

        {list.error ? (
          <div className="space-y-3 p-4">
            <ApiErrorAlert error={list.error} title="The assignments could not be loaded" />
            <Button variant="secondary" onClick={list.reload}>
              Try again
            </Button>
          </div>
        ) : list.data === null ? (
          <div className="p-6">
            <Spinner label="Loading assignments" />
          </div>
        ) : list.data.items.length === 0 ? (
          <EmptyState
            icon={<ClipboardList aria-hidden className="size-6" />}
            title={filtered ? 'No assignments match these filters' : 'No current assignments'}
          >
            {filtered
              ? 'Try different filters.'
              : 'Assignments are added from a person’s profile, within an engagement.'}
          </EmptyState>
        ) : (
          <div
            aria-busy={list.loading || undefined}
            className={list.loading ? 'opacity-60 transition-opacity' : undefined}
          >
            <table className="hidden w-full text-left text-sm md:table">
              <caption className="sr-only">
                Assignments, page {list.data.page} ({list.data.total} in total)
              </caption>
              <thead className="border-b border-line bg-surface-muted text-xs font-medium tracking-wide text-ink-muted uppercase">
                <tr>
                  {['Person', 'Assignment', 'Work location', 'Dates', 'Phase'].map((h) => (
                    <th key={h} scope="col" className="px-4 py-3">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {list.data.items.map((a) => (
                  <tr key={a.id} className="hover:bg-surface-muted">
                    <td className="px-4 py-3 align-top">
                      <PersonLink assignment={a} />
                    </td>
                    <td className="px-4 py-3 align-top">
                      <span className="block text-ink">
                        {a.program.name} · {a.position.title}
                      </span>
                      <StatusBadge tone="neutral">{ASSIGNMENT_KIND[a.kind]?.label}</StatusBadge>
                    </td>
                    <td className="px-4 py-3 align-top text-ink-muted">
                      {a.workLocation?.name ?? '—'}
                    </td>
                    <td className="px-4 py-3 align-top">{formatPeriod(a.startDate, a.endDate)}</td>
                    <td className="px-4 py-3 align-top">
                      <PhaseBadge phase={a.phase} status={a.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="divide-y divide-line md:hidden" aria-label="Assignments">
              {list.data.items.map((a) => (
                <li key={a.id} className="space-y-1 px-4 py-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <PersonLink assignment={a} />
                    <PhaseBadge phase={a.phase} status={a.status} />
                  </div>
                  <p className="text-ink">
                    {a.program.name} · {a.position.title} · {ASSIGNMENT_KIND[a.kind]?.label}
                  </p>
                  <p className="text-ink-muted">
                    {formatPeriod(a.startDate, a.endDate)}
                    {a.workLocation ? ` · ${a.workLocation.name}` : ''}
                  </p>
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
    </div>
  );
}

function PersonLink({ assignment }: { assignment: Assignment }) {
  return (
    <Link
      href={`/workforce/people/${assignment.person.id}`}
      className="font-medium break-words text-brand-700 hover:underline"
    >
      {assignment.person.displayName}
    </Link>
  );
}
