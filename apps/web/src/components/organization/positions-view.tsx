'use client';

import { type Position, positionListResponseSchema, positionSchema } from '@iok/contracts';
import { POSITION_FIELDS } from './program-fields';
import { RecordAdminView, type RecordAdminConfig } from './record-admin-view';
import { changedFields, nullable, optional } from './record-form-dialog';

const dash = <span className="text-ink-subtle">—</span>;

const CONFIG: RecordAdminConfig<Position> = {
  singular: 'position',
  plural: 'positions',
  title: 'Positions',
  description: 'The responsibilities people hold, such as Teacher or Imam. Used across programs.',
  apiPath: '/organization/positions',
  listSchema: positionListResponseSchema,
  itemSchema: positionSchema,
  fields: POSITION_FIELDS,
  searchPlaceholder: 'Title, code or category',
  emptyText: 'Add the positions people hold at IOK. Nothing is added automatically.',
  nameOf: (p) => p.title,
  toValues: (p) => ({
    title: p.title,
    code: p.code ?? '',
    category: p.category ?? '',
    description: p.description ?? '',
  }),
  createBody: (v) => ({
    title: v.title?.trim() ?? '',
    code: optional(v.code),
    category: optional(v.category),
    description: optional(v.description),
  }),
  updateBody: (p, v) =>
    changedFields(
      { title: p.title, code: p.code, category: p.category, description: p.description },
      {
        title: v.title?.trim() ?? '',
        code: nullable(v.code),
        category: nullable(v.category),
        description: nullable(v.description),
      },
    ),
  columns: [
    { header: 'Title', cell: (p) => <span className="font-medium text-ink">{p.title}</span> },
    { header: 'Code', cell: (p) => p.code ?? dash },
    { header: 'Category', cell: (p) => p.category ?? dash },
  ],
  cardDetails: (p) => [p.code ? `Code ${p.code}` : null, p.category].filter(Boolean).join(' · '),
};

export function PositionsView() {
  return <RecordAdminView config={CONFIG} />;
}
