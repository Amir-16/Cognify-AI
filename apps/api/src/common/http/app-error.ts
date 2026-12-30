import { HttpException, type HttpStatus } from '@nestjs/common';

/**
 * An expected, client-facing error with a stable machine-readable code.
 * Rendered as Problem Details by ProblemDetailsFilter.
 *
 *   throw new AppError(HttpStatus.CONFLICT, 'LAST_OWNER', 'An organization needs an owner.')
 */
export class AppError extends HttpException {
  constructor(
    status: HttpStatus,
    code: string,
    detail: string,
    headers?: Record<string, string>,
    /** Extra machine-readable Problem Details members (RFC 9457 §3.2), e.g. quota numbers. */
    extensions?: Record<string, string | number | boolean | null>,
  ) {
    super({ code, detail, ...(extensions && { extensions }) }, status);
    this.headers = headers ?? {};
  }

  readonly headers: Record<string, string>;
}
