export type MemberRole = 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER';

export interface OrganizationMembership {
  id: string;
  name: string;
  slug: string;
  role: MemberRole;
}
export interface Session {
  user: { id: string; email: string; fullName: string };
  activeOrganization: OrganizationMembership | null;
  organizations: OrganizationMembership[];
}
export interface Member {
  userId: string;
  email: string;
  fullName: string;
  role: MemberRole;
  joinedAt: string;
}
export interface Invitation {
  id: string;
  email: string;
  role: MemberRole;
  expiresAt: string;
  createdAt: string;
}

export type DocumentStatus = 'PENDING_UPLOAD' | 'QUEUED' | 'PROCESSING' | 'READY' | 'FAILED';
export interface DocumentItem {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  failureCode: string | null;
  failureReason: string | null;
  pageCount: number | null;
  chunkCount: number | null;
  createdAt: string;
  updatedAt: string;
}
export interface DocumentPage {
  items: DocumentItem[];
  nextCursor: string | null;
}
export interface UploadTicket {
  document: DocumentItem;
  upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string };
}

export interface Citation {
  number: number;
  chunkId: string;
  documentId: string;
  filename: string;
  pageNumber: number | null;
  sectionTitle: string | null;
  snippet: string;
  score: number;
}
export interface Answer {
  status: 'answered' | 'not_found';
  answer: string;
  citations: Citation[];
  promptVersion: string;
}

/** An RFC 9457 Problem Details response from the API. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const CSRF_COOKIE = 'cog_csrf';

export function readCookieValue(cookieHeader: string, name: string): string | undefined {
  for (const part of cookieHeader.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return decodeURIComponent(rest.join('='));
  }
  return undefined;
}

export async function toApiError(res: Response): Promise<ApiError> {
  try {
    const body = (await res.json()) as { code?: unknown; detail?: unknown; title?: unknown };
    const message = [body.detail, body.title].find((v): v is string => typeof v === 'string');
    return new ApiError(
      res.status,
      typeof body.code === 'string' ? body.code : 'UNKNOWN',
      message ?? 'Something went wrong.',
    );
  } catch {
    return new ApiError(res.status, 'UNKNOWN', 'Something went wrong.');
  }
}

/** Double-submit CSRF: the API's cookie value must be echoed in a header. */
async function csrfToken(): Promise<string> {
  const existing = readCookieValue(document.cookie, CSRF_COOKIE);
  if (existing) return existing;
  const res = await fetch('/api/v1/auth/csrf', { credentials: 'same-origin' });
  if (!res.ok) throw await toApiError(res);
  return ((await res.json()) as { csrfToken: string }).csrfToken;
}

async function send(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  accept = 'application/json',
): Promise<Response> {
  const headers: Record<string, string> = { accept };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-csrf-token'] = await csrfToken();
  return fetch(`/api/v1${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    ...(signal && { signal }),
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

// One refresh at a time: refresh tokens rotate, so parallel calls would trip reuse detection.
let refreshing: Promise<boolean> | null = null;
function refreshSession(): Promise<boolean> {
  refreshing ??= send('POST', '/auth/refresh')
    .then((res) => res.ok)
    .catch(() => false)
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res = await send(method, path, body);
  if (res.status === 401 && !path.startsWith('/auth/') && (await refreshSession())) {
    res = await send(method, path, body);
  }
  if (!res.ok) throw await toApiError(res);
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

/**
 * POST that returns the raw streaming Response (Server-Sent Events). Same CSRF and
 * one-time refresh handling as `api`; `signal` aborts the stream (the Stop button).
 */
export async function openStream(
  path: string,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  let res = await send('POST', path, body, signal, 'text/event-stream');
  if (res.status === 401 && (await refreshSession())) {
    res = await send('POST', path, body, signal, 'text/event-stream');
  }
  if (!res.ok) throw await toApiError(res);
  return res;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}
