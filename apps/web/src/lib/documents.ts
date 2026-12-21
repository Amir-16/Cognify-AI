import { api, toApiError, type DocumentItem, type UploadTicket } from './api';

/** Statuses where the worker may still be busy, so the list should keep refreshing. */
export function isInFlight(status: DocumentItem['status']): boolean {
  return status === 'PENDING_UPLOAD' || status === 'QUEUED' || status === 'PROCESSING';
}

export const STATUS_LABEL: Record<DocumentItem['status'], string> = {
  PENDING_UPLOAD: 'Uploading',
  QUEUED: 'Queued',
  PROCESSING: 'Processing',
  READY: 'Ready',
  FAILED: 'Failed',
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit] ?? 'GB'}`;
}

const EXTENSION_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  csv: 'text/csv',
};

/** Browsers often report an empty type (notably for .csv); fall back to the extension. */
export function guessMimeType(filename: string, reported: string): string {
  if (reported) return reported;
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  return EXTENSION_TYPES[ext] ?? 'application/octet-stream';
}

export function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The API stores this and the worker re-checks it, so a corrupted upload is caught. */
export async function sha256Hex(file: Blob): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
}

/**
 * Upload flow: ask the API for a presigned URL, PUT the bytes straight to storage
 * (the API never proxies file contents), then confirm so ingestion is queued.
 */
export async function uploadDocument(file: File): Promise<DocumentItem> {
  const ticket = await api<UploadTicket>('POST', '/documents/uploads', {
    filename: file.name,
    mimeType: guessMimeType(file.name, file.type),
    sizeBytes: file.size,
    checksumSha256: await sha256Hex(file),
  });
  // Plain fetch on purpose: this goes to the storage host, not our API, so no cookies or CSRF.
  const put = await fetch(ticket.upload.url, {
    method: 'PUT',
    headers: ticket.upload.headers,
    body: file,
  });
  if (!put.ok) throw await toApiError(put);
  return api<DocumentItem>('POST', `/documents/${ticket.document.id}/confirm`);
}
