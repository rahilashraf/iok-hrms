import type { FieldSpec, FormValues } from './record-form-dialog';

const CODE = {
  regex: /^[A-Za-z0-9-]{1,20}$/,
  message: 'Use up to 20 letters, digits or hyphens.',
};

/** Program form, matching `createProgramRequestSchema` / `updateProgramRequestSchema`. */
export const PROGRAM_FIELDS: readonly FieldSpec[] = [
  { name: 'name', label: 'Name', required: true, minLength: 2, maxLength: 200 },
  {
    name: 'code',
    label: 'Code',
    maxLength: 20,
    hint: 'A short reference such as WKND. Letters, digits and hyphens.',
    pattern: CODE,
  },
  { name: 'description', label: 'Description', kind: 'textarea', maxLength: 1000 },
  {
    name: 'operationalStartDate',
    label: 'Operating since',
    kind: 'date',
    maxLength: 10,
    hint: 'For information only.',
  },
  {
    name: 'operationalEndDate',
    label: 'Operating until',
    kind: 'date',
    maxLength: 10,
    hint: 'For information only. Leave empty if the program is ongoing.',
  },
];

/** The operational end date must not be before the start date. */
export function validateProgramDates(values: FormValues): Record<string, string> {
  const start = values.operationalStartDate?.trim();
  const end = values.operationalEndDate?.trim();
  return start && end && end < start
    ? { operationalEndDate: 'Must not be before the operating-since date.' }
    : {};
}

/** Position form, matching `createPositionRequestSchema`. Category is free text (P3). */
export const POSITION_FIELDS: readonly FieldSpec[] = [
  { name: 'title', label: 'Title', required: true, minLength: 2, maxLength: 200 },
  { name: 'code', label: 'Code', maxLength: 20, pattern: CODE },
  {
    name: 'category',
    label: 'Category',
    maxLength: 100,
    hint: 'Optional free text, for example Teaching or Administration.',
  },
  { name: 'description', label: 'Description', kind: 'textarea', maxLength: 1000 },
];

/** Work-location form, matching `createWorkLocationRequestSchema`. No time zone (P47). */
export const WORK_LOCATION_FIELDS: readonly FieldSpec[] = [
  { name: 'name', label: 'Name', required: true, minLength: 2, maxLength: 200 },
  { name: 'addressLine1', label: 'Address line 1', maxLength: 200 },
  { name: 'addressLine2', label: 'Address line 2', maxLength: 200 },
  { name: 'city', label: 'City', maxLength: 100 },
  { name: 'province', label: 'Province', maxLength: 50 },
  { name: 'postalCode', label: 'Postal code', maxLength: 20 },
];
