import { randomUUID } from 'node:crypto';

/**
 * A distinctive, letters-only synthetic marker for names (person names refuse digits).
 *
 * C2-F (97-F5): markers used to keep only the a-f characters of a UUID, so they were often
 * shorter than requested and could even be empty, letting two runs collide. Here every one of
 * `length` random hex digits maps to one of the 16 letters a-p (4 bits each), so the marker is
 * always exactly `length` letters: 12 letters = 48 random bits. Same scheme as FU-1
 * (people-duplicate-privacy.int-spec.ts).
 */
export function syntheticLetters(length = 12): string {
  if (!Number.isInteger(length) || length < 1 || length > 30) {
    throw new RangeError('syntheticLetters: length must be a whole number from 1 to 30');
  }
  // 30 random hex digits per UUID v4 (32 minus the version nibble and the variant nibble).
  const hex = randomUUID().replace(/-/g, '');
  const random = hex.slice(0, 12) + hex.slice(13, 16) + hex.slice(17);
  return [...random.slice(0, length)]
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join('');
}
