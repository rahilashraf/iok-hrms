'use client';

import {
  AGE_VERIFICATION_METHODS,
  contactPointSchema,
  emergencyContactRecordSchema,
  type PersonDetail,
  type ProtectedDetails,
  protectedDetailsSchema,
} from '@iok/contracts';
import { EyeOff, Lock, Pencil, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { ReasonDialog } from '@/components/admin/reason-dialog';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { apiRequest } from '@/lib/api-client';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { AGE_CATEGORY, AGE_VERIFICATION_METHOD } from '@/lib/labels';
import { useSession } from '@/lib/session-context';
import { fieldErrorsOf, isCalendarDate } from '@/lib/workforce';
import { Detail, ErrorWithReload, FormDialog, useAction } from './ui';
import { useProtectedReveal } from './use-protected-reveal';

/**
 * Protected personal details (tier 2): collapsed by default and never prefetched. "Show
 * protected details" calls the audited `GET /people/:id/protected-details`; the values live
 * only in this component's memory and are cleared when hidden, when the record changes and
 * when the page is left. Never in the URL, the page title, storage or logs.
 */
export function ProtectedSection({ person }: { person: PersonDetail }) {
  const { perms, csrfToken } = useSession();
  // Batch 2.9: `read_protected` may be held at a program or supervisor scope (the API checks
  // that it covers this Person and audits every reveal); edits stay organisation-wide.
  const canRead = perms.hasUnit('workforce.read_protected');
  const canEdit = canRead && perms.hasOrg('workforce.manage') && person.status === 'ACTIVE';
  const reveal = useProtectedReveal(`/people/${person.id}/protected-details`);
  const { details, busy, error } = reveal;
  const [editing, setEditing] = useState<'dob' | 'personal' | 'emergency' | null>(null);
  const [archiving, setArchiving] = useState<{
    kind: 'personal' | 'emergency';
    id: string;
    version: number;
    label: string;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (!canRead) return null;

  const changed = (message: string) => {
    setEditing(null);
    setArchiving(null);
    setNotice(message);
    // Re-read the saved values; hiding meanwhile cancels this and discards its response.
    void reveal.refresh();
  };

  return (
    <Card aria-labelledby="protected-heading">
      <CardHeader
        title={
          <span id="protected-heading" className="inline-flex items-center gap-2">
            <Lock aria-hidden className="size-4" />
            Protected personal details
          </span>
        }
        description="Date of birth, age verification, personal and emergency contacts. Each view is recorded in the audit log."
        action={
          reveal.open ? (
            // Offered while a request is in flight too: hiding cancels it.
            <Button
              variant="secondary"
              onClick={() => {
                reveal.hide();
                setNotice(null);
              }}
              icon={<EyeOff aria-hidden className="size-4" />}
            >
              Hide protected details
            </Button>
          ) : (
            <Button
              variant="secondary"
              onClick={() => {
                // An explicit Show: a notice from a change saved while hidden is stale.
                setNotice(null);
                void reveal.show();
              }}
            >
              Show protected details
            </Button>
          )
        }
      />
      <CardBody className="space-y-4">
        {error ? <ErrorWithReload error={error} /> : null}
        {!details ? (
          <p className="text-sm text-ink-muted">
            {busy ? 'Loading protected details…' : 'Hidden. Show them only when you need them.'}
          </p>
        ) : (
          <div className="space-y-5" aria-live="polite">
            {notice ? <Alert tone="success">{notice}</Alert> : null}
            <section aria-label="Age" className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-ink">Age</h3>
                {canEdit ? (
                  <Button
                    variant="ghost"
                    icon={<Pencil aria-hidden className="size-4" />}
                    onClick={() => setEditing('dob')}
                  >
                    Edit
                  </Button>
                ) : null}
              </div>
              <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
                <Detail term="Date of birth">
                  {details.dateOfBirth ? formatCalendarDate(details.dateOfBirth) : 'Not recorded'}
                </Detail>
                <Detail term="Age verification">
                  {details.ageVerification.status === 'VERIFIED'
                    ? `Verified${details.ageVerification.method ? ` (${AGE_VERIFICATION_METHOD[details.ageVerification.method]})` : ''}${details.ageVerification.verifiedAt ? `, ${formatDateTime(details.ageVerification.verifiedAt)}` : ''}`
                    : 'Not verified'}
                </Detail>
                <Detail term="Effective protection">
                  <span className="flex flex-wrap items-center gap-2">
                    <StatusBadge tone={details.effectiveAge.ageProtected ? 'warning' : 'neutral'}>
                      {details.effectiveAge.ageProtected ? 'Protected' : 'Not protected'}
                    </StatusBadge>
                    <span className="text-ink-muted">
                      {AGE_CATEGORY[details.effectiveAge.ageCategory]?.label}
                    </span>
                  </span>
                </Detail>
              </dl>
              {details.effectiveAge.ageConflict ? (
                <Alert tone="warning">
                  <span className="inline-flex gap-2">
                    <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                    The recorded date of birth contradicts the age category. The record stays
                    protected until someone with safeguarding access reviews it.
                  </span>
                </Alert>
              ) : null}
            </section>

            <ContactList
              title="Personal contacts"
              empty="No personal contacts."
              items={details.personalContacts.map((c) => ({
                id: c.id,
                version: c.version,
                primary: `${c.value}`,
                secondary: `${c.kind === 'EMAIL' ? 'Email' : 'Phone'}${c.isPrimary ? ' · primary' : ''}`,
              }))}
              canEdit={canEdit}
              onAdd={() => setEditing('personal')}
              addLabel="Add personal contact"
              onArchive={(item) =>
                setArchiving({
                  kind: 'personal',
                  id: item.id,
                  version: item.version,
                  label: item.primary,
                })
              }
            />
            <ContactList
              title="Emergency contacts"
              empty="No emergency contacts."
              items={details.emergencyContacts.map((c) => ({
                id: c.id,
                version: c.version,
                primary: c.name,
                secondary: `${c.relationship ? `${c.relationship} · ` : ''}${c.phone} · priority ${c.priority}`,
              }))}
              canEdit={canEdit}
              onAdd={() => setEditing('emergency')}
              addLabel="Add emergency contact"
              onArchive={(item) =>
                setArchiving({
                  kind: 'emergency',
                  id: item.id,
                  version: item.version,
                  label: item.primary,
                })
              }
            />
          </div>
        )}
      </CardBody>

      {details && editing === 'dob' ? (
        <DateOfBirthDialog
          personId={person.id}
          details={details}
          onClose={() => setEditing(null)}
          onSaved={changed}
          onReload={() => changed('Reloaded.')}
        />
      ) : null}
      {details && editing === 'personal' ? (
        <PersonalContactDialog
          personId={person.id}
          onClose={() => setEditing(null)}
          onSaved={changed}
        />
      ) : null}
      {details && editing === 'emergency' ? (
        <EmergencyContactDialog
          personId={person.id}
          onClose={() => setEditing(null)}
          onSaved={changed}
        />
      ) : null}
      {archiving ? (
        <ReasonDialog
          open
          onClose={() => setArchiving(null)}
          title={`Archive ${archiving.kind === 'personal' ? 'this personal contact' : 'this emergency contact'}?`}
          description="It is kept in the protected history but no longer used."
          confirmLabel="Archive"
          reasonRequired={false}
          reasonLabel="Reason (optional)"
          onConfirm={async (reason) => {
            const path =
              archiving.kind === 'personal'
                ? `/people/${person.id}/contacts/${archiving.id}/archive`
                : `/people/${person.id}/emergency-contacts/${archiving.id}/archive`;
            await apiRequest(path, {
              method: 'POST',
              csrfToken,
              schema:
                archiving.kind === 'personal' ? contactPointSchema : emergencyContactRecordSchema,
              body: { version: archiving.version, ...(reason ? { reason } : {}) },
            });
            changed('Contact archived.');
          }}
        />
      ) : null}
    </Card>
  );
}

interface ContactItem {
  id: string;
  version: number;
  primary: string;
  secondary: string;
}

function ContactList({
  title,
  empty,
  items,
  canEdit,
  onAdd,
  addLabel,
  onArchive,
}: {
  title: string;
  empty: string;
  items: ContactItem[];
  canEdit: boolean;
  onAdd: () => void;
  addLabel: string;
  onArchive: (item: ContactItem) => void;
}) {
  return (
    <section aria-label={title} className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        {canEdit ? (
          <Button variant="ghost" icon={<Plus aria-hidden className="size-4" />} onClick={onAdd}>
            {addLabel}
          </Button>
        ) : null}
      </div>
      {items.length === 0 ? (
        <p className="text-sm text-ink-muted">{empty}</p>
      ) : (
        <ul className="divide-y divide-line rounded-control border border-line">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex flex-col gap-1 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <p className="break-all text-ink">{item.primary}</p>
                <p className="text-ink-muted">{item.secondary}</p>
              </div>
              {canEdit ? (
                <Button
                  variant="ghost"
                  icon={<Trash2 aria-hidden className="size-4" />}
                  aria-label={`Archive ${item.primary}`}
                  onClick={() => onArchive(item)}
                >
                  Archive
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function DateOfBirthDialog({
  personId,
  details,
  onClose,
  onSaved,
  onReload,
}: {
  personId: string;
  details: ProtectedDetails;
  onClose: () => void;
  onSaved: (message: string) => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [dob, setDob] = useState(details.dateOfBirth ?? '');
  const [status, setStatus] = useState<string>(details.ageVerification.status);
  const [method, setMethod] = useState<string>(details.ageVerification.method ?? '');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});

  function submit() {
    const found: Record<string, string> = {};
    if (dob && !isCalendarDate(dob)) found.dateOfBirth = 'Enter a valid date, or leave it empty.';
    if (status === 'VERIFIED' && !method) found.method = 'Choose how the age was verified.';
    if (!reason.trim()) found.reason = 'Enter a reason.';
    setLocal(found);
    if (Object.keys(found).length > 0) return;
    const body: Record<string, unknown> = { version: details.version, reason: reason.trim() };
    if ((dob || null) !== details.dateOfBirth) body.dateOfBirth = dob || null;
    if (
      status !== details.ageVerification.status ||
      (method || null) !== details.ageVerification.method
    ) {
      body.ageVerification = status === 'VERIFIED' ? { status, method } : { status };
    }
    if (Object.keys(body).length === 2) {
      setLocal({ dateOfBirth: 'Change at least one value.' });
      return;
    }
    void run(async () => {
      await apiRequest(`/people/${personId}/protected-details`, {
        method: 'PUT',
        csrfToken,
        schema: protectedDetailsSchema,
        body,
      });
      onSaved('Protected details saved.');
    });
  }

  const errors = { ...fieldErrorsOf(error, ['dateOfBirth', 'reason']), ...local };
  return (
    <FormDialog
      open
      title="Edit date of birth and verification"
      description="A date of birth showing someone is under 18 makes the record protected; it never lowers protection by itself."
      submitLabel="Save"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={submit}
      onReload={onReload}
    >
      <Field
        label="Date of birth (optional)"
        type="date"
        value={dob}
        error={errors.dateOfBirth ?? null}
        onChange={(e) => setDob(e.target.value)}
      />
      <Select
        label="Age verification"
        value={status}
        onChange={(e) => setStatus(e.target.value)}
        options={[
          { value: 'UNVERIFIED', label: 'Not verified' },
          { value: 'VERIFIED', label: 'Verified' },
        ]}
      />
      {status === 'VERIFIED' ? (
        <Select
          label="Verification method (required)"
          value={method}
          error={errors.method ?? null}
          onChange={(e) => setMethod(e.target.value)}
          options={[
            { value: '', label: 'Choose a method' },
            ...AGE_VERIFICATION_METHODS.map((m) => ({
              value: m,
              label: AGE_VERIFICATION_METHOD[m] ?? m,
            })),
          ]}
        />
      ) : null}
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={1000}
        error={errors.reason ?? null}
        onChange={(e) => setReason(e.target.value)}
      />
    </FormDialog>
  );
}

function PersonalContactDialog({
  personId,
  onClose,
  onSaved,
}: {
  personId: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [kind, setKind] = useState<'EMAIL' | 'PHONE'>('PHONE');
  const [value, setValue] = useState('');
  const [local, setLocal] = useState<string | null>(null);
  return (
    <FormDialog
      open
      title="Add a personal contact"
      description="Personal contacts are protected: only staff with protected access see them."
      submitLabel="Add contact"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        if (!value.trim()) {
          setLocal('Enter the contact.');
          return;
        }
        setLocal(null);
        void run(async () => {
          await apiRequest(`/people/${personId}/contacts`, {
            method: 'POST',
            csrfToken,
            schema: contactPointSchema,
            body: { kind, purpose: 'PERSONAL', value: value.trim(), isPrimary: false },
          });
          onSaved('Personal contact added.');
        });
      }}
    >
      <Select
        label="Kind"
        value={kind}
        onChange={(e) => setKind(e.target.value as 'EMAIL' | 'PHONE')}
        options={[
          { value: 'PHONE', label: 'Phone' },
          { value: 'EMAIL', label: 'Email' },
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
    </FormDialog>
  );
}

function EmergencyContactDialog({
  personId,
  onClose,
  onSaved,
}: {
  personId: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const { csrfToken } = useSession();
  const { busy, error, run } = useAction();
  const [name, setName] = useState('');
  const [relationship, setRelationship] = useState('');
  const [phone, setPhone] = useState('');
  const [priority, setPriority] = useState('1');
  const [local, setLocal] = useState<Record<string, string>>({});
  const errors = {
    ...fieldErrorsOf(error, ['name', 'relationship', 'phone', 'priority']),
    ...local,
  };
  return (
    <FormDialog
      open
      title="Add an emergency contact"
      description="Name, relationship, phone and priority only (third-party data, protected)."
      submitLabel="Add contact"
      busy={busy}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        const found: Record<string, string> = {};
        if (!name.trim()) found.name = 'Enter a name.';
        if (!phone.trim()) found.phone = 'Enter a phone number.';
        setLocal(found);
        if (Object.keys(found).length > 0) return;
        void run(async () => {
          await apiRequest(`/people/${personId}/emergency-contacts`, {
            method: 'POST',
            csrfToken,
            schema: emergencyContactRecordSchema,
            body: {
              name: name.trim(),
              ...(relationship.trim() ? { relationship: relationship.trim() } : {}),
              phone: phone.trim(),
              priority: Number(priority),
            },
          });
          onSaved('Emergency contact added.');
        });
      }}
    >
      <Field
        label="Name (required)"
        value={name}
        maxLength={200}
        autoComplete="off"
        error={errors.name ?? null}
        onChange={(e) => setName(e.target.value)}
      />
      <Field
        label="Relationship (optional)"
        value={relationship}
        maxLength={100}
        autoComplete="off"
        error={errors.relationship ?? null}
        onChange={(e) => setRelationship(e.target.value)}
      />
      <Field
        label="Phone (required)"
        type="tel"
        value={phone}
        maxLength={32}
        autoComplete="off"
        error={errors.phone ?? null}
        onChange={(e) => setPhone(e.target.value)}
      />
      <Select
        label="Priority"
        value={priority}
        onChange={(e) => setPriority(e.target.value)}
        options={Array.from({ length: 9 }, (_, i) => ({
          value: String(i + 1),
          label: String(i + 1),
        }))}
      />
    </FormDialog>
  );
}
