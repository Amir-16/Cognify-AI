import { type Request } from 'express';

/** Caller metadata recorded in the audit log and on sessions. */
export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
  /** Request id (also the trace id in logs); becomes the correlation id of events. */
  requestId?: string | null;
}

export function requestMeta(req: Request): RequestMeta {
  const userAgent = req.get('user-agent');
  const requestId: unknown = req.id;
  return {
    requestId: typeof requestId === 'string' ? requestId : null,
    // req.ip honours TRUST_PROXY, so behind the web BFF it is the real client IP.
    ip: req.ip ?? null,
    userAgent: userAgent ? userAgent.slice(0, 512) : null,
  };
}
