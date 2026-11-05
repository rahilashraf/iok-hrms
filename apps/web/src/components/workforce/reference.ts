'use client';

import {
  type OrganizationReferenceResponse,
  organizationReferenceResponseSchema,
} from '@iok/contracts';
import { useSession } from '@/lib/session-context';
import { type ApiQuery, useApiQuery } from '@/lib/use-api';

/**
 * Active programs, positions and work locations for filters and pickers (one bounded call,
 * `GET /organization/reference`). That endpoint needs `organization.read`; without it the
 * caller gets no organization filters (the lists are never derived from workforce data).
 */
export function useOrganizationReference(
  enabled = true,
): ApiQuery<OrganizationReferenceResponse> & { readonly available: boolean } {
  const { perms } = useSession();
  const available = perms.has('organization.read');
  const query = useApiQuery(
    enabled && available ? '/organization/reference?kinds=programs,positions,workLocations' : null,
    organizationReferenceResponseSchema,
  );
  return { ...query, available };
}

export function optionsOf(
  items: readonly { id: string; name: string }[] | undefined,
  empty: string,
): { value: string; label: string }[] {
  return [
    { value: '', label: empty },
    ...(items ?? []).map((i) => ({ value: i.id, label: i.name })),
  ];
}
