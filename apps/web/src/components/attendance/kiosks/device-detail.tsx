'use client';

import {
  type KioskAction,
  type KioskDevice,
  KIOSK_ROUTES,
  kioskDeviceSchema,
  reEnrollKioskResponseSchema,
} from '@iok/contracts';
import { Ban, KeyRound, Pause, Pencil, Play } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useId, useState } from 'react';
import { PolicyReason, policyReasonProblem } from '@/components/attendance/policies/policy-ui';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { outcomeUnknown } from '@/lib/attendance-policies';
import { formatDateTime } from '@/lib/format';
import { ACTION_LABEL, DEVICE_HEALTH, DEVICE_STATUS, deviceOperations } from '@/lib/kiosk-admin';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { ActionsField, LocationSelect, NetworkModeNote, useLocationNames } from './device-fields';
import {
  KioskError,
  KioskReadError,
  OneTimeSecretDialog,
  type PendingSecretRequest,
  PendingSecretNotice,
  usePendingSecretRequest,
  useSettleOnError,
} from './kiosk-ui';

type Lifecycle = 'suspend' | 'resume' | 'revoke';

const LIFECYCLE: Record<
  Lifecycle,
  { title: string; submit: string; description: string; done: string }
> = {
  suspend: {
    title: 'Suspend this device',
    submit: 'Suspend',
    description:
      'The tablet stops accepting PINs at once and shows “not registered”. Its key is kept, so it can be resumed.',
    done: 'Device suspended.',
  },
  resume: {
    title: 'Resume this device',
    submit: 'Resume',
    description: 'The tablet accepts PINs again with its existing key.',
    done: 'Device resumed.',
  },
  revoke: {
    title: 'Revoke this device',
    submit: 'Revoke',
    description:
      'The tablet’s key stops working at once and cannot be restored. To use the tablet again, register it as a new device.',
    done: 'Device revoked. Its history is kept.',
  },
};

/**
 * One kiosk device (FRONTEND-AND-UX §2.8): status, health and configuration; edit, suspend,
 * resume and revoke with a reason; a new enrollment code while it waits for setup. Every change
 * sends the device's `version`, so a stale page is refused (`409`) and reloaded. No key, code or
 * secret is ever returned by the device read.
 */
export function DeviceDetail({ id }: { id: string }) {
  const params = useSearchParams();
  const registered = params.get('registered') === '1';
  const device = useApiQuery(KIOSK_ROUTES.device(id), kioskDeviceSchema);
  const { name: locationName } = useLocationNames();
  const [dialog, setDialog] = useState<Lifecycle | 'edit' | 'code' | null>(null);
  const codeRequest = usePendingSecretRequest<CodeBody>();
  const [notice, setNotice] = useState<string | null>(null);
  const d = device.data;

  if (device.error && !device.loading && !d) {
    return (
      <div className="space-y-5">
        <PageHeading title="Kiosk device" />
        <KioskReadError error={device.error} what="device" onRetry={device.reload} />
      </div>
    );
  }
  if (!d) return <Spinner label="Loading the device" />;
  const ops = deviceOperations(d.status);
  const done = (text: string) => {
    setDialog(null);
    setNotice(text);
    device.reload();
  };

  return (
    <div className="space-y-5">
      <PageHeading
        title={d.name}
        description={`Kiosk device at ${locationName(d.workLocationId)}.`}
      />
      {registered && d.status === 'PENDING_ENROLLMENT' && !notice ? (
        <Alert tone="success" title="Device registered">
          It is waiting for setup. If the code was not used in time, request a new enrollment code.
        </Alert>
      ) : null}
      {notice ? (
        <Alert tone="success" title={notice}>
          <Button variant="secondary" className="mt-2" onClick={() => setNotice(null)}>
            Close
          </Button>
        </Alert>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {ops.edit ? (
          <Button
            variant="secondary"
            icon={<Pencil aria-hidden className="size-4" />}
            onClick={() => setDialog('edit')}
          >
            Edit
          </Button>
        ) : null}
        {ops.newEnrollmentCode ? (
          <Button
            variant="secondary"
            icon={<KeyRound aria-hidden className="size-4" />}
            onClick={() => setDialog('code')}
          >
            New enrollment code
          </Button>
        ) : null}
        {ops.suspend ? (
          <Button
            variant="secondary"
            icon={<Pause aria-hidden className="size-4" />}
            onClick={() => setDialog('suspend')}
          >
            Suspend
          </Button>
        ) : null}
        {ops.resume ? (
          <Button
            variant="secondary"
            icon={<Play aria-hidden className="size-4" />}
            onClick={() => setDialog('resume')}
          >
            Resume
          </Button>
        ) : null}
        {ops.revoke ? (
          <Button
            variant="danger"
            icon={<Ban aria-hidden className="size-4" />}
            onClick={() => setDialog('revoke')}
          >
            Revoke
          </Button>
        ) : null}
      </div>
      {d.status === 'REVOKED' ? (
        <Alert tone="info" title="This device is revoked">
          A revoked device cannot be changed or restored. Register the tablet again as a new device
          if it is still needed.
        </Alert>
      ) : null}
      {d.status === 'ACTIVE' ? (
        <p className="text-sm text-ink-muted">
          A lost or replaced tablet key cannot be re-issued here: revoke this device and register
          the tablet again.
        </p>
      ) : null}

      <Card>
        <CardHeader title="Status" />
        <CardBody>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <Item label="Status">
              <StatusBadge tone={DEVICE_STATUS[d.status].tone}>
                {DEVICE_STATUS[d.status].label}
              </StatusBadge>
            </Item>
            <Item label="Connection">
              {d.status === 'ACTIVE' || d.status === 'SUSPENDED' ? (
                <StatusBadge tone={DEVICE_HEALTH[d.health].tone}>
                  {DEVICE_HEALTH[d.health].label}
                </StatusBadge>
              ) : (
                'Not applicable'
              )}
            </Item>
            <Item label="Last contact">
              {d.lastSeenAt ? formatDateTime(d.lastSeenAt) : 'Never'}
            </Item>
            <Item label="Last heartbeat">
              {d.lastHeartbeatAt ? formatDateTime(d.lastHeartbeatAt) : 'Never'}
            </Item>
            <Item label="App version">{d.appVersion ?? 'Unknown'}</Item>
            <Item label="Clock difference">
              {d.clockSkewMs === null ? 'Unknown' : `${Math.round(d.clockSkewMs / 1000)} s`}
            </Item>
            <Item label="Set up on">{d.enrolledAt ? formatDateTime(d.enrolledAt) : 'Not yet'}</Item>
            <Item label="Enrollment code">
              {d.enrollmentPending && d.codeExpiresAt
                ? `Issued, valid until ${formatDateTime(d.codeExpiresAt)}`
                : d.status === 'PENDING_ENROLLMENT'
                  ? 'None valid: request a new enrollment code'
                  : 'None'}
            </Item>
            {d.suspendedAt ? (
              <Item label="Suspended on">{formatDateTime(d.suspendedAt)}</Item>
            ) : null}
            {d.revokedAt ? <Item label="Revoked on">{formatDateTime(d.revokedAt)}</Item> : null}
          </dl>
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Configuration" />
        <CardBody className="space-y-3">
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <Item label="Work location">{locationName(d.workLocationId)}</Item>
            <Item label="Actions offered">
              {d.permittedActions.map((a) => ACTION_LABEL[a]).join(', ')}
            </Item>
            <Item label="Network check">
              {d.networkMode === 'FLAG' ? 'Flag (record and flag)' : 'Refuse'}
            </Item>
            <Item label="Location networks">
              {d.networkConfigured
                ? 'Registered: actions from other networks are flagged'
                : 'None registered: the network is not checked and nothing is flagged'}
            </Item>
          </dl>
          <Link
            href={`/attendance/kiosks/networks?workLocationId=${d.workLocationId}`}
            className="inline-flex min-h-11 items-center text-sm font-medium text-brand-700 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus"
          >
            Location networks
          </Link>
        </CardBody>
      </Card>

      {dialog === 'edit' ? (
        <EditDialog
          device={d}
          onClose={() => setDialog(null)}
          onSaved={() => done('Device updated.')}
          onReload={() => {
            setDialog(null);
            device.reload();
          }}
        />
      ) : null}
      {dialog === 'suspend' || dialog === 'resume' || dialog === 'revoke' ? (
        <LifecycleDialog
          device={d}
          op={dialog}
          onClose={() => setDialog(null)}
          onSaved={() => done(LIFECYCLE[dialog].done)}
          onReload={() => {
            setDialog(null);
            device.reload();
          }}
        />
      ) : null}
      {dialog === 'code' ? (
        <NewCodeDialog
          device={d}
          request={codeRequest}
          onClose={() => setDialog(null)}
          onDone={() => done('The new enrollment code was shown once.')}
          onReload={() => {
            setDialog(null);
            device.reload();
          }}
        />
      ) : null}
    </div>
  );
}

function Item({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-ink-muted">{label}</dt>
      <dd className="mt-0.5 break-words">{children}</dd>
    </div>
  );
}

function EditDialog({
  device,
  onClose,
  onSaved,
  onReload,
}: {
  device: KioskDevice;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const [name, setName] = useState(device.name);
  const [location, setLocation] = useState(device.workLocationId);
  const [actions, setActions] = useState<KioskAction[]>([...device.permittedActions]);
  const [problems, setProblems] = useState<Record<string, string | null>>({});
  const locked = action.busy || outcomeUnknown(action.error);

  const submit = async () => {
    if (outcomeUnknown(action.error)) return;
    const p = {
      name: name.trim() ? null : 'Enter a name for this device.',
      location: location ? null : 'Choose a work location.',
      actions: actions.length > 0 ? null : 'Choose at least one action.',
    };
    setProblems(p);
    if (Object.values(p).some(Boolean)) return;
    const changes = {
      ...(name.trim() !== device.name ? { name: name.trim() } : {}),
      ...(location !== device.workLocationId ? { workLocationId: location } : {}),
      ...(actions.join() !== device.permittedActions.join() ? { permittedActions: actions } : {}),
    };
    if (Object.keys(changes).length === 0) {
      setProblems({ name: 'Nothing has changed.' });
      return;
    }
    const res = await action.run(() =>
      apiRequest(KIOSK_ROUTES.device(device.id), {
        method: 'PATCH',
        csrfToken,
        body: { version: device.version, ...changes },
        schema: kioskDeviceSchema,
      }),
    );
    if (res) onSaved();
  };

  return (
    <FormDialog
      open
      title="Edit this device"
      submitLabel="Save"
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <KioskError
            error={action.error}
            kind="versioned"
            refreshLabel="Reload the device"
            onRefresh={onReload}
          />
        ) : null
      }
      onClose={() => {
        if (!action.busy) onClose();
      }}
      onSubmit={() => void submit()}
    >
      <Field
        label="Device name"
        maxLength={100}
        value={name}
        disabled={locked}
        error={problems.name ?? undefined}
        onChange={(e) => setName(e.target.value)}
      />
      <LocationSelect
        value={location}
        onChange={setLocation}
        disabled={locked}
        error={problems.location}
      />
      <p className="-mt-2 text-sm text-ink-muted">
        A kiosk that has recorded attendance keeps its work location, so its history is never
        reinterpreted. To move it, register a new kiosk at the new location and revoke this one.
      </p>
      <ActionsField
        value={actions}
        onChange={setActions}
        disabled={locked}
        error={problems.actions}
      />
      <NetworkModeNote />
    </FormDialog>
  );
}

function LifecycleDialog({
  device,
  op,
  onClose,
  onSaved,
  onReload,
}: {
  device: KioskDevice;
  op: Lifecycle;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const confirmId = useId();
  const confirmErrorId = useId();
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [problems, setProblems] = useState<Record<string, string | null>>({});
  const locked = action.busy || outcomeUnknown(action.error);
  const text = LIFECYCLE[op];

  const submit = async () => {
    if (outcomeUnknown(action.error)) return;
    const p = {
      reason: policyReasonProblem(reason),
      confirm: op === 'revoke' && !confirmed ? 'Confirm that the device cannot be restored.' : null,
    };
    setProblems(p);
    if (Object.values(p).some(Boolean)) return;
    const path =
      op === 'suspend'
        ? KIOSK_ROUTES.suspend(device.id)
        : op === 'resume'
          ? KIOSK_ROUTES.resume(device.id)
          : KIOSK_ROUTES.revoke(device.id);
    const res = await action.run(() =>
      apiRequest(path, {
        method: 'POST',
        csrfToken,
        body: { version: device.version, reason: reason.trim() },
        schema: kioskDeviceSchema,
      }),
    );
    if (res) onSaved();
  };

  return (
    <FormDialog
      open
      title={text.title}
      description={`${device.name}. ${text.description}`}
      submitLabel={text.submit}
      tone={op === 'revoke' ? 'danger' : 'primary'}
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <KioskError
            error={action.error}
            kind="versioned"
            refreshLabel="Reload the device"
            onRefresh={onReload}
          />
        ) : null
      }
      onClose={() => {
        if (!action.busy) onClose();
      }}
      onSubmit={() => void submit()}
    >
      <PolicyReason value={reason} onChange={setReason} error={problems.reason} disabled={locked} />
      {op === 'revoke' ? (
        <div>
          <label htmlFor={confirmId} className="flex min-h-11 items-start gap-2 text-sm">
            <input
              id={confirmId}
              type="checkbox"
              className="mt-1 size-4"
              checked={confirmed}
              disabled={locked}
              aria-invalid={problems.confirm ? true : undefined}
              aria-describedby={problems.confirm ? confirmErrorId : undefined}
              onChange={(e) => setConfirmed(e.target.checked)}
            />
            <span>I understand that a revoked device cannot be restored.</span>
          </label>
          {problems.confirm ? (
            <p id={confirmErrorId} className="mt-1 text-sm text-danger-700">
              {problems.confirm}
            </p>
          ) : null}
        </div>
      ) : null}
    </FormDialog>
  );
}

/**
 * A new enrollment code for a device that is still waiting for setup (the earlier code is
 * replaced). One-time result: sent with an idempotency key; after an unknown outcome the same
 * request is sent again unchanged, and a completed one is refused as a replay.
 */
function NewCodeDialog({
  device,
  request,
  onClose,
  onDone,
  onReload,
}: {
  device: KioskDevice;
  request: PendingSecretRequest<CodeBody>;
  onClose: () => void;
  onDone: () => void;
  onReload: () => void;
}) {
  const { csrfToken } = useSession();
  const action = useAction();
  const { operation, pending, setPending } = request;
  const [reason, setReason] = useState(pending?.reason ?? '');
  const [problem, setProblem] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ code: string; expiresAt: string } | null>(null);
  const [sent, setSent] = useState<CodeBody | null>(null);
  useSettleOnError(action.error, sent, request);
  // Until the earlier outcome is known, only the identical request can be sent (same key and
  // the same device version, even if the device has been reloaded since).
  const unknown = outcomeUnknown(action.error) || (pending !== null && action.error === null);

  if (issued) {
    return (
      <OneTimeSecretDialog
        kind="ENROLLMENT_CODE"
        value={issued.code}
        expiresAt={issued.expiresAt}
        subject={device.name}
        onDone={() => {
          setIssued(null);
          onDone();
        }}
      />
    );
  }

  const submit = async () => {
    const body = pending ?? { version: device.version, reason: reason.trim() };
    const p = policyReasonProblem(body.reason);
    setProblem(p);
    if (p) return;
    setSent(body);
    const res = await action.run(() =>
      apiRequest(KIOSK_ROUTES.reEnroll(device.id), {
        method: 'POST',
        csrfToken,
        body,
        idempotencyKey: operation.keyFor(body),
        schema: reEnrollKioskResponseSchema,
      }),
    );
    if (!res) return;
    operation.reset();
    setPending(null);
    if (res.data.purpose !== 'ENROLLMENT') {
      // The device was set up meanwhile, so the API issued a rotation code, which the kiosk app
      // cannot use: it is not shown (it expires unused), and the audit log records it.
      setProblem(
        'The device was set up in the meantime, so the code issued now cannot be used and is not shown. It expires unused. Reload the device.',
      );
      return;
    }
    setIssued({ code: res.data.enrollmentCode, expiresAt: res.data.expiresAt });
  };

  return (
    <FormDialog
      open
      title="New enrollment code"
      description={`${device.name}. Any earlier code stops working. The new code is shown once and is valid for 15 minutes.`}
      submitLabel={unknown ? 'Send the same request again' : 'Create code'}
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <KioskError
            error={action.error}
            kind="secret"
            what="enrollment code"
            refreshLabel="Reload the device"
            onRefresh={onReload}
          />
        ) : null
      }
      onClose={() => {
        if (!action.busy) onClose();
      }}
      onSubmit={() => void submit()}
    >
      {pending !== null && action.error === null ? (
        <PendingSecretNotice what="enrollment code" />
      ) : null}
      <PolicyReason
        value={reason}
        onChange={setReason}
        error={problem}
        disabled={action.busy || unknown}
      />
    </FormDialog>
  );
}

interface CodeBody {
  readonly version: number;
  readonly reason: string;
}
