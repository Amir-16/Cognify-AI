import { HttpException, HttpStatus } from '@nestjs/common';
import { STATUS_CODES } from 'node:http';

/** RFC 9457 "Problem Details for HTTP APIs", plus our `code` and `traceId` extensions. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  /** Stable, machine-readable error code, e.g. `NOT_FOUND`. Clients branch on this. */
  code: string;
  /** Correlates the response with server logs. Request ID until tracing lands (Phase 8). */
  traceId?: string;
}

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

interface ProblemContext {
  instance?: string;
  traceId?: string;
}

function codeForStatus(status: number): string {
  const name: unknown = (HttpStatus as Record<number, unknown>)[status];
  return typeof name === 'string' ? name : 'HTTP_ERROR';
}

function readDetail(response: string | object): { detail?: string; code?: string } {
  if (typeof response === 'string') return { detail: response };
  const body = response as { message?: unknown; detail?: unknown; code?: unknown };
  const rawDetail = body.detail ?? body.message;
  const detail = Array.isArray(rawDetail)
    ? rawDetail.map(String).join('; ')
    : typeof rawDetail === 'string'
      ? rawDetail
      : undefined;
  const code = typeof body.code === 'string' ? body.code : undefined;
  return { ...(detail !== undefined && { detail }), ...(code !== undefined && { code }) };
}

/**
 * Converts any thrown value into a Problem Details body.
 * - `HttpException`s are deliberate, so their message is safe to return.
 * - Anything else is a bug: the client gets a generic 500 and the real error
 *   only goes to the logs, so internals never leak.
 */
export function toProblemDetails(exception: unknown, ctx: ProblemContext = {}): ProblemDetails {
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    const { detail, code } = readDetail(exception.getResponse());
    return {
      type: 'about:blank',
      title: STATUS_CODES[status] ?? 'Error',
      status,
      ...(detail !== undefined && { detail }),
      code: code ?? codeForStatus(status),
      ...ctx,
    };
  }

  return {
    type: 'about:blank',
    title: 'Internal Server Error',
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    detail: 'An unexpected error occurred.',
    code: 'INTERNAL_ERROR',
    ...ctx,
  };
}
