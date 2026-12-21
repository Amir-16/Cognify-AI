import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { AppError } from '../../common/http/app-error';
import { aiAnswerSchema } from './answer-schema';
import { InternalTokenService } from './internal-token.service';
import { type AiAnswer, type AiCaller, type AiService } from './ports/ai-service.port';

const unavailable = (): AppError =>
  new AppError(
    HttpStatus.SERVICE_UNAVAILABLE,
    'AI_SERVICE_UNAVAILABLE',
    'The answer service is temporarily unavailable. Please try again shortly.',
  );

/** AbortSignal.timeout rejects with a DOMException named TimeoutError (checked by name: it can come from another realm). */
function isTimeout(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'TimeoutError';
}

/**
 * Calls the internal Python service. Everything that can go wrong becomes a stable
 * Problem Details error; upstream bodies and URLs are logged by status only, never returned.
 */
@Injectable()
export class HttpAiService implements AiService {
  private readonly logger = new Logger(HttpAiService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly tokens: InternalTokenService,
  ) {}

  async answer(
    caller: AiCaller,
    input: { question: string; documentIds?: string[] },
  ): Promise<AiAnswer> {
    const token = await this.tokens.sign(caller);
    let res: Response;
    try {
      res = await fetch(`${this.config.ai.baseUrl}/internal/v1/answer`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(caller.requestId !== null && { 'x-request-id': caller.requestId }),
        },
        // Only what the AI service needs. The tenant is NOT in the body: it is in the token.
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(this.config.ai.requestTimeoutMs),
      });
    } catch (err) {
      if (isTimeout(err)) {
        this.logger.warn('AI service call timed out');
        throw new AppError(
          HttpStatus.GATEWAY_TIMEOUT,
          'AI_SERVICE_TIMEOUT',
          'The answer took too long. Please try again.',
        );
      }
      this.logger.warn('AI service unreachable');
      throw unavailable();
    }

    if (!res.ok) {
      this.logger.warn(`AI service returned ${String(res.status)}`);
      // 503/429/5xx are outages. Anything else (401, 422) is a bug on our side: still no detail.
      if (res.status >= 500 || res.status === 429) throw unavailable();
      throw new AppError(
        HttpStatus.BAD_GATEWAY,
        'AI_SERVICE_ERROR',
        'The answer service rejected the request.',
      );
    }

    const parsed = aiAnswerSchema.safeParse(await res.json().catch(() => null));
    if (!parsed.success) {
      this.logger.error('AI service returned an unexpected response shape');
      throw new AppError(
        HttpStatus.BAD_GATEWAY,
        'AI_SERVICE_ERROR',
        'The answer service returned an invalid response.',
      );
    }
    return parsed.data;
  }
}
