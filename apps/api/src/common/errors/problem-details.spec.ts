import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { HttpStatus } from '@nestjs/common';
import { AppError } from '../http/app-error';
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

  it('carries AppError extensions as extra members, which can never overwrite standard ones', () => {
    const problem = toProblemDetails(
      new AppError(
        HttpStatus.TOO_MANY_REQUESTS,
        'QUOTA_EXCEEDED',
        'Used up.',
        { 'Retry-After': '60' },
        { resource: 'questions', limit: 300, used: 300, status: 200, code: 'EVIL' },
      ),
    );
    expect(problem).toMatchObject({
      status: 429,
      code: 'QUOTA_EXCEEDED',
      resource: 'questions',
      limit: 300,
      used: 300,
    });
  });
});
