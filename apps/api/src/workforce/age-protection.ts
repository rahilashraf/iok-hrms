import { AGE_OF_MAJORITY, type AgeCategory } from '@iok/contracts';
import { Prisma } from '../generated/prisma/client.js';

/**
 * Effective age protection (decisions P7, P39; ARCHITECTURE §4.4).
 *
 * The database function `person_age_protected(category, date_of_birth, today)` is THE
 * predicate: every query that decides visibility calls it through {@link ageProtectedSql}.
 * {@link isAgeProtected} is its exact TypeScript mirror, used only to describe the effect of a
 * change before it is written (a parity test pins the two together).
 *
 * Protected unless the category is KNOWN_ADULT and no recorded date of birth says the Person
 * is under 18 on `today` (the organization's local date, America/Toronto):
 * - KNOWN_MINOR and UNKNOWN are always protected, even with an adult date of birth (only an
 *   explicit reclassification lowers protection; nobody "ages out" silently);
 * - a contradiction (KNOWN_ADULT with a date of birth under 18) resolves to protected;
 * - a missing date of birth never makes anyone an adult except an explicit KNOWN_ADULT.
 */
export function isAgeProtected(
  category: AgeCategory | null,
  dateOfBirth: string | null,
  today: string,
): boolean {
  if (category !== 'KNOWN_ADULT') return true;
  if (dateOfBirth === null) return false;
  return dateOfBirth > majorityThreshold(today);
}

/** A recorded date of birth contradicts the category (the protective answer wins). */
export function hasAgeConflict(
  category: AgeCategory,
  dateOfBirth: string | null,
  today: string,
): boolean {
  if (dateOfBirth === null || category === 'UNKNOWN') return false;
  const minorByDate = dateOfBirth > majorityThreshold(today);
  return category === 'KNOWN_ADULT' ? minorByDate : !minorByDate;
}

/**
 * The latest date of birth of an adult on `today`: `today` minus 18 years, clamped to the end
 * of the month like PostgreSQL's `date - interval '18 years'` (29 Feb → 28 Feb).
 */
export function majorityThreshold(today: string): string {
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const year = y - AGE_OF_MAJORITY;
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return `${String(year).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`;
}

/** SQL call of the shared predicate for a Person row `p` and its protected details `d`. */
export function ageProtectedSql(
  person: Prisma.Sql,
  details: Prisma.Sql,
  today: string,
): Prisma.Sql {
  return Prisma.sql`person_age_protected(${person}.age_category, ${details}.date_of_birth, ${today}::date)`;
}
