import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { toProblemDetails } from './problem-details';

describe('toProblemDetails', () => {
  it('maps an HttpException to its status, title and code', () => {
    const problem = toProblemDetails(new NotFoundException('Document not found'), {
      instance: '/api/v1/documents/1',
      traceId: 'req-1',
    });

    expect(problem).toEqual({
      type: 'about:blank',
      title: 'Not Found',
      status: 404,
      detail: 'Document not found',
      code: 'NOT_FOUND',
      instance: '/api/v1/documents/1',
      traceId: 'req-1',
    });
  });

  it('keeps a custom machine-readable code', () => {
    const problem = toProblemDetails(
      new BadRequestException({ code: 'UNSUPPORTED_FILE_TYPE', detail: 'Only PDF is allowed' }),
    );

    expect(problem.code).toBe('UNSUPPORTED_FILE_TYPE');
    expect(problem.detail).toBe('Only PDF is allowed');
  });

  it('joins validation message arrays', () => {
    const problem = toProblemDetails(new BadRequestException(['name is required', 'size > 0']));

    expect(problem.detail).toBe('name is required; size > 0');
  });

  it('uses the right code for 5xx HttpExceptions', () => {
    expect(toProblemDetails(new ServiceUnavailableException()).code).toBe('SERVICE_UNAVAILABLE');
  });

  it('hides the message of unexpected errors', () => {
    const problem = toProblemDetails(new Error('connection string postgres://user:pw@db'));

    expect(problem.status).toBe(500);
    expect(problem.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(problem)).not.toContain('postgres://');
  });
});
