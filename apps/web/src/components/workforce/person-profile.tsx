'use client';

import {
  AGE_CATEGORIES,
  type AgeCategory,
  contactPointSchema,
  EMPLOYEE_ID_PATTERN,
  type PersonDetail,
  personDetailSchema,
  personLifecycleResponseSchema,
  type WorkContact,
} from '@iok/contracts';
import {
  ArrowLeft,
  Clock,
  Hash,
  Mail,
  Pencil,
  Phone,
  Plus,
  Power,
  Star,
  Trash2,
  UserCog,
} from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { ReasonDialog } from '@/components/admin/reason-dialog';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { apiRequest } from '@/lib/api-client';
import { AGE_CATEGORY } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf } from '@/lib/workforce';
import { DocumentsSection } from '@/components/documents/documents-section';
import {
  EligibilitySection,
  QualificationsSection,
} from '@/components/documents/qualifications-section';
import { ScheduleSection } from '@/components/scheduling/schedule-section';
import { AccountLinkSection } from './account-link-section';
import { EngagementsSection } from './engagements-section';
import { HistorySection } from './history-section';
import { ProtectedSection } from './protected-section';
import { SupervisionSection } from './supervision-section';
import { Detail, FormDialog, PersonStatusBadge, useAction } from './ui';

/**
 * One Person's profile (Phase 2, Batch 2.6; ARCHITECTURE §11.2): identity, relationships and
 * program assignments, protected personal details (revealed on request), the linked account
 * and record history. Tier-1 data only unless a section is opened by an authorized user;
 * hidden and missing Persons look the same (404). Every control is a convenience: the API
 * authorizes each request.
 */
export function PersonProfile({ id }: { id: string }) {
  const { perms } = useSession();
  const params = useSearchParams();
  const person = useApiQuery(`/people/${id}`, personDetailSchema);
  // Review M4: any change on the profile (work, supervision, lifecycle) refreshes the
  // Supervisors and History sections too, which do not depend on the Person's version alone.
  const [revision, setRevision] = useState(0);
  const [docsRevision, setDocsRevision] = useState(0);
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning'; text: string } | null>(
    params.get('created') ? { tone: 'success', text: 'Person added.' } : null,
  );
  const canManage = perms.hasOrg('workforce.manage');

  if (person.error) {
    return (
      <div className="space-y-4">
        <BackLink />
        {person.error.status === 404 ? (
          <Alert tone="info" title="This person is not available">
            The record does not exist or is not visible with your access.
          </Alert>
        ) : (
          <>
            <ApiErrorAlert error={person.error} title="The person could not be loaded" />
            <Button variant="secondary" onClick={person.reload}>
              Try again
            </Button>
          </>
        )}
      </div>
    );
  }
  if (!person.data) return <Spinner label="Loading the person" />;
  const p = person.data;
  const primaryEmail = p.workContacts.find((c) => c.kind === 'EMAIL' && c.isPrimary);
  const changed = (text: string, tone: 'success' | 'warning' = 'success') => {
    setRevision((n) => n + 1);
    setNotice({ tone, text });
    person.reload();
  };

  return (
    <div className="space-y-6">
      <BackLink />
      <PageHeading
        title={
          <span className="flex flex-wrap items-center gap-3">
            <span className="break-words">{p.displayName}</span>
            <PersonStatusBadge status={p.status} />
          </span>
        }
        description={primaryEmail ? primaryEmail.value : undefined}
        actions={
          <>
            {/* Phase 4.8 F1: the API decides whether this Person's attendance is visible. */}
            {perms.hasUnit('attendance.read') && p.status !== 'MERGED' ? (
              <Link
                href={`/attendance/people/${p.id}`}
                className="inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted"
              >
                <Clock aria-hidden className="size-4" />
                View attendance
              </Link>
            ) : null}
            {canManage && p.status !== 'MERGED' ? (
              <LifecycleAction person={p} onDone={changed} />
            ) : null}
          </>
        }
      />
      {notice ? (
        <Alert
          tone={notice.tone}
          title={notice.tone === 'warning' ? 'Done, with a warning' : undefined}
        >
          {notice.text}
        </Alert>
      ) : null}

      <IdentitySection
        person={p}
        canManage={canManage}
        onChanged={changed}
        onReload={person.reload}
      />
      <EngagementsSection person={p} onChanged={changed} onReload={person.reload} />
      {/* Batch 2.9: keyed by Person, so another record never shows this one's list. */}
      <SupervisionSection key={`sup-${p.id}-${revision}`} person={p} onChanged={changed} />
      {/* Batch 3.6: keyed by Person; the API scopes the duties it returns. */}
      {perms.hasUnit('schedules.read') ? (
        <ScheduleSection key={`schedule-${p.id}-${revision}`} personId={p.id} />
      ) : null}
      {/* Keyed by Person: another record never shows what was revealed for this one. */}
      <ProtectedSection key={p.id} person={p} />
      <AccountLinkSection person={p} onChanged={changed} />
      <HistorySection key={`${p.id}-${p.version}-${revision}`} personId={p.id} />
      {/* Batch 2.11: keyed by Person, so nothing from another record is ever shown here. */}
      {perms.hasUnit('documents.read') ? (
        <>
          <DocumentsSection
            key={`docs-${p.id}`}
            person={p}
            onChanged={() => setDocsRevision((n) => n + 1)}
          />
          <QualificationsSection
            key={`quals-${p.id}`}
            person={p}
            onChanged={() => setRevision((n) => n + 1)}
            documentsRevision={docsRevision}
          />
          <EligibilitySection key={`elig-${p.id}-${revision}`} person={p} />
        </>
      ) : null}
    </div>
  );
}

function BackLink() {
  // Program and supervisor-scoped readers reach profiles from My Team (Batch 2.9); the
  // organisation-wide directory is not theirs.
  const { perms } = useSession();
  const team = !perms.hasOrg('workforce.read');
  return (
    <Link
      href={team ? '/team' : '/workforce'}
      className="inline-flex items-center gap-1 text-sm font-medium text-brand-700 hover:underline"
    >
      <ArrowLeft aria-hidden className="size-4" />
      {team ? 'My team' : 'Workforce directory'}
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function LifecycleAction({
  person,
  onDone,
}: {
  person: PersonDetail;
  onDone: (text: string, tone?: 'success' | 'warning') => void;
}) {
  const { csrfToken } = useSession();
  const [open, setOpen] = useState(false);
  const active = person.status === 'ACTIVE';
  return (
    <>
      <Button
        variant={active ? 'ghost' : 'secondary'}
        onClick={() => setOpen(true)}
        icon={<Power aria-hidden className="size-4" />}
      >
        {active ? 'Deactivate' : 'Reactivate'}
      </Button>
      {open ? (
        <ReasonDialog
          open
          onClose={() => setOpen(false)}
          title={active ? `Deactivate ${person.displayName}?` : `Reactivate ${person.displayName}?`}
          description={
            active
              ? 'The record and its history are kept. A person with current or upcoming engagements cannot be deactivated: end or cancel those first. A linked account is not changed.'
              : 'The record becomes active again. Ended engagements stay ended.'
          }
          confirmLabel={active ? 'Deactivate' : 'Reactivate'}
          tone={active ? 'danger' : 'primary'}
          onConfirm={async (reason) => {
            const res = await apiRequest(
              `/people/${person.id}/${active ? 'deactivate' : 'reactivate'}`,
              {
                method: 'POST',
                csrfToken,
                schema: personLifecycleResponseSchema,
                body: { version: person.version, reason },
              },
            );
            setOpen(false);
            if (res.data.warnings.includes('linked_account_active')) {
              onDone(
                'Person deactivated. Their linked account is still active and was not changed: it keeps its own roles until an administrator changes it.',
                'warning',
              );
            } else {
              onDone(active ? 'Person deactivated.' : 'Person reactivated.');
            }
          }}
        />
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Identity and work contacts
// ---------------------------------------------------------------------------

function IdentitySection({
  person,
  canManage,
  onChanged,
  onReload,
}: {
  person: PersonDetail;
  canManage: boolean;
  onChanged: (text: string) => void;
  onReload: () => void;
}) {
  const { perms, isOwner } = useSession();
  const [editing, setEditing] = useState(false);
  const [settingId, setSettingId] = useState(false);
  const [reclassifying, setReclassifying] = useState(false);
  const [addingContact, setAddingContact] = useState(false);
  const editable = canManage && person.status === 'ACTIVE';
  const canReclassify =
    editable && person.ageCategory !== undefined && perms.hasOrg('workforce.read_minors');

  return (
    <Card aria-labelledby="identity-heading">
      <CardHeader
        title={<span id="identity-heading">Identity</span>}
        description="Names and work contacts."
        action={
          editable ? (
            <Button
              variant="secondary"
              onClick={() => setEditing(true)}
              icon={<Pencil aria-hidden className="size-4" />}
            >
              Edit names
            </Button>
          ) : null
        }
      />
      <CardBody className="space-y-5">
        <dl className="grid gap-x-6 gap-y-4 text-sm sm:grid-cols-2">
          <Detail term="Legal given name(s)">{person.legalGivenNames}</Detail>
          <Detail term="Legal family name">{person.legalFamilyName ?? 'None'}</Detail>
          <Detail term="Preferred name">{person.preferredName ?? 'None'}</Detail>
          <Detail term="Employee ID">
            <span className="flex flex-wrap items-center gap-2">
              {person.employeeId ? (
                <span className="font-mono tabular-nums">{person.employeeId}</span>
              ) : (
                <StatusBadge tone="warning">No employee ID</StatusBadge>
              )}
              {/* ID-2/ID-3: anyone who manages profiles assigns a missing ID; only an Owner
                  corrects one. The API enforces both. */}
              {editable && (!person.employeeId || isOwner) ? (
                <Button
                  variant="ghost"
                  onClick={() => setSettingId(true)}
                  icon={<Hash aria-hidden className="size-4" />}
                >
                  {person.employeeId ? 'Correct' : 'Assign employee ID'}
                </Button>
              ) : null}
            </span>
          </Detail>
          <Detail term="Status">
            <PersonStatusBadge status={person.status} />
          </Detail>
          {person.ageCategory ? (
            <Detail term="Age category">
              <span className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={person.ageProtected ? 'warning' : 'neutral'}>
                  {AGE_CATEGORY[person.ageCategory]?.label ?? person.ageCategory}
                </StatusBadge>
                {person.ageProtected ? (
                  <span className="text-ink-muted">Protected record</span>
                ) : null}
                {canReclassify ? (
                  <Button
                    variant="ghost"
                    onClick={() => setReclassifying(true)}
                    icon={<UserCog aria-hidden className="size-4" />}
                  >
                    Change
                  </Button>
                ) : null}
              </span>
            </Detail>
          ) : null}
        </dl>

        <section aria-labelledby="work-contacts-heading" className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 id="work-contacts-heading" className="text-sm font-semibold text-ink">
              Work contacts
            </h3>
            {editable ? (
              <Button
                variant="ghost"
                onClick={() => setAddingContact(true)}
                icon={<Plus aria-hidden className="size-4" />}
              >
                Add work contact
              </Button>
            ) : null}
          </div>
          {person.workContacts.length === 0 ? (
            <p className="text-sm text-ink-muted">No work contacts recorded.</p>
          ) : (
            <ul className="divide-y divide-line rounded-control border border-line">
              {person.workContacts.map((c) => (
                <WorkContactRow
                  key={c.id}
                  personId={person.id}
                  contact={c}
                  editable={editable}
                  onChanged={onChanged}
                  onReload={onReload}
                />
              ))}
            </ul>
          )}
        </section>
      </CardBody>

      {editing ? (
        <EditNamesDialog
          person={person}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onChanged('Names saved.');
          }}
          onReload={() => {
            setEditing(false);
            onReload();
          }}
        />
      ) : null}
      {settingId ? (
        <EmployeeIdDialog
          person={person}
          onClose={() => setSettingId(false)}
          onSaved={(text) => {
            setSettingId(false);
            onChanged(text);
          }}
          onReload={() => {
            setSettingId(false);
            onReload();
          }}
        />
      ) : null}
      {reclassifying ? (
        <ReclassifyDialog
          person={person}
          onClose={() => setReclassifying(false)}
          onSaved={() => {
            setReclassifying(false);
            onChanged('Age category changed.');
          }}
          onReload={() => {
            setReclassifying(false);
            onReload();
          }}
        />
      ) : null}
      {addingContact ? (
        <AddWorkContactDialog
          personId={person.id}
          onClose={() => setAddingContact(false)}
          onSaved={() => {
            setAddingContact(false);
            onChanged('Work contact added.');
          }}
        />
      ) : null}
    </Card>
  );
}

function WorkContactRow({
  personId,
  contact,
  editable,
  onChanged,
  onReload,
}: {
  personId: string;
  contact: WorkContact;
  editable: boolean;
  onChanged: (text: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const [archiving, setArchiving] = useState(false);
  const { busy, error, run } = useAction();
  const Icon = contact.kind === 'EMAIL' ? Mail : Phone;
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-2">
        <Icon aria-hidden className="size-4 shrink-0 text-ink-subtle" />
        <span className="min-w-0 break-all text-ink">{contact.value}</span>
        <span className="sr-only">{contact.kind === 'EMAIL' ? 'email' : 'phone'}</span>
        {contact.isPrimary ? <StatusBadge tone="info">Primary</StatusBadge> : null}
      </div>
      {editable ? (
        <div className="flex flex-wrap gap-1">
          {!contact.isPrimary ? (
            <Button
              variant="ghost"
              loading={busy}
              icon={<Star aria-hidden className="size-4" />}
              aria-label={`Make ${contact.value} primary`}
              onClick={() =>
                void run(async () => {
                  await apiRequest(`/people/${personId}/contacts/${contact.id}`, {
                    method: 'PATCH',
                    csrfToken,
                    schema: contactPointSchema,
                    body: { version: contact.version, isPrimary: true },
                  });
                  onChanged('Primary contact changed.');
                })
              }
            >
              Make primary
            </Button>
          ) : null}
          <Button
            variant="ghost"
            icon={<Trash2 aria-hidden className="size-4" />}
            aria-label={`Archive ${contact.value}`}
            onClick={() => setArchiving(true)}
          >
            Archive
          </Button>
        </div>
      ) : null}
      {error ? (
        <div className="sm:basis-full">
          <ApiErrorAlert error={error} />
          {error.code === 'CONFLICT' ? (
            <Button variant="secondary" className="mt-2" onClick={onReload}>
              Load the latest record
            </Button>
          ) : null}
        </div>
      ) : null}
      {archiving ? (
        <ReasonDialog
          open
          onClose={() => setArchiving(false)}
          title={`Archive ${contact.value}?`}
          description="The contact is kept in the record history but no longer used. To change a contact's kind, archive it and add a new one."
          confirmLabel="Archive"
          reasonRequired={false}
          reasonLabel="Reason (optional)"
          onConfirm={async (reason) => {
            await apiRequest(`/people/${personId}/contacts/${contact.id}/archive`, {
              method: 'POST',
              csrfToken,
              schema: contactPointSchema,
              body: { version: contact.version, ...(reason ? { reason } : {}) },
            });
            setArchiving(false);
            onChanged('Work contact archived.');
          }}
        />
      ) : null}
    </li>
  );
}

function EditNamesDialog({
  person,
  onClose,
  onSaved,
  onReload,
}: {
  person: PersonDetail;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [given, setGiven] = useState(person.legalGivenNames);
  const [family, setFamily] = useState(person.legalFamilyName ?? '');
  const [preferred, setPreferred] = useState(person.preferredName ?? '');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const changes: Record<string, string | null> = {};
    if (given.trim() !== person.legalGivenNames) changes.legalGivenNames = given.trim();
    if ((family.trim() || null) !== person.legalFamilyName)
      changes.legalFamilyName = family.trim() || null;
    if ((preferred.trim() || null) !== person.preferredName)
      changes.preferredName = preferred.trim() || null;
    const legal = 'legalGivenNames' in changes || 'legalFamilyName' in changes;
    const found: Record<string, string> = {};
    if (!given.trim()) found.legalGivenNames = 'Enter the legal given name(s).';
    if (legal && !reason.trim()) found.reason = 'A legal-name change needs a reason.';
    if (Object.keys(changes).length === 0) found.legalGivenNames = 'Change at least one name.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    void run(async () => {
      await apiRequest(`/people/${person.id}`, {
        method: 'PATCH',
        csrfToken,
        schema: personDetailSchema,
        body: {
          version: person.version,
          ...changes,
          ...(reason.trim() ? { reason: reason.trim() } : {}),
        },
      });
      onSaved();
    });
  }

  const errors = {
    ...fieldErrorsOf(error, ['legalGivenNames', 'legalFamilyName', 'preferredName', 'reason']),
    ...local,
  };
  return (
    <FormDialog
      open
      title="Edit names"
      description="A change to a legal name needs a reason; it is kept in the record history."
      submitLabel="Save names"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
    >
      <Field
        label="Legal given name(s) (required)"
        value={given}
        maxLength={200}
        autoComplete="off"
        error={errors.legalGivenNames ?? null}
        onChange={(e) => setGiven(e.target.value)}
      />
      <Field
        label="Legal family name (optional)"
        value={family}
        maxLength={200}
        autoComplete="off"
        error={errors.legalFamilyName ?? null}
        onChange={(e) => setFamily(e.target.value)}
      />
      <Field
        label="Preferred name (optional)"
        value={preferred}
        maxLength={200}
        autoComplete="off"
        error={errors.preferredName ?? null}
        onChange={(e) => setPreferred(e.target.value)}
      />
      <TextArea
        label="Reason (required for a legal-name change)"
        value={reason}
        maxLength={1000}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

/**
 * Assign a missing employee ID (legacy remediation) or, for an Owner, correct one. A correction
 * retires the previous ID permanently; attendance history stays with the person.
 */
function EmployeeIdDialog({
  person,
  onClose,
  onSaved,
  onReload,
}: {
  person: PersonDetail;
  onClose: () => void;
  onSaved: (text: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const correcting = person.employeeId !== null;
  const [employeeId, setEmployeeId] = useState('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (!EMPLOYEE_ID_PATTERN.test(employeeId.trim())) {
      found.employeeId = 'Enter the employee ID: 5 to 10 digits (0-9), not all zeros.';
    }
    if (!reason.trim()) found.reason = 'Enter a reason.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    void run(async () => {
      await apiRequest(`/people/${person.id}/employee-id`, {
        method: 'POST',
        csrfToken,
        schema: personDetailSchema,
        body: { version: person.version, employeeId: employeeId.trim(), reason: reason.trim() },
      });
      onSaved(correcting ? 'Employee ID corrected.' : 'Employee ID assigned.');
    });
  }

  return (
    <FormDialog
      open
      title={correcting ? 'Correct employee ID' : 'Assign employee ID'}
      description={
        correcting
          ? `The current ID ${person.employeeId} will be retired permanently and can never be given to anyone again. Attendance history stays with this person. The person signs in at the kiosk with the new ID and the same PIN.`
          : 'This profile has no employee ID yet. The ID is permanent, is used with a private PIN at the attendance kiosk, and is never reused.'
      }
      submitLabel={correcting ? 'Correct employee ID' : 'Assign employee ID'}
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
    >
      <Field
        label={correcting ? 'New employee ID (required)' : 'Employee ID (required)'}
        hint="5 to 10 digits, not all zeros, kept exactly as typed."
        value={employeeId}
        inputMode="numeric"
        maxLength={10}
        autoComplete="off"
        error={local.employeeId ?? null}
        onChange={(e) => setEmployeeId(e.target.value)}
      />
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={1000}
        error={local.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

function ReclassifyDialog({
  person,
  onClose,
  onSaved,
  onReload,
}: {
  person: PersonDetail;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [category, setCategory] = useState<AgeCategory | ''>('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (!category) found.ageCategory = 'Choose the new age category.';
    if (!reason.trim()) found.reason = 'Enter a reason.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    void run(async () => {
      await apiRequest(`/people/${person.id}/age-classification`, {
        method: 'POST',
        csrfToken,
        schema: personDetailSchema,
        body: { version: person.version, ageCategory: category, reason: reason.trim() },
      });
      onSaved();
    });
  }

  return (
    <FormDialog
      open
      title="Change age category"
      description="Reclassification is a safeguarding decision. A recorded date of birth that contradicts the category keeps the record protected."
      submitLabel="Change category"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
    >
      <Select
        label="New age category (required)"
        value={category}
        error={local.ageCategory ?? null}
        onChange={(e) => setCategory(e.target.value as AgeCategory | '')}
        options={[
          { value: '', label: 'Choose a category' },
          ...AGE_CATEGORIES.filter((c) => c !== person.ageCategory).map((c) => ({
            value: c,
            label: AGE_CATEGORY[c]?.label ?? c,
          })),
        ]}
      />
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={1000}
        error={local.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

function AddWorkContactDialog({
  personId,
  onClose,
  onSaved,
}: {
  personId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [kind, setKind] = useState<'EMAIL' | 'PHONE'>('EMAIL');
  const [value, setValue] = useState('');
  const [primary, setPrimary] = useState(false);
  const [local, setLocal] = useState<string | null>(null);

  function submit() {
    if (!value.trim()) {
      setLocal(kind === 'EMAIL' ? 'Enter the email address.' : 'Enter the phone number.');
      return;
    }
    setLocal(null);
    void run(async () => {
      await apiRequest(`/people/${personId}/contacts`, {
        method: 'POST',
        csrfToken,
        schema: contactPointSchema,
        body: { kind, purpose: 'WORK', value: value.trim(), isPrimary: primary },
      });
      onSaved();
    });
  }

  return (
    <FormDialog
      open
      title="Add a work contact"
      description="Work contacts are visible to everyone who can see this person."
      submitLabel="Add contact"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
    >
      <Select
        label="Kind"
        value={kind}
        onChange={(e) => setKind(e.target.value as 'EMAIL' | 'PHONE')}
        options={[
          { value: 'EMAIL', label: 'Email' },
          { value: 'PHONE', label: 'Phone' },
        ]}
      />
      <Field
        label={kind === 'EMAIL' ? 'Email address (required)' : 'Phone number (required)'}
        type={kind === 'EMAIL' ? 'email' : 'tel'}
        value={value}
        maxLength={320}
        autoComplete="off"
        error={local ?? fieldErrorsOf(error, ['value']).value ?? null}
        onChange={(e) => setValue(e.target.value)}
      />
      <label className="flex items-center gap-2 text-sm text-ink">
        <input
          type="checkbox"
          checked={primary}
          onChange={(e) => setPrimary(e.target.checked)}
          className="size-4 accent-brand-600"
        />
        Make this the primary {kind === 'EMAIL' ? 'email' : 'phone'}
      </label>
    </FormDialog>
  );
}
