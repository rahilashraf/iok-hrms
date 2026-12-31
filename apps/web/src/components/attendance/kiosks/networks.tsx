'use client';

import { KIOSK_MAX_NETWORKS, KIOSK_ROUTES, kioskNetworksResponseSchema } from '@iok/contracts';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { PageHeading, Spinner } from '@/components/ui/feedback';
import { TextArea } from '@/components/ui/textarea';
import { useAction } from '@/components/workforce/ui';
import { apiRequest } from '@/lib/api-client';
import { outcomeUnknown } from '@/lib/attendance-policies';
import { cidrsProblem, parseCidrs } from '@/lib/kiosk-admin';
import { useSession } from '@/lib/session-context';
import { useApiQuery } from '@/lib/use-api';
import { LocationSelect, useLocationNames } from './device-fields';
import { KioskError, KioskReadError } from './kiosk-ui';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Registered networks for a work location (KIOSK-SECURITY §2.4; P4-D7). In Flag mode, an action
 * from outside these networks is recorded and flagged, never refused. Saving replaces the whole
 * list. The API validates and normalizes each entry; the network list is visible only to
 * `kiosks.manage`.
 */
export function KioskNetworks() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const fromUrl = params.get('workLocationId') ?? '';
  const location = UUID.test(fromUrl) ? fromUrl.toLowerCase() : '';
  const { name } = useLocationNames();
  const setLocation = (id: string) =>
    router.replace(id ? `${pathname}?workLocationId=${id}` : pathname);

  return (
    <div className="space-y-5">
      <PageHeading
        title="Location networks"
        description="The networks a location’s kiosks normally use. Actions from other networks are recorded and flagged for review, never refused."
      />
      <Card>
        <CardBody>
          <LocationSelect value={location} onChange={setLocation} />
        </CardBody>
      </Card>
      {location ? (
        <NetworksEditor key={location} workLocationId={location} locationName={name(location)} />
      ) : (
        <p className="text-sm text-ink-muted">Choose a work location to see its networks.</p>
      )}
    </div>
  );
}

function NetworksEditor({
  workLocationId,
  locationName,
}: {
  workLocationId: string;
  locationName: string;
}) {
  const { csrfToken } = useSession();
  const query = useApiQuery(KIOSK_ROUTES.networks(workLocationId), kioskNetworksResponseSchema);
  const action = useAction();
  const [text, setText] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const unknown = outcomeUnknown(action.error);

  if (query.error && !query.loading && !query.data) {
    return <KioskReadError error={query.error} what="work location" onRetry={query.reload} />;
  }
  if (!query.data) return <Spinner label="Loading the networks" />;
  const value = text ?? query.data.cidrs.join('\n');

  const reload = () => {
    action.reset();
    setText(null);
    setSaved(false);
    query.reload();
  };

  const submit = async () => {
    if (unknown) return;
    const cidrs = parseCidrs(value);
    const p = cidrsProblem(cidrs);
    setProblem(p);
    setSaved(false);
    if (p) return;
    const res = await action.run(() =>
      apiRequest(KIOSK_ROUTES.networks(workLocationId), {
        method: 'PUT',
        csrfToken,
        body: { cidrs },
        schema: kioskNetworksResponseSchema,
      }),
    );
    if (!res) return;
    setText(res.data.cidrs.join('\n'));
    setSaved(true);
    query.reload();
  };

  return (
    <Card>
      <CardHeader
        title={`Networks for ${locationName}`}
        description={
          query.data.cidrs.length === 0
            ? 'None registered: kiosk networks at this location are not checked, so no action is flagged. Register the location’s networks to flag kiosk actions from anywhere else.'
            : `${query.data.cidrs.length} registered. Kiosk actions from any other network are recorded and flagged for review.`
        }
      />
      <CardBody className="space-y-3">
        {saved ? (
          <Alert tone="success" title="Networks saved">
            The list below is what the server stored (host bits are cleared).
          </Alert>
        ) : null}
        {action.error ? (
          <KioskError
            error={action.error}
            kind="versioned"
            refreshLabel="Reload the networks"
            onRefresh={reload}
          />
        ) : null}
        <form
          noValidate
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <TextArea
            label="IP addresses or networks"
            hint={`One per line, for example 192.0.2.0/24 or 2001:db8::/48. At most ${KIOSK_MAX_NETWORKS}. Saving replaces the whole list; an empty list removes them all.`}
            rows={6}
            value={value}
            disabled={action.busy || unknown}
            error={problem ?? undefined}
            onChange={(e) => {
              setText(e.target.value);
              setSaved(false);
            }}
          />
          <Button type="submit" loading={action.busy} disabled={unknown}>
            Save networks
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}
