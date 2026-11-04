'use client';

import { Pencil, Plus, Power } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { z } from 'zod';
import { ReasonDialog } from '@/components/admin/reason-dialog';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { PageHeading, StatusBadge } from '@/components/ui/feedback';
import { apiRequest } from '@/lib/api-client';
import { useIdempotentOperation } from '@/lib/idempotency';
import { RECORD_STATUS } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { type Column, ManagementList } from './management-list';
import { type FieldSpec, type FormValues, RecordFormDialog } from './record-form-dialog';

/** Only the version (detail routes may return more than the list item). */
const versionOnly = z.object({ version: z.number() }).loose();

export interface AdminRecord {
  readonly id: string;
  readonly status: 'ACTIVE' | 'INACTIVE';
  readonly version: number;
}

interface Page<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

export interface RecordAdminConfig<T extends AdminRecord> {
  /** "position" / "work location". */
  readonly singular: string;
  readonly plural: string;
  readonly title: string;
  readonly description: string;
  /** API collection, e.g. `/organization/positions`. */
  readonly apiPath: string;
  readonly listSchema: z.ZodType<Page<T>>;
  readonly itemSchema: z.ZodType<T>;
  readonly fields: readonly FieldSpec[];
  readonly searchPlaceholder: string;
  readonly emptyText: string;
  readonly nameOf: (item: T) => string;
  /** Form values of an existing record. */
  readonly toValues: (item: T) => FormValues;
  readonly createBody: (values: FormValues) => Record<string, unknown>;
  /** Only the changed fields (`null` clears an optional field). */
  readonly updateBody: (item: T, values: FormValues) => Record<string, unknown>;
  /** Data columns (status and actions are added). */
  readonly columns: readonly Column<T>[];
  /** Lines under the name on the mobile card. */
  readonly cardDetails: (item: T) => ReactNode;
}

/**
 * List, create, edit, deactivate and reactivate one kind of organization record that has no
 * detail page of its own (positions, work locations). Actions appear only to holders of
 * `organization.manage`; the API authorises every request. Deactivation is reversible and
 * never deletes anything.
 */
export function RecordAdminView<T extends AdminRecord>({
  config,
}: {
  config: RecordAdminConfig<T>;
}) {
  const { perms, csrfToken } = useSession();
  const canManage = perms.hasOrg('organization.manage');
  const operation = useIdempotentOperation();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<T | null>(null);
  const [toggling, setToggling] = useState<T | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const changed = (message: string) => {
    setNotice(message);
    setRefresh((n) => n + 1);
  };

  async function create(values: FormValues) {
    const body = config.createBody(values);
    const res = await apiRequest(config.apiPath, {
      method: 'POST',
      csrfToken,
      schema: config.itemSchema,
      body,
      idempotencyKey: operation.keyFor(body),
    });
    operation.reset();
    setCreating(false);
    changed(`${capitalize(config.singular)} “${config.nameOf(res.data)}” created.`);
  }

  async function update(item: T, values: FormValues) {
    const changes = config.updateBody(item, values);
    if (Object.keys(changes).length === 0) {
      setEditing(null);
      return;
    }
    const res = await apiRequest(`${config.apiPath}/${item.id}`, {
      method: 'PATCH',
      csrfToken,
      schema: config.itemSchema,
      body: { version: item.version, ...changes },
    });
    setEditing(null);
    changed(`${capitalize(config.singular)} “${config.nameOf(res.data)}” saved.`);
  }

  async function toggle(item: T, reason: string) {
    const action = item.status === 'ACTIVE' ? 'deactivate' : 'reactivate';
    await apiRequest(`${config.apiPath}/${item.id}/${action}`, {
      method: 'POST',
      csrfToken,
      schema: config.itemSchema,
      body: { version: item.version, reason },
    });
    setToggling(null);
    changed(
      `${capitalize(config.singular)} “${config.nameOf(item)}” ${action === 'deactivate' ? 'deactivated' : 'reactivated'}.`,
    );
  }

  /** Whether the record's version moved on since it was listed (a stale edit). */
  async function isStale(item: T): Promise<boolean> {
    const latest = await apiRequest(`${config.apiPath}/${item.id}`, { schema: versionOnly });
    return latest.data.version !== item.version;
  }

  const actions = (item: T) =>
    canManage ? (
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          onClick={() => setEditing(item)}
          icon={<Pencil aria-hidden className="size-4" />}
          aria-label={`Edit ${config.nameOf(item)}`}
        >
          Edit
        </Button>
        <Button
          variant="ghost"
          onClick={() => setToggling(item)}
          icon={<Power aria-hidden className="size-4" />}
          aria-label={`${item.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'} ${config.nameOf(item)}`}
        >
          {item.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'}
        </Button>
      </div>
    ) : null;

  const statusBadge = (item: T) => {
    const s = RECORD_STATUS[item.status];
    return <StatusBadge tone={s?.tone}>{s?.label ?? item.status}</StatusBadge>;
  };

  const createButton = canManage ? (
    <Button onClick={() => setCreating(true)} icon={<Plus aria-hidden className="size-4" />}>
      New {config.singular}
    </Button>
  ) : null;

  return (
    <div className="space-y-6">
      <PageHeading title={config.title} description={config.description} actions={createButton} />
      {notice ? <Alert tone="success">{notice}</Alert> : null}

      <ManagementList<T>
        label={config.plural}
        apiPath={config.apiPath}
        schema={config.listSchema}
        searchPlaceholder={config.searchPlaceholder}
        refreshKey={refresh}
        emptyTitle={`No ${config.plural} yet`}
        emptyText={config.emptyText}
        emptyAction={createButton}
        columns={[
          ...config.columns,
          { header: 'Status', cell: statusBadge },
          ...(canManage ? [{ header: 'Actions', srOnlyHeader: true, cell: actions }] : []),
        ]}
        card={(item) => (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium break-words text-ink">{config.nameOf(item)}</span>
              {statusBadge(item)}
            </div>
            <div className="text-sm text-ink-muted">{config.cardDetails(item)}</div>
            {actions(item)}
          </div>
        )}
      />

      {canManage ? (
        <>
          <RecordFormDialog
            open={creating}
            onClose={() => setCreating(false)}
            title={`New ${config.singular}`}
            fields={config.fields}
            initial={{}}
            submitLabel={`Create ${config.singular}`}
            onSubmit={create}
          />
          {editing ? (
            <RecordFormDialog
              key={`${editing.id}-${editing.version}`}
              open
              onClose={() => setEditing(null)}
              title={`Edit ${config.singular}`}
              fields={config.fields}
              initial={config.toValues(editing)}
              submitLabel="Save changes"
              onSubmit={(values) => update(editing, values)}
              isStale={() => isStale(editing)}
              onReload={() => {
                setEditing(null);
                setRefresh((n) => n + 1);
              }}
            />
          ) : null}
          {toggling ? (
            <ReasonDialog
              open
              onClose={() => setToggling(null)}
              title={`${toggling.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'} ${config.nameOf(toggling)}?`}
              description={
                toggling.status === 'ACTIVE'
                  ? `Deactivation is not deletion: the ${config.singular} and its history are kept, and you can reactivate it later.`
                  : `The ${config.singular} becomes available for use again.`
              }
              confirmLabel={toggling.status === 'ACTIVE' ? 'Deactivate' : 'Reactivate'}
              tone={toggling.status === 'ACTIVE' ? 'danger' : 'primary'}
              onConfirm={(reason) => toggle(toggling, reason)}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
