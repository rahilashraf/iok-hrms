import { describe, expect, it } from 'vitest';
import {
  attachmentDisposition,
  declaredTypeAccepted,
  detectMediaType,
  sanitizeFilename,
} from './upload-validation.js';

const pdf = Buffer.from('%PDF-1.7\nsynthetic\n%%EOF\n');
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
  Buffer.from('IHDR'),
  Buffer.alloc(17),
  Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]),
]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

describe('upload validation (P29)', () => {
  it('recognizes PDF, PNG and JPEG by content', () => {
    expect(detectMediaType(pdf)).toEqual({ ok: true, mediaType: 'application/pdf' });
    expect(detectMediaType(png)).toEqual({ ok: true, mediaType: 'image/png' });
    expect(detectMediaType(jpeg)).toEqual({ ok: true, mediaType: 'image/jpeg' });
  });

  it('refuses truncated, empty and unsupported content', () => {
    expect(detectMediaType(pdf.subarray(0, 12))).toEqual({ ok: false, reason: 'truncated' });
    expect(detectMediaType(png.subarray(0, png.length - 4))).toEqual({
      ok: false,
      reason: 'truncated',
    });
    expect(detectMediaType(jpeg.subarray(0, 6))).toEqual({ ok: false, reason: 'truncated' });
    expect(detectMediaType(Buffer.alloc(0))).toEqual({ ok: false, reason: 'empty' });
    for (const other of ['GIF89a', '<html>', 'PK\u0003\u0004', '{"a":1}', '%!PS-Adobe']) {
      expect(detectMediaType(Buffer.from(other))).toEqual({ ok: false, reason: 'unsupported' });
    }
  });

  it('accepts only a consistent declared type', () => {
    expect(declaredTypeAccepted('application/pdf', 'application/pdf')).toBe(true);
    expect(declaredTypeAccepted('application/octet-stream', 'image/png')).toBe(true);
    expect(declaredTypeAccepted(undefined, 'image/png')).toBe(true);
    expect(declaredTypeAccepted('image/jpg', 'image/jpeg')).toBe(true);
    expect(declaredTypeAccepted('application/pdf', 'image/png')).toBe(false);
    expect(declaredTypeAccepted('text/html', 'application/pdf')).toBe(false);
  });

  it('sanitizes names: last segment, safe characters, detected extension, bounded', () => {
    expect(sanitizeFilename('../../etc/passwd', 'application/pdf')).toBe('passwd.pdf');
    expect(sanitizeFilename('C:\\Users\\x\\scan.exe', 'image/png')).toBe('scan.png');
    expect(sanitizeFilename('report.pdf.exe', 'application/pdf')).toBe('report.pdf.pdf');
    expect(sanitizeFilename('a\u0000b\r\nc"d<e>.pdf', 'application/pdf')).toBe('a_b_c_d_e.pdf');
    expect(sanitizeFilename('...', 'image/jpeg')).toBe('document.jpg');
    expect(sanitizeFilename(undefined, 'image/jpeg')).toBe('document.jpg');
    expect(sanitizeFilename('x'.repeat(500), 'application/pdf')).toHaveLength(104);
  });

  it('builds an attachment disposition that cannot break out of the header', () => {
    const value = attachmentDisposition('passwd photo.pdf');
    expect(value).toBe(
      `attachment; filename="passwd photo.pdf"; filename*=UTF-8''passwd%20photo.pdf`,
    );
    expect(attachmentDisposition('a"b.pdf')).not.toContain('a"b');
  });
});
