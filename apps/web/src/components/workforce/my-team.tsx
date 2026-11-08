'use client';

import { personListResponseSchema } from '@iok/contracts';
import { Info, RefreshCw, Search, UsersRound } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { OversightSection } from '@/components/organization/oversight-section';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Pagination } from '@/components/ui/pagination';
import { Select } from '@/components/ui/select';
import { teamCoverage, teamViews } from '@/lib/team';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { PhaseBadge } from './ui';

const PAGE_SIZE = 25;

/**
 * My Team (Phase 2, Batch 2.9): the people a program manager or supervisor may see, with their
 * current and upcoming work. Every list comes from `GET /people`, filtered, counted and paged
 * in SQL by the API for the caller's grants (PROGRAM: people with current or upcoming work in
 * the program; ASSIGNED_PEOPLE: people the caller's linked Person supervises). Assignment
 * summaries are narrowed by the API to work the caller covers, so a worker's assignments in
 * other programs never appear. The browser never loads a wider list to filter it.
 */
export function MyTeam() {
  const { perms, roles } = useSession();
  const coverage = teamCoverage(roles);
  const views = teamViews(perms, coverage);
  const [view, setView] = useState(views[0]?.value ?? 'supervised');
  const [programId, setProgramId] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    const value = search.trim();
    if (value === q) return;
    const timer = setTimeout(() => {
      setQ(value);
      setPage(1);
    }, 350);
    return () => clearTimeout(timer);
  }, [search, q]);

  const list = useApiQuery(
    `/people${queryString({
      q: q || undefined,
      supervisedByMe: view === 'supervised' ? 'true' : undefined,
      programId: view === 'all' && programId ? programId : undefined,
      sort: 'name',
      page,
      pageSize: PAGE_SIZE,
    })}`,
    personListResponseSchema,
  );
  const filtered = Boolean(q) || (view === 'all' && Boolean(programId));

  return (
    <div className="space-y-6">
      <PageHeading
        title="My team"
        description="People your access covers, with their current and upcoming work."
      />
      <Card>
        <CardHeader title="What your access covers" />
        <CardBody className="space-y-3">
          {coverage.items.length === 0 ? (
            <p className="text-sm text-ink-muted">
              You have no program or supervisor access. People you supervise appear here once your
              account is linked to your personnel record.
            </p>
          ) : (
            <ul className="flex flex-wrap gap-2" aria-label="Your access">
              {coverage.items.map((c) => (
                <li key={c.key} className="max-w-full">
                  <StatusBadge tone={c.tone} wrap>
                    {c.label}
                  </StatusBadge>
                </li>
              ))}
            </ul>
          )}
          <p className="flex items-start gap-2 text-sm text-ink-muted">
            <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
            Program access covers people with current or upcoming work in that program, and only
            that work. Supervisor access covers the people your linked person currently supervises.
            Supervising or being named in program oversight gives no access by itself.
          </p>
        </CardBody>
      </Card>

      <Card>
        <form
          role="search"
          aria-label="Filter my team"
          onSubmit={(e) => {
            e.preventDefault();
            setQ(search.trim());
            setPage(1);
          }}
          className="grid gap-3 border-b border-line p-4 sm:grid-cols-2 lg:grid-cols-3"
        >
          <Field
            label="Search"
            type="search"
            placeholder="Name or work email"
            value={search}
            maxLength={100}
            onChange={(e) => setSearch(e.target.value)}
            trailing={<Search aria-hidden className="mr-2 size-4 text-ink-subtle" />}
          />
          {views.length > 1 ? (
            <Select
              label="Show"
              value={view}
              onChange={(e) => {
                setView(e.target.value as typeof view);
                setPage(1);
              }}
              options={views}
            />
          ) : null}
          {view === 'all' && coverage.programs.length > 1 ? (
            <Select
              label="Program"
              value={programId}
              onChange={(e) => {
                setProgramId(e.target.value);
                setPage(1);
              }}
              options={[
                { value: '', label: 'All my programs' },
                ...coverage.programs.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
          ) : null}
          <div className="flex items-end">
            <Button
              variant="secondary"
              onClick={list.reload}
              icon={<RefreshCw aria-hidden className="size-4" />}
            >
              Refresh
            </Button>
          </div>
        </form>
        <div className="p-4">
          {list.error ? (
            <div className="space-y-3">
              <ApiErrorAlert error={list.error} title="Your team could not be loaded" />
              <Button variant="secondary" onClick={list.reload}>
                Try again
              </Button>
            </div>
          ) : !list.data ? (
            <Spinner label="Loading your team" />
          ) : list.data.items.length === 0 ? (
            <EmptyState icon={<UsersRound aria-hidden className="size-8" />} title="No one to show">
              {filtered
                ? 'No one in your team matches these filters.'
                : view === 'supervised'
                  ? 'No one is currently supervised by your linked person, or your account is not linked to a personnel record.'
                  : 'Your access does not cover anyone with current or upcoming work right now.'}
            </EmptyState>
          ) : (
            <div className="space-y-4">
              <ul
                className="divide-y divide-line rounded-control border border-line"
                aria-busy={list.loading}
              >
                {list.data.items.map((p) => (
                  <li
                    key={p.id}
                    className="grid gap-2 px-4 py-3 transition-colors hover:bg-canvas sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:items-start sm:gap-4"
                  >
                    <div className="min-w-0">
                      <Link
                        href={`/workforce/people/${p.id}`}
                        className="font-medium break-words text-brand-700 hover:underline"
                      >
                        {p.displayName}
                      </Link>
                      {p.primaryWorkEmail ? (
                        <p className="text-sm break-all text-ink-muted">{p.primaryWorkEmail}</p>
                      ) : null}
                    </div>
                    {p.assignments.length === 0 ? (
                      <p className="text-sm text-ink-muted">
                        No current or upcoming work you can see.
                      </p>
                    ) : (
                      <ul className="space-y-1.5" aria-label={`${p.displayName}’s work`}>
                        {p.assignments.map((a) => (
                          <li key={a.id} className="flex flex-wrap items-center gap-2 text-sm">
                            <span className="text-ink">
                              {a.program.name} · {a.position.title}
                            </span>
                            <PhaseBadge phase={a.phase} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
              <Pagination
                page={list.data.page}
                pageSize={list.data.pageSize}
                total={list.data.total}
                onPage={setPage}
              />
            </div>
          )}
        </div>
      </Card>
      {/* Review M1: program oversight for the programs the caller covers (program pages need
          organisation-wide organization.read). Read-only here; the API lists it to
          workforce.read covering the program and names only Persons the caller may see. */}
      {coverage.programs.map((p) => (
        <OversightSection key={p.id} programId={p.id} programName={p.name} programActive={false} />
      ))}
    </div>
  );
}
