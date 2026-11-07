import type { DocumentMediaType } from '@iok/contracts';

/**
 * Upload content checks (Phase 2, Batch 2.10; decision P29). The declared Content-Type and file
 * name are never trusted: the type comes from the content signature, and the file must also
 * end the way a complete file of that type ends (rejecting truncated uploads). This is a format
 * check, not malware scanning (P30: scanning is not implemented).
 */
export type Detection =
  | { readonly ok: true; readonly mediaType: DocumentMediaType }
  | { readonly ok: false; readonly reason: 'unsupported' | 'truncated' | 'empty' };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** Trailing bytes a writer may add after the end marker (whitespace or zero padding). */
function trimTrailing(bytes: Buffer, max = 64): Buffer {
  let end = bytes.length;
  while (end > 0 && bytes.length - end < max) {
    const b = bytes[end - 1];
    if (b === 0x00 || b === 0x0a || b === 0x0d || b === 0x20 || b === 0x09) end--;
    else break;
  }
  return bytes.subarray(0, end);
}

export function detectMediaType(bytes: Buffer): Detection {
  if (bytes.length === 0) return { ok: false, reason: 'empty' };
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    const tail = trimTrailing(bytes).subarray(-1024).toString('latin1');
    return /%%EOF$/.test(tail)
      ? { ok: true, mediaType: 'application/pdf' }
      : { ok: false, reason: 'truncated' };
  }
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    const header = bytes.length >= 16 && bytes.subarray(12, 16).toString('latin1') === 'IHDR';
    return header && bytes.length >= 8 + 25 + 12 && bytes.subarray(-12).equals(PNG_IEND)
      ? { ok: true, mediaType: 'image/png' }
      : { ok: false, reason: 'truncated' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    const trimmed = trimTrailing(bytes);
    return trimmed.length >= 4 &&
      trimmed[trimmed.length - 2] === 0xff &&
      trimmed[trimmed.length - 1] === 0xd9
      ? { ok: true, mediaType: 'image/jpeg' }
      : { ok: false, reason: 'truncated' };
  }
  return { ok: false, reason: 'unsupported' };
}

const EXTENSION: Record<DocumentMediaType, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
};

/**
 * A safe download name: the last path segment only, letters, digits and `._()-` plus spaces,
 * at most 100 characters, with the extension of the DETECTED type. Never used as a path.
 */
export function sanitizeFilename(
  original: string | undefined,
  mediaType: DocumentMediaType,
): string {
  const last = (original ?? '').split(/[/\\]/).pop() ?? '';
  const base = last
    .normalize('NFKC')
    .replace(/\.[A-Za-z0-9]{1,8}$/, '')
    .replace(/[^A-Za-z0-9 ._()-]+/g, '_')
    .replace(/[ _]{2,}/g, '_')
    .replace(/^[ ._-]+|[ ._-]+$/g, '')
    .slice(0, 100);
  return `${base === '' ? 'document' : base}${EXTENSION[mediaType]}`;
}

/** Whether a declared Content-Type is consistent with the detected one. */
export function declaredTypeAccepted(
  declared: string | undefined,
  detected: DocumentMediaType,
): boolean {
  if (!declared) return true;
  const type = declared.split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === '' || type === 'application/octet-stream') return true;
  if (detected === 'image/jpeg')
    return type === 'image/jpeg' || type === 'image/jpg' || type === 'image/pjpeg';
  return type === detected;
}

/** `Content-Disposition: attachment` with an ASCII fallback and an RFC 5987 name. */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
