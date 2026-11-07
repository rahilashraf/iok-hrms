'use client';

import {
  documentListResponseSchema,
  documentOptionsResponseSchema,
  type DocumentVersion,
  documentVerificationSchema,
  documentVersionListResponseSchema,
  type PersonDetail,
  type VerificationDecision,
  type WorkforceDocument,
  workforceDocumentSchema,
} from '@iok/contracts';
import { Archive, Download, FilePlus2, FileText, RefreshCw, Upload } from 'lucide-react';
import { useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { Detail, ErrorWithReload, FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import {
  DECISION_ACTION,
  downloadDocument,
  EXPIRY_LABEL,
  formatBytes,
  MEDIA_TYPE_LABEL,
  METHOD_LABEL,
  nextDecisions,
  storageUnavailable,
  verificationBadge,
} from '@/lib/documents';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { DecisionDialog } from './decision-dialog';
import { AddVersionDialog, UploadDocumentDialog } from './upload-dialogs';

const PAGE_SIZE = 25;

/** Shown when the API answers 503 for documents (decision P43). */
export function StorageUnavailable({
  detail,
  includesQualifications = false,
}: {
  detail: string;
  /** The expiring report also lists qualifications, so they are unavailable there too. */
  includesQualifications?: boolean;
}) {
  return (
    <Alert tone="info" title="Document storage has not been activated">
      {detail} Documents cannot be uploaded or downloaded until IOK approves and enables storage.
      {includesQualifications
        ? 'This report also lists qualifications, so it is unavailable too; qualifications remain available on each person’s profile.'
        : 'Qualifications and configuration are not affected.'}
    </Alert>
  );
}

/** Badges for a document: archived, or its current version's verification; and expiry. */
export function DocumentBadges({ doc }: { doc: WorkforceDocument }) {
  const v = doc.currentVersion;
  const verification = verificationBadge(v.verification?.decision);
  const expiry = EXPIRY_LABEL[v.expiryState];
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {doc.status === 'ARCHIVED' ? <StatusBadge tone="neutral">Archived</StatusBadge> : null}
      <StatusBadge tone={verification.tone}>{verification.label}</StatusBadge>
      {expiry && v.expiryState !== 'VALID' ? (
        <StatusBadge tone={expiry.tone}>{expiry.label}</StatusBadge>
      ) : null}
    </span>
  );
}

/**
 * Documents on a Person's profile (Phase 2, Batch 2.11). The list is exactly what
 * `GET /people/:id/documents` returns for the caller, filtered and paged by the API
 * (restricted categories, program visibility, transfers and age protection are applied in
 * SQL there); nothing wider is ever loaded. Controls are conveniences; the API decides.
 */
export function DocumentsSection({
  person,
  onChanged,
}: {
  person: PersonDetail;
  /** Called after an upload, new version, decision or archive. */
  onChanged?: () => void;
}) {
  const { perms } = useSession();
  const canManage = perms.hasUnit('documents.manage');
  const [status, setStatus] = useState<'ACTIVE' | 'ARCHIVED' | ''>('ACTIVE');
  const [categoryId, setCategoryId] = useState('');
  const [page, setPage] = useState(1);
  const [uploading, setUploading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const list = useApiQuery(
    `/people/${person.id}/documents${queryString({
      status: status || undefined,
      categoryId: categoryId || undefined,
      page,
      pageSize: PAGE_SIZE,
    })}`,
    documentListResponseSchema,
  );
  const options = useApiQuery(
    perms.hasOrg('organization.read') || perms.has('documents.manage')
      ? '/organization/document-options'
      : null,
    documentOptionsResponseSchema,
  );
  const unavailable = storageUnavailable(list.error);
  const items = list.data?.items ?? [];
  // Filter choices: the configured categories, or (readers without them) those in view.
  // Restricted categories are offered only to organization-wide restricted readers (nothing
  // about them is useful to anyone else, who never sees such documents).
  const seesRestricted =
    perms.hasOrg('documents.read_restricted') && perms.hasOrg('documents.read');
  // Readers without the options list choose among categories they have seen (review L2).
  const [seen, setSeen] = useState<{ source: unknown; map: ReadonlyMap<string, string> }>({
    source: null,
    map: new Map(),
  });
  if (list.data && seen.source !== list.data) {
    const map = new Map(seen.map);
    for (const d of list.data.items) map.set(d.category.id, d.category.name);
    setSeen({ source: list.data, map });
  }
  const seenCategories = seen.map;
  const categoryChoices = options.data
    ? options.data.categories
        .filter((c) => seesRestricted || !c.restricted)
        .map((c) => ({ value: c.id, label: c.name }))
    : [...seenCategories.entries()].map(([value, label]) => ({ value, label }));
  const open = items.find((d) => d.id === openId) ?? null;
  const assignmentLabel = (id: string | null) => {
    if (!id) return null;
    for (const e of person.engagements) {
      const a = e.assignments.find((x) => x.id === id);
      if (a) return `${a.program.name} · ${a.position.title}`;
    }
    return 'Linked to an assignment';
  };
  const filtered = Boolean(categoryId) || status !== 'ACTIVE';

  return (
    <Card aria-labelledby={`documents-${person.id}`}>
      <CardHeader
        title={<span id={`documents-${person.id}`}>Documents</span>}
        description="Files kept on this person's record, with their versions and verification."
        action={
          canManage && !unavailable && list.data ? (
            <Button
              variant="secondary"
              icon={<Upload aria-hidden className="size-4" />}
              onClick={() => setUploading(true)}
            >
              Upload document
            </Button>
          ) : null
        }
      />
      <CardBody className="space-y-4">
        {notice ? (
          <Alert tone="success" title="Saved">
            {notice}
          </Alert>
        ) : null}
        {unavailable && list.error ? (
          <StorageUnavailable detail={list.error.detail} />
        ) : list.error ? (
          <div className="space-y-2">
            <ApiErrorAlert error={list.error} title="Documents could not be loaded" />
            <Button variant="secondary" onClick={list.reload}>
              Try again
            </Button>
          </div>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-[repeat(2,minmax(0,14rem))_auto] sm:items-end">
              <Select
                label="Status"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value as typeof status);
                  setPage(1);
                }}
                options={[
                  { value: 'ACTIVE', label: 'Active' },
                  { value: 'ARCHIVED', label: 'Archived' },
                  { value: '', label: 'All' },
                ]}
              />
              <Select
                label="Category"
                value={categoryId}
                onChange={(e) => {
                  setCategoryId(e.target.value);
                  setPage(1);
                }}
                options={[{ value: '', label: 'All categories' }, ...categoryChoices]}
              />
              <div>
                <Button
                  variant="ghost"
                  icon={<RefreshCw aria-hidden className="size-4" />}
                  onClick={list.reload}
                >
                  Refresh
                </Button>
              </div>
            </div>
            {!list.data ? (
              <Spinner label="Loading documents" />
            ) : items.length === 0 ? (
              <EmptyState
                icon={<FileText aria-hidden className="size-8" />}
                title={
                  filtered ? 'No documents match these filters.' : 'No documents have been added.'
                }
                action={
                  canManage && !filtered ? (
                    <Button onClick={() => setUploading(true)}>Upload the first document</Button>
                  ) : undefined
                }
              >
                {!canManage && !filtered
                  ? 'You can view documents here, but your access does not allow adding or changing them.'
                  : null}
              </EmptyState>
            ) : (
              <>
                {/* Phones: one card per document (the table needs a wider screen). */}
                <ul className="divide-y divide-line rounded-control border border-line md:hidden">
                  {items.map((d) => (
                    <li key={d.id} className="space-y-2 px-3 py-3">
                      <div className="min-w-0">
                        <p className="font-medium break-words text-ink">{d.title}</p>
                        <p className="text-xs break-words text-ink-muted">
                          {d.category.name}
                          {d.category.restricted ? ' · Restricted' : ''}
                          {d.assignmentId ? ` · ${assignmentLabel(d.assignmentId)}` : ''} · v
                          {d.currentVersion.versionNumber}
                          {d.currentVersion.expiresOn
                            ? ` · expires ${formatCalendarDate(d.currentVersion.expiresOn)}`
                            : ''}
                        </p>
                      </div>
                      <DocumentBadges doc={d} />
                      <Button
                        variant="secondary"
                        aria-label={`Open ${d.title}`}
                        onClick={() => setOpenId(d.id)}
                      >
                        Open
                      </Button>
                    </li>
                  ))}
                </ul>
                <div className="hidden overflow-x-auto rounded-control border border-line md:block">
                  <table className="w-full min-w-[42rem] text-left text-sm">
                    <caption className="sr-only">Documents of {person.displayName}</caption>
                    <thead className="bg-canvas text-xs text-ink-muted uppercase">
                      <tr>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Document
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Version
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Status
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          Dates
                        </th>
                        <th scope="col" className="px-3 py-2 font-medium">
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {items.map((d) => (
                        <tr key={d.id} className="align-top">
                          <td className="px-3 py-2">
                            <p className="font-medium break-words text-ink">{d.title}</p>
                            <p className="text-xs text-ink-muted">
                              {d.category.name}
                              {d.category.restricted ? ' · Restricted' : ''}
                              {d.assignmentId ? ` · ${assignmentLabel(d.assignmentId)}` : ''}
                            </p>
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap text-ink-muted">
                            v{d.currentVersion.versionNumber}
                          </td>
                          <td className="px-3 py-2">
                            <DocumentBadges doc={d} />
                          </td>
                          <td className="px-3 py-2 text-xs whitespace-nowrap text-ink-muted">
                            {d.currentVersion.issuedOn ? (
                              <p>Issued {formatCalendarDate(d.currentVersion.issuedOn)}</p>
                            ) : null}
                            {d.currentVersion.expiresOn ? (
                              <p>Expires {formatCalendarDate(d.currentVersion.expiresOn)}</p>
                            ) : null}
                            {!d.currentVersion.issuedOn && !d.currentVersion.expiresOn ? '—' : null}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <Button
                              variant="secondary"
                              aria-label={`Open ${d.title}`}
                              onClick={() => setOpenId(d.id)}
                            >
                              Open
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {list.data.total > PAGE_SIZE ? (
                  <PagerLine page={list.data.page} total={list.data.total} onPage={setPage} />
                ) : null}
              </>
            )}
          </>
        )}
      </CardBody>
      {canManage && uploading ? (
        <UploadDialogLoader
          person={person}
          onClose={() => setUploading(false)}
          onUploaded={(doc, replayed) => {
            setUploading(false);
            onChanged?.();
            setNotice(
              replayed
                ? `“${doc.title}” was already uploaded; nothing was stored twice.`
                : `“${doc.title}” was uploaded. It starts unverified.`,
            );
            list.reload();
          }}
          onCheck={() => {
            setUploading(false);
            list.reload();
          }}
        />
      ) : null}
      {open ? (
        <DocumentDetailDialog
          key={open.id}
          person={person}
          document={open}
          assignment={assignmentLabel(open.assignmentId)}
          requiresExpiry={
            options.data?.categories.find((c) => c.id === open.category.id)?.requiresExpiry ?? false
          }
          onClose={() => setOpenId(null)}
          onChanged={(text) => {
            setNotice(text);
            list.reload();
            onChanged?.();
          }}
        />
      ) : null}
    </Card>
  );
}

function PagerLine({
  page,
  total,
  onPage,
}: {
  page: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.ceil(total / PAGE_SIZE);
  return (
    <nav aria-label="Document pages" className="flex items-center justify-between gap-2 text-sm">
      <span className="text-ink-muted">
        Page {page} of {pages} · {total} documents
      </span>
      <span className="flex gap-2">
        <Button variant="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button variant="secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Next
        </Button>
      </span>
    </nav>
  );
}

/** Loads the category choices, then shows the upload dialog. */
function UploadDialogLoader({
  person,
  onClose,
  onUploaded,
  onCheck,
}: {
  person: PersonDetail;
  onClose: () => void;
  onUploaded: (doc: WorkforceDocument, replayed: boolean) => void;
  onCheck: () => void;
}) {
  const { perms } = useSession();
  const options = useApiQuery('/organization/document-options', documentOptionsResponseSchema);
  // Restricted categories need organization-wide management with restricted access (P23).
  const restrictedOk =
    perms.hasOrg('documents.read_restricted') && perms.hasOrg('documents.manage');
  if (options.error) {
    return (
      <Dialog open onClose={onClose} title="Upload a document">
        <ApiErrorAlert error={options.error} title="The categories could not be loaded" />
      </Dialog>
    );
  }
  if (!options.data) return null;
  return (
    <UploadDocumentDialog
      open
      person={person}
      categories={options.data.categories.filter((c) => restrictedOk || !c.restricted)}
      onClose={onClose}
      onUploaded={onUploaded}
      onCheck={onCheck}
    />
  );
}

// ---------------------------------------------------------------------------
// Document detail
// ---------------------------------------------------------------------------

export function DocumentDetailDialog({
  person,
  document: doc,
  assignment,
  requiresExpiry,
  onClose,
  onChanged,
}: {
  person: PersonDetail;
  document: WorkforceDocument;
  assignment: string | null;
  requiresExpiry: boolean;
  onClose: () => void;
  onChanged: (text: string) => void;
}) {
  const { perms, userId, csrfToken } = useSession();
  const canManage = perms.hasUnit('documents.manage') && doc.status === 'ACTIVE';
  const canVerify = perms.hasUnit('documents.verify') && doc.status === 'ACTIVE';
  const [cursor, setCursor] = useState<string | null>(null);
  const [older, setOlder] = useState<
    (DocumentVersion & { history: (typeof documentVerificationSchema._output)[] })[]
  >([]);
  const versions = useApiQuery(
    `/documents/${doc.id}/versions${queryString({ limit: 10 })}`,
    documentVersionListResponseSchema,
  );
  const more = useApiQuery(
    cursor ? `/documents/${doc.id}/versions${queryString({ limit: 10, cursor })}` : null,
    documentVersionListResponseSchema,
  );
  const [panel, setPanel] = useState<'version' | 'archive' | VerificationDecision | null>(null);
  const decide = useAction();
  const archive = useAction();
  const [archiveReason, setArchiveReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const download = useAction();
  const [downloading, setDownloading] = useState<string | null>(null);
  const current = doc.currentVersion;
  const latest = current.verification?.decision ?? null;
  const ownUpload = current.uploadedById === userId;
  const all = [
    ...new Map(
      [
        ...(versions.data?.items ?? []),
        ...older,
        ...(more.loading ? [] : (more.data?.items ?? [])),
      ].map((v) => [v.id, v]),
    ).values(),
  ];
  const nextCursor = more.data ? more.data.nextCursor : (versions.data?.nextCursor ?? null);
  const unavailable = storageUnavailable(versions.error) || storageUnavailable(download.error);

  function loadOlder() {
    if (more.data) setOlder((o) => [...o, ...more.data!.items]);
    setCursor(nextCursor);
  }

  return (
    <>
      <Dialog
        open={panel === null}
        onClose={onClose}
        title={doc.title}
        description={`${doc.category.name}${doc.category.restricted ? ' · Restricted category' : ''}`}
        size="lg"
        footer={
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        }
      >
        <div className="space-y-5">
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <Detail term="Person">{person.displayName}</Detail>
            <Detail term="Assignment">{assignment ?? 'Not linked to an assignment'}</Detail>
            <Detail term="Added">{formatDateTime(doc.createdAt)}</Detail>
            <Detail term="Status">
              <DocumentBadges doc={doc} />
            </Detail>
            <Detail term="Latest version">
              Version {current.versionNumber} of {doc.versionCount}
            </Detail>
            <Detail term="Expiry">
              {current.expiresOn ? formatCalendarDate(current.expiresOn) : 'No expiry date'}
            </Detail>
            {doc.archivedAt ? (
              <Detail term="Archived">{formatDateTime(doc.archivedAt)}</Detail>
            ) : null}
          </dl>

          {unavailable ? (
            <StorageUnavailable
              detail={
                (versions.error ?? download.error)?.detail ?? 'Document storage is unavailable.'
              }
            />
          ) : null}
          {download.error && !unavailable ? <ErrorWithReload error={download.error} /> : null}

          {canManage || canVerify ? (
            <div className="flex flex-wrap gap-2">
              {canManage ? (
                <Button
                  variant="secondary"
                  icon={<FilePlus2 aria-hidden className="size-4" />}
                  onClick={() => setPanel('version')}
                  disabled={unavailable}
                >
                  Add new version
                </Button>
              ) : null}
              {canVerify && !ownUpload
                ? nextDecisions(latest).map((d) => (
                    <Button
                      key={d}
                      variant={d === 'VERIFIED' ? 'primary' : 'secondary'}
                      onClick={() => {
                        decide.reset();
                        setPanel(d);
                      }}
                    >
                      {DECISION_ACTION[d]} v{current.versionNumber}
                    </Button>
                  ))
                : null}
              {canManage ? (
                <Button
                  variant="ghost"
                  icon={<Archive aria-hidden className="size-4" />}
                  onClick={() => {
                    archive.reset();
                    setPanel('archive');
                  }}
                >
                  Archive
                </Button>
              ) : null}
            </div>
          ) : null}
          {canVerify && ownUpload ? (
            <p className="text-sm text-ink-muted">
              You uploaded the current version, so someone else must verify it.
            </p>
          ) : null}

          <section aria-labelledby={`versions-${doc.id}`} className="space-y-2">
            <h3 id={`versions-${doc.id}`} className="text-sm font-semibold text-ink">
              Version history
            </h3>
            <p className="text-xs text-ink-muted">
              Every version is kept unchanged. Adding a version never alters earlier versions or
              their verification decisions.
            </p>
            {versions.error && !unavailable ? (
              <ApiErrorAlert error={versions.error} title="The versions could not be loaded" />
            ) : !versions.data ? (
              <Spinner label="Loading versions" />
            ) : (
              <ol className="space-y-3">
                {all.map((v) => (
                  <li key={v.id} className="rounded-control border border-line p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 text-sm">
                        <p className="font-medium text-ink">
                          Version {v.versionNumber}
                          {v.id === current.id ? ' (current)' : ''}
                        </p>
                        <p className="text-xs [overflow-wrap:anywhere] text-ink-muted">
                          {v.filename} · {MEDIA_TYPE_LABEL[v.mediaType] ?? v.mediaType} ·{' '}
                          {formatBytes(v.sizeBytes)} · uploaded {formatDateTime(v.uploadedAt)}
                        </p>
                        <p className="text-xs text-ink-muted">
                          {v.issuedOn
                            ? `Issued ${formatCalendarDate(v.issuedOn)}`
                            : 'No issue date'}{' '}
                          ·{' '}
                          {v.expiresOn ? `Expires ${formatCalendarDate(v.expiresOn)}` : 'No expiry'}
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        icon={<Download aria-hidden className="size-4" />}
                        loading={download.busy && downloading === v.id}
                        disabled={unavailable}
                        aria-label={`Download version ${v.versionNumber} of ${doc.title}`}
                        onClick={() => {
                          setDownloading(v.id);
                          void download.run(() =>
                            downloadDocument(
                              `/documents/${doc.id}/versions/${v.id}/content`,
                              v.filename,
                            ),
                          );
                        }}
                      >
                        Download
                      </Button>
                    </div>
                    {v.history.length > 0 ? (
                      <ul className="mt-2 space-y-1 border-t border-line pt-2 text-xs">
                        {v.history.map((h) => {
                          const badge = verificationBadge(h.decision);
                          return (
                            <li
                              key={h.id}
                              className="flex flex-wrap items-center gap-2 text-ink-muted"
                            >
                              <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                              <span>{formatDateTime(h.decidedAt)}</span>
                              <span>· {METHOD_LABEL[h.method]}</span>
                              {h.note ? <span className="break-words">· {h.note}</span> : null}
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="mt-2 border-t border-line pt-2 text-xs text-ink-muted">
                        No verification decision for this version.
                      </p>
                    )}
                  </li>
                ))}
              </ol>
            )}
            {nextCursor ? (
              <Button variant="ghost" onClick={loadOlder} loading={more.loading}>
                Show older versions
              </Button>
            ) : null}
          </section>
        </div>
      </Dialog>

      {panel === 'version' ? (
        <AddVersionDialog
          open
          document={doc}
          requiresExpiry={requiresExpiry}
          onClose={() => setPanel(null)}
          onUploaded={(updated) => {
            setPanel(null);
            onChanged(
              `Version ${updated.currentVersion.versionNumber} of “${updated.title}” was uploaded. It starts unverified.`,
            );
            onClose();
          }}
          onCheck={() => {
            setPanel(null);
            onChanged('Reloaded the latest documents.');
            onClose();
          }}
        />
      ) : null}

      {panel === 'VERIFIED' || panel === 'REJECTED' || panel === 'REVOKED' ? (
        <DecisionDialog
          open
          decision={panel}
          current={latest}
          subject={
            <span>
              <strong className="font-medium">{doc.title}</strong>, version {current.versionNumber}{' '}
              ({current.filename})
            </span>
          }
          busy={decide.busy}
          error={decide.error}
          onClose={() => setPanel(null)}
          onReload={() => {
            setPanel(null);
            onChanged('Reloaded the latest documents.');
            onClose();
          }}
          onSubmit={(input) =>
            void decide
              .run(() =>
                apiRequest(`/documents/${doc.id}/versions/${current.id}/verifications`, {
                  method: 'POST',
                  body: input,
                  csrfToken,
                  schema: documentVerificationSchema,
                }),
              )
              .then((res) => {
                if (!res) return;
                setPanel(null);
                onChanged(
                  `${verificationBadge(res.data.decision).label}: “${doc.title}”, version ${current.versionNumber}.`,
                );
                onClose();
              })
          }
        />
      ) : null}

      {panel === 'archive' ? (
        <FormDialog
          open
          title="Archive this document"
          submitLabel="Archive"
          tone="danger"
          busy={archive.busy}
          error={archive.error}
          onClose={() => setPanel(null)}
          onReload={() => {
            setPanel(null);
            onChanged('Reloaded the latest documents.');
            onClose();
          }}
          onSubmit={() => {
            if (!archiveReason.trim()) {
              setReasonError('Enter a reason.');
              return;
            }
            setReasonError(null);
            void archive
              .run(() =>
                apiRequest(`/documents/${doc.id}/archive`, {
                  method: 'POST',
                  body: { version: doc.version, reason: archiveReason.trim() },
                  csrfToken,
                  schema: workforceDocumentSchema,
                }),
              )
              .then((res) => {
                if (!res) return;
                setPanel(null);
                onChanged(`“${doc.title}” was archived.`);
                onClose();
              });
          }}
          notice={
            <Alert tone="warning" title="Archiving keeps the evidence">
              The document leaves active lists and can no longer gain versions or decisions. Every
              version and decision is kept as history. Nothing is deleted.
            </Alert>
          }
        >
          <TextArea
            label="Reason (required)"
            value={archiveReason}
            maxLength={500}
            onChange={(e) => setArchiveReason(e.target.value)}
            error={reasonError}
            hint="Recorded in the audit log."
          />
        </FormDialog>
      ) : null}
    </>
  );
}
