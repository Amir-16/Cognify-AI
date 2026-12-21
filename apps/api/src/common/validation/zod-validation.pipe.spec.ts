import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from './zod-validation.pipe';

describe('ZodValidationPipe', () => {
  const pipe = new ZodValidationPipe(z.object({ email: z.email(), password: z.string().min(12) }));

  it('returns the parsed value', () => {
    expect(pipe.transform({ email: 'a@b.co', password: 'long-enough-pw' })).toEqual({
      email: 'a@b.co',
      password: 'long-enough-pw',
    });
  });

  it('reports field paths without echoing values', () => {
    try {
      pipe.transform({ email: 'nope', password: 'hunter2' });
      throw new Error('expected a validation error');
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      const body = (err as BadRequestException).getResponse() as { code: string; detail: string };
      expect(body.code).toBe('VALIDATION_FAILED');
      expect(body.detail).toMatch(/email/);
      expect(body.detail).toMatch(/password/);
      expect(body.detail).not.toContain('hunter2');
    }
  });
});
