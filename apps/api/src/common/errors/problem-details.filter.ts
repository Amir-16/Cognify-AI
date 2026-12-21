import { type ArgumentsHost, Catch, type ExceptionFilter, Logger } from '@nestjs/common';
import { type Request, type Response } from 'express';
import { AppError } from '../http/app-error';
import { PROBLEM_CONTENT_TYPE, toProblemDetails } from './problem-details';

/** The single place where every unhandled error becomes an HTTP response. */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    // Set by pino-http for every request (see LoggerModule).
    const requestId: unknown = req.id;
    const problem = toProblemDetails(exception, {
      // Full path including the /api/v1 prefix, without the query string.
      instance: req.originalUrl.split('?')[0] ?? req.path,
      ...(typeof requestId === 'string' && { traceId: requestId }),
    });

    if (problem.status >= 500) {
      this.logger.error({ err: exception, requestId: problem.traceId }, 'Unhandled exception');
    }

    if (exception instanceof AppError) {
      // e.g. Retry-After on 429 responses.
      res.set(exception.headers);
    }
    res.status(problem.status).type(PROBLEM_CONTENT_TYPE).json(problem);
  }
}
