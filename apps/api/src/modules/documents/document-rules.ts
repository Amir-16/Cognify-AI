import { HttpStatus } from '@nestjs/common';
import { DocumentStatus } from '../../generated/prisma/enums';
import { AppError } from '../../common/http/app-error';

/**
 * Pure rules for documents: what may be uploaded, how files are named in
 * storage, and the status state machine. No I/O, so everything is unit-tested.
 */

interface FileKind {
  /** Canonical MIME type we store. */
  mimeType: string;
  /** MIME types browsers may report for this extension. */
  accepted: readonly string[];
}

/** Allowlist by extension (guidelines §7.4). The worker re-checks the real bytes. */
const FILE_KINDS: Readonly<Record<string, FileKind>> = {
  pdf: { mimeType: 'application/pdf', accepted: ['application/pdf'] },
  docx: {
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    accepted: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  },
  txt: { mimeType: 'text/plain', accepted: ['text/plain'] },
  // Windows browsers often label .csv as an Excel type.
  csv: { mimeType: 'text/csv', accepted: ['text/csv', 'application/vnd.ms-excel', 'text/plain'] },
};

export const ALLOWED_EXTENSIONS = Object.keys(FILE_KINDS);

export interface UploadRequest {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

export interface ValidatedUpload {
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/**
 * Cleans a user-supplied filename for display. It is only ever metadata:
 * storage keys never contain it, so path tricks like "../../x" can't matter,
 * but we still strip them so they don't surface elsewhere (UI, logs, exports).
 */
export function sanitizeFilename(raw: string): string {
  const base = raw.normalize('NFC').split(/[\\/]/).pop() ?? '';
  // Control characters (incl. newlines, which could forge log lines) and bidi overrides.
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return cleaned.slice(0, 255);
}

export function validateUpload(req: UploadRequest, maxBytes: number): ValidatedUpload {
  const filename = sanitizeFilename(req.filename);
  const dot = filename.lastIndexOf('.');
  const extension = dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
  const kind = FILE_KINDS[extension];
  if (kind === undefined) {
    throw new AppError(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'UNSUPPORTED_FILE_TYPE',
      `Only ${ALLOWED_EXTENSIONS.map((e) => `.${e}`).join(', ')} files are supported.`,
    );
  }
  const claimed = req.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!kind.accepted.includes(claimed)) {
    throw new AppError(
      HttpStatus.UNSUPPORTED_MEDIA_TYPE,
      'FILE_TYPE_MISMATCH',
      'The file type does not match its extension.',
    );
  }
  if (req.sizeBytes < 1) {
    throw new AppError(HttpStatus.BAD_REQUEST, 'EMPTY_FILE', 'The file is empty.');
  }
  if (req.sizeBytes > maxBytes) {
    throw new AppError(
      HttpStatus.PAYLOAD_TOO_LARGE,
      'FILE_TOO_LARGE',
      `Files can be at most ${Math.floor(maxBytes / 1_048_576)} MB.`,
    );
  }
  return { filename, mimeType: kind.mimeType, sizeBytes: req.sizeBytes };
}

/**
 * tenants/{orgId}/documents/{docId}/original. Built only from server-generated
 * UUIDs. A database CHECK constraint enforces the same prefix.
 */
export function buildStorageKey(organizationId: string, documentId: string): string {
  return `tenants/${organizationId}/documents/${documentId}/original`;
}

/** Events the worker reports back; the API applies them to the status. */
export type IngestionOutcome = 'started' | 'completed' | 'failed';

/**
 * The status state machine lives here and nowhere else (guidelines §3.4).
 * Returns the new status, or null when the event doesn't apply (late,
 * duplicate or out of order) and should be ignored.
 *
 *   PENDING_UPLOAD -> QUEUED -> PROCESSING -> READY
 *                         \\-----------\\----> FAILED --(replayed OK)--> READY
 */
export function nextStatusAfter(
  current: DocumentStatus,
  outcome: IngestionOutcome,
): DocumentStatus | null {
  switch (outcome) {
    case 'started':
      return current === DocumentStatus.QUEUED ? DocumentStatus.PROCESSING : null;
    case 'completed':
      // QUEUED: the "started" event may be lost or late. FAILED: a dead-lettered
      // document that an operator replayed (docs/runbooks/dlq-replay.md) now succeeded.
      return current === DocumentStatus.QUEUED ||
        current === DocumentStatus.PROCESSING ||
        current === DocumentStatus.FAILED
        ? DocumentStatus.READY
        : null;
    case 'failed':
      return current === DocumentStatus.QUEUED || current === DocumentStatus.PROCESSING
        ? DocumentStatus.FAILED
        : null;
  }
}
