'use client';

import {
  type DocumentCategory,
  documentCategoryListResponseSchema,
  documentCategorySchema,
  ENGAGEMENT_KINDS,
  type EligibilityRequirement,
  eligibilityRequirementListResponseSchema,
  eligibilityRequirementSchema,
  organizationReferenceResponseSchema,
  type QualificationType,
  qualificationTypeListResponseSchema,
  qualificationTypeSchema,
} from '@iok/contracts';
import { FolderCog, Pencil, Plus, Power } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import type { z } from 'zod';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { PROGRAM_VISIBILITY_EXPLANATION, SELF_VISIBILITY_LABEL } from '@/lib/documents';
import { formatCalendarDate } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { ENGAGEMENT_KIND, RECORD_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, formatPeriod, optionalText, queryString } from '@/lib/workforce';

const PAGE_SIZE = 25;

interface Page<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

/** A searchable, paged list of one configuration record kind (server-side paging). */
function ConfigList<T extends { id: string }>({
  apiPath,
  schema,
  refresh,
  label,
  render,
  empty,
  filters = true,
}: {
  apiPath: string;
  schema: z.ZodType<Page<T>>;
  refresh: number;
  label: string;
  render: (items: readonly T[]) => ReactNode;
  empty: ReactNode;
  filters?: boolean;
}) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(text.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [text]);
  const list = useApiQuery(
    `${apiPath}${queryString({
      ...(filters ? { q: q || undefined, status: status || undefined } : {}),
      page,
      pageSize: PAGE_SIZE,
    })}`,
    schema,
  );
  const { reload } = list;
  useEffect(() => {
    if (refresh > 0) reload();
  }, [refresh, reload]);
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / PAGE_SIZE)) : 1;
  return (
    <Card>
      {filters ? (
        <div className="grid gap-3 border-b border-line p-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
          <Field
            label="Search"
            type="search"
            placeholder="Name"
            value={text}
            maxLength={100}
            onChange={(e) => setText(e.target.value)}
          />
          <Select
            label="Status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            options={[
              { value: '', label: 'All' },
              { value: 'ACTIVE', label: 'Active' },
              { value: 'INACTIVE', label: 'Inactive' },
            ]}
          />
        </div>
      ) : null}
      <div className="p-4">
        {list.error ? (
          <ApiErrorAlert error={list.error} title={`The ${label} could not be loaded`} />
        ) : !list.data ? (
          <Spinner label={`Loading ${label}`} />
        ) : list.data.items.length === 0 ? (
          empty
        ) : (
          <div className="space-y-4">
            {render(list.data.items)}
            {pages > 1 ? (
              <nav
                aria-label={`${label} pages`}
                className="flex items-center justify-between text-sm"
              >
                <span className="text-ink-muted">
                  Page {list.data.page} of {pages} · {list.data.total} in total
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
  );
}

function Checkbox({
  label,
  checked,
  onChange,
  disabled,
  hint,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  hint?: ReactNode;
}) {
  const hintId = useId();
  return (
    <div className="space-y-1">
      <label className="flex items-start gap-2 text-sm font-medium text-ink">
        <input
          type="checkbox"
          className="mt-1 size-4"
          checked={checked}
          disabled={disabled}
          aria-describedby={hint ? hintId : undefined}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{label}</span>
      </label>
      {hint ? (
        <div id={hintId} className="pl-6 text-xs text-ink-muted">
          {hint}
        </div>
      ) : null}
    </div>
  );
}

/** Deactivate or reactivate a configuration record (with a reason). */
function StatusDialog({
  title,
  path,
  item,
  schema,
  onClose,
  onDone,
  children,
}: {
  title: string;
  path: string;
  item: { status: 'ACTIVE' | 'INACTIVE'; version: number };
  schema: z.ZodType;
  onClose: () => void;
  onDone: () => void;
  children?: ReactNode;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const deactivate = item.status === 'ACTIVE';
  return (
    <FormDialog
      open
      title={title}
      submitLabel={deactivate ? 'Deactivate' : 'Reactivate'}
      tone={deactivate ? 'danger' : 'primary'}
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onReload={onDone}
      notice={children}
      onSubmit={() => {
        setTouched(true);
        if (!reason.trim()) return;
        void action
          .run(() =>
            apiRequest(`${path}/${deactivate ? 'deactivate' : 'reactivate'}`, {
              method: 'POST',
              body: { version: item.version, reason: reason.trim() },
              csrfToken,
              schema,
            }),
          )
          .then((res) => {
            if (res) onDone();
          });
      }}
    >
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        error={touched && !reason.trim() ? 'Enter a reason.' : null}
        hint="Recorded in the audit log."
      />
    </FormDialog>
  );
}

// ---------------------------------------------------------------------------
// Document categories
// ---------------------------------------------------------------------------

/**
 * Document categories (Phase 2, Batch 2.11). Who may see a category's documents is privacy
 * policy: program visibility is OFF by default and explained beside the setting (Decision 14);
 * restricted categories can never be program-visible; and changing a restricted category's
 * classification or visibility needs organization-wide `documents.read_restricted` too
 * (Decision 12). Those controls are offered only to holders; the API decides.
 */
export function DocumentCategoriesView() {
  const { perms } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const canRestricted = perms.hasOrg('documents.read_restricted');
  const [editing, setEditing] = useState<DocumentCategory | 'new' | null>(null);
  const [toggling, setToggling] = useState<DocumentCategory | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const done = (text: string) => {
    setEditing(null);
    setToggling(null);
    setNotice(text);
    setRefresh((n) => n + 1);
  };
  return (
    <div className="space-y-6">
      <PageHeading
        title="Document categories"
        description="The kinds of documents kept on people's records, and who may see each kind."
        actions={
          canManage ? (
            <Button
              icon={<Plus aria-hidden className="size-4" />}
              onClick={() => setEditing('new')}
            >
              New category
            </Button>
          ) : null
        }
      />
      {notice ? (
        <Alert tone="success" title="Saved">
          {notice}
        </Alert>
      ) : null}
      <ConfigList
        apiPath="/organization/document-categories"
        schema={documentCategoryListResponseSchema}
        refresh={refresh}
        label="document categories"
        empty={
          <EmptyState
            icon={<FolderCog aria-hidden className="size-8" />}
            title="No document categories yet."
          >
            Nothing is added automatically. Create the categories IOK uses, for example “First aid
            certificate” or “Police check”.
          </EmptyState>
        }
        render={(items) => (
          <ul className="divide-y divide-line rounded-control border border-line">
            {items.map((c) => {
              const s = RECORD_STATUS[c.status];
              return (
                <li
                  key={c.id}
                  className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium break-words text-ink">{c.name}</p>
                    {c.description ? (
                      <p className="text-sm break-words text-ink-muted">{c.description}</p>
                    ) : null}
                    <span className="flex flex-wrap gap-1.5">
                      <StatusBadge tone={s?.tone ?? 'neutral'}>{s?.label ?? c.status}</StatusBadge>
                      {c.restricted ? <StatusBadge tone="danger">Restricted</StatusBadge> : null}
                      <StatusBadge tone={c.programVisible ? 'warning' : 'neutral'}>
                        {c.programVisible ? 'Program-visible' : 'Not program-visible'}
                      </StatusBadge>
                      <StatusBadge>{SELF_VISIBILITY_LABEL[c.selfServiceVisibility]}</StatusBadge>
                      {c.requiresExpiry ? (
                        <StatusBadge tone="info">Expiry required</StatusBadge>
                      ) : null}
                    </span>
                  </div>
                  {canManage ? (
                    <div className="flex shrink-0 gap-2">
                      <Button
                        variant="secondary"
                        icon={<Pencil aria-hidden className="size-4" />}
                        aria-label={`Edit ${c.name}`}
                        onClick={() => setEditing(c)}
                      >
                        Edit
                      </Button>
                      <Button
                        variant="ghost"
                        icon={<Power aria-hidden className="size-4" />}
                        aria-label={`${c.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'} ${c.name}`}
                        onClick={() => setToggling(c)}
                      >
                        {c.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'}
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      />
      {editing ? (
        <CategoryDialog
          category={editing === 'new' ? null : editing}
          canRestricted={canRestricted}
          onClose={() => setEditing(null)}
          onDone={(c, created) => done(`Category “${c.name}” ${created ? 'created' : 'saved'}.`)}
          onReload={() => done('Reloaded the latest categories.')}
        />
      ) : null}
      {toggling ? (
        <StatusDialog
          title={`${toggling.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'} “${toggling.name}”`}
          path={`/organization/document-categories/${toggling.id}`}
          item={toggling}
          schema={documentCategorySchema}
          onClose={() => setToggling(null)}
          onDone={() =>
            done(
              `Category “${toggling.name}” ${toggling.status === 'ACTIVE' ? 'deactivated' : 'reactivated'}.`,
            )
          }
        >
          {toggling.status === 'ACTIVE' ? (
            <Alert tone="info" title="Existing documents are kept">
              New documents cannot use an inactive category. Existing documents stay as they are.
            </Alert>
          ) : null}
        </StatusDialog>
      ) : null}
    </div>
  );
}

function CategoryDialog({
  category,
  canRestricted,
  onClose,
  onDone,
  onReload,
}: {
  category: DocumentCategory | null;
  canRestricted: boolean;
  onClose: () => void;
  onDone: (c: DocumentCategory, created: boolean) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const operation = useIdempotentOperation();
  const [name, setName] = useState(category?.name ?? '');
  const [description, setDescription] = useState(category?.description ?? '');
  const [restricted, setRestricted] = useState(category?.restricted ?? false);
  const [selfVisible, setSelfVisible] = useState(category?.selfServiceVisibility === 'VISIBLE');
  const [programVisible, setProgramVisible] = useState(category?.programVisible ?? false);
  const [requiresExpiry, setRequiresExpiry] = useState(category?.requiresExpiry ?? false);
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const [confirmWiden, setConfirmWiden] = useState(false);
  const warning = useRef<HTMLDivElement>(null);
  // The confirmation warning sits at the top of the dialog: bring it into view and focus it,
  // so it is seen (and announced) before the confirming button is pressed.
  useEffect(() => {
    if (confirmWiden) {
      warning.current?.scrollIntoView({ block: 'start' });
      warning.current?.focus();
    }
  }, [confirmWiden]);
  // Restricted classification and its visibility need restricted-document authority (D12).
  const lockRestricted = !canRestricted && (category?.restricted ?? false);
  const enablingProgram = programVisible && !(category?.programVisible ?? false);
  const api = fieldErrorsOf(action.error, ['name', 'description', 'programVisible', 'reason']);
  const errors = {
    name: name.trim().length >= 2 ? undefined : 'Enter a name of at least 2 characters.',
    reason: category && !reason.trim() ? 'Enter a reason.' : undefined,
  };

  function submit() {
    setTouched(true);
    if (errors.name || errors.reason) return;
    // Decision 14: turning program visibility on for an existing category is confirmed first.
    if (category && enablingProgram && !confirmWiden) {
      setConfirmWiden(true);
      return;
    }
    const values = {
      name: name.trim(),
      description: optionalText(description) ?? null,
      restricted,
      selfServiceVisibility: selfVisible ? ('VISIBLE' as const) : ('HIDDEN' as const),
      programVisible: restricted ? false : programVisible,
      requiresExpiry,
    };
    if (!category) {
      const body = { ...values, description: values.description ?? undefined };
      void action
        .run(() =>
          apiRequest('/organization/document-categories', {
            method: 'POST',
            body,
            csrfToken,
            idempotencyKey: operation.keyFor(body),
            schema: documentCategorySchema,
          }),
        )
        .then((res) => {
          if (res) onDone(res.data, true);
        });
      return;
    }
    const changes = Object.fromEntries(
      Object.entries(values).filter(
        ([k, v]) => (category as unknown as Record<string, unknown>)[k] !== v,
      ),
    );
    if (Object.keys(changes).length === 0) {
      onClose();
      return;
    }
    void action
      .run(() =>
        apiRequest(`/organization/document-categories/${category.id}`, {
          method: 'PATCH',
          body: { version: category.version, reason: reason.trim(), ...changes },
          csrfToken,
          schema: documentCategorySchema,
        }),
      )
      .then((res) => {
        if (res) onDone(res.data, false);
      });
  }

  return (
    <FormDialog
      open
      title={category ? `Edit “${category.name}”` : 'New document category'}
      submitLabel={
        confirmWiden ? 'Yes, allow program visibility' : category ? 'Save' : 'Create category'
      }
      tone={confirmWiden ? 'danger' : 'primary'}
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onReload={onReload}
      size="lg"
      onSubmit={submit}
      notice={
        confirmWiden ? (
          <div ref={warning} tabIndex={-1} className="outline-none">
            <Alert tone="warning" title="Allow program visibility for existing documents?">
              <p>{PROGRAM_VISIBILITY_EXPLANATION}</p>
              <p className="mt-1">
                This applies at once to any person-level documents already filed in this category,
                for every program that covers the person now or later.
              </p>
            </Alert>
          </div>
        ) : null
      }
    >
      <Field
        label="Name (required)"
        value={name}
        maxLength={200}
        onChange={(e) => setName(e.target.value)}
        error={touched ? (errors.name ?? api.name) : api.name}
      />
      <TextArea
        label="Description (optional)"
        value={description}
        maxLength={1000}
        onChange={(e) => setDescription(e.target.value)}
        error={api.description}
      />
      <fieldset className="space-y-3 rounded-control border border-line p-3">
        <legend className="px-1 text-sm font-semibold text-ink">Who may see these documents</legend>
        {lockRestricted ? (
          <Alert tone="info" title="Restricted settings are locked">
            Changing a restricted category&apos;s classification or visibility needs
            organization-wide restricted-document access.
          </Alert>
        ) : null}
        <Checkbox
          label="Restricted"
          checked={restricted}
          disabled={!canRestricted && category !== null}
          onChange={(v) => {
            setRestricted(v);
            if (v) setProgramVisible(false);
            // Review L6: a self-visible restricted category needs restricted authority.
            if (v && !canRestricted) setSelfVisible(false);
          }}
          hint="Only people with organization-wide restricted-document access can see these documents. Never visible through program or supervisor access."
        />
        <Checkbox
          label="Visible to program managers and supervisors"
          checked={!restricted && programVisible}
          disabled={restricted || lockRestricted}
          onChange={(v) => {
            setProgramVisible(v);
            setConfirmWiden(false);
          }}
          hint={
            restricted
              ? 'A restricted category can never be program-visible.'
              : PROGRAM_VISIBILITY_EXPLANATION
          }
        />
        <Checkbox
          label="Visible to the person themselves (My Documents)"
          checked={selfVisible}
          disabled={lockRestricted || (restricted && !canRestricted)}
          onChange={setSelfVisible}
          hint="Off by default. When on, the person can see and download their own documents of this category."
        />
        <p className="text-xs text-ink-muted">
          Documents linked to an assignment follow that assignment&apos;s program and its transfer
          history, whatever this setting.
        </p>
      </fieldset>
      <Checkbox
        label="An expiry date is required"
        checked={requiresExpiry}
        onChange={setRequiresExpiry}
      />
      {category ? (
        <TextArea
          label="Reason for the change (required)"
          value={reason}
          maxLength={500}
          onChange={(e) => setReason(e.target.value)}
          error={touched ? (errors.reason ?? api.reason) : api.reason}
          hint="Recorded in the audit log, with any change to who may see these documents."
        />
      ) : null}
    </FormDialog>
  );
}

// ---------------------------------------------------------------------------
// Qualification types
// ---------------------------------------------------------------------------

export function QualificationTypesView() {
  const { perms } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const [editing, setEditing] = useState<QualificationType | 'new' | null>(null);
  const [toggling, setToggling] = useState<QualificationType | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const done = (text: string) => {
    setEditing(null);
    setToggling(null);
    setNotice(text);
    setRefresh((n) => n + 1);
  };
  return (
    <div className="space-y-6">
      <PageHeading
        title="Qualification types"
        description="The qualifications IOK records, such as first aid or safeguarding training."
        actions={
          canManage ? (
            <Button
              icon={<Plus aria-hidden className="size-4" />}
              onClick={() => setEditing('new')}
            >
              New qualification type
            </Button>
          ) : null
        }
      />
      {notice ? (
        <Alert tone="success" title="Saved">
          {notice}
        </Alert>
      ) : null}
      <ConfigList
        apiPath="/organization/qualification-types"
        schema={qualificationTypeListResponseSchema}
        refresh={refresh}
        label="qualification types"
        empty={
          <EmptyState title="No qualification types yet.">
            Nothing is added automatically. Create the qualification types IOK records.
          </EmptyState>
        }
        render={(items) => (
          <ul className="divide-y divide-line rounded-control border border-line">
            {items.map((t) => {
              const s = RECORD_STATUS[t.status];
              return (
                <li
                  key={t.id}
                  className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium break-words text-ink">{t.name}</p>
                    {t.description ? (
                      <p className="text-sm break-words text-ink-muted">{t.description}</p>
                    ) : null}
                    <span className="flex flex-wrap gap-1.5">
                      <StatusBadge tone={s?.tone ?? 'neutral'}>{s?.label ?? t.status}</StatusBadge>
                      <StatusBadge>
                        {t.defaultValidityMonths
                          ? `Valid ${t.defaultValidityMonths} months by default`
                          : 'No default validity'}
                      </StatusBadge>
                      {t.requiresExpiry ? (
                        <StatusBadge tone="info">Expiry required</StatusBadge>
                      ) : null}
                    </span>
                  </div>
                  {canManage ? (
                    <div className="flex shrink-0 gap-2">
                      <Button
                        variant="secondary"
                        icon={<Pencil aria-hidden className="size-4" />}
                        aria-label={`Edit ${t.name}`}
                        onClick={() => setEditing(t)}
                      >
                        Edit
                      </Button>
                      <Button
                        variant="ghost"
                        icon={<Power aria-hidden className="size-4" />}
                        aria-label={`${t.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'} ${t.name}`}
                        onClick={() => setToggling(t)}
                      >
                        {t.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'}
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      />
      {editing ? (
        <QualificationTypeDialog
          type={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onReload={() => done('Reloaded the latest qualification types.')}
          onDone={(t, created) =>
            done(`Qualification type “${t.name}” ${created ? 'created' : 'saved'}.`)
          }
        />
      ) : null}
      {toggling ? (
        <StatusDialog
          title={`${toggling.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'} “${toggling.name}”`}
          path={`/organization/qualification-types/${toggling.id}`}
          item={toggling}
          schema={qualificationTypeSchema}
          onClose={() => setToggling(null)}
          onDone={() => done(`Qualification type “${toggling.name}” updated.`)}
        />
      ) : null}
    </div>
  );
}

function QualificationTypeDialog({
  type,
  onClose,
  onDone,
  onReload,
}: {
  type: QualificationType | null;
  onClose: () => void;
  onDone: (t: QualificationType, created: boolean) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const operation = useIdempotentOperation();
  const [name, setName] = useState(type?.name ?? '');
  const [description, setDescription] = useState(type?.description ?? '');
  const [months, setMonths] = useState(
    type?.defaultValidityMonths ? String(type.defaultValidityMonths) : '',
  );
  const [requiresExpiry, setRequiresExpiry] = useState(type?.requiresExpiry ?? false);
  const [touched, setTouched] = useState(false);
  const api = fieldErrorsOf(action.error, ['name', 'description', 'defaultValidityMonths']);
  const monthsValue = months.trim() ? Number(months) : null;
  const errors = {
    name: name.trim().length >= 2 ? undefined : 'Enter a name of at least 2 characters.',
    months:
      monthsValue === null ||
      (Number.isInteger(monthsValue) && monthsValue >= 1 && monthsValue <= 600)
        ? undefined
        : 'Enter whole months between 1 and 600, or leave it empty.',
  };
  return (
    <FormDialog
      open
      title={type ? `Edit “${type.name}”` : 'New qualification type'}
      submitLabel={type ? 'Save' : 'Create qualification type'}
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onReload={onReload}
      onSubmit={() => {
        setTouched(true);
        if (errors.name || errors.months) return;
        if (!type) {
          const body = {
            name: name.trim(),
            description: optionalText(description),
            defaultValidityMonths: monthsValue ?? undefined,
            requiresExpiry,
          };
          void action
            .run(() =>
              apiRequest('/organization/qualification-types', {
                method: 'POST',
                body,
                csrfToken,
                idempotencyKey: operation.keyFor(body),
                schema: qualificationTypeSchema,
              }),
            )
            .then((res) => {
              if (res) onDone(res.data, true);
            });
          return;
        }
        const values: Record<string, unknown> = {
          name: name.trim(),
          description: optionalText(description) ?? null,
          defaultValidityMonths: monthsValue,
          requiresExpiry,
        };
        const changes = Object.fromEntries(
          Object.entries(values).filter(
            ([k, v]) => (type as unknown as Record<string, unknown>)[k] !== v,
          ),
        );
        if (Object.keys(changes).length === 0) {
          onClose();
          return;
        }
        void action
          .run(() =>
            apiRequest(`/organization/qualification-types/${type.id}`, {
              method: 'PATCH',
              body: { version: type.version, ...changes },
              csrfToken,
              schema: qualificationTypeSchema,
            }),
          )
          .then((res) => {
            if (res) onDone(res.data, false);
          });
      }}
    >
      <Field
        label="Name (required)"
        value={name}
        maxLength={200}
        onChange={(e) => setName(e.target.value)}
        error={touched ? (errors.name ?? api.name) : api.name}
      />
      <TextArea
        label="Description (optional)"
        value={description}
        maxLength={1000}
        onChange={(e) => setDescription(e.target.value)}
        error={api.description}
      />
      <Field
        label="Default validity in months (optional)"
        inputMode="numeric"
        value={months}
        onChange={(e) => setMonths(e.target.value)}
        error={touched ? (errors.months ?? api.defaultValidityMonths) : api.defaultValidityMonths}
        hint="When a qualification has an issue date but no expiry, the expiry is set this many months later."
      />
      <Checkbox
        label="An expiry date is required"
        checked={requiresExpiry}
        onChange={setRequiresExpiry}
      />
    </FormDialog>
  );
}

// ---------------------------------------------------------------------------
// Eligibility requirements
// ---------------------------------------------------------------------------

const PHASE_BADGE: Record<string, { label: string; tone: 'success' | 'info' | 'neutral' }> = {
  CURRENT: { label: 'In effect', tone: 'success' },
  UPCOMING: { label: 'Upcoming', tone: 'info' },
  ENDED: { label: 'Ended', tone: 'neutral' },
};

/** "Teachers in Weekend School, employment only" (a readable summary of the scope). */
export function requirementScope(
  r: Pick<EligibilityRequirement, 'program' | 'position' | 'engagementKind'>,
): string {
  const parts = [
    r.position ? r.position.title : 'Any position',
    r.program ? `in ${r.program.name}` : 'in any program',
    r.engagementKind
      ? `(${ENGAGEMENT_KIND[r.engagementKind]?.label ?? r.engagementKind} only)`
      : '',
  ];
  return parts.filter(Boolean).join(' ');
}

export function EligibilityRequirementsView() {
  const { perms } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const [creating, setCreating] = useState(false);
  const [ending, setEnding] = useState<EligibilityRequirement | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const done = (text: string) => {
    setCreating(false);
    setEnding(null);
    setNotice(text);
    setRefresh((n) => n + 1);
  };
  return (
    <div className="space-y-6">
      <PageHeading
        title="Eligibility requirements"
        description="Which qualifications are expected for which work, and when. Informational only: requirements never block assignments."
        actions={
          canManage ? (
            <Button
              icon={<Plus aria-hidden className="size-4" />}
              onClick={() => setCreating(true)}
            >
              New requirement
            </Button>
          ) : null
        }
      />
      {notice ? (
        <Alert tone="success" title="Saved">
          {notice}
        </Alert>
      ) : null}
      <ConfigList
        apiPath="/organization/eligibility-requirements"
        schema={eligibilityRequirementListResponseSchema}
        refresh={refresh}
        label="eligibility requirements"
        filters={false}
        empty={
          <EmptyState title="No eligibility requirements yet.">
            Create one to show who needs which qualification.
          </EmptyState>
        }
        render={(items) => (
          <ul className="divide-y divide-line rounded-control border border-line">
            {items.map((r) => {
              const phase = PHASE_BADGE[r.phase] ?? PHASE_BADGE.ENDED!;
              return (
                <li
                  key={r.id}
                  className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="font-medium break-words text-ink">{r.qualificationType.name}</p>
                    <p className="text-sm text-ink-muted">Applies to: {requirementScope(r)}</p>
                    <p className="text-sm text-ink-muted">
                      When: {formatPeriod(r.startDate, r.endDate)}
                    </p>
                    {r.note ? <p className="text-xs break-words text-ink-muted">{r.note}</p> : null}
                    <StatusBadge tone={phase.tone}>{phase.label}</StatusBadge>
                  </div>
                  {canManage && r.phase !== 'ENDED' ? (
                    <Button
                      variant="secondary"
                      aria-label={`End the requirement for ${r.qualificationType.name}`}
                      onClick={() => setEnding(r)}
                    >
                      End
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      />
      {creating ? (
        <RequirementDialog
          onClose={() => setCreating(false)}
          onDone={(r) => done(`Requirement for ${r.qualificationType.name} created.`)}
        />
      ) : null}
      {ending ? (
        <EndRequirementDialog
          requirement={ending}
          onClose={() => setEnding(null)}
          onDone={() => done(`Requirement for ${ending.qualificationType.name} ended.`)}
        />
      ) : null}
    </div>
  );
}

function RequirementDialog({
  onClose,
  onDone,
}: {
  onClose: () => void;
  onDone: (r: EligibilityRequirement) => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const operation = useIdempotentOperation();
  const types = useApiQuery(
    '/organization/qualification-types?status=ACTIVE&pageSize=100',
    qualificationTypeListResponseSchema,
  );
  const reference = useApiQuery(
    '/organization/reference?kinds=programs,positions',
    organizationReferenceResponseSchema,
  );
  const [typeId, setTypeId] = useState('');
  const [programId, setProgramId] = useState('');
  const [positionId, setPositionId] = useState('');
  const [kind, setKind] = useState('');
  const [enforcement, setEnforcement] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [note, setNote] = useState('');
  const [touched, setTouched] = useState(false);
  const api = fieldErrorsOf(action.error, [
    'qualificationTypeId',
    'programId',
    'positionId',
    'startDate',
    'endDate',
    'enforcement',
    'note',
  ]);
  const errors = {
    type: typeId ? undefined : 'Choose a qualification type.',
    enforcement: enforcement ? undefined : 'Choose how scheduling treats this requirement.',
    start: startDate ? undefined : 'Choose the date it starts to apply.',
    end:
      endDate && startDate && endDate < startDate
        ? 'The end date cannot be before the start date.'
        : undefined,
  };
  const program = reference.data?.programs?.find((p) => p.id === programId);
  const position = reference.data?.positions?.find((p) => p.id === positionId);
  return (
    <FormDialog
      open
      title="New eligibility requirement"
      submitLabel="Create requirement"
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      size="lg"
      onSubmit={() => {
        setTouched(true);
        if (errors.type || errors.enforcement || errors.start || errors.end) return;
        const body = {
          qualificationTypeId: typeId,
          programId: programId || undefined,
          positionId: positionId || undefined,
          engagementKind: (kind || undefined) as (typeof ENGAGEMENT_KINDS)[number] | undefined,
          startDate,
          endDate: endDate || undefined,
          enforcement: enforcement as 'BLOCKING' | 'ADVISORY',
          note: optionalText(note),
        };
        void action
          .run(() =>
            apiRequest('/organization/eligibility-requirements', {
              method: 'POST',
              body,
              csrfToken,
              idempotencyKey: operation.keyFor(body),
              schema: eligibilityRequirementSchema,
            }),
          )
          .then((res) => {
            if (res) onDone(res.data);
          });
      }}
      notice={
        typeId ? (
          <p className="rounded-control bg-canvas px-3 py-2 text-sm text-ink">
            {types.data?.items.find((t) => t.id === typeId)?.name ?? 'This qualification'} will be
            expected for{' '}
            {requirementScope({
              program: program ? { id: program.id, name: program.name } : null,
              position: position ? { id: position.id, title: position.name } : null,
              engagementKind: (kind || null) as EligibilityRequirement['engagementKind'],
            })}
            {startDate ? `, ${formatPeriod(startDate, endDate || null).toLowerCase()}` : ''}.
          </p>
        ) : null
      }
    >
      <Select
        label="Qualification type (required)"
        value={typeId}
        onChange={(e) => setTypeId(e.target.value)}
        error={touched ? (errors.type ?? api.qualificationTypeId) : api.qualificationTypeId}
        options={[
          { value: '', label: types.data ? 'Choose a type' : 'Loading…' },
          ...(types.data?.items ?? []).map((t) => ({ value: t.id, label: t.name })),
        ]}
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <Select
          label="Program"
          value={programId}
          onChange={(e) => setProgramId(e.target.value)}
          error={api.programId}
          options={[
            { value: '', label: 'Any program' },
            ...(reference.data?.programs ?? []).map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
        <Select
          label="Position"
          value={positionId}
          onChange={(e) => setPositionId(e.target.value)}
          error={api.positionId}
          options={[
            { value: '', label: 'Any position' },
            ...(reference.data?.positions ?? []).map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
        <Select
          label="Engagement kind"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          options={[
            { value: '', label: 'Any kind' },
            ...ENGAGEMENT_KINDS.map((k) => ({ value: k, label: ENGAGEMENT_KIND[k]?.label ?? k })),
          ]}
        />
      </div>
      <Select
        label="Scheduling enforcement (required)"
        value={enforcement}
        onChange={(e) => setEnforcement(e.target.value)}
        error={touched ? (errors.enforcement ?? api.enforcement) : api.enforcement}
        hint="Blocking: a duty cannot be published or covered by someone who does not meet it (once enforcement is activated). Advisory: a warning that must be acknowledged."
        options={[
          { value: '', label: 'Choose' },
          { value: 'BLOCKING', label: 'Blocking (mandatory safeguarding)' },
          { value: 'ADVISORY', label: 'Advisory (warn and acknowledge)' },
        ]}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Starts (required)"
          type="date"
          value={startDate}
          onChange={(e) => setStartDate(e.target.value)}
          error={touched ? (errors.start ?? api.startDate) : api.startDate}
        />
        <Field
          label="Ends (optional)"
          type="date"
          value={endDate}
          onChange={(e) => setEndDate(e.target.value)}
          error={touched ? (errors.end ?? api.endDate) : api.endDate}
          hint="Inclusive. Leave empty for no end."
        />
      </div>
      <TextArea
        label="Note (optional)"
        value={note}
        maxLength={1000}
        onChange={(e) => setNote(e.target.value)}
        error={api.note}
      />
    </FormDialog>
  );
}

function EndRequirementDialog({
  requirement,
  onClose,
  onDone,
}: {
  requirement: EligibilityRequirement;
  onClose: () => void;
  onDone: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [endDate, setEndDate] = useState('');
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const errors = {
    end: !endDate
      ? 'Choose the last day it applies.'
      : endDate < requirement.startDate
        ? 'It cannot end before it starts.'
        : undefined,
    reason: reason.trim() ? undefined : 'Enter a reason.',
  };
  return (
    <FormDialog
      open
      title={`End the requirement for ${requirement.qualificationType.name}`}
      submitLabel="End requirement"
      tone="danger"
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onReload={onDone}
      notice={
        <p className="text-sm text-ink-muted">
          {requirementScope(requirement)},{' '}
          {formatPeriod(requirement.startDate, requirement.endDate).toLowerCase()}. Ending keeps the
          record; it can only be moved earlier.
        </p>
      }
      onSubmit={() => {
        setTouched(true);
        if (errors.end || errors.reason) return;
        void action
          .run(() =>
            apiRequest(`/organization/eligibility-requirements/${requirement.id}/end`, {
              method: 'POST',
              body: { version: requirement.version, endDate, reason: reason.trim() },
              csrfToken,
              schema: eligibilityRequirementSchema,
            }),
          )
          .then((res) => {
            if (res) onDone();
          });
      }}
    >
      <Field
        label="Last day it applies (required)"
        type="date"
        value={endDate}
        onChange={(e) => setEndDate(e.target.value)}
        error={touched ? errors.end : null}
        hint={`Starts ${formatCalendarDate(requirement.startDate)}.`}
      />
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        error={touched ? errors.reason : null}
      />
    </FormDialog>
  );
}
