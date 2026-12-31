import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { MessageRole, MessageStatus } from '../../generated/prisma/enums';
import { type TenantAuthContext } from '../../common/http/auth-context';
import { AppError } from '../../common/http/app-error';
import { uuidv7 } from '../../common/ids/uuid-v7';
import { TenantDatabase, type Tx } from '../../infrastructure/database/tenant-database';
import {
  type AiCaller,
  type AiCitation,
  type AiHistoryTurn,
  type AiOperation,
  type AiService,
  type AiUsage,
} from '../answers/ports/ai-service.port';
import { AI_SERVICE } from '../answers/ports/ai-service.tokens';
import { QuotaService, type QuestionReservation } from '../usage/quota.service';
import { eventsForOperations, llmTokens } from '../usage/usage-events';
import { UsageService } from '../usage/usage.service';
import { buildHistory, CHAT_LIMITS, titleFrom } from './chat-rules';
import {
  type ChatStreamEvent,
  type CitationView,
  type ConversationDetail,
  type ConversationPage,
  type ConversationView,
  type MessageStatusName,
  type MessageView,
} from './chat.types';

const conversationSelect = { id: true, title: true, createdAt: true, updatedAt: true } as const;

const notFound = (): AppError =>
  new AppError(HttpStatus.NOT_FOUND, 'CONVERSATION_NOT_FOUND', 'Conversation not found.');

/** A started turn: the rows exist; `events()` runs the AI call and saves the outcome. */
export interface ChatTurn {
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
  events(signal: AbortSignal): AsyncGenerator<ChatStreamEvent>;
}

interface Outcome {
  status: MessageStatusName;
  content: string;
  errorCode: string | null;
  citations: AiCitation[];
  usage: AiUsage | null;
  promptVersion: string | null;
  /** Everything the AI service metered for this turn (embedding, rerank, LLM calls). */
  operations: AiOperation[];
}

/**
 * Conversations belong to ONE user inside ONE organization. RLS enforces the organization;
 * every query here also filters on the caller's userId, so a colleague (even an admin)
 * cannot read someone else's chat. The model never decides who may see what.
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    private readonly db: TenantDatabase,
    @Inject(AI_SERVICE) private readonly ai: AiService,
    private readonly quota: QuotaService,
    private readonly usage: UsageService,
  ) {}

  private ctx(auth: TenantAuthContext) {
    return { tenantId: auth.tenantId, userId: auth.userId };
  }

  create(auth: TenantAuthContext): Promise<ConversationView> {
    return this.db.run(this.ctx(auth), (tx) =>
      tx.conversation.create({
        data: { id: uuidv7(), organizationId: auth.tenantId, userId: auth.userId },
        select: conversationSelect,
      }),
    );
  }

  list(
    auth: TenantAuthContext,
    query: { cursor?: string | undefined; limit: number },
  ): Promise<ConversationPage> {
    const after = decodeCursor(query.cursor);
    return this.db.run(this.ctx(auth), async (tx) => {
      const rows = await tx.conversation.findMany({
        where: {
          userId: auth.userId,
          deletedAt: null,
          ...(after && {
            OR: [
              { updatedAt: { lt: after.updatedAt } },
              { updatedAt: after.updatedAt, id: { lt: after.id } },
            ],
          }),
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        select: conversationSelect,
      });
      const items = rows.slice(0, query.limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > query.limit && last ? encodeCursor(last.updatedAt, last.id) : null,
      };
    });
  }

  get(auth: TenantAuthContext, id: string): Promise<ConversationDetail> {
    return this.db.run(this.ctx(auth), async (tx) => {
      const conv = await tx.conversation.findFirst({
        where: { id, userId: auth.userId, deletedAt: null },
        select: {
          ...conversationSelect,
          messages: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: CHAT_LIMITS.maxMessages + 1,
            select: {
              id: true,
              role: true,
              content: true,
              status: true,
              errorCode: true,
              createdAt: true,
              citations: { orderBy: { number: 'asc' } },
            },
          },
        },
      });
      if (!conv) throw notFound();
      return {
        ...conv,
        messages: conv.messages.map((m): MessageView => ({
          ...m,
          citations: m.citations.map((c): CitationView => ({
            number: c.number,
            documentId: c.documentId,
            chunkId: c.chunkId,
            filename: c.filename,
            pageNumber: c.pageNumber,
            sectionTitle: c.sectionTitle,
            snippet: c.snippet,
            score: c.score,
          })),
        })),
      };
    });
  }

  async remove(auth: TenantAuthContext, id: string): Promise<void> {
    const res = await this.db.run(this.ctx(auth), (tx) =>
      tx.conversation.updateMany({
        where: { id, userId: auth.userId, deletedAt: null },
        data: { deletedAt: new Date() },
      }),
    );
    if (res.count === 0) throw notFound();
  }

  /** Ask a new question in a conversation. Throws (before any streaming) on bad state. */
  sendMessage(
    auth: TenantAuthContext,
    conversationId: string,
    input: { content: string; documentIds?: string[] | undefined },
    requestId: string | null,
  ): Promise<ChatTurn> {
    return this.begin(
      auth,
      conversationId,
      { question: input.content },
      input.documentIds,
      requestId,
    );
  }

  /** Re-run the last question after a failed or cancelled reply. */
  retry(
    auth: TenantAuthContext,
    conversationId: string,
    assistantMessageId: string,
    requestId: string | null,
  ): Promise<ChatTurn> {
    return this.begin(auth, conversationId, { retryOf: assistantMessageId }, undefined, requestId);
  }

  private async begin(
    auth: TenantAuthContext,
    conversationId: string,
    source: { question: string } | { retryOf: string },
    documentIds: string[] | undefined,
    requestId: string | null,
  ): Promise<ChatTurn> {
    const userMessageId = 'retryOf' in source ? '' : uuidv7();
    const assistantMessageId = uuidv7();

    // Quota first: an organization over its plan must not cost us a database write or an LLM
    // call. The reservation is given back if the turn cannot even start (404, 409, 422...).
    const reservation = await this.quota.reserveQuestion(auth);
    let prepared;
    try {
      prepared = await this.prepareTurn(
        auth,
        conversationId,
        source,
        documentIds,
        userMessageId,
        assistantMessageId,
      );
    } catch (err) {
      await reservation.release();
      throw err;
    }

    const caller: AiCaller = {
      userId: auth.userId,
      tenantId: auth.tenantId,
      role: auth.role,
      requestId,
    };
    return {
      conversationId,
      userMessageId: prepared.userMessageId,
      assistantMessageId,
      events: (signal) =>
        this.run(
          auth,
          caller,
          conversationId,
          prepared.userMessageId,
          assistantMessageId,
          reservation,
          {
            question: prepared.question,
            history: prepared.history,
            ...(prepared.scope && { documentIds: prepared.scope }),
            signal,
          },
        ),
    };
  }

  private async prepareTurn(
    auth: TenantAuthContext,
    conversationId: string,
    source: { question: string } | { retryOf: string },
    documentIds: string[] | undefined,
    userMessageId: string,
    assistantMessageId: string,
  ): Promise<{
    question: string;
    history: AiHistoryTurn[];
    userMessageId: string;
    scope: string[] | undefined;
  }> {
    return this.db.run(this.ctx(auth), async (tx) => {
      // Taking the row lock first serialises concurrent sends in one conversation: the second
      // transaction waits here, then sees the first one's STREAMING row and gets CONVERSATION_BUSY.
      const locked = await tx.conversation.updateMany({
        where: { id: conversationId, userId: auth.userId, deletedAt: null },
        data: { updatedAt: new Date() },
      });
      if (locked.count === 0) throw notFound();
      const conv = await tx.conversation.findUniqueOrThrow({
        where: { id: conversationId },
        select: { id: true, title: true },
      });

      // Orphaned STREAMING replies (the server died mid-answer) must not block the chat forever.
      await tx.message.updateMany({
        where: {
          conversationId,
          status: MessageStatus.STREAMING,
          updatedAt: { lt: new Date(Date.now() - CHAT_LIMITS.staleStreamingMs) },
        },
        data: { status: MessageStatus.FAILED, errorCode: 'interrupted' },
      });
      if (
        (await tx.message.count({ where: { conversationId, status: MessageStatus.STREAMING } })) > 0
      ) {
        throw new AppError(
          HttpStatus.CONFLICT,
          'CONVERSATION_BUSY',
          'This conversation is still answering. Wait for it to finish or stop it first.',
        );
      }

      const existing = await tx.message.findMany({
        where: { conversationId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, role: true, content: true, status: true, documentIds: true },
      });

      let scope = documentIds;
      let question: string;
      let history: AiHistoryTurn[];
      let boundUserMessageId = userMessageId;

      if ('retryOf' in source) {
        const last = existing.at(-1);
        const asked = existing.at(-2);
        if (
          last?.id !== source.retryOf ||
          last.role !== MessageRole.ASSISTANT ||
          (last.status !== MessageStatus.FAILED && last.status !== MessageStatus.CANCELLED) ||
          asked?.role !== MessageRole.USER
        ) {
          throw new AppError(
            HttpStatus.CONFLICT,
            'NOTHING_TO_RETRY',
            'Only the last reply can be retried, and only if it failed or was stopped.',
          );
        }
        question = asked.content;
        scope = asked.documentIds.length > 0 ? asked.documentIds : undefined; // same scope as asked
        boundUserMessageId = asked.id;
        history = buildHistory(existing.slice(0, -2));
        await tx.message.delete({ where: { id: last.id } }); // its citations go with it (cascade)
      } else {
        if (existing.length + 2 > CHAT_LIMITS.maxMessages) {
          throw new AppError(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'CONVERSATION_FULL',
            'This conversation is too long. Please start a new one.',
          );
        }
        question = source.question;
        history = buildHistory(existing);
        await tx.message.create({
          data: {
            id: userMessageId,
            organizationId: auth.tenantId,
            conversationId,
            role: MessageRole.USER,
            content: question,
            documentIds: documentIds ?? [],
          },
        });
      }

      await tx.message.create({
        data: {
          id: assistantMessageId,
          organizationId: auth.tenantId,
          conversationId,
          role: MessageRole.ASSISTANT,
          content: '',
          status: MessageStatus.STREAMING,
        },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        data: { title: conv.title ?? titleFrom(question) },
      });
      return { question, history, userMessageId: boundUserMessageId, scope };
    });
  }

  private async *run(
    auth: TenantAuthContext,
    caller: AiCaller,
    conversationId: string,
    userMessageId: string,
    assistantMessageId: string,
    reservation: QuestionReservation,
    req: {
      question: string;
      history: AiHistoryTurn[];
      documentIds?: string[];
      signal: AbortSignal;
    },
  ): AsyncGenerator<ChatStreamEvent> {
    const startedAt = Date.now();
    const outcome: Outcome = {
      status: 'CANCELLED', // what we record if the consumer walks away before any end event
      content: '',
      errorCode: null,
      citations: [],
      usage: null,
      promptVersion: null,
      operations: [],
    };
    try {
      yield { type: 'start', conversationId, userMessageId, assistantMessageId };
      const { signal, ...input } = req;
      for await (const event of this.ai.answerStream(caller, input, signal)) {
        switch (event.type) {
          case 'meta':
            yield event;
            break;
          case 'token':
            // Keep the partial text so a failure or Stop still shows what was produced.
            if (outcome.content.length < CHAT_LIMITS.maxAnswerChars) outcome.content += event.text;
            yield event;
            break;
          case 'citations':
            outcome.status = 'COMPLETE';
            outcome.content = event.answer;
            outcome.citations = event.citations;
            yield event;
            break;
          case 'usage':
            outcome.usage = event;
            outcome.promptVersion = event.promptVersion;
            break;
          case 'operations':
            outcome.operations = event.operations; // metering only: never shown to the browser
            break;
          case 'no_answer':
            outcome.status = 'NOT_FOUND';
            outcome.content = event.answer;
            outcome.usage = event.usage;
            yield { type: 'no_answer', answer: event.answer };
            break;
          case 'error':
            outcome.status = 'FAILED';
            outcome.errorCode = event.code;
            yield event;
            break;
          case 'done':
            break;
        }
      }
      // Only an answer-less stream can be CANCELLED: a finished answer keeps its own status even
      // if the browser left just before the final event.
      if (outcome.status === 'CANCELLED' && !signal.aborted) {
        // The AI stream ended without an answer, an error or a cancel: never call that success.
        outcome.status = 'FAILED';
        outcome.errorCode = 'ai_stream_broken';
        yield { type: 'error', code: outcome.errorCode, message: 'The answer was interrupted.' };
      }
      yield { type: 'done', status: outcome.status };
    } finally {
      // Runs on success, error, Stop AND when the HTTP consumer disconnects (generator return()).
      const events = await this.save(
        auth,
        conversationId,
        assistantMessageId,
        outcome,
        Date.now() - startedAt,
        caller.requestId,
      );
      if (events === null || outcome.status === 'FAILED') {
        // Nothing was recorded, or the user got no answer because WE failed: the question
        // must not use up their plan. (Their cost is still in usage_events when it was saved.)
        await reservation.release();
      }
      if (events !== null) await this.quota.recordTokens(auth, llmTokens(events));
    }
  }

  private async save(
    auth: TenantAuthContext,
    conversationId: string,
    assistantMessageId: string,
    o: Outcome,
    latencyMs: number,
    requestId: string | null,
  ): Promise<ReturnType<typeof eventsForOperations> | null> {
    try {
      // A FAILED turn (provider outage, broken stream) is not a question the user "spent".
      const events = eventsForOperations(o.operations, {
        countQuestion: o.status !== 'FAILED',
        questionModel: o.usage?.model ?? 'n/a',
      });
      await this.db.run(this.ctx(auth), async (tx: Tx) => {
        await tx.message.update({
          where: { id: assistantMessageId },
          data: {
            content: stripUnvalidatedMarkers(o),
            status: o.status,
            errorCode: o.errorCode,
            model: o.usage?.model ?? null,
            promptVersion: o.promptVersion,
            inputTokens: o.usage?.inputTokens ?? null,
            outputTokens: o.usage?.outputTokens ?? null,
            latencyMs,
          },
        });
        if (o.citations.length > 0) {
          // A document can be re-ingested or deleted while the answer streams, which removes
          // the chunk. Keep the citation (the copied snippet still renders) but drop dangling ids.
          const [chunks, docs] = await Promise.all([
            tx.documentChunk.findMany({
              where: { id: { in: o.citations.map((c) => c.chunkId) } },
              select: { id: true },
            }),
            tx.document.findMany({
              where: { id: { in: o.citations.map((c) => c.documentId) }, deletedAt: null },
              select: { id: true },
            }),
          ]);
          const chunkIds = new Set(chunks.map((c) => c.id));
          const docIds = new Set(docs.map((d) => d.id));
          await tx.messageCitation.createMany({
            data: o.citations.map((c) => ({
              id: uuidv7(),
              organizationId: auth.tenantId,
              messageId: assistantMessageId,
              chunkId: chunkIds.has(c.chunkId) ? c.chunkId : null,
              documentId: docIds.has(c.documentId) ? c.documentId : null,
              number: c.number,
              filename: c.filename,
              pageNumber: c.pageNumber,
              sectionTitle: c.sectionTitle,
              snippet: c.snippet,
              score: c.score,
            })),
          });
        }
        await this.usage.record(
          tx,
          { organizationId: auth.tenantId, userId: auth.userId },
          events,
          { requestId, messageId: assistantMessageId },
        );
        await tx.conversation.update({
          where: { id: conversationId },
          data: { updatedAt: new Date() },
        });
      });
      return events;
    } catch (err) {
      // Never log the answer text.
      this.logger.error(
        `Could not save assistant message: ${err instanceof Error ? err.name : 'error'}`,
      );
      // Last resort: never leave the row STREAMING, it would block the conversation.
      await this.db
        .run(this.ctx(auth), (tx) =>
          tx.message.update({
            where: { id: assistantMessageId },
            data: { status: MessageStatus.FAILED, errorCode: 'save_failed' },
          }),
        )
        .catch(() => undefined);
      return null;
    }
  }
}

/**
 * Partial text from a failed or stopped reply was never citation-checked: drop `[n]` markers so
 * the UI cannot show citations that do not exist.
 */
function stripUnvalidatedMarkers(o: Outcome): string {
  if (o.status === 'COMPLETE' || o.status === 'NOT_FOUND') return o.content;
  return o.content.replace(/\s*\[\d+\]/g, '');
}

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify([updatedAt.toISOString(), id])).toString('base64url');
}

function decodeCursor(cursor: string | undefined): { updatedAt: Date; id: string } | null {
  if (cursor === undefined) return null;
  try {
    const [iso, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as [string, string];
    const updatedAt = new Date(iso);
    if (Number.isNaN(updatedAt.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error();
    return { updatedAt, id };
  } catch {
    throw new AppError(HttpStatus.BAD_REQUEST, 'INVALID_CURSOR', 'The cursor is not valid.');
  }
}
