import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module';
import { type AppConfig } from '../../config/env';
import { AppError } from '../../common/http/app-error';
import { aiAnswerSchema } from './answer-schema';
import { InternalTokenService } from './internal-token.service';
import {
  type AiAnswer,
  type AiCaller,
  type AiHistoryTurn,
  type AiService,
  type AiStreamEvent,
} from './ports/ai-service.port';
import { parseSse } from './sse-parser';
import { parseAiEvent } from './stream-schema';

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
      if (res.status === 429) {
        // The LLM provider's limit, not the user's quota: tell them to wait, and for how long.
        const hinted = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
        const seconds = Number.isFinite(hinted) ? Math.min(Math.max(hinted, 1), 3600) : 30;
        throw new AppError(
          HttpStatus.TOO_MANY_REQUESTS,
          'AI_RATE_LIMITED',
          'The answer service is busy right now. Please try again in a moment.',
          { 'Retry-After': String(seconds) },
        );
      }
      // 5xx are outages. Anything else (401, 422) is a bug on our side: still no detail.
      if (res.status >= 500) throw unavailable();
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

  async *answerStream(
    caller: AiCaller,
    input: { question: string; documentIds?: string[]; history: AiHistoryTurn[] },
    signal: AbortSignal,
  ): AsyncGenerator<AiStreamEvent> {
    const fail = (code: string, message: string): AiStreamEvent => ({
      type: 'error',
      code,
      message,
    });
    let res: Response;
    try {
      const token = await this.tokens.sign(caller);
      res = await fetch(`${this.config.ai.baseUrl}/internal/v1/answer/stream`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(caller.requestId !== null && { 'x-request-id': caller.requestId }),
        },
        body: JSON.stringify(input),
        // Stop = the user's abort; the timeout covers a stream that goes silent forever.
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.ai.requestTimeoutMs * 4)]),
      });
    } catch (err) {
      if (signal.aborted) return;
      this.logger.warn(isTimeout(err) ? 'AI stream timed out' : 'AI service unreachable');
      yield fail('ai_unavailable', 'The answer service is temporarily unavailable.');
      return;
    }
    if (!res.ok || !res.body) {
      this.logger.warn(`AI stream returned ${String(res.status)}`);
      yield fail('ai_unavailable', 'The answer service is temporarily unavailable.');
      return;
    }

    try {
      for await (const raw of parseSse(res.body)) {
        const event = parseAiEvent(raw.event, raw.data);
        if (!event) {
          this.logger.error('AI stream sent an unexpected event');
          yield fail('ai_bad_response', 'The answer service returned an invalid response.');
          return;
        }
        yield event;
        if (event.type === 'done' || event.type === 'error') {
          return;
        }
      }
    } catch {
      if (signal.aborted) return;
      this.logger.warn('AI stream broke mid-way');
      yield fail('ai_stream_broken', 'The connection to the answer service was lost.');
      return;
    }
    if (!signal.aborted) {
      // The stream ended without done/error: the upstream died. Don't call that a success.
      yield fail('ai_stream_broken', 'The connection to the answer service was lost.');
    }
  }
}
