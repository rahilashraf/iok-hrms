/**
 * Deterministic duplicate key of a legal name (decision P13: exact rules only, no fuzzy or
 * similarity matching). Unicode-normalized (NFKD), diacritics removed, case-folded,
 * punctuation and repeated spaces collapsed; given names and family name kept apart, so
 * "Ali | Hassan" and "Hassan | Ali" differ. The preferred name is not part of it.
 */
export function personNameKey(legalGivenNames: string, legalFamilyName: string | null): string {
  return `${normalizeNamePart(legalGivenNames)}|${normalizeNamePart(legalFamilyName ?? '')}`;
}

function normalizeNamePart(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
