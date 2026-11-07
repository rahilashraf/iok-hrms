'use client';

import {
  documentListResponseSchema,
  documentOptionsResponseSchema,
  eligibilityResponseSchema,
  type PersonDetail,
  type PersonQualification,
  personQualificationSchema,
  qualificationListResponseSchema,
  qualificationVerificationSchema,
  type VerificationDecision,
} from '@iok/contracts';
import { Award, ListChecks, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { TextArea } from '@/components/ui/textarea';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import {
  DECISION_ACTION,
  ELIGIBILITY_LABEL,
  EXPIRY_LABEL,
  METHOD_LABEL,
  nextDecisions,
  storageUnavailable,
  verificationBadge,
} from '@/lib/documents';
import { formatCalendarDate, formatDateTime } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { fieldErrorsOf, optionalText, queryString } from '@/lib/workforce';
import { DecisionDialog } from './decision-dialog';

type Dialog =
  | { kind: 'add' }
  | { kind: 'correct'; q: PersonQualification }
  | { kind: 'archive'; q: PersonQualification }
  | { kind: 'decide'; q: PersonQualification; decision: VerificationDecision };

/**
 * Qualifications on a Person's profile (Phase 2, Batch 2.11; Decision 13). Qualifications are
 * person-level: anyone whose `documents.read` covers the Person sees them. Their evidence is
 * authorized separately: the API lists only evidence versions the reader may see, and the
 * evidence picker offers only documents the API returns for this reader.
 */
export function QualificationsSection({
  person,
  onChanged,
  documentsRevision = 0,
}: {
  person: PersonDetail;
  /** Called after any change (eligibility is derived from qualifications). */
  onChanged?: () => void;
  /** Changes when documents change (upload, version, archive): refresh evidence choices. */
  documentsRevision?: number;
}) {
  const { perms, userId, csrfToken } = useSession();
  const canManage = perms.hasUnit('documents.manage');
  const canVerify = perms.hasUnit('documents.verify');
  const [status, setStatus] = useState<'ACTIVE' | 'ARCHIVED' | ''>('ACTIVE');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const list = useApiQuery(
    `/people/${person.id}/qualifications${queryString({ status: status || undefined })}`,
    qualificationListResponseSchema,
  );
  // Evidence names: only documents this reader may see (current versions).
  const docs = useApiQuery(
    `/people/${person.id}/documents${queryString({ status: 'ACTIVE', pageSize: 100 })}`,
    documentListResponseSchema,
  );
  const reloadDocs = docs.reload;
  useEffect(() => {
    if (documentsRevision > 0) reloadDocs();
  }, [documentsRevision, reloadDocs]);
  const evidenceName = new Map(
    (docs.data?.items ?? []).map((d) => [
      d.currentVersion.id,
      `${d.title} (version ${d.currentVersion.versionNumber})`,
    ]),
  );
  const done = (text: string) => {
    setDialog(null);
    setNotice(text);
    list.reload();
    onChanged?.();
  };

  return (
    <Card aria-labelledby={`qualifications-${person.id}`}>
      <CardHeader
        title={<span id={`qualifications-${person.id}`}>Qualifications</span>}
        description="Certificates, training and other qualifications, with their verification history."
        action={
          canManage ? (
            <Button
              variant="secondary"
              icon={<Plus aria-hidden className="size-4" />}
              onClick={() => setDialog({ kind: 'add' })}
            >
              Add qualification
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
        <div className="max-w-[14rem]">
          <Select
            label="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value as typeof status)}
            options={[
              { value: 'ACTIVE', label: 'Active' },
              { value: 'ARCHIVED', label: 'Archived' },
              { value: '', label: 'All' },
            ]}
          />
        </div>
        {list.error ? (
          <div className="space-y-2">
            <ApiErrorAlert error={list.error} title="Qualifications could not be loaded" />
            <Button variant="secondary" onClick={list.reload}>
              Try again
            </Button>
          </div>
        ) : !list.data ? (
          <Spinner label="Loading qualifications" />
        ) : list.data.items.length === 0 ? (
          <EmptyState
            icon={<Award aria-hidden className="size-8" />}
            title="No qualifications have been recorded."
          >
            {canManage
              ? null
              : 'You can view qualifications here, but your access does not allow recording them.'}
          </EmptyState>
        ) : (
          <ul className="space-y-3">
            {list.data.items.map((q) => {
              const current = verificationBadge(q.currentVerification?.decision);
              const expiry = EXPIRY_LABEL[q.expiryState];
              const active = q.status === 'ACTIVE';
              const recorder = q.createdById === userId;
              return (
                <li key={q.id} className="rounded-control border border-line p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <p className="font-medium break-words text-ink">{q.qualificationType.name}</p>
                      <p className="text-sm text-ink-muted">
                        {q.issuer ?? 'Issuer not recorded'} ·{' '}
                        {q.issuedOn ? `issued ${formatCalendarDate(q.issuedOn)}` : 'no issue date'}{' '}
                        · {q.expiresOn ? `expires ${formatCalendarDate(q.expiresOn)}` : 'no expiry'}{' '}
                        · version {q.version}
                      </p>
                      <span className="flex flex-wrap gap-1.5">
                        {!active ? <StatusBadge>Archived</StatusBadge> : null}
                        <StatusBadge tone={current.tone}>{current.label}</StatusBadge>
                        {expiry && q.expiryState !== 'VALID' ? (
                          <StatusBadge tone={expiry.tone}>{expiry.label}</StatusBadge>
                        ) : null}
                      </span>
                    </div>
                    {active && (canManage || canVerify) ? (
                      <div className="flex flex-wrap gap-2">
                        {canVerify && !recorder
                          ? nextDecisions(q.currentVerification?.decision ?? null).map((d) => (
                              <Button
                                key={d}
                                variant={d === 'VERIFIED' ? 'primary' : 'secondary'}
                                aria-label={`${DECISION_ACTION[d]}: ${q.qualificationType.name}`}
                                onClick={() => {
                                  // Review M2: fresh evidence choices for each decision.
                                  docs.reload();
                                  setDialog({ kind: 'decide', q, decision: d });
                                }}
                              >
                                {DECISION_ACTION[d]}
                              </Button>
                            ))
                          : null}
                        {canManage ? (
                          <>
                            <Button
                              variant="secondary"
                              aria-label={`Correct: ${q.qualificationType.name}`}
                              onClick={() => setDialog({ kind: 'correct', q })}
                            >
                              Correct
                            </Button>
                            <Button
                              variant="ghost"
                              aria-label={`Archive: ${q.qualificationType.name}`}
                              onClick={() => setDialog({ kind: 'archive', q })}
                            >
                              Archive
                            </Button>
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  {canVerify && recorder && active ? (
                    <p className="mt-2 text-xs text-ink-muted">
                      You recorded this qualification, so someone else must verify it.
                    </p>
                  ) : null}
                  <details className="mt-3 text-sm">
                    <summary className="cursor-pointer font-medium text-brand-700">
                      Verification history ({q.verifications.length})
                    </summary>
                    {q.verifications.length === 0 ? (
                      <p className="mt-2 text-ink-muted">No decisions yet.</p>
                    ) : (
                      <ol className="mt-2 space-y-2">
                        {q.verifications.map((v) => {
                          const badge = verificationBadge(v.decision);
                          return (
                            <li key={v.id} className="rounded-control bg-canvas px-3 py-2">
                              <p className="flex flex-wrap items-center gap-2">
                                <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                                <span className="text-ink">Version {v.qualificationVersion}</span>
                                <span className="text-ink-muted">
                                  · {formatDateTime(v.decidedAt)}
                                </span>
                                {v.qualificationVersion !== q.version ? (
                                  <span className="text-xs text-ink-muted">(earlier version)</span>
                                ) : null}
                              </p>
                              <p className="mt-1 text-xs text-ink-muted">
                                {METHOD_LABEL[v.method]} · expiry at the time:{' '}
                                {v.expiresOnAtDecision
                                  ? formatCalendarDate(v.expiresOnAtDecision)
                                  : 'none'}
                              </p>
                              {v.note ? (
                                <p className="mt-1 text-xs break-words text-ink-muted">{v.note}</p>
                              ) : null}
                              {v.evidenceVersionIds.length > 0 ? (
                                <p className="mt-1 text-xs text-ink-muted">
                                  Evidence you can see:{' '}
                                  {v.evidenceVersionIds
                                    .map(
                                      (id) =>
                                        evidenceName.get(id) ??
                                        'another document version you can see',
                                    )
                                    .join('; ')}
                                </p>
                              ) : null}
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </details>
                </li>
              );
            })}
          </ul>
        )}
      </CardBody>

      {dialog?.kind === 'add' ? (
        <AddQualificationDialog
          person={person}
          onClose={() => setDialog(null)}
          onDone={(q) => done(`${q.qualificationType.name} was recorded. It starts unverified.`)}
        />
      ) : null}
      {dialog?.kind === 'correct' ? (
        <CorrectQualificationDialog
          q={dialog.q}
          onClose={() => setDialog(null)}
          onReload={() => done('Reloaded the latest qualifications.')}
          onDone={(q) =>
            done(
              `${q.qualificationType.name} was corrected (version ${q.version}). It needs verification again.`,
            )
          }
        />
      ) : null}
      {dialog?.kind === 'archive' ? (
        <ArchiveQualificationDialog
          q={dialog.q}
          onClose={() => setDialog(null)}
          onReload={() => done('Reloaded the latest qualifications.')}
          onDone={(q) => done(`${q.qualificationType.name} was archived.`)}
        />
      ) : null}
      {dialog?.kind === 'decide' ? (
        <QualificationDecision
          q={dialog.q}
          decision={dialog.decision}
          evidence={(docs.data?.items ?? []).map((d) => ({
            id: d.currentVersion.id,
            label: `${d.title} — version ${d.currentVersion.versionNumber} (${d.category.name})`,
          }))}
          evidenceUnavailable={storageUnavailable(docs.error)}
          csrfToken={csrfToken}
          onClose={() => setDialog(null)}
          onReload={() => done('Reloaded the latest qualifications.')}
          onDone={(label) => done(label)}
        />
      ) : null}
    </Card>
  );
}

function AddQualificationDialog({
  person,
  onClose,
  onDone,
}: {
  person: PersonDetail;
  onClose: () => void;
  onDone: (q: PersonQualification) => void;
}) {
  const { csrfToken } = useSession();
  const options = useApiQuery('/organization/document-options', documentOptionsResponseSchema);
  const operation = useIdempotentOperation();
  const action = useAction();
  const [typeId, setTypeId] = useState('');
  const [issuer, setIssuer] = useState('');
  const [issuedOn, setIssuedOn] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [touched, setTouched] = useState(false);
  const type = options.data?.qualificationTypes.find((t) => t.id === typeId) ?? null;
  const api = fieldErrorsOf(action.error, [
    'qualificationTypeId',
    'issuer',
    'issuedOn',
    'expiresOn',
  ]);
  const errors = {
    qualificationTypeId: typeId ? undefined : 'Choose a qualification type.',
    expiresOn:
      type?.requiresExpiry && !expiresOn && !(issuedOn && type.defaultValidityMonths)
        ? 'An expiry date (or an issue date, for the default validity) is required.'
        : issuedOn && expiresOn && expiresOn < issuedOn
          ? 'The expiry date cannot be before the issue date.'
          : undefined,
  };
  return (
    <FormDialog
      open
      title="Add a qualification"
      description={`For ${person.displayName}. It starts unverified.`}
      submitLabel="Add qualification"
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onSubmit={() => {
        setTouched(true);
        if (errors.qualificationTypeId || errors.expiresOn) return;
        const body = {
          qualificationTypeId: typeId,
          issuer: optionalText(issuer),
          issuedOn: issuedOn || undefined,
          expiresOn: expiresOn || undefined,
        };
        void action
          .run(() =>
            apiRequest(`/people/${person.id}/qualifications`, {
              method: 'POST',
              body,
              csrfToken,
              idempotencyKey: operation.keyFor(body),
              schema: personQualificationSchema,
            }),
          )
          .then((res) => {
            if (res) onDone(res.data);
          });
      }}
    >
      {options.error ? (
        <ApiErrorAlert error={options.error} title="Qualification types could not be loaded" />
      ) : null}
      {options.data && options.data.qualificationTypes.length === 0 ? (
        <Alert tone="info" title="No qualification types are available">
          An administrator must create a qualification type first.
        </Alert>
      ) : null}
      <Select
        label="Qualification type (required)"
        value={typeId}
        onChange={(e) => setTypeId(e.target.value)}
        error={
          touched
            ? (errors.qualificationTypeId ?? api.qualificationTypeId)
            : api.qualificationTypeId
        }
        options={[
          { value: '', label: options.data ? 'Choose a type' : 'Loading…' },
          ...(options.data?.qualificationTypes ?? []).map((t) => ({ value: t.id, label: t.name })),
        ]}
      />
      <Field
        label="Issuer (optional)"
        value={issuer}
        maxLength={200}
        onChange={(e) => setIssuer(e.target.value)}
        error={api.issuer}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Issue date (optional)"
          type="date"
          value={issuedOn}
          onChange={(e) => setIssuedOn(e.target.value)}
          error={api.issuedOn}
        />
        <Field
          label={`Expiry date${type?.requiresExpiry ? ' (required)' : ' (optional)'}`}
          type="date"
          value={expiresOn}
          onChange={(e) => setExpiresOn(e.target.value)}
          error={touched ? (errors.expiresOn ?? api.expiresOn) : api.expiresOn}
          hint={
            type?.defaultValidityMonths
              ? `Left empty, it is set to ${type.defaultValidityMonths} months after the issue date.`
              : undefined
          }
        />
      </div>
    </FormDialog>
  );
}

function CorrectQualificationDialog({
  q,
  onClose,
  onReload,
  onDone,
}: {
  q: PersonQualification;
  onClose: () => void;
  onReload: () => void;
  onDone: (q: PersonQualification) => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [issuer, setIssuer] = useState(q.issuer ?? '');
  const [issuedOn, setIssuedOn] = useState(q.issuedOn ?? '');
  const [expiresOn, setExpiresOn] = useState(q.expiresOn ?? '');
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const api = fieldErrorsOf(action.error, ['issuer', 'issuedOn', 'expiresOn', 'reason']);
  const changes = {
    ...((issuer.trim() || null) !== q.issuer ? { issuer: issuer.trim() || null } : {}),
    ...((issuedOn || null) !== q.issuedOn ? { issuedOn: issuedOn || null } : {}),
    ...((expiresOn || null) !== q.expiresOn ? { expiresOn: expiresOn || null } : {}),
  };
  const errors = {
    reason: reason.trim() ? undefined : 'Enter a reason.',
    changes: Object.keys(changes).length > 0 ? undefined : 'Change at least one field.',
    expiresOn:
      issuedOn && expiresOn && expiresOn < issuedOn
        ? 'The expiry date cannot be before the issue date.'
        : undefined,
  };
  return (
    <FormDialog
      open
      title={`Correct ${q.qualificationType.name}`}
      submitLabel="Save correction"
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onReload={onReload}
      notice={
        <Alert tone="info" title="A correction creates a new version">
          This becomes version {q.version + 1} and needs verification again. Earlier versions and
          their decisions stay in the history.
        </Alert>
      }
      onSubmit={() => {
        setTouched(true);
        if (errors.reason || errors.changes || errors.expiresOn) return;
        void action
          .run(() =>
            apiRequest(`/qualifications/${q.id}`, {
              method: 'PATCH',
              body: { version: q.version, reason: reason.trim(), ...changes },
              csrfToken,
              schema: personQualificationSchema,
            }),
          )
          .then((res) => {
            if (res) onDone(res.data);
          });
      }}
    >
      <Field
        label="Issuer"
        value={issuer}
        maxLength={200}
        onChange={(e) => setIssuer(e.target.value)}
        error={api.issuer}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Issue date"
          type="date"
          value={issuedOn}
          onChange={(e) => setIssuedOn(e.target.value)}
          error={api.issuedOn}
        />
        <Field
          label="Expiry date"
          type="date"
          value={expiresOn}
          onChange={(e) => setExpiresOn(e.target.value)}
          error={touched ? (errors.expiresOn ?? api.expiresOn) : api.expiresOn}
        />
      </div>
      {touched && errors.changes ? (
        <p className="text-sm text-danger-700">{errors.changes}</p>
      ) : null}
      <TextArea
        label="Reason (required)"
        value={reason}
        maxLength={500}
        onChange={(e) => setReason(e.target.value)}
        error={touched ? (errors.reason ?? api.reason) : api.reason}
        hint="Recorded in the audit log."
      />
    </FormDialog>
  );
}

function ArchiveQualificationDialog({
  q,
  onClose,
  onReload,
  onDone,
}: {
  q: PersonQualification;
  onClose: () => void;
  onReload: () => void;
  onDone: (q: PersonQualification) => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  return (
    <FormDialog
      open
      title={`Archive ${q.qualificationType.name}`}
      submitLabel="Archive"
      tone="danger"
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onReload={onReload}
      notice={
        <Alert tone="warning" title="Archiving keeps the history">
          The qualification leaves active lists and eligibility. Its versions and decisions are
          kept. Nothing is deleted.
        </Alert>
      }
      onSubmit={() => {
        setTouched(true);
        if (!reason.trim()) return;
        void action
          .run(() =>
            apiRequest(`/qualifications/${q.id}/archive`, {
              method: 'POST',
              body: { version: q.version, reason: reason.trim() },
              csrfToken,
              schema: personQualificationSchema,
            }),
          )
          .then((res) => {
            if (res) onDone(res.data);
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

function QualificationDecision({
  q,
  decision,
  evidence,
  evidenceUnavailable,
  csrfToken,
  onClose,
  onReload,
  onDone,
}: {
  q: PersonQualification;
  decision: VerificationDecision;
  evidence: { id: string; label: string }[];
  evidenceUnavailable: boolean;
  csrfToken: string;
  onClose: () => void;
  onReload: () => void;
  onDone: (label: string) => void;
}) {
  const action = useAction();
  const [chosen, setChosen] = useState<string[]>([]);
  return (
    <DecisionDialog
      open
      decision={decision}
      current={q.currentVerification?.decision ?? null}
      subject={
        <span>
          <strong className="font-medium">{q.qualificationType.name}</strong>, version {q.version}
          {q.expiresOn ? ` (expires ${formatCalendarDate(q.expiresOn)})` : ''}
        </span>
      }
      busy={action.busy}
      error={action.error}
      onClose={onClose}
      onReload={onReload}
      onSubmit={(input) =>
        void action
          .run(() =>
            apiRequest(`/qualifications/${q.id}/verifications`, {
              method: 'POST',
              body: { ...input, qualificationVersion: q.version, evidenceVersionIds: chosen },
              csrfToken,
              schema: qualificationVerificationSchema,
            }),
          )
          .then((res) => {
            if (res) {
              onDone(
                `${verificationBadge(res.data.decision).label}: ${q.qualificationType.name}, version ${q.version}.`,
              );
            }
          })
      }
    >
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-ink">Evidence (optional)</legend>
        {evidenceUnavailable ? (
          <p className="text-sm text-ink-muted">
            Documents are unavailable while document storage is not activated. The decision can be
            recorded without evidence.
          </p>
        ) : evidence.length === 0 ? (
          <p className="text-sm text-ink-muted">
            No documents you can see are on this person&apos;s record.
          </p>
        ) : (
          <ul className="max-h-48 space-y-1 overflow-y-auto rounded-control border border-line p-2">
            {evidence.map((e) => (
              <li key={e.id}>
                <label className="flex items-start gap-2 text-sm text-ink">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={chosen.includes(e.id)}
                    onChange={(event) =>
                      setChosen((c) =>
                        event.target.checked ? [...c, e.id] : c.filter((x) => x !== e.id),
                      )
                    }
                  />
                  <span className="break-words">{e.label}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-ink-muted">
          Only documents you are allowed to see are listed (their current versions, up to 100).
        </p>
      </fieldset>
    </DecisionDialog>
  );
}

/**
 * Derived eligibility (Phase 2, Batch 2.11): informational only. The API lists requirements
 * that apply to the Person's current and upcoming work the caller covers, with a derived state.
 * Nothing here blocks assignments, scheduling, attendance, volunteering or payroll.
 */
export function EligibilitySection({ person }: { person: PersonDetail }) {
  const result = useApiQuery(`/people/${person.id}/eligibility`, eligibilityResponseSchema);
  const label = (id: string) => {
    for (const e of person.engagements) {
      const a = e.assignments.find((x) => x.id === id);
      if (a) return `${a.program.name} · ${a.position.title}`;
    }
    return 'An assignment';
  };
  return (
    <Card aria-labelledby={`eligibility-${person.id}`}>
      <CardHeader
        title={<span id={`eligibility-${person.id}`}>Eligibility</span>}
        description="Derived from requirements and qualifications. Informational only: it does not block any work."
      />
      <CardBody className="space-y-3">
        {result.error ? (
          <ApiErrorAlert error={result.error} title="Eligibility could not be loaded" />
        ) : !result.data ? (
          <Spinner label="Loading eligibility" />
        ) : result.data.items.length === 0 ? (
          <EmptyState
            icon={<ListChecks aria-hidden className="size-8" />}
            title="No requirements apply."
          >
            No eligibility requirement applies to the work of this person that you can see.
          </EmptyState>
        ) : (
          <>
            <p className="text-xs text-ink-muted">As of {formatCalendarDate(result.data.asOf)}.</p>
            <ul className="divide-y divide-line rounded-control border border-line">
              {result.data.items.map((item) => {
                const state = ELIGIBILITY_LABEL[item.state];
                return (
                  <li
                    key={item.requirementId}
                    className="grid gap-1 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                  >
                    <div className="min-w-0">
                      <p className="font-medium break-words text-ink">
                        {item.qualificationType.name}
                      </p>
                      <p className="text-sm text-ink-muted">
                        For: {item.assignmentIds.map(label).join('; ')}
                      </p>
                      <p className="text-xs text-ink-muted">
                        {state.explanation}
                        {item.expiresOn ? ` Expiry: ${formatCalendarDate(item.expiresOn)}.` : ''}
                      </p>
                    </div>
                    <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </CardBody>
    </Card>
  );
}
