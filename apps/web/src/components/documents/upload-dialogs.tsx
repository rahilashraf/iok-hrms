'use client';

import {
  type DocumentOptionsResponse,
  type PersonDetail,
  type WorkforceDocument,
  workforceDocumentSchema,
} from '@iok/contracts';
import { useRef, useState } from 'react';
import { ApiErrorAlert } from '@/components/auth/api-error-alert';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { ApiError, authRedirectFor, NETWORK_ERROR_CODE } from '@/lib/api-client';
import {
  formatBytes,
  MEDIA_TYPE_LABEL,
  type UploadProgress,
  uploadDocument,
} from '@/lib/documents';
import { formatCalendarDate } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { useSession } from '@/lib/session-context';
import { useRouter } from 'next/navigation';
import { FilePicker, type PickedFile } from './file-picker';

type Category = DocumentOptionsResponse['categories'][number];

interface Dates {
  issuedOn: string;
  expiresOn: string;
}

/** Assignments a document may be linked to: the Person's active current or upcoming work. */
export function linkableAssignments(person: PersonDetail) {
  return person.engagements.flatMap((e) =>
    e.assignments
      .filter((a) => a.status === 'ACTIVE' && a.phase !== 'ENDED')
      .map((a) => ({ id: a.id, label: `${a.program.name} · ${a.position.title}` })),
  );
}

/** The explanation shown for an upload refused or failed by the API. */
export function uploadFailureText(error: ApiError): { title: string; text: string } {
  switch (error.status) {
    case 413:
      return { title: 'The file is too large', text: 'Choose a file of 10 MB or less.' };
    case 415:
      return { title: 'This file type is not accepted', text: error.detail };
    case 429:
      return {
        title: 'Too many uploads',
        text: `Please wait${error.retryAfter ? ` about ${Math.ceil(error.retryAfter / 60)} minute(s)` : ''} before uploading again.`,
      };
    case 503:
      return {
        title: 'Document storage is not available',
        text: `${error.detail} Nothing was uploaded.`,
      };
    default:
      return { title: 'The upload was not saved', text: error.detail };
  }
}

/** Network failures and unreadable answers: the API may or may not have saved the file. */
function uncertain(error: ApiError): boolean {
  return (
    error.code === NETWORK_ERROR_CODE || (error.status === 0 && error.code === 'INTERNAL_ERROR')
  );
}

function dateErrors(
  dates: Dates,
  requiresExpiry: boolean,
): Partial<Record<'issuedOn' | 'expiresOn', string>> {
  const errors: Partial<Record<'issuedOn' | 'expiresOn', string>> = {};
  if (requiresExpiry && !dates.expiresOn) errors.expiresOn = 'An expiry date is required.';
  if (dates.issuedOn && dates.expiresOn && dates.expiresOn < dates.issuedOn) {
    errors.expiresOn = 'The expiry date cannot be before the issue date.';
  }
  return errors;
}

/**
 * The shared upload stage: progress of the transfer, then "saving" until the API answers.
 * A finished transfer is never presented as a saved document.
 */
function TransferStatus({ progress }: { progress: UploadProgress | null }) {
  const percent =
    progress && progress.total > 0 ? Math.round((progress.sent / progress.total) * 100) : 0;
  const sent = progress !== null && progress.sent >= progress.total;
  return (
    <div className="space-y-2" aria-live="polite">
      <div
        role="progressbar"
        aria-label="File transfer"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-2 overflow-hidden rounded-full bg-canvas"
      >
        <div className="h-full bg-brand-600 transition-all" style={{ width: `${percent}%` }} />
      </div>
      <p className="text-sm text-ink-muted">
        {sent
          ? 'File sent. Waiting for HRMS to confirm it is stored…'
          : `Sending the file… ${percent}%`}
      </p>
    </div>
  );
}

interface Uploaded {
  readonly doc: WorkforceDocument;
  readonly replayed: boolean;
}

interface UploadState {
  busy: boolean;
  progress: UploadProgress | null;
  error: ApiError | null;
}

/** Runs one upload at a time with progress and sign-in redirects. */
function useUpload() {
  const router = useRouter();
  const [state, setState] = useState<UploadState>({ busy: false, progress: null, error: null });
  const running = useRef(false);
  async function run(
    work: (onProgress: (p: UploadProgress) => void) => Promise<Uploaded>,
  ): Promise<Uploaded | undefined> {
    if (running.current) return undefined;
    running.current = true;
    setState({ busy: true, progress: null, error: null });
    try {
      const result = await work((progress) => setState((s) => ({ ...s, progress })));
      setState({ busy: false, progress: null, error: null });
      return result;
    } catch (err) {
      const error =
        err instanceof ApiError
          ? err
          : new ApiError(
              0,
              'INTERNAL_ERROR',
              'Something went wrong. Please try again.',
              [],
              null,
              null,
            );
      const to = authRedirectFor(error);
      if (to) {
        router.replace(to);
        return undefined;
      }
      setState({ busy: false, progress: null, error });
      return undefined;
    } finally {
      running.current = false;
    }
  }
  return { ...state, run, reset: () => setState({ busy: false, progress: null, error: null }) };
}

function UploadError({
  error,
  onCheck,
  onRetry,
}: {
  error: ApiError;
  onCheck: () => void;
  onRetry: () => void;
}) {
  if (uncertain(error)) {
    return (
      <Alert tone="warning" title="The result is uncertain">
        <p>
          {error.detail} Check the latest records before trying again. Retrying here is safe: the
          same request is sent again and is never stored twice.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={onCheck}>
            Check the latest records
          </Button>
          <Button variant="secondary" onClick={onRetry}>
            Retry the same upload
          </Button>
        </div>
      </Alert>
    );
  }
  if (error.status === 409) {
    return (
      <Alert tone="warning" title="This upload was not saved">
        <p>{error.detail}</p>
        <Button variant="secondary" className="mt-2" onClick={onCheck}>
          Load the latest record
        </Button>
      </Alert>
    );
  }
  if (
    error.status === 400 ||
    error.status === 401 ||
    error.status === 403 ||
    error.status === 404
  ) {
    return <ApiErrorAlert error={error} title="The upload was not saved" />;
  }
  const { title, text } = uploadFailureText(error);
  return (
    <Alert tone={error.status === 503 ? 'info' : 'danger'} title={title}>
      {text}
      {error.correlationId ? (
        <p className="mt-1 text-xs text-ink-subtle">Reference: {error.correlationId}</p>
      ) : null}
    </Alert>
  );
}

/** Review summary of what will be uploaded. */
function Review({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="divide-y divide-line rounded-control border border-line text-sm">
      {rows.map(([term, value]) => (
        <div key={term} className="grid gap-1 px-3 py-2 sm:grid-cols-[10rem_minmax(0,1fr)]">
          <dt className="text-ink-muted">{term}</dt>
          <dd className="break-words text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// New document
// ---------------------------------------------------------------------------

export function UploadDocumentDialog({
  open,
  person,
  categories,
  onClose,
  onUploaded,
  onCheck,
}: {
  open: boolean;
  person: PersonDetail;
  categories: readonly Category[];
  onClose: () => void;
  onUploaded: (doc: WorkforceDocument, replayed: boolean) => void;
  /** Reload the person's documents (after an uncertain result or a conflict). */
  onCheck: () => void;
}) {
  const { csrfToken, perms } = useSession();
  // Review M3: program and supervisor-scoped managers reach person-level documents only in
  // program-visible categories; otherwise the document must belong to an assignment.
  const unitOnly = perms.hasUnitOnly('documents.manage');
  const operation = useIdempotentOperation();
  const upload = useUpload();
  const [step, setStep] = useState<'form' | 'review'>('form');
  const [categoryId, setCategoryId] = useState('');
  const [title, setTitle] = useState('');
  const [assignmentId, setAssignmentId] = useState('');
  const [dates, setDates] = useState<Dates>({ issuedOn: '', expiresOn: '' });
  const [file, setFile] = useState<PickedFile | null>(null);
  const [touched, setTouched] = useState(false);
  const assignments = linkableAssignments(person);
  const category = categories.find((c) => c.id === categoryId) ?? null;
  const errors = {
    categoryId: categoryId ? undefined : 'Choose a category.',
    title: title.trim() ? undefined : 'Enter a title.',
    assignmentId:
      unitOnly && category && !category.programVisible && !assignmentId
        ? 'For this category, choose the assignment the document belongs to.'
        : undefined,
    file: file ? undefined : 'Choose a file.',
    ...dateErrors(dates, category?.requiresExpiry ?? false),
  };
  const valid = Object.values(errors).every((e) => e === undefined);
  const api = upload.error;
  const apiField = (path: string) =>
    api?.fieldErrors.find((e) => e.path === `metadata.${path}`)?.message;
  const metadata = {
    categoryId,
    title: title.trim(),
    ...(assignmentId ? { assignmentId } : {}),
    ...(dates.issuedOn ? { issuedOn: dates.issuedOn } : {}),
    ...(dates.expiresOn ? { expiresOn: dates.expiresOn } : {}),
  };

  function close() {
    if (upload.busy) return;
    setStep('form');
    upload.reset();
    onClose();
  }

  async function send() {
    if (!file) return;
    // The same choices and file always reuse one key: a retry is replayed, never stored twice.
    const key = operation.keyFor({
      personId: person.id,
      metadata,
      file: [file.file.name, file.file.size, file.file.lastModified],
    });
    const result = await upload.run(async (onProgress) => {
      const res = await uploadDocument(`/people/${person.id}/documents`, metadata, file.file, {
        csrfToken,
        idempotencyKey: key,
        schema: workforceDocumentSchema,
        onProgress,
      });
      return { doc: res.data, replayed: res.replayed };
    });
    if (result) {
      operation.reset();
      setStep('form');
      setTitle('');
      setFile(null);
      setDates({ issuedOn: '', expiresOn: '' });
      setAssignmentId('');
      setCategoryId('');
      setTouched(false);
      onUploaded(result.doc, result.replayed);
    }
  }

  const footer =
    step === 'form' ? (
      <>
        <Button variant="secondary" onClick={close}>
          Cancel
        </Button>
        <Button
          onClick={() => {
            setTouched(true);
            if (valid) setStep('review');
          }}
        >
          Review
        </Button>
      </>
    ) : (
      <>
        <Button variant="secondary" onClick={() => setStep('form')} disabled={upload.busy}>
          Back
        </Button>
        <Button onClick={() => void send()} loading={upload.busy}>
          Upload
        </Button>
      </>
    );

  return (
    <Dialog
      open={open}
      onClose={close}
      title={step === 'form' ? 'Upload a document' : 'Review the upload'}
      description={`For ${person.displayName}. The file is sent to HRMS, which stores it and records who uploaded it.`}
      size="lg"
      footer={footer}
    >
      {step === 'form' ? (
        <form
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            setTouched(true);
            if (valid) setStep('review');
          }}
        >
          {categories.length === 0 ? (
            <Alert tone="info" title="No document categories are available">
              An administrator must create a document category before documents can be uploaded.
            </Alert>
          ) : null}
          <Select
            label="Category (required)"
            value={categoryId}
            onChange={(e) => setCategoryId(e.target.value)}
            error={touched ? (errors.categoryId ?? apiField('categoryId')) : apiField('categoryId')}
            options={[
              { value: '', label: 'Choose a category' },
              ...categories.map((c) => ({
                value: c.id,
                label: `${c.name}${c.restricted ? ' (restricted)' : ''}`,
              })),
            ]}
          />
          <Field
            label="Title (required)"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            error={touched ? (errors.title ?? apiField('title')) : apiField('title')}
            hint="A short description, for example “First aid certificate 2026”."
          />
          <Select
            label="Assignment (optional)"
            value={assignmentId}
            onChange={(e) => setAssignmentId(e.target.value)}
            error={
              touched ? (errors.assignmentId ?? apiField('assignmentId')) : apiField('assignmentId')
            }
            hint={
              unitOnly
                ? 'Your access covers documents through the work you manage. Person-level documents are possible only in categories visible to programs.'
                : 'Link the document to one piece of work, or leave it on the person.'
            }
            options={[
              { value: '', label: 'Not linked to an assignment' },
              ...assignments.map((a) => ({ value: a.id, label: a.label })),
            ]}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="Issue date (optional)"
              type="date"
              value={dates.issuedOn}
              onChange={(e) => setDates({ ...dates, issuedOn: e.target.value })}
              error={apiField('issuedOn')}
            />
            <Field
              label={`Expiry date${category?.requiresExpiry ? ' (required)' : ' (optional)'}`}
              type="date"
              value={dates.expiresOn}
              onChange={(e) => setDates({ ...dates, expiresOn: e.target.value })}
              error={touched ? (errors.expiresOn ?? apiField('expiresOn')) : apiField('expiresOn')}
            />
          </div>
          <FilePicker value={file} onChange={setFile} error={touched ? errors.file : null} />
          {api ? <UploadError error={api} onCheck={onCheck} onRetry={() => void send()} /> : null}
        </form>
      ) : (
        <div className="space-y-4">
          <Review
            rows={[
              ['Person', person.displayName],
              [
                'Category',
                category ? `${category.name}${category.restricted ? ' (restricted)' : ''}` : '—',
              ],
              ['Title', title.trim()],
              ['Assignment', assignments.find((a) => a.id === assignmentId)?.label ?? 'Not linked'],
              ['Issue date', dates.issuedOn ? formatCalendarDate(dates.issuedOn) : '—'],
              ['Expiry date', dates.expiresOn ? formatCalendarDate(dates.expiresOn) : '—'],
              [
                'File',
                file
                  ? `${file.file.name} (${MEDIA_TYPE_LABEL[file.mediaType] ?? file.mediaType}, ${formatBytes(file.file.size)})`
                  : '—',
              ],
            ]}
          />
          <p className="text-sm text-ink-muted">
            HRMS checks the file again when it arrives. The document starts unverified.
          </p>
          {upload.busy ? <TransferStatus progress={upload.progress} /> : null}
          {api ? <UploadError error={api} onCheck={onCheck} onRetry={() => void send()} /> : null}
        </div>
      )}
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// New version of an existing document
// ---------------------------------------------------------------------------

export function AddVersionDialog({
  open,
  document,
  requiresExpiry,
  onClose,
  onUploaded,
  onCheck,
}: {
  open: boolean;
  document: WorkforceDocument;
  requiresExpiry: boolean;
  onClose: () => void;
  onUploaded: (doc: WorkforceDocument) => void;
  onCheck: () => void;
}) {
  const { csrfToken } = useSession();
  const operation = useIdempotentOperation();
  const upload = useUpload();
  const [dates, setDates] = useState<Dates>({ issuedOn: '', expiresOn: '' });
  const [file, setFile] = useState<PickedFile | null>(null);
  const [touched, setTouched] = useState(false);
  const errors = {
    file: file ? undefined : 'Choose a file.',
    ...dateErrors(dates, requiresExpiry),
  };
  const valid = Object.values(errors).every((e) => e === undefined);
  const api = upload.error;
  const apiField = (path: string) =>
    api?.fieldErrors.find((e) => e.path === `metadata.${path}`)?.message;
  const current = document.currentVersion;

  function close() {
    if (upload.busy) return;
    upload.reset();
    onClose();
  }

  async function send() {
    setTouched(true);
    if (!valid || !file) return;
    const metadata = {
      version: document.version,
      ...(dates.issuedOn ? { issuedOn: dates.issuedOn } : {}),
      ...(dates.expiresOn ? { expiresOn: dates.expiresOn } : {}),
    };
    const key = operation.keyFor({
      documentId: document.id,
      metadata,
      file: [file.file.name, file.file.size, file.file.lastModified],
    });
    const result = await upload.run(async (onProgress) => {
      const res = await uploadDocument(`/documents/${document.id}/versions`, metadata, file.file, {
        csrfToken,
        idempotencyKey: key,
        schema: workforceDocumentSchema,
        onProgress,
      });
      return { doc: res.data, replayed: res.replayed };
    });
    if (result) {
      operation.reset();
      setFile(null);
      setDates({ issuedOn: '', expiresOn: '' });
      setTouched(false);
      onUploaded(result.doc);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Add a new version"
      description={`“${document.title}” — currently version ${current.versionNumber}.`}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={upload.busy}>
            Cancel
          </Button>
          <Button onClick={() => void send()} loading={upload.busy}>
            Upload version {current.versionNumber + 1}
          </Button>
        </>
      }
    >
      <form
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <Alert tone="info" title="Earlier versions stay as they are">
          The new file becomes version {current.versionNumber + 1}. Previous versions and their
          verification decisions are kept unchanged. The new version starts unverified: an earlier
          verification does not apply to it.
        </Alert>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Issue date (optional)"
            type="date"
            value={dates.issuedOn}
            onChange={(e) => setDates({ ...dates, issuedOn: e.target.value })}
            error={apiField('issuedOn')}
          />
          <Field
            label={`Expiry date${requiresExpiry ? ' (required)' : ' (optional)'}`}
            type="date"
            value={dates.expiresOn}
            onChange={(e) => setDates({ ...dates, expiresOn: e.target.value })}
            error={touched ? (errors.expiresOn ?? apiField('expiresOn')) : apiField('expiresOn')}
          />
        </div>
        <FilePicker
          value={file}
          onChange={setFile}
          error={touched ? errors.file : null}
          disabled={upload.busy}
        />
        {upload.busy ? <TransferStatus progress={upload.progress} /> : null}
        {api ? <UploadError error={api} onCheck={onCheck} onRetry={() => void send()} /> : null}
      </form>
    </Dialog>
  );
}
