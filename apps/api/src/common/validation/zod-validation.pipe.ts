import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';
import { type z } from 'zod';

/**
 * Validates a request body/param against a zod schema and returns the parsed,
 * typed value. Errors list field paths and messages only, never the submitted
 * values (which may be passwords).
 *
 *   @Body(new ZodValidationPipe(loginSchema)) body: LoginBody
 */
@Injectable()
export class ZodValidationPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}

  transform(value: unknown): z.output<S> {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        detail: result.error.issues
          .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
          .join('; '),
      });
    }
    return result.data;
  }
}
