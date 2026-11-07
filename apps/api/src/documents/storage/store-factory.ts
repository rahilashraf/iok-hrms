import type { AppConfig } from '../../config/app-config.js';
import type { DocumentStore } from './document-store.js';
import { GoogleDriveDocumentStore } from './google-drive-store.js';
import { LocalDocumentStore } from './local-store.js';
import { MemoryDocumentStore } from './memory-store.js';

/** Injection token for the configured document store (or null: not configured). */
export const DOCUMENT_STORE = Symbol('DOCUMENT_STORE');
/** Injection token for the scanner. */
export const DOCUMENT_SCANNER = Symbol('DOCUMENT_SCANNER');

/**
 * The configured store. Production never gets memory or local storage (P43): the environment
 * schema refuses them at startup, and this factory refuses them again as defence in depth.
 */
export function createDocumentStore(config: AppConfig): DocumentStore | null {
  const { storage, localDir, drive } = config.documents;
  if (config.isProduction && (storage === 'memory' || storage === 'local')) {
    throw new Error(`${storage} document storage is not allowed in production (decision P43)`);
  }
  switch (storage) {
    case 'none':
      return null;
    case 'memory':
      return new MemoryDocumentStore();
    case 'local':
      return new LocalDocumentStore(localDir);
    case 'google_drive':
      if (!drive) throw new Error('Google Drive document storage is not fully configured');
      return new GoogleDriveDocumentStore(drive);
  }
}
