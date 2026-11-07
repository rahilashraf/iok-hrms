import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { httpServer } from '../helpers.js';
import type { Actor } from './access.js';

/**
 * Synthetic document fixtures (Batch 2.10). Every file is generated here: random filler
 * between a valid header and trailer. Never real documents.
 */
export function syntheticPdf(size = 2048): Buffer {
  const head = Buffer.from('%PDF-1.4\n% synthetic test document - not a real record\n');
  const tail = Buffer.from('\ntrailer\n<< >>\n%%EOF\n');
  const filler = Buffer.from(
    randomBytes(Math.max(0, size - head.length - tail.length))
      .toString('hex')
      .slice(0, Math.max(0, size - head.length - tail.length)),
  );
  return Buffer.concat([head, filler, tail]);
}

export function syntheticPng(): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.concat([
    Buffer.from([0, 0, 0, 13]),
    Buffer.from('IHDR'),
    Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    randomBytes(4),
  ]);
  const idat = Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('IDAT'), randomBytes(12)]);
  const iend = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([signature, ihdr, idat, iend]);
}

export function syntheticJpeg(): Buffer {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0'),
    randomBytes(64),
    Buffer.from([0xff, 0xd9]),
  ]);
}

export interface UploadOptions {
  readonly filename?: string;
  readonly contentType?: string;
  readonly key?: string;
}

export function documentClient(app: INestApplication) {
  const send = (
    actor: Actor,
    path: string,
    metadata: object | string,
    file: Buffer | null,
    options: UploadOptions = {},
  ) => {
    let req = request(httpServer(app))
      .post(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken)
      .field('metadata', typeof metadata === 'string' ? metadata : JSON.stringify(metadata));
    if (options.key) req = req.set('idempotency-key', options.key);
    if (file) {
      req = req.attach('file', file, {
        filename: options.filename ?? 'synthetic.pdf',
        contentType: options.contentType ?? 'application/pdf',
      });
    }
    return req;
  };
  const get = (actor: Actor, path: string) =>
    request(httpServer(app))
      .get(`/api/v1${path}`)
      .set('cookie', actor.session.cookie)
      .set('x-csrf-token', actor.session.csrfToken)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  return {
    upload: (
      actor: Actor,
      personId: string,
      metadata: object | string,
      file: Buffer | null,
      options?: UploadOptions,
    ) => send(actor, `/people/${personId}/documents`, metadata, file, options),
    addVersion: (
      actor: Actor,
      documentId: string,
      metadata: object | string,
      file: Buffer | null,
      options?: UploadOptions,
    ) => send(actor, `/documents/${documentId}/versions`, metadata, file, options),
    /** Raw download (body as a Buffer). */
    download: (actor: Actor, documentId: string, versionId: string) =>
      get(actor, `/documents/${documentId}/versions/${versionId}/content`),
    downloadOwn: (actor: Actor, documentId: string, versionId: string) =>
      get(actor, `/me/documents/${documentId}/versions/${versionId}/content`),
  };
}

export const syntheticKey = () => randomUUID();
