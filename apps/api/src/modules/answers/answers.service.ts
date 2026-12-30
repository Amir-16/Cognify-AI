import { Inject, Injectable, Logger } from '@nestjs/common';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { TenantDatabase } from '../../infrastructure/database/tenant-database';
import { QuotaService } from '../usage/quota.service';
import { eventsForOperations, llmTokens } from '../usage/usage-events';
import { UsageService } from '../usage/usage.service';
import { type AiAnswer, type AiService } from './ports/ai-service.port';
import { AI_SERVICE } from './ports/ai-service.tokens';

/** The public shape of an answer: metering details stay on the server. */
export type AnswerView = Omit<AiAnswer, 'operations'>;

/**
 * One question, one cited answer (no conversation). Same rules as chat: the quota is checked
 * before the AI is called, and what the AI service did is recorded as usage events.
 */
@Injectable()
export class AnswersService {
  private readonly logger = new Logger(AnswersService.name);

  constructor(
    @Inject(AI_SERVICE) private readonly ai: AiService,
    private readonly quota: QuotaService,
    private readonly usage: UsageService,
    private readonly db: TenantDatabase,
  ) {}

  async ask(
    auth: TenantAuthContext,
    input: { question: string; documentIds?: string[] },
    requestId: string | null,
  ): Promise<AnswerView> {
    const reservation = await this.quota.reserveQuestion(auth);
    let answer: AiAnswer;
    try {
      answer = await this.ai.answer(
        { userId: auth.userId, tenantId: auth.tenantId, role: auth.role, requestId },
        input,
      );
    } catch (err) {
      await reservation.release(); // no answer: the question is not spent
      throw err;
    }

    const events = eventsForOperations(answer.operations, {
      countQuestion: true,
      questionModel: answer.usage?.model ?? 'n/a',
    });
    try {
      await this.db.run({ tenantId: auth.tenantId, userId: auth.userId }, (tx) =>
        this.usage.record(tx, { organizationId: auth.tenantId, userId: auth.userId }, events, {
          requestId,
          messageId: null,
        }),
      );
      await this.quota.recordTokens(auth, llmTokens(events));
    } catch (err) {
      // The user already has their answer; losing one usage record must not turn it into an error.
      this.logger.error(
        `Could not record usage: ${err instanceof Error ? err.name : 'error'}`,
      );
      await reservation.release();
    }
    // Whitelist, not "everything but operations": a new internal field must not leak by default.
    return {
      status: answer.status,
      answer: answer.answer,
      citations: answer.citations,
      promptVersion: answer.promptVersion,
      usage: answer.usage,
    };
  }
}
