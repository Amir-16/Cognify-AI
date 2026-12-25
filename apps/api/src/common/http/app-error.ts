import { HttpException, type HttpStatus } from '@nestjs/common';

/**
 * An expected, client-facing error with a stable machine-readable code.
 * Rendered as Problem Details by ProblemDetailsFilter.
 *
 *   throw new AppError(HttpStatus.CONFLICT, 'LAST_OWNER', 'An organization needs an owner.')
 */
export class AppError extends HttpException {
  constructor(status: HttpStatus, code: string, detail: string, headers?: Record<string, string>) {
    super({ code, detail }, status);
    this.headers = headers ?? {};
  }

  readonly headers: Record<string, string>;
}
