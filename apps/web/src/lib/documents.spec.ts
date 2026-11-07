import { describe, expect, it } from 'vitest';
import {
  checkFile,
  filenameFrom,
  formatBytes,
  nextDecisions,
  sniffMediaType,
  storageUnavailable,
  verificationBadge,
} from './documents';
import { ApiError } from './api-client';

const bytes = (...b: number[]) => new Uint8Array(b);

describe('document helpers (Batch 2.11)', () => {
  it('recognizes PDF, PNG and JPEG signatures only', () => {
    expect(sniffMediaType(new TextEncoder().encode('%PDF-1.7'))).toBe('application/pdf');
    expect(sniffMediaType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a))).toBe('image/png');
    expect(sniffMediaType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffMediaType(new TextEncoder().encode('GIF89a'))).toBeNull();
    expect(sniffMediaType(new TextEncoder().encode('<html>'))).toBeNull();
  });

  it('checks size and content before sending, never the name or declared type', async () => {
    const pdf = new File([new TextEncoder().encode('%PDF-1.4 x %%EOF')], 'renamed.png', {
      type: 'image/png',
    });
    expect(await checkFile(pdf)).toEqual({ ok: true, mediaType: 'application/pdf' });
    const html = new File(['<html></html>'], 'fake.pdf', { type: 'application/pdf' });
    expect(await checkFile(html)).toEqual({
      ok: false,
      message: 'Only PDF, JPEG and PNG files can be uploaded.',
    });
    expect(await checkFile(new File([], 'empty.pdf'))).toEqual({
      ok: false,
      message: 'This file is empty.',
    });
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'big.pdf');
    expect((await checkFile(big)).ok).toBe(false);
  });

  it('offers only the decisions the API accepts next', () => {
    expect(nextDecisions(null)).toEqual(['VERIFIED', 'REJECTED']);
    expect(nextDecisions('REJECTED')).toEqual(['VERIFIED']);
    expect(nextDecisions('REVOKED')).toEqual(['VERIFIED', 'REJECTED']);
    expect(nextDecisions('VERIFIED')).toEqual(['REVOKED']);
  });

  it('labels verification and storage state without inventing statuses', () => {
    expect(verificationBadge(null).label).toBe('Pending verification');
    expect(verificationBadge('VERIFIED').label).toBe('Verified');
    expect(verificationBadge('REVOKED').label).toBe('Revoked');
    const unavailable = new ApiError(503, 'SERVICE_UNAVAILABLE', 'x', [], null, null);
    expect(storageUnavailable(unavailable)).toBe(true);
    expect(storageUnavailable(new ApiError(404, 'NOT_FOUND', 'x', [], null, null))).toBe(false);
  });

  it('reads the download name from Content-Disposition (RFC 5987 first)', () => {
    expect(filenameFrom(`attachment; filename="a_b.pdf"; filename*=UTF-8''a%20b.pdf`)).toBe(
      'a b.pdf',
    );
    expect(filenameFrom('attachment; filename="scan.png"')).toBe('scan.png');
    expect(filenameFrom(null)).toBeNull();
  });

  it('formats sizes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});
