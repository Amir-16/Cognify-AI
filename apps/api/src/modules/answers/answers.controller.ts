import { Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { type Request } from 'express';
import { z } from 'zod';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { requestMeta } from '../../common/http/request-meta';
import { RateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe';
import { TenantAuth } from '../auth/decorators/current-auth.decorator';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { Permission } from '../rbac/permissions';
import { type AnswerView, AnswersService } from './answers.service';

const askSchema = z.strictObject({
  question: z.string().trim().min(1).max(2000),
  documentIds: z.array(z.uuid()).min(1).max(50).optional(),
});

/** Tenant, user and role come from the verified token (TenantAuth), never from the request. */
@Controller('answers')
export class AnswersController {
  constructor(private readonly answers: AnswersService) {}

  /** Not streaming yet (Phase 4 adds conversations and SSE). One question, one cited answer. */
  @Post()
  @HttpCode(HttpStatus.OK)
  @RequirePermission(Permission.ChatUse)
  @RateLimit({ name: 'answers', limit: 30, windowSeconds: 60 })
  ask(
    @TenantAuth() auth: TenantAuthContext,
    @Body(new ZodValidationPipe(askSchema)) body: z.infer<typeof askSchema>,
    @Req() req: Request,
  ): Promise<AnswerView> {
    return this.answers.ask(
      auth,
      { question: body.question, ...(body.documentIds && { documentIds: body.documentIds }) },
      requestMeta(req).requestId ?? null,
    );
  }
}
