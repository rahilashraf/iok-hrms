'use client';

import { expiringDocumentsResponseSchema, myDocumentListResponseSchema } from '@iok/contracts';
import { CalendarClock, Download, FileText } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { ErrorWithReload, useAction } from '@/components/workforce/ui';
import {
  downloadDocument,
  EXPIRY_LABEL,
  formatBytes,
  MEDIA_TYPE_LABEL,
  storageUnavailable,
  verificationBadge,
} from '@/lib/documents';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { StorageUnavailable } from './documents-section';

const PAGE_SIZE = 25;
const WINDOWS = [7, 14, 30, 60, 90, 180] as const;

/**
 * Expiring documents and qualifications (Phase 2, Batch 2.11): `GET /documents/expiring`,
 * filtered, counted and paged by the API for the caller's document access (hidden people,
 * restricted documents and qualifications the caller cannot see never appear, in rows or in
 * the total). Days are counted from the organization's date (America/Toronto), as the API
 * reports it.
 */
export function ExpiringView() {
  const [withinDays, setWithinDays] = useState<number>(30);
  const [page, setPage] = useState(1);
  const list = useApiQuery(
    `/documents/expiring${queryString({ withinDays, page, pageSize: PAGE_SIZE })}`,
    expiringDocumentsResponseSchema,
  );
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / PAGE_SIZE)) : 1;
  return (
    <div className="space-y-6">
      <PageHeading
        title="Expiring documents & qualifications"
        description="What expires soon among the people your access covers."
      />
      <Card>
        <div className="grid gap-3 border-b border-line p-4 sm:grid-cols-[14rem_minmax(0,1fr)] sm:items-end">
          <Select
            label="Expiring within"
            value={String(withinDays)}
            onChange={(e) => {
              setWithinDays(Number(e.target.value));
              setPage(1);
            }}
            options={WINDOWS.map((d) => ({ value: String(d), label: `${d} days` }))}
          />
          {list.data ? (
            <p className="text-sm text-ink-muted" aria-live="polite">
              {list.data.total} item{list.data.total === 1 ? '' : 's'} expiring in the next{' '}
              {list.data.withinDays} days (from {formatCalendarDate(list.data.asOf)}).
            </p>
          ) : null}
        </div>
        <div className="p-4">
          {storageUnavailable(list.error) && list.error ? (
            <StorageUnavailable detail={list.error.detail} includesQualifications />
          ) : list.error ? (
            <ApiErrorAlert error={list.error} title="The report could not be loaded" />
          ) : !list.data ? (
            <Spinner label="Loading the report" />
          ) : list.data.items.length === 0 ? (
            <EmptyState
              icon={<CalendarClock aria-hidden className="size-8" />}
              title="Nothing expires in this period."
            >
              Nothing you can see expires within {list.data.withinDays} days.
            </EmptyState>
          ) : (
            <div className="space-y-4">
              <ul className="divide-y divide-line rounded-control border border-line md:hidden">
                {list.data.items.map((row) => (
                  <li key={`${row.kind}-${row.id}`} className="space-y-1 px-3 py-3 text-sm">
                    <Link
                      href={`/workforce/people/${row.person.id}`}
                      className="font-medium break-words text-brand-700 hover:underline"
                    >
                      {row.person.displayName}
                    </Link>
                    <p className="break-words text-ink">{row.title}</p>
                    <p className="text-xs text-ink-muted">
                      {row.kind === 'document'
                        ? `Document${row.category ? ` · ${row.category.name}` : ''}`
                        : 'Qualification'}{' '}
                      · expires {formatCalendarDate(row.expiresOn)}
                    </p>
                    <StatusBadge tone={row.daysRemaining <= 7 ? 'danger' : 'warning'}>
                      {row.daysRemaining === 0
                        ? 'Today'
                        : `${row.daysRemaining} day${row.daysRemaining === 1 ? '' : 's'}`}
                    </StatusBadge>
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto rounded-control border border-line md:block">
                <table className="w-full min-w-[40rem] text-left text-sm">
                  <caption className="sr-only">Expiring documents and qualifications</caption>
                  <thead className="bg-canvas text-xs text-ink-muted uppercase">
                    <tr>
                      <th scope="col" className="px-3 py-2 font-medium">
                        Person
                      </th>
                      <th scope="col" className="px-3 py-2 font-medium">
                        Item
                      </th>
                      <th scope="col" className="px-3 py-2 font-medium">
                        Expires
                      </th>
                      <th scope="col" className="px-3 py-2 font-medium">
                        Days left
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {list.data.items.map((row) => (
                      <tr key={`${row.kind}-${row.id}`}>
                        <td className="px-3 py-2">
                          <Link
                            href={`/workforce/people/${row.person.id}`}
                            className="font-medium break-words text-brand-700 hover:underline"
                          >
                            {row.person.displayName}
                          </Link>
                        </td>
                        <td className="px-3 py-2">
                          <p className="break-words text-ink">{row.title}</p>
                          <p className="text-xs text-ink-muted">
                            {row.kind === 'document'
                              ? `Document${row.category ? ` · ${row.category.name}` : ''}`
                              : 'Qualification'}
                          </p>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {formatCalendarDate(row.expiresOn)}
                        </td>
                        <td className="px-3 py-2">
                          <StatusBadge tone={row.daysRemaining <= 7 ? 'danger' : 'warning'}>
                            {row.daysRemaining === 0
                              ? 'Today'
                              : `${row.daysRemaining} day${row.daysRemaining === 1 ? '' : 's'}`}
                          </StatusBadge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {pages > 1 ? (
                <nav
                  aria-label="Report pages"
                  className="flex items-center justify-between text-sm"
                >
                  <span className="text-ink-muted">
                    Page {list.data.page} of {pages}
                  </span>
                  <span className="flex gap-2">
                    <Button
                      variant="secondary"
                      disabled={page <= 1}
                      onClick={() => setPage(page - 1)}
                    >
                      Previous
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={page >= pages}
                      onClick={() => setPage(page + 1)}
                    >
                      Next
                    </Button>
                  </span>
                </nav>
              ) : null}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}

/**
 * My Documents (Phase 2, Batch 2.11): the caller's own documents through `/me/documents`,
 * only in categories the organization made visible to the person. Nothing else is implied:
 * documents in hidden categories are simply not listed, and there is no count of them.
 */
export function MyDocumentsView() {
  const list = useApiQuery('/me/documents', myDocumentListResponseSchema);
  const download = useAction();
  const [downloading, setDownloading] = useState<string | null>(null);
  return (
    <div className="space-y-6">
      <PageHeading
        title="My documents"
        description="Documents on your record that you can view and download."
      />
      {download.error ? (
        storageUnavailable(download.error) ? (
          <StorageUnavailable detail={download.error.detail} />
        ) : (
          <ErrorWithReload error={download.error} />
        )
      ) : null}
      <Card>
        <div className="p-4">
          {storageUnavailable(list.error) && list.error ? (
            <StorageUnavailable detail={list.error.detail} />
          ) : list.error?.status === 404 ? (
            <Alert tone="info" title="No personnel record is linked to your account">
              Your documents appear here once an administrator links your account to your record.
            </Alert>
          ) : list.error ? (
            <ApiErrorAlert error={list.error} title="Your documents could not be loaded" />
          ) : !list.data ? (
            <Spinner label="Loading your documents" />
          ) : list.data.items.length === 0 ? (
            <EmptyState
              icon={<FileText aria-hidden className="size-8" />}
              title="You have no documents to view."
            >
              Documents that IOK makes visible to you will appear here.
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line rounded-control border border-line">
              {list.data.items.map((d) => {
                const v = d.currentVersion;
                const badge = verificationBadge(v.verificationDecision);
                const expiry = EXPIRY_LABEL[v.expiryState];
                return (
                  <li
                    key={d.id}
                    className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium break-words text-ink">{d.title}</p>
                      <p className="text-xs [overflow-wrap:anywhere] text-ink-muted">
                        {d.category.name} · version {v.versionNumber} ·{' '}
                        {MEDIA_TYPE_LABEL[v.mediaType] ?? v.mediaType} · {formatBytes(v.sizeBytes)}{' '}
                        · uploaded {formatDateTime(v.uploadedAt)}
                      </p>
                      <p className="text-xs text-ink-muted">
                        {v.issuedOn ? `Issued ${formatCalendarDate(v.issuedOn)}` : 'No issue date'}{' '}
                        · {v.expiresOn ? `Expires ${formatCalendarDate(v.expiresOn)}` : 'No expiry'}
                      </p>
                      <span className="flex flex-wrap gap-1.5">
                        <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                        {expiry && v.expiryState !== 'VALID' ? (
                          <StatusBadge tone={expiry.tone}>{expiry.label}</StatusBadge>
                        ) : null}
                      </span>
                    </div>
                    <Button
                      variant="secondary"
                      icon={<Download aria-hidden className="size-4" />}
                      loading={download.busy && downloading === d.id}
                      aria-label={`Download ${d.title}`}
                      onClick={() => {
                        setDownloading(d.id);
                        void download.run(() =>
                          downloadDocument(
                            `/me/documents/${d.id}/versions/${v.id}/content`,
                            v.filename,
                          ),
                        );
                      }}
                    >
                      Download
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Card>
    </div>
  );
}
