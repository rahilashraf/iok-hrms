'use client';

import { ORGANIZATION_PAGE_SIZE_MAX, RECORD_STATUSES } from '@iok/contracts';
import { Search } from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import type { z } from 'zod';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, Spinner } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Pagination } from '@/components/ui/pagination';
import { Select } from '@/components/ui/select';
import { RECORD_STATUS } from '@/lib/labels';
import { useApiQuery } from '@/lib/use-api';

const PAGE_SIZE = 25;
const SORTS = [
  { value: 'name:asc', label: 'Name (A–Z)' },
  { value: 'name:desc', label: 'Name (Z–A)' },
  { value: 'createdAt:desc', label: 'Newest first' },
  { value: 'createdAt:asc', label: 'Oldest first' },
] as const;

export interface Column<T> {
  readonly header: string;
  readonly cell: (item: T) => ReactNode;
  /** Visually hidden header (e.g. an actions column). */
  readonly srOnlyHeader?: boolean;
}

interface Page<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

/**
 * Searchable, filterable, sortable and paginated list of one organization record type
 * (programs, positions, work locations). Search, status, sort and page live in the URL, so
 * a view can be bookmarked and the Back button works. A table from 768 px, cards below.
 */
export function ManagementList<T extends { id: string }>({
  label,
  apiPath,
  schema,
  searchPlaceholder,
  columns,
  card,
  emptyTitle,
  emptyText,
  emptyAction,
  refreshKey = 0,
}: {
  /** Plural, lower case: "programs". */
  label: string;
  apiPath: string;
  schema: z.ZodType<Page<T>>;
  searchPlaceholder: string;
  columns: readonly Column<T>[];
  /** Compact card for small screens. */
  card: (item: T) => ReactNode;
  emptyTitle: string;
  emptyText: ReactNode;
  emptyAction?: ReactNode;
  /** Change to reload (after a create or an action). */
  refreshKey?: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const q = params.get('q') ?? '';
  const status = params.get('status') ?? '';
  const sort = params.get('sort') ?? 'name:asc';
  const page = Math.max(1, Number(params.get('page')) || 1);
  const [search, setSearch] = useState(q);

  const path = useMemo(() => {
    const [field, order] = sort.split(':');
    const query = new URLSearchParams({
      sort: field === 'createdAt' ? 'createdAt' : 'name',
      order: order === 'desc' ? 'desc' : 'asc',
      page: String(page),
      pageSize: String(Math.min(PAGE_SIZE, ORGANIZATION_PAGE_SIZE_MAX)),
    });
    if (q) query.set('q', q);
    if (status) query.set('status', status);
    return `${apiPath}?${query.toString()}`;
  }, [apiPath, q, status, sort, page]);

  const list = useApiQuery(path, schema);
  const { reload } = list;
  useEffect(() => {
    if (refreshKey > 0) reload();
  }, [refreshKey, reload]);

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

  const filtered = Boolean(q || status);

  return (
    <Card>
      <form
        role="search"
        aria-label={`Filter ${label}`}
        onSubmit={(e) => {
          e.preventDefault();
          update({ q: search.trim() });
        }}
        className="grid gap-3 border-b border-line p-4 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr]"
      >
        <Field
          label="Search"
          type="search"
          placeholder={searchPlaceholder}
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
            ...RECORD_STATUSES.map((s) => ({ value: s, label: RECORD_STATUS[s]?.label ?? s })),
          ]}
        />
        <Select
          label="Sort by"
          value={sort}
          onChange={(e) => update({ sort: e.target.value === 'name:asc' ? '' : e.target.value })}
          options={SORTS.map((s) => ({ value: s.value, label: s.label }))}
        />
      </form>

      {list.error ? (
        <div className="space-y-3 p-4">
          <ApiErrorAlert error={list.error} title={`The ${label} could not be loaded`} />
          <Button variant="secondary" onClick={list.reload}>
            Try again
          </Button>
        </div>
      ) : list.data === null ? (
        <div className="p-6">
          <Spinner label={`Loading ${label}`} />
        </div>
      ) : list.data.items.length === 0 ? (
        <EmptyState
          title={filtered ? `No ${label} match these filters` : emptyTitle}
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
            ) : (
              emptyAction
            )
          }
        >
          {filtered ? 'Try a different search or status.' : emptyText}
        </EmptyState>
      ) : (
        <div
          aria-busy={list.loading || undefined}
          className={list.loading ? 'opacity-60 transition-opacity' : undefined}
        >
          <table className="hidden w-full text-left text-sm md:table">
            <caption className="sr-only">{label.charAt(0).toUpperCase() + label.slice(1)}</caption>
            <thead className="border-b border-line bg-surface-muted text-xs font-medium tracking-wide text-ink-muted uppercase">
              <tr>
                {columns.map((column) => (
                  <th key={column.header} scope="col" className="px-4 py-3">
                    {column.srOnlyHeader ? (
                      <span className="sr-only">{column.header}</span>
                    ) : (
                      column.header
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {list.data.items.map((item) => (
                <tr key={item.id} className="hover:bg-surface-muted">
                  {columns.map((column) => (
                    <td key={column.header} className="px-4 py-3 align-top">
                      {column.cell(item)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="divide-y divide-line md:hidden">
            {list.data.items.map((item) => (
              <li key={item.id} className="px-4 py-3">
                {card(item)}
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
  );
}
