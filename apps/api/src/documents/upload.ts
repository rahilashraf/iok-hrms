import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { DOCUMENT_MAX_BYTES } from '@iok/contracts';
import type { Request } from 'express';
import type { Observable } from 'rxjs';
import { getAuthContext } from '../auth/auth-context.js';
import { AppException } from '../common/errors/app-exception.js';
import { DocumentsService } from './documents.service.js';

/** Room for the multipart framing and the `metadata` part around a maximum-size file. */
const MULTIPART_OVERHEAD = 64 * 1024;

/**
 * Runs after authentication and the route's permission check, BEFORE the body is read: the
 * availability gate (P43, `503`), the per-user upload rate (P29, `429`), the content type
 * (`415`) and a declared length already above the limit (`413`).
 */
@Injectable()
export class UploadGate implements NestInterceptor {
  constructor(private readonly documents: DocumentsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const auth = getAuthContext(req);
    if (!auth) throw new AppException('UNAUTHENTICATED');
    this.documents.admitUpload(auth);
    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('multipart/form-data')) {
      throw new AppException('UNSUPPORTED_MEDIA_TYPE', {
        detail: 'Uploads must be sent as multipart/form-data.',
      });
    }
    const length = Number(req.headers['content-length']);
    if (Number.isFinite(length) && length > DOCUMENT_MAX_BYTES + MULTIPART_OVERHEAD) {
      throw new AppException('PAYLOAD_TOO_LARGE', {
        detail: 'The file is larger than the 10 MB limit.',
      });
    }
    return next.handle();
  }
}

/**
 * Multipart parsing with bounded memory: exactly one `file` part of at most 10 MB, one
 * `metadata` field of at most 4 KB, nothing else (multer aborts as soon as a limit is
 * exceeded; an oversize file becomes `413`). Nothing is written to disk.
 */
export const DocumentFile = FileInterceptor('file', {
  limits: {
    fileSize: DOCUMENT_MAX_BYTES,
    files: 1,
    fields: 1,
    fieldSize: 4096,
    fieldNameSize: 20,
    parts: 2,
    headerPairs: 20,
  },
});
