'use client';

import {
  type WorkLocation,
  workLocationListResponseSchema,
  workLocationSchema,
} from '@iok/contracts';
import { WORK_LOCATION_FIELDS } from './program-fields';
import { RecordAdminView, type RecordAdminConfig } from './record-admin-view';
import { changedFields, nullable, optional } from './record-form-dialog';

/** "1 Main St, Unit 2, Toronto, ON, A1A 1A1" (only the parts that are set). */
export function addressOf(l: WorkLocation): string {
  return [l.addressLine1, l.addressLine2, l.city, l.province, l.postalCode]
    .filter(Boolean)
    .join(', ');
}

const ADDRESS_KEYS = ['addressLine1', 'addressLine2', 'city', 'province', 'postalCode'] as const;

const CONFIG: RecordAdminConfig<WorkLocation> = {
  singular: 'work location',
  plural: 'work locations',
  title: 'Work locations',
  description:
    'Physical sites where work happens. A site can serve several programs. All sites use the America/Toronto time zone.',
  apiPath: '/organization/work-locations',
  listSchema: workLocationListResponseSchema,
  itemSchema: workLocationSchema,
  fields: WORK_LOCATION_FIELDS,
  searchPlaceholder: 'Name or city',
  emptyText: 'Add the sites where IOK operates. Nothing is added automatically.',
  nameOf: (l) => l.name,
  toValues: (l) => ({
    name: l.name,
    ...Object.fromEntries(ADDRESS_KEYS.map((k) => [k, l[k] ?? ''])),
  }),
  createBody: (v) => ({
    name: v.name?.trim() ?? '',
    ...Object.fromEntries(ADDRESS_KEYS.map((k) => [k, optional(v[k])])),
  }),
  updateBody: (l, v) =>
    changedFields(
      { name: l.name, ...Object.fromEntries(ADDRESS_KEYS.map((k) => [k, l[k]])) },
      {
        name: v.name?.trim() ?? '',
        ...Object.fromEntries(ADDRESS_KEYS.map((k) => [k, nullable(v[k])])),
      },
    ),
  columns: [
    { header: 'Name', cell: (l) => <span className="font-medium text-ink">{l.name}</span> },
    {
      header: 'Address',
      cell: (l) => addressOf(l) || <span className="text-ink-subtle">No address</span>,
    },
  ],
  cardDetails: (l) => addressOf(l) || 'No address',
};

export function WorkLocationsView() {
  return <RecordAdminView config={CONFIG} />;
}
