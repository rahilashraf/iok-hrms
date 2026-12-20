'use client';

import {
  createKioskDeviceResponseSchema,
  type KioskAction,
  KIOSK_DEVICE_STATUSES,
  KIOSK_ROUTES,
  type KioskDeviceStatus,
  kioskDeviceListResponseSchema,
} from '@iok/contracts';
import { Network, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState, PageHeading, Spinner, StatusBadge } from '@/components/ui/feedback';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { FormDialog, useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { outcomeUnknown } from '@/lib/attendance-policies';
import { formatDateTime } from '@/lib/format';
import { useIdempotentOperation } from '@/lib/idempotency';
import { ACTION_LABEL, DEVICE_HEALTH, DEVICE_STATUS } from '@/lib/kiosk-admin';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { queryString } from '@/lib/workforce';
import { ActionsField, LocationSelect, NetworkModeNote, useLocationNames } from './device-fields';
import { KioskError, KioskReadError, OneTimeSecretDialog } from './kiosk-ui';

const LINK =
  'inline-flex min-h-11 items-center gap-2 rounded-control border border-line-strong bg-surface px-4 text-sm font-medium text-ink hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus';

/**
 * Kiosk devices (FRONTEND-AND-UX §2.8): status, health, location, last contact and app version,
 * with filters the API supports (status, work location). `kiosks.manage`, organization-wide, with
 * MFA; device locations are visible only here (AT42).
 */
export function DeviceList() {
  const [status, setStatus] = useState<KioskDeviceStatus | ''>('');
  const [location, setLocation] = useState('');
  const [registering, setRegistering] = useState(false);
  const { name: locationName } = useLocationNames();
  const list = useApiQuery(
    `${KIOSK_ROUTES.devices}${queryString({ status: status || undefined, workLocationId: location || undefined })}`,
    kioskDeviceListResponseSchema,
  );
  const items = list.data?.items ?? [];

  return (
    <div className="space-y-5">
      <PageHeading
        title="Kiosk devices"
        description="Tablets registered for on-site attendance. Staff clock in only at a kiosk; nothing here records attendance."
      />
      <div className="flex flex-wrap gap-2">
        <Button icon={<Plus aria-hidden className="size-4" />} onClick={() => setRegistering(true)}>
          Register a device
        </Button>
        <Link href="/attendance/kiosks/networks" className={LINK}>
          <Network aria-hidden className="size-4" />
          Location networks
        </Link>
      </div>
      <Card>
        <CardHeader title="Filters" />
        <CardBody className="grid gap-3 sm:grid-cols-2">
          <Select
            label="Status"
            value={status}
            onChange={(e) => setStatus(e.target.value as KioskDeviceStatus | '')}
            options={[
              { value: '', label: 'All statuses' },
              ...KIOSK_DEVICE_STATUSES.map((s) => ({ value: s, label: DEVICE_STATUS[s].label })),
            ]}
          />
          <LocationSelect value={location} onChange={setLocation} includeAll />
        </CardBody>
      </Card>
      {list.error && !list.loading ? (
        <KioskReadError error={list.error} what="list" onRetry={list.reload} />
      ) : !list.data ? (
        <Spinner label="Loading the devices" />
      ) : items.length === 0 ? (
        <EmptyState title="No kiosk devices">
          {status || location
            ? 'No device matches these filters.'
            : 'Register a tablet to start on-site attendance.'}
        </EmptyState>
      ) : (
        <>
          <p className="text-sm text-ink-muted">
            A device is shown as offline after {list.data.offlineAfterMinutes} minutes without
            contact.
          </p>
          <ul aria-label="Kiosk devices" className="space-y-2">
            {items.map((d) => (
              <li key={d.id} className="rounded-card border border-line bg-surface p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <Link
                    href={`/attendance/kiosks/${d.id}`}
                    className="font-medium break-all text-brand-700 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    {d.name}
                  </Link>
                  <div className="flex flex-wrap gap-1">
                    <StatusBadge tone={DEVICE_STATUS[d.status].tone}>
                      {DEVICE_STATUS[d.status].label}
                    </StatusBadge>
                    {d.status === 'ACTIVE' || d.status === 'SUSPENDED' ? (
                      <StatusBadge tone={DEVICE_HEALTH[d.health].tone}>
                        {DEVICE_HEALTH[d.health].label}
                      </StatusBadge>
                    ) : null}
                  </div>
                </div>
                <dl className="mt-2 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-2">
                  <div>
                    <dt className="inline text-ink-muted">Location: </dt>
                    <dd className="inline">{locationName(d.workLocationId)}</dd>
                  </div>
                  <div>
                    <dt className="inline text-ink-muted">Last contact: </dt>
                    <dd className="inline">
                      {d.lastSeenAt ? formatDateTime(d.lastSeenAt) : 'Never'}
                    </dd>
                  </div>
                  <div>
                    <dt className="inline text-ink-muted">App version: </dt>
                    <dd className="inline">{d.appVersion ?? 'Unknown'}</dd>
                  </div>
                  <div>
                    <dt className="inline text-ink-muted">Actions: </dt>
                    <dd className="inline">
                      {d.permittedActions.map((a) => ACTION_LABEL[a]).join(', ')}
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
        </>
      )}
      {registering ? (
        <RegisterDialog onClose={() => setRegistering(false)} onDone={list.reload} />
      ) : null}
    </div>
  );
}

/**
 * Register a device (API-CONTRACTS §2): the API returns a one-time enrollment code (15 minutes),
 * shown once. The request carries an idempotency key; after an unknown outcome the same request
 * is sent again unchanged, and a completed one is refused as a replay (the code is never stored).
 */
function RegisterDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { csrfToken } = useSession();
  const router = useRouter();
  const action = useAction();
  const operation = useIdempotentOperation();
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [actions, setActions] = useState<KioskAction[]>(['CLOCK', 'BREAK']);
  const [problems, setProblems] = useState<Record<string, string | null>>({});
  const [issued, setIssued] = useState<{
    id: string;
    name: string;
    code: string;
    expiresAt: string;
  } | null>(null);
  const unknown = outcomeUnknown(action.error);
  const locked = action.busy || unknown;

  if (issued) {
    return (
      <OneTimeSecretDialog
        kind="ENROLLMENT_CODE"
        value={issued.code}
        expiresAt={issued.expiresAt}
        subject={issued.name}
        onDone={() => {
          const id = issued.id;
          setIssued(null);
          onDone();
          router.push(`/attendance/kiosks/${id}?registered=1`);
        }}
      />
    );
  }

  const submit = async () => {
    const p = {
      name: name.trim() ? null : 'Enter a name for this device.',
      location: location ? null : 'Choose the work location where the tablet is installed.',
      actions: actions.length > 0 ? null : 'Choose at least one action.',
    };
    setProblems(p);
    if (Object.values(p).some(Boolean)) return;
    const body = {
      name: name.trim(),
      workLocationId: location,
      permittedActions: actions,
      networkMode: 'FLAG' as const,
    };
    const res = await action.run(() =>
      apiRequest(KIOSK_ROUTES.devices, {
        method: 'POST',
        csrfToken,
        body,
        idempotencyKey: operation.keyFor(body),
        schema: createKioskDeviceResponseSchema,
      }),
    );
    if (!res) return;
    operation.reset();
    setIssued({
      id: res.data.device.id,
      name: res.data.device.name,
      code: res.data.enrollmentCode,
      expiresAt: res.data.enrollmentExpiresAt,
    });
  };

  return (
    <FormDialog
      open
      title="Register a kiosk device"
      description="A one-time enrollment code is shown next. Type it on the tablet, on site, within 15 minutes."
      submitLabel={unknown ? 'Send the same request again' : 'Register'}
      busy={action.busy}
      error={null}
      notice={
        action.error ? (
          <KioskError
            error={action.error}
            kind="secret"
            what="enrollment code"
            refreshLabel="Reload the device list"
            onRefresh={() => {
              onDone();
              onClose();
            }}
          />
        ) : null
      }
      onClose={() => {
        // Closing after an unknown outcome forgets the key; device names are unique, so a later
        // registration with the same name is refused rather than duplicated.
        if (!action.busy) onClose();
      }}
      onSubmit={() => void submit()}
    >
      {action.error?.code === 'REPLAY_NOT_ALLOWED' ? (
        <Alert tone="info" title="What to do next">
          The device was registered and is waiting for setup. Open it from the list and request a
          new enrollment code.
        </Alert>
      ) : null}
      <Field
        label="Device name"
        hint="For example, “Main entrance tablet”. At most 100 characters."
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
